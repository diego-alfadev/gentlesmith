import { expect, test } from "bun:test";
import { AUDIT_SCHEMA, type AuditAgent, type AuditFinding, type AuditResult } from "../src/application/audit";
import {
  buildAuditAdvicePrompt,
  CLI_DEFAULT_MODEL_LABEL,
  GENTLE_AI_MANAGED_NOTE,
  parseAndRankAuditAdvice,
  planAuditAdviceCalls,
  resolveAuditAdviceSelection,
  runAuditAdvice,
  sanitizeAdviceText,
  type AuditAdviceEvidence,
} from "../src/application/audit-advice";
import { createEngineProfile } from "../src/application/engine-profile";
import type {
  EngineGeneration,
  EngineId,
  GenerationEngine,
  GenerationOptions,
} from "../src/application/generation-engine";
import type { DuplicateGroup, SectionDuplicate } from "../src/domain/duplicates";
import type { AgentId } from "../src/domain/load-rules";
import { TOKEN_ESTIMATE } from "../src/domain/token-cost";

const FAKE_GH = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
const FAKE_SK = ["sk", "testsecretvalue0123456789abcdef"].join("-");

const AGENT_LABELS: Record<AgentId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

function makeAgent(id: AgentId, overrides: Partial<AuditAgent> = {}): AuditAgent {
  return {
    id,
    label: AGENT_LABELS[id],
    configHome: `/tmp/home/.${id}`,
    configHomeSource: "default",
    projectRoot: "/tmp/proj",
    ownership: { user: 100, "gentle-ai": 200, gentlesmith: 50, synaptic: 0, unknown: 0 },
    findingCounts: { high: 1, warning: 0, info: 0 },
    cost: {
      sessionStartBytes: 350,
      sessionStartTokens: 100,
      onUseBytes: 70,
      onUseTokens: 20,
      byOwner: {
        user: { bytes: 100, tokens: 29 },
        "gentle-ai": { bytes: 200, tokens: 58 },
        gentlesmith: { bytes: 50, tokens: 15 },
        synaptic: { bytes: 0, tokens: 0 },
        unknown: { bytes: 0, tokens: 0 },
      },
      mcpToolSchemas: "not_measured",
    },
    duplicateCounts: { sections: 0, mcpServers: 0, skills: 0, acrossAgents: 0, repeatedBytes: 0, repeatedTokens: 0 },
    ...overrides,
  };
}

function makeAudit(overrides: Partial<AuditResult> = {}): AuditResult {
  return {
    schema: AUDIT_SCHEMA,
    rulesCheckedAt: "2026-12-06",
    tokenEstimate: TOKEN_ESTIMATE,
    agents: [makeAgent("claude-code")],
    entries: [],
    findings: [],
    duplicates: [],
    ...overrides,
  };
}

function makeFinding(overrides: Partial<AuditFinding> = {}): AuditFinding {
  return {
    agent: "claude-code",
    path: "/tmp/home/.claude/settings.json",
    line: 3,
    severity: "high",
    category: "permission",
    code: "bypass-default-mode",
    message: "new sessions start in bypassPermissions",
    ...overrides,
  };
}

function makeSectionDuplicate(overrides: Partial<SectionDuplicate> = {}): SectionDuplicate {
  return {
    kind: "section",
    scope: "same-agent",
    agents: ["claude-code"],
    heading: "Rules",
    bytes: 350,
    repeatedBytes: 350,
    repeatedTokens: 100,
    occurrences: [
      { agent: "claude-code", path: "/tmp/home/.claude/CLAUDE.md", startLine: 1, endLine: 10, owner: "user" },
      { agent: "claude-code", path: "/tmp/proj/CLAUDE.md", startLine: 1, endLine: 10, owner: "user" },
    ],
    ...overrides,
  };
}

function makeAcrossDuplicate(overrides: Partial<SectionDuplicate> = {}): SectionDuplicate {
  return {
    kind: "section",
    scope: "across-agents",
    agents: ["claude-code", "codex"],
    heading: "Shared Rules",
    bytes: 350,
    repeatedBytes: 350,
    repeatedTokens: 120,
    occurrences: [
      { agent: "claude-code", path: "/tmp/home/.claude/CLAUDE.md", startLine: 1, endLine: 10, owner: "user" },
      { agent: "codex", path: "/tmp/home/.codex/AGENTS.md", startLine: 1, endLine: 10, owner: "user" },
    ],
    ...overrides,
  };
}

type FakeEngine = GenerationEngine & { calls: Array<{ prompt: string; options?: GenerationOptions }> };

