#!/usr/bin/env bun

import { homedir } from "node:os";
import type { AgentId } from "../src/domain/load-rules";
import type { OwnedBlock } from "../src/domain/block-ownership";
import { LOAD_MAP_AGENTS } from "../src/application/load-map";
import {
  attachGentleAiUpdateAudit,
  buildAudit,
  type AuditEntry,
  type AuditAgent,
  type AuditFinding,
  type AuditResult,
} from "../src/application/audit";
import { buildGentleAiUpdateAudit, type GentleAiUpdateAudit } from "../src/application/gentle-ai-update-audit";
import {
  MAX_ADVISE_DUPLICATES,
  runAuditAdvice,
  sanitizeAdviceText,
  type AuditAdviceEvidence,
  type AuditAdviceResult,
} from "../src/application/audit-advice";
import { ENGINE_IDS, type EngineId } from "../src/application/generation-engine";
import {
  createCliGenerationEngine,
  isEngineId,
} from "../src/adapters/cli-generation-engine";
import { loadEngineProfile } from "../src/adapters/file-engine-profile-store";
import type { DuplicateGroup, SectionDuplicate } from "../src/domain/duplicates";
import { BYTES_PER_TOKEN, estimateTokens } from "../src/domain/token-cost";
import { createNodeLoadMapFs } from "../src/adapters/node-load-map-fs";
import { resolveRuntimePaths } from "./runtime";
const AUDIT_USAGE = "gentlesmith audit [--agent <id>] [--json] [--advise [--engine <id>] [--model <m>] [--timeout <seconds>]]";

export async function runAudit(args = process.argv.slice(3)): Promise<void> {
  let agents: AgentId[] | undefined;
  let json = false;
  let advise = false;
  let explicitEngineRaw: string | undefined;
  let explicitModel: string | undefined;
  let timeoutRaw: string | undefined;
  let hasAdviseOnlyFlag = false;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--advise") {
      advise = true;
    } else if (arg === "--agent") {
      const requested = args[++index];
      if (!requested || !LOAD_MAP_AGENTS.includes(requested as AgentId)) {
        fail(`Unknown agent: ${requested ?? "(missing)"}. Expected one of: ${LOAD_MAP_AGENTS.join(", ")}`);
      }
      agents = [requested as AgentId];
    } else if (arg === "--engine") {
      hasAdviseOnlyFlag = true;
      const value = args[++index];
      if (!value || value.startsWith("-")) {
        fail(`Missing value for --engine. Expected one of: ${ENGINE_IDS.join(", ")}`);
      }
      explicitEngineRaw = value;
    } else if (arg === "--model") {
      hasAdviseOnlyFlag = true;
      const value = args[++index];
      if (!value || value.startsWith("-") || !value.trim()) {
        fail("Missing value for --model.");
      }
      explicitModel = value.trim();
    } else if (arg === "--timeout") {
      hasAdviseOnlyFlag = true;
      const value = args[++index];
      if (!value || value.startsWith("--")) {
        fail("Missing value for --timeout.");
      }
      timeoutRaw = value;
    } else {
      fail(`Unknown option: ${arg}. Usage: ${AUDIT_USAGE}`);
    }
  }
  if (!advise && hasAdviseOnlyFlag) {
    fail("Options --engine, --model, and --timeout require --advise.");
  }

  let explicitEngine: EngineId | undefined;
  if (explicitEngineRaw !== undefined) {
    if (!isEngineId(explicitEngineRaw)) {
      fail(`Unknown engine: ${explicitEngineRaw}. Expected one of: ${ENGINE_IDS.join(", ")}`);
    }
    explicitEngine = explicitEngineRaw;
  }

  let timeoutMs: number | undefined;
  if (timeoutRaw !== undefined) {
    const seconds = Number(timeoutRaw);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      fail("--timeout must be a positive number of seconds.");
    }
    timeoutMs = seconds * 1000;
  }

  const home = process.env.HOME ?? homedir();
  const baseResult = buildAudit(
    { home, cwd: process.cwd(), env: process.env, platform: process.platform },
    createNodeLoadMapFs(),
    { agents },
  );
  const runtimePaths = resolveRuntimePaths();
  const gentleAiUpdate = await buildGentleAiUpdateAudit({
    home,
    runtimePaths,
    pathEnv: process.env.PATH ?? "",
    cwd: process.cwd(),
    agents,
  });
  const result = attachGentleAiUpdateAudit(baseResult, gentleAiUpdate);

  if (!advise) {
    console.log(json ? JSON.stringify(result, null, 2) : renderAudit(result));
    return;
  }

  try {
    let profile;
    try {
      profile = await loadEngineProfile(runtimePaths.engineProfileFile);
    } catch (error) {
      if (!explicitEngine || !explicitModel) throw error;
    }
    const { advice, evidence } = await runAuditAdvice(result, {
      explicitEngine,
      explicitModel,
      profile,
      getEngine: createCliGenerationEngine,
      timeoutMs,
      homeDir: home,
    });
    console.log(json ? JSON.stringify({ ...result, advice }, null, 2) : renderAuditAdvice(advice, evidence));
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    fail(sanitizeAdviceText(rawMessage) || "Audit advice failed.");
  }
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

