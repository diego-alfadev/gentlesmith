#!/usr/bin/env bun

import { input, search, select } from "@inquirer/prompts";
import type { AgentId } from "../src/domain/load-rules";
import {
  createEngineProfile,
  ENGINE_POSTURES,
  ENGINE_PROFILE_AGENTS,
  isAgentId,
  removeAgentEngineOverride,
  setAgentEngineOverride,
  type EnginePosture,
  type EngineProfile,
} from "../src/application/engine-profile";
import {
  clearEngineProfile,
  loadEngineProfile,
  saveEngineProfile,
} from "../src/adapters/file-engine-profile-store";
import {
  createCliGenerationEngine,
  discoverCliModels,
  isEngineId,
  listCliGenerationEngines,
} from "../src/adapters/cli-generation-engine";
import type { EngineId } from "../src/application/generation-engine";
import { probeGenerationEngine } from "../src/application/generation-engine";
import { ensureRuntimeDirs, resolveRuntimePaths } from "./runtime";

export async function runEngine(args: string[]): Promise<void> {
  const command = args[0] ?? "status";
  const paths = resolveRuntimePaths();
  if (command === "status") {
    console.log(renderEngineProfile(await loadEngineProfile(paths.engineProfileFile)));
    return;
  }
  if (command === "configure") {
    const profile = await configureEngineProfile(args.slice(1));
    console.log("✓ Gentlesmith assistant configured");
    console.log(renderEngineProfile(profile));
    return;
  }
  if (command === "clear") {
    const { agent } = parseClearArgs(args.slice(1));
    if (!agent) {
      await clearEngineProfile(paths.engineProfileFile);
      console.log("Gentlesmith assistant configuration cleared.");
      console.log("Offline operations remain available.");
      return;
    }
    const existing = await loadEngineProfile(paths.engineProfileFile);
    if (!existing?.agents?.[agent]) {
      console.log(`No engine override configured for ${agent}.`);
      return;
    }
    const updated = removeAgentEngineOverride(existing, agent);
    await saveEngineProfile(paths.engineProfileFile, updated);
    console.log(`Cleared engine override for ${agent}.`);
    return;
  }
  if (command === "list") {
    console.log(renderAvailableEngines());
    return;
  }
  throw new Error("Unknown engine command. Use `gentlesmith engine status|configure|list|clear`.");
}

