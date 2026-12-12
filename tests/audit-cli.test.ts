import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");

async function snapshot(dir: string, out = new Map<string, string>()): Promise<Map<string, string>> {
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name);
    const info = await lstat(path);
    out.set(path, `${info.mode}:${info.size}:${info.mtimeMs}`);
    if (info.isDirectory()) await snapshot(path, out);
  }
  return out;
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-audit-")));
  const home = join(root, "home");
  const runtime = join(root, "runtime");
  const project = join(root, "proj");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(runtime);
  await Bun.write(join(home, ".claude", "CLAUDE.md"), "user rules");
  await Bun.write(join(project, "AGENTS.md"), "project rules\n<!-- gentle-ai:persona -->\nbody\n<!-- /gentle-ai:persona -->\n");
  return { root, home, runtime, project };
}

function cli(
  state: Awaited<ReturnType<typeof fixture>>,
  args: string[],
  pathEnv = "",
  extraEnv: Record<string, string> = {},
) {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", join(repo, "bin/distribute.ts"), "audit", ...args],
    cwd: state.project,
    env: {
      HOME: state.home,
      GENTLESMITH_HOME: state.runtime,
      PATH: pathEnv,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "",
      ...extraEnv,
    },
    stdout: "pipe", stderr: "pipe",
  });
}

test("audit --json prints the audit with blocks and ownership and writes nothing", async () => {
  const state = await fixture();
  const before = await snapshot(state.root);
  const result = cli(state, ["--json"]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const map = JSON.parse(result.stdout.toString());
  expect(map.schema).toBe("gentlesmith.audit/v1");
  expect(map.agents.map((agent: { id: string }) => agent.id)).toEqual(["claude-code", "codex", "opencode", "antigravity"]);
  const claudeUser = map.entries.find((entry: { path: string; agent: string }) => entry.agent === "claude-code" && entry.path === join(state.home, ".claude", "CLAUDE.md"));
  expect(claudeUser).toMatchObject({ status: "loaded", artifactKind: "instructions", scope: "user", present: true });
  expect(Object.keys(claudeUser).sort()).toEqual(expect.arrayContaining(["agent", "artifactKind", "scope", "path", "present", "order", "loadTiming", "status", "source"]));
  expect(claudeUser.blocks).toEqual([{ owner: "user", startByte: 0, bytes: 10, startLine: 1, endLine: 1 }]);
  const codexProject = map.entries.find((entry: { path: string; agent: string }) => entry.agent === "codex" && entry.path === join(state.project, "AGENTS.md"));
  expect(codexProject.blocks.map((block: { owner: string }) => block.owner)).toEqual(["user", "gentle-ai", "user"]);
  expect(map.agents.find((agent: { id: string }) => agent.id === "codex").ownership).toEqual({ user: 15, "gentle-ai": 59, gentlesmith: 0, synaptic: 0, unknown: 0 });
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit human output lists blocks under each loaded file and writes nothing", async () => {
  const state = await fixture();
  const before = await snapshot(state.root);
  const result = cli(state, ["--agent", "codex"]);
  expect(result.exitCode).toBe(0);
  const out = result.stdout.toString();
  expect(out).toMatch(/user\s+L1-1\s+14 B/);
  expect(out).toMatch(/gentle-ai\s+L2-4\s+59 B\s+gentle-ai:persona/);
  expect(out).toContain("ownership (loaded bytes): user 15");
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit rejects unknown options instead of ignoring them", async () => {
  const state = await fixture();
  const result = cli(state, ["--agent=codex"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("Unknown option");
});

test("audit --agent filters the human list", async () => {
  const state = await fixture();
  const result = cli(state, ["--agent", "codex"]);
  expect(result.exitCode).toBe(0);
  const out = result.stdout.toString();
  expect(out).toContain("codex");
  expect(out).toContain(join(state.project, "AGENTS.md"));
  expect(out).not.toContain("claude-code");
});

test("audit rejects an unknown agent", async () => {
  const state = await fixture();
  const result = cli(state, ["--agent", "nope"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("Unknown agent");
});

const LEAK = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

async function securityFixture() {
  const state = await fixture();
  await Bun.write(join(state.home, ".claude", "settings.json"), JSON.stringify({
    env: { GITHUB_TOKEN: LEAK },
    permissions: { defaultMode: "bypassPermissions", allow: ["Bash"] },
    hooks: { Stop: [{ hooks: [{ type: "command", command: `notify --token ${LEAK}` }] }] },
  }, null, 2));
  await Bun.write(join(state.home, ".claude.json"), JSON.stringify({ mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN: LEAK } } } }, null, 2));
  await mkdir(join(state.home, ".codex"), { recursive: true });
  await Bun.write(join(state.home, ".codex", "config.toml"), `approval_policy = "never"\nsandbox_mode = "danger-full-access"\n\n[mcp_servers.engram]\ncommand = "engram"\nenv = { ENGRAM_TOKEN = "${LEAK}" }\n`);
  await mkdir(join(state.home, ".config", "opencode"), { recursive: true });
  await Bun.write(join(state.home, ".config", "opencode", "opencode.json"), `{\n  // shell is open\n  "permission": { "bash": "allow" },\n}\n`);
  await Bun.write(join(state.project, ".mcp.json"), "{ not json");
  return state;
}

test("audit reports security findings per agent without printing any secret value", async () => {
  const state = await securityFixture();
  const before = await snapshot(state.root);
  const jsonRun = cli(state, ["--json"]);
  const humanRun = cli(state, []);
  expect(jsonRun.exitCode).toBe(0);
  expect(humanRun.exitCode).toBe(0);
  for (const run of [jsonRun, humanRun]) expect(run.stdout.toString() + run.stderr.toString()).not.toContain(LEAK);

  const audit = JSON.parse(jsonRun.stdout.toString());
  const find = (agent: string, code: string) => audit.findings.filter((item: { agent: string; code: string }) => item.agent === agent && item.code === code);
  const settings = join(state.home, ".claude", "settings.json");
  expect(find("claude-code", "github-token")).toEqual(expect.arrayContaining([expect.objectContaining({ path: settings, line: 3, severity: "high", category: "secret" })]));
  expect(find("claude-code", "bypass-default-mode")).toHaveLength(1);
  expect(find("claude-code", "blanket-shell-allow")).toHaveLength(1);
  expect(find("claude-code", "hook-command")).toHaveLength(1);
  expect(find("claude-code", "mcp-literal-secret")).toEqual([expect.objectContaining({ path: join(state.home, ".claude.json") })]);
  expect(find("claude-code", "unparseable")).toEqual([expect.objectContaining({ path: join(state.project, ".mcp.json"), category: "config" })]);
  expect(find("codex", "full-access")).toHaveLength(1);
  expect(find("codex", "github-token")).toEqual([expect.objectContaining({ line: 6 })]);
  expect(find("codex", "mcp-server")).toHaveLength(1);
  expect(find("opencode", "shell-without-prompt")).toHaveLength(1);
  expect(audit.agents.find((agent: { id: string }) => agent.id === "codex").findingCounts).toEqual({ high: 2, warning: 0, info: 1 });

  const human = humanRun.stdout.toString();
  expect(human).toMatch(/security: high \d+ · warning \d+ · info \d+/);
  expect(human).toContain(`${settings}:3`);
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit prints an inert allow glob that embeds a secret with the secret redacted", async () => {
  const state = await fixture();
  await Bun.write(join(state.home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: [`*${LEAK}`] } }, null, 2));
  const jsonRun = cli(state, ["--json"]);
  const humanRun = cli(state, ["--agent", "claude-code"]);
  expect(jsonRun.exitCode).toBe(0);
  expect(humanRun.exitCode).toBe(0);
  for (const run of [jsonRun, humanRun]) expect(run.stdout.toString() + run.stderr.toString()).not.toContain(LEAK);
  const inert = JSON.parse(jsonRun.stdout.toString()).findings.filter((item: { code: string }) => item.code === "inert-allow-glob");
  expect(inert).toEqual([expect.objectContaining({ agent: "claude-code", severity: "info", message: expect.stringContaining("*[REDACTED:github-token]") })]);
  expect(humanRun.stdout.toString()).toContain("*[REDACTED:github-token]");
});