function fakeEngine(
  id: EngineId,
  reply: string | ((prompt: string, options?: GenerationOptions) => Promise<EngineGeneration> | EngineGeneration),
  overrides: Partial<GenerationEngine> = {},
): FakeEngine {
  const labels: Record<EngineId, string> = {
    codex: "Codex",
    claude: "Claude Code",
    gemini: "Gemini CLI",
    opencode: "OpenCode",
  };
  const calls: Array<{ prompt: string; options?: GenerationOptions }> = [];
  return {
    id,
    label: labels[id],
    available: () => true,
    calls,
    generate: async (prompt, options) => {
      calls.push({ prompt, options });
      if (typeof reply === "function") return reply(prompt, options);
      return { content: reply };
    },
    ...overrides,
  };
}

function engineRegistry(engines: Partial<Record<EngineId, FakeEngine>>): (id: EngineId) => GenerationEngine {
  return (id) => engines[id] ?? fakeEngine(id, '{"actions":[]}', { available: () => false });
}

function singleCallEvidence(audit: AuditResult): AuditAdviceEvidence {
  const plan = planAuditAdviceCalls(audit, { explicitEngine: "codex", availableEngines: ["codex"] });
  return plan.calls[0]?.evidence ?? plan.allEvidence;
}

test("evidence assigns unique F1..Fn and D1..Dm in audit order and caps duplicates at 30 per request", () => {
  const findings = [
    makeFinding({ agent: "claude-code", code: "first", severity: "info" }),
    makeFinding({ agent: "codex", code: "second", severity: "high" }),
  ];
  const duplicates: DuplicateGroup[] = [];
  // 0: claude section with 50 tokens
  duplicates.push(makeSectionDuplicate({ heading: "dup-0", repeatedTokens: 50 }));
  // 1..29: 29 claude mcp duplicates (0 repeatedTokens)
  for (let i = 1; i <= 29; i++) {
    duplicates.push({
      kind: "mcp-server",
      scope: "same-agent",
      rule: "same-name",
      agents: ["claude-code"],
      names: [`mcp-${i}`],
      occurrences: [
        { agent: "claude-code", path: `/tmp/a-${i}.json`, scope: "user", name: `mcp-${i}` },
        { agent: "claude-code", path: `/tmp/b-${i}.json`, scope: "project", name: `mcp-${i}` },
      ],
    });
  }
  // 30..34: 5 claude sections with high repeatedTokens (500..100)
  for (let i = 0; i < 5; i++) {
    duplicates.push(makeSectionDuplicate({
      heading: `high-${i}`,
      repeatedTokens: 500 - i * 100,
      occurrences: [
        { agent: "claude-code", path: "/tmp/home/.claude/CLAUDE.md", startLine: 1, endLine: 10, owner: "gentle-ai" },
        { agent: "claude-code", path: "/tmp/proj/CLAUDE.md", startLine: 1, endLine: 10, owner: "user" },
      ],
    }));
  }
  // 35..36: 2 across-agent duplicates with low repeatedTokens — must NOT be crowded out by claude's 35
  duplicates.push(makeAcrossDuplicate({ heading: "across-1", repeatedTokens: 10 }));
  duplicates.push(makeAcrossDuplicate({ heading: "across-2", repeatedTokens: 5 }));

  const plan = planAuditAdviceCalls(
    makeAudit({ agents: [makeAgent("claude-code"), makeAgent("codex")], findings, duplicates }),
    { availableEngines: ["claude", "codex"] },
  );

  expect(plan.calls).toHaveLength(2);
  // Call 0: claude-code -> claude
  const claudeCall = plan.calls[0];
  expect(claudeCall.engine).toBe("claude");
  expect(claudeCall.agents).toEqual(["claude-code"]);
  expect(claudeCall.acrossAgents).toBe(false);
  expect(claudeCall.evidence.findings.map((f) => [f.id, f.code])).toEqual([["F1", "first"]]);
  expect(claudeCall.evidence.duplicatesTotal).toBe(35);
  expect(claudeCall.evidence.duplicates).toHaveLength(30);
  expect(claudeCall.evidence.duplicates[0].id).toBe("D1");
  expect((claudeCall.evidence.duplicates[0] as SectionDuplicate).heading).toBe("dup-0");
  expect(claudeCall.evidence.duplicates[24].id).toBe("D25");
  expect(claudeCall.evidence.duplicates[25].id).toBe("D31");
  expect((claudeCall.evidence.duplicates[25] as SectionDuplicate).heading).toBe("high-0");
  expect(claudeCall.evidence.duplicates[29].id).toBe("D35");
  expect((claudeCall.evidence.duplicates[29] as SectionDuplicate).heading).toBe("high-4");
  const high0 = claudeCall.evidence.duplicates[25] as SectionDuplicate & { id: string };
  expect(high0.occurrences.map((o) => o.owner)).toEqual(["gentle-ai", "user"]);

  // Call 1: codex + across-agents merged on codex (default engine)
  const codexCall = plan.calls[1];
  expect(codexCall.engine).toBe("codex");
  expect(codexCall.agents).toEqual(["codex"]);
  expect(codexCall.acrossAgents).toBe(true);
  expect(codexCall.evidence.findings.map((f) => [f.id, f.code])).toEqual([["F2", "second"]]);
  expect(codexCall.evidence.duplicatesTotal).toBe(2);
  expect(codexCall.evidence.duplicates.map((d) => [d.id, (d as SectionDuplicate).heading])).toEqual([
    ["D36", "across-1"],
    ["D37", "across-2"],
  ]);

  // Merging both requests via --engine keeps both evidence sets and their caps (30 + 2 = 32 of 37)
  const forcedPlan = planAuditAdviceCalls(
    makeAudit({ agents: [makeAgent("claude-code"), makeAgent("codex")], findings, duplicates }),
    { explicitEngine: "gemini", availableEngines: ["gemini"] },
  );
  expect(forcedPlan.calls).toHaveLength(1);
  expect(forcedPlan.calls[0].agents).toEqual(["claude-code", "codex"]);
  expect(forcedPlan.calls[0].acrossAgents).toBe(true);
  expect(forcedPlan.calls[0].evidence.duplicates).toHaveLength(32);
  expect(forcedPlan.calls[0].evidence.duplicatesTotal).toBe(37);
});

