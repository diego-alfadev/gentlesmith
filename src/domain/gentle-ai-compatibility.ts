import { resolve } from "node:path";

// Only releases whose instruction-file ownership was checked against upstream source. 4.0.0, 4.4.x and
// 4.5.x move owned content between files per agent and need per-carrier modelling before they can be listed.
export const SUPPORTED_GENTLE_AI_VERSIONS: readonly string[] = Object.freeze(["2.1.6", "4.1.0", "4.1.1", "4.2.0", "4.3.0", "4.3.1"]);

/** A release verified for one instruction file only, named by its path relative to HOME. Writes to
 * any other carrier under that release stay blocked. `blockedWhenInstalled` lists the gentle-ai agents
 * whose writer targets the file in that release but whose ownership Gentlesmith does not model. */
export interface FileScopedGentleAiVersion {
  version: string;
  releaseCommit: string;
  file: string;
  blockedWhenInstalled: readonly string[];
}

/** A carrier contract admitted by evidence (verified version + valid state + well-formed regions)
 * for a verified gentle-ai release line, named by its path relative to HOME. */
export interface GentleAiCarrierContract {
  file: string;
  blockedWhenInstalled: readonly string[];
}

// Checked against the v5.1.0 tag source:
// - .claude/CLAUDE.md: the claude adapter still writes ~/.claude/CLAUDE.md with markdown sections, and
//   the marker grammar and markdown section merge are unchanged since 4.3.1 (the adapter diff is only
//   the v4 to v5 module path).
// - AGENTS.md: the only writer of ~/AGENTS.md is the openclaw adapter (markdown sections, same marker
//   grammar), which Gentlesmith does not model, so the file is admitted only while openclaw is absent.
// Codex (~/.codex/AGENTS.md plus on-demand modules) and Gemini/Antigravity (imports into ~/.gemini)
// move owned content between files and are deliberately not listed.
export const FILE_SCOPED_GENTLE_AI_VERSIONS: readonly FileScopedGentleAiVersion[] = Object.freeze([
  Object.freeze({ version: "5.1.0", releaseCommit: "d64b1c1baa22cf34d3a8da29050d57103a07cf6a", file: ".claude/CLAUDE.md", blockedWhenInstalled: Object.freeze([]) }),
  Object.freeze({ version: "5.1.0", releaseCommit: "d64b1c1baa22cf34d3a8da29050d57103a07cf6a", file: "AGENTS.md", blockedWhenInstalled: Object.freeze(["openclaw"]) }),
]);

/** Verified section-marker carriers admitted for strict stable gentle-ai 5.x releases (>= 5.1.0, < 6.0.0).
 * Multi-file 5.x carriers (~/.codex/AGENTS.md, ~/.gemini/GEMINI.md) remain deliberately excluded. */
export const FILE_SCOPED_GENTLE_AI_5X_CONTRACTS: readonly GentleAiCarrierContract[] = Object.freeze([
  Object.freeze({ file: ".claude/CLAUDE.md", blockedWhenInstalled: Object.freeze([]) }),
  Object.freeze({ file: "AGENTS.md", blockedWhenInstalled: Object.freeze(["openclaw"]) }),
]);

const STRICT_FIVE_X_SEMVER = /^5\.([1-9]\d*)\.(0|[1-9]\d*)$/;

/** True for strict stable gentle-ai 5.x semver releases >= 5.1.0 and < 6.0.0 (no prerelease/build tags). */
export function isContractAdmittedGentleAi5xVersion(version: string): boolean {
  return STRICT_FIVE_X_SEMVER.test(version);
}

/** The file-scoped entry for `version` whose file is `path` under `home`, if any. */
export function fileScopedGentleAiVersion(
  entries: readonly FileScopedGentleAiVersion[], version: string, home: string, path: string,
): FileScopedGentleAiVersion | undefined {
  const target = resolve(path);
  return entries.find((entry) => entry.version === version && resolve(home, entry.file) === target);
}

/** Installed agents that keep a file-scoped entry or carrier contract blocked. */
export function blockingInstalledAgents(
  entry: Pick<FileScopedGentleAiVersion, "blockedWhenInstalled">, installedAgents: readonly string[],
): string[] {
  return entry.blockedWhenInstalled.filter((agent) => installedAgents.includes(agent));
}

export interface FileScopedGentleAiContractInput {
  version: string;
  home: string;
  path: string;
  fileScopedVersions?: readonly FileScopedGentleAiVersion[];
  contracts?: readonly GentleAiCarrierContract[];
  allow5xContract?: boolean;
}

export interface MatchedGentleAiCarrierContract extends GentleAiCarrierContract {
  source: "pinned" | "contract-5x";
}

