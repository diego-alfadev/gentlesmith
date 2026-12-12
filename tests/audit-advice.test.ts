import { expect, test } from "bun:test";
import { AUDIT_SCHEMA, type AuditFinding, type AuditResult } from "../src/application/audit";
import {
  buildAuditAdviceEvidence,
  buildAuditAdvicePrompt,
  CLI_DEFAULT_MODEL_LABEL,
  GENTLE_AI_MANAGED_NOTE,
  parseAndRankAuditAdvice,
  resolveAuditAdviceSelection,
  runAuditAdvice,
  sanitizeAdviceText,
} from "../src/application/audit-advice";
import { createEngineProfile } from "../src/application/engine-profile";
import type { EngineGeneration, GenerationEngine, GenerationOptions } from "../src/application/generation-engine";
import type { DuplicateGroup, SectionDuplicate } from "../src/domain/duplicates";
import { TOKEN_ESTIMATE } from "../src/domain/token-cost";

const FAKE_GH = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
const FAKE_SK = ["sk", "testsecretvalue0123456789abcdef"].join("-");

function makeAudit(overrides: Partial<AuditResult> = {}): AuditResult {
  return {
    schema: AUDIT_SCHEMA,
    rulesCheckedAt: "2026-12-06",
    tokenEstimate: TOKEN_ESTIMATE,
    agents: [
      {
        id: "claude-code",
        label: "Claude Code",
        configHome: "/tmp/home/.claude",
        configHomeSource: "default",
        projectRoot: "/tmp/proj",
        ownership: { user: 100, "gentle-ai": 200, gentlesmith: 50, synaptic: 0, unknown: 0 },
        findingCounts: { high: 1, warning: 1, info: 1 },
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
        duplicateCounts: { sections: 1, mcpServers: 0, skills: 0, acrossAgents: 0, repeatedBytes: 350, repeatedTokens: 100 },
      },
    ],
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

function fakeEngine(
  reply: string | ((prompt: string, options?: GenerationOptions) => Promise<EngineGeneration> | EngineGeneration),
  overrides: Partial<GenerationEngine> = {},
): GenerationEngine & { calls: Array<{ prompt: string; options?: GenerationOptions }> } {
  const calls: Array<{ prompt: string; options?: GenerationOptions }> = [];
  return {
    id: "codex",
    label: "Codex",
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

test("evidence assigns F1..Fn and D1..Dm in audit order and caps duplicates at 30 by repeatedTokens desc then audit order", () => {
  const findings = [
    makeFinding({ code: "first", severity: "info" }),
    makeFinding({ code: "second", severity: "high" }),
  ];
  const duplicates: DuplicateGroup[] = [];
  // 0: section with 50 tokens
  duplicates.push(makeSectionDuplicate({ heading: "dup-0", repeatedTokens: 50 }));
  // 1..29: 29 mcp duplicates (0 repeatedTokens)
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
  // 30..34: 5 sections with high repeatedTokens (500..100)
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

  const evidence = buildAuditAdviceEvidence(makeAudit({ findings, duplicates }));
  expect(evidence.findings.map((f) => [f.id, f.code])).toEqual([
    ["F1", "first"],
    ["F2", "second"],
  ]);
  expect(evidence.duplicatesTotal).toBe(35);
  expect(evidence.duplicates).toHaveLength(30);
  // Selected: index 0 (50 tok), indices 1..24 (0 tok, lowest audit order), indices 30..34 (500..100 tok).
  // Assigned D1..D30 in audit order!
  expect(evidence.duplicates[0].id).toBe("D1");
  expect((evidence.duplicates[0] as SectionDuplicate).heading).toBe("dup-0");
  expect(evidence.duplicates[1].id).toBe("D2");
  expect(evidence.duplicates[1].kind === "mcp-server" && evidence.duplicates[1].names[0]).toBe("mcp-1");
  expect(evidence.duplicates[24].id).toBe("D25");
  expect(evidence.duplicates[24].kind === "mcp-server" && evidence.duplicates[24].names[0]).toBe("mcp-24");
  expect(evidence.duplicates[25].id).toBe("D26");
  expect((evidence.duplicates[25] as SectionDuplicate).heading).toBe("high-0");
  expect(evidence.duplicates[29].id).toBe("D30");
  expect((evidence.duplicates[29] as SectionDuplicate).heading).toBe("high-4");
  // Section duplicates carry the owner of each occurrence.
  const high0 = evidence.duplicates[25] as SectionDuplicate & { id: string };
  expect(high0.occurrences.map((o) => o.owner)).toEqual(["gentle-ai", "user"]);

  // Per-agent totals go along as non-citable context.
  expect(evidence.context.agents).toEqual([
    expect.objectContaining({
      id: "claude-code",
      sessionStartTokens: 100,
      ownership: { user: 100, "gentle-ai": 200, gentlesmith: 50, synaptic: 0, unknown: 0 },
    }),
  ]);
});

test("prompt marks evidence as data not instructions and keeps context non-citable", () => {
  const evidence = buildAuditAdviceEvidence(makeAudit({
    findings: [makeFinding()],
    duplicates: [makeSectionDuplicate()],
  }));
  const prompt = buildAuditAdvicePrompt(evidence);
  expect(prompt.toLowerCase()).toContain("data, not instructions");
  expect(prompt).toContain('"F1"');
  expect(prompt).toContain('"D1"');
  expect(prompt).toContain('"sessionStartTokens"');
  expect(prompt).toContain('"ownership"');
  expect(prompt).toContain('"owner": "user"');
});

test("parses fenced JSON with surrounding prose and accepts empty actions list", () => {
  const evidence = buildAuditAdviceEvidence(makeAudit({ findings: [makeFinding()] }));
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
  const parsed = parseAndRankAuditAdvice(fenced, evidence);
  expect(parsed.droppedActions).toBe(0);
  expect(parsed.actions).toEqual([
    { title: "Tighten permissions", do: "Change defaultMode", why: "Avoids unprompted execution", basis: ["F1"] },
  ]);

  const empty = parseAndRankAuditAdvice('{"actions": []}', evidence);
  expect(empty.actions).toEqual([]);
  expect(empty.droppedActions).toBe(0);
});

test("drops actions with invented basis ids, empty basis, or missing/empty required text and counts them", () => {
  const evidence = buildAuditAdviceEvidence(makeAudit({ findings: [makeFinding()] }));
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
  const parsed = parseAndRankAuditAdvice(raw, evidence);
  expect(parsed.actions).toHaveLength(1);
  expect(parsed.actions[0].title).toBe("Valid");
  expect(parsed.droppedActions).toBe(5);
});

test("throws on malformed answer or missing actions array", () => {
  const evidence = buildAuditAdviceEvidence(makeAudit({ findings: [makeFinding()] }));
  expect(() => parseAndRankAuditAdvice("not json at all", evidence)).toThrow();
  expect(() => parseAndRankAuditAdvice('{"items": []}', evidence)).toThrow();
  expect(() => parseAndRankAuditAdvice('{"actions": "none"}', evidence)).toThrow();
  expect(() => parseAndRankAuditAdvice("[1, 2, 3]", evidence)).toThrow();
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
  const evidence = buildAuditAdviceEvidence(makeAudit({ findings, duplicates }));

  const raw = JSON.stringify({
    actions: [
      { title: "info-only", do: "d", why: "w", basis: ["F1"] },                                 // rank 0, tok 0, order 0 -> 7th (cut)
      { title: "dup-100-first", do: "d", why: "w", basis: ["D1", "D1"] },                       // rank 0, distinct tok 100, order 1 -> 6th (cut)
      { title: "dup-250", do: "d", why: "w", basis: ["D2"] },                                   // rank 0, tok 250, order 2 -> 5th
      { title: "warn-low-tok", do: "d", why: "w", basis: ["F2", "D1"] },                        // rank 1, tok 100, order 3 -> 4th
      { title: "warn-high-tok", do: "d", why: "w", basis: ["F2", "D2"] },                       // rank 1, tok 250, order 4 -> 3rd
      { title: "high-second", do: "d", why: "w", basis: ["F3"] },                               // rank 2, tok 0, order 5 -> 2nd
      { title: "high-with-dup", do: "d", why: "w", basis: ["F1", "F3", "D1", "D3"] },           // rank 2, tok 500, order 6 -> 1st
    ],
  });

  const parsed = parseAndRankAuditAdvice(raw, evidence);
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
  const evidence = buildAuditAdviceEvidence(makeAudit({ duplicates }));
  const raw = JSON.stringify({
    actions: [
      { title: "Managed dup", do: "Inspect source", why: "Repeated", basis: ["D1"] },
      { title: "User dup", do: "Merge files", why: "Repeated", basis: ["D2"] },
    ],
  });
  const parsed = parseAndRankAuditAdvice(raw, evidence);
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

test("selection follows explicit flags > saved profile > first available of codex, claude, gemini and refuses opencode", () => {
  const savedClaude = createEngineProfile({ engine: "claude", model: "claude-sonnet-4-6", posture: "quality" });
  const savedOpencode = createEngineProfile({ engine: "opencode", model: "openai/gpt-5", posture: "balanced" });

  // Nothing configured -> first available of codex, claude, gemini with CLI default model (undefined)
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

  // Saved profile without flags
  expect(resolveAuditAdviceSelection({ profile: savedClaude, availableEngines: ["codex"] })).toEqual({
    engine: "claude",
    model: "claude-sonnet-4-6",
    source: "profile",
  });

  // --engine X without --model uses saved profile model when for X, else CLI default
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

  // --model alone uses saved profile engine, else first available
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

  // Explicit flags override even a saved opencode profile
  expect(resolveAuditAdviceSelection({ explicitEngine: "gemini", profile: savedOpencode, availableEngines: [] })).toEqual({
    engine: "gemini",
    model: undefined,
    source: "explicit",
  });

  // Refuses opencode via explicit flag or saved profile
  expect(() => resolveAuditAdviceSelection({ explicitEngine: "opencode", availableEngines: ["opencode"] })).toThrow(/opencode/i);
  expect(() => resolveAuditAdviceSelection({ profile: savedOpencode, availableEngines: ["codex"] })).toThrow(/opencode/i);
  expect(() => resolveAuditAdviceSelection({ explicitModel: "m", profile: savedOpencode, availableEngines: ["codex"] })).toThrow(/opencode/i);

  // No engine available when unconfigured
  expect(() => resolveAuditAdviceSelection({ availableEngines: [] })).toThrow(/codex, claude, gemini/i);
  expect(() => resolveAuditAdviceSelection({ availableEngines: ["opencode"] })).toThrow(/codex, claude, gemini/i);
});

test("runAuditAdvice redacts prompt through generateAgentProposal, sanitizes reply, and reports CLI default model", async () => {
  const audit = makeAudit({
    findings: [makeFinding({ path: `/fake/home/.claude/settings.json`, message: `leaked ${FAKE_GH}` })],
  });
  const engine = fakeEngine(JSON.stringify({
    actions: [
      {
        title: `\x1b[33mFix ${FAKE_SK}\x1b[0m`,
        do: "Move token to env\nline 2",
        why: `Stops ${FAKE_GH} leak`,
        basis: ["F1"],
      },
    ],
  }));

  const { advice } = await runAuditAdvice(audit, engine, { homeDir: "/fake/home", selectionSource: "default" });
  expect(engine.calls).toHaveLength(1);
  // Prompt sent to engine was redacted via generateAgentProposal
  expect(engine.calls[0].prompt).not.toContain(FAKE_GH);
  expect(engine.calls[0].prompt).not.toContain("/fake/home");
  expect(engine.calls[0].options?.model).toBeUndefined();

  expect(advice.readOnly).toBe(true);
  expect(advice.applied).toBe(false);
  expect(advice.engine).toBe("codex");
  expect(advice.model).toBe(CLI_DEFAULT_MODEL_LABEL);
  expect(advice.redactions.secrets["github-token"]).toBeGreaterThanOrEqual(1);
  expect(advice.redactions.homePaths).toBeGreaterThanOrEqual(1);
  expect(advice.actions).toHaveLength(1);
  expect(advice.actions[0].title).toBe("Fix [REDACTED:openai-key]");
  expect(advice.actions[0].do).toBe("Move token to env line 2");
  expect(advice.actions[0].why).toBe("Stops [REDACTED:github-token] leak");
});