test("prompt marks evidence as data not instructions and keeps context non-citable", () => {
  const evidence = singleCallEvidence(makeAudit({
    findings: [makeFinding()],
    duplicates: [makeSectionDuplicate()],
  }));
  const prompt = buildAuditAdvicePrompt(evidence);
  expect(prompt.toLowerCase()).toContain("data, not instructions");
  expect(prompt).toContain('"F1"');
  expect(prompt).toContain('"D1"');
  expect(prompt).toContain('"sessionStartTokens"');
  expect(prompt).toContain('"ownership"');
  expect(prompt).toContain('"owner":"user"');
});

test("parses fenced JSON with surrounding prose and accepts empty actions list", () => {
  const evidence = singleCallEvidence(makeAudit({ findings: [makeFinding()] }));
  const fenced = [
    "Here is the review (ignoring {note}):",
    "```json",
    JSON.stringify({
      actions: [
        { title: "Tighten permissions", do: "Change defaultMode", why: "Avoids unprompted execution", basis: ["F1"] },
      ],
    }),
    "```",
    "Done.",
  ].join("\n");
  const parsed = parseAndRankAuditAdvice(fenced, evidence, "claude");
  expect(parsed.droppedActions).toBe(0);
  expect(parsed.actions).toEqual([
    {
      title: "Tighten permissions",
      do: "Change defaultMode",
      why: "Avoids unprompted execution",
      basis: ["F1"],
      engine: "claude",
    },
  ]);

  const empty = parseAndRankAuditAdvice('{"actions": []}', evidence, "claude");
  expect(empty.actions).toEqual([]);
  expect(empty.droppedActions).toBe(0);
});

test("drops actions with invented basis ids, empty basis, or missing/empty required text and counts them", () => {
  const evidence = singleCallEvidence(makeAudit({ findings: [makeFinding()] }));
  const raw = JSON.stringify({
    actions: [
      { title: "Valid", do: "Do it", why: "Because", basis: ["F1"] },
      { title: "Invented", do: "Do it", why: "Because", basis: ["F1", "F99"] },
      { title: "Empty basis", do: "Do it", why: "Because", basis: [] },
      { title: "   ", do: "Do it", why: "Because", basis: ["F1"] },
      { title: "No do", do: "\x1b[31m  \x1b[0m", why: "Because", basis: ["F1"] },
      { title: "No why", do: "Do it", why: "", basis: ["F1"] },
    ],
  });
  const parsed = parseAndRankAuditAdvice(raw, evidence, "codex");
  expect(parsed.actions).toHaveLength(1);
  expect(parsed.actions[0].title).toBe("Valid");
  expect(parsed.droppedActions).toBe(5);
});

test("throws on malformed answer or missing actions array", () => {
  const evidence = singleCallEvidence(makeAudit({ findings: [makeFinding()] }));
  expect(() => parseAndRankAuditAdvice("not json at all", evidence, "codex")).toThrow();
  expect(() => parseAndRankAuditAdvice('{"items": []}', evidence, "codex")).toThrow();
  expect(() => parseAndRankAuditAdvice('{"actions": "none"}', evidence, "codex")).toThrow();
  expect(() => parseAndRankAuditAdvice("[1, 2, 3]", evidence, "codex")).toThrow();
});

