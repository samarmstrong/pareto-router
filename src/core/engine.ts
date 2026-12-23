import { evaluateCacheSwitch } from "./cache.ts";
import type { RawDataset } from "./data.ts";
import type { LimitStore } from "./limits.ts";
import {
	type BenchDetail,
	type BenchStat,
	type Candidate,
	EFFORT_ORDER,
	type EffortAdjustment,
	type ModelDescriptor,
	type ParetoConfig,
	type PoolConfig,
	type RouteOptions,
	type RouteResult,
	type SessionContext,
	type SwitchDecisionMode,
	type TaskProfile,
	type ThinkingLevel,
	type Weights,
} from "./types.ts";
import { extractZipEntries, parseCsv } from "./zip.ts";

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

const EFFORT_ALIASES: Record<string, ThinkingLevel> = {
	"extra high": "xhigh",
	xhigh: "xhigh",
	max: "max",
	high: "high",
	medium: "medium",
	med: "medium",
	low: "low",
	minimal: "minimal",
	none: "off",
	off: "off",
};

export function normSlug(s: string): string {
	return s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function mean(vals: number[]): number {
	return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function pstdev(vals: number[]): number {
	if (vals.length < 2) return 1.0;
	const m = mean(vals);
	const v = vals.reduce((acc, x) => acc + (x - m) ** 2, 0) / vals.length;
	return Math.sqrt(v) || 1.0;
}

function median(vals: number[]): number {
	if (vals.length === 0) return 0;
	const sorted = [...vals].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// ---------------------------------------------------------------------------
// BenchLM Catalog & Selection-Bias-Aligned Agentic Coding Scorer
// ---------------------------------------------------------------------------

export class BenchLMIndex {
	readonly generatedAt: string;
	readonly bySlug = new Map<string, any>();
	readonly speedBySlug = new Map<string, { tps: number | null; ttft: number | null }>();
	readonly pricingBySlug = new Map<
		string,
		{ input: number | null; output: number | null; cacheRead: number | null }
	>();
	readonly lbCoding = new Map<string, number>();
	readonly lbAgentic = new Map<string, number>();
	readonly benchStats = new Map<string, BenchStat>();
	private readonly cfg: ParetoConfig;

	constructor(ds: RawDataset, cfg: ParetoConfig) {
		this.cfg = cfg;
		this.generatedAt = ds.benchlmModels.generatedAt ?? "unknown";

		for (const m of ds.benchlmModels.items) {
			if (m?.slug) this.bySlug.set(m.slug, m);
		}
		for (const s of ds.benchlmSpeed.items) {
			if (!s?.slug) continue;
			const tps = typeof s.tokensPerSecond === "number" && s.tokensPerSecond > 0 ? s.tokensPerSecond : null;
			const ttft = typeof s.ttft === "number" && s.ttft >= 0 ? s.ttft : null;
			this.speedBySlug.set(s.slug, { tps, ttft });
		}
		for (const p of ds.benchlmPricing.items) {
			if (!p?.slug) continue;
			this.pricingBySlug.set(p.slug, {
				input: typeof p.inputPrice === "number" ? p.inputPrice : null,
				output: typeof p.outputPrice === "number" ? p.outputPrice : null,
				cacheRead: typeof p.cachedInputPrice === "number" ? p.cachedInputPrice : null,
			});
		}
		for (const r of ds.benchlmLeaderboard.categories?.coding ?? []) {
			if (r?.slug && typeof r.score === "number") this.lbCoding.set(r.slug, r.score);
		}
		for (const r of ds.benchlmLeaderboard.categories?.agentic ?? []) {
			if (r?.slug && typeof r.score === "number") this.lbAgentic.set(r.slug, r.score);
		}

		for (const [bname, spec] of Object.entries(cfg.agenticBenchmarks)) {
			const pairs: Array<[number, number]> = [];
			let rawCount = 0;
			for (const m of ds.benchlmModels.items) {
				const v = m?.benchmarks?.[spec.category]?.[bname];
				if (typeof v === "number") {
					rawCount++;
					const ref = this.rawPrior(m.slug);
					if (ref !== null) pairs.push([v, ref]);
				}
			}
			if (pairs.length >= 3) {
				const xs = pairs.map((p) => p[0]);
				const ys = pairs.map((p) => p[1]);
				this.benchStats.set(bname, {
					xMu: mean(xs),
					xSd: pstdev(xs),
					yMu: mean(ys),
					ySd: pstdev(ys) || 10.0,
					n: rawCount,
				});
			}
		}
	}

	rawPrior(slug: string): number | null {
		const a = this.lbAgentic.get(slug);
		const c = this.lbCoding.get(slug);
		if (a !== undefined && c !== undefined) return 0.6 * a + 0.4 * c;
		if (a !== undefined) return a;
		if (c !== undefined) return c;
		return null;
	}

	resolveSlug(modelId: string, modelName?: string): string | null {
		const baseId = modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
		const stripped = baseId
			.replace(/-(contributor|free|preview|customtools)$/i, "")
			.replace(/-\d{8}$/, "");

		const candidates = [
			normSlug(baseId),
			normSlug(stripped),
			normSlug(baseId.replace(/kimi-k/i, "kimi-")),
			normSlug(stripped.replace(/kimi-k/i, "kimi-")),
			normSlug(baseId.replace(/^hy(\d)/i, "hunyuan-$1")),
			modelName ? normSlug(modelName) : "",
		].filter(Boolean);

		for (const c of candidates) {
			if (this.bySlug.has(c)) return c;
		}

		for (const base of [normSlug(baseId), normSlug(stripped)]) {
			if (!base) continue;
			const matches: any[] = [];
			for (const [slug, m] of this.bySlug.entries()) {
				if (slug === base || slug.startsWith(`${base}-`)) matches.push(m);
			}
			if (matches.length > 0) {
				matches.sort(
					(a, b) =>
						(b?.coverage?.trustedBenchmarkCount ?? 0) - (a?.coverage?.trustedBenchmarkCount ?? 0),
				);
				return matches[0].slug;
			}
		}

		return null;
	}

	agenticCodingScore(slug: string): {
		score: number | null;
		benchCount: number;
		details: Record<string, BenchDetail>;
	} {
		const m = this.bySlug.get(slug);
		if (!m) return { score: null, benchCount: 0, details: {} };

		let weightedSum = 0;
		let totalW = 0;
		const details: Record<string, BenchDetail> = {};

		for (const [bname, spec] of Object.entries(this.cfg.agenticBenchmarks)) {
			const st = this.benchStats.get(bname);
			if (!st) continue;
			const val = m?.benchmarks?.[spec.category]?.[bname];
			if (typeof val === "number") {
				const z = (val - st.xMu) / st.xSd;
				const aligned = st.yMu + st.ySd * z;
				weightedSum += spec.weight * aligned;
				totalW += spec.weight;
				details[bname] = { raw: val, z, aligned, weight: spec.weight };
			}
		}

		const prior = this.rawPrior(slug);
		if (totalW === 0) {
			if (prior === null) return { score: null, benchCount: 0, details };
			return { score: Math.round(Math.max(0, Math.min(100, prior)) * 10) / 10, benchCount: 0, details };
		}

		const sw = this.cfg.priorShrinkageWeight;
		const raw =
			prior !== null && sw > 0
				? (weightedSum + sw * prior) / (totalW + sw)
				: weightedSum / totalW;

		return {
			score: Math.round(Math.max(0, Math.min(100, raw)) * 10) / 10,
			benchCount: Object.keys(details).length,
			details,
		};
	}
}

// ---------------------------------------------------------------------------
// Epoch AI Reasoning-Effort Curve Store (CursorBench + DeepSWE)
// ---------------------------------------------------------------------------

export class EpochEffortIndex {
	readonly modelCurves = new Map<string, Map<ThinkingLevel, EffortAdjustment>>();
	readonly modelTopEffort = new Map<string, ThinkingLevel>();
	readonly modelVerbosity = new Map<string, number>();

	readonly fallback: Record<ThinkingLevel, { perfDelta: number; costRatio: number; tokRatio: number }> = {
		off: { perfDelta: -24.0, costRatio: 0.08, tokRatio: 0.1 },
		minimal: { perfDelta: -20.0, costRatio: 0.1, tokRatio: 0.12 },
		low: { perfDelta: -15.0, costRatio: 0.13, tokRatio: 0.15 },
		medium: { perfDelta: -9.0, costRatio: 0.23, tokRatio: 0.26 },
		high: { perfDelta: -4.8, costRatio: 0.34, tokRatio: 0.4 },
		xhigh: { perfDelta: -2.2, costRatio: 0.56, tokRatio: 0.58 },
		max: { perfDelta: 0.0, costRatio: 1.0, tokRatio: 1.0 },
	};

	constructor(zipBuf: Buffer | null, benchlm: BenchLMIndex) {
		if (!zipBuf) return;

		const sources = [
			{
				file: "cursorbench_external.csv",
				tag: "cursorbench",
				scoreCol: "Score",
				effCol: "Reasoning level",
				costCol: "Cost per task",
				tokCol: "Tokens per task",
				scaleKey: "cursorBench41",
			},
			{
				file: "deepswe_external.csv",
				tag: "deepswe",
				scoreCol: "Pass@1",
				effCol: "Reasoning effort",
				costCol: "Mean cost (USD)",
				tokCol: "Mean output tokens",
				scaleKey: "deepSwe",
			},
		];

		const files = extractZipEntries(zipBuf, new Set(sources.map((s) => s.file)));
		const pooledDeltas = new Map<ThinkingLevel, number[]>();
		const pooledCost = new Map<ThinkingLevel, number[]>();
		const pooledTok = new Map<ThinkingLevel, number[]>();

		for (const src of sources) {
			const csvText = files.get(src.file);
			if (!csvText) continue;
			const rows = parseCsv(csvText);

			const st = benchlm.benchStats.get(src.scaleKey);
			const ptsPerRawPct = st && st.xSd > 0 ? st.ySd / st.xSd : 0.9;

			const bySlug = new Map<
				string,
				Map<ThinkingLevel, { sc: number; co: number | null; tk: number | null }>
			>();

			for (const r of rows) {
				const mv = (r["Model version"] ?? "").trim();
				if (!mv) continue;
				const base = mv.includes("_") ? mv.slice(0, mv.lastIndexOf("_")) : mv;
				const slug = normSlug(base);
				const eff = this.parseEffort(r, src.effCol);
				if (!eff) continue;
				const sc = Number.parseFloat(r[src.scoreCol] ?? "");
				if (!Number.isFinite(sc)) continue;
				const coRaw = Number.parseFloat(r[src.costCol] ?? "");
				const tkRaw = Number.parseFloat(r[src.tokCol] ?? "");
				if (!bySlug.has(slug)) bySlug.set(slug, new Map());
				bySlug.get(slug)!.set(eff, {
					sc,
					co: Number.isFinite(coRaw) ? coRaw : null,
					tk: Number.isFinite(tkRaw) ? tkRaw : null,
				});
			}

			const topTokens: number[] = [];
			for (const emap of bySlug.values()) {
				const topEff = this.maxEffort([...emap.keys()]);
				const tk = emap.get(topEff)?.tk;
				if (tk && tk > 0) topTokens.push(tk);
			}
			const medTopTok = topTokens.length > 0 ? median(topTokens) : null;

			for (const [slug, emap] of bySlug.entries()) {
				if (emap.size < 2) continue;
				const topEff = this.maxEffort([...emap.keys()]);
				const top = emap.get(topEff)!;
				if (top.sc <= 0) continue;

				if (!this.modelVerbosity.has(slug) && top.tk && medTopTok) {
					this.modelVerbosity.set(slug, Math.max(0.5, Math.min(3.0, top.tk / medTopTok)));
				}
				const vMult = this.modelVerbosity.get(slug) ?? 1.0;

				const writeModel = !this.modelCurves.has(slug);
				if (writeModel) {
					this.modelCurves.set(slug, new Map());
					this.modelTopEffort.set(slug, topEff);
				}

				for (const [eff, rec] of emap.entries()) {
					const rawPctDiff = (rec.sc - top.sc) * 100;
					const delta = Math.max(-35, Math.min(2, rawPctDiff * ptsPerRawPct));
					let cRatio = rec.co && top.co && top.co > 0 ? rec.co / top.co : 1.0;
					let tRatio = rec.tk && top.tk && top.tk > 0 ? rec.tk / top.tk : cRatio;
					cRatio = Math.max(0.03, Math.min(1.5, cRatio));
					tRatio = Math.max(0.05, Math.min(1.5, tRatio));

					if (writeModel) {
						this.modelCurves.get(slug)!.set(eff, {
							perfDelta: delta,
							costRatio: cRatio,
							tokRatio: tRatio,
							verbosityMult: vMult,
							epochCostUsd: rec.co,
							source: `epoch:${src.tag}`,
						});
					}

					if (topEff === "max") {
						if (!pooledDeltas.has(eff)) pooledDeltas.set(eff, []);
						pooledDeltas.get(eff)!.push(delta);
						if (rec.co && top.co) {
							if (!pooledCost.has(eff)) pooledCost.set(eff, []);
							pooledCost.get(eff)!.push(cRatio);
						}
						if (rec.tk && top.tk) {
							if (!pooledTok.has(eff)) pooledTok.set(eff, []);
							pooledTok.get(eff)!.push(tRatio);
						}
					}
				}
			}
		}

		for (const eff of EFFORT_ORDER) {
			const ds = pooledDeltas.get(eff);
			if (ds && ds.length >= 3) this.fallback[eff].perfDelta = Math.round(median(ds) * 100) / 100;
			const cs = pooledCost.get(eff);
			if (cs && cs.length >= 3) this.fallback[eff].costRatio = Math.round(median(cs) * 1000) / 1000;
			const ts = pooledTok.get(eff);
			if (ts && ts.length >= 3) this.fallback[eff].tokRatio = Math.round(median(ts) * 1000) / 1000;
		}
	}

	private parseEffort(row: Record<string, string>, effCol: string): ThinkingLevel | null {
		const raw = (row[effCol] ?? "").trim().toLowerCase();
		if (raw in EFFORT_ALIASES) return EFFORT_ALIASES[raw];
		const mv = (row["Model version"] ?? "").trim().toLowerCase();
		if (mv.includes("_")) {
			const suf = mv.slice(mv.lastIndexOf("_") + 1);
			if (suf in EFFORT_ALIASES) return EFFORT_ALIASES[suf];
		}
		return null;
	}

	private maxEffort(efforts: ThinkingLevel[]): ThinkingLevel {
		return efforts.reduce((best, e) =>
			EFFORT_ORDER.indexOf(e) > EFFORT_ORDER.indexOf(best) ? e : best,
		);
	}

	getAdjustment(slug: string, effort: ThinkingLevel, supportedEfforts: ThinkingLevel[]): EffortAdjustment {
		if (supportedEfforts.length === 1 && supportedEfforts[0] === "off") {
			return {
				perfDelta: 0,
				costRatio: 1,
				tokRatio: 1,
				verbosityMult: this.modelVerbosity.get(slug) ?? 1.0,
				epochCostUsd: null,
				source: "default",
			};
		}

		const direct = this.modelCurves.get(slug)?.get(effort);
		if (direct) return direct;

		const topEff = supportedEfforts.length > 0 ? this.maxEffort(supportedEfforts) : "max";
		const topRef = this.fallback[topEff];
		const curRef = this.fallback[effort];
		const delta = curRef.perfDelta - topRef.perfDelta;
		const cRatio = curRef.costRatio / Math.max(topRef.costRatio, 0.05);
		const tRatio = curRef.tokRatio / Math.max(topRef.tokRatio, 0.05);

		return {
			perfDelta: Math.max(-35, Math.min(0, delta)),
			costRatio: Math.max(0.04, Math.min(1.0, cRatio)),
			tokRatio: Math.max(0.06, Math.min(1.0, tRatio)),
			verbosityMult: this.modelVerbosity.get(slug) ?? 1.0,
			epochCostUsd: null,
			source: "est",
		};
	}
}

// ---------------------------------------------------------------------------
// OpenCode Go Peak-Hour Multiplier & Headroom Helpers
// ---------------------------------------------------------------------------

function evalGoCondition(cond: any, nowUtc: Date): boolean {
	const day = DAY_NAMES[nowUtc.getUTCDay()];
	const hh = String(nowUtc.getUTCHours()).padStart(2, "0");
	const mm = String(nowUtc.getUTCMinutes()).padStart(2, "0");
	const hhmm = `${hh}:${mm}`;

	if (cond.utc_days?.in && !cond.utc_days.in.includes(day)) return false;
	if (cond.utc_hours) {
		const spec = cond.utc_hours;
		if (spec.gte && hhmm < spec.gte) return false;
		if (spec.gt && hhmm <= spec.gt) return false;
		if (spec.lt && hhmm >= spec.lt) return false;
		if (spec.lte && hhmm > spec.lte) return false;
	}
	if (Array.isArray(cond.all) && !cond.all.every((c: any) => evalGoCondition(c, nowUtc))) return false;
	if (Array.isArray(cond.any) && !cond.any.some((c: any) => evalGoCondition(c, nowUtc))) return false;
	return true;
}

function activeGoMultiplier(goModel: any, nowUtc: Date): number {
	let mult = 1.0;
	for (const rule of goModel?.cost?.multipliers ?? []) {
		if (rule?.when && evalGoCondition(rule.when, nowUtc)) {
			mult *= Number(rule.factor ?? 1.0);
		}
	}
	return mult;
}

function extractGoHeadroom(usageDoc: Record<string, any> | null, modelId: string): number | null {
	if (!usageDoc) return null;
	const sec = usageDoc.models ?? usageDoc.data;
	if (sec && typeof sec === "object" && modelId in sec) {
		const e = sec[modelId];
		if (typeof e?.remaining_pct === "number") return e.remaining_pct;
		if (typeof e?.remaining === "number" && typeof e?.limit === "number" && e.limit > 0) {
			return (100 * e.remaining) / e.limit;
		}
		if (typeof e?.used === "number" && typeof e?.limit === "number" && e.limit > 0) {
			return (100 * Math.max(0, e.limit - e.used)) / e.limit;
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// Core Pareto Engine
// ---------------------------------------------------------------------------

function estimateTaskUsd(
	inPrice: number,
	outPrice: number,
	cacheReadPrice: number | null,
	profile: TaskProfile,
	multiplier = 1.0,
): number {
	const cachedIn = profile.totalInputTokens * profile.cacheHitRate;
	const freshIn = profile.totalInputTokens * (1 - profile.cacheHitRate);
	const cPrice = cacheReadPrice ?? 0.25 * inPrice;
	return ((freshIn * inPrice + cachedIn * cPrice + profile.outputTokens * outPrice) / 1_000_000) * multiplier;
}

function estimateTimeSec(tps: number, ttft: number, profile: TaskProfile, tokScale: number): number {
	const outTok = profile.outputTokens * tokScale;
	const effTtft = Math.max(1.5, ttft * tokScale);
	return outTok / Math.max(tps, 1.0) + profile.reasoningTurns * effTtft;
}

function supportedEffortsForModel(
	model: ModelDescriptor,
	slug: string,
	goEntry: any | undefined,
	epoch: EpochEffortIndex,
	exclude: Set<ThinkingLevel>,
): ThinkingLevel[] {
	if (!model.reasoning) return ["off"];

	let raw: ThinkingLevel[] | null = model.supportedEfforts ? [...model.supportedEfforts] : null;

	const goEffs: unknown = goEntry?.capabilities?.reasoning?.effort;
	if (!raw && Array.isArray(goEffs) && goEffs.length > 0) {
		raw = goEffs
			.map((e) => EFFORT_ALIASES[String(e).toLowerCase()])
			.filter((e): e is ThinkingLevel => Boolean(e));
	}

	if (!raw && epoch.modelCurves.has(slug)) {
		raw = [...epoch.modelCurves.get(slug)!.keys()];
	}

	if (!raw && model.thinkingLevelMap) {
		raw = EFFORT_ORDER.filter((lvl) => model.thinkingLevelMap![lvl] !== null);
	}

	if (!raw || raw.length === 0) {
		raw = ["low", "medium", "high", "xhigh", "max"];
	}

	if (model.thinkingLevelMap) {
		const byMap = raw.filter((lvl) => model.thinkingLevelMap![lvl] !== null);
		if (byMap.length > 0) raw = byMap;
	}

	const deduped = [...new Set(raw)].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
	const filtered = deduped.filter((e) => !exclude.has(e));
	return filtered.length > 0 ? filtered : deduped;
}

function computeParetoAndRank<TRef>(candidates: Candidate<TRef>[], weights: Weights): Candidate<TRef>[] {
	if (candidates.length === 0) return [];

	for (let i = 0; i < candidates.length; i++) {
		const b = candidates[i];
		let dominated = false;
		for (let j = 0; j < candidates.length; j++) {
			if (i === j) continue;
			const a = candidates[j];
			if (
				a.perfScore >= b.perfScore &&
				a.effectiveCost <= b.effectiveCost &&
				a.estTimeSec <= b.estTimeSec &&
				(a.perfScore > b.perfScore ||
					a.effectiveCost < b.effectiveCost ||
					a.estTimeSec < b.estTimeSec)
			) {
				dominated = true;
				break;
			}
		}
		b.paretoOptimal = !dominated;
	}

	const perfs = candidates.map((c) => c.perfScore);
	const logCosts = candidates.map((c) => Math.log(Math.max(c.effectiveCost, 1e-9)));
	const logTimes = candidates.map((c) => Math.log(Math.max(c.estTimeSec, 1e-3)));

	const pMin = Math.min(...perfs);
	const pMax = Math.max(...perfs);
	const cMin = Math.min(...logCosts);
	const cMax = Math.max(...logCosts);
	const tMin = Math.min(...logTimes);
	const tMax = Math.max(...logTimes);

	const wSum = weights.performance + weights.cost + weights.time || 1;
	const wp = weights.performance / wSum;
	const wc = weights.cost / wSum;
	const wt = weights.time / wSum;

	for (let i = 0; i < candidates.length; i++) {
		const c = candidates[i];
		c.normPerf = pMax === pMin ? 1 : (c.perfScore - pMin) / (pMax - pMin);
		c.normCost = cMax === cMin ? 1 : (cMax - logCosts[i]) / (cMax - cMin);
		c.normTime = tMax === tMin ? 1 : (tMax - logTimes[i]) / (tMax - tMin);
		c.compositeScore = 100 * (wp * c.normPerf + wc * c.normCost + wt * c.normTime);
	}

	return [...candidates].sort(
		(a, b) => b.compositeScore - a.compositeScore || b.perfScore - a.perfScore,
	);
}

export class ParetoEngine {
	readonly ds: RawDataset;
	readonly cfg: ParetoConfig;
	readonly benchlm: BenchLMIndex;
	readonly epoch: EpochEffortIndex;
	readonly goById = new Map<string, any>();

	constructor(ds: RawDataset, cfg: ParetoConfig) {
		this.ds = ds;
		this.cfg = cfg;
		this.benchlm = new BenchLMIndex(ds, cfg);
		this.epoch = new EpochEffortIndex(ds.epochZip, this.benchlm);
		for (const gm of ds.goModels) {
			if (gm?.id) this.goById.set(gm.id, gm);
		}
	}

	/**
	 * Builds a default standalone ModelDescriptor list (for CLI / MCP / T3 Code
	 * when no host harness registry is attached):
	 * - Live OpenCode Go chat models
	 * - Claude Code subscription lineup
	 * - Codex subscription lineup
	 * - Major PAYG frontier models (Gemini 4, Claude 5.6/5.5/Fable, GPT-6.3/6.2, DeepSeek, Kimi, Qwen)
	 */
	buildStandaloneCatalog(): ModelDescriptor[] {
		const out: ModelDescriptor[] = [];

		// 1. Live OpenCode Go chat models
		for (const gm of this.ds.goModels) {
			if (gm?.type !== "chat") continue;
			if (!gm?.go?.monthly_usage) continue;
			out.push({
				provider: "opencode-go",
				id: gm.id,
				name: gm.name ?? gm.id,
				reasoning: Boolean(gm?.capabilities?.reasoning?.supported ?? true),
				cost: {
					input: gm?.cost?.text?.input?.price,
					output: gm?.cost?.text?.output?.price,
					cacheRead: gm?.cost?.text?.input?.cache?.read,
				},
			});
		}

		// 2. Claude Code subscription lineup
		for (const id of [
			"claude-opus-5-6",
			"claude-sonnet-5-6",
			"claude-fable-5-2",
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-haiku-5-5",
		]) {
			out.push({ provider: "claude-code", id, name: id, reasoning: true });
		}

		// 3. Codex subscription lineup
		for (const id of [
			"gpt-6.3-astra",
			"gpt-6.2-astra",
			"gpt-6.2-sol",
			"gpt-6.1-sol",
			"gpt-6.1-terra",
		]) {
			out.push({ provider: "codex", id, name: id, reasoning: true });
		}

		// 4. PAYG frontier lineup
		const paygSpecs: Array<[string, string]> = [
			["google-vertex", "gemini-4-neon"],
			["google-vertex", "gemini-4-carbon"],
			["google-vertex", "gemini-4-hydrogen"],
			["google-vertex", "gemini-4-argon"],
			["anthropic", "claude-opus-5-6"],
			["anthropic", "claude-sonnet-5-6"],
			["anthropic", "claude-fable-5-2"],
			["anthropic", "claude-opus-5-5"],
			["anthropic", "claude-sonnet-5-5"],
			["anthropic", "claude-haiku-5-5"],
			["openai", "gpt-6.3-astra"],
			["openai", "gpt-6.2-sol"],
			["openai", "gpt-6.2-astra"],
			["openrouter", "deepseek-v4.1-flash"],
			["openrouter", "kimi-k3.1-pro"],
			["openrouter", "qwen4-max"],
		];
		for (const [provider, id] of paygSpecs) {
			out.push({ provider, id, name: id, reasoning: true });
		}

		return out;
	}

	private buildPoolsForModels<TRef>(availableModels: ModelDescriptor<TRef>[]): Array<{
		pool: PoolConfig;
		models: ModelDescriptor<TRef>[];
	}> {
		const enabledPools = this.cfg.pools
			.filter((p) => p.enabled !== false)
			.sort((a, b) => a.priority - b.priority);

		const assigned = new Set<string>();
		const result: Array<{ pool: PoolConfig; models: ModelDescriptor<TRef>[] }> = [];

		for (const pool of enabledPools) {
			const provSet = new Set(pool.providers.map((p) => p.toLowerCase()));
			const exclude = new Set((pool.excludeModels ?? []).map((x) => x.toLowerCase()));
			const matched = availableModels.filter((m) => {
				const key = `${m.provider}/${m.id}`;
				if (assigned.has(key)) return false;
				if (!provSet.has(m.provider.toLowerCase())) return false;
				if (exclude.has(m.id.toLowerCase())) return false;
				return true;
			});
			for (const m of matched) assigned.add(`${m.provider}/${m.id}`);
			if (matched.length > 0) result.push({ pool, models: matched });
		}

		const unassigned = availableModels.filter((m) => !assigned.has(`${m.provider}/${m.id}`));
		if (unassigned.length > 0) {
			result.push({
				pool: {
					name: "other",
					providers: [...new Set(unassigned.map((m) => m.provider))],
					costMode: "payg",
					priority: 99,
					enabled: true,
					excludeEfforts: ["off", "minimal"],
				},
				models: unassigned,
			});
		}

		return result;
	}

	private buildPoolCandidates<TRef>(
		pool: PoolConfig,
		models: ModelDescriptor<TRef>[],
		nowUtc: Date,
		session?: SessionContext,
	): Candidate<TRef>[] {
		const excludeEfforts = new Set<ThinkingLevel>(pool.excludeEfforts ?? ["off", "minimal"]);

		let anchorUsd: number | null = null;
		if (pool.costMode === "subscription" && pool.useEpochCostForQuota) {
			for (const m of models) {
				const qw = pool.quotaWeights?.[m.id];
				if (qw !== undefined && Math.abs(qw - 1.0) < 1e-6) {
					const slug = this.benchlm.resolveSlug(m.id, m.name);
					if (slug) {
						const topEff = this.epoch.modelTopEffort.get(slug);
						const usd = topEff ? this.epoch.modelCurves.get(slug)?.get(topEff)?.epochCostUsd : null;
						if (usd && usd > 0) {
							anchorUsd = usd;
							break;
						}
					}
				}
			}
		}

		interface RawItem {
			model: ModelDescriptor<TRef>;
			effort: ThinkingLevel;
			effortSource: string;
			slug: string;
			perf: number;
			ceilingPerf: number;
			benchCount: number;
			details: Record<string, BenchDetail>;
			effCost: number;
			costLabel: string;
			taskUsd: number | null;
			cacheMissPenaltyUsd: number;
			prefillPenaltySec: number;
			decisionMode: SwitchDecisionMode;
			tps: number | null;
			ttft: number | null;
			tokScale: number;
			mult: number;
		}

		const rawItems: RawItem[] = [];

		for (const m of models) {
			const slug = this.benchlm.resolveSlug(m.id, m.name);
			if (!slug) continue;

			const { score: ceilingPerf, benchCount, details } = this.benchlm.agenticCodingScore(slug);
			if (ceilingPerf === null) continue;

			const goEntry = pool.costMode === "opencode-go" ? this.goById.get(m.id) : undefined;
			const sp = this.benchlm.speedBySlug.get(slug) ?? { tps: null, ttft: null };
			const efforts = supportedEffortsForModel(m, slug, goEntry, this.epoch, excludeEfforts);

			const benchPrice = this.benchlm.pricingBySlug.get(slug);
			const modelIn = m.cost?.input && m.cost.input > 0 ? m.cost.input : null;
			const modelOut = m.cost?.output && m.cost.output > 0 ? m.cost.output : null;
			const modelCache = m.cost?.cacheRead && m.cost.cacheRead > 0 ? m.cost.cacheRead : null;

			if (pool.costMode === "opencode-go") {
				const plan = pool.plan ?? "go";
				const capUsd: number | undefined =
					goEntry?.go?.monthly_usage?.[plan] ?? goEntry?.go?.monthly_usage?.go;
				if (!capUsd || capUsd <= 0) continue;

				const headroom = extractGoHeadroom(this.ds.goUsage, m.id);
				if (headroom !== null && headroom < (pool.minHeadroomPct ?? 5)) continue;

				const inP = Number(goEntry?.cost?.text?.input?.price ?? modelIn ?? 0);
				const outP = Number(goEntry?.cost?.text?.output?.price ?? modelOut ?? 0);
				const cacheP =
					typeof goEntry?.cost?.text?.input?.cache?.read === "number"
						? goEntry.cost.text.input.cache.read
						: modelCache;
				if (inP === 0 && outP === 0) continue;

				const mult = activeGoMultiplier(goEntry, nowUtc);
				const baseUsd = estimateTaskUsd(inP, outP, cacheP, this.cfg.taskProfile, mult);
				const remainingUsd = capUsd * (headroom !== null ? headroom / 100 : 1.0);

				for (const eff of efforts) {
					const adj = this.epoch.getAdjustment(slug, eff, efforts);
					const perf = Math.round(Math.max(0, Math.min(100, ceilingPerf + adj.perfDelta)) * 10) / 10;
					const cacheEval = evaluateCacheSwitch({
						session,
						targetProvider: m.provider,
						targetModelId: m.id,
						targetEffort: eff,
						targetInputPrice: inP,
						targetCacheReadPrice: cacheP,
						targetCacheWritePrice: m.cost?.cacheWrite ?? null,
						defaultSharedGroups: this.cfg.autoRoute.sharedCacheGroups,
					});
					const missUsd = cacheEval.cacheMissPenaltyUsd * mult;
					const taskUsd = baseUsd * adj.verbosityMult * adj.costRatio + missUsd;
					const burnPct = (100 * taskUsd) / Math.max(remainingUsd, 0.01);
					const multTag = mult > 1 ? ` ${mult.toFixed(0)}x` : "";
					const missTag = missUsd >= 0.005 ? " +miss" : "";
					rawItems.push({
						model: m,
						effort: eff,
						effortSource: adj.source,
						slug,
						perf,
						ceilingPerf,
						benchCount,
						details,
						effCost: burnPct,
						costLabel: `${burnPct.toFixed(3)}%/t ($${capUsd}${multTag}${missTag})`,
						taskUsd,
						cacheMissPenaltyUsd: missUsd,
						prefillPenaltySec: cacheEval.prefillPenaltySec,
						decisionMode: cacheEval.decisionMode,
						tps: sp.tps,
						ttft: sp.ttft,
						tokScale: adj.verbosityMult * adj.tokRatio,
						mult,
					});
				}
			} else if (pool.costMode === "subscription") {
				const inP = modelIn ?? benchPrice?.input ?? 2;
				const outP = modelOut ?? benchPrice?.output ?? 10;
				const cacheP = modelCache ?? benchPrice?.cacheRead ?? null;
				const refBaselineUsd = estimateTaskUsd(4, 20, 0.2, this.cfg.taskProfile);
				const baseQw =
					pool.quotaWeights?.[m.id] ??
					Math.max(
						0.05,
						estimateTaskUsd(inP, outP, cacheP, this.cfg.taskProfile) / refBaselineUsd,
					);

				for (const eff of efforts) {
					const adj = this.epoch.getAdjustment(slug, eff, efforts);
					const perf = Math.round(Math.max(0, Math.min(100, ceilingPerf + adj.perfDelta)) * 10) / 10;
					const cacheEval = evaluateCacheSwitch({
						session,
						targetProvider: m.provider,
						targetModelId: m.id,
						targetEffort: eff,
						targetInputPrice: inP,
						targetCacheReadPrice: cacheP,
						targetCacheWritePrice: m.cost?.cacheWrite ?? null,
						defaultSharedGroups: this.cfg.autoRoute.sharedCacheGroups,
					});
					const baseEffQw =
						pool.useEpochCostForQuota && anchorUsd && adj.epochCostUsd !== null
							? adj.epochCostUsd / anchorUsd
							: baseQw * adj.costRatio;
					const penaltyQw = cacheEval.cacheMissPenaltyUsd / Math.max(refBaselineUsd, 0.05);
					const effQw = baseEffQw + penaltyQw;
					const missTag = cacheEval.cacheMissPenaltyUsd >= 0.005 ? " +miss" : "";
					rawItems.push({
						model: m,
						effort: eff,
						effortSource: adj.source,
						slug,
						perf,
						ceilingPerf,
						benchCount,
						details,
						effCost: effQw,
						costLabel: `${effQw.toFixed(2)}x quota${missTag}`,
						taskUsd:
							adj.epochCostUsd !== null ? adj.epochCostUsd + cacheEval.cacheMissPenaltyUsd : null,
						cacheMissPenaltyUsd: cacheEval.cacheMissPenaltyUsd,
						prefillPenaltySec: cacheEval.prefillPenaltySec,
						decisionMode: cacheEval.decisionMode,
						tps: sp.tps,
						ttft: sp.ttft,
						tokScale: adj.verbosityMult * adj.tokRatio,
						mult: 1.0,
					});
				}
			} else {
				const inP = modelIn ?? benchPrice?.input;
				const outP = modelOut ?? benchPrice?.output;
				if (inP === null || inP === undefined || outP === null || outP === undefined) continue;
				const cacheP = modelCache ?? benchPrice?.cacheRead ?? null;
				const baseUsd = estimateTaskUsd(inP, outP, cacheP, this.cfg.taskProfile);

				for (const eff of efforts) {
					const adj = this.epoch.getAdjustment(slug, eff, efforts);
					const perf = Math.round(Math.max(0, Math.min(100, ceilingPerf + adj.perfDelta)) * 10) / 10;
					const cacheEval = evaluateCacheSwitch({
						session,
						targetProvider: m.provider,
						targetModelId: m.id,
						targetEffort: eff,
						targetInputPrice: inP,
						targetCacheReadPrice: cacheP,
						targetCacheWritePrice: m.cost?.cacheWrite ?? null,
						defaultSharedGroups: this.cfg.autoRoute.sharedCacheGroups,
					});
					const taskUsd = baseUsd * adj.verbosityMult * adj.costRatio + cacheEval.cacheMissPenaltyUsd;
					const missTag =
						cacheEval.cacheMissPenaltyUsd >= 0.005
							? ` (+$${cacheEval.cacheMissPenaltyUsd.toFixed(2)} miss)`
							: "";
					rawItems.push({
						model: m,
						effort: eff,
						effortSource: adj.source,
						slug,
						perf,
						ceilingPerf,
						benchCount,
						details,
						effCost: taskUsd,
						costLabel: `$${taskUsd.toFixed(3)}/t${missTag}`,
						taskUsd,
						cacheMissPenaltyUsd: cacheEval.cacheMissPenaltyUsd,
						prefillPenaltySec: cacheEval.prefillPenaltySec,
						decisionMode: cacheEval.decisionMode,
						tps: sp.tps,
						ttft: sp.ttft,
						tokScale: adj.verbosityMult * adj.tokRatio,
						mult: 1.0,
					});
				}
			}
		}

		const speedBySlug = new Map<string, { tps: number | null; ttft: number | null }>();
		for (const it of rawItems) speedBySlug.set(it.slug, { tps: it.tps, ttft: it.ttft });
		const knownTps = [...speedBySlug.values()].map((v) => v.tps).filter((x): x is number => x !== null);
		const knownTtft = [...speedBySlug.values()].map((v) => v.ttft).filter((x): x is number => x !== null);
		const fallbackTps = knownTps.length > 0 ? median(knownTps) : 80;
		const fallbackTtft = knownTtft.length > 0 ? median(knownTtft) : 55;

		return rawItems.map((it) => {
			const timeEstimated = it.tps === null;
			const tpsEff = it.tps ?? fallbackTps;
			const ttftEff = it.ttft ?? fallbackTtft;
			const estTimeSec =
				estimateTimeSec(tpsEff, ttftEff, this.cfg.taskProfile, it.tokScale) + it.prefillPenaltySec;
			return {
				pool: pool.name,
				costMode: pool.costMode,
				model: it.model,
				effort: it.effort,
				effortSource: it.effortSource,
				benchlmSlug: it.slug,
				perfScore: it.perf,
				ceilingPerfScore: it.ceilingPerf,
				benchCount: it.benchCount,
				benchDetails: it.details,
				effectiveCost: it.effCost,
				costLabel: it.costLabel,
				taskUsd: it.taskUsd,
				cacheMissPenaltyUsd: it.cacheMissPenaltyUsd,
				decisionMode: it.decisionMode,
				tps: it.tps,
				ttft: it.ttft,
				estTimeSec,
				timeEstimated,
				peakMultiplier: it.mult,
				paretoOptimal: false,
				normPerf: 0,
				normCost: 0,
				normTime: 0,
				compositeScore: 0,
			};
		});
	}

	route<TRef = unknown>(
		availableModels: ModelDescriptor<TRef>[],
		opts: RouteOptions & { limitStore?: LimitStore },
	): RouteResult<TRef> {
		const nowUtc = opts.nowUtc ?? new Date();
		const nowMs = nowUtc.getTime();
		const parkedModels: RouteResult<TRef>["parkedModels"] = [];
		const unparkedModels: ModelDescriptor<TRef>[] = [];

		for (const m of availableModels) {
			const cd = opts.limitStore?.getBlockingCooldown(m.provider, m.id, nowMs) ?? null;
			if (cd) {
				parkedModels.push({ provider: m.provider, modelId: m.id, cooldown: cd });
			} else {
				unparkedModels.push(m);
			}
		}

		const built = this.buildPoolsForModels(unparkedModels);
		const activePools = built.map((b) => b.pool);
		const poolRankings = new Map<string, Candidate<TRef>[]>();
		const skippedPools: Array<{ pool: string; reason: string }> = [];

		if (opts.limitStore && (!opts.poolFilter || opts.poolFilter === "all")) {
			const builtNames = new Set(activePools.map((p) => p.name));
			for (const pool of this.cfg.pools
				.filter((p) => p.enabled !== false)
				.sort((a, b) => a.priority - b.priority)) {
				if (builtNames.has(pool.name)) continue;
				const provSet = new Set(pool.providers.map((p) => p.toLowerCase()));
				const parkedInPool = parkedModels.filter((pm) => provSet.has(pm.provider.toLowerCase()));
				if (parkedInPool.length > 0) {
					skippedPools.push({
						pool: pool.name,
						reason: `all ${parkedInPool.length} model(s) on cooldown`,
					});
				}
			}
		}

		const targetPools =
			opts.poolFilter && opts.poolFilter !== "all"
				? built.filter((b) => b.pool.name === opts.poolFilter)
				: built;

		let selected: Candidate<TRef> | null = null;
		let chosenPool: string | null = null;

		for (const { pool, models } of targetPools) {
			let cands = this.buildPoolCandidates(pool, models, nowUtc, opts.session);
			if (opts.efforts && opts.efforts.length > 0) {
				const allowed = new Set(opts.efforts);
				cands = cands.filter((c) => allowed.has(c.effort));
			}
			if (opts.maxEffort) {
				const maxIdx = EFFORT_ORDER.indexOf(opts.maxEffort);
				if (maxIdx >= 0) {
					const byModel = new Map<string, Candidate<TRef>[]>();
					for (const c of cands) {
						const k = `${c.model.provider}/${c.model.id}`;
						const arr = byModel.get(k) ?? [];
						arr.push(c);
						byModel.set(k, arr);
					}
					const capped: Candidate<TRef>[] = [];
					for (const group of byModel.values()) {
						const within = group.filter((c) => EFFORT_ORDER.indexOf(c.effort) <= maxIdx);
						if (within.length > 0) {
							capped.push(...within);
						} else {
							group.sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
							capped.push(group[0]);
						}
					}
					cands = capped;
				}
			}
			if (opts.minPerf !== undefined) {
				cands = cands.filter((c) => c.perfScore >= opts.minPerf!);
			}
			const ranked = computeParetoAndRank(cands, opts.weights);
			poolRankings.set(pool.name, ranked);

			const eligible = opts.frontierOnly ? ranked.filter((c) => c.paretoOptimal) : ranked;
			if (!selected && eligible.length > 0) {
				selected = eligible[0];
				chosenPool = pool.name;
			} else if (!selected) {
				skippedPools.push({
					pool: pool.name,
					reason:
						opts.minPerf !== undefined
							? `no (model, effort) meets min-perf ${opts.minPerf}`
							: "no matching models",
				});
			}
		}

		if (opts.poolFilter === "all") {
			const allCands = [...poolRankings.values()].flat();
			const combined = computeParetoAndRank(
				allCands.map((c) => ({ ...c })),
				opts.weights,
			);
			poolRankings.set("all", combined);
		}

		return { selected, chosenPool, skippedPools, parkedModels, poolRankings, activePools };
	}

	formatInspect(modelIdOrSlug: string, modelName?: string): string {
		let slug = this.benchlm.resolveSlug(modelIdOrSlug, modelName);
		if (!slug) {
			const q = normSlug(modelIdOrSlug);
			const match = [...this.benchlm.bySlug.keys()]
				.filter((k) => k.includes(q))
				.sort((a, b) => a.length - b.length)[0];
			slug = match ?? null;
		}
		if (!slug) return `Model "${modelIdOrSlug}" not found in BenchLM catalog.`;

		const { score, benchCount, details } = this.benchlm.agenticCodingScore(slug);
		const sp = this.benchlm.speedBySlug.get(slug);
		const pr = this.benchlm.pricingBySlug.get(slug);
		const lines: string[] = [
			`BenchLM Slug:    ${slug}`,
			`Ceiling AgtCod:  ${score ?? "n/a"} / 100 (${benchCount} agentic-coding benchmarks)`,
			`BenchLM Comp:    agentic=${this.benchlm.lbAgentic.get(slug) ?? "-"} | coding=${this.benchlm.lbCoding.get(slug) ?? "-"}`,
			`Speed:           ${sp?.tps ? `${sp.tps} tok/s` : "unmeasured"} | ttft=${sp?.ttft ?? "-"}s`,
			`Pricing:         in=$${pr?.input ?? "-"}/1M | out=$${pr?.output ?? "-"}/1M | cache=$${pr?.cacheRead ?? "-"}/1M`,
			"",
			"Benchmarks:",
		];

		const detailEntries = Object.entries(details);
		if (detailEntries.length === 0) {
			lines.push("  (none matched; using BenchLM agentic+coding composite prior)");
		} else {
			for (const [bname, info] of detailEntries) {
				lines.push(
					`  ${bname.padEnd(18)} raw=${info.raw.toFixed(1).padStart(5)}  aligned=${info.aligned.toFixed(1).padStart(5)}  z=${(info.z >= 0 ? "+" : "") + info.z.toFixed(2)}  w=${info.weight.toFixed(1)}`,
				);
			}
		}

		const curve = this.epoch.modelCurves.get(slug);
		const efforts: ThinkingLevel[] = curve
			? [...curve.keys()].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))
			: ["low", "medium", "high", "xhigh", "max"];

		lines.push("", `Effort Curve (${curve ? "Epoch AI empirical sweep" : "empirical fallback prior"}):`);
		for (const eff of efforts) {
			const adj = this.epoch.getAdjustment(slug, eff, efforts);
			const pEff = Math.round(Math.max(0, Math.min(100, (score ?? 0) + adj.perfDelta)) * 10) / 10;
			const usd = adj.epochCostUsd !== null ? `  $${adj.epochCostUsd.toFixed(2)}` : "";
			lines.push(
				`  ${eff.padEnd(7)} AgtCod=${pEff.toFixed(1).padStart(5)} (${(adj.perfDelta >= 0 ? "+" : "") + adj.perfDelta.toFixed(1).padStart(5)})  cost=${adj.costRatio.toFixed(2)}x  tok=${adj.tokRatio.toFixed(2)}x${usd}  [${adj.source}]`,
			);
		}

		return lines.join("\n");
	}
}

export function serializeCandidate<TRef>(c: Candidate<TRef>): Record<string, unknown> {
	return {
		pool: c.pool,
		costMode: c.costMode,
		provider: c.model.provider,
		modelId: c.model.id,
		effort: c.effort,
		effortSource: c.effortSource,
		benchlmSlug: c.benchlmSlug,
		paretoOptimal: c.paretoOptimal,
		compositeScore: Math.round(c.compositeScore * 100) / 100,
		agenticCodingScore: c.perfScore,
		ceilingAgenticCodingScore: c.ceilingPerfScore,
		benchCount: c.benchCount,
		effectiveCost: Math.round(c.effectiveCost * 1_000_000) / 1_000_000,
		costLabel: c.costLabel,
		taskUsd: c.taskUsd !== null ? Math.round(c.taskUsd * 100_000) / 100_000 : null,
		cacheMissPenaltyUsd: Math.round(c.cacheMissPenaltyUsd * 100_000) / 100_000,
		decisionMode: c.decisionMode,
		tokensPerSecond: c.tps,
		ttftSec: c.ttft,
		estTimeSec: Math.round(c.estTimeSec * 10) / 10,
		peakMultiplier: c.peakMultiplier,
		axesNormalized: {
			performance: Math.round(c.normPerf * 1000) / 1000,
			cost: Math.round(c.normCost * 1000) / 1000,
			time: Math.round(c.normTime * 1000) / 1000,
		},
	};
}
