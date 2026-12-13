import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { RuntimePaths } from "../../bin/runtime";
import { createGentleAiVersionObserver } from "../adapters/gentle-ai-version-observer";
import { parseGentleAiState, type GentleAiVersionObservation } from "../adapters/local-manager-ownership-evidence";
import { FILE_SCOPED_GENTLE_AI_VERSIONS, SUPPORTED_GENTLE_AI_VERSIONS } from "../domain/gentle-ai-compatibility";
import type { AgentId } from "../domain/load-rules";
import { observeDeploymentStatus, type TargetStatus } from "./deployment-status";

export type GentleAiUpdateStatus = "synced" | "synced-with-warnings" | "pending-sync" | "degraded";

export interface GentleAiUpdateTransition {
  fromVersion?: string;
  toVersion?: string;
  backupId: string;
  createdAt: string;
  fileCount?: number;
  source: string;
}

export interface GentleAiUpdateSyncBackup {
  backupId: string;
  createdAt: string;
  fileCount?: number;
  createdByVersion?: string;
}

export interface GentleAiUpdateBaseline {
  path: string;
  status: "compared" | "corrupt";
  versionChanged?: boolean;
  previousVersion?: string;
  digestChanged?: boolean;
  previousDigest?: string;
}

export interface GentleAiUpdateTargetSummary {
  name: string;
  agent: string;
  destination: string;
  enabled: boolean | null;
  mode: string;
  syncState: TargetStatus["syncState"];
  writeStatus: "write-ready" | "blocked" | "review-only";
  writeBlockedReason?: string;
  fileChange: "unchanged" | "modified" | "missing" | "unknown";
  fileChangeBasis: "baseline-sha256" | "mtime-vs-sync" | "none";
}

export interface GentleAiUpdateAudit {
  status: GentleAiUpdateStatus;
  binary: {
    status: GentleAiVersionObservation["status"];
    version?: string;
  };
  state: {
    status: "ok" | "missing" | "unreadable" | "corrupt";
    path: string;
    installedBinaryVersion?: string;
    managedAssetDigest?: string;
    lastSyncedAt?: string;
    persona?: string;
    installedAgents?: string[];
  };
  recentTransition?: GentleAiUpdateTransition;
  lastSyncBackup?: GentleAiUpdateSyncBackup;
  baseline?: GentleAiUpdateBaseline;
  targets: GentleAiUpdateTargetSummary[];
  notes: string[];
}

export interface BuildGentleAiUpdateAuditInput {
  home: string;
  runtimePaths: RuntimePaths;
  pathEnv?: string;
  cwd?: string;
  agents?: AgentId[];
  observeGentleAi?: () => Promise<GentleAiVersionObservation>;
}

interface ParsedBackupManifest {
  id: string;
  createdAt: string;
  createdAtMs: number;
  source: string;
  fileCount?: number;
  createdByVersion?: string;
}

interface ParsedBaselineFile {
  version?: string;
  managedAssetDigest?: string;
  files?: Record<string, string>;
}

const AGENT_TARGET_MATCH: Record<AgentId, readonly string[]> = {
  "claude-code": ["claude", "agents"],
  codex: ["codex", "agents"],
  opencode: ["opencode"],
  antigravity: ["antigravity"],
};

const SYNC_MTIME_TOLERANCE_MS = 2_000;

/** Strictly read-only audit of gentle-ai upgrade/sync state and target impact.
 * Never writes files, bootstraps runtime home, or executes the gentle-ai binary. */
