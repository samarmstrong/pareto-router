#!/usr/bin/env node
/**
 * Standalone CLI adapter for pareto-router.
 * Shares 100% of scoring, caching, and cooldown state with Pi, MCP, and OpenCode adapters.
 */

import {
	type Candidate,
	EFFORT_ORDER,
	ensureGlobalConfig,
	formatRemaining,
	LimitStore,
	loadConfig,
	loadDatasets,
	ParetoEngine,
	serializeCandidate,
	type ThinkingLevel,
	type Weights,
} from "../../core/index.ts";

function parseWeights(raw: string): Weights {
	const parts = raw.split(",").map((s) => Number(s.trim()));
	if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n < 0) || parts[0] + parts[1] + parts[2] <= 0) {
		throw new Error(`Invalid --weights "${raw}". Expected e.g. 45,40,15`);
	}
	return { performance: parts[0], cost: parts[1], time: parts[2] };
}

function collapseByModel(list: Candidate[]): Candidate[] {
	const seen = new Set<string>();
	const out: Candidate[] = [];
	for (const c of list) {
		const k = `${c.model.provider}/${c.model.id}`;
		if (!seen.has(k)) {
			seen.add(k);
			out.push(c);
		}
	}
	return out;
}

function formatTable(ranked: Candidate[], limit: number, frontierOnly: boolean, collapse: boolean): string {
	let rows = frontierOnly ? ranked.filter((c) => c.paretoOptimal) : ranked;
	if (collapse) rows = collapseByModel(rows);
	rows = rows.slice(0, limit);
	if (rows.length === 0) return "  (no matching candidates)";

	const hdr = `${"#".padStart(2)} P ${"Provider/Model".padEnd(32)} ${"Effort".padEnd(7)} ${"Src".padEnd(4)} ${"Score".padStart(5)} ${"AgtCod".padStart(6)} ${"Cost".padStart(22)} ${"Speed".padStart(8)} ${"Time".padStart(6)} ${"[P/C/T]".padStart(11)}`;
	const lines = [hdr, "-".repeat(hdr.length)];
	rows.forEach((c, idx) => {
		const star = c.paretoOptimal ? "★" : " ";
		const src = c.effortSource.startsWith("epoch:") ? "epch" : c.effortSource === "default" ? "dflt" : "~est";
		const sp = c.tps ? `${Math.round(c.tps)} t/s` : "~est";
		const pct = `${String(Math.round(c.normPerf * 100)).padStart(2)}/${String(Math.round(c.normCost * 100)).padStart(2)}/${String(Math.round(c.normTime * 100)).padStart(2)}`;
		const label = `${c.model.provider}/${c.model.id}`.slice(0, 32);
		lines.push(
			`${String(idx + 1).padStart(2)} ${star} ${label.padEnd(32)} ${c.effort.padEnd(7)} ${src.padEnd(4)} ${c.compositeScore.toFixed(1).padStart(5)} ${c.perfScore.toFixed(1).padStart(6)} ${c.costLabel.padStart(22)} ${sp.padStart(8)} ${(Math.round(c.estTimeSec) + "s").padStart(6)} ${pct.padStart(11)}`,
		);
	});
	return lines.join("\n");
}

