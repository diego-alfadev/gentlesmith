import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { OwnershipEvidenceProvider } from "../application/ownership-preflight";
import { inspectManagedRegions } from "../domain/managed-regions";
import type {
  OwnershipClaim,
  OwnershipEvidenceBatch,
  OwnershipEvidenceDiagnostic,
  OwnershipEvidenceState,
  OwnershipSourceSnapshot,
} from "../domain/ownership";
import {
  inspectFilesystemIdentity,
  primaryFilesystemResourceKey,
  type FilesystemIdentityInput,
  type FilesystemIdentitySnapshot,
} from "./node-filesystem-identity";
import { createMarkedRegionOwnershipEvidenceProvider } from "./marked-region-ownership-evidence";
import {
  admitGentleAiCarrierByContract,
  blockingInstalledAgents,
  FILE_SCOPED_GENTLE_AI_VERSIONS,
  fileScopedGentleAiContract,
  isContractAdmittedGentleAi5xVersion,
  SUPPORTED_GENTLE_AI_VERSIONS,
  type CompatibilityDecision,
  type FileScopedGentleAiVersion,
  type GentleAiCarrierContract,
} from "../domain/gentle-ai-compatibility";

export type GentleAiCarrierTarget = "codex" | "gemini-cli" | "claude-code" | "antigravity";
export interface CanonicalLocalManagerCarrier {
  targetId: GentleAiCarrierTarget;
  identityInput: FilesystemIdentityInput;
}

export type GentleAiVersionObservation =
  | { status: "absent" }
  | { status: "present-unverified"; version?: string; sources: readonly OwnershipSourceSnapshot[] }
  | { status: "verified"; version: string; sources: readonly OwnershipSourceSnapshot[];
      provenance?: { status: "verified"; version: string; evidence: "homebrew-install-receipt" } };

export interface LocalManagerOwnershipEvidenceOptions {
  home: string;
  carriers: readonly CanonicalLocalManagerCarrier[];
  gentleAiVersionObserver: () => Promise<GentleAiVersionObservation>;
  gentleAiCompatibilityDecision?: () => Promise<CompatibilityDecision>;
  supportedGentleAiVersions?: readonly string[];
  fileScopedGentleAiVersions?: readonly FileScopedGentleAiVersion[];
  fileScopedGentleAiContracts?: readonly GentleAiCarrierContract[];
  allow5xContract?: boolean;
  implicatedUnknownAgentIds?: readonly string[];
  synapticCarrierInputs?: readonly FilesystemIdentityInput[];
  synapticSetupPaths?: readonly string[];
  observedAt?: string;
}

interface StableFile {
  kind: "ok";
  content: string;
  source: OwnershipSourceSnapshot;
}
type FileRead = StableFile | { kind: "missing" } | { kind: "invalid" };
export interface GentleAiState {
  installedAgents: string[];
  selectionConfigured: boolean;
  components?: string[];
  persona: string;
}
interface ResolvedCarrier {
  carrier: CanonicalLocalManagerCarrier;
  identity: FilesystemIdentitySnapshot;
  resourceId?: string;
  physicalKey: string;
}

const WHOLE_FILE_TARGETS = new Set<GentleAiCarrierTarget>(["codex", "gemini-cli"]);
const KNOWN_PERSONAS = new Set(["", "gentleman", "gentleman-neutral-artifacts", "neutral", "custom"]);
const PROVIDER_GENTLE_AI = "local:gentle-ai";
const PROVIDER_SYNAPTIC = "local:synaptic";
// Deliberately empty until an independently audited executable digest is pinned.
// A matching version and Homebrew receipt attest an installation, not its behavior.
const AUDITED_CLAUDE_PERSONA_BINARIES: Readonly<Record<string, string>> = Object.freeze({});

export function createLocalManagerOwnershipEvidenceProviders(
  options: LocalManagerOwnershipEvidenceOptions,
): readonly [OwnershipEvidenceProvider, OwnershipEvidenceProvider] {
  const observedAt = options.observedAt ?? new Date().toISOString();
  return [
    provider(PROVIDER_GENTLE_AI, () => collectGentleAi(options, observedAt)),
    createMarkedRegionOwnershipEvidenceProvider({
      providerId: PROVIDER_SYNAPTIC,
      ownerId: "synaptic",
      regionIds: ["synaptic:document", "synaptic:rules"],
      carrierInputs: options.synapticCarrierInputs ?? [],
      inventoryPaths: options.synapticSetupPaths,
      diagnosticPrefix: "synaptic",
      observedAt,
    }),
  ];
}

function provider(
  providerId: string,
  collect: () => Promise<OwnershipEvidenceBatch>,
): OwnershipEvidenceProvider {
  return { providerId, collect, revalidate: async () => collect() };
}