/** Resolves a carrier contract for `version` at `path` under `home`.
 * Exact entries in `fileScopedVersions` are checked first. When no exact entry matches, strict
 * stable 5.x releases (>= 5.1.0, < 6.0.0) are admitted against `contracts` only when enabled
 * (`allow5xContract: true`, custom `contracts`, or the default `FILE_SCOPED_GENTLE_AI_VERSIONS` list).
 * Explicit caller overrides such as `fileScopedVersions: []` keep 5.x contract admission disabled. */
export function fileScopedGentleAiContract(
  input: FileScopedGentleAiContractInput,
): MatchedGentleAiCarrierContract | undefined {
  const entries = input.fileScopedVersions ?? [];
  const pinned = fileScopedGentleAiVersion(entries, input.version, input.home, input.path);
  if (pinned) {
    return { file: pinned.file, blockedWhenInstalled: pinned.blockedWhenInstalled, source: "pinned" };
  }
  const allow5x = input.allow5xContract
    ?? (input.contracts !== undefined || input.fileScopedVersions === FILE_SCOPED_GENTLE_AI_VERSIONS);
  if (!allow5x || !isContractAdmittedGentleAi5xVersion(input.version)) return undefined;
  const target = resolve(input.path);
  const contracts = input.contracts ?? FILE_SCOPED_GENTLE_AI_5X_CONTRACTS;
  const matched = contracts.find((contract) => resolve(input.home, contract.file) === target);
  return matched ? { ...matched, source: "contract-5x" } : undefined;
}

export type GentleAiCarrierAdmission =
  | { admitted: true; mode: "global" | "pinned-file-scoped" | "contract-5x"; contract?: GentleAiCarrierContract }
  | {
      admitted: false;
      code: "version-unsupported" | "carrier-not-admitted" | "blocking-installed-agent";
      blockingAgents?: readonly string[];
    };

/** Evaluates whether a verified gentle-ai version is admitted on `path` given `installedAgents`. */
export function admitGentleAiCarrierByContract(
  input: FileScopedGentleAiContractInput & {
    installedAgents: readonly string[];
    supportedVersions?: readonly string[];
  },
): GentleAiCarrierAdmission {
  if ((input.supportedVersions ?? []).includes(input.version)) {
    return { admitted: true, mode: "global" };
  }
  const contract = fileScopedGentleAiContract(input);
  if (!contract) {
    const allow5x = input.allow5xContract
      ?? (input.contracts !== undefined || input.fileScopedVersions === FILE_SCOPED_GENTLE_AI_VERSIONS);
    const knownFileScopedVersion = (input.fileScopedVersions ?? []).some((entry) => entry.version === input.version)
      || (allow5x && isContractAdmittedGentleAi5xVersion(input.version));
    return {
      admitted: false,
      code: knownFileScopedVersion ? "carrier-not-admitted" : "version-unsupported",
    };
  }
  const blocking = blockingInstalledAgents(contract, input.installedAgents);
  if (blocking.length > 0) {
    return { admitted: false, code: "blocking-installed-agent", blockingAgents: blocking };
  }
  return {
    admitted: true,
    mode: contract.source === "pinned" ? "pinned-file-scoped" : "contract-5x",
    contract: { file: contract.file, blockedWhenInstalled: contract.blockedWhenInstalled },
  };
}

export type CompatibilityStatus ="compatible" | "incompatible" | "ambiguous";
export type GentleAiProvenanceStatus = "verified" | "missing" | "dirty" | "unverified" | "conflicting";

export interface GentleAiProvenance {
  status: GentleAiProvenanceStatus;
  version?: string;
  releaseCommit?: string;
}

export interface CompatibilityEvidence {
  stateSchema: boolean;
  carrierMapping: boolean;
  markerValidity: boolean;
  scopeAndHashes: boolean;
  v25v26History: boolean;
  rollbackSemantics: boolean;
  contractFingerprint?: string;
  observedContractFingerprint?: string;
}

export interface CompatibilityDecision {
  status: CompatibilityStatus;
  provenance: GentleAiProvenance;
  contractFingerprint?: string;
  gaps: readonly string[];
  pilot: "go" | "no-go";
}

export function assessGentleAiCompatibility(input: { provenance: GentleAiProvenance; evidence: CompatibilityEvidence }): CompatibilityDecision {
  const gaps = evidenceGaps(input.evidence);
  const provenance = input.provenance;
  const versionOnly = provenance.status === "verified" && (!provenance.version || !provenance.releaseCommit);
  const ambiguous = provenance.status === "missing" || provenance.status === "dirty" || provenance.status === "unverified" || versionOnly;
  const status: CompatibilityStatus = ambiguous ? "ambiguous" : provenance.status === "conflicting" || gaps.length > 0 ? "incompatible" : "compatible";
  return { status, provenance, ...(input.evidence.contractFingerprint ? { contractFingerprint: input.evidence.contractFingerprint } : {}), gaps, pilot: status === "compatible" ? "go" : "no-go" };
}

