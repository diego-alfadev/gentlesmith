import { join } from "node:path";
import { attributeBlocks, BLOCK_OWNERS, loadedBytesByOwner, type BlockOwner, type OwnedBlock } from "../domain/block-ownership";
import { extractImports, type AgentId, type LoadContext, type LoadMapAgent, type LoadMapEntry, type LoadMapFs } from "../domain/load-rules";
import {
  ANTIGRAVITY_DOCS,
  antigravityMcpFindings,
  antigravitySettingsFindings,
  claudeMcpFindings,
  claudeSettingsFindings,
  codexConfigFindings,
  findSecrets,
  opencodeConfigFindings,
  redactForDisplay,
  SECURITY_SEVERITIES,
  type SecurityFinding,
  type SecuritySeverity,
} from "../domain/security-findings";
import { duplicateCounts, findDuplicates, type DuplicateCounts, type DuplicateGroup, type McpSource, type SectionSource, type SkillSource } from "../domain/duplicates";
import { mcpServerDefinitions } from "../domain/mcp-servers";
import { redactSecrets } from "../domain/secret-detection";
import { agentCost, entryCost, frontmatterEagerBytes, TOKEN_ESTIMATE, type AgentCost, type EntryCost } from "../domain/token-cost";
import { buildLoadMap } from "./load-map";
import type { GentleAiUpdateAudit } from "./gentle-ai-update-audit";

export const AUDIT_SCHEMA = "gentlesmith.audit/v1";

export type ConfigFormat = "json" | "toml";

export interface AuditFs extends LoadMapFs {
  readBytes(path: string): Uint8Array | null;
  /** Throws when the text is not valid in the given format. JSON accepts comments and trailing commas. */
  parseConfig(text: string, format: ConfigFormat): unknown;
}

export interface AuditEntry extends LoadMapEntry {
  blocks?: OwnedBlock[];
  cost: EntryCost;
}

export interface AuditFinding extends SecurityFinding {
  agent: AgentId;
  path: string;
}

export interface AuditAgent extends LoadMapAgent {
  ownership: Record<BlockOwner, number>;
  findingCounts: Record<SecuritySeverity, number>;
  cost: AgentCost;
  duplicateCounts: DuplicateCounts;
}

export interface AuditResult {
  schema: typeof AUDIT_SCHEMA;
  rulesCheckedAt: string;
  tokenEstimate: typeof TOKEN_ESTIMATE;
  agents: AuditAgent[];
  entries: AuditEntry[];
  findings: AuditFinding[];
  duplicates: DuplicateGroup[];
  gentleAiUpdate?: GentleAiUpdateAudit;
}

// ~/.claude.json also holds per-project history: it is not scanned as text, and its MCP
// env and header values are scanned one by one instead.
const MCP_SECTIONS_ONLY = new Set(["claude-user-mcp"]);
// requirements.toml constrains config.toml with its own schema; its keys mean allowed values, not settings.
const STRUCTURE_SKIPPED = new Set(["codex-managed-requirements"]);

export function buildAudit(context: LoadContext, fs: AuditFs, options: { agents?: AgentId[] } = {}): AuditResult {
  const map = buildLoadMap(context, fs, options);
  const entries: AuditEntry[] = map.entries.map((entry) => {
    const costed = { ...entry, cost: entryCost(entry, metadataBytes(entry, fs)) };
    if (!isAttributable(entry)) return costed;
    const bytes = fs.readBytes(entry.path);
    return bytes ? { ...costed, blocks: attributeBlocks(bytes, { loadedBytes: entry.loadedBytes }) } : costed;
  });
  const claudeRoot = map.agents.find((agent) => agent.id === "claude-code")?.projectRoot;
  const projectKeys = claudeRoot ? [claudeRoot, context.cwd] : [context.cwd];
  const findings = collectFindings(map.agents, map.entries, fs, context, projectKeys);
  const duplicates = findDuplicates(duplicateSources(entries, fs, projectKeys), { homeDir: context.home });
  const agents = map.agents.map((agent) => {
    const ownership = Object.fromEntries(BLOCK_OWNERS.map((owner) => [owner, 0])) as Record<BlockOwner, number>;
    for (const entry of entries) {
      if (entry.agent !== agent.id || !entry.blocks) continue;
      for (const [owner, bytes] of Object.entries(loadedBytesByOwner(entry.blocks, entry.loadedBytes))) ownership[owner as BlockOwner] += bytes;
    }
    const findingCounts = Object.fromEntries(SECURITY_SEVERITIES.map((severity) => [severity, 0])) as Record<SecuritySeverity, number>;
    for (const finding of findings) if (finding.agent === agent.id) findingCounts[finding.severity]++;
    const cost = agentCost(entries.filter((entry) => entry.agent === agent.id).map((entry) => entry.cost), ownership);
    return { ...agent, ownership, findingCounts, cost, duplicateCounts: duplicateCounts(duplicates, agent.id) };
  });
  return redactPathSecrets({ schema: AUDIT_SCHEMA, rulesCheckedAt: map.rulesCheckedAt, tokenEstimate: TOKEN_ESTIMATE, agents, entries, findings, duplicates });
}

