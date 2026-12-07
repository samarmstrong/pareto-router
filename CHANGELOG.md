# Changelog

## Unreleased

- **Deterministic cache-aware mid-session switching (`src/core/cache.ts`):** Prices prompt-cache misses (`contextTokens × (freshOrWrite - cacheRead)`) and cold prefill latency across `payg`, `opencode-go`, and `subscription` pools, while recognizing shared-cache model families (e.g. Anthropic Fable ↔ Opus) and warm `effort-shift` downgrades (`xhigh` → `low`) at zero cache penalty.
- **Decoupled task & correction classifier (`src/core/classifier.ts`):** Classifies incoming turns into `mechanical | standard | hard` plus `is_correction` via Pi-native classifiers (`ctx.modelRegistry.classify()` for Jev 1.14 / Gemini Decision 1 / GPT-6 Luna), direct System One REST (`TYPESAFE_API_KEY` / `OPENCODE_GO_API_KEY`), or a conservative heuristic fallback, gated by asymmetric confidence thresholds (`P(mechanical) >= 0.90`, error/correction auto-escalation to `hard`).
- **Shadow Mode & Telemetry (`src/core/telemetry.ts`):** Opt-in `/pareto mode shadow|effort-only|auto|off` and `/pareto report [days]` in Pi (plus `pareto-router report` CLI and `pareto_report` MCP tool), logging counterfactual savings, cache misses avoided, and next-turn correction rates to `~/.pareto-router/telemetry.jsonl`.

## 0.1.2 - 2026-12-07

- Rebalance default weights and the `balanced` preset from `40 / 40 / 20` to `60 / 25 / 15` (performance / cost / time): performance first, cost second, speed last.
- Raise the `hard` preset from `70 / 15 / 15` to `80 / 12 / 8`.
- Existing config files that already pin `weights` or `presets` are not changed.

## 0.1.1 - 2026-12-05

- Normalize `package.json` `bin` and `repository.url` fields (`npm pkg fix`).
- Read MCP server `serverInfo.version` dynamically from `package.json`.
- Switch release workflow to npm Trusted Publishing (OIDC + provenance, no `NPM_TOKEN`).

## 0.1.0 - 2026-12-02

- Initial shared TypeScript core (`BenchLM` anchor-aligned agentic coding scorer + `Epoch AI` empirical reasoning-effort curves + `OpenCode Go` live caps/peak multipliers + cross-harness 5h/7d cooldown store).
- Adapters: Pi extension (`/pareto`, interactive TUI picker, `Ctrl+Shift+R`, `--pareto`, `after_provider_response` auto-fallback), standalone CLI (`pareto-router`), stdio MCP server (`pareto-router-mcp`), OpenCode plugin adapter, and agent skill (`skills/pareto-router/SKILL.md`).
