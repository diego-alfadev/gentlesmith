import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BLOCK_END, BLOCK_START } from "../bin/runtime";
import { renderManagedMarkdown } from "../src/adapters/markdown-managed-block";
import { createTargetDefinition } from "../src/application/target-registration";
import { loadProfileManifest } from "../src/domain/profile";
import { buildResourceGraph } from "../src/domain/resource-graph";

const repo = join(import.meta.dir, "..");
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function snapshot(dir: string, out = new Map<string, string>()): Promise<Map<string, string>> {
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name);
    const info = await lstat(path);
    out.set(path, `${info.mode}:${info.size}:${info.mtimeMs}`);
    if (info.isDirectory()) await snapshot(path, out);
  }
  return out;
}

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

async function createFixture(options: {
  binaryVersion?: string;
  stateJson?: string | null;
  backups?: Array<{ dir: string; manifest: Record<string, unknown> }>;
  baseline?: Record<string, unknown>;
  secretSuffix?: string;
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gentlesmith-update-audit-")));
  roots.push(root);
  const home = join(root, options.secretSuffix ? `home_${options.secretSuffix}` : "home");
  const runtime = join(root, "runtime");
  const project = join(root, "proj");
  const pathDir = join(root, "bin");
  const sentinel = join(root, "gentle-ai-executed");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(pathDir, { recursive: true });
  await mkdir(runtime, { recursive: true });

  if (options.binaryVersion) {
    const versionRoot = join(root, "Cellar", "gentle-ai", options.binaryVersion);
    const binary = join(versionRoot, "bin", "gentle-ai");
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, `#!/bin/sh\nprintf executed > ${JSON.stringify(sentinel)}\n`);
    await chmod(binary, 0o755);
    await writeFile(join(versionRoot, "INSTALL_RECEIPT.json"), JSON.stringify({
      source: { tap: "gentleman-programming/tap", spec: "stable", versions: { stable: options.binaryVersion } },
    }));
    await symlink(binary, join(pathDir, "gentle-ai"));
  }

  if (options.stateJson !== undefined && options.stateJson !== null) {
    await mkdir(join(home, ".gentle-ai"), { recursive: true });
    await writeFile(join(home, ".gentle-ai", "state.json"), options.stateJson);
  }

  for (const backup of options.backups ?? []) {
    const dir = join(home, ".gentle-ai", "backups", backup.dir);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "manifest.json"), JSON.stringify(backup.manifest, null, 2));
  }

  if (options.baseline) {
    await mkdir(join(runtime, "audit"), { recursive: true });
    await writeFile(join(runtime, "audit", "gentle-ai-baseline.json"), JSON.stringify(options.baseline, null, 2));
  }

  return { root, home, runtime, project, pathDir, sentinel };
}