async function collectGentleAi(
  options: LocalManagerOwnershipEvidenceOptions,
  observedAt: string,
): Promise<OwnershipEvidenceBatch> {
  const version = await observeVersion(options.gentleAiVersionObserver);
  const compatibility = await observeCompatibility(options.gentleAiCompatibilityDecision);
  const statePath = join(options.home, ".gentle-ai", "state.json");
  const stateFile = await stableFile(statePath);
  const sources: OwnershipSourceSnapshot[] = version.status === "absent" ? [] : [...version.sources];
  const diagnostics = [...versionDiagnostics(version, options.supportedGentleAiVersions ?? []),
    ...compatibilityDiagnostics(compatibility)];
  const resolved = await Promise.all(options.carriers.map(resolveCarrier));
  if (stateFile.kind === "ok") sources.push(stateFile.source);
  const state = stateFile.kind === "ok" ? parseGentleAiState(stateFile.content) : undefined;
  if (!state) diagnostics.push(diagnostic(
    PROVIDER_GENTLE_AI,
    stateFile.kind === "missing" ? "gentle-ai-state-unavailable"
      : stateFile.kind === "invalid" ? "gentle-ai-state-unreadable" : "gentle-ai-state-malformed",
    "warning", statePath,
  ));
  if (state?.selectionConfigured && state.components === undefined && state.persona !== "custom") {
    diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-components-unavailable", "warning", statePath));
  }

  const installed = [...new Set(state?.installedAgents ?? [])].sort(compareText);
  const unknown = installed.filter((targetId) => !isCarrierTarget(targetId));
  const implicatedUnknown = new Set(options.implicatedUnknownAgentIds ?? []);
  for (const targetId of unknown) {
    diagnostics.push(diagnostic(
      PROVIDER_GENTLE_AI,
      "gentle-ai-agent-unknown",
      "warning",
      targetId,
    ));
  }

  for (const targetId of installed.filter(isCarrierTarget)) {
    const mapped = resolved.filter(({ carrier }) => carrier.targetId === targetId);
    if (mapped.length === 0) {
      diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-carrier-unmapped", "warning", targetId));
    }
  }

  const groups = new Map<string, ResolvedCarrier[]>();
  for (const item of orderedCarriers(resolved)) {
    if (!item.resourceId) {
      diagnostics.push(diagnostic(
        PROVIDER_GENTLE_AI,
        "gentle-ai-carrier-identity-unverifiable",
        "block",
        item.identity.absolutePath,
      ));
      continue;
    }
    if (item.identity.blocked) diagnostics.push(diagnostic(
      PROVIDER_GENTLE_AI, "gentle-ai-carrier-identity-unverifiable", "warning", item.identity.absolutePath,
    ));
    const group = groups.get(item.physicalKey) ?? [];
    group.push(item);
    groups.set(item.physicalKey, group);
  }

  const claims = new Map<string, OwnershipClaim>();
  const personaActive = state?.persona !== "custom" && state !== undefined
    && (!state.selectionConfigured || state.components === undefined || state.components.includes("persona"));
  const personaTargets = new Set(personaActive ? installed.filter(isCarrierTarget) : []);
  const versionSupported = version.status === "verified" && (compatibility
    ? isVerifiedCompatible(compatibility, version.version)
    : (options.supportedGentleAiVersions ?? []).includes(version.version));
  const auditedBinarySha = version.status === "verified"
    ? AUDITED_CLAUDE_PERSONA_BINARIES[version.version] : undefined;
  const personaContractVerified = versionSupported && version.status === "verified"
    && auditedBinarySha !== undefined
    && version.provenance?.status === "verified"
    && version.provenance.version === version.version
    && version.provenance.evidence === "homebrew-install-receipt"
    && version.sources.some(({ path, sha256 }) => basename(path) === "gentle-ai" && sha256 === auditedBinarySha);
  if (state?.persona === "custom" && installed.includes("claude-code") && !personaContractVerified) {
    diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-persona-contract-unverified", "warning", statePath));
  }
  const orphanedPersonaTargets = new Set<GentleAiCarrierTarget>(
    personaContractVerified && state?.persona === "custom"
      && installed.includes("claude-code")
      ? ["claude-code"]
      : [],
  );
  // A file-scoped release or 5.x contract admits a carrier group only when every carrier in it
  // resolves to an admitted file with no blocking installed agents; the global list and an explicit
  // compatibility decision are unaffected.
  const fileAdmitted = (group: readonly ResolvedCarrier[]) => version.status === "verified" && !compatibility
    && state !== undefined && group.every(({ identity }) => admitGentleAiCarrierByContract({
      version: version.version,
      home: options.home,
      path: identity.absolutePath,
      installedAgents: installed,
      fileScopedVersions: options.fileScopedGentleAiVersions,
      contracts: options.fileScopedGentleAiContracts,
      allow5xContract: options.allow5xContract,
    }).admitted);
  const implicated = unknown.some((targetId) => implicatedUnknown.has(targetId));
  const conservativeFor = (group: readonly ResolvedCarrier[]) => implicated
    || (version.status !== "absent" && (!state || (!versionSupported && !fileAdmitted(group))));
  for (const group of [...groups.values()].sort(compareCarrierGroups)) {
    await inspectGentleAiCarrier(
      group,
      personaTargets,
      orphanedPersonaTargets,
      conservativeFor(group),
      claims,
      sources,
      diagnostics,
    );
  }

  const unavailable = version.status === "absent" && stateFile.kind === "missing" && claims.size === 0;
  if (version.status === "absent") diagnostics.push(diagnostic(
    PROVIDER_GENTLE_AI,
    unavailable ? "gentle-ai-manager-unavailable" : "gentle-ai-manager-absent",
    "warning", statePath,
  ));

  return evidence(
    PROVIDER_GENTLE_AI,
    observedAt,
    unavailable ? "unavailable" : "verified",
    [...claims.values()],
    sources,
    diagnostics,
    version.status === "absent" ? undefined : version.version,
  );
}