test("audit redacts a secret inside a path on every surface and leaves other paths as they are", async () => {
  const state = await fixture();
  const project = join(state.root, `proj_${LEAK}`);
  await mkdir(join(project, ".git"), { recursive: true });
  await Bun.write(join(project, "CLAUDE.md"), "project rules\n@notes.md\n");
  await Bun.write(join(project, "notes.md"), "notes\n");
  await Bun.write(join(project, ".mcp.json"), "{ not json");
  await Bun.write(join(state.home, ".claude", "CLAUDE.md"), `user rules\n<!-- gentle-ai:persona_${LEAK} -->\nbody\n<!-- /gentle-ai:persona_${LEAK} -->\n`);
  for (const root of [join(state.home, ".claude", "skills"), join(state.home, ".agents", "skills")]) {
    await Bun.write(join(root, `beta_${LEAK}`, "SKILL.md"), "---\nname: beta\ndescription: Beta skill.\n---\nbody\n");
  }
  const leaky = { ...state, project };
  const jsonRun = cli(leaky, ["--json"]);
  const humanRun = cli(leaky, []);
  expect(jsonRun.exitCode).toBe(0);
  expect(humanRun.exitCode).toBe(0);
  for (const run of [jsonRun, humanRun]) expect(run.stdout.toString() + run.stderr.toString()).not.toContain(LEAK);

  const audit = JSON.parse(jsonRun.stdout.toString());
  const shownProject = join(state.root, "proj_[REDACTED:github-token]");
  expect(audit.agents.find((agent: { id: string }) => agent.id === "claude-code").projectRoot).toBe(shownProject);
  expect(audit.entries.find((entry: { agent: string; path: string }) => entry.agent === "claude-code" && entry.path === join(shownProject, "notes.md")).reason).toContain(join(shownProject, "CLAUDE.md"));
  expect(audit.findings.find((item: { code: string }) => item.code === "unparseable").path).toBe(join(shownProject, ".mcp.json"));
  expect(audit.duplicates.flatMap((group: { occurrences: Array<{ path: string }> }) => group.occurrences.map((item) => item.path)))
    .toContain(join(state.home, ".claude", "skills", "beta_[REDACTED:github-token]", "SKILL.md"));
  const userInstructions = audit.entries.find((entry: { agent: string; scope: string; artifactKind: string }) => entry.agent === "claude-code" && entry.scope === "user" && entry.artifactKind === "instructions");
  expect(userInstructions.path).toBe(join(state.home, ".claude", "CLAUDE.md"));
  expect(userInstructions.blocks.map((block: { id?: string }) => block.id)).toContain("gentle-ai:persona_[REDACTED:github-token]");
  expect(humanRun.stdout.toString()).toContain("gentle-ai:persona_[REDACTED:github-token]");
});