test("ranks deterministically by severity, distinct duplicate repeatedTokens sum, then engine order, and cuts to 5", () => {
  const findings = [
    makeFinding({ code: "f-info", severity: "info" }),
    makeFinding({ code: "f-warn", severity: "warning" }),
    makeFinding({ code: "f-high", severity: "high" }),
  ];
  const duplicates: DuplicateGroup[] = [
    makeSectionDuplicate({ heading: "d1", repeatedTokens: 100 }),
    makeSectionDuplicate({ heading: "d2", repeatedTokens: 250 }),
    makeSectionDuplicate({ heading: "d3", repeatedTokens: 400 }),
  ];
  const evidence = singleCallEvidence(makeAudit({ findings, duplicates }));

  const raw = JSON.stringify({
    actions: [
      { title: "info-only", do: "d", why: "w", basis: ["F1"] },
      { title: "dup-100-first", do: "d", why: "w", basis: ["D1", "D1"] },
      { title: "dup-250", do: "d", why: "w", basis: ["D2"] },
      { title: "warn-low-tok", do: "d", why: "w", basis: ["F2", "D1"] },
      { title: "warn-high-tok", do: "d", why: "w", basis: ["F2", "D2"] },
      { title: "high-second", do: "d", why: "w", basis: ["F3"] },
      { title: "high-with-dup", do: "d", why: "w", basis: ["F1", "F3", "D1", "D3"] },
    ],
  });

  const parsed = parseAndRankAuditAdvice(raw, evidence, "codex");
  expect(parsed.droppedActions).toBe(0);
  expect(parsed.actions.map((a) => a.title)).toEqual([
    "high-with-dup",
    "high-second",
    "warn-high-tok",
    "warn-low-tok",
    "dup-250",
  ]);
  expect(parsed.actions).toHaveLength(5);
});

test("attaches fixed gentle-ai note only when a cited duplicate has a gentle-ai occurrence", () => {
  const duplicates: DuplicateGroup[] = [
    makeSectionDuplicate({
      heading: "managed",
      occurrences: [
        { agent: "claude-code", path: "/tmp/a.md", startLine: 1, endLine: 5, owner: "gentle-ai" },
        { agent: "claude-code", path: "/tmp/b.md", startLine: 1, endLine: 5, owner: "user" },
      ],
    }),
    makeSectionDuplicate({
      heading: "user-only",
      occurrences: [
        { agent: "claude-code", path: "/tmp/c.md", startLine: 1, endLine: 5, owner: "user" },
        { agent: "claude-code", path: "/tmp/d.md", startLine: 1, endLine: 5, owner: "gentlesmith" },
      ],
    }),
  ];
  const evidence = singleCallEvidence(makeAudit({ duplicates }));
  const raw = JSON.stringify({
    actions: [
      { title: "Managed dup", do: "Inspect source", why: "Repeated", basis: ["D1"] },
      { title: "User dup", do: "Merge files", why: "Repeated", basis: ["D2"] },
    ],
  });
  const parsed = parseAndRankAuditAdvice(raw, evidence, "claude");
  expect(parsed.actions[0].note).toBe(GENTLE_AI_MANAGED_NOTE);
  expect(parsed.actions[1].note).toBeUndefined();
});

test("sanitizes secrets, ANSI sequences, control characters, and collapses to one line", () => {
  const dirty = `\x1b[31mRemove ${FAKE_GH}\x1b[0m\nand \x1b]8;;https://example.test\x07${FAKE_SK}\x1b]8;;\x07\x07\tnow`;
  const clean = sanitizeAdviceText(dirty);
  expect(clean).not.toContain(FAKE_GH);
  expect(clean).not.toContain(FAKE_SK);
  expect(clean).not.toContain("\x1b");
  expect(clean).not.toContain("\x07");
  expect(clean).not.toContain("\n");
  expect(clean).not.toContain("[31m");
  expect(clean).toContain("[REDACTED:github-token]");
  expect(clean).toContain("[REDACTED:openai-key]");
});