export function attachGentleAiUpdateAudit(result: AuditResult, gentleAiUpdate?: GentleAiUpdateAudit): AuditResult {
  if (!gentleAiUpdate) return result;
  return redactPathSecrets({ ...result, gentleAiUpdate });
}

/** Runs last: file identity, dedupe and lookups need the real paths. Only secret values are
 * replaced, so a path without one, home prefix included, prints exactly as on disk. Block ids
 * come from marker text the user wrote, so they get the same treatment. */
function redactPathSecrets(result: AuditResult): AuditResult {
  const hide = (text: string) => redactSecrets(text, { homeDir: "" }).text;
  const hideOptional = <T extends string | null | undefined>(text: T): T => (typeof text === "string" ? hide(text) : text) as T;
  const hideUpdate = (update: GentleAiUpdateAudit): GentleAiUpdateAudit => ({
    ...update,
    state: {
      ...update.state,
      path: hide(update.state.path),
      ...(update.state.installedAgents ? { installedAgents: update.state.installedAgents.map(hide) } : {}),
    },
    ...(update.recentTransition ? {
      recentTransition: {
        ...update.recentTransition,
        backupId: hide(update.recentTransition.backupId),
      },
    } : {}),
    ...(update.lastSyncBackup ? {
      lastSyncBackup: {
        ...update.lastSyncBackup,
        backupId: hide(update.lastSyncBackup.backupId),
      },
    } : {}),
    ...(update.baseline ? {
      baseline: {
        ...update.baseline,
        path: hide(update.baseline.path),
      },
    } : {}),
    targets: update.targets.map((target) => ({
      ...target,
      destination: hide(target.destination),
      ...(target.writeBlockedReason ? { writeBlockedReason: hide(target.writeBlockedReason) } : {}),
    })),
    notes: update.notes.map(hide),
  });
  return {
    ...result,
    agents: result.agents.map((agent) => ({ ...agent, configHome: hide(agent.configHome), projectRoot: hideOptional(agent.projectRoot) })),
    entries: result.entries.map((entry) => ({
      ...entry,
      path: hide(entry.path),
      resolvedPath: hideOptional(entry.resolvedPath),
      reason: hideOptional(entry.reason),
      ...(entry.blocks ? { blocks: entry.blocks.map((block) => ({ ...block, id: hideOptional(block.id) })) } : {}),
    })),
    findings: result.findings.map((finding) => ({ ...finding, path: hide(finding.path), message: hide(finding.message) })),
    duplicates: result.duplicates.map((group) => ({ ...group, occurrences: group.occurrences.map((item) => ({ ...item, path: hide(item.path) })) }) as DuplicateGroup),
    ...(result.gentleAiUpdate ? { gentleAiUpdate: hideUpdate(result.gentleAiUpdate) } : {}),
  };
}

