import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createGentleAiVersionObserver } from "../src/adapters/gentle-ai-version-observer";
import { createLocalManagerOwnershipEvidenceProviders } from "../src/adapters/local-manager-ownership-evidence";
import { FILE_SCOPED_GENTLE_AI_VERSIONS, SUPPORTED_GENTLE_AI_VERSIONS } from "../src/domain/gentle-ai-compatibility";
import { createTargetDefinition } from "../src/application/target-registration";

const repo = join(import.meta.dir, "..");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const HAND_WRITTEN = "# Synthetic user rules\n\nKeep this foreign user rule unchanged.\n";
const WITH_REGION = `${HAND_WRITTEN}\n<!-- gentle-ai:engram-protocol -->\nSynthetic managed memory protocol.\n<!-- /gentle-ai:engram-protocol -->\n`;
const CARRIERS = {
  claude: ".claude/CLAUDE.md",
  agents: "AGENTS.md",
  codex: ".codex/AGENTS.md",
  gemini: ".gemini/GEMINI.md",
} as const;
type Name = keyof typeof CARRIERS;

/** A receipt-verified Homebrew gentle-ai at `version` with synthetic instruction files; the binary
 * only records accidental execution and is not vendor code. */
async function install(version: string, installedAgents: readonly string[] = ["claude-code", "codex", "gemini-cli"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-gentle-ai-510-")));
  roots.push(root);
  const home = join(root, "home"), pathDir = join(root, "path"), runtime = join(root, "runtime");
  const versionRoot = join(root, "Cellar", "gentle-ai", version);
  const binary = join(versionRoot, "bin", "gentle-ai");
  const sentinel = join(root, "executed");
  await mkdir(dirname(binary), { recursive: true });
  await mkdir(pathDir);
  await writeFile(binary, `#!/bin/sh\nprintf executed > ${JSON.stringify(sentinel)}\n`);
  await chmod(binary, 0o755);
  await writeFile(join(versionRoot, "INSTALL_RECEIPT.json"), JSON.stringify({
    source: { tap: "gentleman-programming/tap", spec: "stable", versions: { stable: version } },
  }));
  await symlink(binary, join(pathDir, "gentle-ai"));
  await mkdir(join(home, ".gentle-ai"), { recursive: true });
  await writeFile(join(home, ".gentle-ai", "state.json"), JSON.stringify({ installed_agents: installedAgents, persona: "custom" }));
  for (const relative of Object.values(CARRIERS)) {
    await mkdir(dirname(join(home, relative)), { recursive: true });
    await writeFile(join(home, relative), relative === CARRIERS.agents ? HAND_WRITTEN : WITH_REGION);
  }
  const observe = createGentleAiVersionObserver({ path: pathDir, cwd: home });
  const keys = new Map<Name, string>();
  for (const name of Object.keys(CARRIERS) as Name[]) {
    const info = await lstat(join(home, CARRIERS[name]));
    keys.set(name, `inode:${info.dev}:${info.ino}`);
  }
  return { root, home, pathDir, runtime, sentinel, observe, path: (name: Name) => join(home, CARRIERS[name]), key: (name: Name) => keys.get(name)! };
}
type Install = Awaited<ReturnType<typeof install>>;

const identity = (s: Install, lexicalPath: string) => ({
  lexicalPath, home: s.home, cwd: s.home, caseMode: "sensitive" as const, allowedRoot: s.home, semanticAliasIds: [],
});

async function collect(s: Install, fileScoped = FILE_SCOPED_GENTLE_AI_VERSIONS) {
  const gemini = identity(s, s.path("gemini"));
  const [provider] = createLocalManagerOwnershipEvidenceProviders({
    home: s.home,
    carriers: [
      { targetId: "codex", identityInput: identity(s, s.path("codex")) },
      { targetId: "claude-code", identityInput: identity(s, s.path("claude")) },
      { targetId: "gemini-cli", identityInput: gemini },
      { targetId: "antigravity", identityInput: gemini },
    ],
    gentleAiVersionObserver: s.observe,
    supportedGentleAiVersions: SUPPORTED_GENTLE_AI_VERSIONS,
    fileScopedGentleAiVersions: fileScoped,
    observedAt: "1970-01-01T00:00:00.000Z",
  });
  return provider.collect();
}

type Batch = Awaited<ReturnType<typeof collect>>;
const wholeFileFor = (batch: Batch, s: Install, name: Name) => batch.claims.some(({ ownerId, mode, resourceId }) =>
  ownerId === "gentle-ai" && mode === "whole-file" && resourceId === s.key(name));
const regionFor = (batch: Batch, s: Install, name: Name) => batch.claims.some(({ ownerId, mode, resourceId }) =>
  ownerId === "gentle-ai" && mode === "managed-region" && resourceId === s.key(name));

describe("file-scoped gentle-ai 5.1.0 ownership evidence", () => {
  test("the 5.1.0 entries are bound to exact files and the verified release commit", () => {
    expect(FILE_SCOPED_GENTLE_AI_VERSIONS).toEqual([
      { version: "5.1.0", releaseCommit: "d64b1c1baa22cf34d3a8da29050d57103a07cf6a", file: ".claude/CLAUDE.md", blockedWhenInstalled: [] },
      { version: "5.1.0", releaseCommit: "d64b1c1baa22cf34d3a8da29050d57103a07cf6a", file: "AGENTS.md", blockedWhenInstalled: ["openclaw"] },
    ]);
    expect(SUPPORTED_GENTLE_AI_VERSIONS).not.toContain("5.1.0");
  });

  test("admits ~/.claude/CLAUDE.md under 5.1.0 while Codex and Gemini keep the whole-file claim", async () => {
    const s = await install("5.1.0");
    const batch = await collect(s);
    expect(batch.state).toBe("verified");
    expect(wholeFileFor(batch, s, "claude")).toBe(false);
    expect(regionFor(batch, s, "claude")).toBe(true);
    expect(wholeFileFor(batch, s, "codex")).toBe(true);
    expect(wholeFileFor(batch, s, "gemini")).toBe(true);
    expect(existsSync(s.sentinel)).toBe(false);
  });

  test("without the file-scoped list a 5.1.0 claude carrier stays blocked", async () => {
    const s = await install("5.1.0");
    expect(wholeFileFor(await collect(s, []), s, "claude")).toBe(true);
  });

  test("contract-admitted 5.x releases (5.2.0, 5.3.0) admit claude and agents while codex and gemini keep whole-file claims", async () => {
    for (const version of ["5.2.0", "5.3.0"]) {
      const s = await install(version);
      const batch = await collect(s);
      expect(batch.state).toBe("verified");
      expect(wholeFileFor(batch, s, "claude")).toBe(false);
      expect(regionFor(batch, s, "claude")).toBe(true);
      expect(wholeFileFor(batch, s, "codex")).toBe(true);
      expect(wholeFileFor(batch, s, "gemini")).toBe(true);
      expect(existsSync(s.sentinel)).toBe(false);
    }
  });

  test("unlisted non-5.x, 5.0.x, prerelease, and 6.x releases keep whole-file claims on every carrier", async () => {
    for (const version of ["4.0.0", "4.4.0", "4.5.0", "5.0.0", "5.3.0-rc.1", "6.0.0", "9.9.9"]) {
      const s = await install(version);
      const batch = await collect(s);
      for (const name of ["claude", "codex", "gemini"] as const) expect(wholeFileFor(batch, s, name)).toBe(true);
    }
  });

  test("a 5.3.0 claude carrier with malformed gentle-ai markers still fails closed with a whole-file claim", async () => {
    const s = await install("5.3.0");
    await writeFile(s.path("claude"), `${HAND_WRITTEN}\n<!-- gentle-ai:engram-protocol -->\nunclosed\n`);
    const batch = await collect(s);
    expect(wholeFileFor(batch, s, "claude")).toBe(true);
    expect(batch.diagnostics.some(({ code }) => code === "gentle-ai-regions-malformed")).toBe(true);
  });

  test("a 5.1.0 claude carrier with unusable state keeps the whole-file claim", async () => {
    const s = await install("5.1.0");
    await writeFile(join(s.home, ".gentle-ai", "state.json"), "{not json");
    expect(wholeFileFor(await collect(s), s, "claude")).toBe(true);
  });

  test("a carrier at ~/AGENTS.md is admitted under 5.1.0 only while openclaw is not installed", async () => {
    for (const [agents, blocked] of [[["claude-code"], false], [["claude-code", "openclaw"], true]] as const) {
      const s = await install("5.1.0", agents);
      const [provider] = createLocalManagerOwnershipEvidenceProviders({
        home: s.home,
        carriers: [{ targetId: "claude-code", identityInput: identity(s, s.path("agents")) }],
        gentleAiVersionObserver: s.observe,
        supportedGentleAiVersions: SUPPORTED_GENTLE_AI_VERSIONS,
        fileScopedGentleAiVersions: FILE_SCOPED_GENTLE_AI_VERSIONS,
      });
      expect(wholeFileFor(await provider.collect(), s, "agents")).toBe(blocked);
    }
  });

  test("a 5.1.0 claude carrier that links to the Codex file keeps the whole-file claim", async () => {
    const s = await install("5.1.0");
    await rm(s.path("claude"));
    await symlink(s.path("codex"), s.path("claude"));
    const batch = await collect(s);
    expect(wholeFileFor(batch, s, "codex")).toBe(true);
    expect(regionFor(batch, s, "codex")).toBe(true);
  });

  test("every listed 4.x release collects exactly the same evidence with or without the file-scoped list", async () => {
    for (const version of SUPPORTED_GENTLE_AI_VERSIONS) {
      const s = await install(version);
      expect(await collect(s)).toEqual(await collect(s, []));
    }
  });
});

describe("guide --check and v1 preview with a receipt-verified gentle-ai 5.1.0", () => {
  async function registered(s: Install, targets: Partial<Record<Name, string>>) {
    await mkdir(join(s.runtime, "targets"), { recursive: true });
    for (const [name, agent] of Object.entries(targets)) {
      await createTargetDefinition(s.runtime, name, Buffer.from([
        `agent: ${agent}`, "profile: existing-profile", `destination: ${JSON.stringify(s.path(name as Name))}`,
        "mode: prepend", "enabled: true", "",
      ].join("\n")));
    }
  }
  const run = (s: Install, args: string[]) => Bun.spawnSync({
    cmd: [process.execPath, "run", join(repo, "bin", "distribute.ts"), ...args],
    cwd: s.root,
    // Only the fixture directory is on PATH so the host's own gentle-ai cannot influence the result.
    env: { ...process.env, HOME: s.home, GENTLESMITH_HOME: s.runtime, PATH: s.pathDir, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const check = (s: Install, target: string) => {
    const result = run(s, ["guide", "--check", "--target", target, "--json"]);
    expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
    return JSON.parse(result.stdout.toString()).targets[0] as { case: string; reason: string };
  };
  const unsupported = "gentle-ai 5.1.0 is not a supported version";

  test("claude and agents are admitted; codex and gemini are refused", async () => {
    const s = await install("5.1.0");
    await registered(s, { claude: "claude", agents: "agents", codex: "codex", gemini: "antigravity" });
    expect(check(s, "claude").case).toBe("hand-written");
    expect(check(s, "agents").case).toBe("hand-written");
    for (const target of ["codex", "gemini"]) {
      const entry = check(s, target);
      expect(entry.case).toBe("refused");
      expect(entry.reason).toContain(unsupported);
    }
    expect(existsSync(s.sentinel)).toBe(false);
  });

  test("agents is refused under 5.1.0 while openclaw, the release's writer of ~/AGENTS.md, is installed", async () => {
    const s = await install("5.1.0", ["claude-code", "openclaw"]);
    await registered(s, { claude: "claude", agents: "agents" });
    const entry = check(s, "agents");
    expect(entry.case).toBe("refused");
    expect(entry.reason).toContain(`gentle-ai 5.1.0 is supported for ${s.path("agents")} only while openclaw is not installed`);
    expect(check(s, "claude").case).toBe("hand-written");
  });

  test("a 5.1.0 destination that links to the Codex file is refused", async () => {
    const s = await install("5.1.0");
    await registered(s, { claude: "claude", agents: "agents" });
    for (const name of ["claude", "agents"] as const) {
      await rm(s.path(name));
      await symlink(s.path("codex"), s.path(name));
      const entry = check(s, name);
      expect(entry.case).toBe("refused");
      expect(entry.reason).toContain(unsupported);
    }
  });

  test("a corrupt state refuses claude under 5.1.0", async () => {
    const s = await install("5.1.0");
    await registered(s, { claude: "claude" });
    await writeFile(join(s.home, ".gentle-ai", "state.json"), "{not json");
    const entry = check(s, "claude");
    expect(entry.case).toBe("refused");
    expect(entry.reason).toContain("is corrupt");
  });

  test("contract-admitted 5.3.0 admits claude and agents (without openclaw) and refuses codex, gemini, and openclaw-blocked agents", async () => {
    const s = await install("5.3.0");
    await registered(s, { claude: "claude", agents: "agents", codex: "codex", gemini: "antigravity" });
    expect(check(s, "claude").case).toBe("hand-written");
    expect(check(s, "agents").case).toBe("hand-written");
    for (const target of ["codex", "gemini"]) {
      const entry = check(s, target);
      expect(entry.case).toBe("refused");
      expect(entry.reason).toContain("gentle-ai 5.3.0 is not a supported version");
    }
    const blocked = await install("5.3.0", ["claude-code", "openclaw"]);
    await registered(blocked, { claude: "claude", agents: "agents" });
    expect(check(blocked, "agents").case).toBe("refused");
    expect(check(blocked, "agents").reason).toContain("openclaw");
    expect(check(blocked, "claude").case).toBe("hand-written");
  });

  test("unsupported releases such as 5.0.0 and 6.0.0 refuse claude and agents", async () => {
    for (const version of ["5.0.0", "6.0.0"]) {
      const s = await install(version);
      await registered(s, { claude: "claude", agents: "agents" });
      for (const target of ["claude", "agents"]) {
        const entry = check(s, target);
        expect(entry.case).toBe("refused");
        expect(entry.reason).toContain(`gentle-ai ${version} is not a supported version`);
      }
    }
  });

  test("a listed 4.x release still admits claude", async () => {
    const s = await install("4.3.1");
    await registered(s, { claude: "claude" });
    expect(check(s, "claude").case).toBe("hand-written");
  });

  async function previewTarget(version: string, target: Name = "claude", agent = target === "gemini" ? "antigravity" : target) {
    const s = await install(version);
    const bundle = join(s.root, "bundle");
    await mkdir(bundle);
    const profile = join(bundle, "gentlesmith.profile.yaml");
    await writeFile(profile, `schemaVersion: 1\nname: sample\nartifacts: []\ntargets:\n  ${target}:\n    adapter: markdown-managed-block\n`);
    await mkdir(join(s.runtime, "targets"), { recursive: true });
    await createTargetDefinition(s.runtime, target, Buffer.from([
      `agent: ${agent}`, "profile: old", `destination: ${JSON.stringify(s.path(target))}`, "mode: managed-block", "enabled: true", "",
    ].join("\n")));
    const before = await readFile(s.path(target));
    const jsonResult = run(s, ["v1", "preview", "--profile", profile, "--target", target, "--json"]);
    const textResult = run(s, ["v1", "preview", "--profile", profile, "--target", target]);
    expect(await readFile(s.path(target))).toEqual(before);
    expect(existsSync(s.sentinel)).toBe(false);
    return {
      s,
      text: textResult.stdout.toString(),
      report: JSON.parse(jsonResult.stdout.toString()) as {
        conflicts: string[];
        conflictDetails?: Array<{ code: string; provider?: string; version?: string; carrierPath?: string; reason: string; nextAction: string }>;
        changes: unknown[];
        previewHash?: string;
      },
    };
  }

  test("v1 preview of ~/.claude/CLAUDE.md plans a change under 5.1.0 and after upgrading to 5.3.0", async () => {
    for (const version of ["5.1.0", "5.3.0"]) {
      const { report } = await previewTarget(version, "claude");
      expect(report.conflicts).toEqual([]);
      expect(report.changes.length).toBeGreaterThan(0);
      expect(report.previewHash).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  test("v1 preview blocks with human-readable explanation and structured details on 6.0.0 and on codex under 5.3.0", async () => {
    const unsupported = await previewTarget("6.0.0", "claude");
    expect(unsupported.report.changes).toEqual([]);
    expect(unsupported.report.conflicts[0]).toContain("whole-file-intersection");
    expect(unsupported.report.conflicts[0]).toContain("6.0.0");
    expect(unsupported.report.conflicts[0]).toContain(unsupported.s.path("claude"));
    expect(unsupported.report.conflictDetails?.[0]).toMatchObject({
      code: "whole-file-intersection",
      provider: "local:gentle-ai",
      version: "6.0.0",
      carrierPath: unsupported.s.path("claude"),
    });
    expect(unsupported.text).toContain("6.0.0");
    expect(unsupported.text).toContain(unsupported.s.path("claude"));

    const codex530 = await previewTarget("5.3.0", "codex");
    expect(codex530.report.changes).toEqual([]);
    expect(codex530.report.conflicts[0]).toContain("whole-file-intersection");
    expect(codex530.report.conflicts[0]).toContain("5.3.0");
    expect(codex530.report.conflicts[0]).toContain(codex530.s.path("codex"));
    expect(codex530.report.conflictDetails?.[0]).toMatchObject({
      code: "whole-file-intersection",
      provider: "local:gentle-ai",
      version: "5.3.0",
      carrierPath: codex530.s.path("codex"),
    });
  });

  test("status, guide --check, and v1 preview agree across 5.3.0 upgrade, 6.0.0 block, corrupt state, and codex 5.3.0", async () => {
    // 1. Adopt and apply claude under 5.1.0, then upgrade gentle-ai binary/receipt to 5.3.0.
    const s = await install("5.1.0");
    await registered(s, { claude: "claude", codex: "codex" });
    const adoptedRes = run(s, ["adopt", "--target", "claude", "--json"]);
    expect([adoptedRes.exitCode, adoptedRes.stderr.toString()]).toEqual([0, ""]);
    const adopted = JSON.parse(adoptedRes.stdout.toString());
    const applyArgs = (adopted.nextActionJson as string).replace(/^gentlesmith /, "").split(" ").map((arg) => arg.replace(/^'|'$/g, ""));
    expect(run(s, applyArgs).exitCode).toBe(0);

    // Upgrade PATH launcher from 5.1.0 -> 5.3.0 (0 bytes changed in CLAUDE.md).
    const swapVersion = async (nextVersion: string) => {
      const versionRoot = join(s.root, "Cellar", "gentle-ai", nextVersion);
      const binary = join(versionRoot, "bin", "gentle-ai");
      await mkdir(dirname(binary), { recursive: true });
      await writeFile(binary, `#!/bin/sh\nprintf executed > ${JSON.stringify(s.sentinel)}\n`);
      await chmod(binary, 0o755);
      await writeFile(join(versionRoot, "INSTALL_RECEIPT.json"), JSON.stringify({
        source: { tap: "gentleman-programming/tap", spec: "stable", versions: { stable: nextVersion } },
      }));
      await rm(join(s.pathDir, "gentle-ai"));
      await symlink(binary, join(s.pathDir, "gentle-ai"));
    };

    const runJson = (args: string[]) => {
      const res = run(s, args);
      expect([res.exitCode, res.stderr.toString()]).toEqual([0, ""]);
      return JSON.parse(res.stdout.toString());
    };

    await swapVersion("5.3.0");
    const status530 = runJson(["status", "--json"]).targets.find((t: { name: string }) => t.name === "claude");
    const guide530 = runJson(["guide", "--check", "--target", "claude", "--json"]).targets[0];
    const preview530 = runJson(["v1", "preview", "--profile", adopted.draft.manifest, "--target", "claude", "--json"]);
    expect(status530.syncState).toBe("in-sync");
    expect(status530.warnings).toEqual([]);
    expect(status530.writeBlockedReason).toBeUndefined();
    expect(guide530.case).toBe("managed-in-sync");
    expect(guide530.writeBlockedReason).toBeUndefined();
    expect(preview530.conflicts).toEqual([]);
    expect(preview530.previewHash).toMatch(/^[a-f0-9]{64}$/);

    // 2. Upgrade to unsupported 6.0.0: all 3 agree writes are blocked and report 6.0.0 + carrier path.
    await swapVersion("6.0.0");
    const status600 = runJson(["status", "--json"]).targets.find((t: { name: string }) => t.name === "claude");
    const guide600 = runJson(["guide", "--check", "--target", "claude", "--json"]).targets[0];
    const preview600 = runJson(["v1", "preview", "--profile", adopted.draft.manifest, "--target", "claude", "--json"]);
    expect(status600.syncState).toBe("in-sync");
    expect(status600.writeBlockedReason).toContain("6.0.0");
    expect(status600.writeBlockedReason).toContain(s.path("claude"));
    expect(guide600.case).toBe("managed-in-sync");
    expect(guide600.writeBlockedReason).toContain("6.0.0");
    expect(guide600.writeBlockedReason).toContain(s.path("claude"));
    expect(preview600.conflicts[0]).toContain("whole-file-intersection");
    expect(preview600.conflicts[0]).toContain("6.0.0");
    expect(preview600.conflicts[0]).toContain(s.path("claude"));

    // 3. Back to 5.3.0 with corrupt state.json: all 3 agree writes are blocked and explain state.json.
    await swapVersion("5.3.0");
    await writeFile(join(s.home, ".gentle-ai", "state.json"), "{corrupt");
    const statusCorrupt = runJson(["status", "--json"]).targets.find((t: { name: string }) => t.name === "claude");
    const guideCorrupt = runJson(["guide", "--check", "--target", "claude", "--json"]).targets[0];
    const previewCorrupt = runJson(["v1", "preview", "--profile", adopted.draft.manifest, "--target", "claude", "--json"]);
    expect(statusCorrupt.writeBlockedReason).toContain("state.json");
    expect(guideCorrupt.writeBlockedReason).toContain("state.json");
    expect(previewCorrupt.conflicts[0]).toContain("whole-file-intersection");
    expect(previewCorrupt.conflicts[0]).toContain("state.json");
    expect(existsSync(s.sentinel)).toBe(false);
  });

  test("status, guide --check, and v1 preview agree on lowercase ~/.codex/agents.md when active persona claims whole-file ownership", async () => {
    const s = await install("4.3.1", ["codex"]);
    await writeFile(join(s.home, ".gentle-ai", "state.json"), JSON.stringify({ installed_agents: ["codex"], persona: "gentleman" }));
    const codexLower = join(s.home, ".codex", "agents.md");
    const upperInfo = await lstat(s.path("codex"));
    const lowerInfo = await lstat(codexLower).catch(() => undefined);
    if (!lowerInfo || lowerInfo.dev !== upperInfo.dev || lowerInfo.ino !== upperInfo.ino) return;

    const bundle = join(s.root, "bundle");
    await mkdir(bundle);
    const profile = join(bundle, "gentlesmith.profile.yaml");
    await writeFile(profile, "schemaVersion: 1\nname: sample\nartifacts: []\ntargets:\n  codex:\n    adapter: markdown-managed-block\n");
    await mkdir(join(s.runtime, "targets"), { recursive: true });
    await createTargetDefinition(s.runtime, "codex", Buffer.from([
      "agent: codex", `profile: ${JSON.stringify(profile)}`, `destination: ${JSON.stringify(codexLower)}`, "mode: prepend", "enabled: true", "",
    ].join("\n")));

    const status = JSON.parse(run(s, ["status", "--json"]).stdout.toString()).targets[0];
    const guide = JSON.parse(run(s, ["guide", "--check", "--target", "codex", "--json"]).stdout.toString()).targets[0];
    const preview = JSON.parse(run(s, ["v1", "preview", "--profile", profile, "--target", "codex", "--json"]).stdout.toString());
    expect(preview.conflicts[0]).toContain("whole-file-intersection");
    expect(status.writeBlockedReason).toContain("persona");
    expect(guide.case === "refused" || Boolean(guide.writeBlockedReason)).toBe(true);
  });
});
