# Plan: frictionless `gentle-ai` updates and Antigravity parity

Status: approved scope (2026-12-12). Grounded in the live `gentle-ai` `5.1.0 → 5.3.0` upgrade and `gentle-ai sync --agent antigravity` audit recorded in `docs/plans/2026-11-16-gentle-ai-4x-learnings.md` and `docs/research/agent-load-rules-2026-12.md`. Advances `ROADMAP.md` (P1 open item: replacing exact `gentle-ai` version allowlists) and `docs/product/vision.md` (Pillar A Advisor + Vaccination principle).

## Confirmed decisions (2026-12-12)

1. **Parallel wave 1:** Execute **Track A (`U1 + U2`)** and **Track B (`U4`)** in parallel; defer **U3** to wave 2 right after wave 1 lands.
2. **Where U3 lives:** Integrate the pre/post `gentle-ai` update explanation inside `gentlesmith audit` (no extra top-level CLI subcommand).
3. **Antigravity U4 ceiling:** Read-only diagnostics only (`scan` + `audit`); keep Antigravity `~/.gemini/config/rules/` writes out of scope for this iteration.

## Outcome

When a user upgrades or syncs `gentle-ai`, Gentlesmith should make the transition **frictionless and clearly explained**:

1. **No silent breakage on compatible releases:** a `gentle-ai` upgrade that does not alter a carrier's ownership contract must not dead-end `v1 preview` with an opaque internal conflict.
2. **Consistent, plain-language diagnostics:** `status`, `guide --check`, and `v1 preview` must agree on whether a target is writable, explain *why* if blocked, and print the exact next command.
3. **Clear before/after update audit:** users can inspect what a `gentle-ai` upgrade/sync actually changed (binary version, `managed_asset_digest`, files touched, target ownership impact) without manually hashing directories.
4. **Full Antigravity 5.x visibility:** `scan`, capability detection, and `gentlesmith audit` model Antigravity's real `~/.gemini/config/` layout (rules, agents, plugins, plugin MCPs, and host-client config relocation such as T3 Code).

## Problems observed in the 2026-12-11 live audit

| # | Problem | Evidence on `HEAD` (`324656e`) | User impact |
|---|---|---|---|
| 1 | **Version pin breaks on every upstream release** | `src/domain/gentle-ai-compatibility.ts:5,25-28` pins `SUPPORTED_GENTLE_AI_VERSIONS` (`<=4.3.1`) and `FILE_SCOPED_GENTLE_AI_VERSIONS` (`5.1.0` only). | Upgrading `gentle-ai` `5.1.0 → 5.3.0` (0 bytes changed on disk, identical `managed_asset_digest`) immediately blocked `v1 preview --target claude`. |
| 2 | **Diagnostic split + opaque conflict message** | `status` and `guide --check` reported `claude` and `agents` as `managed-in-sync`; `v1 preview --json` returned only `"ownership preflight blocked: whole-file-intersection"`. | Users see green status, then hit an unexplained wall when previewing a profile edit, with no mention of `gentle-ai 5.3.0` or recovery steps. |
| 3 | **No update-transition explanation** | No read-only command summarizes pre/post `gentle-ai` upgrade/sync deltas (`state.json`, digest, modified files, ownership impact). | Users cannot tell whether an upgrade touched their instruction files or why Gentlesmith changed behavior afterward. |
| 4 | **Antigravity carrier & capability drift** | `targets/antigravity.yaml` and `bin/distribute.ts:1500` target `~/.gemini/GEMINI.md`; `src/application/detect-capabilities.ts:70-86` misses `~/.gemini/config/plugins/*/mcp_config.json`; `gentlesmith audit` covers only `claude-code`, `codex`, `opencode`. | Antigravity rules (`~/.gemini/config/rules/`), subagents (`agents/`), Engram plugin MCP/hooks (`plugins/gentle-ai-engram/`), and partial host-client symlinks (T3 Code) are invisible to Gentlesmith. |
| 5 | **Upstream `gentle-ai` CLI automation hazards** | `gentle-ai sync --dry-run` blocks on stdin when an update exists; `--dry-run` step counts disagree with digest short-circuit; single-agent sync bumps global `installed_binary_version`; `update --help` / `upgrade --help` do not print help. | Any Gentlesmith wrapper or guidance that invokes or reads `gentle-ai` must defend against non-TTY hangs and never trust `installed_binary_version` as per-file proof. |

