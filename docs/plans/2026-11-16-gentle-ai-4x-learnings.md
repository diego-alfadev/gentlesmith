# What gentle-ai 4.2.0 teaches Gentlesmith

Status: research notes, 2026-11-16. Sources: local install (4.2.0, Homebrew), upstream source at tag v4.2.0, release notes through v4.5.0. Labels: [L] observed locally, [U] upstream source or release notes, [I] inferred.

## How ownership really works

- Ownership is per file, by marker pairs: `<!-- gentle-ai:<id> -->` … `<!-- /gentle-ai:<id> -->`. Matching is a plain substring search, unchanged from 2.1.6 to 4.2.0 [U].
- gentle-ai strips unpaired markers and removes duplicate pairs anywhere in the file [U]. **A literal gentle-ai marker string inside a Gentlesmith block can therefore be deleted or rewritten by the next gentle-ai sync.**
- The persona setting decides who owns the text before the first marker [U]:
  - `persona: custom`: gentle-ai writes no persona and leaves existing persona blocks in place.
  - otherwise: on Gemini, Qwen, Kilocode and Cursor everything before the first marker is replaced; on Claude Code the text before the first marker is deleted when it looks like the stock persona; on Codex and OpenCode the persona lives in its own `persona` section.
- `~/.gentle-ai/state.json` has no schema field and is a global stamp: `installed_binary_version` says 4.2.0 here while several instruction files still hold content from earlier syncs [L]. A version string does not prove what a file contains.
- The only versioned machine-readable surface is `gentle-ai review capabilities --contract gentle-ai.review-integration/v2` (package version, VCS revision, executable sha256). It versions the review protocol, not file ownership [L][U].

## Things Gentlesmith has wrong or missing today