function runAuditCli(s: Awaited<ReturnType<typeof createFixture>>, args: string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, "run", join(repo, "bin/distribute.ts"), "audit", ...args],
    cwd: s.project,
    env: {
      HOME: s.home,
      GENTLESMITH_HOME: s.runtime,
      PATH: s.pathDir,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function setupAdoptedTarget(
  s: Awaited<ReturnType<typeof createFixture>>,
  name: "claude" | "codex",
  destPath: string,
  extraForeign = "<!-- gentle-ai:engram -->\nengram\n<!-- /gentle-ai:engram -->\n",
  mtimeIso?: string,
) {
  const bundle = join(s.root, `bundle-${name}`);
  await mkdir(bundle, { recursive: true });
  const profile = join(bundle, "gentlesmith.profile.yaml");
  const artifact = join(bundle, "rule.md");
  await writeFile(profile, [
    "schemaVersion: 1",
    `name: ${name}-profile`,
    "artifacts:",
    "  - ref: rule.md",
    "targets:",
    `  ${name}:`,
    "    adapter: markdown-managed-block",
    "",
  ].join("\n"));
  await writeFile(artifact, "---\nname: safety\ntype: rule\ndescription: Test safety rule.\n---\nAlways verify before applying.\n");
  const graph = await buildResourceGraph(await loadProfileManifest(profile), { baseDir: bundle });
  const block = `${BLOCK_START}\n\n${renderManagedMarkdown({ graph, targetName: name }).content.trim()}\n\n${BLOCK_END}`;
  const managedContent = `${block}\n\n${extraForeign}`;
  await writeFile(destPath, managedContent);
  if (mtimeIso) {
    const dt = new Date(mtimeIso);
    await utimes(destPath, dt, dt);
  }
  await mkdir(join(s.runtime, "targets"), { recursive: true });
  await createTargetDefinition(s.runtime, name, Buffer.from([
    `agent: ${name}`,
    `profile: ${JSON.stringify(profile)}`,
    `destination: ${JSON.stringify(destPath)}`,
    "mode: prepend",
    "enabled: true",
    "",
  ].join("\n")));
  return { profile, content: managedContent };
}

describe("gentlesmith audit — gentle-ai update explanation (U3)", () => {
  test("omits gentleAiUpdate completely when gentle-ai is absent and writes nothing", async () => {
    const s = await createFixture();
    await writeFile(join(s.home, ".claude", "CLAUDE.md"), "user rules\n");
    const before = await snapshot(s.root);
    const res = runAuditCli(s, ["--json"]);
    expect([res.exitCode, res.stderr.toString()]).toEqual([0, ""]);
    const report = JSON.parse(res.stdout.toString());
    expect(report.schema).toBe("gentlesmith.audit/v1");
    expect(report.gentleAiUpdate).toBeUndefined();
    expect(await snapshot(s.root)).toEqual(before);
  });

  test("explains a 5.1.0 -> 5.3.0 upgrade, partial sync skew, and per-target write readiness without writing or executing gentle-ai", async () => {
    const s = await createFixture({
      binaryVersion: "5.3.0",
      stateJson: JSON.stringify({
        installed_agents: ["claude-code", "codex", "antigravity"],
        installed_binary_version: "5.3.0",
        managed_asset_digest: "sha256:c757216e2e52c2c1b7de32c375fe7cc8332de87a2f7a8696ce89b8724b87c311",
        persona: "custom",
        last_synced_at: "2026-12-11T10:50:48.731735Z",
      }),
      backups: [
        {
          dir: "upgrade-20261211T105013Z",
          manifest: {
            id: "upgrade-20261211T105013Z",
            created_at: "2026-12-11T10:50:13.026938Z",
            source: "upgrade",
            description: "pre-upgrade snapshot",
            file_count: 210,
            created_by_version: "5.1.0",
          },
        },
        {
          dir: "20261211105048.685729000",
          manifest: {
            id: "20261211105048.685729000",
            created_at: "2026-12-11T10:50:48.693915Z",
            source: "sync",
            description: "pre-sync snapshot",
            file_count: 70,
            created_by_version: "5.3.0",
          },
        },
      ],
    });
    const claudePath = join(s.home, ".claude", "CLAUDE.md");
    const codexPath = join(s.home, ".codex", "AGENTS.md");
    await setupAdoptedTarget(s, "claude", claudePath, undefined, "2026-12-06T05:16:00Z");
    await setupAdoptedTarget(s, "codex", codexPath, undefined, "2026-12-06T05:16:00Z");

    const before = await snapshot(s.root);
    const jsonRes = runAuditCli(s, ["--json"]);
    const humanRes = runAuditCli(s, []);
    expect([jsonRes.exitCode, jsonRes.stderr.toString()]).toEqual([0, ""]);
    expect([humanRes.exitCode, humanRes.stderr.toString()]).toEqual([0, ""]);
    expect(existsSync(s.sentinel)).toBe(false);
    expect(await snapshot(s.root)).toEqual(before);

    const report = JSON.parse(jsonRes.stdout.toString());
    const upd = report.gentleAiUpdate;
    expect(upd).toBeDefined();
    expect(upd.status).toBe("synced-with-warnings");
    expect(upd.binary).toEqual({ status: "verified", version: "5.3.0" });
    expect(upd.state).toMatchObject({
      status: "ok",
      installedBinaryVersion: "5.3.0",
      managedAssetDigest: "sha256:c757216e2e52c2c1b7de32c375fe7cc8332de87a2f7a8696ce89b8724b87c311",
      lastSyncedAt: "2026-12-11T10:50:48.731735Z",
      persona: "custom",
    });
    expect(upd.recentTransition).toMatchObject({
      fromVersion: "5.1.0",
      toVersion: "5.3.0",
      backupId: "upgrade-20261211T105013Z",
      fileCount: 210,
      source: "upgrade",
    });
    expect(upd.lastSyncBackup).toMatchObject({
      backupId: "20261211105048.685729000",
      fileCount: 70,
      createdByVersion: "5.3.0",
    });
    expect(upd.notes.some((n: string) => n.includes("70") && n.includes("210") && n.includes("global"))).toBe(true);

    const claudeTarget = upd.targets.find((t: { name: string }) => t.name === "claude");
    const codexTarget = upd.targets.find((t: { name: string }) => t.name === "codex");
    expect(claudeTarget).toMatchObject({
      syncState: "in-sync",
      writeStatus: "write-ready",
      fileChange: "unchanged",
      fileChangeBasis: "mtime-vs-sync",
    });
    expect(codexTarget).toMatchObject({
      syncState: "in-sync",
      writeStatus: "blocked",
      fileChange: "unchanged",
      fileChangeBasis: "mtime-vs-sync",
    });
    expect(codexTarget.writeBlockedReason).toContain("5.3.0");

    const human = humanRes.stdout.toString();
    expect(human).toContain("gentle-ai update audit (read-only)");
    expect(human).toContain("5.1.0 → 5.3.0");
    expect(human).toContain("write-ready");
    expect(human).toContain("blocked");
  });

  test("flags pending-sync when binary is ahead of state.json and warns about interactive --dry-run", async () => {
    const s = await createFixture({
      binaryVersion: "5.3.0",
      stateJson: JSON.stringify({
        installed_agents: ["claude-code"],
        installed_binary_version: "5.1.0",
        managed_asset_digest: "sha256:aaa",
        persona: "custom",
        last_synced_at: "2026-12-05T00:20:30Z",
      }),
    });
    const res = runAuditCli(s, ["--json"]);
    expect(res.exitCode).toBe(0);
    const upd = JSON.parse(res.stdout.toString()).gentleAiUpdate;
    expect(upd.status).toBe("pending-sync");
    expect(upd.notes.some((n: string) => n.includes("5.3.0") && n.includes("5.1.0") && n.includes("gentle-ai sync"))).toBe(true);
    expect(upd.notes.some((n: string) => n.includes("--dry-run"))).toBe(true);
  });

  test("compares against an optional read-only baseline SHA-256 to detect unchanged vs modified target files", async () => {
    const claudeTextBefore = [
      "<!-- gentle-ai-overlay:gentlesmith -->",
      "Always verify before applying.",
      "<!-- /gentle-ai-overlay:gentlesmith -->",
      "",
      "<!-- gentle-ai:engram -->\nv1\n<!-- /gentle-ai:engram -->\n",
    ].join("\n");
    const s = await createFixture({
      binaryVersion: "5.3.0",
      stateJson: JSON.stringify({
        installed_agents: ["claude-code"],
        installed_binary_version: "5.3.0",
        managed_asset_digest: "sha256:newdigest",
        persona: "custom",
        last_synced_at: "2026-12-11T10:50:48Z",
      }),
    });
    const claudePath = join(s.home, ".claude", "CLAUDE.md");
    await setupAdoptedTarget(s, "claude", claudePath, "<!-- gentle-ai:engram -->\nv2-updated\n<!-- /gentle-ai:engram -->\n", "2026-12-06T00:00:00Z");
    await mkdir(join(s.runtime, "audit"), { recursive: true });
    await writeFile(join(s.runtime, "audit", "gentle-ai-baseline.json"), JSON.stringify({
      version: "5.1.0",
      managedAssetDigest: "sha256:olddigest",
      files: { [claudePath]: sha256(claudeTextBefore) },
    }));

    const before = await snapshot(s.root);
    const res = runAuditCli(s, ["--json"]);
    expect(res.exitCode).toBe(0);
    expect(await snapshot(s.root)).toEqual(before);

    const upd = JSON.parse(res.stdout.toString()).gentleAiUpdate;
    expect(upd.baseline).toMatchObject({
      status: "compared",
      versionChanged: true,
      previousVersion: "5.1.0",
      digestChanged: true,
      previousDigest: "sha256:olddigest",
    });
    const claudeTarget = upd.targets.find((t: { name: string }) => t.name === "claude");
    expect(claudeTarget).toMatchObject({
      syncState: "in-sync",
      writeStatus: "write-ready",
      fileChange: "modified",
      fileChangeBasis: "baseline-sha256",
    });
  });

  test("reports degraded state when state.json is corrupt", async () => {
    const s = await createFixture({
      binaryVersion: "5.3.0",
      stateJson: "{corrupt",
    });
    const res = runAuditCli(s, ["--json"]);
    expect(res.exitCode).toBe(0);
    const upd = JSON.parse(res.stdout.toString()).gentleAiUpdate;
    expect(upd.status).toBe("degraded");
    expect(upd.state.status).toBe("corrupt");
    expect(upd.notes.some((n: string) => n.includes("corrupt"))).toBe(true);
  });

  test("filters targets with --agent and redacts secrets across gentleAiUpdate paths and notes", async () => {
    const leak = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const s = await createFixture({
      binaryVersion: "5.3.0",
      secretSuffix: leak,
      stateJson: JSON.stringify({
        installed_agents: ["claude-code", "codex"],
        installed_binary_version: "5.3.0",
        managed_asset_digest: "sha256:same",
        persona: "custom",
        last_synced_at: "2026-12-11T10:50:48Z",
      }),
    });
    await setupAdoptedTarget(s, "claude", join(s.home, ".claude", "CLAUDE.md"));
    await setupAdoptedTarget(s, "codex", join(s.home, ".codex", "AGENTS.md"));

    const jsonRes = runAuditCli(s, ["--agent", "claude-code", "--json"]);
    const humanRes = runAuditCli(s, ["--agent", "claude-code"]);
    expect(jsonRes.exitCode).toBe(0);
    expect(humanRes.exitCode).toBe(0);
    expect(jsonRes.stdout.toString() + humanRes.stdout.toString()).not.toContain(leak);

    const upd = JSON.parse(jsonRes.stdout.toString()).gentleAiUpdate;
    expect(upd.targets.map((t: { name: string }) => t.name)).toEqual(["claude"]);
    expect(upd.state.path).toContain("[REDACTED:github-token]");
  });
});
