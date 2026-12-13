import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateAgentProposal,
  probeGenerationEngine,
  type GenerationEngine,
} from "../src/application/generation-engine";
import { runCleanupCoach } from "../src/application/coach-cleanup";
import {
  buildEngineCommand,
  createCliGenerationEngine,
  isEngineId,
  OPENCODE_DENY_TOOLS_AGENT,
  parseEngineGeneration,
  parseModelList,
} from "../src/adapters/cli-generation-engine";

describe("generation engine port", () => {
  test("generates a normalized proposal through the application port", async () => {
    const engine: GenerationEngine = {
      id: "codex",
      label: "Fake Codex",
      available: () => true,
      generate: async (prompt) => ({ content: `  Proposal for: ${prompt}  ` }),
    };

    await expect(generateAgentProposal("clean this harness", engine)).resolves.toEqual({
      engine: "codex",
      content: "Proposal for: clean this harness",
      metrics: {
        durationMs: expect.any(Number),
      },
    });
  });

  test("refuses unavailable and empty engines", async () => {
    const unavailable: GenerationEngine = {
      id: "claude",
      label: "Fake Claude",
      available: () => false,
      generate: async () => ({ content: "unused" }),
    };
    const empty: GenerationEngine = {
      id: "gemini",
      label: "Fake Gemini",
      available: () => true,
      generate: async () => ({ content: "  " }),
    };

    await expect(generateAgentProposal("prompt", unavailable)).rejects.toThrow("not available on PATH");
    await expect(generateAgentProposal("prompt", empty)).rejects.toThrow("returned an empty proposal");
  });

  test("runs the cleanup case through an injected engine without writes", async () => {
    const prompts: string[] = [];
    const engine: GenerationEngine = {
      id: "opencode",
      label: "Fake OpenCode",
      available: () => true,
      generate: async (prompt) => {
        prompts.push(prompt);
        return { content: "Keep Codex as a starter source, then compare Gemini rules." };
      },
    };

    const result = await runCleanupCoach({
      cwd: "/workspace",
      homeDir: "/home/user",
      candidates: [],
      capabilities: [],
      warnings: [],
      nextAction: {
        kind: "browse-manual",
        command: "gentlesmith browse",
        note: "Choose a source manually.",
      },
    }, engine);

    expect(result.proposal).toEqual({
      engine: "opencode",
      content: "Keep Codex as a starter source, then compare Gemini rules.",
      metrics: {
        durationMs: expect.any(Number),
      },
    });
    expect(prompts[0]).toContain("Act as a Gentlesmith profile architect.");
    expect(prompts[0]).toContain("Operate in read-only proposal mode.");
  });

  test("probes real model access with a tiny marker response", async () => {
    const prompts: string[] = [];
    const engine: GenerationEngine = {
      id: "opencode",
      label: "Fake OpenCode",
      available: () => true,
      generate: async (prompt) => {
        prompts.push(prompt);
        return { content: "GENTLESMITH_PROBE_OK" };
      },
    };

    await expect(probeGenerationEngine(engine, { model: "test-model" })).resolves.toMatchObject({
      engine: "opencode",
      model: "test-model",
      routable: true,
    });
    expect(prompts).toEqual(["Reply with exactly GENTLESMITH_PROBE_OK."]);
  });

  test("rejects unavailable or non-compliant model probes", async () => {
    const unavailable: GenerationEngine = {
      id: "claude",
      label: "Fake Claude",
      available: () => false,
      generate: async () => ({ content: "unused" }),
    };
    const wrongModel: GenerationEngine = {
      id: "codex",
      label: "Fake Codex",
      available: () => true,
      generate: async () => ({ content: "hello" }),
    };

    await expect(probeGenerationEngine(unavailable, { model: "test" }))
      .rejects.toThrow("not available on PATH");
    await expect(probeGenerationEngine(wrongModel, { model: "test" }))
      .rejects.toThrow("did not return the verification marker");
  });
});