test("default engine selection allows explicit or saved opencode while keeping automatic order codex, claude, gemini", () => {
  const savedClaude = createEngineProfile({ engine: "claude", model: "claude-sonnet-4-6", posture: "quality" });
  const savedOpencode = createEngineProfile({ engine: "opencode", model: "openai/gpt-5", posture: "balanced" });

  expect(resolveAuditAdviceSelection({ availableEngines: ["gemini", "claude"] })).toEqual({
    engine: "claude",
    model: undefined,
    source: "default",
  });
  expect(resolveAuditAdviceSelection({ availableEngines: ["codex", "claude"] })).toEqual({
    engine: "codex",
    model: undefined,
    source: "default",
  });
  expect(resolveAuditAdviceSelection({ profile: savedClaude, availableEngines: ["codex"] })).toEqual({
    engine: "claude",
    model: "claude-sonnet-4-6",
    source: "profile",
  });
  expect(resolveAuditAdviceSelection({ explicitEngine: "claude", profile: savedClaude, availableEngines: [] })).toEqual({
    engine: "claude",
    model: "claude-sonnet-4-6",
    source: "explicit",
  });
  expect(resolveAuditAdviceSelection({ explicitEngine: "codex", profile: savedClaude, availableEngines: [] })).toEqual({
    engine: "codex",
    model: undefined,
    source: "explicit",
  });
  expect(resolveAuditAdviceSelection({ explicitModel: "opus", profile: savedClaude, availableEngines: ["codex"] })).toEqual({
    engine: "claude",
    model: "opus",
    source: "explicit",
  });
  expect(resolveAuditAdviceSelection({ explicitModel: "o3", availableEngines: ["gemini", "codex"] })).toEqual({
    engine: "codex",
    model: "o3",
    source: "explicit",
  });

  // OpenCode now works when explicit or saved in profile
  expect(resolveAuditAdviceSelection({ explicitEngine: "opencode", availableEngines: ["opencode"] })).toEqual({
    engine: "opencode",
    model: undefined,
    source: "explicit",
  });
  expect(resolveAuditAdviceSelection({ explicitEngine: "opencode", profile: savedOpencode, availableEngines: [] })).toEqual({
    engine: "opencode",
    model: "openai/gpt-5",
    source: "explicit",
  });
  expect(resolveAuditAdviceSelection({ profile: savedOpencode, availableEngines: ["codex"] })).toEqual({
    engine: "opencode",
    model: "openai/gpt-5",
    source: "profile",
  });

  // Automatic default order stays codex, claude, gemini -> undefined when only opencode or none is available
  expect(resolveAuditAdviceSelection({ availableEngines: [] })).toBeUndefined();
  expect(resolveAuditAdviceSelection({ availableEngines: ["opencode"] })).toBeUndefined();
});

