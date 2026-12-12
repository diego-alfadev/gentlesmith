import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

describe("engine profile CLI", () => {
  test("configures and reports an explicit assistant without touching project files", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-engine-cli-"));
    const home = join(root, "home");
    const fakeBin = join(root, "bin");
    const runtime = join(home, ".gentlesmith");
    try {
      await mkdir(fakeBin, { recursive: true });
      const fakeCodex = join(fakeBin, "codex");
      await Bun.write(fakeCodex, "#!/bin/sh\nprintf 'GENTLESMITH_PROBE_OK\\n'\n");
      await chmod(fakeCodex, 0o755);
      const env = {
        ...process.env,
        HOME: home,
        GENTLESMITH_HOME: runtime,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      };
      const configure = Bun.spawnSync({
        cmd: [
          "bun",
          "run",
          join(import.meta.dir, "..", "bin", "distribute.ts"),
          "engine",
          "configure",
          "--engine",
          "codex",
          "--model",
          "gpt-test",
          "--posture",
          "economical",
        ],
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(configure.exitCode).toBe(0);
      expect(configure.stdout.toString()).toContain("Model connection verified");
      expect(configure.stdout.toString()).toContain("low-confidence");

      const stored = parseYaml(await readFile(join(runtime, "engine.yaml"), "utf8"));
      expect(stored).toMatchObject({
        engine: "codex",
        model: "gpt-test",
        posture: "economical",
        risk: "low-confidence",
      });

      const status = Bun.spawnSync({
        cmd: [
          "bun",
          "run",
          join(import.meta.dir, "..", "bin", "distribute.ts"),
          "engine",
          "status",
        ],
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(status.exitCode).toBe(0);
      expect(status.stdout.toString()).toContain("gpt-test");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not save an engine profile when the selected model is not routable", async () => {
    const root = await mkdtemp(join(tmpdir(), "gentlesmith-engine-probe-failure-"));
    const home = join(root, "home");
    const fakeBin = join(root, "bin");
    const runtime = join(home, ".gentlesmith");
    try {
      await mkdir(fakeBin, { recursive: true });
      const fakeOpenCode = join(fakeBin, "opencode");
      await Bun.write(fakeOpenCode, [
        "#!/bin/sh",
        "printf '%s\\n' '{\"type\":\"error\",\"error\":{\"name\":\"APIError\",\"data\":{\"message\":\"No payment method configured.\",\"statusCode\":401}}}'",
        "",
      ].join("\n"));
      await chmod(fakeOpenCode, 0o755);

      const configure = Bun.spawnSync({
        cmd: [
          "bun",
          "run",
          join(import.meta.dir, "..", "bin", "distribute.ts"),
          "engine",
          "configure",
          "--engine",
          "opencode",
          "--model",
          "opencode/paid-model",
          "--posture",
          "balanced",
        ],
        env: {
          ...process.env,
          HOME: home,
          GENTLESMITH_HOME: runtime,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(configure.exitCode).not.toBe(0);
      expect(configure.stderr.toString()).toContain("No payment method configured");
      await expect(readFile(join(runtime, "engine.yaml"), "utf8")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function createCliFixture() {
  const root = await mkdtemp(join(tmpdir(), "gentlesmith-engine-agents-cli-"));
  const home = join(root, "home");
  const runtime = join(root, "runtime");
  const fakeBin = join(root, "bin");
  await mkdir(home, { recursive: true });
  await mkdir(fakeBin, { recursive: true });

  for (const name of ["codex", "claude"]) {
    const binPath = join(fakeBin, name);
    await Bun.write(binPath, "#!/bin/sh\nprintf 'GENTLESMITH_PROBE_OK\\n'\n");
    await chmod(binPath, 0o755);
  }
  const opencodePath = join(fakeBin, "opencode");
  await Bun.write(
    opencodePath,
    `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ type: "text", part: { type: "text", text: "GENTLESMITH_PROBE_OK" } })}'\n`,
  );
  await chmod(opencodePath, 0o755);

  const geminiPath = join(fakeBin, "gemini");
  await Bun.write(geminiPath, "#!/bin/sh\nprintf 'bad output\\n'\n");
  await chmod(geminiPath, 0o755);

  return {
    root,
    home,
    runtime,
    profileFile: join(runtime, "engine.yaml"),
    run(args: string[]) {
      return Bun.spawnSync({
        cmd: [process.execPath, "run", join(import.meta.dir, "..", "bin", "distribute.ts"), "engine", ...args],
        env: {
          HOME: home,
          GENTLESMITH_HOME: runtime,
          PATH: fakeBin,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    },
  };
}

describe("engine per-agent overrides CLI", () => {
  test("prints exact baseline status output when no overrides are configured", async () => {
    const fx = await createCliFixture();
    try {
      const configured = fx.run(["configure", "--engine", "codex", "--model", "gpt-5.4-mini", "--posture", "balanced"]);
      expect(configured.exitCode).toBe(0);
      expect(configured.stderr.toString()).toBe("");

      const status = fx.run(["status"]);
      expect(status.exitCode).toBe(0);
      expect(status.stderr.toString()).toBe("");
      expect(status.stdout.toString()).toBe([
        "gentlesmith — assistant",
        "Engine:  codex",
        "Model:   gpt-5.4-mini",
        "Mode:    balanced",
        "Risk:    standard",
        "Assisted operations remain review-first and preview-only.",
        "",
      ].join("\n"));

      const raw = await readFile(fx.profileFile, "utf8");
      expect(raw).not.toContain("agents:");

      const list = fx.run(["list"]);
      expect(list.exitCode).toBe(0);
      expect(list.stderr.toString()).toBe("");
      expect(list.stdout.toString()).toContain("gentlesmith — available engines");
      expect(list.stdout.toString()).toContain("✓ codex");
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  test("requires a saved default profile before configuring a per-agent override", async () => {
    const fx = await createCliFixture();
    try {
      const result = fx.run([
        "configure", "--agent", "claude-code", "--engine", "claude", "--model", "claude-sonnet-4-6", "--posture", "quality",
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toContain("gentlesmith engine configure");
      await expect(readFile(fx.profileFile, "utf8")).rejects.toThrow();
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  test("rejects unknown or missing agent id on configure and lists valid agents", async () => {
    const fx = await createCliFixture();
    try {
      for (const args of [
        ["configure", "--agent", "cursor", "--engine", "codex", "--model", "m", "--posture", "balanced"],
        ["configure", "--agent"],
        ["configure", "--agent", "--engine", "codex"],
      ]) {
        const result = fx.run(args);
        expect(result.exitCode).toBe(1);
        const stderr = result.stderr.toString();
        expect(stderr).toContain("claude-code");
        expect(stderr).toContain("codex");
        expect(stderr).toContain("opencode");
      }
      await expect(readFile(fx.profileFile, "utf8")).rejects.toThrow();
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  test("configures per-agent overrides, probes model access, renders aligned status, and preserves overrides when reconfiguring default", async () => {
    const fx = await createCliFixture();
    try {
      expect(fx.run(["configure", "--engine", "codex", "--model", "gpt-5.4-mini", "--posture", "balanced"]).exitCode).toBe(0);

      // Missing non-interactive flag still fails for --agent
      const missingModel = fx.run(["configure", "--agent", "claude-code", "--engine", "claude", "--posture", "quality"]);
      expect(missingModel.exitCode).toBe(1);
      expect(missingModel.stderr.toString()).toContain("--model");

      // Failed probe does not mutate stored profile
      const failedProbe = fx.run([
        "configure", "--agent", "claude-code", "--engine", "gemini", "--model", "gemini-2.5-pro", "--posture", "quality",
      ]);
      expect(failedProbe.exitCode).toBe(1);
      expect(failedProbe.stderr.toString()).toContain("Could not verify gemini/gemini-2.5-pro");
      expect("agents" in parseYaml(await readFile(fx.profileFile, "utf8"))).toBe(false);

      // Save claude-code and opencode overrides (leaving codex on default)
      const addClaude = fx.run([
        "configure", "--agent", "claude-code", "--engine", "claude", "--model", "claude-sonnet-4-6", "--posture", "quality",
      ]);
      expect(addClaude.exitCode).toBe(0);
      expect(addClaude.stderr.toString()).toBe("");
      expect(addClaude.stdout.toString()).toContain("Model connection verified");

      const addOpenCode = fx.run([
        "configure", "--agent", "opencode", "--engine", "opencode", "--model", "opencode/big-pickle", "--posture", "economical",
      ]);
      expect(addOpenCode.exitCode).toBe(0);
      expect(addOpenCode.stderr.toString()).toBe("");

      const stored = parseYaml(await readFile(fx.profileFile, "utf8"));
      expect(stored).toMatchObject({
        engine: "codex",
        model: "gpt-5.4-mini",
        posture: "balanced",
        risk: "standard",
        agents: {
          "claude-code": { engine: "claude", model: "claude-sonnet-4-6", posture: "quality" },
          opencode: { engine: "opencode", model: "opencode/big-pickle", posture: "economical" },
        },
      });

      const status = fx.run(["status"]);
      expect(status.exitCode).toBe(0);
      expect(status.stderr.toString()).toBe("");
      const statusText = status.stdout.toString();
      const claudeIdx = statusText.indexOf("claude-code");
      const codexIdx = statusText.indexOf("codex", claudeIdx + 1);
      const opencodeIdx = statusText.indexOf("opencode", codexIdx + 1);
      expect(claudeIdx).toBeGreaterThan(-1);
      expect(codexIdx).toBeGreaterThan(claudeIdx);
      expect(opencodeIdx).toBeGreaterThan(codexIdx);
      expect(statusText).toBe([
        "gentlesmith — assistant",
        "Engine:  codex",
        "Model:   gpt-5.4-mini",
        "Mode:    balanced",
        "Risk:    standard",
        "Assisted operations remain review-first and preview-only.",
        "",
        "Per-agent overrides:",
        "  claude-code  claude    claude-sonnet-4-6    quality",
        "  codex        codex     gpt-5.4-mini         balanced    (default)",
        "  opencode     opencode  opencode/big-pickle  economical",
        "  antigravity  codex     gpt-5.4-mini         balanced    (default)",
        "",
      ].join("\n"));

      // Reconfiguring default keeps saved overrides
      const reconfig = fx.run(["configure", "--engine", "codex", "--model", "gpt-5.4", "--posture", "quality"]);
      expect(reconfig.exitCode).toBe(0);
      expect(reconfig.stderr.toString()).toBe("");
      const afterReconfig = parseYaml(await readFile(fx.profileFile, "utf8"));
      expect(afterReconfig).toMatchObject({
        engine: "codex",
        model: "gpt-5.4",
        posture: "quality",
        risk: "standard",
        agents: {
          "claude-code": { engine: "claude", model: "claude-sonnet-4-6", posture: "quality" },
          opencode: { engine: "opencode", model: "opencode/big-pickle", posture: "economical" },
        },
      });
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  test("clears individual agent overrides or the whole profile", async () => {
    const fx = await createCliFixture();
    try {
      // Clearing an override when nothing is configured says so and exits 0
      const noProfileClear = fx.run(["clear", "--agent", "codex"]);
      expect(noProfileClear.exitCode).toBe(0);
      expect(noProfileClear.stderr.toString()).toBe("");
      expect(noProfileClear.stdout.toString()).toContain("No engine override");
      await expect(readFile(fx.profileFile, "utf8")).rejects.toThrow();

      expect(fx.run(["configure", "--engine", "codex", "--model", "gpt-5.4-mini", "--posture", "balanced"]).exitCode).toBe(0);
      expect(fx.run([
        "configure", "--agent", "claude-code", "--engine", "claude", "--model", "claude-sonnet-4-6", "--posture", "quality",
      ]).exitCode).toBe(0);
      expect(fx.run([
        "configure", "--agent", "codex", "--engine", "codex", "--model", "gpt-5.4", "--posture", "quality",
      ]).exitCode).toBe(0);

      // Invalid or missing agent on clear exits 1 without deleting profile
      for (const args of [["clear", "--agent", "nope"], ["clear", "--agent"]]) {
        const badClear = fx.run(args);
        expect(badClear.exitCode).toBe(1);
        expect(badClear.stderr.toString()).toContain("claude-code");
        expect(badClear.stderr.toString()).toContain("codex");
        expect(badClear.stderr.toString()).toContain("opencode");
      }
      const badOptionClear = fx.run(["clear", "--agent=codex"]);
      expect(badOptionClear.exitCode).toBe(1);
      expect(badOptionClear.stderr.toString()).toContain("Unknown option");
      expect(parseYaml(await readFile(fx.profileFile, "utf8")).agents).toEqual({
        "claude-code": { engine: "claude", model: "claude-sonnet-4-6", posture: "quality" },
        codex: { engine: "codex", model: "gpt-5.4", posture: "quality" },
      });

      // Clearing an agent without an override says so and exits 0 without touching the rest
      const noopClear = fx.run(["clear", "--agent", "opencode"]);
      expect(noopClear.exitCode).toBe(0);
      expect(noopClear.stderr.toString()).toBe("");
      expect(noopClear.stdout.toString()).toContain("No engine override");

      // Clearing claude-code keeps codex override
      const clearClaude = fx.run(["clear", "--agent", "claude-code"]);
      expect(clearClaude.exitCode).toBe(0);
      expect(clearClaude.stderr.toString()).toBe("");
      expect(clearClaude.stdout.toString()).toContain("claude-code");
      expect(parseYaml(await readFile(fx.profileFile, "utf8")).agents).toEqual({
        codex: { engine: "codex", model: "gpt-5.4", posture: "quality" },
      });

      // Clearing the last override removes the agents key from the file
      const clearCodex = fx.run(["clear", "--agent", "codex"]);
      expect(clearCodex.exitCode).toBe(0);
      expect(clearCodex.stderr.toString()).toBe("");
      const rawAfterLast = await readFile(fx.profileFile, "utf8");
      expect(rawAfterLast).not.toContain("agents:");
      expect("agents" in parseYaml(rawAfterLast)).toBe(false);

      // Plain `engine clear` removes the entire profile
      const clearAll = fx.run(["clear"]);
      expect(clearAll.exitCode).toBe(0);
      expect(clearAll.stderr.toString()).toBe("");
      expect(clearAll.stdout.toString()).toContain("Gentlesmith assistant configuration cleared.");
      expect(clearAll.stdout.toString()).toContain("Offline operations remain available.");
      await expect(readFile(fx.profileFile, "utf8")).rejects.toThrow();
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  test("warns before replacing an unreadable profile and its overrides", async () => {
    const fx = await createCliFixture();
    const configureDefault = ["configure", "--engine", "codex", "--model", "gpt-5.4-mini", "--posture", "balanced"];
    try {
      expect(fx.run(configureDefault).exitCode).toBe(0);
      expect(fx.run([
        "configure", "--agent", "codex", "--engine", "codex", "--model", "gpt-5.4", "--posture", "quality",
      ]).exitCode).toBe(0);
      const broken = (await readFile(fx.profileFile, "utf8")).replace("posture: quality", "posture: qualty");
      expect(broken).toContain("qualty");
      await Bun.write(fx.profileFile, broken);

      const override = fx.run([
        "configure", "--agent", "opencode", "--engine", "opencode", "--model", "m", "--posture", "balanced",
      ]);
      expect(override.exitCode).toBe(1);
      expect(await readFile(fx.profileFile, "utf8")).toBe(broken);

      const replaced = fx.run(configureDefault);
      expect(replaced.exitCode).toBe(0);
      expect(replaced.stderr.toString()).toContain("agent codex posture must be");
      expect(replaced.stderr.toString()).toContain("will be replaced, including any per-agent overrides");
      expect(await readFile(fx.profileFile, "utf8")).not.toContain("agents:");
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });
});
