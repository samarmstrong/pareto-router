#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server for pareto-router.
 * Lets T3 Code, Claude Code, OpenCode, Cursor, or any MCP host query the exact
 * same shared Pareto engine and cross-harness cooldown store.
 */

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import {
	classifyTask,
	EFFORT_ORDER,
	formatRemaining,
	LimitStore,
	loadConfig,
	loadDatasets,
	ParetoEngine,
	resolveAutoRouteDirective,
	serializeCandidate,
	type SessionContext,
	type TaskClassification,
	TelemetryStore,
	type ThinkingLevel,
	type Weights,
} from "../../core/index.ts";

function readPackageVersion(): string {
	try {
		const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf-8");
		return String(JSON.parse(raw).version ?? "0.0.0");
	} catch {
		return "0.0.0";
	}
}

const SERVER_INFO = {
	name: "pareto-router",
	version: readPackageVersion(),
};

const TOOLS = [
	{
		name: "pareto_route",
		description:
			"Select the optimal (provider, model, reasoning effort) along the agentic-coding Pareto frontier using BenchLM + Epoch AI effort curves + OpenCode Go live caps and active 5h/7d cooldowns.",
		inputSchema: {
			type: "object",
			properties: {
				preset: {
					type: "string",
					enum: ["balanced", "hard", "fast", "stretch"],
					description: "Named weight preset (default: balanced 60/25/15)",
				},
				weights: {
					type: "object",
					properties: {
						performance: { type: "number" },
						cost: { type: "number" },
						time: { type: "number" },
					},
					description: "Custom 3-axis weights overriding preset",
				},
				pool: {
					type: "string",
					description: "Restrict to a pool (opencode-go, subs, payg, or all). Omit for priority waterfall.",
				},
				minPerf: {
					type: "number",
					description: "Minimum agentic coding score (0..100); escalates to next pool if unmet",
				},
				efforts: {
					type: "array",
					items: { type: "string", enum: [...EFFORT_ORDER] },
					description: "Optional whitelist of reasoning effort levels",
				},
				frontierOnly: {
					type: "boolean",
					description: "Restrict results to strictly Pareto-optimal candidates",
				},
				prompt: {
					type: "string",
					description: "Optional user prompt text to auto-classify (mechanical/standard/hard) via Jev/System One or conservative heuristic",
				},
				contextTokens: {
					type: "number",
					description: "Warm conversation context tokens (enables deterministic cache-miss math when currentProvider & currentModelId are set)",
				},
				currentProvider: {
					type: "string",
					description: "Currently warm provider ID for cache-aware switching (e.g. anthropic)",
				},
				currentModelId: {
					type: "string",
					description: "Currently warm model ID for cache-aware switching (e.g. claude-opus-5-5)",
				},
				currentEffort: {
					type: "string",
					enum: [...EFFORT_ORDER],
					description: "Current reasoning effort level on the warm model",
				},
				previousTurnHadError: {
					type: "boolean",
					description: "If true, escalates to hard preset and avoids downgrading",
				},
				limit: {
					type: "number",
					description: "Max ranked alternatives to include (default 8)",
				},
				refresh: {
					type: "boolean",
					description: "Force refresh cached BenchLM/Epoch/Go data",
				},
			},
		},
	},
	{
		name: "pareto_inspect",
		description:
			"Inspect a model's long-horizon agentic coding benchmarks and empirical Epoch AI reasoning-effort curve.",
		inputSchema: {
			type: "object",
			properties: {
				model: { type: "string", description: "Model ID or BenchLM slug (e.g. claude-opus-5-5, gemini-4-neon)" },
			},
			required: ["model"],
		},
	},
	{
		name: "pareto_park",
		description:
			"Park a model (e.g. weekly Fable limit) or provider (e.g. 5h Claude/Codex limit) on cooldown in the shared limits store so all harnesses skip it until reset.",
		inputSchema: {
			type: "object",
			properties: {
				target: { type: "string", description: "Model ID, provider/model, or provider (e.g. fable, claude-code, codex, anthropic)" },
				duration: { type: "string", description: "Cooldown duration such as 30m, 5h, 7d (default: 5h)" },
			},
			required: ["target"],
		},
	},
	{
		name: "pareto_unpark",
		description: "Clear one or all active cooldowns from the shared limits store.",
		inputSchema: {
			type: "object",
			properties: {
				target: { type: "string", description: "Model/provider substring, or 'all' (default: all)" },
			},
		},
	},
	{
		name: "pareto_limits",
		description: "Show all active cooldowns and latest observed 5h/7d provider rate-limit headers.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "pareto_report",
		description: "Show Shadow Mode & Auto-Route telemetry summary (task class distribution, cache misses avoided, counterfactual savings, and implicit correction rates).",
		inputSchema: {
			type: "object",
			properties: {
				sinceDays: { type: "number", description: "Optional rolling window in days (e.g. 7)" },
			},
		},
	},
];