export async function buildGentleAiUpdateAudit(
  input: BuildGentleAiUpdateAuditInput,
): Promise<GentleAiUpdateAudit | undefined> {
  const observeGentleAi = input.observeGentleAi
    ?? createGentleAiVersionObserver({ path: input.pathEnv ?? "", cwd: input.cwd ?? process.cwd() });
  const binaryObs = await observeGentleAi();
  const statePath = join(input.home, ".gentle-ai", "state.json");
  const stateInfo = await readGentleAiStateFile(statePath);
  const backups = await readRecentBackupManifests(join(input.home, ".gentle-ai", "backups"));

  const latestUpgrade = backups.find((item) => item.source === "upgrade");
  const latestSync = backups.find((item) => item.source === "sync");

  if (
    binaryObs.status === "absent"
    && stateInfo.status === "missing"
    && !latestUpgrade
    && !latestSync
  ) {
    return undefined;
  }

  const binary = {
    status: binaryObs.status,
    ...(binaryObs.status !== "absent" && binaryObs.version ? { version: binaryObs.version } : {}),
  };

  const recentTransition: GentleAiUpdateTransition | undefined = latestUpgrade
    ? {
      ...(latestUpgrade.createdByVersion ? { fromVersion: latestUpgrade.createdByVersion } : {}),
      ...(binary.version ?? stateInfo.installedBinaryVersion
        ? { toVersion: binary.version ?? stateInfo.installedBinaryVersion }
        : {}),
      backupId: latestUpgrade.id,
      createdAt: latestUpgrade.createdAt,
      ...(latestUpgrade.fileCount !== undefined ? { fileCount: latestUpgrade.fileCount } : {}),
      source: latestUpgrade.source,
    }
    : undefined;

  const lastSyncBackup: GentleAiUpdateSyncBackup | undefined = latestSync
    ? {
      backupId: latestSync.id,
      createdAt: latestSync.createdAt,
      ...(latestSync.fileCount !== undefined ? { fileCount: latestSync.fileCount } : {}),
      ...(latestSync.createdByVersion ? { createdByVersion: latestSync.createdByVersion } : {}),
    }
    : undefined;

  const baselinePath = join(input.runtimePaths.runtimeHome, "audit", "gentle-ai-baseline.json");
  const baselineResult = await readOptionalBaseline(
    baselinePath,
    binary.version ?? stateInfo.installedBinaryVersion,
    stateInfo.managedAssetDigest,
  );

  const deployment = await observeDeploymentStatus(input.runtimePaths, undefined, {
    home: input.home,
    observeGentleAi: async () => binaryObs,
    supportedGentleAiVersions: SUPPORTED_GENTLE_AI_VERSIONS,
    fileScopedGentleAiVersions: FILE_SCOPED_GENTLE_AI_VERSIONS,
  });

  const referenceSyncMs = parseTimestampMs(stateInfo.lastSyncedAt)
    ?? latestSync?.createdAtMs
    ?? latestUpgrade?.createdAtMs;

  const allowedTargetAgents = input.agents
    ? new Set(input.agents.flatMap((agentId) => AGENT_TARGET_MATCH[agentId]))
    : undefined;

  const targets: GentleAiUpdateTargetSummary[] = [];
  for (const target of deployment.targets) {
    if (allowedTargetAgents && (!target.agent || !allowedTargetAgents.has(target.agent))) continue;
    const writeStatus: GentleAiUpdateTargetSummary["writeStatus"] = target.writeBlockedReason
      ? "blocked"
      : target.enabled === true
          && (target.mode === "managed-block" || target.mode === "prepend")
          && target.syncState !== "unknown"
        ? "write-ready"
        : "review-only";
    const destination = target.destination ?? "";
    const change = destination
      ? await inspectTargetFileChange(destination, baselineResult?.parsed, referenceSyncMs)
      : { fileChange: "unknown" as const, fileChangeBasis: "none" as const };
    targets.push({
      name: target.name,
      agent: target.agent ?? "unknown",
      destination,
      enabled: target.enabled,
      mode: target.mode ?? "unknown",
      syncState: target.syncState,
      writeStatus,
      ...(target.writeBlockedReason ? { writeBlockedReason: target.writeBlockedReason } : {}),
      fileChange: change.fileChange,
      fileChangeBasis: change.fileChangeBasis,
    });
  }

  const notes: string[] = [];
  const binaryAheadOfState = binary.status === "verified"
    && binary.version !== undefined
    && stateInfo.status === "ok"
    && stateInfo.installedBinaryVersion !== undefined
    && binary.version !== stateInfo.installedBinaryVersion;

  if (binary.status === "present-unverified") {
    notes.push("gentle-ai binary is installed, but its version could not be verified from release provenance.");
  }
  if (stateInfo.status === "missing") {
    notes.push(`gentle-ai state (${statePath}) is missing; run gentle-ai sync or gentle-ai install to regenerate it.`);
  } else if (stateInfo.status === "unreadable") {
    notes.push(`gentle-ai state (${statePath}) cannot be read; restore read permissions to inspect sync state.`);
  } else if (stateInfo.status === "corrupt") {
    notes.push(`gentle-ai state (${statePath}) is corrupt or malformed; run gentle-ai sync or gentle-ai install to rewrite it.`);
  }

  if (binaryAheadOfState) {
    notes.push(
      `gentle-ai binary (${binary.version}) is ahead of state.json (${stateInfo.installedBinaryVersion}) — run gentle-ai sync to update managed assets (note: gentle-ai sync --dry-run may prompt interactively when an update is pending).`,
    );
  }

  const installedCount = stateInfo.installedAgents?.length ?? 0;
  if (
    stateInfo.status === "ok"
    && installedCount > 1
    && latestSync?.fileCount !== undefined
    && latestUpgrade?.fileCount !== undefined
    && latestSync.fileCount < latestUpgrade.fileCount
  ) {
    notes.push(
      `single-agent or partial sync skew possible: installed_binary_version (${stateInfo.installedBinaryVersion ?? "unknown"}) is global across ${installedCount} agents (${stateInfo.installedAgents!.join(", ")}), while the last sync snapshotted ${latestSync.fileCount} files vs ${latestUpgrade.fileCount} in pre-upgrade backup ${latestUpgrade.id}.`,
    );
  }

  if (baselineResult?.summary.status === "compared") {
    if (baselineResult.summary.digestChanged === false) {
      notes.push("managed_asset_digest is unchanged compared to the recorded baseline.");
    } else if (baselineResult.summary.digestChanged === true) {
      notes.push("managed_asset_digest changed compared to the recorded baseline; check per-target file status below.");
    }
  } else if (baselineResult?.summary.status === "corrupt") {
    notes.push(`recorded baseline (${baselinePath}) is not valid JSON and was ignored.`);
  }

  const hasBlockedTargets = targets.some((target) => target.writeStatus === "blocked");
  const hasDriftedTargets = targets.some((target) => target.syncState === "drifted");
  const degraded = binary.status === "present-unverified" || stateInfo.status !== "ok";
  const status: GentleAiUpdateStatus = degraded
    ? "degraded"
    : binaryAheadOfState
      ? "pending-sync"
      : hasBlockedTargets || hasDriftedTargets || notes.length > 0
        ? "synced-with-warnings"
        : "synced";

  return {
    status,
    binary,
    state: stateInfo,
    ...(recentTransition ? { recentTransition } : {}),
    ...(lastSyncBackup ? { lastSyncBackup } : {}),
    ...(baselineResult ? { baseline: baselineResult.summary } : {}),
    targets,
    notes,
  };
}

