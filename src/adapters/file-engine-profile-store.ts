import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { AgentId } from "../domain/load-rules";
import {
  createEngineProfile,
  ENGINE_PROFILE_AGENTS,
  isAgentId,
  type AgentEngineOverride,
  type EnginePosture,
  type EngineProfile,
} from "../application/engine-profile";
import { ENGINE_IDS, type EngineId } from "../application/generation-engine";

export async function loadEngineProfile(path: string): Promise<EngineProfile | undefined> {
  if (!existsSync(path)) return undefined;
  const parsed = parseYaml(await readFile(path, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid engine profile at ${path}: expected an object.`);
  }
  const record = parsed as Record<string, unknown>;
  if (!isEngineId(record.engine)) throw new Error(`Invalid engine profile at ${path}: unknown engine.`);
  if (typeof record.model !== "string") throw new Error(`Invalid engine profile at ${path}: model is required.`);
  if (!isEnginePosture(record.posture)) {
    throw new Error(`Invalid engine profile at ${path}: posture must be quality, balanced, economical, or custom.`);
  }
  const agents = parseAgentOverrides(path, record.agents);
  return createEngineProfile({
    engine: record.engine,
    model: record.model,
    posture: record.posture,
    configuredAt: typeof record.configuredAt === "string" ? record.configuredAt : undefined,
    ...(agents ? { agents } : {}),
  });
}

export async function saveEngineProfile(path: string, profile: EngineProfile): Promise<void> {
  const normalized = createEngineProfile({
    engine: profile.engine,
    model: profile.model,
    posture: profile.posture,
    configuredAt: profile.configuredAt,
    agents: profile.agents,
  });
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stringifyYaml(normalized), "utf8");
}

export async function clearEngineProfile(path: string): Promise<void> {
  await rm(path, { force: true });
}

function parseAgentOverrides(
  path: string,
  raw: unknown,
): Partial<Record<AgentId, AgentEngineOverride>> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid engine profile at ${path}: agents must be a mapping.`);
  }
  const overrides: Partial<Record<AgentId, AgentEngineOverride>> = {};
  for (const [agent, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isAgentId(agent)) {
      throw new Error(
        `Invalid engine profile at ${path}: unknown agent ${agent} (use ${ENGINE_PROFILE_AGENTS.join(", ")}).`,
      );
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`Invalid engine profile at ${path}: agent ${agent} must be an object.`);
    }
    const entry = value as Record<string, unknown>;
    if (!isEngineId(entry.engine)) {
      throw new Error(`Invalid engine profile at ${path}: agent ${agent} has unknown engine.`);
    }
    if (typeof entry.model !== "string" || !entry.model.trim()) {
      throw new Error(`Invalid engine profile at ${path}: agent ${agent} requires a model.`);
    }
    if (!isEnginePosture(entry.posture)) {
      throw new Error(
        `Invalid engine profile at ${path}: agent ${agent} posture must be quality, balanced, economical, or custom.`,
      );
    }
    overrides[agent] = {
      engine: entry.engine,
      model: entry.model,
      posture: entry.posture,
    };
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

function isEnginePosture(value: unknown): value is EnginePosture {
  return value === "quality" || value === "balanced" || value === "economical" || value === "custom";
}

function isEngineId(value: unknown): value is EngineId {
  return typeof value === "string" && ENGINE_IDS.includes(value as EngineId);
}
