import type { AgentLoadSpec } from "../load-rules";
import { ANTIGRAVITY_LOAD_SPEC } from "./antigravity";
import { CLAUDE_CODE_LOAD_SPEC } from "./claude-code";
import { CODEX_LOAD_SPEC } from "./codex";
import { OPENCODE_LOAD_SPEC } from "./opencode";

export const LOAD_SPECS: AgentLoadSpec[] = [CLAUDE_CODE_LOAD_SPEC, CODEX_LOAD_SPEC, OPENCODE_LOAD_SPEC, ANTIGRAVITY_LOAD_SPEC];