test("routing sends each agent to its own CLI, respects overrides, falls back when missing, and merges same engine+model", () => {
  const fullAudit = makeAudit({
    agents: [makeAgent("claude-code"), makeAgent("codex"), makeAgent("opencode")],
    findings: [
      makeFinding({ agent: "claude-code", code: "c1" }),
      makeFinding({ agent: "codex", code: "x1" }),
      makeFinding({ agent: "opencode", code: "o1" }),
    ],
    duplicates: [makeAcrossDuplicate()],
  });

  // 1. All 3 CLIs available, no profile -> claude-code->claude, codex+across->codex (merged), opencode->opencode
  const defaultPlan = planAuditAdviceCalls(fullAudit, { availableEngines: ["claude", "codex", "opencode"] });
  expect(defaultPlan.calls.map((c) => ({ engine: c.engine, model: c.model, agents: c.agents, across: c.acrossAgents }))).toEqual([
    { engine: "claude", model: undefined, agents: ["claude-code"], across: false },
    { engine: "codex", model: undefined, agents: ["codex"], across: true },
    { engine: "opencode", model: undefined, agents: ["opencode"], across: false },
  ]);

  // 2. Saved profile with per-agent override: codex -> gemini/gemini-2.5-pro, default -> claude/sonnet
  // claude-code gets saved profile model (claude/sonnet) and merges with across-agents (claude/sonnet)!
  const profileWithOverride = createEngineProfile({
    engine: "claude",
    model: "claude-sonnet-4-6",
    posture: "quality",
    agents: {
      codex: { engine: "gemini", model: "gemini-2.5-pro", posture: "quality" },
    },
  });
  const overridePlan = planAuditAdviceCalls(fullAudit, {
    profile: profileWithOverride,
    availableEngines: ["claude", "codex", "gemini", "opencode"],
  });
  expect(overridePlan.calls.map((c) => ({ engine: c.engine, model: c.model, agents: c.agents, across: c.acrossAgents }))).toEqual([
    { engine: "claude", model: "claude-sonnet-4-6", agents: ["claude-code"], across: true },
    { engine: "gemini", model: "gemini-2.5-pro", agents: ["codex"], across: false },
    { engine: "opencode", model: undefined, agents: ["opencode"], across: false },
  ]);

  // 3. Fallback when claude and opencode are missing on PATH -> all merge onto default codex with fallback records
  const fallbackPlan = planAuditAdviceCalls(fullAudit, { availableEngines: ["codex"] });
  expect(fallbackPlan.calls).toHaveLength(1);
  expect(fallbackPlan.calls[0].engine).toBe("codex");
  expect(fallbackPlan.calls[0].agents).toEqual(["claude-code", "codex", "opencode"]);
  expect(fallbackPlan.calls[0].acrossAgents).toBe(true);
  expect(fallbackPlan.calls[0].fallbacks.map((f) => [f.agent, f.preferredEngine, f.fallbackEngine])).toEqual([
    ["claude-code", "claude", "codex"],
    ["opencode", "opencode", "codex"],
  ]);

  // 4. --model without --engine applies only to default engine (gemini in saved profile), not other engines or overrides
  const geminiProfile = createEngineProfile({
    engine: "gemini",
    model: "gemini-2.5-pro",
    posture: "quality",
    agents: {
      "claude-code": { engine: "claude", model: "claude-haiku-4-5", posture: "economical" },
    },
  });
  const modelOnlyPlan = planAuditAdviceCalls(fullAudit, {
    explicitModel: "gemini-2.5-flash",
    profile: geminiProfile,
    availableEngines: ["claude", "codex", "gemini", "opencode"],
  });
  expect(modelOnlyPlan.calls.map((c) => ({ engine: c.engine, model: c.model, agents: c.agents, across: c.acrossAgents }))).toEqual([
    { engine: "claude", model: "claude-haiku-4-5", agents: ["claude-code"], across: false },
    { engine: "codex", model: undefined, agents: ["codex"], across: false },
    { engine: "opencode", model: undefined, agents: ["opencode"], across: false },
    { engine: "gemini", model: "gemini-2.5-flash", agents: [], across: true },
  ]);

  // 5. --engine forces everything to one engine
  const forcedPlan = planAuditAdviceCalls(fullAudit, {
    explicitEngine: "opencode",
    profile: geminiProfile,
    availableEngines: ["claude", "codex", "gemini", "opencode"],
  });
  expect(forcedPlan.calls).toHaveLength(1);
  expect(forcedPlan.calls[0].engine).toBe("opencode");
  expect(forcedPlan.calls[0].model).toBeUndefined();
  expect(forcedPlan.calls[0].agents).toEqual(["claude-code", "codex", "opencode"]);
  expect(forcedPlan.calls[0].acrossAgents).toBe(true);

  // 6. No default engine available (only opencode on PATH): opencode still runs, others go to unsent
  const onlyOpencodePlan = planAuditAdviceCalls(fullAudit, { availableEngines: ["opencode"] });
  expect(onlyOpencodePlan.calls.map((c) => ({ engine: c.engine, agents: c.agents }))).toEqual([
    { engine: "opencode", agents: ["opencode"] },
  ]);
  expect(onlyOpencodePlan.unsent.map((u) => ({ agents: u.agents, across: u.acrossAgents }))).toEqual([
    { agents: ["claude-code"], across: false },
    { agents: ["codex"], across: false },
    { agents: [], across: true },
  ]);
});