async function inspectGentleAiCarrier(
  group: readonly ResolvedCarrier[],
  personaTargets: ReadonlySet<GentleAiCarrierTarget>,
  orphanedPersonaTargets: ReadonlySet<GentleAiCarrierTarget>,
  conservative: boolean,
  claims: Map<string, OwnershipClaim>,
  sources: OwnershipSourceSnapshot[],
  diagnostics: OwnershipEvidenceDiagnostic[],
): Promise<void> {
  const representative = [...group].sort((a, b) => Number(a.identity.blocked) - Number(b.identity.blocked)
    || compareText(a.identity.absolutePath, b.identity.absolutePath))[0]!;
  const path = representative.identity.canonicalPath;
  const current: FileRead = representative.identity.blocked ? { kind: "invalid" } : await stableFile(path);
  const resourceIds = [...new Set(group.flatMap(({ resourceId }) => resourceId ? [resourceId] : []))]
    .sort(compareText);
  let regions: ReturnType<typeof inspectManagedRegions>["spans"] = [];
  let malformed = false;
  if (current.kind === "ok" && group.every(({ identity }) =>
    identity.exists && (!identity.inodeKey || identity.inodeKey === current.source.identityKey))) {
    sources.push(current.source);
    const inspection = inspectManagedRegions(current.content);
    malformed = inspection.diagnostics.some(({ owner }) => owner === "gentle-ai");
    regions = inspection.spans.filter(({ owner }) => owner === "gentle-ai");
  } else if (conservative || group.some(({ carrier }) => personaTargets.has(carrier.targetId))) {
    diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-carrier-unobserved", "warning", path));
  }
  if (malformed) {
    diagnostics.push(diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-regions-malformed", "warning", path));
    for (const resourceId of resourceIds) setWholeClaim(claims, resourceId);
    return;
  }
  for (const resourceId of resourceIds) {
    for (const { id: regionId } of regions) {
      setRegionClaim(claims, resourceId, regionId);
    }
  }
  if (
    regions.filter(({ id }) => id === "gentle-ai:persona").length === 1 &&
    group.some(({ carrier }) => orphanedPersonaTargets.has(carrier.targetId))
  ) {
    diagnostics.push(diagnostic(
      PROVIDER_GENTLE_AI,
      "gentle-ai-persona-orphaned",
      "warning",
      path,
    ));
  }

  if (conservative || group.some(({ identity }) => identity.blocked)) {
    for (const resourceId of resourceIds) setWholeClaim(claims, resourceId);
    return;
  }
  const active = group.filter(({ carrier }) => personaTargets.has(carrier.targetId));
  if (active.length === 0) return;
  const hasPersonaRegion = regions.some(({ id }) => id === "gentle-ai:persona");
  for (const resourceId of resourceIds) {
    if (active.some(({ carrier }) => WHOLE_FILE_TARGETS.has(carrier.targetId))) {
      setWholeClaim(claims, resourceId);
    } else {
      setRegionClaim(claims, resourceId, "gentle-ai:persona");
    }
  }
  if (!hasPersonaRegion && active.every(({ carrier }) => !WHOLE_FILE_TARGETS.has(carrier.targetId))) {
    diagnostics.push(diagnostic(
      PROVIDER_GENTLE_AI, "gentle-ai-persona-region-unobserved", "warning", path,
    ));
  }
}

function setWholeClaim(claims: Map<string, OwnershipClaim>, resourceId: string): void {
  const claimId = `gentle-ai:whole:${resourceId}`;
  claims.set(claimId, { claimId, ownerId: "gentle-ai", resourceId, ancestorResourceIds: [], mode: "whole-file" });
}

function setRegionClaim(claims: Map<string, OwnershipClaim>, resourceId: string, regionId: string): void {
  const claimId = `gentle-ai:region:${regionId}:${resourceId}`;
  claims.set(claimId, {
    claimId, ownerId: "gentle-ai", resourceId, ancestorResourceIds: [], mode: "managed-region", regionId,
  });
}

async function resolveCarrier(carrier: CanonicalLocalManagerCarrier): Promise<ResolvedCarrier> {
  const identity = await inspectFilesystemIdentity(carrier.identityInput);
  return {
    carrier,
    identity,
    resourceId: primaryFilesystemResourceKey(identity.resourceKeys),
    physicalKey: identity.inodeKey ?? `path:${identity.comparisonPath}`,
  };
}

async function stableFile(path: string): Promise<FileRead> {
  try {
    const before = await lstat(path);
    if (!before.isFile()) return { kind: "invalid" };
    const bytes = await readFile(path);
    const after = await lstat(path);
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino
      || before.size !== after.size || before.mtimeMs !== after.mtimeMs) return { kind: "invalid" };
    return {
      kind: "ok",
      content: bytes.toString("utf8"),
      source: {
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        identityKey: `inode:${after.dev}:${after.ino}`,
      },
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "invalid" };
  }
}