function collectFindings(agents: LoadMapAgent[], entries: LoadMapEntry[], fs: AuditFs, context: LoadContext, projectKeys: string[]): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== "loaded" && entry.status !== "truncated") continue;
    const key = `${entry.agent}\0${entry.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = fs.readText(entry.path);
    if (text === null) continue;
    const add = (items: SecurityFinding[]) => findings.push(...items.map((item) => ({ ...item, agent: entry.agent, path: entry.path })));
    const sectionsOnly = MCP_SECTIONS_ONLY.has(entry.ruleId);
    if (!sectionsOnly) add(findSecrets(text));
    if (entry.agent === "antigravity" && entry.ruleId === "antigravity-global-fallback") {
      add(antigravityGeminiMdFindings(text, context.home));
    }
    if ((entry.artifactKind !== "settings" && entry.artifactKind !== "mcp") || STRUCTURE_SKIPPED.has(entry.ruleId)) continue;
    let config: unknown;
    try {
      config = fs.parseConfig(text, entry.path.endsWith(".toml") ? "toml" : "json");
    } catch {
      add([{ severity: "warning", category: "config", code: "unparseable", message: `${entry.artifactKind} file could not be parsed; its settings were not inspected` }]);
      continue;
    }
    add(structuralFindings(entry, config, text, context, { scanValues: sectionsOnly, projectKeys }));
  }
  if (agents.some((agent) => agent.id === "antigravity")) {
    findings.push(...antigravityHostSymlinkGapFindings(fs, context));
  }
  return findings;
}

/** Loaded content only, one read per agent and physical file: a config file listed as both
 * settings and mcp, or a file reached through a symlink, is one source. */
function duplicateSources(entries: AuditEntry[], fs: AuditFs, projectKeys: string[]) {
  const sections: SectionSource[] = [];
  const skills: SkillSource[] = [];
  const mcpServers: McpSource[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== "loaded" && entry.status !== "truncated") continue;
    const identity = entry.resolvedPath ?? entry.path;
    const located = { agent: entry.agent, path: entry.path, identity };
    if (isAttributable(entry)) {
      const bytes = fs.readBytes(entry.path);
      if (bytes) sections.push({ ...located, bytes, loadedBytes: entry.loadedBytes, blocks: entry.blocks });
    } else if (entry.artifactKind === "skill") {
      const text = fs.readText(entry.path);
      if (text !== null) skills.push({ ...located, text });
    } else if (hasMcpServers(entry)) {
      const key = `${entry.agent}\0${identity}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mcpServers.push(...mcpSources(entry, located, fs, projectKeys));
    }
  }
  return { sections, skills, mcpServers };
}

// Claude Code and Antigravity keep MCP servers in dedicated MCP files (mcp entries) and never
// in settings files; Codex and OpenCode define them inside their main config (settings entries).
function hasMcpServers(entry: LoadMapEntry): boolean {
  if (STRUCTURE_SKIPPED.has(entry.ruleId)) return false;
  return entry.agent === "claude-code" || entry.agent === "antigravity"
    ? entry.artifactKind === "mcp"
    : entry.artifactKind === "mcp" || entry.artifactKind === "settings";
}

function mcpSources(entry: LoadMapEntry, located: { agent: AgentId; path: string; identity: string }, fs: AuditFs, projectKeys: string[]): McpSource[] {
  const text = fs.readText(entry.path);
  if (text === null) return [];
  let config: unknown;
  try {
    config = fs.parseConfig(text, entry.path.endsWith(".toml") ? "toml" : "json");
  } catch {
    return [];
  }
  return mcpServerDefinitions(entry.agent, config, projectKeys).map((server) => ({
    ...located,
    scope: server.local ? "project_local" : entry.scope,
    name: server.name,
    target: server.command && server.command.length > 0 ? `command\0${server.command.join("\0")}` : server.url === undefined ? undefined : `url\0${server.url}`,
    line: uniqueLine(text, entry.agent === "codex" ? `mcp_servers.${server.name}` : JSON.stringify(server.name)),
  }));
}

/** A line only when the needle occurs once: a name defined at two scopes of one file has no single line. */
function uniqueLine(text: string, needle: string): number | undefined {
  const index = text.indexOf(needle);
  if (index < 0 || text.indexOf(needle, index + 1) >= 0) return undefined;
  return text.slice(0, index).split("\n").length;
}

function structuralFindings(entry: LoadMapEntry, config: unknown, text: string, context: LoadContext, mcp: { scanValues: boolean; projectKeys: string[] }): SecurityFinding[] {
  const agent: AgentId = entry.agent;
  switch (agent) {
    case "claude-code":
      return entry.artifactKind === "mcp"
        ? claudeMcpFindings(config, text, { homeDir: context.home, ...mcp })
        : claudeSettingsFindings(config, text, { scope: entry.scope, homeDir: context.home });
    case "codex":
      return codexConfigFindings(config, text, { homeDir: context.home });
    case "opencode":
      return opencodeConfigFindings(config, text, { homeDir: context.home });
    case "antigravity":
      return entry.artifactKind === "mcp"
        ? antigravityMcpFindings(config, text, { homeDir: context.home })
        : antigravitySettingsFindings(config, text, { homeDir: context.home });
    default: {
      const unhandled: never = agent;
      throw new Error(`no security rules for agent ${String(unhandled)}`);
    }
  }
}