export function renderAudit(result: AuditResult): string {
  const lines = [`gentlesmith — audit (load rules checked ${result.rulesCheckedAt})`];
  for (const agent of result.agents) {
    const entries = result.entries.filter((entry) => entry.agent === agent.id);
    const shown = entries.filter((entry) => entry.status !== "not_present");
    lines.push("", `${agent.id} (${agent.label}) — config home ${agent.configHome}${agent.configHomeSource === "default" ? "" : ` [${agent.configHomeSource}]`}`);
    for (const entry of shown) lines.push(...renderEntry(entry));
    lines.push(`  ${entries.length - shown.length} checked locations not present (use --json for the full map)`);
    lines.push(`  ownership (loaded bytes): ${Object.entries(agent.ownership).map(([owner, bytes]) => `${owner} ${bytes}`).join(" · ")}`);
    lines.push(...renderCost(agent.cost));
    lines.push(`  security: ${Object.entries(agent.findingCounts).map(([severity, count]) => `${severity} ${count}`).join(" · ")}`);
    for (const finding of result.findings) if (finding.agent === agent.id) lines.push(renderFinding(finding));
    const counts = agent.duplicateCounts;
    lines.push(`  duplicates (same agent): sections ${counts.sections} (≈${counts.repeatedTokens} tokens repeated) · MCP servers ${counts.mcpServers} · skills ${counts.skills}`);
    lines.push(...renderDuplicates(result.duplicates.filter((group) => group.scope === "same-agent" && group.agents.includes(agent.id)), "    "));
  }
  const across = result.duplicates.filter((group) => group.scope === "across-agents");
  if (across.length > 0) {
    lines.push("", "across agents (copies in different files; each agent pays only for its own)");
    lines.push(...renderDuplicates(across, "  "));
  }
  if (result.gentleAiUpdate) {
    lines.push("", ...renderGentleAiUpdate(result.gentleAiUpdate));
  }
  return lines.join("\n");
}

function renderGentleAiUpdate(update: GentleAiUpdateAudit): string[] {
  const lines = [`gentle-ai update audit (read-only) — status: ${update.status}`];
  const binaryLabel = update.binary.version ? `${update.binary.version} (${update.binary.status})` : update.binary.status;
  const stateLabel = update.state.status === "ok"
    ? `${update.state.installedBinaryVersion ?? "unknown"}${update.state.lastSyncedAt ? ` · synced ${update.state.lastSyncedAt}` : ""}${update.state.persona ? ` · persona ${update.state.persona}` : ""}`
    : `${update.state.status} (${update.state.path})`;
  lines.push(`  binary: ${binaryLabel} · state: ${stateLabel}`);
  if (update.state.managedAssetDigest) {
    lines.push(`  asset digest: ${update.state.managedAssetDigest}`);
  }
  if (update.recentTransition) {
    const t = update.recentTransition;
    const arrow = t.fromVersion && t.toVersion ? `${t.fromVersion} → ${t.toVersion}` : t.fromVersion ?? t.toVersion ?? "unknown";
    const files = t.fileCount !== undefined ? `, ${t.fileCount} files` : "";
    lines.push(`  recent transition: ${arrow} (${t.source} backup ${t.backupId} at ${t.createdAt}${files})`);
  }
  if (update.lastSyncBackup) {
    const b = update.lastSyncBackup;
    const files = b.fileCount !== undefined ? ` (${b.fileCount} files)` : "";
    lines.push(`  last sync backup: ${b.backupId} at ${b.createdAt}${files}`);
  }
  if (update.baseline) {
    const base = update.baseline;
    if (base.status === "compared") {
      const digestState = base.digestChanged === undefined ? "digest n/a" : base.digestChanged ? "digest changed" : "digest unchanged";
      lines.push(`  baseline: compared (${digestState}) — ${base.path}`);
    } else {
      lines.push(`  baseline: corrupt — ${base.path}`);
    }
  }
  for (const note of update.notes) {
    lines.push(`  note: ${note}`);
  }
  if (update.targets.length > 0) {
    lines.push("  targets:");
    for (const target of update.targets) {
      const changeLabel = target.fileChangeBasis === "none"
        ? "file change unknown"
        : `${target.fileChange} (${target.fileChangeBasis})`;
      const reason = target.writeBlockedReason ? ` — ${target.writeBlockedReason}` : "";
      lines.push(`    ${target.name.padEnd(12)} ${target.syncState.padEnd(9)} ${target.writeStatus.padEnd(11)} ${changeLabel}  ${target.destination}${reason}`);
    }
  }
  return lines;
}

