import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  createEngineProfile,
  engineProfileSummary,
  evaluateAssistedTaskRisk,
  removeAgentEngineOverride,
  resolveGenerationSelection,
  setAgentEngineOverride,
} from "../src/application/engine-profile";
import {
  clearEngineProfile,
  loadEngineProfile,
  saveEngineProfile,
} from "../src/adapters/file-engine-profile-store";

describe("generation engine profiles", () => {
  test("requires an explicit model and marks economical profiles as low confidence", () => {
    expect(() => createEngineProfile({
      engine: "opencode",
      model: " ",
      posture: "economical",
    })).toThrow("explicit model");

    expect(createEngineProfile({
      engine: "opencode",
      model: "opencode/big-pickle",
      posture: "economical",
      configuredAt: "2026-06-13T00:00:00.000Z",
    })).toEqual({
      engine: "opencode",
      model: "opencode/big-pickle",
      posture: "economical",
      risk: "low-confidence",
      configuredAt: "2026-06-13T00:00:00.000Z",
    });
  });

  test("never resolves an unknown implicit model", () => {
    expect(() => resolveGenerationSelection({ explicitEngine: "codex" }))
      .toThrow("requires an explicit --model");
    expect(resolveGenerationSelection({})).toBeUndefined();
  });

  test("uses a matching saved profile and persists it outside the repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-engine-profile-"));
    const path = join(root, "engine.yaml");
    const profile = createEngineProfile({
      engine: "codex",
      model: "gpt-5.4-mini",
      posture: "balanced",
      configuredAt: "2026-06-13T00:00:00.000Z",
    });
    try {
      await saveEngineProfile(path, profile);
      expect(await loadEngineProfile(path)).toEqual(profile);
      expect(resolveGenerationSelection({
        explicitEngine: "codex",
        profile,
      })).toMatchObject({
        engine: "codex",
        model: "gpt-5.4-mini",
        source: "explicit",
      });
      await clearEngineProfile(path);
      expect(await loadEngineProfile(path)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("summarizes the assistant without exposing engine details in the primary UX", () => {
    expect(engineProfileSummary(undefined)).toBe("AI help: setup when needed");
    expect(engineProfileSummary(createEngineProfile({
      engine: "codex",
      model: "gpt-5.4-mini",
      posture: "balanced",
      configuredAt: "2026-06-13T00:00:00.000Z",
    }))).toBe("AI help: balanced · ready");
    expect(engineProfileSummary(createEngineProfile({
      engine: "opencode",
      model: "opencode/big-pickle",
      posture: "economical",
      configuredAt: "2026-06-13T00:00:00.000Z",
    }))).toBe("AI help: economical · review carefully");
  });

  test("raises review requirements for whole-harness assessment by task risk", () => {
    expect(evaluateAssistedTaskRisk("harness-assessment", "quality")).toMatchObject({
      review: "standard",
      proposalOnly: true,
      notice: "Whole-harness assessment: quality mode · review-first.",
    });
    expect(evaluateAssistedTaskRisk("harness-assessment", "balanced")).toMatchObject({
      review: "strong",
      proposalOnly: true,
      notice: "Whole-harness assessment: quality recommended · strong review required.",
    });
    expect(evaluateAssistedTaskRisk("harness-assessment", "economical")).toMatchObject({
      review: "strong",
      proposalOnly: true,
      notice: "Whole-harness assessment: economical mode · proposal-only, verify every claim.",
    });
    expect(evaluateAssistedTaskRisk("bounded-generation", "economical")).toMatchObject({
      review: "standard",
      proposalOnly: false,
    });
  });

  test("loads a pre-override profile file unchanged without adding an agents key", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-engine-compat-"));
    const path = join(root, "engine.yaml");
    try {
      await Bun.write(path, [
        "engine: codex",
        "model: gpt-5.4-mini",
        "posture: balanced",
        "risk: standard",
        "configuredAt: 2026-06-13T00:00:00.000Z",
        "",
      ].join("\n"));

      const loaded = await loadEngineProfile(path);
      expect(loaded).toEqual({
        engine: "codex",
        model: "gpt-5.4-mini",
        posture: "balanced",
        risk: "standard",
        configuredAt: "2026-06-13T00:00:00.000Z",
      });
      expect("agents" in loaded!).toBe(false);

      const emptyOverrides = createEngineProfile({
        engine: "codex",
        model: "gpt-5.4-mini",
        posture: "balanced",
        configuredAt: "2026-06-13T00:00:00.000Z",
        agents: {},
      });
      expect("agents" in emptyOverrides).toBe(false);
      await saveEngineProfile(path, emptyOverrides);
      const raw = await readFile(path, "utf8");
      expect(raw).not.toContain("agents:");
      expect("agents" in parseYaml(raw)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("stores, validates, and updates per-agent overrides while keeping resolveGenerationSelection strict", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-engine-agents-"));
    const path = join(root, "engine.yaml");
    try {
      const base = createEngineProfile({
        engine: "codex",
        model: "gpt-5.4-mini",
        posture: "balanced",
        configuredAt: "2026-06-13T00:00:00.000Z",
      });
      const withOpenCode = setAgentEngineOverride(base, "opencode", {
        engine: "opencode",
        model: " opencode/big-pickle ",
        posture: "economical",
      });
      const withBoth = setAgentEngineOverride(withOpenCode, "claude-code", {
        engine: "claude",
        model: "claude-sonnet-4-6",
        posture: "quality",
      });

      expect(Object.keys(withBoth.agents!)).toEqual(["claude-code", "opencode"]);
      expect(withBoth.agents).toEqual({
        "claude-code": { engine: "claude", model: "claude-sonnet-4-6", posture: "quality" },
        opencode: { engine: "opencode", model: "opencode/big-pickle", posture: "economical" },
      });

      await saveEngineProfile(path, withBoth);
      expect(await loadEngineProfile(path)).toEqual(withBoth);

      // resolveGenerationSelection still refuses an implicit model for another engine
      expect(() => resolveGenerationSelection({ explicitEngine: "claude", profile: withBoth }))
        .toThrow("requires an explicit --model");

      expect(() => setAgentEngineOverride(base, "codex", {
        engine: "codex",
        model: "   ",
        posture: "balanced",
      })).toThrow("explicit model");

      const onlyOpenCode = removeAgentEngineOverride(withBoth, "claude-code");
      expect(onlyOpenCode.agents).toEqual({
        opencode: { engine: "opencode", model: "opencode/big-pickle", posture: "economical" },
      });
      const noneLeft = removeAgentEngineOverride(onlyOpenCode, "opencode");
      expect("agents" in noneLeft).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects invalid per-agent override entries with messages naming the file and agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-engine-invalid-agents-"));
    const path = join(root, "engine.yaml");
    const header = [
      "engine: codex",
      "model: gpt-5.4-mini",
      "posture: balanced",
      "risk: standard",
      "configuredAt: 2026-06-13T00:00:00.000Z",
    ];
    try {
      await Bun.write(path, [...header, "agents:", "  cursor:", "    engine: codex", "    model: gpt-5.4", "    posture: balanced", ""].join("\n"));
      await expect(loadEngineProfile(path)).rejects.toThrow(path);
      await expect(loadEngineProfile(path)).rejects.toThrow("cursor");

      await Bun.write(path, [...header, "agents:", "  claude-code:", "    engine: unknown-cli", "    model: m", "    posture: balanced", ""].join("\n"));
      await expect(loadEngineProfile(path)).rejects.toThrow(path);
      await expect(loadEngineProfile(path)).rejects.toThrow("claude-code");

      await Bun.write(path, [...header, "agents:", "  codex:", "    engine: codex", "    model: '   '", "    posture: balanced", ""].join("\n"));
      await expect(loadEngineProfile(path)).rejects.toThrow(path);
      await expect(loadEngineProfile(path)).rejects.toThrow("codex");

      await Bun.write(path, [...header, "agents:", "  codex:", "    engine: codex", "    posture: balanced", ""].join("\n"));
      await expect(loadEngineProfile(path)).rejects.toThrow(path);
      await expect(loadEngineProfile(path)).rejects.toThrow("codex");

      await Bun.write(path, [...header, "agents:", "  opencode:", "    engine: opencode", "    model: opencode/big-pickle", "    posture: turbo", ""].join("\n"));
      await expect(loadEngineProfile(path)).rejects.toThrow(path);
      await expect(loadEngineProfile(path)).rejects.toThrow("opencode");

      await Bun.write(path, [...header, "agents: []", ""].join("\n"));
      await expect(loadEngineProfile(path)).rejects.toThrow(path);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