function antigravityGeminiMdFindings(text: string, homeDir: string): SecurityFinding[] {
  const relativeImports = extractImports(text).filter((target) => target.startsWith("./"));
  if (relativeImports.length === 0) return [];
  const preview = relativeImports.slice(0, 3).map((item) => `@${item}`).join(", ") + (relativeImports.length > 3 ? ", …" : "");
  const line = firstRelativeImportLine(text, relativeImports[0]);
  return [{
    severity: "warning",
    category: "config",
    code: "antigravity-unexpanded-gemini-imports",
    line,
    message: `contains ${relativeImports.length} Gemini CLI @./ import${relativeImports.length === 1 ? "" : "s"} (${redactForDisplay(preview, homeDir)}); Antigravity does not expand @./ imports (use @[label](path) or ~/.gemini/config/rules/*.md)`,
    basis: ANTIGRAVITY_DOCS,
  }];
}

function firstRelativeImportLine(text: string, firstTarget: string): number | undefined {
  let fence: string | null = null;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    if (line.includes(`@${firstTarget}`)) return index + 1;
  }
  return undefined;
}

const ANTIGRAVITY_EXPECTED_GLOBAL_DIRS = ["rules", "agents", "plugins"] as const;
const ANTIGRAVITY_LINK_SENTINELS = ["skills", "mcp_config.json"] as const;

function antigravityHostSymlinkGapFindings(fs: AuditFs, context: LoadContext): AuditFinding[] {
  const geminiConfigDir = join(context.home, ".gemini", "config");
  const geminiConfigStat = fs.stat(geminiConfigDir);
  if (!geminiConfigStat || geminiConfigStat.kind !== "dir") return [];
  const geminiConfigReal = geminiConfigStat.realPath;
  const existingGlobalDirs = ANTIGRAVITY_EXPECTED_GLOBAL_DIRS.filter((name) => fs.stat(join(geminiConfigDir, name))?.kind === "dir");
  if (existingGlobalDirs.length === 0) return [];

  const providersRoot = join(context.home, ".t3", "userdata", "providers", "antigravity");
  if (fs.stat(providersRoot)?.kind !== "dir") return [];

  const findings: AuditFinding[] = [];
  for (const providerId of fs.listDir(providersRoot)) {
    const providerConfigDir = join(providersRoot, providerId, "config");
    const providerStat = fs.stat(providerConfigDir);
    if (!providerStat || providerStat.kind !== "dir" || providerStat.realPath === geminiConfigReal) continue;

    const linksIntoGeminiConfig = ANTIGRAVITY_LINK_SENTINELS.some((name) => {
      const candidateStat = fs.stat(join(providerConfigDir, name));
      if (!candidateStat) return false;
      const targetReal = fs.stat(join(geminiConfigDir, name))?.realPath ?? join(geminiConfigReal, name);
      return candidateStat.realPath === targetReal || candidateStat.realPath.startsWith(`${geminiConfigReal}/`);
    });
    if (!linksIntoGeminiConfig) continue;

    const missing = existingGlobalDirs.filter((name) => fs.stat(join(providerConfigDir, name)) === null);
    if (missing.length === 0) continue;

    findings.push({
      agent: "antigravity",
      path: providerConfigDir,
      severity: "warning",
      category: "config",
      code: "antigravity-host-symlink-gap",
      message: `host-client provider config links into ~/.gemini/config/ but omits ${missing.join(", ")} (present in ~/.gemini/config/); Antigravity skips omitted directories`,
      basis: ANTIGRAVITY_DOCS,
    });
  }
  return findings;
}

function metadataBytes(entry: LoadMapEntry, fs: AuditFs): number {
  if (entry.status !== "loaded" || entry.loadTiming !== "metadata_eager_body_lazy") return 0;
  const text = fs.readText(entry.path);
  return text === null ? 0 : frontmatterEagerBytes(text);
}

function isAttributable(entry: LoadMapEntry): boolean {
  return (entry.artifactKind === "instructions" || entry.artifactKind === "rule")
    && (entry.status === "loaded" || entry.status === "truncated");
}