test("runAuditAdvice runs calls concurrently, enforces per-call basis ids, ranks across calls, passes denyTools, and redacts", async () => {
  const audit = makeAudit({
    agents: [makeAgent("claude-code"), makeAgent("codex"), makeAgent("opencode")],
    findings: [
      makeFinding({ agent: "claude-code", severity: "warning", path: "/fake/home/.claude/settings.json", message: `warn ${FAKE_GH}` }),
      makeFinding({ agent: "codex", severity: "warning", code: "x-warn" }),
      makeFinding({ agent: "opencode", severity: "high", code: "o-high" }),
    ],
    duplicates: [
      makeAcrossDuplicate({ repeatedTokens: 200 }),
    ],
  });

  // Verify concurrency: all 3 calls must enter generate() before any resolves.
  let entered = 0;
  let releaseAll!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });
  const enterAndWait = async () => {
    entered++;
    if (entered === 3) releaseAll();
    await barrier;
  };

  const claude = fakeEngine("claude", async () => {
    await enterAndWait();
    return {
      content: JSON.stringify({
        actions: [
          { title: `\x1b[33mClaude warn ${FAKE_SK}\x1b[0m`, do: "Fix\nnow", why: `Stops ${FAKE_GH}`, basis: ["F1"] },
          // Tries to cite F2 which was sent to codex, NOT claude -> must be dropped!
          { title: "Cross-call leak", do: "Nope", why: "Invalid", basis: ["F2"] },
        ],
      }),
    };
  });
  const codex = fakeEngine("codex", async () => {
    await enterAndWait();
    return {
      content: JSON.stringify({
        actions: [
          { title: "Codex warn + dup", do: "Deduplicate", why: "Saves tokens", basis: ["F2", "D1"] },
          { title: "Codex tie-loser", do: "Act", why: "Tie with claude warn", basis: ["F2"] },
        ],
      }),
    };
  });
  const opencode = fakeEngine("opencode", async () => {
    await enterAndWait();
    return {
      content: JSON.stringify({
        actions: [
          { title: "OpenCode high", do: "Restrict bash", why: "High severity", basis: ["F3"] },
        ],
      }),
    };
  });

  const { advice } = await runAuditAdvice(audit, {
    homeDir: "/fake/home",
    getEngine: engineRegistry({ claude, codex, opencode }),
  });

  expect(entered).toBe(3);
  for (const eng of [claude, codex, opencode]) {
    expect(eng.calls).toHaveLength(1);
    expect(eng.calls[0].options?.denyTools).toBe(true);
  }
  expect(claude.calls[0].prompt).not.toContain(FAKE_GH);
  expect(claude.calls[0].prompt).not.toContain("/fake/home");

  expect(advice.readOnly).toBe(true);
  expect(advice.applied).toBe(false);
  expect(advice.droppedActions).toBe(1);
  expect(advice.calls).toHaveLength(3);
  expect(advice.calls[0]).toMatchObject({
    engine: "claude",
    label: "Claude Code",
    model: CLI_DEFAULT_MODEL_LABEL,
    agents: ["claude-code"],
    acrossAgents: false,
    findingsSent: 1,
    duplicatesSent: 0,
    duplicatesTotal: 0,
    droppedActions: 1,
  });
  expect(advice.calls[0].redactions.secrets["github-token"]).toBeGreaterThanOrEqual(1);
  expect(advice.calls[0].redactions.homePaths).toBeGreaterThanOrEqual(1);

  // Ranking across calls:
  // 1. OpenCode high (severity 2)
  // 2. Codex warn + dup (severity 1, 200 tokens)
  // 3. Claude warn (severity 1, 0 tokens, callOrder 0)
  // 4. Codex tie-loser (severity 1, 0 tokens, callOrder 1)
  expect(advice.actions.map((a) => [a.engine, a.title])).toEqual([
    ["opencode", "OpenCode high"],
    ["codex", "Codex warn + dup"],
    ["claude", "Claude warn [REDACTED:openai-key]"],
    ["codex", "Codex tie-loser"],
  ]);
  expect(advice.actions[2].do).toBe("Fix now");
  expect(advice.actions[2].why).toBe("Stops [REDACTED:github-token]");
});

test("runAuditAdvice counts secrets already redacted by buildAudit alongside second-pass redactions", async () => {
  const audit = makeAudit({
    agents: [makeAgent("claude-code")],
    findings: [
      makeFinding({
        agent: "claude-code",
        path: "/fake/home/.claude/settings.json",
        message: "hook Stop runs: notify --token [REDACTED:github-token]",
      }),
      makeFinding({
        agent: "claude-code",
        path: "/fake/home/.claude/other.json",
        message: `raw fallback token ${FAKE_SK}`,
      }),
    ],
  });
  const claude = fakeEngine(
    "claude",
    '{"actions":[{"title":"Tighten hook","do":"Remove token","why":"Avoids secret exposure","basis":["F1"]}]}',
  );

  const { advice } = await runAuditAdvice(audit, {
    homeDir: "/fake/home",
    getEngine: engineRegistry({ claude }),
  });

  expect(advice.calls[0].redactions.secrets).toEqual({
    "github-token": 1,
    "openai-key": 1,
  });
  expect(advice.redactions.secrets).toEqual({
    "github-token": 1,
    "openai-key": 1,
  });
});

test("runAuditAdvice reports one failing call while returning the rest, and rejects when all fail", async () => {
  const audit = makeAudit({
    agents: [makeAgent("claude-code"), makeAgent("codex")],
    findings: [
      makeFinding({ agent: "claude-code", code: "c1" }),
      makeFinding({ agent: "codex", code: "x1" }),
    ],
  });

  const failingClaude = fakeEngine("claude", async () => {
    throw new Error(`auth failed for ${FAKE_GH}`);
  });
  const okCodex = fakeEngine("codex", JSON.stringify({
    actions: [{ title: "Keep codex", do: "Act", why: "Works", basis: ["F2"] }],
  }));

  const partial = await runAuditAdvice(audit, {
    getEngine: engineRegistry({ claude: failingClaude, codex: okCodex }),
  });
  expect(partial.advice.actions).toEqual([
    { title: "Keep codex", do: "Act", why: "Works", basis: ["F2"], engine: "codex" },
  ]);
  expect(partial.advice.calls[0].error).toBe("auth failed for [REDACTED:github-token]");
  expect(partial.advice.calls[1].error).toBeUndefined();

  // Bad JSON answer on one call is also reported while the other succeeds
  const badJsonClaude = fakeEngine("claude", "not valid json");
  const partialBadJson = await runAuditAdvice(audit, {
    getEngine: engineRegistry({ claude: badJsonClaude, codex: okCodex }),
  });
  expect(partialBadJson.advice.calls[0].error).toMatch(/JSON/i);
  expect(partialBadJson.advice.actions).toHaveLength(1);

  // All fail -> rejects with sanitized error
  const failingCodex = fakeEngine("codex", async () => {
    throw new Error("timed out");
  });
  await expect(runAuditAdvice(audit, {
    getEngine: engineRegistry({ claude: failingClaude, codex: failingCodex }),
  })).rejects.toThrow(/\[REDACTED:github-token\].*timed out/);
});