async function observeVersion(
  observer: () => Promise<GentleAiVersionObservation>,
): Promise<GentleAiVersionObservation> {
  try {
    const value = await observer();
    if (value.status === "absent") return value;
    const sources = dedupeSources(value.sources.filter(validSource));
    if (value.status === "present-unverified" || value.version.length === 0 || sources.length === 0) {
      return { status: "present-unverified", ...(value.version ? { version: value.version } : {}), sources };
    }
    return { ...value, sources };
  } catch {
    return { status: "present-unverified", sources: [] };
  }
}

async function observeCompatibility(
  provider: LocalManagerOwnershipEvidenceOptions["gentleAiCompatibilityDecision"],
): Promise<CompatibilityDecision | undefined> {
  if (!provider) return undefined;
  try {
    const decision = await provider();
    return decision && typeof decision.status === "string" && decision.provenance
      ? decision : undefined;
  } catch {
    return { status: "incompatible", provenance: { status: "unverified" }, gaps: ["compatibility-evidence"], pilot: "no-go" };
  }
}

function compatibilityDiagnostics(
  decision: CompatibilityDecision | undefined,
): OwnershipEvidenceDiagnostic[] {
  if (!decision || decision.status === "compatible" && decision.pilot === "go" && decision.gaps.length === 0) return [];
  return [diagnostic(PROVIDER_GENTLE_AI, `gentle-ai-compatibility-${decision.status}`, "warning")];
}

function isVerifiedCompatible(decision: CompatibilityDecision, version: string): boolean {
  return decision.status === "compatible" && decision.pilot === "go" && decision.gaps.length === 0
    && decision.provenance.status === "verified" && decision.provenance.version === version
    && /^[a-f0-9]{40}$/i.test(decision.provenance.releaseCommit ?? "");
}