describe("CLI generation engine adapters", () => {
  test("builds argv without shell interpolation", () => {
    expect(buildEngineCommand("codex", "audit me")).toEqual({
      command: "codex",
      args: ["exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", "audit me"],
    });
    expect(buildEngineCommand("claude", "audit me")).toEqual({
      command: "claude",
      args: ["--permission-mode", "plan", "--no-session-persistence", "--print", "-p", "audit me"],
    });
    expect(buildEngineCommand("gemini", "audit me")).toEqual({
      command: "gemini",
      args: ["--approval-mode", "plan", "-p", "audit me"],
    });
    expect(buildEngineCommand("opencode", "audit me")).toEqual({
      command: "opencode",
      args: ["run", "--format", "json", "audit me"],
    });
    expect(buildEngineCommand("codex", "audit me", { model: "gpt-5.4-mini" })).toEqual({
      command: "codex",
      args: [
        "exec",
        "--sandbox",
        "read-only",
        "--ephemeral",
        "--skip-git-repo-check",
        "--model",
        "gpt-5.4-mini",
        "audit me",
      ],
    });
  });

  test("keeps every engine command and env unchanged without denyTools and ignores denyTools on already read-only engines", () => {
    for (const id of ["codex", "claude", "gemini", "opencode"] as const) {
      const cmd = buildEngineCommand(id, "audit me", {}, { OPENCODE_CONFIG_CONTENT: '{"theme":"dark"}' });
      expect("env" in cmd).toBe(false);
    }

    expect(buildEngineCommand("codex", "audit me", { denyTools: true })).toEqual(
      buildEngineCommand("codex", "audit me"),
    );
    expect(buildEngineCommand("claude", "audit me", { denyTools: true })).toEqual(
      buildEngineCommand("claude", "audit me"),
    );
    expect(buildEngineCommand("gemini", "audit me", { denyTools: true })).toEqual(
      buildEngineCommand("gemini", "audit me"),
    );
  });

  test("adds OpenCode deny-all agent argument and OPENCODE_CONFIG_CONTENT only when denyTools is set", () => {
    const fresh = buildEngineCommand("opencode", "audit me", { denyTools: true, model: "openai/gpt-5" }, {});
    expect(fresh).toEqual({
      command: "opencode",
      args: ["run", "--format", "json", "--agent", OPENCODE_DENY_TOOLS_AGENT, "--model", "openai/gpt-5", "audit me"],
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          agent: {
            "gentlesmith-advisor": {
              mode: "primary",
              permission: { "*": "deny" },
            },
          },
        }),
      },
    });

    const existing = JSON.stringify({
      theme: "dark",
      agent: {
        other: { mode: "primary", permission: { read: "allow" } },
        "gentlesmith-advisor": { mode: "primary", permission: { "*": "allow" } },
      },
    });
    const merged = buildEngineCommand("opencode", "audit me", { denyTools: true }, { OPENCODE_CONFIG_CONTENT: existing });
    expect(JSON.parse(merged.env!.OPENCODE_CONFIG_CONTENT!)).toEqual({
      theme: "dark",
      agent: {
        other: { mode: "primary", permission: { read: "allow" } },
        "gentlesmith-advisor": {
          mode: "primary",
          permission: { "*": "deny" },
        },
      },
    });
  });

  test("fails OpenCode denyTools when existing OPENCODE_CONFIG_CONTENT is invalid JSON or non-object", () => {
    expect(() =>
      buildEngineCommand("opencode", "audit me", { denyTools: true }, { OPENCODE_CONFIG_CONTENT: "{not-json" }),
    ).toThrow(/OPENCODE_CONFIG_CONTENT/i);
    expect(() =>
      buildEngineCommand("opencode", "audit me", { denyTools: true }, { OPENCODE_CONFIG_CONTENT: "[]" }),
    ).toThrow(/OPENCODE_CONFIG_CONTENT/i);
    expect(() =>
      buildEngineCommand("opencode", "audit me", { denyTools: true }, { OPENCODE_CONFIG_CONTENT: '{"agent":"bad"}' }),
    ).toThrow(/OPENCODE_CONFIG_CONTENT/i);
  });

  test("spawns OpenCode with denyTools env/args and leaves default spawn untouched without denyTools", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-oc-stub-")));
    const binDir = join(dir, "bin");
    await mkdir(binDir, { recursive: true });
    const argsLog = join(dir, "args.txt");
    const envLog = join(dir, "env.txt");
    const replyLine = JSON.stringify({ type: "text", part: { type: "text", text: "ok" } });
    const script = [
      "#!/bin/sh",
      `: > ${JSON.stringify(argsLog)}`,
      `for a in "$@"; do printf '%s\\n' "$a" >> ${JSON.stringify(argsLog)}; done`,
      `printf '%s' "\${OPENCODE_CONFIG_CONTENT-__UNSET__}" > ${JSON.stringify(envLog)}`,
      `printf '%s\\n' ${JSON.stringify(replyLine)}`,
    ].join("\n");
    const stubPath = join(binDir, "opencode");
    await Bun.write(stubPath, `${script}\n`);
    await chmod(stubPath, 0o755);

    const adapterPath = join(import.meta.dir, "..", "src/adapters/cli-generation-engine.ts");
    const runProbe = (code: string, extraEnv: Record<string, string> = {}) =>
      Bun.spawnSync({
        cmd: [process.execPath, "-e", code],
        env: { HOME: dir, PATH: binDir, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "", ...extraEnv },
        stdout: "pipe",
        stderr: "pipe",
      });

    const plainRun = runProbe(
      `import { createCliGenerationEngine } from ${JSON.stringify(adapterPath)}; await createCliGenerationEngine("opencode").generate("plain prompt");`,
    );
    expect(plainRun.stderr.toString()).toBe("");
    expect(plainRun.exitCode).toBe(0);
    expect((await Bun.file(argsLog).text()).trim().split("\n")).toEqual(["run", "--format", "json", "plain prompt"]);
    expect(await Bun.file(envLog).text()).toBe("__UNSET__");

    const denyRun = runProbe(
      `import { createCliGenerationEngine } from ${JSON.stringify(adapterPath)}; await createCliGenerationEngine("opencode").generate("advised prompt", { denyTools: true });`,
    );
    expect(denyRun.stderr.toString()).toBe("");
    expect(denyRun.exitCode).toBe(0);
    expect((await Bun.file(argsLog).text()).trim().split("\n")).toEqual([
      "run",
      "--format",
      "json",
      "--agent",
      "gentlesmith-advisor",
      "advised prompt",
    ]);
    expect(JSON.parse(await Bun.file(envLog).text())).toEqual({
      agent: {
        "gentlesmith-advisor": {
          mode: "primary",
          permission: { "*": "deny" },
        },
      },
    });

    const mergedRun = runProbe(
      `import { createCliGenerationEngine } from ${JSON.stringify(adapterPath)}; await createCliGenerationEngine("opencode").generate("advised prompt", { denyTools: true });`,
      {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: "custom/model",
          agent: {
            helper: { mode: "primary" },
            "gentlesmith-advisor": { mode: "primary", permission: { "*": "allow" } },
          },
        }),
      },
    );
    expect(mergedRun.stderr.toString()).toBe("");
    expect(mergedRun.exitCode).toBe(0);
    expect(JSON.parse(await Bun.file(envLog).text())).toEqual({
      model: "custom/model",
      agent: {
        helper: { mode: "primary" },
        "gentlesmith-advisor": {
          mode: "primary",
          permission: { "*": "deny" },
        },
      },
    });

    await Bun.write(argsLog, "UNTOUCHED");
    const badEnvRun = runProbe(
      `import { createCliGenerationEngine } from ${JSON.stringify(adapterPath)}; await createCliGenerationEngine("opencode").generate("advised prompt", { denyTools: true });`,
      { OPENCODE_CONFIG_CONTENT: "{broken" },
    );
    expect(badEnvRun.exitCode).not.toBe(0);
    expect(badEnvRun.stderr.toString()).toContain("OPENCODE_CONFIG_CONTENT");
    expect(await Bun.file(argsLog).text()).toBe("UNTOUCHED");
  });

  test("validates supported engine ids", () => {
    expect(isEngineId("codex")).toBe(true);
    expect(isEngineId("unknown")).toBe(false);
  });

  test("parses discoverable OpenCode models without duplicates or noise", () => {
    expect(parseModelList("opencode", [
      "opencode/big-pickle",
      "opencode/gpt-5.4-mini",
      "opencode/big-pickle",
      "",
    ].join("\n"))).toEqual([
      "opencode/big-pickle",
      "opencode/gpt-5.4-mini",
    ]);
    expect(parseModelList("codex", "gpt-5.4-mini")).toEqual([]);
  });

  test("parses OpenCode JSONL content and real token usage", () => {
    const output = [
      JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
      JSON.stringify({
        type: "tool_use",
        part: { type: "tool", tool: "read", state: { status: "completed", input: { path: "/secret" } } },
      }),
      JSON.stringify({
        type: "reasoning",
        part: { type: "reasoning", text: "private chain of thought" },
      }),
      JSON.stringify({ type: "text", part: { type: "text", text: "Assessment complete." } }),
      JSON.stringify({
        type: "step_finish",
        part: {
          type: "step-finish",
          tokens: { input: 1200, output: 300, total: 1500 },
        },
      }),
    ].join("\n");

    expect(parseEngineGeneration("opencode", output)).toEqual({
      content: "Assessment complete.",
      usage: {
        inputTokens: 1200,
        outputTokens: 300,
        totalTokens: 1500,
      },
      activity: [
        { type: "step", status: "started" },
        { type: "tool", name: "read", status: "completed" },
        { type: "reasoning", status: "observed" },
        { type: "step", status: "completed" },
      ],
    });
    expect(JSON.stringify(parseEngineGeneration("opencode", output))).not.toContain("/secret");
    expect(JSON.stringify(parseEngineGeneration("opencode", output))).not.toContain("private chain");
  });

  test("surfaces OpenCode error events even when the CLI exits successfully", () => {
    const output = JSON.stringify({
      type: "error",
      error: {
        name: "APIError",
        data: {
          message: "No payment method configured.",
          statusCode: 401,
          responseBody: "private provider response",
        },
      },
    });

    expect(() => parseEngineGeneration("opencode", output))
      .toThrow("OpenCode APIError (401): No payment method configured.");
    try {
      parseEngineGeneration("opencode", output);
    } catch (error) {
      expect(String(error)).not.toContain("private provider response");
    }
  });
});