| # | Finding | Evidence |
|---|---|---|
| 1 | `<!-- gentle-ai-overlay:gentlesmith -->` is not an upstream mechanism. It survives only because it does not match the `<!-- gentle-ai:` prefix. | No hit in v4.2.0 or v4.5.0 source [U]; `src/domain/managed-regions.ts:83` |
| 2 | Nothing prevents gentle-ai marker literals inside rendered artifacts. | Renderer has no such check [I] |
| 3 | Codex with an active persona is treated as whole-file owned, but since 4.0.0 the Codex persona lives inside a marker section. The rule is safe but stricter than needed. | Release notes 4.0.0 (#981) [U]; `local-manager-ownership-evidence.ts:272` |
| 4 | Codex `AGENTS.md` has an unmarked block ("Contextual Skill Loading") that neither tool owns; probably residue of a pre-marker persona. | Lines ~89–97 locally [L][I] |
| 5 | Surfaces gentle-ai manages that Gentlesmith does not model: Claude Code subagents and hooks, Codex `config.toml` keys (`model_instructions_file`, permissions profile) and `hooks.json`, OpenCode `opencode.json` agents with `default_agent` and its ownership sidecar, OpenCode plugins, shared skills under `~/.agents/skills`. | Per-agent table in the study [L][U] |

## Per-agent delivery (relevant to modelling targets)

| Agent | Instruction carrier | Notes |
|---|---|---|
| Claude Code | `~/.claude/CLAUDE.md`, sections | Orchestrator, routing and memory protocol are sections in the file. |
| Codex | `~/.codex/AGENTS.md`, sections | Plus `model_instructions_file` pointing at a whole unmarked file. |
| OpenCode | `~/.config/opencode/AGENTS.md` holds only memory protocol and persona | The orchestrator is delivered as the prompt of an agent in `opencode.json`, selected by `default_agent`. This is why a rules-file-only view of OpenCode is incomplete. |
| Gemini, Cursor, Qwen, Kilocode | whole-file or replace-before-first-marker strategies | Co-tenancy needs `persona: custom`. |
| Pi | `~/.pi/agent/APPEND_SYSTEM.md` | gentle-ai writes no prompt sections there; it only removes legacy ones. The `gentle-pi` package owns prompts, skills and the review relay. Not installed locally; upstream only [U]. |

## Worth copying, most valuable first

1. Gate on per-file evidence plus the persona setting, with the version as a necessary but not sufficient condition.
2. Never emit another manager's marker literals; reject them at render time.
3. Move the Gentlesmith marker out of the `gentle-ai` namespace, with a migration for existing files.
4. Backup manifest per mutation: `existed`, `mode`, `kind`, `checksum`, `created_by_version`, plus a list command.
5. Hash-ledger ownership for whole files: a file that differs from its recorded hash is preserved, never overwritten.
6. Ownership sidecars with `schema`, `version`, `state`, `previous_state`, so removal restores the user's previous value.
7. Drift detection by digest of embedded assets rather than by build identifier.
8. Report unowned residue explicitly and offer to absorb it.

## Not determined

- Internals of the `gentle-pi` package and real Pi files.
- Whether upstream states marker stability anywhere; the claim rests on code continuity.
- How gentle-ai merges foreign keys in `config.toml` and `hooks.json`.

## Which 4.x releases share the 4.2.0 ownership contract

From tag-to-tag source diffs of `internal/` (all eight 4.x tags inspected) [U]:

| Release | Same contract as 4.2.0? | Difference |
|---|---|---|
| 4.0.0 | No | No Cursor persona branch, different Pi persona, fewer state keys. |
| 4.1.0, 4.1.1 | Yes | — |
| 4.3.0, 4.3.1 | Yes | Adds a Copilot CLI agent with standard sections. |
| 4.4.0 | No | Gemini CLI guidance moves to `~/.gemini/gentle-ai/`, leaving one `gemini-cli-imports` block in `GEMINI.md`; Antigravity guidance becomes whole rule files outside any marker. |
| 4.5.0 | No | Everything in 4.4.0, plus Codex installs default to a small core in `AGENTS.md` and on-demand modules under `~/.codex/gentle-ai/orchestrator/` with an ownership ledger. |

The marker grammar and section matching are unchanged across all of 4.0.0–4.5.0. What changes is where owned bytes live, per agent. So version support should be decided per carrier, not globally: the Claude Code carrier is unaffected by the 4.4 and 4.5 moves, while Gemini and Codex need their own modelling.

### 5.1.0: admitted per file (2026-12-06)

`FILE_SCOPED_GENTLE_AI_VERSIONS` admits 5.1.0 (release commit `d64b1c1`) for two files only, from the v5.1.0 tag source [U]:

| File | Why it is admitted |
|---|---|
| `~/.claude/CLAUDE.md` | The claude adapter still writes it with markdown sections. The marker grammar and markdown section merge are unchanged since 4.3.1; the adapter diff is only the v4→v5 module path. |
| `~/AGENTS.md` | Its only 5.1.0 writer is the openclaw adapter (markdown sections, same grammar). Gentlesmith does not model that carrier, so the file is refused while `openclaw` is in `installed_agents`. |

Codex and Gemini/Antigravity stay refused. A destination that links to another file is admitted only when the linked file is the same admitted file.

Two side notes:

- The 4.4.0 and 4.5.0 release notes declare no breaking changes although owned content moved between files. Release notes are not a reliable ownership signal.
- The 4.5.0 Codex split (small always-loaded core plus on-demand modules) is the same progressive-disclosure direction the context-engineering review recommends, and it would cut most of the 100 KB currently loaded by Codex on this machine after an upgrade.

### 5.3.0: live upgrade and Antigravity audit (2026-12-11)

Observed live during `gentle-ai upgrade` (`5.1.0 → 5.3.0`) followed by `gentle-ai sync --agent antigravity` on macOS, audited before and after with `gentlesmith` (`scan`, `status`, `audit`, `guide --check`, `v1 preview`) and SHA-256 snapshots of `~/.gemini/` [L]:

1. **Zero-byte upgrade silently broke `v1 preview` on already-adopted targets.**
   - `managed_asset_digest` was identical between `5.1.0` and `5.3.0` (`sha256:c757216e...`), so `gentle-ai sync --agent antigravity` changed **0 bytes** across all 37 tracked files under `~/.gemini/` and left `~/.claude/CLAUDE.md` untouched [L].
   - After `installed_binary_version` moved to `5.3.0`, `gentlesmith status` and `gentlesmith guide --check` both kept reporting `claude` and `agents` as `managed-in-sync` with no warning, while `gentlesmith v1 preview --target claude --json` failed closed with the opaque conflict `"ownership preflight blocked: whole-file-intersection"` because `FILE_SCOPED_GENTLE_AI_VERSIONS` (`src/domain/gentle-ai-compatibility.ts:25-28`) pins `5.1.0` only [L].
   - This reproduces the exact P1.1 failure mode (`docs/plans/2026-11-15-phase-1-adoption-design.md`) on every upstream bump until exact version pins are replaced by contract/evidence checks and surfaced consistently in `status`, `guide --check`, and `v1 preview`.
2. **Antigravity 5.x delivery surface diverges from Gentlesmith's current model.**
   - `gentle-ai` 5.x delivers Antigravity rules as standalone `always_on` files under `~/.gemini/config/rules/gentle-ai-*.md`, subagents under `~/.gemini/config/agents/jd-*.md`, and Engram as a native plugin under `~/.gemini/config/plugins/gentle-ai-engram/` (`plugin.json`, `mcp_config.json`, `hooks.json`) [L].
   - Gentlesmith still points `targets/antigravity.yaml` and `bin/distribute.ts:1500` at `~/.gemini/GEMINI.md`, excludes Antigravity/Gemini from `gentlesmith audit` (which currently covers `claude-code`, `codex`, `opencode` only), and omits `~/.gemini/config/plugins/*/mcp_config.json` in `src/application/detect-capabilities.ts:70-86` (missing Engram MCP) [L].
3. **Host-client config isolation can half-load an Antigravity harness.**
   - T3 Code runs Antigravity against an isolated provider directory (`~/.t3/userdata/providers/antigravity/<hash>/config/`) that symlinked only `mcp_config.json` and `skills` to `~/.gemini/config/`, omitting `rules`, `agents`, and `plugins` [L].
   - Without those symlinks, Antigravity fell back to `~/.gemini/GEMINI.md`, whose Gemini CLI `@./gentle-ai/*.md` directives are not expanded by Antigravity (leaving literal `@./...` lines in the prompt and Engram/orchestrator rules absent). Symlinking `rules`, `agents`, and `plugins` restored full parity on restart [L].
4. **`gentle-ai` CLI automation friction observed during the upgrade.**
   - `gentle-ai sync --agent antigravity --dry-run` blocked on an interactive stdin prompt (`Update available: 5.1.0 → 5.3.0. Apply now? [Y/n]:`) even under `--dry-run` [L].
   - `--dry-run` reported `Prepare steps: 1, Apply steps: 12`, whereas the real `sync` short-circuited on the matching `managed_asset_digest` (`All managed assets are already up to date. No files changed.`) [L].
   - Single-agent `gentle-ai sync --agent antigravity` bumped the global `installed_binary_version` in `~/.gentle-ai/state.json` to `5.3.0`, causing `gentle-ai doctor` to mark all 6 installed agents as matching `5.3.0` [L].
   - `gentle-ai update --help` ran the update check instead of printing help, and `gentle-ai upgrade --help` exited with `Error: unsupported upgrade argument: "--help"` [L].