function versionDiagnostics(
  version: GentleAiVersionObservation,
  supported: readonly string[],
): OwnershipEvidenceDiagnostic[] {
  if (version.status === "absent") return [];
  if (version.status === "present-unverified") {
    return [diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-version-unverified", "warning", version.sources[0]?.path)];
  }
  return supported.includes(version.version)
    ? []
    : [diagnostic(PROVIDER_GENTLE_AI, "gentle-ai-version-unsupported", "warning", version.sources[0]?.path)];
}

export function parseGentleAiState(content: string): GentleAiState | undefined {
  try {
    const value: unknown = JSON.parse(content);
    if (!isRecord(value)
      || !stringArray(value.installed_agents)
      || (value.selection_configured !== undefined && typeof value.selection_configured !== "boolean")
      || (value.components !== undefined && !stringArray(value.components))
      || (value.persona !== undefined && typeof value.persona !== "string")) return undefined;
    const persona = value.persona ?? "";
    if (!KNOWN_PERSONAS.has(persona)) return undefined;
    return {
      installedAgents: value.installed_agents,
      selectionConfigured: value.selection_configured === true,
      ...(value.components ? { components: value.components } : {}),
      persona,
    };
  } catch {
    return undefined;
  }
}

function evidence(
  providerId: string,
  observedAt: string,
  state: OwnershipEvidenceState,
  claims: readonly OwnershipClaim[],
  sources: readonly OwnershipSourceSnapshot[],
  diagnostics: readonly OwnershipEvidenceDiagnostic[],
  providerVersion?: string,
): OwnershipEvidenceBatch {
  return {
    providerId,
    observedAt,
    state,
    providerVersion,
    claims: [...claims].sort((a, b) => compareText(a.claimId, b.claimId)),
    portableClaims: [],
    sources: dedupeSources(sources),
    diagnostics: dedupeDiagnostics(diagnostics),
  };
}

function stateOf(diagnostics: readonly OwnershipEvidenceDiagnostic[]): OwnershipEvidenceState {
  const blocks = diagnostics.filter(({ severity }) => severity === "block");
  if (blocks.length === 0) return "verified";
  return blocks.some(({ code }) => code.includes("version-") || code === "gentle-ai-agent-unknown")
    ? "unsupported"
    : "malformed";
}

function orderedCarriers(carriers: readonly ResolvedCarrier[]): ResolvedCarrier[] {
  return [...carriers].sort((a, b) => compareText(
    `${a.carrier.targetId}\0${a.physicalKey}\0${a.resourceId}\0${Number(a.identity.blocked)}\0${a.identity.absolutePath}`,
    `${b.carrier.targetId}\0${b.physicalKey}\0${b.resourceId}\0${Number(b.identity.blocked)}\0${b.identity.absolutePath}`,
  ));
}

function dedupeSources(sources: readonly OwnershipSourceSnapshot[]): OwnershipSourceSnapshot[] {
  const result: OwnershipSourceSnapshot[] = [];
  const ordered = [...sources].sort((a, b) => compareText(a.path, b.path)
    || compareText(a.sha256, b.sha256)
    || Number(!a.identityKey) - Number(!b.identityKey)
    || compareText(a.identityKey ?? "", b.identityKey ?? ""));
  for (const source of ordered) {
    if (result.some((item) => item.sha256 === source.sha256 && (item.path === source.path
      || (Boolean(item.identityKey) && item.identityKey === source.identityKey)))) continue;
    result.push(source);
  }
  return result;
}

function dedupeDiagnostics(
  diagnostics: readonly OwnershipEvidenceDiagnostic[],
): OwnershipEvidenceDiagnostic[] {
  const result = new Map<string, OwnershipEvidenceDiagnostic>();
  for (const item of diagnostics) {
    result.set(`${item.code}\0${item.severity}\0${item.sourcePath ?? ""}`, item);
  }
  return [...result.values()].sort((a, b) => compareText(
    `${a.code}\0${a.sourcePath ?? ""}`,
    `${b.code}\0${b.sourcePath ?? ""}`,
  ));
}

function diagnostic(
  providerId: string,
  code: string,
  severity: "warning" | "block",
  sourcePath?: string,
): OwnershipEvidenceDiagnostic {
  return { providerId, code, severity, ...(sourcePath ? { sourcePath } : {}) };
}

function compareCarrierGroups(left: readonly ResolvedCarrier[], right: readonly ResolvedCarrier[]): number {
  return compareText(left[0]?.physicalKey ?? "", right[0]?.physicalKey ?? "");
}

function validSource(value: OwnershipSourceSnapshot): boolean {
  return typeof value.path === "string" && value.path.length > 0
    && typeof value.sha256 === "string" && value.sha256.length > 0;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isCarrierTarget(value: string): value is GentleAiCarrierTarget {
  return value === "codex" || value === "gemini-cli" || value === "claude-code" || value === "antigravity";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Narrows manager evidence to what can affect a write to `written`: it drops the claims,
 * file snapshots and diagnostics that belong only to other carrier files (another agent's
 * instruction file), and keeps everything else — the manager version and state sources, every
 * diagnostic without a path, the batch state, and anything about `written` itself. Blocking
 * evidence is unaffected: preflight decides on the full batches before this narrowing. */
export function scopeManagerEvidenceToWrite<Batch extends Omit<OwnershipEvidenceBatch, "observedAt">>(
  evidence: readonly Batch[],
  written: readonly FilesystemIdentitySnapshot[],
  carriers: readonly FilesystemIdentitySnapshot[],
): Batch[] {
  const own = new Set(written.flatMap(({ resourceKeys }) => resourceKeys));
  const foreign = carriers.filter(({ resourceKeys }) => !resourceKeys.some((key) => own.has(key)));
  const keys = new Set(foreign.flatMap(({ resourceKeys }) => resourceKeys));
  const paths = new Set(foreign.flatMap(({ absolutePath, canonicalPath }) => [absolutePath, canonicalPath]));
  return evidence.map((batch) => ({
    ...batch,
    claims: batch.claims.filter(({ resourceId }) => !keys.has(resourceId)),
    sources: batch.sources.filter(({ path, identityKey }) => !paths.has(path) && !(identityKey && keys.has(identityKey))),
    diagnostics: batch.diagnostics.filter(({ sourcePath }) => !sourcePath || !paths.has(sourcePath)),
  }));
}

export interface GentleAiCompatibilityCheckOptions {
  home: string;
  observeGentleAi: () => Promise<GentleAiVersionObservation>;
  supportedGentleAiVersions: readonly string[];
  fileScopedGentleAiVersions?: readonly FileScopedGentleAiVersion[];
  fileScopedGentleAiContracts?: readonly GentleAiCarrierContract[];
  allow5xContract?: boolean;
}

export interface GentleAiWriteBlocker {
  code:
    | "version-unverified"
    | "version-unsupported"
    | "carrier-not-admitted"
    | "state-missing"
    | "state-unreadable"
    | "state-corrupt"
    | "blocking-installed-agent"
    | "active-whole-file-persona";
  version?: string;
  carrierPath: string;
  reason: string;
  nextAction: string;
}

export interface OwnershipBlockExplanation {
  code: string;
  provider?: string;
  version?: string;
  carrierPath?: string;
  reason: string;
  nextAction: string;
}

// gentle-ai records installed_agents and persona only on a real install or sync; its
// --dry-run modes leave them unset. Neither is run from here: both rewrite agent files.
const STATE_CONSEQUENCE = "Without it Gentlesmith cannot tell which agent files and regions gentle-ai owns, so every write to a file gentle-ai may manage is refused.";
const STATE_REMEDY = "Run gentle-ai sync (preview it first with gentle-ai sync --dry-run) to rewrite the state for your installed agents; if the state still lacks them, rerun gentle-ai install for those agents. Then check again.";

async function matchesCarrierFile(targets: readonly string[], carrierAbs: string): Promise<boolean> {
  if (targets.includes(carrierAbs)) return true;
  const carrierStat = await lstat(carrierAbs).catch(() => undefined);
  if (!carrierStat) return false;
  for (const target of targets) {
    const targetStat = await lstat(target).catch(() => undefined);
    if (targetStat && targetStat.dev === carrierStat.dev && targetStat.ino === carrierStat.ino) {
      return true;
    }
  }
  return false;
}

async function wholeFilePersonaBlocker(
  state: GentleAiState,
  home: string,
  path: string,
  written: string,
  version?: string,
): Promise<GentleAiWriteBlocker | undefined> {
  const personaActive = state.persona !== "custom"
    && (!state.selectionConfigured || state.components === undefined || state.components.includes("persona"));
  if (!personaActive) return undefined;
  const targets = [...new Set([resolve(path), resolve(written)])];
  const wholeCarriers: Array<{ agent: GentleAiCarrierTarget; rel: string }> = [
    { agent: "codex", rel: ".codex/AGENTS.md" },
    { agent: "gemini-cli", rel: ".gemini/GEMINI.md" },
  ];
  for (const carrier of wholeCarriers) {
    if (!state.installedAgents.includes(carrier.agent)) continue;
    const carrierAbs = resolve(home, carrier.rel);
    if (await matchesCarrierFile(targets, carrierAbs)) {
      const label = version ? `gentle-ai ${version}` : "gentle-ai";
      return {
        code: "active-whole-file-persona",
        ...(version ? { version } : {}),
        carrierPath: written,
        reason: `${label} claims whole-file ownership of ${written} because its persona is ${state.persona || "active"} (not custom), so writes to it are blocked.`,
        nextAction: "Switch gentle-ai persona to custom (or disable the persona component), then preview again.",
      };
    }
  }
  return undefined;
}

/** Shared read-only compatibility check mirroring ownership evidence rules across `status` and
 * `guide --check`. Never executes the gentle-ai binary or writes to disk. */
export async function checkGentleAiWriteBlocker(
  options: GentleAiCompatibilityCheckOptions,
  path: string,
  written: string = path,
): Promise<GentleAiWriteBlocker | undefined> {
  const version = await options.observeGentleAi();
  const statePath = join(options.home, ".gentle-ai", "state.json");
  if (version.status === "absent") {
    try {
      const raw = await readFile(statePath, "utf8");
      const parsed = parseGentleAiState(raw);
      return parsed ? await wholeFilePersonaBlocker(parsed, options.home, path, written) : undefined;
    } catch {
      return undefined;
    }
  }
  const supported = options.supportedGentleAiVersions.join(", ");
  if (version.status === "present-unverified") {
    return {
      code: "version-unverified",
      ...(version.version ? { version: version.version } : {}),
      carrierPath: written,
      reason: `gentle-ai${version.version ? ` ${version.version}` : ""} is installed but its version could not be verified (supported: ${supported}); ownership checks block writes until a verified supported release is installed.`,
      nextAction: "Install a verified supported gentle-ai release, then check again with gentlesmith guide --check.",
    };
  }
  const listed = options.supportedGentleAiVersions.includes(version.version);
  const contractInput = {
    version: version.version,
    home: options.home,
    fileScopedVersions: options.fileScopedGentleAiVersions,
    contracts: options.fileScopedGentleAiContracts,
    allow5xContract: options.allow5xContract,
  };
  const candidate = listed ? undefined : fileScopedGentleAiContract({ ...contractInput, path });
  const writtenContract = candidate ? fileScopedGentleAiContract({ ...contractInput, path: written }) : undefined;
  const fileScoped = candidate && writtenContract?.file === candidate.file ? candidate : undefined;
  if (!listed && !fileScoped) {
    const allow5x = options.allow5xContract
      ?? (options.fileScopedGentleAiContracts !== undefined || options.fileScopedGentleAiVersions === FILE_SCOPED_GENTLE_AI_VERSIONS);
    const knownFileScoped = (options.fileScopedGentleAiVersions ?? []).some((entry) => entry.version === version.version)
      || (allow5x && isContractAdmittedGentleAi5xVersion(version.version));
    if (knownFileScoped) {
      return {
        code: "carrier-not-admitted",
        version: version.version,
        carrierPath: written,
        reason: `gentle-ai ${version.version} is not a supported version for ${written} (5.x contract admits ~/.claude/CLAUDE.md and ~/AGENTS.md only; supported globally: ${supported}); ownership checks block writes to this carrier.`,
        nextAction: "Keep this carrier managed by gentle-ai or run gentlesmith guide --check for details.",
      };
    }
    return {
      code: "version-unsupported",
      version: version.version,
      carrierPath: written,
      reason: `gentle-ai ${version.version} is not a supported version for ${written} (supported: ${supported}; 5.x contract >= 5.1.0 admits ~/.claude/CLAUDE.md and ~/AGENTS.md); ownership checks block writes until a supported release is installed.`,
      nextAction: "Install a supported gentle-ai release, then check again with gentlesmith guide --check.",
    };
  }
  const subject = `gentle-ai ${version.version} state (${statePath})`;
  let state: string;
  try { state = await readFile(statePath, "utf8"); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        code: "state-missing",
        version: version.version,
        carrierPath: written,
        reason: `${subject} is missing. ${STATE_CONSEQUENCE} ${STATE_REMEDY}`,
        nextAction: STATE_REMEDY,
      };
    }
    return {
      code: "state-unreadable",
      version: version.version,
      carrierPath: written,
      reason: `${subject} cannot be read (${code ?? "unknown error"}); restore read access to it. ${STATE_CONSEQUENCE}`,
      nextAction: `Restore read access to ${statePath} and check again.`,
    };
  }
  const parsed = parseGentleAiState(state);
  if (parsed === undefined) {
    return {
      code: "state-corrupt",
      version: version.version,
      carrierPath: written,
      reason: `${subject} is corrupt: it is not valid JSON or lacks the installed agent list and a known persona. ${STATE_CONSEQUENCE} ${STATE_REMEDY}`,
      nextAction: STATE_REMEDY,
    };
  }
  const blocking = fileScoped ? blockingInstalledAgents(fileScoped, parsed.installedAgents) : [];
  if (blocking.length > 0) {
    return {
      code: "blocking-installed-agent",
      version: version.version,
      carrierPath: written,
      reason: `gentle-ai ${version.version} is supported for ${path} only while ${blocking.join(", ")} is not installed: that agent writes this file in ${version.version} and Gentlesmith does not model its ownership, so writes to it are blocked.`,
      nextAction: `Remove ${blocking.join(", ")} from gentle-ai or keep ${path} managed by gentle-ai.`,
    };
  }
  return await wholeFilePersonaBlocker(parsed, options.home, path, written, version.version);
}

/** Derives a concise, human-readable explanation when ownership preflight blocks on a
 * `gentle-ai` whole-file claim, reusing the already-collected evidence batch with zero extra I/O. */
export function explainGentleAiPreflightBlock(input: {
  blockCodes: readonly string[];
  diagnostics?: readonly { code: string; severity: "warning" | "block"; subject: string }[];
  evidence?: readonly OwnershipEvidenceBatch[];
  carrierPath?: string;
  home: string;
  supportedGentleAiVersions?: readonly string[];
  fileScopedGentleAiVersions?: readonly FileScopedGentleAiVersion[];
  fileScopedGentleAiContracts?: readonly GentleAiCarrierContract[];
  allow5xContract?: boolean;
}): OwnershipBlockExplanation | undefined {
  if (!input.blockCodes.includes("whole-file-intersection") || !input.evidence) return undefined;
  const gentleAi = input.evidence.find(({ providerId }) => providerId === PROVIDER_GENTLE_AI);
  if (!gentleAi) return undefined;
  const wholeClaimIds = new Set(
    gentleAi.claims.filter(({ mode }) => mode === "whole-file").map(({ claimId }) => claimId),
  );
  if (wholeClaimIds.size === 0) return undefined;
  if (input.diagnostics && !input.diagnostics.some((diag) =>
    diag.severity === "block"
    && diag.code === "whole-file-intersection"
    && diag.subject.split(",").some((claimId) => wholeClaimIds.has(claimId))
  )) {
    return undefined;
  }
  const version = gentleAi.providerVersion;
  const carrierPath = input.carrierPath;
  const carrierLabel = carrierPath ?? "this carrier";
  const statePath = join(input.home, ".gentle-ai", "state.json");
  const supported = (input.supportedGentleAiVersions ?? SUPPORTED_GENTLE_AI_VERSIONS).join(", ");
  const hasDiag = (code: string, matchPath?: string) => gentleAi.diagnostics.some((item) =>
    item.code === code && (!matchPath || !item.sourcePath || resolve(item.sourcePath) === resolve(matchPath)));

  const build = (reason: string, nextAction: string): OwnershipBlockExplanation => ({
    code: "whole-file-intersection",
    provider: PROVIDER_GENTLE_AI,
    ...(version ? { version } : {}),
    ...(carrierPath ? { carrierPath } : {}),
    reason,
    nextAction,
  });

  if (hasDiag("gentle-ai-regions-malformed", carrierPath)) {
    return build(
      `${carrierLabel} contains malformed gentle-ai managed-region markers, so ownership degraded to whole-file.`,
      `Repair the unbalanced gentle-ai markers in ${carrierLabel}, then preview again.`,
    );
  }
  if (hasDiag("gentle-ai-carrier-identity-unverifiable", carrierPath)) {
    return build(
      `${carrierLabel} has an unverifiable filesystem identity, so gentle-ai ownership degraded to whole-file.`,
      `Ensure ${carrierLabel} is a regular file inside your home directory, then preview again.`,
    );
  }
  if (hasDiag("gentle-ai-version-unverified")) {
    return build(
      `gentle-ai${version ? ` ${version}` : ""} is installed but its version could not be verified, so ownership degraded to whole-file for ${carrierLabel}.`,
      "Install a verified supported gentle-ai release, then run gentlesmith guide --check.",
    );
  }
  if (hasDiag("gentle-ai-state-unavailable")) {
    return build(
      `gentle-ai${version ? ` ${version}` : ""} state (${statePath}) is missing, so ownership degraded to whole-file for ${carrierLabel}.`,
      "Run gentle-ai sync (or gentle-ai install) to rewrite state.json, then preview again.",
    );
  }
  if (hasDiag("gentle-ai-state-unreadable")) {
    return build(
      `gentle-ai${version ? ` ${version}` : ""} state (${statePath}) cannot be read, so ownership degraded to whole-file for ${carrierLabel}.`,
      `Restore read access to ${statePath}, then preview again.`,
    );
  }
  if (hasDiag("gentle-ai-state-malformed")) {
    return build(
      `gentle-ai${version ? ` ${version}` : ""} state (${statePath}) is corrupt or malformed, so ownership degraded to whole-file for ${carrierLabel}.`,
      "Run gentle-ai sync (or gentle-ai install) to rewrite state.json, then preview again.",
    );
  }
  if (hasDiag("gentle-ai-compatibility-incompatible") || hasDiag("gentle-ai-compatibility-ambiguous")) {
    return build(
      `gentle-ai${version ? ` ${version}` : ""} compatibility check did not pass, so ownership degraded to whole-file for ${carrierLabel}.`,
      "Run gentlesmith guide --check for compatibility details.",
    );
  }
  if (hasDiag("gentle-ai-version-unsupported") && version) {
    const fileScopedVersions = input.fileScopedGentleAiVersions ?? FILE_SCOPED_GENTLE_AI_VERSIONS;
    const contract = carrierPath
      ? fileScopedGentleAiContract({
        version,
        home: input.home,
        path: carrierPath,
        fileScopedVersions,
        contracts: input.fileScopedGentleAiContracts,
        allow5xContract: input.allow5xContract,
      })
      : undefined;
    if (contract && contract.blockedWhenInstalled.length > 0) {
      return build(
        `gentle-ai ${version} is supported for ${carrierLabel} only while ${contract.blockedWhenInstalled.join(", ")} is not installed, so ownership degraded to whole-file.`,
        `Remove ${contract.blockedWhenInstalled.join(", ")} from gentle-ai or keep ${carrierLabel} managed by gentle-ai.`,
      );
    }
    const allow5x = input.allow5xContract
      ?? (input.fileScopedGentleAiContracts !== undefined || fileScopedVersions === FILE_SCOPED_GENTLE_AI_VERSIONS);
    const knownFileScoped = fileScopedVersions.some((entry) => entry.version === version)
      || (allow5x && isContractAdmittedGentleAi5xVersion(version));
    if (knownFileScoped) {
      return build(
        `gentle-ai ${version} is not supported for ${carrierLabel} (5.x contract admits ~/.claude/CLAUDE.md and ~/AGENTS.md only), so ownership degraded to whole-file.`,
        "Keep this carrier managed by gentle-ai or run gentlesmith guide --check for details.",
      );
    }
    return build(
      `gentle-ai ${version} is not a supported version for ${carrierLabel} (supported: ${supported}; 5.x contract >= 5.1.0 admits ~/.claude/CLAUDE.md and ~/AGENTS.md), so ownership degraded to whole-file.`,
      "Install a supported gentle-ai release or run gentlesmith guide --check for details.",
    );
  }
  return build(
    `gentle-ai${version ? ` ${version}` : ""} claims whole-file ownership of ${carrierLabel} (for example, an active non-custom persona on a whole-file carrier).`,
    "Switch gentle-ai persona to custom or run gentlesmith guide --check for details.",
  );
}

/** Formats an ownership preflight block message while keeping the blocking diagnostic codes intact. */
export function formatOwnershipPreflightBlock(
  prefix: string,
  blockCodes: readonly string[],
  explanation?: OwnershipBlockExplanation,
): string {
  const base = `${prefix}: ${blockCodes.join(", ")}`;
  if (!explanation) return base;
  return `${base} — ${explanation.reason} ${explanation.nextAction}`;
}
