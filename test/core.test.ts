import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";
import {
	BenchLMIndex,
	classifyHeuristic,
	evaluateCacheSwitch,
	LimitStore,
	makeDefaultConfig,
	ParetoEngine,
	parseClassifierAnswers,
	resolveAutoRouteDirective,
	TelemetryStore,
	type ModelDescriptor,
	type RawDataset,
} from "../src/core/index.ts";

/** Builds a minimal valid DEFLATE ZIP archive in memory for offline Epoch AI tests. */
function buildTestZip(entries: Record<string, string>): Buffer {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let offset = 0;

	for (const [name, content] of Object.entries(entries)) {
		const nameBuf = Buffer.from(name, "utf-8");
		const rawBuf = Buffer.from(content, "utf-8");
		const compBuf = deflateRawSync(rawBuf);

		const lfh = Buffer.alloc(30 + nameBuf.length);
		lfh.writeUInt32LE(0x04034b50, 0); // local file header sig
		lfh.writeUInt16LE(20, 4); // version
		lfh.writeUInt16LE(8, 8); // deflate
		lfh.writeUInt32LE(compBuf.length, 18);
		lfh.writeUInt32LE(rawBuf.length, 22);
		lfh.writeUInt16LE(nameBuf.length, 26);
		nameBuf.copy(lfh, 30);

		localParts.push(lfh, compBuf);

		const cd = Buffer.alloc(46 + nameBuf.length);
		cd.writeUInt32LE(0x02014b50, 0); // central dir sig
		cd.writeUInt16LE(20, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(8, 10); // deflate
		cd.writeUInt32LE(compBuf.length, 20);
		cd.writeUInt32LE(rawBuf.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(offset, 42);
		nameBuf.copy(cd, 46);

		centralParts.push(cd);
		offset += lfh.length + compBuf.length;
	}

	const cdBuf = Buffer.concat(centralParts);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	const count = Object.keys(entries).length;
	eocd.writeUInt16LE(count, 8);
	eocd.writeUInt16LE(count, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);

	return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeFixtureDataset(opts: { includeEpochZip?: boolean; goUsage?: Record<string, any> | null } = {}): RawDataset {
	const epochCsv = [
		"Model version,Reasoning level,Score,Cost per task,Tokens per task",
		"claude-opus-5-5_low,low,0.430,1.10,22000",
		"claude-opus-5-5_high,high,0.545,3.87,56000",
		"claude-opus-5-5_max,max,0.560,7.90,140000",
		"claude-sonnet-5-5_high,high,0.470,2.40,95000",
		"claude-sonnet-5-5_max,max,0.544,8.63,342000",
		"gemini-4-neon_medium,medium,0.510,1.20,45000",
		"gemini-4-neon_high,high,0.585,2.30,85000",
	].join("\n");

	return {
		benchlmModels: {
			generatedAt: "2026-12-03T00:00:00Z",
			items: [
				{
					slug: "gemini-4-neon",
					name: "Gemini 4 Neon",
					benchmarks: {
						agentic: { terminalBench41: 72 },
						coding: { deepSwe: 84, cursorBench41: 60 },
					},
				},
				{
					slug: "claude-opus-5-5",
					name: "Claude Opus 5.5",
					benchmarks: {
						agentic: { terminalBench41: 68 },
						coding: { deepSwe: 81, cursorBench41: 56 },
					},
				},
				{
					slug: "claude-fable-5-2",
					name: "Claude Fable 5.2",
					benchmarks: {
						agentic: { terminalBench41: 70 },
						coding: { deepSwe: 82, cursorBench41: 58 },
					},
				},
				{
					slug: "claude-sonnet-5-5",
					name: "Claude Sonnet 5.5",
					benchmarks: {
						agentic: { terminalBench41: 62 },
						coding: { deepSwe: 76, cursorBench41: 54 },
					},
				},
				{
					slug: "gpt-6-2-sol",
					name: "GPT-6.2 Sol",
					benchmarks: {
						agentic: { terminalBench41: 69 },
						coding: { deepSwe: 82, cursorBench41: 57 },
					},
				},
				{
					slug: "deepseek-v4-1-flash",
					name: "DeepSeek V4.1 Flash",
					benchmarks: {
						agentic: { terminalBench41: 42 },
						coding: { nl2Repo: 74 },
					},
				},
				{
					slug: "kimi-k3-1-pro",
					name: "Kimi K3.1 Pro",
					benchmarks: {
						agentic: { terminalBench41: 45 },
						coding: { nl2Repo: 78 },
					},
				},
				{
					slug: "qwen4-max",
					name: "Qwen4 Max",
					benchmarks: {
						agentic: { terminalBench41: 40 },
						coding: { nl2Repo: 70 },
					},
				},
			],
		},
		benchlmLeaderboard: {
			categories: {
				agentic: [
					{ slug: "gemini-4-neon", score: 90 },
					{ slug: "claude-fable-5-2", score: 87 },
					{ slug: "gpt-6-2-sol", score: 86 },
					{ slug: "claude-opus-5-5", score: 85 },
					{ slug: "claude-sonnet-5-5", score: 79 },
					{ slug: "kimi-k3-1-pro", score: 66 },
					{ slug: "deepseek-v4-1-flash", score: 64 },
					{ slug: "qwen4-max", score: 60 },
				],
				coding: [
					{ slug: "gemini-4-neon", score: 89 },
					{ slug: "claude-fable-5-2", score: 86 },
					{ slug: "gpt-6-2-sol", score: 85 },
					{ slug: "claude-opus-5-5", score: 84 },
					{ slug: "claude-sonnet-5-5", score: 78 },
					{ slug: "kimi-k3-1-pro", score: 65 },
					{ slug: "deepseek-v4-1-flash", score: 63 },
					{ slug: "qwen4-max", score: 59 },
				],
			},
		},
		benchlmSpeed: {
			items: [
				{ slug: "gemini-4-neon", tokensPerSecond: 100, ttft: 10 },
				{ slug: "claude-opus-5-5", tokensPerSecond: 115, ttft: 14 },
				{ slug: "claude-fable-5-2", tokensPerSecond: 110, ttft: 15 },
				{ slug: "claude-sonnet-5-5", tokensPerSecond: 150, ttft: 12 },
				{ slug: "gpt-6-2-sol", tokensPerSecond: 120, ttft: 12 },
				{ slug: "deepseek-v4-1-flash", tokensPerSecond: 180, ttft: 4 },
				{ slug: "kimi-k3-1-pro", tokensPerSecond: 90, ttft: 8 },
			],
		},
		benchlmPricing: {
			items: [
				{ slug: "gemini-4-neon", inputPrice: 1.5, outputPrice: 12, cachedInputPrice: 0.375 },
				{ slug: "claude-opus-5-5", inputPrice: 5, outputPrice: 25, cachedInputPrice: 0.5 },
				{ slug: "claude-fable-5-2", inputPrice: 15, outputPrice: 75, cachedInputPrice: 1.5 },
				{ slug: "claude-sonnet-5-5", inputPrice: 3, outputPrice: 15, cachedInputPrice: 0.3 },
				{ slug: "gpt-6-2-sol", inputPrice: 2.5, outputPrice: 10, cachedInputPrice: 0.25 },
				{ slug: "deepseek-v4-1-flash", inputPrice: 0.2, outputPrice: 0.8, cachedInputPrice: 0.05 },
				{ slug: "kimi-k3-1-pro", inputPrice: 0.6, outputPrice: 2.4, cachedInputPrice: 0.15 },
			],
		},
		epochZip: opts.includeEpochZip === false ? null : buildTestZip({ "cursorbench_external.csv": epochCsv }),
		goModels: [
			{
				id: "deepseek-v4.1-flash",
				name: "DeepSeek V4.1 Flash",
				type: "chat",
				capabilities: { reasoning: { supported: true, effort: ["low", "high"] } },
				go: { monthly_usage: { go: 100 } },
				cost: {
					text: { input: { price: 0.2, cache: { read: 0.05 } }, output: { price: 0.8 } },
					multipliers: [
						{
							factor: 2,
							when: {
								utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
								utc_hours: { gte: "13:00", lt: "21:00" },
							},
						},
					],
				},
			},
			{
				id: "kimi-k3.1-pro",
				name: "Kimi K3.1 Pro",
				type: "chat",
				capabilities: { reasoning: { supported: true, effort: ["high"] } },
				go: { monthly_usage: { go: 100 } },
				cost: {
					text: { input: { price: 0.6, cache: { read: 0.15 } }, output: { price: 2.4 } },
				},
			},
		],
		goUsage: opts.goUsage ?? null,
	};
}

describe("pareto-router core", () => {
	it("aligns frontier-only and mid-tier benchmarks without selection bias", () => {
		const cfg = makeDefaultConfig("pi");
		const ds = makeFixtureDataset({ includeEpochZip: false });
		const idx = new BenchLMIndex(ds, cfg);

		const neon = idx.agenticCodingScore("gemini-4-neon");
		const kimi = idx.agenticCodingScore("kimi-k3-1-pro");

		assert.ok(neon.score !== null && kimi.score !== null);
		// Even though kimi has raw nl2Repo=78 > neon's raw cursorBench41=60,
		// anchor-calibrated alignment preserves true frontier ranking.
		assert.ok(neon.score > kimi.score + 15, `expected neon (${neon.score}) >> kimi (${kimi.score})`);
	});

	it("extracts Epoch AI ZIP curves and detects Pareto dominance (opus@high dominates sonnet@max)", () => {
		const cfg = makeDefaultConfig("pi");
		const ds = makeFixtureDataset({ includeEpochZip: true });
		const eng = new ParetoEngine(ds, cfg);

		// Confirm empirical curve loaded from DEFLATE ZIP
		assert.ok(eng.epoch.modelCurves.has("claude-opus-5-5"));
		assert.ok(eng.epoch.modelCurves.has("claude-sonnet-5-5"));

		const models: ModelDescriptor[] = [
			{ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true },
			{ provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true },
		];
		const res = eng.route(models, { weights: cfg.presets.balanced, poolFilter: "payg" });
		const ranked = res.poolRankings.get("payg") ?? [];

		const opusHigh = ranked.find((c) => c.model.id === "claude-opus-5-5" && c.effort === "high");
		const sonnetMax = ranked.find((c) => c.model.id === "claude-sonnet-5-5" && c.effort === "max");
		assert.ok(opusHigh && sonnetMax, "expected both opus@high and sonnet@max candidates");

		// Opus@high has higher perf, lower cost (verbosity-adjusted), and faster time than Sonnet@max
		assert.equal(opusHigh.paretoOptimal, true);
		assert.equal(sonnetMax.paretoOptimal, false);
		assert.ok(opusHigh.perfScore >= sonnetMax.perfScore);
		assert.ok(opusHigh.effectiveCost < sonnetMax.effectiveCost);
		assert.ok(opusHigh.estTimeSec < sonnetMax.estTimeSec);
	});

	it("escalates across priority pools when minPerf exceeds subsidized pool ceiling", () => {
		const cfg = makeDefaultConfig("meta");
		const ds = makeFixtureDataset();
		const eng = new ParetoEngine(ds, cfg);

		const catalog: ModelDescriptor[] = [
			{ provider: "opencode-go", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: true },
			{ provider: "codex", id: "gpt-6-2-sol", name: "GPT-6.2 Sol", reasoning: true },
			{ provider: "google-vertex", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
		];

		// Without minPerf -> picks Priority 1 opencode-go
		const normal = eng.route(catalog, { weights: cfg.presets.balanced });
		assert.equal(normal.chosenPool, "opencode-go");
		assert.equal(normal.selected?.model.id, "deepseek-v4.1-flash");

		// With minPerf: 80 -> skips opencode-go and escalates to Priority 2 subs
		const hard = eng.route(catalog, { weights: cfg.presets.hard, minPerf: 80 });
		assert.equal(hard.chosenPool, "subs");
		assert.equal(hard.selected?.model.id, "gpt-6-2-sol");
		assert.equal(hard.skippedPools.length, 1);
		assert.equal(hard.skippedPools[0].pool, "opencode-go");
	});

	it("applies OpenCode Go UTC peak-hour multipliers and filters exhausted quota headroom", () => {
		const cfg = makeDefaultConfig("meta");
		const ds = makeFixtureDataset({
			goUsage: {
				models: {
					"deepseek-v4.1-flash": { remaining_pct: 80 },
					"kimi-k3.1-pro": { remaining_pct: 2 }, // below default 5% minHeadroomPct
				},
			},
		});
		const eng = new ParetoEngine(ds, cfg);
		const models: ModelDescriptor[] = [
			{ provider: "opencode-go", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: true },
			{ provider: "opencode-go", id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", reasoning: true },
		];

		const peakRes = eng.route(models, {
			weights: cfg.presets.balanced,
			poolFilter: "opencode-go",
			nowUtc: new Date("2026-12-02T15:00:00Z"), // Wed 15:00 UTC -> 2x peak
		});
		const offPeakRes = eng.route(models, {
			weights: cfg.presets.balanced,
			poolFilter: "opencode-go",
			nowUtc: new Date("2026-12-06T03:00:00Z"), // Sun 03:00 UTC -> 1x off-peak
		});

		const peakList = peakRes.poolRankings.get("opencode-go") ?? [];
		const offPeakList = offPeakRes.poolRankings.get("opencode-go") ?? [];

		// kimi-k3.1-pro excluded due to 2% headroom (< 5%)
		assert.equal(peakList.some((c) => c.model.id === "kimi-k3.1-pro"), false);

		const dsPeak = peakList.find((c) => c.model.id === "deepseek-v4.1-flash" && c.effort === "high")!;
		const dsOff = offPeakList.find((c) => c.model.id === "deepseek-v4.1-flash" && c.effort === "high")!;
		assert.ok(Math.abs(dsPeak.effectiveCost / dsOff.effectiveCost - 2.0) < 0.01);
		assert.match(dsPeak.costLabel, /2x/);
	});

	it("handles model-scoped vs provider-scoped 429 cooldowns and persists failover across harnesses", () => {
		const tmp = mkdtempSync(join(tmpdir(), "pareto-limits-"));
		const limitsFile = join(tmp, "limits.json");
		try {
			const storeA = new LimitStore(limitsFile);

			// 1. Model-specific Anthropic weekly Fable limit -> parks ONLY Fable, not Opus
			const r1 = storeA.recordProviderResponse("anthropic", "claude-fable-5-2", 429, {
				"anthropic-ratelimit-unified-status": "rejected",
				"anthropic-ratelimit-unified-representative-claim": "seven_day_fable",
				"retry-after": "3600",
			});
			assert.equal(r1.parked?.scope, "model");
			assert.ok(storeA.getBlockingCooldown("anthropic", "claude-fable-5-2"));
			assert.equal(storeA.getBlockingCooldown("anthropic", "claude-opus-5-5"), null);

			// 2. Provider-wide Codex 5h soft-limit exhaustion -> parks whole codex provider
			const r2 = storeA.recordProviderResponse(
				"codex",
				"gpt-6-2-sol",
				200,
				{
					"x-codex-primary-used-percent": "99",
					"x-codex-primary-reset-after-seconds": "7200",
				},
				98,
			);
			assert.equal(r2.parked?.scope, "provider");

			// 3. Separate harness instance reads shared limits.json and auto-fails over from codex -> claude-code
			const storeB = new LimitStore(limitsFile);
			const cfg = makeDefaultConfig("meta");
			const eng = new ParetoEngine(makeFixtureDataset(), cfg);
			const subModels: ModelDescriptor[] = [
				{ provider: "codex", id: "gpt-6-2-sol", name: "GPT-6.2 Sol", reasoning: true },
				{ provider: "claude-code", id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true },
			];
			const routed = eng.route(subModels, {
				weights: cfg.presets.hard,
				poolFilter: "subs",
				limitStore: storeB,
			});
			assert.equal(routed.selected?.model.provider, "claude-code");
			assert.equal(routed.selected?.model.id, "claude-opus-5-5");
			assert.equal(routed.parkedModels.length, 1);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("accounts for prompt-cache misses mid-session and preserves shared-cache families", () => {
		const cfg = makeDefaultConfig("pi");
		const ds = makeFixtureDataset();
		const eng = new ParetoEngine(ds, cfg);
		const models: ModelDescriptor[] = [
			{ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true },
			{ provider: "anthropic", id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true },
			{ provider: "google-vertex", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
		];

		// 1. Warm at 180k context on Opus -> on a mechanical turn (stretch + maxEffort: low),
		// staying on Opus and dropping effort incurs $0 cache miss, while switching to Neon pays cold prefill.
		const warmRes = eng.route(models, {
			weights: cfg.presets.stretch,
			poolFilter: "payg",
			maxEffort: "low",
			session: {
				currentProvider: "anthropic",
				currentModelId: "claude-opus-5-5",
				currentEffort: "xhigh",
				contextTokens: 180_000,
			},
		});
		const warmList = warmRes.poolRankings.get("payg") ?? [];
		const warmOpus = warmList.find((c) => c.model.id === "claude-opus-5-5")!;
		const warmFable = warmList.find((c) => c.model.id === "claude-fable-5-2")!;
		const coldNeon = warmList.find((c) => c.model.id === "gemini-4-neon")!;
		assert.equal(warmOpus.decisionMode, "effort-shift");
		assert.equal(warmOpus.effort, "low");
		assert.equal(warmOpus.cacheMissPenaltyUsd, 0);
		assert.equal(warmFable.decisionMode, "shared-cache-switch");
		assert.equal(warmFable.cacheMissPenaltyUsd, 0);
		assert.equal(coldNeon.decisionMode, "cold-switch");
		assert.ok(coldNeon.cacheMissPenaltyUsd > 0.15, `expected cold Neon penalty > $0.15, got ${coldNeon.cacheMissPenaltyUsd}`);
		assert.equal(warmRes.selected?.model.id, "claude-opus-5-5");

		// 2. Shared cache family (Anthropic Fable <-> Opus) incurs zero cache miss penalty
		const sharedEval = evaluateCacheSwitch({
			session: {
				currentProvider: "anthropic",
				currentModelId: "claude-fable-5-2",
				currentEffort: "xhigh",
				contextTokens: 150_000,
			},
			targetProvider: "anthropic",
			targetModelId: "claude-opus-5-5",
			targetEffort: "high",
			targetInputPrice: 5,
			targetCacheReadPrice: 0.5,
		});
		assert.equal(sharedEval.decisionMode, "shared-cache-switch");
		assert.equal(sharedEval.cacheMissPenaltyUsd, 0);

		// 3. Early/cold session (0 context) switches freely with zero penalty
		const coldRes = eng.route(models, {
			weights: cfg.presets.balanced,
			poolFilter: "payg",
			session: {
				currentProvider: "anthropic",
				currentModelId: "claude-opus-5-5",
				currentEffort: "xhigh",
				contextTokens: 0,
			},
		});
		assert.equal(coldRes.selected?.model.id, "gemini-4-neon");
		assert.equal(coldRes.selected?.decisionMode, "cold-route");
	});

	it("enforces asymmetric confidence gating and error/correction escalation", () => {
		const cfg = makeDefaultConfig("pi");

		// 1. Sub-threshold mechanical (P=0.85 < 0.90) -> held back at standard
		const borderline = parseClassifierAnswers(
			{
				task_class: {
					choice: "mechanical",
					probabilities: { mechanical: 0.85, standard: 0.14, hard: 0.01 },
				},
				is_correction: { noul: 0.02 },
			},
			"systemone:jev-1.14",
			180,
		);
		const d1 = resolveAutoRouteDirective(borderline, cfg);
		assert.equal(d1.effectiveClass, "standard");
		assert.equal(d1.maxEffort, undefined);

		// 2. High-confidence mechanical (P=0.94 >= 0.90) -> downgrades with maxEffort=low
		const confidentMech = parseClassifierAnswers(
			{
				task_class: {
					choice: "mechanical",
					probabilities: { mechanical: 0.94, standard: 0.05, hard: 0.01 },
				},
				is_correction: { probability: 0.01 },
			},
			"pi-classifier:opencode-go/jev-1.14",
			150,
		);
		const d2 = resolveAutoRouteDirective(confidentMech, cfg);
		assert.equal(d2.effectiveClass, "mechanical");
		assert.equal(d2.preset, "stretch");
		assert.equal(d2.maxEffort, "low");

		// 3. Correction or previous error overrides even high-confidence mechanical -> escalates to hard
		const corrected = parseClassifierAnswers(
			{
				task_class: {
					choice: "mechanical",
					probabilities: { mechanical: 0.96, standard: 0.03, hard: 0.01 },
				},
				is_correction: { noul: 0.88 },
			},
			"systemone:jev-1.14",
			160,
		);
		const d3 = resolveAutoRouteDirective(corrected, cfg);
		assert.equal(d3.effectiveClass, "hard");
		assert.equal(d3.preset, "hard");

		const afterErr = resolveAutoRouteDirective(confidentMech, cfg, { previousTurnHadError: true });
		assert.equal(afterErr.effectiveClass, "hard");

		// 4. Heuristic fallback stays conservative on ambiguous prompts, flags obvious mechanical/correction
		const hMech = classifyHeuristic({ prompt: "yes, commit and push" });
		assert.equal(hMech.taskClass, "mechanical");
		assert.ok(hMech.confidence >= 0.9);

		const hAmbig = classifyHeuristic({ prompt: "make the sidebar behave better on mobile" });
		assert.equal(hAmbig.taskClass, "standard");
		assert.ok(hAmbig.confidence < 0.9);
	});

	it("records shadow telemetry and attributes next-turn corrections accurately", () => {
		const tmp = mkdtempSync(join(tmpdir(), "pareto-telemetry-"));
		const telFile = join(tmp, "telemetry.jsonl");
		try {
			const store = new TelemetryStore(telFile);
			const baseCls = {
				probabilities: { mechanical: 0.05, standard: 0.85, hard: 0.1 },
				source: "heuristic",
				latencyMs: 1,
			};

			store.append({
				id: "s1:1",
				timestamp: new Date().toISOString(),
				sessionId: "s1",
				turnIndex: 1,
				mode: "shadow",
				promptPreview: "implement cache helper",
				contextTokens: 0,
				classification: { ...baseCls, taskClass: "standard", confidence: 0.85, isCorrection: false, correctionConfidence: 0.05 },
				directive: { effectiveClass: "standard", preset: "balanced", reason: "standard" },
				actual: { provider: "anthropic", modelId: "claude-opus-5-5", effort: "high", inputTokens: 4000, outputTokens: 1200, cacheReadTokens: 0, costUsd: 0.25, wallSec: 40, hadError: false },
				recommended: { provider: "google-vertex", modelId: "gemini-4-neon", effort: "medium", decisionMode: "cold-route", cacheMissPenaltyUsd: 0, estCostUsd: 0.08, estTimeSec: 30, perfScore: 79.7 },
				counterfactualDeltaUsd: 0.17,
			});

			store.append({
				id: "s1:2",
				timestamp: new Date().toISOString(),
				sessionId: "s1",
				turnIndex: 2,
				mode: "shadow",
				promptPreview: "commit and push",
				contextTokens: 120_000,
				classification: {
					taskClass: "mechanical",
					confidence: 0.95,
					probabilities: { mechanical: 0.95, standard: 0.04, hard: 0.01 },
					isCorrection: false,
					correctionConfidence: 0.02,
					source: "systemone:jev-1.14",
					latencyMs: 190,
				},
				directive: { effectiveClass: "mechanical", preset: "stretch", reason: "mechanical" },
				actual: { provider: "anthropic", modelId: "claude-opus-5-5", effort: "xhigh", inputTokens: 120000, outputTokens: 2500, cacheReadTokens: 118000, costUsd: 0.18, wallSec: 55, hadError: false },
				recommended: { provider: "anthropic", modelId: "claude-opus-5-5", effort: "low", decisionMode: "effort-shift", cacheMissPenaltyUsd: 0, estCostUsd: 0.07, estTimeSec: 12, perfScore: 68.5 },
				counterfactualDeltaUsd: 0.11,
			});

			// Turn 3 is a user correction of Turn 2
			store.append({
				id: "s1:3",
				timestamp: new Date().toISOString(),
				sessionId: "s1",
				turnIndex: 3,
				mode: "shadow",
				promptPreview: "no, undo that commit you included a debug file",
				contextTokens: 125_000,
				classification: {
					taskClass: "hard",
					confidence: 0.8,
					probabilities: { mechanical: 0.02, standard: 0.18, hard: 0.8 },
					isCorrection: true,
					correctionConfidence: 0.91,
					source: "systemone:jev-1.14",
					latencyMs: 210,
				},
				directive: { effectiveClass: "hard", preset: "hard", reason: "correction" },
				actual: { provider: "anthropic", modelId: "claude-opus-5-5", effort: "high", inputTokens: 125000, outputTokens: 900, cacheReadTokens: 120000, costUsd: 0.10, wallSec: 20, hadError: false },
				recommended: { provider: "anthropic", modelId: "claude-opus-5-5", effort: "high", decisionMode: "stay-same", cacheMissPenaltyUsd: 0, estCostUsd: 0.10, estTimeSec: 20, perfScore: 82.2 },
				counterfactualDeltaUsd: 0,
			});

			const summary = store.summarize();
			assert.equal(summary.totalTurns, 3);
			assert.equal(summary.highConfMechanicalCount, 1);
			assert.equal(summary.cacheMissesAvoided, 2); // turns 2 & 3 stayed warm
			assert.ok(Math.abs(summary.estimatedSavingsUsd - 0.28) < 0.001);
			assert.equal(summary.correctionStats.evaluatedTurns, 2); // turn 1 -> 2 (not corrected), turn 2 -> 3 (corrected)
			assert.equal(summary.correctionStats.overallCorrectionRatePct, 50);
			assert.equal(summary.correctionStats.downgradeTurns, 1);
			assert.equal(summary.correctionStats.downgradeCorrectionRatePct, 100);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("standalone catalog includes latest Claude 5.6, GPT-6.3, and Gemini 4 models", () => {
		const cfg = makeDefaultConfig("meta");
		const eng = new ParetoEngine(makeFixtureDataset(), cfg);
		const ids = new Set(eng.buildStandaloneCatalog().map((m) => `${m.provider}/${m.id}`));

		assert.ok(ids.has("claude-code/claude-opus-5-6"));
		assert.ok(ids.has("claude-code/claude-sonnet-5-6"));
		assert.ok(ids.has("codex/gpt-6.3-astra"));
		assert.ok(ids.has("codex/gpt-6.2-sol"));
		assert.ok(ids.has("google-vertex/gemini-4-neon"));
		assert.ok(ids.has("anthropic/claude-opus-5-6"));
		assert.ok(ids.has("openai/gpt-6.3-astra"));
	});
});