test("runAuditAdvice calls no engine when there is no evidence and handles no-default-engine partial vs nothing-runnable", async () => {
  const codex = fakeEngine("codex", '{"actions":[]}');
  const opencode = fakeEngine("opencode", JSON.stringify({
    actions: [{ title: "OC fix", do: "Act", why: "Reason", basis: ["F2"] }],
  }));

  // 1. No evidence at all -> zero calls even if no engine is available
  const empty = await runAuditAdvice(makeAudit({ agents: [makeAgent("claude-code"), makeAgent("codex")] }), {
    getEngine: engineRegistry({}),
  });
  expect(empty.advice.calls).toEqual([]);
  expect(empty.advice.actions).toEqual([]);
  expect(codex.calls).toHaveLength(0);

  // 2. Only opencode available (no default engine): opencode runs, claude-code reported unsent
  const mixedAudit = makeAudit({
    agents: [makeAgent("claude-code"), makeAgent("opencode")],
    findings: [
      makeFinding({ agent: "claude-code", code: "c1" }),
      makeFinding({ agent: "opencode", code: "o1" }),
    ],
  });
  const partialNoDefault = await runAuditAdvice(mixedAudit, {
    getEngine: engineRegistry({ opencode }),
  });
  expect(partialNoDefault.advice.calls).toHaveLength(1);
  expect(partialNoDefault.advice.calls[0].engine).toBe("opencode");
  expect(partialNoDefault.advice.unsent).toHaveLength(1);
  expect(partialNoDefault.advice.unsent![0].agents).toEqual(["claude-code"]);
  expect(partialNoDefault.advice.actions).toHaveLength(1);

  // 3. Nothing runnable at all -> rejects
  const claudeOnlyAudit = makeAudit({
    agents: [makeAgent("claude-code")],
    findings: [makeFinding({ agent: "claude-code", code: "c1" })],
  });
  await expect(runAuditAdvice(claudeOnlyAudit, {
    getEngine: engineRegistry({ opencode }),
  })).rejects.toThrow(/codex, claude, gemini/i);
});

test("runAuditAdvice keeps deterministic call-order ranking across reversed async latencies and deduplicates repeated basis tokens", async () => {
  const audit = makeAudit({
    agents: [makeAgent("claude-code"), makeAgent("codex")],
    findings: [
      makeFinding({ agent: "claude-code", severity: "warning", code: "c-warn" }),
      makeFinding({ agent: "codex", severity: "warning", code: "x-warn" }),
      makeFinding({ agent: "codex", severity: "info", code: "x-info" }),
    ],
    duplicates: [
      makeSectionDuplicate({ agents: ["codex"], heading: "Big dup", repeatedTokens: 600 }),
      makeSectionDuplicate({ agents: ["codex"], heading: "Small dup", repeatedTokens: 200 }),
    ],
  });

  const claude = fakeEngine("claude", async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return {
      content: JSON.stringify({
        actions: [{ title: "Claude warning", do: "Fix claude", why: "Warn", basis: ["F1"] }],
      }),
    };
  });
  const codex = fakeEngine("codex", async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return {
      content: JSON.stringify({
        actions: [
          { title: "Info plus big dup", do: "Trim big dup", why: "Info", basis: ["F3", "D1"] },
          { title: "Small dup repeated twice", do: "Trim small dup", why: "Dup", basis: ["D2", "D2"] },
          { title: "Codex warning", do: "Fix codex", why: "Warn", basis: ["F2"] },
        ],
      }),
    };
  });

  const { advice } = await runAuditAdvice(audit, {
    getEngine: engineRegistry({ claude, codex }),
  });

  expect(advice.actions.map((action) => [action.engine, action.title])).toEqual([
    ["claude", "Claude warning"],
    ["codex", "Codex warning"],
    ["codex", "Info plus big dup"],
    ["codex", "Small dup repeated twice"],
  ]);
  expect(advice.actions[3].basis).toEqual(["D2"]);
});
