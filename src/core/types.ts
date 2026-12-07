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

export type AutoRouteMode = "off" | "shadow" | "effort-only" | "auto";

export type TaskClass = "mechanical" | "standard" | "hard";

export type SwitchDecisionMode =
	| "cold-route"
	| "stay-same"
	| "effort-shift"
	| "shared-cache-switch"
	| "cold-switch";

export interface SessionContext {
	currentProvider?: string;
	currentModelId?: string;
	currentEffort?: ThinkingLevel;
	/** Warm context size in tokens (0 or undefined = cold start / post-compaction). */
	contextTokens?: number;
	/** Optional override for model groups that share prompt-cache prefixes on the same provider. */
	sharedCacheGroups?: string[][];
}

export interface AutoRouteConfig {
	mode: AutoRouteMode;
	/** Minimum calibrated P(mechanical) required before downgrading (default 0.90). */
	mechanicalThreshold: number;
	/** Calibrated P(hard) threshold to escalate to hard preset (default 0.55). */
	hardThreshold: number;
	/** Calibrated P(is_correction) threshold that forces escalation to hard (default 0.70). */
	correctionThreshold: number;
	/** Optional minPerf floor applied on hard/escalated turns. */
	hardMinPerf: number | null;
	/** Optional preferred classifier model (e.g. "opencode-go/jev-1.14" or "typesafe/jev-latest"). */
	classifierModel: string | null;
	/** Optional custom System One REST URL (defaults to TypeSafe or OpenCode Go when keys are present). */
	systemOneUrl: string | null;
	/** Groups of model IDs that share prompt-cache prefixes within the same provider. */
	sharedCacheGroups: string[][];
	/** Whether to persist shadow/auto turn telemetry to ~/.pareto-router/telemetry.jsonl. */
	telemetryEnabled: boolean;
}

export interface TaskClassification {
	taskClass: TaskClass;
	confidence: number;
	probabilities: Record<TaskClass, number>;
	isCorrection: boolean;
	correctionConfidence: number;
	source: string;
	latencyMs: number;
}

export interface AutoRouteDirective {
	effectiveClass: TaskClass;
	reason: string;
	preset: string;
	weights: Weights;
	minPerf?: number;
	maxEffort?: ThinkingLevel;
	allowModelSwitch: boolean;
}

export interface TurnTelemetryEntry {
	id: string;
	timestamp: string;
	sessionId: string;
	turnIndex: number;
	mode: AutoRouteMode;
	promptPreview: string;
	contextTokens: number;
	classification: TaskClassification;
	directive: {
		effectiveClass: TaskClass;
		preset: string;
		reason: string;
	};
	actual: {
		provider: string;
		modelId: string;
		effort: ThinkingLevel;
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		costUsd: number;
		wallSec: number;
		hadError: boolean;
	};
	recommended: {
		provider: string;
		modelId: string;
		effort: ThinkingLevel;
		decisionMode: SwitchDecisionMode;
		cacheMissPenaltyUsd: number;
		estCostUsd: number | null;
		estTimeSec: number;
		perfScore: number;
	} | null;
	counterfactualDeltaUsd: number | null;
	nextTurnWasCorrection?: boolean;
}

export interface TelemetrySummary {
	totalTurns: number;
	sinceIso: string | null;
	byClass: Record<TaskClass, number>;
	highConfMechanicalCount: number;
	byDecisionMode: Record<SwitchDecisionMode, number>;
	totalActualCostUsd: number;
	totalCounterfactualCostUsd: number;
	estimatedSavingsUsd: number;
	estimatedSavingsPct: number;
	cacheMissesAvoided: number;
	correctionStats: {
		evaluatedTurns: number;
		overallCorrectionRatePct: number;
		downgradeTurns: number;
		downgradeCorrectionRatePct: number;
	};
}

export interface ParetoConfig {
	weights: Weights;
	presets: Record<string, Weights>;
	autoRouteOnStart: boolean;
	defaultMinPerf: number | null;
	softLimitAvoidPct: number;
	autoFallbackOn429: boolean;
	autoRoute: AutoRouteConfig;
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
	cacheMissPenaltyUsd: number;
	decisionMode: SwitchDecisionMode;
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
	maxEffort?: ThinkingLevel;
	frontierOnly?: boolean;
	nowUtc?: Date;
	session?: SessionContext;
}

export interface RouteResult<TRef = unknown> {
	selected: Candidate<TRef> | null;
	chosenPool: string | null;
	skippedPools: Array<{ pool: string; reason: string }>;
	parkedModels: Array<{ provider: string; modelId: string; cooldown: CooldownEntry }>;
	poolRankings: Map<string, Candidate<TRef>[]>;
	activePools: PoolConfig[];
}
