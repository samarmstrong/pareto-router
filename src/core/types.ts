/**
 * Harness-agnostic core types for pareto-router.
 * Zero external or harness-specific imports.
 */

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const EFFORT_ORDER: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export interface Weights {
	performance: number;
	cost: number;
	time: number;
}

export interface BenchmarkSpec {
	category: string;
	weight: number;
}

export interface TaskProfile {
	totalInputTokens: number;
	cacheHitRate: number;
	outputTokens: number;
	reasoningTurns: number;
}

export type CostMode = "opencode-go" | "subscription" | "payg";

export interface PoolConfig {
	name: string;
	/** Provider IDs matched into this pool (e.g. ["opencode-go"], ["claude-code", "codex"], ["anthropic", "google-vertex"]) */
	providers: string[];
	costMode: CostMode;
	/** Lower number = higher routing priority */
	priority: number;
	enabled?: boolean;
	/** OpenCode Go plan tier ("go" | "go-plus" | "go-teams") */
	plan?: string;
	/** Minimum remaining Go headroom % before skipping a model */
	minHeadroomPct?: number;
	/** For subscription pools, normalize quota burn via Epoch AI measured cost when available */
	useEpochCostForQuota?: boolean;
	/** Optional per-model relative quota weights (at ceiling effort) for subscription pools */
	quotaWeights?: Record<string, number>;
	/** Optional model IDs to exclude from this pool */
	excludeModels?: string[];
	/** Optional effort levels to exclude */
	excludeEfforts?: ThinkingLevel[];
}

export interface ParetoConfig {
	weights: Weights;
	presets: Record<string, Weights>;
	autoRouteOnStart: boolean;
	defaultMinPerf: number | null;
	softLimitAvoidPct: number;
	autoFallbackOn429: boolean;
	taskProfile: TaskProfile;
	agenticBenchmarks: Record<string, BenchmarkSpec>;
	priorShrinkageWeight: number;
	pools: PoolConfig[];
}

export interface ModelCostSpec {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

/**
 * Minimal harness-neutral model descriptor passed into ParetoEngine.
 * Adapters (Pi, OpenCode, CLI, MCP) attach their native handle in `ref`.
 */
export interface ModelDescriptor<TRef = unknown> {
	provider: string;
	id: string;
	name?: string;
	reasoning: boolean;
	cost?: ModelCostSpec;
	/** Explicit supported efforts (optional; falls back to Go/Epoch/default ladder) */
	supportedEfforts?: ThinkingLevel[];
	/** Harness-specific map where `null` marks an unsupported level (e.g. Pi thinkingLevelMap) */
	thinkingLevelMap?: Record<string, unknown>;
	/** Native harness model object preserved verbatim on returned Candidates */
	ref?: TRef;
}

export interface BenchDetail {
	raw: number;
	z: number;
	aligned: number;
	weight: number;
}

export interface BenchStat {
	xMu: number;
	xSd: number;
	yMu: number;
	ySd: number;
	n: number;
}

export interface EffortAdjustment {
	perfDelta: number;
	costRatio: number;
	tokRatio: number;
	verbosityMult: number;
	epochCostUsd: number | null;
	source: string;
}

export interface CooldownEntry {
	key: string;
	scope: "provider" | "model";
	provider?: string;
	modelId?: string;
	untilMs: number;
	reason: string;
	source: "auto-429" | "auto-header" | "manual";
	updatedAt: number;
}

export interface RateLimitWindow {
	label: string;
	utilizationPct: number;
	resetAtMs?: number;
}

export interface ProviderLimitSnapshot {
	provider: string;
	status?: string;
	claim?: string;
	windows: RateLimitWindow[];
	updatedAt: number;
}

export interface Candidate<TRef = unknown> {
	pool: string;
	costMode: CostMode;
	model: ModelDescriptor<TRef>;
	effort: ThinkingLevel;
	effortSource: string;
	benchlmSlug: string;
	perfScore: number;
	ceilingPerfScore: number;
	benchCount: number;
	benchDetails: Record<string, BenchDetail>;
	effectiveCost: number;
	costLabel: string;
	taskUsd: number | null;
	tps: number | null;
	ttft: number | null;
	estTimeSec: number;
	timeEstimated: boolean;
	peakMultiplier: number;
	paretoOptimal: boolean;
	normPerf: number;
	normCost: number;
	normTime: number;
	compositeScore: number;
}

export interface RouteOptions {
	weights: Weights;
	poolFilter?: string;
	minPerf?: number;
	efforts?: ThinkingLevel[];
	frontierOnly?: boolean;
	nowUtc?: Date;
}

export interface RouteResult<TRef = unknown> {
	selected: Candidate<TRef> | null;
	chosenPool: string | null;
	skippedPools: Array<{ pool: string; reason: string }>;
	parkedModels: Array<{ provider: string; modelId: string; cooldown: CooldownEntry }>;
	poolRankings: Map<string, Candidate<TRef>[]>;
	activePools: PoolConfig[];
}