function renderCost(cost: AuditAgent["cost"]): string[] {
  const owners = Object.entries(cost.byOwner).map(([owner, { tokens }]) => `${owner} ${tokens}`).join(" · ");
  return [
    `  cost (estimate, ~${BYTES_PER_TOKEN} B/token): session start ${cost.sessionStartBytes} B ≈ ${cost.sessionStartTokens} tokens · skill/subagent bodies on use ${cost.onUseBytes} B ≈ ${cost.onUseTokens} tokens · MCP tool schemas not measured`,
    `  cost by owner (≈ tokens, instructions and rules only): ${owners}`,
  ];
}

/** Sections are summed per set of files: a copied profile otherwise prints one line per heading. */
function renderDuplicates(groups: DuplicateGroup[], indent: string): string[] {
  const lines: string[] = [];
  const byFiles = new Map<string, SectionDuplicate[]>();
  for (const group of groups) {
    if (group.kind !== "section") continue;
    const files = [...new Set(group.occurrences.map((item) => `${item.agent} ${item.path}`))].join(" · ");
    byFiles.set(files, [...(byFiles.get(files) ?? []), group]);
  }
  for (const [files, sections] of byFiles) {
    const repeated = sections.reduce((sum, section) => sum + (section.repeatedBytes ?? 0), 0);
    const cost = repeated > 0 ? `, ${repeated} B ≈ ${estimateTokens(repeated)} tokens repeated` : "";
    const headings = sections.slice(0, 3).map((section) => `"${section.heading ?? "(text before the first ## heading)"}"`).join(", ");
    lines.push(`${indent}sections  ${sections.length} identical${cost}: ${files} — ${headings}${sections.length > 3 ? ", …" : ""}`);
  }
  for (const group of groups) {
    if (group.kind === "section") continue;
    // Across agents one file read by two agents is one copy, so count files, not occurrences.
    const times = group.scope === "same-agent" ? `defined ${group.occurrences.length} times` : `in ${new Set(group.occurrences.map((item) => item.path)).size} files across agents`;
    if (group.kind === "mcp-server") {
      const where = group.occurrences.map((item) => `${group.scope === "across-agents" ? `${item.agent} ` : ""}${item.path}${item.line === undefined ? "" : `:${item.line}`} (${item.scope})`).join(" · ");
      const what = group.rule === "same-name" ? `"${group.names[0]}" ${times}` : `same command or url under names ${group.names.map((name) => `"${name}"`).join(", ")}`;
      lines.push(`${indent}mcp       ${what}: ${where}`);
    } else {
      const what = group.rule === "same-name"
        ? `"${group.names[0]}" ${times}`
        : group.rule === "same-description"
          ? `same description: ${group.names.map((name) => `"${name}"`).join(", ")}`
          : `shared trigger ${(group.triggers ?? []).map((phrase) => `"${phrase}"`).join(", ")}: ${group.names.map((name) => `"${name}"`).join(", ")}`;
      lines.push(`${indent}skill     ${what}: ${group.occurrences.map((item) => `${group.scope === "across-agents" ? `${item.agent} ` : ""}${item.path}`).join(" · ")}`);
    }
  }
  return lines;
}

function renderFinding(finding: AuditFinding): string {
  const where = finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
  return `    ${finding.severity.padEnd(8)} ${finding.category.padEnd(10)} ${where}  ${finding.message}`;
}

function renderEntry(entry: AuditEntry): string[] {
  const size = entry.sizeBytes === undefined ? "" : ` (${entry.sizeBytes} B)`;
  const tokens = entry.cost.sessionStartTokens > 0 ? ` ≈${entry.cost.sessionStartTokens} tok` : "";
  const out = [`  ${String(entry.order).padStart(3)} ${entry.status.padEnd(9)} ${entry.artifactKind.padEnd(12)} ${entry.scope.padEnd(13)} ${entry.path}${size}${tokens}`];
  if (entry.reason) out.push(`        ${entry.reason}`);
  for (const block of entry.blocks ?? []) out.push(renderBlock(block));
  return out;
}

function renderBlock(block: OwnedBlock): string {
  const label = block.id ?? block.diagnostic ?? "";
  const cut = block.cap === "partial" ? "  [cut by cap]" : block.cap === "beyond" ? "  [beyond cap, not loaded]" : "";
  const lines = `L${block.startLine}-${block.endLine}`;
  return `        ${block.owner.padEnd(11)} ${lines.padEnd(11)} ${`${block.bytes} B`.padStart(9)}  ${label}${cut}`.trimEnd();
}