function evidenceGaps(evidence: CompatibilityEvidence): string[] {
  const checks: [string, boolean][] = [
    ["state-schema", evidence.stateSchema], ["carrier-mapping", evidence.carrierMapping], ["marker-validity", evidence.markerValidity],
    ["scope-and-hashes", evidence.scopeAndHashes], ["v2.5-v2.6-history", evidence.v25v26History], ["rollback-semantics", evidence.rollbackSemantics],
  ];
  if (evidence.contractFingerprint !== evidence.observedContractFingerprint) checks.push(["contract-fingerprint", false]);
  return checks.filter(([, passed]) => !passed).map(([gap]) => gap).sort();
}

export type ManagedUpdateOwner = "gentle-ai" | "gentlesmith-overlay" | "user" | "ambiguous";
export interface ManagedUpdateRegion { id: string; owner?: Exclude<ManagedUpdateOwner, "ambiguous">; source: string; sha256: string; }
export interface OwnedManagedUpdateRegion extends Omit<ManagedUpdateRegion, "owner"> { owner: ManagedUpdateOwner; preserved: boolean; }
export type UpstreamCapability = "odd-default" | "explicit-sdd" | "user-owned-rdd" | "configured-tdd" | "work-unit-delivery";

export function classifyManagedUpdateRegions(regions: readonly ManagedUpdateRegion[]): readonly OwnedManagedUpdateRegion[] {
  return regions.map((region) => ({ ...region, owner: region.owner ?? "ambiguous", preserved: region.owner !== "gentlesmith-overlay" }));
}

export function observeUpstreamCapabilities(capabilities: readonly UpstreamCapability[]): readonly { capability: UpstreamCapability; owner: "upstream-observation" }[] {
  return [...new Set(capabilities)].sort().map((capability) => ({ capability, owner: "upstream-observation" }));
}

export interface ManagedUpdateAsset { target: "claude" | "codex" | "antigravity"; scope: "global" | "workspace"; path: string; sha256: string; }
export type ManagedUpdateMarkerText = "<!-- gentle-ai:managed -->" | "<!-- gentlesmith:overlay -->" | "<!-- user:preserved -->";
export type ManagedUpdateMarkerType = "gentle-ai-managed" | "gentlesmith-overlay" | "user-preserved";
export interface ManagedUpdateMarker extends ManagedUpdateAsset { marker: ManagedUpdateMarkerText; }
export interface ManagedUpdateState { path: string; sha256: string; }
export interface CapturedManagedUpdateEvidence {
  provenance: { before: GentleAiProvenance & Record<string, string>; after: GentleAiProvenance & Record<string, string | readonly string[]> };
  assets: readonly ManagedUpdateAsset[];
  markers: readonly ManagedUpdateMarker[];
  state: Readonly<Record<"before" | "after", ManagedUpdateState>>;
  conclusions: readonly string[];
  gaps: readonly string[];
}

export function captureManagedUpdateEvidence(input: CapturedManagedUpdateEvidence): CapturedManagedUpdateEvidence {
  const key = (asset: ManagedUpdateAsset) => `${asset.target}\u0000${asset.scope}\u0000${asset.path}\u0000${asset.sha256}`;
  return { provenance: input.provenance, assets: [...input.assets].sort((a, b) => key(a).localeCompare(key(b))), markers: [...input.markers].sort((a, b) => `${key(a)}\u0000${a.marker}`.localeCompare(`${key(b)}\u0000${b.marker}`)), state: { before: input.state.before, after: input.state.after }, conclusions: [...input.conclusions].sort(), gaps: [...input.gaps].sort() };
}

export function parseManagedUpdateMarker(contents: string): { marker: ManagedUpdateMarkerText; markerType: ManagedUpdateMarkerType } | undefined {
  const marker = contents.match(/<!-- (gentle-ai:managed|gentlesmith:overlay|user:preserved) -->/)?.[0] as ManagedUpdateMarkerText | undefined;
  if (!marker) return undefined;
  const markerTypes: Record<ManagedUpdateMarkerText, ManagedUpdateMarkerType> = { "<!-- gentle-ai:managed -->": "gentle-ai-managed", "<!-- gentlesmith:overlay -->": "gentlesmith-overlay", "<!-- user:preserved -->": "user-preserved" };
  return { marker, markerType: markerTypes[marker] };
}