export async function configureEngineProfile(args: string[] = []): Promise<EngineProfile> {
  const options = parseConfigureArgs(args);
  const paths = resolveRuntimePaths();
  const existing = options.agent
    ? await loadEngineProfile(paths.engineProfileFile)
    : await loadOptionalEngineProfile(paths.engineProfileFile);
  if (options.agent && !existing) {
    throw new Error("No default engine profile is saved. Run `gentlesmith engine configure` first.");
  }

  const available = listCliGenerationEngines().filter((engine) => engine.available);
  if (available.length === 0) {
    throw new Error(
      "No supported generation engine was found. Offline scan, browse, inspect, render, and export remain available.",
    );
  }

  const explicitEngine = options.engine;
  if (explicitEngine && !isEngineId(explicitEngine)) {
    throw new Error(`Unknown engine: ${explicitEngine}.`);
  }
  const engine = explicitEngine as EngineId | undefined ?? (
    process.stdin.isTTY
      ? await select({
        message: "Which installed agent should Gentlesmith use?",
        choices: available.map((candidate) => ({
          name: `${candidate.label} (${candidate.id})`,
          value: candidate.id,
        })),
      })
      : undefined
  );
  if (!engine) throw new Error("Non-interactive configuration requires --engine.");
  if (!available.some((candidate) => candidate.id === engine)) {
    throw new Error(`${engine} is not installed or available on PATH.`);
  }

  const explicitPosture = options.posture;
  if (explicitPosture && !isEnginePosture(explicitPosture)) {
    throw new Error("--posture must be quality, balanced, economical, or custom.");
  }
  const posture = explicitPosture as EnginePosture | undefined ?? (
    process.stdin.isTTY
      ? await select({
        message: "How should Gentlesmith balance quality and cost?",
        default: "balanced",
        choices: [
          { name: "Balanced — recommended default", value: "balanced" },
          { name: "Best quality — complex assessments and migrations", value: "quality" },
          { name: "Economical — lower confidence, stronger review required", value: "economical" },
          { name: "Custom — you control the model and its tradeoffs", value: "custom" },
        ],
      })
      : undefined
  );
  if (!posture) throw new Error("Non-interactive configuration requires --posture.");

  const explicitModel = options.model?.trim();
  const model = explicitModel || (
    process.stdin.isTTY ? await chooseModel(engine) : undefined
  );
  if (!model) throw new Error("Non-interactive configuration requires --model.");

  console.log("Checking model access...");
  try {
    await probeGenerationEngine(createCliGenerationEngine(engine), { model });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not verify ${engine}/${model}: ${message}`);
  }
  console.log("✓ Model connection verified");

  await ensureRuntimeDirs(paths);
  const profile = options.agent
    ? setAgentEngineOverride(existing!, options.agent, { engine, model, posture })
    : createEngineProfile({ engine, model, posture, agents: existing?.agents });
  await saveEngineProfile(paths.engineProfileFile, profile);
  return profile;
}

async function chooseModel(engine: EngineId): Promise<string> {
  const discovered = await discoverCliModels(engine);
  if (discovered.length === 0) {
    return input({
      message: "Which model should power Gentlesmith's AI help?",
      validate: (value) => value.trim() ? true : "An explicit model is required.",
    });
  }
  const custom = "__custom_model__";
  const selected = await search<string>({
    message: "Which model should power Gentlesmith's AI help?",
    source: (term) => {
      const normalized = term?.trim().toLowerCase();
      const matches = normalized
        ? discovered.filter((model) => model.toLowerCase().includes(normalized))
        : discovered;
      return [
        ...matches.slice(0, 40).map((model) => ({ name: model, value: model })),
        { name: "Enter another model…", value: custom },
      ];
    },
  });
  if (selected !== custom) return selected;
  return input({
    message: "Model identifier:",
    validate: (value) => value.trim() ? true : "An explicit model is required.",
  });
}

export function renderEngineProfile(profile: EngineProfile | undefined): string {
  if (!profile) {
    return [
      "gentlesmith — assistant",
      "Not configured.",
      "",
      "Offline operations remain available.",
      "Configure assisted operations with:",
      "  gentlesmith engine configure",
    ].join("\n");
  }
  const lines = [
    "gentlesmith — assistant",
    `Engine:  ${profile.engine}`,
    `Model:   ${profile.model}`,
    `Mode:    ${profile.posture}`,
    `Risk:    ${profile.risk}`,
    profile.risk === "low-confidence"
      ? "Warning: proposals require stronger validation and must remain preview-only."
      : "Assisted operations remain review-first and preview-only.",
  ];
  if (profile.agents && Object.keys(profile.agents).length > 0) {
    const rows = ENGINE_PROFILE_AGENTS.map((agent) => {
      const override = profile.agents?.[agent];
      return {
        agent,
        engine: override?.engine ?? profile.engine,
        model: override?.model ?? profile.model,
        posture: override?.posture ?? profile.posture,
        isDefault: !override,
      };
    });
    const agentWidth = Math.max(...rows.map((row) => row.agent.length));
    const engineWidth = Math.max(...rows.map((row) => row.engine.length));
    const modelWidth = Math.max(...rows.map((row) => row.model.length));
    const postureWidth = Math.max(...rows.map((row) => row.posture.length));
    lines.push("", "Per-agent overrides:");
    for (const row of rows) {
      const level = row.isDefault ? `${row.posture.padEnd(postureWidth)}  (default)` : row.posture;
      lines.push(
        `  ${row.agent.padEnd(agentWidth)}  ${row.engine.padEnd(engineWidth)}  ${row.model.padEnd(modelWidth)}  ${level}`,
      );
    }
  }
  return lines.join("\n");
}

function renderAvailableEngines(): string {
  return [
    "gentlesmith — available engines",
    ...listCliGenerationEngines().map((engine) =>
      `${engine.available ? "✓" : "·"} ${engine.id.padEnd(8)} ${engine.label}`
    ),
  ].join("\n");
}

async function loadOptionalEngineProfile(path: string): Promise<EngineProfile | undefined> {
  // Default reconfiguration overwrites an unreadable profile (used by browse.ts recovery).
  try {
    return await loadEngineProfile(path);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Warning: ${message}\nThe saved profile will be replaced, including any per-agent overrides.`);
    return undefined;
  }
}

function parseAgentOption(args: string[], index: number): AgentId {
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`Missing value for --agent. Use one of: ${ENGINE_PROFILE_AGENTS.join(", ")}.`);
  }
  if (!isAgentId(value)) {
    throw new Error(`Unknown agent: ${value}. Use one of: ${ENGINE_PROFILE_AGENTS.join(", ")}.`);
  }
  return value;
}

function parseConfigureArgs(args: string[]): {
  agent?: AgentId;
  engine?: string;
  model?: string;
  posture?: string;
} {
  let agent: AgentId | undefined;
  let engine: string | undefined;
  let model: string | undefined;
  let posture: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--agent") {
      agent = parseAgentOption(args, i);
      i++;
    } else if (arg === "--engine" || arg === "--model" || arg === "--posture") {
      const next = args[i + 1];
      const value = next && !next.startsWith("-") ? next : undefined;
      if (value !== undefined) i++;
      if (arg === "--engine") engine = value;
      if (arg === "--model") model = value;
      if (arg === "--posture") posture = value;
    } else {
      throw new Error(
        `Unknown option: ${arg}. Usage: gentlesmith engine configure [--agent <id>] [--engine <engine>] [--model <model>] [--posture <posture>]`,
      );
    }
  }
  return { agent, engine, model, posture };
}

function parseClearArgs(args: string[]): { agent?: AgentId } {
  let agent: AgentId | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--agent") {
      agent = parseAgentOption(args, i);
      i++;
    } else {
      throw new Error(`Unknown option: ${arg}. Usage: gentlesmith engine clear [--agent <id>]`);
    }
  }
  return { agent };
}

function isEnginePosture(value: string): value is EnginePosture {
  return ENGINE_POSTURES.includes(value as EnginePosture);
}