export function renderAuditAdvice(advice: AuditAdviceResult, evidence?: AuditAdviceEvidence): string {
  const lines = [
    "gentlesmith — audit advice",
    "Read-only: nothing was written or applied.",
  ];

  if (advice.calls.length === 0) {
    lines.push("Engines: none called (no findings or duplicates in audit).");
    lines.push("", "No actions recommended.");
    return lines.join("\n");
  }

  for (const call of advice.calls) {
    const scope = formatCallScope(call.agents, call.acrossAgents);
    const status = call.error ? ` · failed: ${call.error}` : "";
    lines.push(`Engine: ${call.engine} (${call.label}) · model: ${call.model} · scope: ${scope}${status}`);
    for (const fallback of call.fallbacks ?? []) {
      lines.push(`  Fallback: ${fallback.agent} routed to ${fallback.fallbackEngine} (${fallback.preferredEngine} not on PATH).`);
    }
    if (call.duplicatesSent < call.duplicatesTotal) {
      lines.push(
        `  Evidence: ${call.duplicatesSent} of ${call.duplicatesTotal} duplicate groups sent (capped at ${MAX_ADVISE_DUPLICATES} per request by repeated tokens).`,
      );
    }
  }

  for (const item of advice.unsent ?? []) {
    const scope = formatCallScope(item.agents, item.acrossAgents);
    lines.push(`Not sent: ${scope} (${item.reason})`);
  }

  lines.push(formatAdviceRedactions(advice.redactions));

  if (advice.droppedActions > 0) {
    lines.push(
      `Dropped ${advice.droppedActions} invalid action${advice.droppedActions === 1 ? "" : "s"} (missing text or unknown basis id).`,
    );
  }

  lines.push("");
  if (advice.actions.length === 0) {
    lines.push("No actions recommended.");
    return lines.join("\n");
  }

  for (let index = 0; index < advice.actions.length; index++) {
    const action = advice.actions[index];
    if (index > 0) lines.push("");
    lines.push(`${index + 1}. ${action.title}`);
    lines.push(`   Proposed by: ${action.engine}`);
    lines.push(`   Do: ${action.do}`);
    lines.push(`   Why: ${action.why}`);
    lines.push(`   Basis: ${action.basis.map((id) => formatBasisRef(id, evidence)).join("; ")}`);
    if (action.note) lines.push(`   ${action.note}`);
  }
  return lines.join("\n");
}

function formatCallScope(agents: AgentId[], acrossAgents: boolean): string {
  const parts: string[] = [...agents];
  if (acrossAgents) parts.push("across-agents");
  return parts.join(", ") || "none";
}

function formatAdviceRedactions(redactions: AuditAdviceResult["redactions"]): string {
  const kinds = Object.entries(redactions.secrets).filter(([, count]) => (count ?? 0) > 0);
  const secrets = kinds.reduce((sum, [, count]) => sum + (count ?? 0), 0);
  const detail = secrets > 0 ? ` (${kinds.map(([kind, count]) => `${kind} ${count}`).join(", ")})` : "";
  const paths = `${redactions.homePaths} home path${redactions.homePaths === 1 ? "" : "s"}`;
  return `Redacted before sending to the engine: ${secrets} secret value${secrets === 1 ? "" : "s"}${detail} · ${paths}`;
}

function formatBasisRef(id: string, evidence?: AuditAdviceEvidence): string {
  const finding = evidence?.findingsById.get(id);
  if (finding) {
    const where = finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
    return `${id} (${finding.severity} ${finding.category}, ${finding.agent}, ${sanitizeAdviceText(where)}: ${sanitizeAdviceText(finding.message)})`;
  }
  const duplicate = evidence?.duplicatesById.get(id);
  if (duplicate) {
    if (duplicate.kind === "section") {
      const label = duplicate.heading ? `"${sanitizeAdviceText(duplicate.heading)}"` : "(text before the first ## heading)";
      const tokens = duplicate.repeatedTokens ? `, ≈${duplicate.repeatedTokens} tokens repeated` : "";
      return `${id} (${duplicate.scope} section, ${duplicate.agents.join("/")}, ${label}${tokens})`;
    }
    if (duplicate.kind === "mcp-server") {
      const names = duplicate.names.map((name) => `"${sanitizeAdviceText(name)}"`).join(", ");
      return `${id} (${duplicate.scope} mcp ${duplicate.rule}, ${duplicate.agents.join("/")}, ${names})`;
    }
    const names = duplicate.names.map((name) => `"${sanitizeAdviceText(name)}"`).join(", ");
    return `${id} (${duplicate.scope} skill ${duplicate.rule}, ${duplicate.agents.join("/")}, ${names})`;
  }
  return id;
}
