import { describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectCapabilities } from "../src/application/detect-capabilities";

async function snapshot(dir: string, out = new Map<string, string>()): Promise<Map<string, string>> {
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name);
    const info = await lstat(path);
    out.set(path, `${info.mode}:${info.size}:${info.mtimeMs}`);
    if (info.isDirectory()) await snapshot(path, out);
  }
  return out;
}

async function tempHome(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "gentlesmith-detect-caps-")));
}

describe("detectCapabilities — Antigravity/Gemini plugin MCP scanning", () => {
  test("detects root mcp_config.json and enabled plugin mcp_config.json without writing anything", async () => {
    const homeDir = await tempHome();
    const geminiConfig = join(homeDir, ".gemini", "config");
    await mkdir(join(geminiConfig, "plugins", "gentle-ai-engram"), { recursive: true });
    await Bun.write(
      join(geminiConfig, "mcp_config.json"),
      JSON.stringify({ mcpServers: { context7: { serverUrl: "https://mcp.context7.com/mcp" } } }),
    );
    await Bun.write(
      join(geminiConfig, "plugins", "gentle-ai-engram", "plugin.json"),
      JSON.stringify({ name: "gentle-ai-engram" }),
    );
    await Bun.write(
      join(geminiConfig, "plugins", "gentle-ai-engram", "mcp_config.json"),
      JSON.stringify({ mcpServers: { engram: { command: "engram", args: ["mcp"] } } }),
    );

    const before = await snapshot(homeDir);
    const result = await detectCapabilities({ homeDir });
    expect(result.warnings).toEqual([]);
    expect(result.capabilities).toEqual([
      { id: "context7", kind: "mcp", target: "gemini", sourcePath: join(geminiConfig, "mcp_config.json"), status: "detected" },
      { id: "engram", kind: "mcp", target: "gemini", sourcePath: join(geminiConfig, "plugins", "gentle-ai-engram", "mcp_config.json"), status: "detected" },
    ]);
    expect(await snapshot(homeDir)).toEqual(before);
  });

  test("excludes plugins disabled in plugin.json and honors config.json enable/disable overrides", async () => {
    const homeDir = await tempHome();
    const geminiConfig = join(homeDir, ".gemini", "config");
    const pluginsDir = join(geminiConfig, "plugins");
    await mkdir(join(pluginsDir, "manifest-disabled"), { recursive: true });
    await mkdir(join(pluginsDir, "config-disabled"), { recursive: true });
    await mkdir(join(pluginsDir, "config-reenabled"), { recursive: true });

    await Bun.write(
      join(geminiConfig, "config.json"),
      JSON.stringify({
        plugins: {
          "config-disabled": { enabled: false },
          "config-reenabled": { enabled: true },
        },
      }),
    );
    await Bun.write(join(pluginsDir, "manifest-disabled", "plugin.json"), JSON.stringify({ disabled: true }));
    await Bun.write(join(pluginsDir, "manifest-disabled", "mcp_config.json"), JSON.stringify({ mcpServers: { skippedManifest: { command: "a" } } }));

    await Bun.write(join(pluginsDir, "config-disabled", "plugin.json"), JSON.stringify({ name: "config-disabled" }));
    await Bun.write(join(pluginsDir, "config-disabled", "mcp_config.json"), JSON.stringify({ mcpServers: { skippedConfig: { command: "b" } } }));

    await Bun.write(join(pluginsDir, "config-reenabled", "plugin.json"), JSON.stringify({ disabled: true }));
    await Bun.write(join(pluginsDir, "config-reenabled", "mcp_config.json"), JSON.stringify({ mcpServers: { restored: { command: "c" } } }));

    const result = await detectCapabilities({ homeDir });
    expect(result.warnings).toEqual([]);
    expect(result.capabilities).toEqual([
      { id: "restored", kind: "mcp", target: "gemini", sourcePath: join(pluginsDir, "config-reenabled", "mcp_config.json"), status: "detected" },
    ]);
  });

  test("deduplicates MCP ids declared in both root and plugin mcp_config.json", async () => {
    const homeDir = await tempHome();
    const geminiConfig = join(homeDir, ".gemini", "config");
    await mkdir(join(geminiConfig, "plugins", "gentle-ai-engram"), { recursive: true });
    await Bun.write(
      join(geminiConfig, "mcp_config.json"),
      JSON.stringify({ mcpServers: { engram: { command: "engram" } } }),
    );
    await Bun.write(
      join(geminiConfig, "plugins", "gentle-ai-engram", "mcp_config.json"),
      JSON.stringify({ mcpServers: { engram: { command: "engram" } } }),
    );

    const result = await detectCapabilities({ homeDir });
    expect(result.capabilities.filter((item) => item.id === "engram")).toHaveLength(1);
  });
});
