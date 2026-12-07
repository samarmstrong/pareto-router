# pareto-router

Zero-dependency, **reasoning-effort-aware Pareto router for agentic coding** with one shared core (`src/core/`) powering native harness adapters:

![Pareto Stack Router TUI Picker in Pi](./assets/pareto-picker.png)

- **Pi Extension** (`src/adapters/pi/`) — installable Pi package (`pi install`) with `/pareto` interactive TUI picker, `Ctrl+Shift+R`, `--pareto` flag, atomic `setModel` + `setThinkingLevel`, and automatic `after_provider_response` 429 cooldown failover.
- **MCP Server** (`src/adapters/mcp/`) — zero-dependency stdio MCP server exposing `pareto_route`, `pareto_inspect`, `pareto_park`, `pareto_unpark`, and `pareto_limits` for **T3 Code**, Claude Code, OpenCode, or Cursor.
- **Standalone CLI** (`src/adapters/cli/`) — terminal & JSON interface (`pareto-router`).
- **OpenCode Adapter** (`src/adapters/opencode/`) — helper & OpenCode plugin hook sharing the same core and cooldown state.
- **Agent Skill** (`skills/pareto-router/SKILL.md`) — teaches orchestrators (like T3 Code) how to pick `(provider, model, effort)` and fail over on limits.

---

## Why It Exists

Most model routers rely on chat Elo and per-token list price. Agentic coding behaves very differently:

1. **Long-horizon agentic coding score (`AgtCod`, 0–100):** Aggregates `Terminal-Bench 4.1`, `FrontierSWE v2`, `FrontierCode 2`, `DeepSWE`, `NL2Repo`, `CursorBench`, `SWE-Pro`, and `SWE-rebench` from [BenchLM](https://benchlm.ai/data) using **anchor-calibrated alignment** to remove selection bias between frontier-only and mid-tier benchmarks.
2. **Reasoning effort × verbosity sweeps:** Pulls [Epoch AI](https://epoch.ai/data/benchmark_data.zip) (`CC-BY 4.0`) empirical multi-effort sweeps (`cursorbench_external.csv` + `deepswe_external.csv`) to evaluate every `(model, effort)` tuple (`low` / `medium` / `high` / `xhigh` / `max`)—capturing real Pareto wins like `claude-opus-5-5 @ high` dominating `claude-sonnet-5-5 @ max` on all 3 axes.
3. **Pool-aware billing & cross-harness cooldowns:**
   - **Priority 1 (`opencode-go`):** `% of remaining monthly Go quota burned per task`, including live prompt-cache pricing, plan caps, UTC peak-hour multipliers, and optional `/usage` headroom.
   - **Priority 2 (`subs`):** Subsidized pools (e.g. Claude Code & Codex on the same tier in meta-harness mode; `anthropic` stays in `payg` inside Pi since Pi uses API keys).
   - **Priority 3 (`payg`):** True API pricing across Google Vertex, Anthropic API, OpenAI API, and OpenRouter.
   - **Shared `~/.pareto-router/limits.json`:** Model-scoped (e.g. Fable weekly cap) and provider-scoped (e.g. 5h session cap) cooldowns shared across all harnesses.
4. **Configurable 3-axis weights:** `performance / cost / time` (default `45 / 40 / 15`) with presets (`balanced`, `hard`, `fast`, `stretch`) and `--min-perf` pool escalation.

---

## Architecture

```text
src/
├── core/                  # 100% harness-agnostic, zero-dependency core
│   ├── types.ts           # ModelDescriptor, Candidate, Weights, PoolConfig
│   ├── config.ts          # ~/.pareto-router/config.json + project overrides
│   ├── zip.ts             # Zero-dep ZIP & CSV reader for Epoch AI
│   ├── data.ts            # Parallel cached fetcher (~/.pareto-router/cache/)
│   ├── limits.ts          # Cross-harness cooldowns (~/.pareto-router/limits.json)
│   └── engine.ts          # BenchLM aligner + Epoch effort curves + 3D Pareto ranker
└── adapters/
    ├── pi/index.ts        # Pi extension (TUI picker, /pareto, 429 auto-fallback)
    ├── cli/index.ts       # Standalone CLI (pareto-router)
    ├── mcp/index.ts       # Stdio MCP server (pareto-router-mcp)
    └── opencode/index.ts  # OpenCode plugin & model picker helper
skills/pareto-router/      # Skill for T3 Code / Pi / Claude Code
```

Zero runtime dependencies; works on **Node >= 20** via compiled `dist/` binaries (`npx`) and directly via Pi’s `jiti` loader.

---

## Usage

### 1. Pi Package

```bash
pi install npm:pareto-router
# or directly from GitHub:
pi install git:github.com/samarmstrong/pareto-router
```

Inside Pi:
- `/pareto` or `Ctrl+Shift+R` — interactive Pareto picker (`Tab`/`1-4` presets, `p` pools, `f` frontier-only, `Enter` switches model + thinking level)
- `/pareto hard` | `/pareto 60 20 20` | `/pareto --min-perf 82`
- `/pareto park fable 7d` | `/pareto park anthropic 5h` | `/pareto limits` | `/pareto unpark all`
- `/pareto inspect [model]`
- `pi --pareto balanced`

### 2. Standalone CLI

```bash
npx -y pareto-router                                 # Default 45/40/15 route
npx -y pareto-router --preset hard --min-perf 82
npx -y pareto-router compare --pool subs
npx -y pareto-router inspect gemini-4-neon
npx -y pareto-router park fable 7d
npx -y pareto-router limits
npx -y pareto-router --json
```

### 3. MCP Server (T3 Code, Claude Code, OpenCode, Cursor)

Register the stdio MCP server with zero cloning:

```json
{
  "mcpServers": {
    "pareto-router": {
      "command": "npx",
      "args": ["-y", "--package=pareto-router", "pareto-router-mcp"]
    }
  }
}
```

Tools exposed: `pareto_route`, `pareto_inspect`, `pareto_park`, `pareto_unpark`, `pareto_limits`.

---

## Development

```bash
npm install
npm run build   # Emit dist/ JS + .d.ts (for npx / Node 20+)
npm test        # Fast offline test suite (node --test)
```

---

## Data Licensing Note

- **Epoch AI (`benchmark_data.zip`):** `CC-BY 4.0` (commercial use permitted with attribution).
- **BenchLM (`benchlm.ai/data/*.json`):** `CC BY-NC 4.0` (free for personal/non-commercial use; commercial products require a BenchLM license or substituting commercial-licensed/first-party benchmarks).