## Work units

### U1 — Consistent compatibility surfacing & human-readable preflight blocks

Make `status`, `guide --check`, and `v1 preview` tell the same story when `gentle-ai` ownership preflight blocks writes.

- **Changes:**
  - Include compatibility / write-eligibility warnings in `status` and `guide --check` even when a target's Gentlesmith region is currently byte-identical (`managed-in-sync`), distinguishing *observed region sync* from *write preflight readiness*.
  - Enrich `v1 preview` conflict payloads (text and `--json`) with structured reason fields alongside the existing conflict code: detected `gentle-ai` version, affected carrier path, why ownership degraded to whole-file, and the exact next action.
- **Primary files:** `src/adapters/local-manager-ownership-evidence.ts`, `bin/distribute.ts` (`status`, `v1 preview`), `bin/guide.ts`.
- **Acceptance:**
  - When `gentle-ai` is an unverified version, `status`, `guide --check`, and `v1 preview` all report the exact version and reason instead of contradictory `managed-in-sync` vs. bare `whole-file-intersection`.

### U2 — Contract-driven `gentle-ai` admission (replace static version pins)

Finish the `ROADMAP.md` P1 item and `docs/plans/2026-11-15-phase-1-adoption-design.md` P1.1 recommendation so compatible `gentle-ai` patch/minor releases work without waiting for a Gentlesmith release.

- **Changes:**
  - Evaluate ownership per carrier file using **observed file + state evidence** instead of rejecting any unlisted `version` string:
    1. Known `state.json` fields (`persona`, `installed_agents`, `managed_asset_digest`) parse cleanly.
    2. Carrier file contains well-formed `<!-- gentle-ai:<id> -->` / `<!-- /gentle-ai:<id> -->` blocks matching the verified marker grammar (no unpaired or nested markers) and no conflicting whole-file ownership rule (e.g. `persona !== "custom"` on replace-before-marker carriers, or unmodeled writers such as `openclaw` on `~/AGENTS.md`).
    3. Record the observed contract fingerprint (`version`, `managed_asset_digest`, carrier marker structure) in preview/receipt evidence; fail closed whenever the marker grammar, persona policy, or carrier layout is unknown or malformed.
  - Keep an explicit, hash-bound `--ownership-override` escape hatch for genuinely new upstream layouts so users are never dead-ended while waiting for carrier modeling.
  - Retain `SUPPORTED_GENTLE_AI_VERSIONS` / `FILE_SCOPED_GENTLE_AI_VERSIONS` only as fixture-tested baselines, not as the sole write gate for unchanged contracts.
- **Primary files:** `src/domain/gentle-ai-compatibility.ts`, `src/adapters/local-manager-ownership-evidence.ts`, `src/domain/ownership.ts`, `bin/distribute.ts`.
- **Acceptance:**
  - On a machine upgraded from `gentle-ai 5.1.0` to `5.3.0` with an unchanged `CLAUDE.md` marker contract, `v1 preview --target claude` succeeds with `conflicts: []` and produces a valid `previewHash`.
  - On a file with malformed markers, an active non-`custom` persona on a whole-file carrier, or an unmodeled writer (`openclaw` on `~/AGENTS.md`), preflight still fails closed with a clear explanation.

### U3 — Explained `gentle-ai` update audit (read-only pre/post view)

Give users a single, understandable explanation of what a `gentle-ai` upgrade/sync changed and what (if anything) they need to do next in Gentlesmith.