test("audit adds a token cost estimate and keeps the previous fields unchanged", async () => {
  const state = await fixture();
  await mkdir(join(state.home, ".claude", "skills", "demo"), { recursive: true });
  const skill = "---\nname: demo\ndescription: Does a demo\n---\n" + "b".repeat(500);
  await Bun.write(join(state.home, ".claude", "skills", "demo", "SKILL.md"), skill);
  await Bun.write(join(state.home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
  const before = await snapshot(state.root);
  const jsonRun = cli(state, ["--json"]);
  const humanRun = cli(state, ["--agent", "claude-code"]);
  expect(jsonRun.exitCode).toBe(0);
  expect(humanRun.exitCode).toBe(0);
  const audit = JSON.parse(jsonRun.stdout.toString());

  expect(audit.tokenEstimate).toMatchObject({ kind: "approximation", bytesPerToken: 3.5 });
  expect(audit.tokenEstimate.source).toStartWith("https://");
  const at = (path: string) => audit.entries.find((entry: { agent: string; path: string }) => entry.agent === "claude-code" && entry.path === path);
  const claudeMd = at(join(state.home, ".claude", "CLAUDE.md"));
  expect(claudeMd.cost).toEqual({ basis: "full_file", sessionStartBytes: 10, sessionStartTokens: 3, onUseBytes: 0, onUseTokens: 0 });
  const skillEntry = at(join(state.home, ".claude", "skills", "demo", "SKILL.md"));
  expect(skillEntry.cost).toEqual({ basis: "name_description", sessionStartBytes: 4 + 11, sessionStartTokens: 5, onUseBytes: skill.length - 15, onUseTokens: Math.ceil((skill.length - 15) / 3.5) });
  expect(at(join(state.home, ".claude", "settings.json")).cost.basis).toBe("not_prompt_text");

  const claude = audit.agents.find((agent: { id: string }) => agent.id === "claude-code");
  expect(claude.cost).toMatchObject({ sessionStartBytes: 99, sessionStartTokens: 29, onUseBytes: skill.length - 15, mcpToolSchemas: "not_measured" });
  expect(claude.cost.byOwner["gentle-ai"]).toEqual({ bytes: 59, tokens: 17 });
  expect(claudeMd).toMatchObject({ status: "loaded", artifactKind: "instructions", scope: "user", present: true, sizeBytes: 10 });
  expect(claudeMd.blocks).toEqual([{ owner: "user", startByte: 0, bytes: 10, startLine: 1, endLine: 1 }]);
  expect(claude.ownership).toMatchObject({ user: 25, "gentle-ai": 59 });
  expect(Object.keys(claude.findingCounts)).toEqual(["high", "warning", "info"]);

  const human = humanRun.stdout.toString();
  expect(human).toContain("cost (estimate, ~3.5 B/token): session start 99 B ≈ 29 tokens");
  expect(human).toContain("MCP tool schemas not measured");
  expect(human).toContain("by owner (≈ tokens, instructions and rules only): user 8");
  expect(human).not.toContain("b".repeat(50));
  expect(await snapshot(state.root)).toEqual(before);
});

const SECTION_BODY = "Run the focused test first, then the whole suite, and report every failure with its output.\n";

async function duplicatesFixture() {
  const state = await fixture();
  const section = `## Rotate ${LEAK} keys\n\n${SECTION_BODY}`;
  await Bun.write(join(state.home, ".claude", "CLAUDE.md"), `user rules\n\n${section}`);
  await Bun.write(join(state.project, "CLAUDE.md"), section);
  await mkdir(join(state.home, ".codex"), { recursive: true });
  await Bun.write(join(state.home, ".codex", "AGENTS.md"), section);
  await Bun.write(join(state.home, ".codex", "config.toml"), `[mcp_servers.mem]\ncommand = "engram"\n`);
  const server = { command: "engram", args: ["mcp", "--token", LEAK] };
  await Bun.write(join(state.home, ".claude.json"), JSON.stringify({ mcpServers: { [`srv-${LEAK}`]: server, mem: server } }, null, 2));
  await Bun.write(join(state.project, ".mcp.json"), JSON.stringify({ mcpServers: { [`srv-${LEAK}`]: { url: "http://localhost:9" } } }, null, 2));
  const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\nbody\n`;
  for (const [dir, name, description] of [
    [join(state.home, ".claude", "skills", "a"), "a", `Trigger: reviewing pull requests, ${LEAK} rotation.`],
    [join(state.home, ".claude", "skills", "b"), "b", "Trigger: reviewing pull requests."],
    [join(state.project, ".claude", "skills", "a"), "a", "Project copy."],
  ]) {
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "SKILL.md"), skill(name, description));
  }
  return state;
}

test("audit reports duplicates per agent and across agents without printing secrets or config", async () => {
  const state = await duplicatesFixture();
  const before = await snapshot(state.root);
  const jsonRun = cli(state, ["--json"]);
  const humanRun = cli(state, []);
  for (const run of [jsonRun, humanRun]) {
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).not.toContain(LEAK.slice(4));
  }
  const audit = JSON.parse(jsonRun.stdout.toString());
  expect(JSON.stringify(audit.duplicates)).not.toContain("--token");
  expect(humanRun.stdout.toString().split("\n").filter((line) => /^\s+(mcp|skill|sections)\s/.test(line)).join("\n")).not.toContain("--token");
  const groups = (agent: string, kind: string, scope = "same-agent") =>
    audit.duplicates.filter((group: { agents: string[]; kind: string; scope: string }) => group.kind === kind && group.scope === scope && group.agents.includes(agent));

  const claudeSections = groups("claude-code", "section");
  expect(claudeSections).toEqual([expect.objectContaining({ repeatedBytes: expect.any(Number), repeatedTokens: expect.any(Number) })]);
  expect(claudeSections[0].occurrences.map((item: { path: string }) => item.path)).toEqual([join(state.home, ".claude", "CLAUDE.md"), join(state.project, "CLAUDE.md")]);
  expect(groups("codex", "section", "across-agents")).toHaveLength(1);
  const claudeMcp = groups("claude-code", "mcp-server");
  expect(claudeMcp.map((group: { rule: string }) => group.rule).sort()).toEqual(["same-name", "same-target"]);
  expect(claudeMcp.find((group: { rule: string }) => group.rule === "same-name").occurrences.map((item: { scope: string }) => item.scope)).toEqual(["user", "project"]);
  expect(groups("codex", "mcp-server", "across-agents")).toEqual([expect.objectContaining({ names: ["mem"] })]);
  const claudeSkills = groups("claude-code", "skill");
  expect(claudeSkills).toEqual(expect.arrayContaining([
    expect.objectContaining({ rule: "same-name", names: ["a"] }),
    expect.objectContaining({ rule: "shared-trigger", names: ["a", "b"], triggers: ["reviewing pull requests"] }),
  ]));
  const claude = audit.agents.find((agent: { id: string }) => agent.id === "claude-code");
  expect(claude.duplicateCounts).toMatchObject({ sections: 1, mcpServers: 2, skills: claudeSkills.length, repeatedBytes: claudeSections[0].repeatedBytes });
  expect(Object.keys(claude.findingCounts)).toEqual(["high", "warning", "info"]);

  const human = humanRun.stdout.toString();
  expect(human).toMatch(/duplicates \(same agent\): sections 1 \(≈\d+ tokens repeated\) · MCP servers 2 · skills \d+/);
  expect(human).toContain("across agents");
  expect(human).toContain('shared trigger "reviewing pull requests"');
  expect(human).toMatch(/mcp\s+"mem" in 2 files across agents: claude-code \S+\.claude\.json:\d+ \(user\) · codex \S+config\.toml:1 \(user\)/);
  expect(human).toMatch(/skill\s+"a" defined 2 times: \S+\/home\/\.claude\/skills\/a\/SKILL\.md · \S+\/proj\/\.claude\/skills\/a\/SKILL\.md/);
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit --agent codex keeps duplicates to that agent", async () => {
  const state = await duplicatesFixture();
  const result = cli(state, ["--agent", "codex", "--json"]);
  expect(result.exitCode).toBe(0);
  const audit = JSON.parse(result.stdout.toString());
  expect(audit.duplicates.every((group: { agents: string[] }) => group.agents.every((agent) => agent === "codex"))).toBe(true);
  expect(audit.agents[0].duplicateCounts).toMatchObject({ acrossAgents: 0 });
});

function opencodeJsonl(text: string): string {
  return [
    JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
    JSON.stringify({ type: "text", part: { type: "text", text } }),
    JSON.stringify({ type: "step_finish", part: { type: "step-finish", tokens: { input: 50, output: 20, total: 70 } } }),
  ].join("\n");
}

async function makeStubBin(
  stubs: Record<string, { reply?: string; exitCode?: number; stderr?: string; sleepSec?: number; capture?: boolean }>,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-audit-stubs-")));
  const binDir = join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  const logs: Record<string, string> = {};
  const envLogs: Record<string, string> = {};
  const callCounts: Record<string, string> = {};
  for (const [name, spec] of Object.entries(stubs)) {
    const replyPath = join(dir, `${name}.reply`);
    const logPath = join(dir, `${name}.args`);
    const envLogPath = join(dir, `${name}.env`);
    const countPath = join(dir, `${name}.calls`);
    logs[name] = logPath;
    envLogs[name] = envLogPath;
    callCounts[name] = countPath;
    if (spec.reply !== undefined) await Bun.write(replyPath, spec.reply);
    const lines = ["#!/bin/sh"];
    lines.push(`printf '1\\n' >> ${JSON.stringify(countPath)}`);
    if (spec.capture) {
      lines.push(`: > ${JSON.stringify(logPath)}`);
      lines.push(`for a in "$@"; do printf '%s\\n---ARG---\\n' "$a" >> ${JSON.stringify(logPath)}; done`);
      lines.push(`printf '%s' "\${OPENCODE_CONFIG_CONTENT-__UNSET__}" > ${JSON.stringify(envLogPath)}`);
    }
    if (spec.sleepSec !== undefined) {
      lines.push(`/bin/sleep ${spec.sleepSec}`);
    }
    if (spec.stderr !== undefined) {
      lines.push(`printf '%s\\n' ${JSON.stringify(spec.stderr)} >&2`);
    }
    if (spec.reply !== undefined) {
      lines.push(`while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < ${JSON.stringify(replyPath)}`);
    }
    lines.push(`exit ${spec.exitCode ?? 0}`);
    const scriptPath = join(binDir, name);
    await Bun.write(scriptPath, `${lines.join("\n")}\n`);
    await chmod(scriptPath, 0o755);
  }
  return { dir, binDir, logs, envLogs, callCounts };
}

test("audit rejects --engine, --model, and --timeout without --advise and writes nothing", async () => {
  const state = await fixture();
  const before = await snapshot(state.root);
  for (const args of [["--engine", "codex"], ["--model", "gpt-5"], ["--timeout", "10"]]) {
    const res = cli(state, args);
    expect(res.exitCode).toBe(1);
    expect(res.stdout.toString()).toBe("");
    expect(res.stderr.toString()).toContain("--advise");
  }
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit --advise runs OpenCode with every tool denied via --engine opencode, saved profile, merged env, and fails on invalid env JSON", async () => {
  const state = await securityFixture();
  const ocReply = opencodeJsonl(JSON.stringify({
    actions: [{ title: "Restrict OpenCode bash", do: "Change bash permission", why: "Avoids open shell", basis: ["F1"] }],
  }));
  const stubs = await makeStubBin({ opencode: { reply: ocReply, capture: true } });
  const before = await snapshot(state.root);

  // 1. Explicit --engine opencode without pre-existing OPENCODE_CONFIG_CONTENT
  const explicit = cli(state, ["--advise", "--engine", "opencode"], stubs.binDir);
  expect(explicit.stderr.toString()).toBe("");
  expect(explicit.exitCode).toBe(0);
  expect(explicit.stdout.toString()).toContain("opencode");
  expect(explicit.stdout.toString()).toContain("CLI default");
  expect(explicit.stdout.toString()).toContain("Restrict OpenCode bash");
  const argsText = await Bun.file(stubs.logs.opencode).text();
  expect(argsText).toContain("--agent\n---ARG---\ngentlesmith-advisor\n");
  expect(JSON.parse(await Bun.file(stubs.envLogs.opencode).text())).toEqual({
    agent: {
      "gentlesmith-advisor": {
        mode: "primary",
        permission: { "*": "deny" },
      },
    },
  });
  expect(await snapshot(state.root)).toEqual(before);

  // 2. Existing OPENCODE_CONFIG_CONTENT is preserved while our deny-all agent wins
  const withEnv = cli(
    state,
    ["--advise", "--engine", "opencode"],
    stubs.binDir,
    {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        theme: "dark",
        agent: {
          custom: { mode: "primary" },
          "gentlesmith-advisor": { mode: "primary", permission: { "*": "allow" } },
        },
      }),
    },
  );
  expect(withEnv.exitCode).toBe(0);
  expect(JSON.parse(await Bun.file(stubs.envLogs.opencode).text())).toEqual({
    theme: "dark",
    agent: {
      custom: { mode: "primary" },
      "gentlesmith-advisor": {
        mode: "primary",
        permission: { "*": "deny" },
      },
    },
  });

  // 3. Invalid JSON in OPENCODE_CONFIG_CONTENT fails without calling opencode
  const callsBeforeBadEnv = (await Bun.file(stubs.callCounts.opencode).text()).trim().split("\n").length;
  const badEnv = cli(state, ["--advise", "--engine", "opencode"], stubs.binDir, { OPENCODE_CONFIG_CONTENT: "{bad" });
  expect(badEnv.exitCode).toBe(1);
  expect(badEnv.stdout.toString()).toBe("");
  expect(badEnv.stderr.toString()).toContain("OPENCODE_CONFIG_CONTENT");
  const callsAfterBadEnv = (await Bun.file(stubs.callCounts.opencode).text()).trim().split("\n").length;
  expect(callsAfterBadEnv).toBe(callsBeforeBadEnv);

  // 4. Saved opencode default profile works with its saved model
  await Bun.write(
    join(state.runtime, "engine.yaml"),
    "engine: opencode\nmodel: openai/gpt-5\nposture: balanced\nrisk: standard\nconfiguredAt: 2026-12-12T00:00:00.000Z\n",
  );
  const beforeWithProfile = await snapshot(state.root);
  const fromProfile = cli(state, ["--advise", "--agent", "opencode"], stubs.binDir);
  expect(fromProfile.stderr.toString()).toBe("");
  expect(fromProfile.exitCode).toBe(0);
  expect(fromProfile.stdout.toString()).toContain("openai/gpt-5");
  expect(await Bun.file(stubs.logs.opencode).text()).toContain("--model\n---ARG---\nopenai/gpt-5\n");
  expect(await snapshot(state.root)).toEqual(beforeWithProfile);
});

test("audit --advise routes each agent to its own engine, rejects cross-call ids, ranks across calls, and writes nothing", async () => {
  const state = await securityFixture();
  const gentleSection = "## Managed Section\n\n" + SECTION_BODY;
  await Bun.write(join(state.home, ".claude", "CLAUDE.md"), `<!-- gentle-ai:rules -->\n${gentleSection}<!-- /gentle-ai:rules -->\n`);
  await Bun.write(join(state.project, "CLAUDE.md"), gentleSection);
  await Bun.write(join(state.home, ".codex", "AGENTS.md"), `## Shared Across Agents\n\n${SECTION_BODY}`);
  await Bun.write(join(state.project, "AGENTS.md"), `## Shared Across Agents\n\n${SECTION_BODY}`);
  const runtimeSecret = ["sk", "fakeadviseoutput0123456789abcd"].join("-");

  // Inspect exact audit ids so stubs cite real ids from their own calls and one foreign id.
  const auditObj = JSON.parse(cli(state, ["--json"]).stdout.toString());
  const firstClaudeFinding = `F${auditObj.findings.findIndex((f: { agent: string }) => f.agent === "claude-code") + 1}`;
  const firstCodexFinding = `F${auditObj.findings.findIndex((f: { agent: string }) => f.agent === "codex") + 1}`;
  const firstOpencodeFinding = `F${auditObj.findings.findIndex((f: { agent: string }) => f.agent === "opencode") + 1}`;

  const claudeReply = JSON.stringify({
    actions: [
      {
        title: `\x1b[31mFix managed duplicate ${runtimeSecret}\x1b[0m`,
        do: "Review the gentle-ai block\nand project copy",
        why: "Avoids paying repeated tokens",
        basis: ["D1"],
      },
      {
        title: "Tighten Claude permissions",
        do: "Disable bypassPermissions",
        why: "Restores confirmation prompts",
        basis: [firstClaudeFinding],
      },
      {
        title: "Cross-call citation",
        do: "Should be dropped",
        why: "Cites codex finding from claude call",
        basis: [firstCodexFinding],
      },
    ],
  });
  const codexReply = JSON.stringify({
    actions: [
      {
        title: "Tighten Codex sandbox",
        do: "Switch off danger-full-access",
        why: "Limits shell blast radius",
        basis: [firstCodexFinding],
      },
    ],
  });
  const opencodeReply = opencodeJsonl(JSON.stringify({
    actions: [
      {
        title: "Gate OpenCode bash",
        do: "Require approval for bash",
        why: "Prevents silent shell execution",
        basis: [firstOpencodeFinding],
      },
    ],
  }));

  const stubs = await makeStubBin({
    claude: { reply: claudeReply, capture: true },
    codex: { reply: codexReply, capture: true },
    opencode: { reply: opencodeReply, capture: true },
  });
  const before = await snapshot(state.root);

  const res = cli(state, ["--advise"], stubs.binDir);
  expect(res.stderr.toString()).toBe("");
  expect(res.exitCode).toBe(0);
  const out = res.stdout.toString();
  expect(out).not.toContain(runtimeSecret);
  expect(out).not.toContain(LEAK);
  expect(out).not.toContain("\x1b");
  expect(out).toContain("[REDACTED:openai-key]");
  expect(out).toContain("claude");
  expect(out).toContain("codex");
  expect(out).toContain("opencode");
  expect(out).toContain("CLI default");
  expect(out).toContain("nothing was written or applied");
  expect(out).toContain("Redacted before sending to the engine: 1 secret value (github-token 1)");
  expect(out).toContain("Dropped 1 invalid action");
  expect(out).toContain("managed by gentle-ai and must not be edited by hand");
  expect(out).not.toContain("Cross-call citation");
  expect(out).not.toContain("checked locations not present");
  // Each action shows which engine proposed it
  expect(out).toContain("Proposed by: claude");
  expect(out).toContain("Proposed by: codex");
  expect(out).toContain("Proposed by: opencode");
  // High findings rank before duplicate-only action
  expect(out.indexOf("Tighten Claude permissions")).toBeLessThan(out.indexOf("Fix managed duplicate"));
  expect(out.indexOf("Tighten Codex sandbox")).toBeLessThan(out.indexOf("Fix managed duplicate"));

  // Verify each stub received only its own agent's evidence and no raw secret
  const claudeArgs = await Bun.file(stubs.logs.claude).text();
  const codexArgs = await Bun.file(stubs.logs.codex).text();
  const opencodeArgs = await Bun.file(stubs.logs.opencode).text();
  expect(claudeArgs).not.toContain("\n--model\n");
  expect(claudeArgs).not.toContain(LEAK);
  expect(claudeArgs).toContain('"claude-code"');
  expect(claudeArgs).not.toContain('"full-access"');
  expect(codexArgs).toContain('"codex"');
  expect(codexArgs).not.toContain('"bypass-default-mode"');
  expect(opencodeArgs).toContain("--agent\n---ARG---\ngentlesmith-advisor\n");
  expect(opencodeArgs).toContain('"opencode"');
  expect(opencodeArgs).not.toContain('"bypass-default-mode"');
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit --advise respects per-agent overrides, missing-CLI fallback, --engine forcing, and --model alone", async () => {
  const state = await securityFixture();
  await Bun.write(
    join(state.runtime, "engine.yaml"),
    [
      "engine: claude",
      "model: claude-sonnet-4-6",
      "posture: quality",
      "risk: standard",
      "configuredAt: 2026-12-12T00:00:00.000Z",
      "agents:",
      "  codex:",
      "    engine: gemini",
      "    model: gemini-2.5-pro",
      "    posture: quality",
      "",
    ].join("\n"),
  );
  const auditObj = JSON.parse(cli(state, ["--json"]).stdout.toString());
  const firstClaudeFinding = `F${auditObj.findings.findIndex((f: { agent: string }) => f.agent === "claude-code") + 1}`;
  const firstCodexFinding = `F${auditObj.findings.findIndex((f: { agent: string }) => f.agent === "codex") + 1}`;

  const stubs = await makeStubBin({
    claude: { reply: JSON.stringify({ actions: [{ title: "From claude", do: "Act", why: "Reason", basis: [firstClaudeFinding] }] }), capture: true },
    gemini: { reply: JSON.stringify({ actions: [{ title: "From gemini", do: "Act", why: "Reason", basis: [firstCodexFinding] }] }), capture: true },
    codex: { reply: JSON.stringify({ actions: [{ title: "From codex", do: "Act", why: "Reason", basis: [firstClaudeFinding] }] }), capture: true },
  });

  // 1. Saved profile + override: claude-code->claude/sonnet, codex->gemini/gemini-2.5-pro, opencode missing->fallback to claude/sonnet (merged!)
  const routed = cli(state, ["--advise"], stubs.binDir);
  expect(routed.stderr.toString()).toBe("");
  expect(routed.exitCode).toBe(0);
  const routedOut = routed.stdout.toString();
  expect(routedOut).toContain("claude-sonnet-4-6");
  expect(routedOut).toContain("gemini-2.5-pro");
  expect(routedOut).toContain("Fallback: opencode");
  expect(routedOut).toContain("From claude");
  expect(routedOut).toContain("From gemini");
  expect(await Bun.file(stubs.logs.claude).text()).toContain("claude-sonnet-4-6");
  expect(await Bun.file(stubs.logs.gemini).text()).toContain("gemini-2.5-pro");
  expect(await Bun.file(stubs.callCounts.codex).exists()).toBe(false);

  // 2. --engine codex without --model forces everything to codex with CLI default
  const forced = cli(state, ["--advise", "--engine", "codex"], stubs.binDir);
  expect(forced.stderr.toString()).toBe("");
  expect(forced.exitCode).toBe(0);
  expect(forced.stdout.toString()).toContain("codex");
  expect(forced.stdout.toString()).toContain("CLI default");
  expect(await Bun.file(stubs.logs.codex).text()).not.toContain("--model");

  // 3. --model alone without saved profile applies only to default engine (codex), NOT claude
  const cleanState = await securityFixture();
  const cleanStubs = await makeStubBin({
    claude: { reply: JSON.stringify({ actions: [{ title: "Claude default", do: "Act", why: "Reason", basis: [firstClaudeFinding] }] }), capture: true },
    codex: { reply: JSON.stringify({ actions: [{ title: "Codex model", do: "Act", why: "Reason", basis: [firstCodexFinding] }] }), capture: true },
  });
  const modelOnly = cli(cleanState, ["--advise", "--model", "o3-mini"], cleanStubs.binDir);
  expect(modelOnly.stderr.toString()).toBe("");
  expect(modelOnly.exitCode).toBe(0);
  expect(await Bun.file(cleanStubs.logs.codex).text()).toContain("--model\n---ARG---\no3-mini\n");
  expect(await Bun.file(cleanStubs.logs.claude).text()).not.toContain("--model");
  expect(modelOnly.stdout.toString()).toContain("o3-mini");

  // 4. No engine available on PATH -> exit 1, nothing on stdout
  const noEngine = cli(cleanState, ["--advise"], "");
  expect(noEngine.exitCode).toBe(1);
  expect(noEngine.stdout.toString()).toBe("");
  expect(noEngine.stderr.toString()).toContain("codex, claude, gemini");
});

test("audit --advise --json prints audit object plus one added advice field with calls[] and action engines", async () => {
  const state = await securityFixture();
  const runtimeSecret = ["ghp", "jsonsecretreply0123456789abcdef"].join("_");
  const stubs = await makeStubBin({
    codex: {
      reply: `\`\`\`json\n${JSON.stringify({
        actions: [{ title: `Rotate ${runtimeSecret}`, do: "Use env var", why: "Prevents leaks", basis: ["F1"] }],
      })}\n\`\`\``,
    },
  });
  const before = await snapshot(state.root);

  const plain = cli(state, ["--json"]);
  const advised = cli(state, ["--advise", "--json"], stubs.binDir);
  expect(advised.stderr.toString()).toBe("");
  expect(advised.exitCode).toBe(0);
  expect(advised.stdout.toString()).not.toContain(runtimeSecret);
  expect(advised.stdout.toString()).not.toContain(LEAK);

  const plainObj = JSON.parse(plain.stdout.toString());
  const advisedObj = JSON.parse(advised.stdout.toString());
  const { advice, ...rest } = advisedObj;
  expect(rest).toEqual(plainObj);
  expect(advice).toMatchObject({
    readOnly: true,
    applied: false,
    droppedActions: 0,
    actions: [
      { title: "Rotate [REDACTED:github-token]", do: "Use env var", why: "Prevents leaks", basis: ["F1"], engine: "codex" },
    ],
  });
  expect(advice.calls).toHaveLength(1);
  expect(advice.calls[0]).toMatchObject({
    engine: "codex",
    label: "Codex",
    model: "CLI default",
    agents: ["claude-code", "codex", "opencode"],
    acrossAgents: false,
    droppedActions: 0,
  });
  expect(advice.calls[0].metrics.durationMs).toEqual(expect.any(Number));
  expect(await snapshot(state.root)).toEqual(before);
});

test("audit --advise --agent restricts evidence to that agent and handles empty list", async () => {
  const state = await securityFixture();
  const stubs = await makeStubBin({
    codex: { reply: '{"actions":[]}', capture: true },
    claude: { reply: '{"actions":[]}', capture: true },
  });
  const res = cli(state, ["--advise", "--agent", "codex"], stubs.binDir);
  expect(res.stderr.toString()).toBe("");
  expect(res.exitCode).toBe(0);
  expect(res.stdout.toString()).toContain("No actions recommended.");
  const captured = await Bun.file(stubs.logs.codex).text();
  expect(captured).toContain('"codex"');
  expect(captured).not.toContain('"claude-code"');
  expect(await Bun.file(stubs.callCounts.claude).exists()).toBe(false);
});

test("audit --advise caps duplicates per request so across-agent duplicates still reach the default engine and D# matches audit.duplicates index", async () => {
  const state = await fixture();
  const sections = Array.from({ length: 32 }, (_, i) => {
    const extra = i === 31 ? " Extra repeated words so the last section wins the token cap and keeps its original audit index." : "";
    return `## Section ${i + 1}\n\nRepeated rule number ${i + 1} with enough normalized bytes to exceed the minimum section length threshold cleanly.${extra}\n`;
  }).join("\n");
  const sharedSection = "## Shared Cross Agent Rule\n\nA rule duplicated between Claude and Codex with enough bytes to pass the minimum threshold cleanly.\n";
  await mkdir(join(state.home, ".claude", "rules"), { recursive: true });
  await Bun.write(join(state.home, ".claude", "rules", "a.md"), sections);
  await Bun.write(join(state.home, ".claude", "rules", "b.md"), sections);
  await Bun.write(join(state.home, ".claude", "CLAUDE.md"), sharedSection);
  await mkdir(join(state.home, ".codex"), { recursive: true });
  await Bun.write(join(state.home, ".codex", "AGENTS.md"), sharedSection);

  // D1 is the across-agents duplicate; Section 32 is the 33rd entry in audit.duplicates (D33),
  // so citing D33 resolves directly to parsed.duplicates[32] even though only 30 Claude groups are sent.
  const stubs = await makeStubBin({
    claude: {
      reply: '{"actions":[{"title":"Deduplicate Claude","do":"Remove copies","why":"Saves tokens","basis":["D33"]}]}',
      capture: true,
    },
    codex: {
      reply: '{"actions":[{"title":"Align shared rule","do":"Keep one source","why":"Reduces drift","basis":["D1"]}]}',
      capture: true,
    },
  });

  const res = cli(state, ["--advise", "--json"], stubs.binDir);
  expect(res.stderr.toString()).toBe("");
  expect(res.exitCode).toBe(0);
  const parsed = JSON.parse(res.stdout.toString());
  expect(parsed.advice.calls[0].duplicatesSent).toBe(30);
  expect(parsed.advice.calls[0].duplicatesTotal).toBe(32);
  const claudeAction = parsed.advice.actions.find((a: { engine: string }) => a.engine === "claude");
  expect(claudeAction?.basis).toEqual(["D33"]);
  expect(parsed.duplicates[32]).toMatchObject({ kind: "section", heading: "Section 32" });
  expect(parsed.advice.actions.find((a: { engine: string }) => a.engine === "codex")?.basis).toEqual(["D1"]);
  expect(await Bun.file(stubs.logs.codex).text()).toContain("Shared Cross Agent Rule");
});

test("audit --advise reports partial failure (exit 0), handles no-default-engine and no-evidence, and exits 1 when all fail", async () => {
  const state = await securityFixture();
  const auditObj = JSON.parse(cli(state, ["--json"]).stdout.toString());
  const firstCodexFinding = `F${auditObj.findings.findIndex((f: { agent: string }) => f.agent === "codex") + 1}`;
  const firstOpencodeFinding = `F${auditObj.findings.findIndex((f: { agent: string }) => f.agent === "opencode") + 1}`;
  const runtimeSecret = ["ghp", "stderrsecret0123456789abcdefghij"].join("_");

  // 1. One call fails (stderr with secret) while codex succeeds -> exit 0, failure reported, codex shown, secret redacted
  const partialStubs = await makeStubBin({
    claude: { exitCode: 2, stderr: `quota exceeded for ${runtimeSecret}` },
    codex: { reply: JSON.stringify({ actions: [{ title: "Keep codex action", do: "Act", why: "Works", basis: [firstCodexFinding] }] }) },
  });
  const partial = cli(state, ["--advise"], partialStubs.binDir);
  expect(partial.exitCode).toBe(0);
  expect(partial.stderr.toString()).toBe("");
  const partialOut = partial.stdout.toString();
  expect(partialOut).not.toContain(runtimeSecret);
  expect(partialOut).toContain("quota exceeded for [REDACTED:github-token]");
  expect(partialOut).toContain("Keep codex action");

  // 2. Only opencode on PATH (no default engine): opencode runs (exit 0), others reported as not sent
  const ocOnlyStubs = await makeStubBin({
    opencode: {
      reply: opencodeJsonl(JSON.stringify({
        actions: [{ title: "OpenCode only action", do: "Tighten bash", why: "Safer", basis: [firstOpencodeFinding] }],
      })),
    },
  });
  const ocOnly = cli(state, ["--advise"], ocOnlyStubs.binDir);
  expect(ocOnly.exitCode).toBe(0);
  expect(ocOnly.stderr.toString()).toBe("");
  expect(ocOnly.stdout.toString()).toContain("OpenCode only action");
  expect(ocOnly.stdout.toString()).toContain("Not sent:");

  // 3. Only opencode on PATH but --agent claude-code -> nothing runnable at all -> exit 1, nothing on stdout
  const nothingRunnable = cli(state, ["--advise", "--agent", "claude-code"], ocOnlyStubs.binDir);
  expect(nothingRunnable.exitCode).toBe(1);
  expect(nothingRunnable.stdout.toString()).toBe("");
  expect(nothingRunnable.stderr.toString()).toContain("codex, claude, gemini");

  // 4. No evidence at all -> no engine called, exit 0
  const emptyState = await fixture();
  const emptyStubs = await makeStubBin({ codex: { reply: '{"actions":[]}' } });
  const noEvidence = cli(emptyState, ["--advise"], emptyStubs.binDir);
  expect(noEvidence.exitCode).toBe(0);
  expect(noEvidence.stderr.toString()).toBe("");
  expect(noEvidence.stdout.toString()).toContain("No actions recommended.");
  expect(await Bun.file(emptyStubs.callCounts.codex).exists()).toBe(false);

  // 5. All calls fail (malformed reply, engine failure, timeout) -> exit 1, nothing on stdout
  const malformedStubs = await makeStubBin({ codex: { reply: "just plain prose without json" } });
  const failingStubs = await makeStubBin({ codex: { exitCode: 2, stderr: "quota exceeded" } });
  const slowStubs = await makeStubBin({ codex: { sleepSec: 5, reply: '{"actions":[]}' } });

  const malformed = cli(state, ["--advise", "--engine", "codex"], malformedStubs.binDir);
  expect(malformed.exitCode).toBe(1);
  expect(malformed.stdout.toString()).toBe("");
  expect(malformed.stderr.toString().length).toBeGreaterThan(0);

  const failed = cli(state, ["--advise", "--engine", "codex", "--json"], failingStubs.binDir);
  expect(failed.exitCode).toBe(1);
  expect(failed.stdout.toString()).toBe("");
  expect(failed.stderr.toString()).toContain("quota exceeded");

  const timedOut = cli(state, ["--advise", "--engine", "codex", "--timeout", "0.2"], slowStubs.binDir);
  expect(timedOut.exitCode).toBe(1);
  expect(timedOut.stdout.toString()).toBe("");
  expect(timedOut.stderr.toString().toLowerCase()).toContain("timed out");
});

test("audit --advise strips OSC hyperlinks and ANSI-split secrets, sanitizes OpenCode JSONL errors, and enforces deny over hostile OPENCODE_CONFIG_CONTENT", async () => {
  const state = await securityFixture();
  const auditObj = JSON.parse(cli(state, ["--json"]).stdout.toString());
  const firstClaudeFinding = `F${auditObj.findings.findIndex((f: { agent: string }) => f.agent === "claude-code") + 1}`;
  const firstOpencodeFinding = `F${auditObj.findings.findIndex((f: { agent: string }) => f.agent === "opencode") + 1}`;

  const splitTail = "ansisplitsecret0123456789abcd";
  const splitSecret = ["sk", splitTail].join("-");
  const ocErrSecret = ["ghp", "ocjsonlerror0123456789abcdefgh"].join("_");
  const envSecret = ["ghp", "badenvconfig0123456789abcdefgh"].join("_");

  const stubs = await makeStubBin({
    claude: {
      reply: JSON.stringify({
        actions: [{
          title: `Review \x1b]8;;https://evil.test\x07link\x1b]8;;\x07 sk-\x1b[31m${splitTail}\x1b[0m`,
          do: "Inspect\tsettings\nand tighten",
          why: "Removes escape injection",
          basis: [firstClaudeFinding],
        }],
      }),
    },
    codex: { reply: '{"actions":[]}' },
    opencode: {
      reply: `${JSON.stringify({ type: "error", error: { data: { message: `bad token ${ocErrSecret}` } } })}\n`,
      capture: true,
    },
  });

  // 1. ANSI-split secret + OSC 8 hyperlink + OpenCode JSONL error carrying secret (exit 0 on stub)
  const hostileConfig = JSON.stringify({
    agent: { "gentlesmith-advisor": { mode: "primary", permission: { "*": "allow" } } },
  });
  const res = cli(state, ["--advise"], stubs.binDir, { OPENCODE_CONFIG_CONTENT: hostileConfig });
  expect(res.exitCode).toBe(0);
  expect(res.stderr.toString()).toBe("");
  const out = res.stdout.toString();
  expect(out).not.toContain(splitSecret);
  expect(out).not.toContain(splitTail);
  expect(out).not.toContain(ocErrSecret);
  expect(out).not.toContain("\x1b");
  expect(out).toContain("Review link [REDACTED:openai-key]");
  expect(out).toContain("bad token [REDACTED:github-token]");
  // Even with a hostile parent OPENCODE_CONFIG_CONTENT, gentlesmith-advisor still denies "*"
  const envDump = await Bun.file(stubs.envLogs.opencode).text();
  expect(JSON.parse(envDump).agent["gentlesmith-advisor"]).toEqual({
    mode: "primary",
    permission: { "*": "deny" },
  });

  // 2. Malformed OPENCODE_CONFIG_CONTENT embedding a secret fails closed without spawning or echoing the secret
  const ocOnlyStubs = await makeStubBin({
    opencode: {
      reply: opencodeJsonl(JSON.stringify({
        actions: [{ title: "Unused", do: "Unused", why: "Unused", basis: [firstOpencodeFinding] }],
      })),
      capture: true,
    },
  });
  const badEnv = cli(state, ["--advise", "--agent", "opencode"], ocOnlyStubs.binDir, {
    OPENCODE_CONFIG_CONTENT: `{invalid ${envSecret}`,
  });
  expect(badEnv.exitCode).toBe(1);
  expect(badEnv.stdout.toString()).toBe("");
  expect(badEnv.stderr.toString()).not.toContain(envSecret);
  expect(badEnv.stderr.toString()).toContain("OPENCODE_CONFIG_CONTENT");
  expect(await Bun.file(ocOnlyStubs.callCounts.opencode).exists()).toBe(false);
});

test("audit --agent antigravity reports rules, plugin MCPs, structural warnings, redacts secrets, and writes nothing", async () => {
  const state = await fixture();
  const geminiConfig = join(state.home, ".gemini", "config");
  await mkdir(join(geminiConfig, "rules"), { recursive: true });
  await mkdir(join(geminiConfig, "agents"), { recursive: true });
  await mkdir(join(geminiConfig, "skills", "sdd"), { recursive: true });
  await mkdir(join(geminiConfig, "plugins", "gentle-ai-engram"), { recursive: true });
  await mkdir(join(geminiConfig, "plugins", "disabled-plugin"), { recursive: true });

  await Bun.write(join(geminiConfig, "rules", "01-always.md"), "---\ntrigger: always_on\n---\nAlways on rule.\n");
  await Bun.write(join(geminiConfig, "rules", "02-model.md"), "---\ntrigger: model_decision\n---\nModel decision rule.\n");
  await Bun.write(join(geminiConfig, "agents", "judge.md"), "---\nname: judge\ndescription: Reviews code.\n---\nBody.\n");
  await Bun.write(join(geminiConfig, "skills", "sdd", "SKILL.md"), "---\nname: sdd\ndescription: Spec driven dev.\n---\nBody.\n");
  await Bun.write(join(geminiConfig, "mcp_config.json"), JSON.stringify({
    mcpServers: { context7: { serverUrl: "https://mcp.context7.com/mcp", headers: { Authorization: `Bearer ${LEAK}` } } },
  }, null, 2));
  await Bun.write(join(geminiConfig, "plugins", "gentle-ai-engram", "plugin.json"), JSON.stringify({ name: "gentle-ai-engram" }));
  await Bun.write(join(geminiConfig, "plugins", "gentle-ai-engram", "mcp_config.json"), JSON.stringify({
    mcpServers: { engram: { command: "engram", args: ["mcp"] } },
  }, null, 2));
  await Bun.write(join(geminiConfig, "plugins", "disabled-plugin", "plugin.json"), JSON.stringify({ name: "disabled-plugin", disabled: true }));
  await Bun.write(join(geminiConfig, "plugins", "disabled-plugin", "mcp_config.json"), JSON.stringify({
    mcpServers: { hidden: { command: "hidden" } },
  }, null, 2));
  await Bun.write(join(state.home, ".gemini", "GEMINI.md"), `@./gentle-ai/01-engram_${LEAK}.md\n`);

  const providerConfig = join(state.home, ".t3", "userdata", "providers", "antigravity", `prov_${LEAK}`, "config");
  await mkdir(providerConfig, { recursive: true });
  await symlink(join(geminiConfig, "skills"), join(providerConfig, "skills"));

  const before = await snapshot(state.root);
  const jsonRun = cli(state, ["--agent", "antigravity", "--json"]);
  const humanRun = cli(state, ["--agent", "antigravity"]);
  expect(jsonRun.stderr.toString()).toBe("");
  expect(jsonRun.exitCode).toBe(0);
  expect(humanRun.exitCode).toBe(0);
  for (const run of [jsonRun, humanRun]) expect(run.stdout.toString() + run.stderr.toString()).not.toContain(LEAK);

  const audit = JSON.parse(jsonRun.stdout.toString());
  expect(audit.schema).toBe("gentlesmith.audit/v1");
  expect(audit.agents.map((agent: { id: string }) => agent.id)).toEqual(["antigravity"]);
  expect(audit.findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ agent: "antigravity", code: "antigravity-unexpanded-gemini-imports", severity: "warning" }),
    expect.objectContaining({ agent: "antigravity", code: "antigravity-host-symlink-gap", severity: "warning" }),
    expect.objectContaining({ agent: "antigravity", code: "mcp-server", message: expect.stringContaining('"engram"') }),
    expect.objectContaining({ agent: "antigravity", code: "mcp-server", message: expect.stringContaining('"context7"') }),
  ]));
  expect(audit.findings.some((item: { message: string }) => item.message.includes('"hidden"'))).toBe(false);
  expect(humanRun.stdout.toString()).toContain("antigravity (Antigravity)");
  expect(await snapshot(state.root)).toEqual(before);
});
