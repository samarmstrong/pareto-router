---
name: pareto-router
description: Route coding tasks to the Pareto-optimal (provider, model, reasoning effort) across OpenCode Go, Claude Code, Codex, and PAYG APIs using live BenchLM + Epoch AI effort curves and shared 5h/7d cooldown state. Use when choosing a model/effort for a task, delegating subtasks in T3 Code, checking rate-limit cooldowns, or inspecting model benchmarks.
---

# Pareto Router Skill

Use `pareto-router` (via MCP tools if mounted, or via CLI) whenever you need to pick the best `(provider, model, reasoning effort)` for an agentic coding task given quality/cost/speed tradeoffs and active rate limits.

## Choosing a Target (T3 Code / Orchestrators / CLI)

Prefer the MCP tool `pareto_route` when available; otherwise run the CLI with `--json`:

```bash
npx -y pareto-router route --preset balanced --json
npx -y pareto-router route --preset hard --min-perf 82 --json
npx -y pareto-router route --weights 60,20,20 --pool subs --json
```

Presets (Performance / Cost / Time):
- `balanced`: `45 / 40 / 15` — everyday coding
- `hard`: `70 / 15 / 15` — complex multi-file refactors, architecture, debugging
- `fast`: `35 / 15 / 50` — tight iteration loops
- `stretch`: `30 / 60 / 10` — preserve quota / minimize spend

Pool priority waterfall:
1. `opencode-go` — OpenCode Go subscription (quota % burn + live UTC peak multipliers)
2. `subs` — Claude Code & Codex subscriptions competing head-to-head
3. `payg` — Direct API pricing (Google Vertex, Anthropic API, OpenAI API, OpenRouter)

## Recording Rate Limits & Cooldowns

Cooldowns live in `~/.pareto-router/limits.json` and are shared across Pi, CLI, MCP, OpenCode, and T3 Code:

```bash
# Model-specific weekly cap (e.g. Fable)
npx -y pareto-router park fable 7d

# Provider 5-hour session cap (auto-fails over to next sub in the same tier)
npx -y pareto-router park claude-code 5h
npx -y pareto-router park codex 5h

# Inspect active cooldowns or clear them
npx -y pareto-router limits
npx -y pareto-router unpark all
```

## Mapping to T3 Code `delegate_task`

1. Call `pareto_route` (or CLI `--json`) to get `{ provider, modelId, effort }`.
2. Match `provider` and `modelId` against `orchestrator_capabilities`.
3. Pass `effort` in `target.options` (e.g. `{ effort: "high" }`).
4. If a delegated run hits a rate limit, call `pareto_park` and re-route to get the next Pareto candidate.