- **Changes:**
  - Add a read-only update-audit view (either as a focused `gentlesmith audit --updates` / `gentlesmith guide --check` section or a dedicated snapshot/diff helper under `src/application/`) that:
    - Reads `~/.gentle-ai/state.json` (`installed_binary_version`, `managed_asset_digest`, `last_synced_at`, `persona`, `installed_agents`) and compares against the last recorded Gentlesmith observation in `~/.gentlesmith/`.
    - Reports in plain language: (a) what version and asset digest changed, (b) which managed target files actually changed bytes vs. stayed untouched, (c) whether each Gentlesmith target remains `managed-in-sync` and write-ready, and (d) any external drift or required re-preview.
    - Explicitly warns about `gentle-ai` single-agent sync skew (`installed_binary_version` bumped globally does not guarantee every agent's files were re-synced).
  - Document the defensive invocation contract if Gentlesmith ever shells out to `gentle-ai` (never assume `--dry-run` is non-interactive when an update exists; always close/guard stdin and handle non-TTY output).
- **Primary files:** `bin/discovery.ts`, `src/application/audit.ts`, `src/domain/gentle-ai-compatibility.ts`, `README.md`.
- **Acceptance:**
  - Running the audit after a zero-byte `gentle-ai` upgrade (`5.1.0 → 5.3.0`) explicitly reports: binary bumped, `managed_asset_digest` unchanged, 0 target files modified, and exact write-readiness per target.
  - Running it after an upgrade that modifies a gentle-ai block inside `CLAUDE.md` reports the exact affected target and confirms whether Gentlesmith's own region is intact.

### U4 — Antigravity 5.x carrier, plugin MCP discovery, and `gentlesmith audit` coverage

Bring Antigravity up to parity with Claude Code, Codex, and OpenCode in discovery and Pillar A (`gentlesmith audit`).

- **Changes:**
  - **Capability detection (`src/application/detect-capabilities.ts`):** scan `~/.gemini/config/plugins/*/mcp_config.json` (respecting `disabled: true` in `plugin.json` and `config.json` plugin overrides) and workspace `.agents/plugins/*/mcp_config.json` so plugin-delivered MCPs like `gentle-ai-engram` are detected.
  - **Audit load rules (`src/application/audit.ts` + load-rule catalog):** add an `antigravity` agent definition covering:
    - Global rules (`~/.gemini/config/rules/*.md`, `trigger: always_on` vs. `model_decision`), subagents (`~/.gemini/config/agents/*.md`), plugins (`~/.gemini/config/plugins/*/` including `hooks.json` and `mcp_config.json`), skills (`~/.gemini/config/skills/*/SKILL.md`), and workspace `.agents/` / `AGENTS.md` / `GEMINI.md`.
    - Specific diagnostic findings:
      1. Unexpanded Gemini CLI `@./...` import directives inside `~/.gemini/GEMINI.md` (which Antigravity does not expand).
      2. Host-client config relocation mismatch (e.g. detecting when an active T3 Code Antigravity provider directory symlinks `skills` / `mcp_config.json` to `~/.gemini/config/` but omits `rules`, `agents`, or `plugins`).
  - **Target alignment (`targets/antigravity.yaml`, `bin/distribute.ts`):** distinguish legacy Gemini CLI (`~/.gemini/GEMINI.md`) from Antigravity 5.x rule-directory delivery (`~/.gemini/config/rules/`); keep Antigravity rule-directory writes review-only until per-file managed-rule transactions are modeled, rather than pointing at `~/.gemini/GEMINI.md`.
- **Primary files:** `src/application/detect-capabilities.ts`, `src/application/audit.ts`, `bin/discovery.ts`, `targets/antigravity.yaml`, `bin/distribute.ts`.
- **Acceptance:**
  - `gentlesmith audit --agent antigravity` lists loaded rules, agents, plugins, MCPs (including `engram` from `gentle-ai-engram` and `context7`), skills, token estimates, and flags unexpanded `@./...` imports in `~/.gemini/GEMINI.md` or missing host-client symlinks.
  - `gentlesmith scan` detects `engram` MCP under Antigravity/Gemini.

## Suggested delivery order

1. **U1** (smallest, immediate UX relief — eliminates silent `managed-in-sync` vs. opaque `whole-file-intersection` contradiction).
2. **U2** (eliminates recurring breakage on every `gentle-ai` patch/minor release).
3. **U4** (brings Antigravity into `audit` and capability detection, using the verified 2026-12-11 load rules).
4. **U3** (adds the pre/post update explanation narrative on top of U1+U2+U4).

## Non-goals

- Automatically running `gentle-ai upgrade` or `gentle-ai sync` without explicit user confirmation.
- Mutating host-client internal directories (such as T3 Code's `~/.t3/userdata/providers/...`) automatically; Gentlesmith diagnoses partial symlinks and recommends the fix.
- Supporting write/apply transactions for Antigravity multi-file `rules/` before per-file ownership ledgers are designed (keep review-only until then).