async function readGentleAiStateFile(statePath: string): Promise<GentleAiUpdateAudit["state"]> {
  let raw: string;
  try {
    raw = await readFile(statePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { status: code === "ENOENT" ? "missing" : "unreadable", path: statePath };
  }
  const parsedCore = parseGentleAiState(raw);
  if (!parsedCore) {
    return { status: "corrupt", path: statePath };
  }
  let rawObj: Record<string, unknown> = {};
  try {
    rawObj = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { status: "corrupt", path: statePath };
  }
  const installedBinaryVersion = typeof rawObj.installed_binary_version === "string" && rawObj.installed_binary_version.trim()
    ? rawObj.installed_binary_version.trim()
    : undefined;
  const managedAssetDigest = typeof rawObj.managed_asset_digest === "string" && rawObj.managed_asset_digest.trim()
    ? rawObj.managed_asset_digest.trim()
    : undefined;
  const lastSyncedAt = typeof rawObj.last_synced_at === "string" && rawObj.last_synced_at.trim()
    ? rawObj.last_synced_at.trim()
    : undefined;
  return {
    status: "ok",
    path: statePath,
    ...(installedBinaryVersion ? { installedBinaryVersion } : {}),
    ...(managedAssetDigest ? { managedAssetDigest } : {}),
    ...(lastSyncedAt ? { lastSyncedAt } : {}),
    persona: parsedCore.persona,
    installedAgents: [...parsedCore.installedAgents],
  };
}

async function readRecentBackupManifests(backupsDir: string): Promise<ParsedBackupManifest[]> {
  let entries;
  try {
    entries = await readdir(backupsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const manifests: ParsedBackupManifest[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(backupsDir, entry.name, "manifest.json");
    try {
      const raw = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
      const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : entry.name;
      const createdAt = typeof raw.created_at === "string" ? raw.created_at : "";
      const createdAtMs = parseTimestampMs(createdAt);
      const source = typeof raw.source === "string" ? raw.source : "";
      if (!createdAt || createdAtMs === undefined || !source) continue;
      const fileCount = typeof raw.file_count === "number" && Number.isFinite(raw.file_count)
        ? raw.file_count
        : undefined;
      const createdByVersion = typeof raw.created_by_version === "string" && raw.created_by_version.trim()
        ? raw.created_by_version.trim()
        : undefined;
      manifests.push({
        id,
        createdAt,
        createdAtMs,
        source,
        ...(fileCount !== undefined ? { fileCount } : {}),
        ...(createdByVersion ? { createdByVersion } : {}),
      });
    } catch {
      continue;
    }
  }
  return manifests.sort((a, b) => b.createdAtMs - a.createdAtMs);
}

async function readOptionalBaseline(
  baselinePath: string,
  currentVersion: string | undefined,
  currentDigest: string | undefined,
): Promise<{ summary: GentleAiUpdateBaseline; parsed?: ParsedBaselineFile } | undefined> {
  let raw: string;
  try {
    raw = await readFile(baselinePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { summary: { path: baselinePath, status: "corrupt" } };
  }
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return { summary: { path: baselinePath, status: "corrupt" } };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { summary: { path: baselinePath, status: "corrupt" } };
  }
  const rec = obj as Record<string, unknown>;
  const previousVersion = typeof rec.version === "string" ? rec.version : undefined;
  const previousDigest = typeof rec.managedAssetDigest === "string" ? rec.managedAssetDigest : undefined;
  const files: Record<string, string> | undefined = rec.files && typeof rec.files === "object" && !Array.isArray(rec.files)
    ? Object.fromEntries(
      Object.entries(rec.files as Record<string, unknown>)
        .filter(([, value]) => typeof value === "string")
        .map(([key, value]) => [resolve(key), value as string]),
    )
    : undefined;
  return {
    parsed: { version: previousVersion, managedAssetDigest: previousDigest, files },
    summary: {
      path: baselinePath,
      status: "compared",
      ...(previousVersion !== undefined && currentVersion !== undefined
        ? { versionChanged: previousVersion !== currentVersion, previousVersion }
        : previousVersion !== undefined
          ? { previousVersion }
          : {}),
      ...(previousDigest !== undefined && currentDigest !== undefined
        ? { digestChanged: previousDigest !== currentDigest, previousDigest }
        : previousDigest !== undefined
          ? { previousDigest }
          : {}),
    },
  };
}

async function inspectTargetFileChange(
  destination: string,
  baseline: ParsedBaselineFile | undefined,
  referenceSyncMs: number | undefined,
): Promise<{ fileChange: GentleAiUpdateTargetSummary["fileChange"]; fileChangeBasis: GentleAiUpdateTargetSummary["fileChangeBasis"] }> {
  const expectedSha = baseline?.files?.[resolve(destination)];
  if (expectedSha) {
    try {
      const bytes = await readFile(destination);
      const actualSha = createHash("sha256").update(bytes).digest("hex");
      return {
        fileChange: actualSha === expectedSha ? "unchanged" : "modified",
        fileChangeBasis: "baseline-sha256",
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { fileChange: "missing", fileChangeBasis: "baseline-sha256" };
      }
      return { fileChange: "unknown", fileChangeBasis: "baseline-sha256" };
    }
  }
  if (referenceSyncMs !== undefined) {
    try {
      const info = await stat(destination);
      if (!info.isFile()) return { fileChange: "unknown", fileChangeBasis: "none" };
      return {
        fileChange: info.mtimeMs >= referenceSyncMs - SYNC_MTIME_TOLERANCE_MS ? "modified" : "unchanged",
        fileChangeBasis: "mtime-vs-sync",
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { fileChange: "missing", fileChangeBasis: "mtime-vs-sync" };
      }
      return { fileChange: "unknown", fileChangeBasis: "mtime-vs-sync" };
    }
  }
  return { fileChange: "unknown", fileChangeBasis: "none" };
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}