function printHelp(): void {
	console.log(`pareto-router — Agentic-coding Pareto stack router (BenchLM + Epoch AI + OpenCode Go)

Usage:
  pareto-router [route] [options]
  pareto-router compare [--pool NAME] [--min-perf N]
  pareto-router inspect <model>
  pareto-router park <model|provider> [duration=5h]
  pareto-router unpark [target|all]
  pareto-router limits
  pareto-router config

Options:
  --preset <name>       Preset from config (balanced, hard, fast, stretch)
  --weights <p,c,t>     Custom weights (e.g. 60,20,20)
  --pool <name|all>     Pool name (opencode-go, subs, payg, or all)
  --min-perf <score>    Minimum agentic coding score (auto-escalates pool)
  --effort <list>       Filter effort level(s), e.g. high,xhigh
  --frontier            Strict Pareto frontier only
  --collapse-efforts    Show top effort per model
  --utc <iso>           Simulate UTC timestamp (for OpenCode Go peak multipliers)
  --limit <n>           Max rows to show (default 15)
  --json                Emit machine-readable JSON
  --refresh             Force refresh cached datasets`);
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	if (argv.includes("-h") || argv.includes("--help")) {
		printHelp();
		return;
	}

	const cmds = new Set(["route", "compare", "inspect", "park", "unpark", "limits", "config"]);
	const cmd = argv[0] && cmds.has(argv[0]) ? argv[0] : "route";
	const rest = argv[0] && cmds.has(argv[0]) ? argv.slice(1) : argv;

	const cfg = loadConfig({ cwd: process.cwd(), mode: "meta" });
	const limitStore = new LimitStore();

	if (cmd === "config") {
		const path = ensureGlobalConfig("meta");
		console.log(`Config ready at: ${path}`);
		return;
	}

	if (cmd === "limits") {
		console.log(limitStore.formatReport());
		return;
	}

	if (cmd === "unpark") {
		const target = rest[0] ?? "all";
		const n = limitStore.unpark(target);
		console.log(n > 0 ? `Cleared ${n} cooldown(s).` : `No active cooldown matching "${target}".`);
		return;
	}

	// Parse flags
	let preset: string | undefined;
	let weights: Weights | undefined;
	let pool: string | undefined;
	let minPerf: number | undefined;
	let efforts: ThinkingLevel[] | undefined;
	let frontierOnly = false;
	let collapse = false;
	let utcStr: string | undefined;
	let limit = 15;
	let asJson = false;
	let refresh = false;
	const positionals: string[] = [];

	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--preset" && rest[i + 1]) preset = rest[++i];
		else if (a === "--weights" && rest[i + 1]) weights = parseWeights(rest[++i]);
		else if (a === "--pool" && rest[i + 1]) pool = rest[++i];
		else if ((a === "--min-perf" || a === "--min") && rest[i + 1]) minPerf = Number(rest[++i]);
		else if (a === "--effort" && rest[i + 1]) {
			efforts = rest[++i]
				.split(",")
				.map((x) => x.trim().toLowerCase())
				.filter((x): x is ThinkingLevel => (EFFORT_ORDER as readonly string[]).includes(x));
		} else if (a === "--frontier" || a === "--frontier-only") frontierOnly = true;
		else if (a === "--collapse-efforts") collapse = true;
		else if (a === "--utc" && rest[i + 1]) utcStr = rest[++i];
		else if (a === "--limit" && rest[i + 1]) limit = Number(rest[++i]) || 15;
		else if (a === "--json") asJson = true;
		else if (a === "--refresh") refresh = true;
		else positionals.push(a);
	}

	if (cmd === "park") {
		const target = positionals[0];
		const duration = positionals[1] ?? "5h";
		if (!target) {
			throw new Error("Usage: pareto-router park <model|provider> [duration=5h]");
		}
		const entry = limitStore.parkByQuery(target, duration);
		console.log(`Parked [${entry.scope}] ${entry.key} for ${formatRemaining(entry.untilMs)}`);
		return;
	}

	const ds = await loadDatasets({ refresh });
	const engine = new ParetoEngine(ds, cfg);
	const catalog = engine.buildStandaloneCatalog();
	const nowUtc = utcStr ? new Date(utcStr.includes("T") ? utcStr : `${utcStr.replace(" ", "T")}Z`) : new Date();

	if (cmd === "inspect") {
		const q = positionals.join(" ").trim();
		if (!q) throw new Error("Usage: pareto-router inspect <model>");
		console.log(engine.formatInspect(q));
		return;
	}

	if (cmd === "compare") {
		const targetPool = pool ?? cfg.pools[0]?.name ?? "opencode-go";
		console.log(`Preset comparison on pool '${targetPool}' | UTC: ${nowUtc.toISOString().slice(0, 16).replace("T", " ")}\n`);
		const hdr = `${"Preset".padEnd(10)} ${"Weights".padEnd(11)} ${"#1 Pick".padEnd(32)} ${"#2 Pick".padEnd(32)} ${"#3 Pick".padEnd(32)}`;
		console.log(hdr);
		console.log("-".repeat(hdr.length));
		for (const [name, w] of Object.entries(cfg.presets)) {
			const res = engine.route(catalog, {
				weights: w,
				poolFilter: targetPool,
				minPerf: minPerf ?? cfg.defaultMinPerf ?? undefined,
				efforts,
				frontierOnly,
				nowUtc,
				limitStore,
			});
			const list = (res.poolRankings.get(targetPool) ?? []).filter((c) => !frontierOnly || c.paretoOptimal);
			const picks = list.slice(0, 3).map((c) => `${c.model.id}@${c.effort} (${c.compositeScore.toFixed(0)})`);
			while (picks.length < 3) picks.push("-");
			console.log(
				`${name.padEnd(10)} ${`${w.performance}/${w.cost}/${w.time}`.padEnd(11)} ${picks[0].padEnd(32)} ${picks[1].padEnd(32)} ${picks[2].padEnd(32)}`,
			);
		}
		return;
	}

	// route
	const activeWeights =
		weights ?? (preset ? cfg.presets[preset] : undefined) ?? cfg.weights;
	if (!activeWeights) {
		throw new Error(`Unknown preset "${preset}". Available: ${Object.keys(cfg.presets).join(", ")}`);
	}
	const wLabel = preset ? `preset:${preset}` : weights ? "custom" : "default";
	const effMinPerf = minPerf ?? cfg.defaultMinPerf ?? undefined;

	const res = engine.route(catalog, {
		weights: activeWeights,
		poolFilter: pool,
		minPerf: effMinPerf,
		efforts,
		frontierOnly,
		nowUtc,
		limitStore,
	});

	if (pool === "all") {
		if (asJson) {
			const poolsObj: Record<string, unknown[]> = {};
			for (const [pname, list] of res.poolRankings.entries()) {
				poolsObj[pname] = (collapse ? collapseByModel(list) : list)
					.slice(0, limit)
					.map(serializeCandidate);
			}
			console.log(
				JSON.stringify(
					{
						weights: activeWeights,
						utc: nowUtc.toISOString(),
						benchlmGeneratedAt: engine.benchlm.generatedAt,
						parkedCount: res.parkedModels.length,
						pools: poolsObj,
					},
					null,
					2,
				),
			);
			return;
		}
		console.log(
			`Weights: ${activeWeights.performance}/${activeWeights.cost}/${activeWeights.time} (${wLabel}) | BenchLM: ${engine.benchlm.generatedAt.slice(0, 10)} + Epoch AI | Parked: ${res.parkedModels.length}`,
		);
		for (const p of res.activePools) {
			console.log(`\n=== Pool: ${p.name} (priority ${p.priority}, ${p.costMode}) ===`);
			console.log(formatTable(res.poolRankings.get(p.name) ?? [], limit, frontierOnly, collapse));
		}
		return;
	}

	if (!res.selected || !res.chosenPool) {
		throw new Error("No eligible (model, effort) found across enabled pools.");
	}

	const ranked = res.poolRankings.get(res.chosenPool) ?? [];
	if (asJson) {
		console.log(
			JSON.stringify(
				{
					selected: serializeCandidate(res.selected),
					weights: { ...activeWeights, source: wLabel },
					utc: nowUtc.toISOString(),
					benchlmGeneratedAt: engine.benchlm.generatedAt,
					skippedPools: res.skippedPools,
					parkedCount: res.parkedModels.length,
					candidates: (collapse ? collapseByModel(ranked) : ranked)
						.slice(0, limit)
						.map(serializeCandidate),
				},
				null,
				2,
			),
		);
		return;
	}

	console.log(
		`Weights: ${activeWeights.performance}/${activeWeights.cost}/${activeWeights.time} (${wLabel}) | BenchLM: ${engine.benchlm.generatedAt.slice(0, 10)} + Epoch AI | Parked: ${res.parkedModels.length}`,
	);
	for (const s of res.skippedPools) {
		console.log(`Skipped pool '${s.pool}': ${s.reason}`);
	}
	const w = res.selected;
	console.log(
		`\n>>> SELECTED: [${w.pool}] ${w.model.provider}/${w.model.id} @ effort=${w.effort}  (score=${w.compositeScore.toFixed(1)}, AgtCod=${w.perfScore.toFixed(1)}, ${w.costLabel}, ~${Math.round(w.estTimeSec)}s)\n`,
	);
	console.log(`Pool '${res.chosenPool}' rankings (★ = Pareto frontier):`);
	console.log(formatTable(ranked, limit, frontierOnly, collapse));
}

main().catch((err) => {
	console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
