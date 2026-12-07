/**
 * Deterministic cache-aware mid-session switching math.
 *
 * Models the real cost and prefill-latency penalty of switching models mid-conversation
 * versus staying on the warm model (optionally shifting only `reasoning_effort`, which
 * preserves 100% of prompt cache) or switching within a shared-cache model family
 * (e.g. Anthropic Fable <-> Opus).
 */

import type { SessionContext, SwitchDecisionMode, ThinkingLevel } from "./types.ts";

/** Approximate cold prompt-prefill throughput (tokens/sec) for latency penalty estimation. */
const DEFAULT_COLD_PREFILL_TPS = 80_000;

export const DEFAULT_SHARED_CACHE_GROUPS: string[][] = [
	["claude-fable-5-2", "claude-opus-5-5"],
];

export interface CacheSwitchEvaluation {
	decisionMode: SwitchDecisionMode;
	isCacheWarm: boolean;
	cacheMissPenaltyUsd: number;
	prefillPenaltySec: number;
}

function normId(s: string): string {
	return s.trim().toLowerCase();
}

export function sharesCachePrefix(
	currentProvider: string,
	currentModelId: string,
	targetProvider: string,
	targetModelId: string,
	sharedCacheGroups: string[][] = DEFAULT_SHARED_CACHE_GROUPS,
): { sameModel: boolean; sharedFamily: boolean } {
	if (normId(currentProvider) !== normId(targetProvider)) {
		return { sameModel: false, sharedFamily: false };
	}
	const cur = normId(currentModelId);
	const tgt = normId(targetModelId);
	if (cur === tgt) {
		return { sameModel: true, sharedFamily: true };
	}
	for (const group of sharedCacheGroups) {
		const normGroup = group.map(normId);
		const curMatch = normGroup.some((g) => cur === g || cur.startsWith(`${g}-`) || g.startsWith(`${cur}-`));
		const tgtMatch = normGroup.some((g) => tgt === g || tgt.startsWith(`${g}-`) || g.startsWith(`${tgt}-`));
		if (curMatch && tgtMatch) {
			return { sameModel: false, sharedFamily: true };
		}
	}
	return { sameModel: false, sharedFamily: false };
}

export function evaluateCacheSwitch(params: {
	session?: SessionContext;
	targetProvider: string;
	targetModelId: string;
	targetEffort: ThinkingLevel;
	targetInputPrice: number;
	targetCacheReadPrice: number | null;
	targetCacheWritePrice?: number | null;
	defaultSharedGroups?: string[][];
}): CacheSwitchEvaluation {
	const { session } = params;
	const ctxTokens = session?.contextTokens ?? 0;

	if (!session?.currentProvider || !session?.currentModelId || ctxTokens <= 0) {
		return {
			decisionMode: "cold-route",
			isCacheWarm: false,
			cacheMissPenaltyUsd: 0,
			prefillPenaltySec: 0,
		};
	}

	const groups = session.sharedCacheGroups ?? params.defaultSharedGroups ?? DEFAULT_SHARED_CACHE_GROUPS;
	const { sameModel, sharedFamily } = sharesCachePrefix(
		session.currentProvider,
		session.currentModelId,
		params.targetProvider,
		params.targetModelId,
		groups,
	);

	if (sameModel) {
		const isShift =
			session.currentEffort !== undefined && session.currentEffort !== params.targetEffort;
		return {
			decisionMode: isShift ? "effort-shift" : "stay-same",
			isCacheWarm: true,
			cacheMissPenaltyUsd: 0,
			prefillPenaltySec: 0,
		};
	}

	if (sharedFamily) {
		return {
			decisionMode: "shared-cache-switch",
			isCacheWarm: true,
			cacheMissPenaltyUsd: 0,
			prefillPenaltySec: 0,
		};
	}

	const freshOrWritePrice = Math.max(
		params.targetInputPrice,
		params.targetCacheWritePrice ?? params.targetInputPrice,
	);
	const cacheReadPrice = params.targetCacheReadPrice ?? params.targetInputPrice * 0.25;
	const deltaPerMillion = Math.max(0, freshOrWritePrice - cacheReadPrice);
	const cacheMissPenaltyUsd = (ctxTokens / 1_000_000) * deltaPerMillion;
	const prefillPenaltySec = ctxTokens / DEFAULT_COLD_PREFILL_TPS;

	return {
		decisionMode: "cold-switch",
		isCacheWarm: false,
		cacheMissPenaltyUsd,
		prefillPenaltySec,
	};
}