let cachedEngine: ParetoEngine | null = null;
const limitStore = new LimitStore();
const telemetryStore = new TelemetryStore();

async function getEngine(refresh = false): Promise<ParetoEngine> {
	const cfg = loadConfig({ mode: "meta" });
	if (cachedEngine && !refresh) return cachedEngine;
	const ds = await loadDatasets({ refresh });
	cachedEngine = new ParetoEngine(ds, cfg);
	return cachedEngine;
}

async function handleToolCall(name: string, args: Record<string, any> = {}) {
	if (name === "pareto_limits") {
		limitStore.reload();
		return {
			content: [{ type: "text", text: limitStore.formatReport() }],
		};
	}

	if (name === "pareto_report") {
		const cfg = loadConfig({ mode: "meta" });
		const sinceDays = typeof args.sinceDays === "number" && args.sinceDays > 0 ? args.sinceDays : undefined;
		return {
			content: [
				{
					type: "text",
					text: telemetryStore.formatReport({
						sinceDays,
						mechanicalThreshold: cfg.autoRoute.mechanicalThreshold,
						correctionThreshold: cfg.autoRoute.correctionThreshold,
					}),
				},
			],
		};
	}

	if (name === "pareto_unpark") {
		limitStore.reload();
		const target = typeof args.target === "string" ? args.target : "all";
		const removed = limitStore.unpark(target);
		return {
			content: [{ type: "text", text: `Cleared ${removed} cooldown(s) matching "${target}".` }],
		};
	}

	if (name === "pareto_park") {
		limitStore.reload();
		const target = String(args.target ?? "").trim();
		const duration = typeof args.duration === "string" ? args.duration : "5h";
		if (!target) throw new Error("target is required");
		const entry = limitStore.parkByQuery(target, duration);
		return {
			content: [
				{
					type: "text",
					text: `Parked [${entry.scope}] ${entry.key} for ${formatRemaining(entry.untilMs)} (until ${new Date(entry.untilMs).toISOString()}).`,
				},
			],
		};
	}

	if (name === "pareto_inspect") {
		const eng = await getEngine(Boolean(args.refresh));
		const report = eng.formatInspect(String(args.model ?? ""));
		return { content: [{ type: "text", text: report }] };
	}

	if (name === "pareto_route") {
		const eng = await getEngine(Boolean(args.refresh));
		limitStore.reload();
		const cfg = eng.cfg;

		const session: SessionContext | undefined =
			typeof args.contextTokens === "number" ||
			typeof args.currentModelId === "string" ||
			typeof args.currentProvider === "string"
				? {
						currentProvider: typeof args.currentProvider === "string" ? args.currentProvider : undefined,
						currentModelId: typeof args.currentModelId === "string" ? args.currentModelId : undefined,
						currentEffort:
							typeof args.currentEffort === "string" &&
							(EFFORT_ORDER as readonly string[]).includes(args.currentEffort)
								? (args.currentEffort as ThinkingLevel)
								: undefined,
						contextTokens: typeof args.contextTokens === "number" ? Math.max(0, args.contextTokens) : 0,
						sharedCacheGroups: cfg.autoRoute.sharedCacheGroups,
					}
				: undefined;

		let classification: TaskClassification | undefined;
		let directiveReason: string | undefined;
		let autoPreset: string | undefined;
		let maxEffort: ThinkingLevel | undefined;
		let minPerf: number | undefined =
			typeof args.minPerf === "number" ? args.minPerf : cfg.defaultMinPerf ?? undefined;

		if (typeof args.prompt === "string" && args.prompt.trim()) {
			classification = await classifyTask(
				{
					prompt: args.prompt,
					contextTokens: session?.contextTokens,
					previousTurnHadError: Boolean(args.previousTurnHadError),
				},
				{
					systemOneUrl: cfg.autoRoute.systemOneUrl,
					classifierModel: cfg.autoRoute.classifierModel,
				},
			);
			const dir = resolveAutoRouteDirective(classification, cfg, {
				previousTurnHadError: Boolean(args.previousTurnHadError),
			});
			directiveReason = `${dir.effectiveClass} (${dir.reason})`;
			autoPreset = dir.preset;
			if (minPerf === undefined && dir.minPerf !== undefined) minPerf = dir.minPerf;
			if (dir.maxEffort) maxEffort = dir.maxEffort;
		}

		const weights: Weights =
			args.weights && typeof args.weights === "object"
				? {
						performance: Number(args.weights.performance ?? 60),
						cost: Number(args.weights.cost ?? 25),
						time: Number(args.weights.time ?? 15),
					}
				: typeof args.preset === "string" && args.preset in cfg.presets
					? cfg.presets[args.preset]
					: autoPreset && autoPreset in cfg.presets
						? cfg.presets[autoPreset]
						: cfg.weights;

		const efforts = Array.isArray(args.efforts)
			? (args.efforts.filter((e: unknown) =>
					(EFFORT_ORDER as readonly string[]).includes(String(e)),
				) as ThinkingLevel[])
			: undefined;

		const res = eng.route(eng.buildStandaloneCatalog(), {
			weights,
			poolFilter: typeof args.pool === "string" ? args.pool : undefined,
			minPerf,
			efforts,
			maxEffort,
			frontierOnly: Boolean(args.frontierOnly),
			session,
			limitStore,
		});

		const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 8;
		const ranked = res.chosenPool ? res.poolRankings.get(res.chosenPool) ?? [] : [];
		const payload = {
			selected: res.selected ? serializeCandidate(res.selected) : null,
			chosenPool: res.chosenPool,
			weights,
			...(classification ? { classification, directiveReason } : {}),
			...(session ? { session } : {}),
			skippedPools: res.skippedPools,
			parkedCount: res.parkedModels.length,
			candidates: ranked.slice(0, limit).map(serializeCandidate),
		};

		return {
			content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		};
	}

	throw new Error(`Unknown tool: ${name}`);
}

function send(msg: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let req: any;
	try {
		req = JSON.parse(trimmed);
	} catch {
		return;
	}

	const id = req.id;
	const method = req.method;

	// Notifications have no id
	if (id === undefined) return;

	try {
		if (method === "initialize") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: "2024-11-05",
					capabilities: { tools: {} },
					serverInfo: SERVER_INFO,
				},
			});
			return;
		}
		if (method === "ping") {
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		}
		if (method === "tools/list") {
			send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
			return;
		}
		if (method === "tools/call") {
			const result = await handleToolCall(req.params?.name, req.params?.arguments ?? {});
			send({ jsonrpc: "2.0", id, result });
			return;
		}
		send({
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `Method not found: ${method}` },
		});
	} catch (err) {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				isError: true,
				content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
			},
		});
	}
});
