import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ParetoConfig, PoolConfig } from "./types.ts";

export function getHomeStateDir(): string {
	return process.env.PARETO_ROUTER_HOME || join(homedir(), ".pareto-router");
}

export function getGlobalConfigPath(): string {
	return join(getHomeStateDir(), "config.json");
}

/**
 * Default pool stack for meta-harnesses / CLI / MCP (can route across
 * OpenCode Go, Claude Code sub, Codex CLI sub, and PAYG APIs).
 */
export const META_DEFAULT_POOLS: PoolConfig[] = [
	{
		name: "opencode-go",
		providers: ["opencode-go", "opencode"],
		costMode: "opencode-go",
		priority: 1,
		enabled: true,
		plan: "go",
		minHeadroomPct: 5,
		excludeEfforts: ["off", "minimal"],
		excludeModels: [
			"iceman-contributor-free",
			"beam-contributor",
			"jev-1.14",
			"gemini-decision-1",
			"gpt-6-luna-decision",
		],
	},
	{
		name: "subs",
		providers: ["claude-code", "codex", "openai-codex"],
		costMode: "subscription",
		priority: 2,
		enabled: true,
		useEpochCostForQuota: true,
		excludeEfforts: ["off", "minimal"],
		quotaWeights: {
			"claude-opus-5-6": 1.31,
			"claude-sonnet-5-6": 0.53,
			"claude-fable-5-2": 4.05,
			"claude-opus-5-5": 1.0,
			"claude-sonnet-5-5": 0.73,
			"claude-haiku-5-5": 0.1,
			"gpt-6.3-astra": 0.96,
			"gpt-6.2-astra": 1.0,
			"gpt-6.2-sol": 0.25,
			"gpt-6.1-sol": 0.25,
			"gpt-6.1-terra": 0.12,
			"gpt-6-3-astra": 0.96,
			"gpt-6-2-astra": 1.0,
			"gpt-6-2-sol": 0.25,
			"gpt-6-1-sol": 0.25,
			"gpt-6-1-terra": 0.12,
		},
	},
	{
		name: "payg",
		providers: [
			"anthropic",
			"vertex-anthropic",
			"google-vertex",
			"google",
			"google-gemini-cli",
			"openai",
			"openrouter",
		],
		costMode: "payg",
		priority: 3,
		enabled: true,
		excludeEfforts: ["off", "minimal"],
	},
];

/**
 * Default pool stack for Pi (where Anthropic is PAYG API pricing, not a Claude Code sub).
 */
export const PI_DEFAULT_POOLS: PoolConfig[] = [
	META_DEFAULT_POOLS[0],
	{
		name: "codex-sub",
		providers: ["openai-codex"],
		costMode: "subscription",
		priority: 2,
		enabled: true,
		excludeEfforts: ["off", "minimal"],
		quotaWeights: {
			"gpt-6.3-astra": 0.96,
			"gpt-6.2-astra": 1.0,
			"gpt-6.2-sol": 0.25,
			"gpt-6.1-sol": 0.25,
			"gpt-6.1-terra": 0.12,
			"gpt-6-3-astra": 0.96,
			"gpt-6-2-astra": 1.0,
			"gpt-6-2-sol": 0.25,
			"gpt-6-1-sol": 0.25,
			"gpt-6-1-terra": 0.12,
		},
	},
	META_DEFAULT_POOLS[2],
];

export function makeDefaultConfig(mode: "meta" | "pi" = "meta"): ParetoConfig {
	return {
		weights: { performance: 60, cost: 25, time: 15 },
		presets: {
			balanced: { performance: 60, cost: 25, time: 15 },
			hard: { performance: 80, cost: 12, time: 8 },
			fast: { performance: 35, cost: 15, time: 50 },
			stretch: { performance: 30, cost: 60, time: 10 },
		},
		autoRouteOnStart: false,
		defaultMinPerf: null,
		softLimitAvoidPct: 98,
		autoFallbackOn429: true,
		autoRoute: {
			mode: "off",
			mechanicalThreshold: 0.9,
			hardThreshold: 0.55,
			correctionThreshold: 0.7,
			hardMinPerf: null,
			classifierModel: null,
			systemOneUrl: null,
			sharedCacheGroups: [["claude-fable-5-2", "claude-opus-5-5"]],
			telemetryEnabled: true,
		},
		taskProfile: {
			totalInputTokens: 250_000,
			cacheHitRate: 0.85,
			outputTokens: 12_000,
			reasoningTurns: 2,
		},
		agenticBenchmarks: {
			terminalBench41: { category: "agentic", weight: 3.0 },
			frontierSweV2: { category: "coding", weight: 2.5 },
			frontierCode2: { category: "coding", weight: 2.5 },
			deepSwe: { category: "coding", weight: 2.0 },
			nl2Repo: { category: "coding", weight: 1.5 },
			cursorBench41: { category: "coding", weight: 1.5 },
			cursorBench40: { category: "coding", weight: 1.2 },
			swePro: { category: "coding", weight: 1.0 },
			sweRebench: { category: "coding", weight: 1.0 },
		},
		priorShrinkageWeight: 1.5,
		pools: structuredClone(mode === "pi" ? PI_DEFAULT_POOLS : META_DEFAULT_POOLS),
	};
}

export function ensureGlobalConfig(mode: "meta" | "pi" = "meta", path = getGlobalConfigPath()): string {
	if (!existsSync(path)) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(makeDefaultConfig(mode), null, 2) + "\n", "utf-8");
	}
	return path;
}

export function loadConfig(options: {
	cwd?: string;
	mode?: "meta" | "pi";
	extraPaths?: string[];
} = {}): ParetoConfig {
	const cwd = options.cwd ?? process.cwd();
	const mode = options.mode ?? "meta";
	let merged = makeDefaultConfig(mode);

	const candidatePaths = [
		getGlobalConfigPath(),
		...(options.extraPaths ?? []),
		join(cwd, ".pareto-router.json"),
		join(cwd, ".pi", "pareto-router.json"),
	];

	for (const p of candidatePaths) {
		if (!existsSync(p)) continue;
		try {
			const parsed = JSON.parse(readFileSync(p, "utf-8")) as Partial<ParetoConfig>;
			merged = {
				...merged,
				...parsed,
				weights: { ...merged.weights, ...(parsed.weights ?? {}) },
				presets: { ...merged.presets, ...(parsed.presets ?? {}) },
				autoRoute: { ...merged.autoRoute, ...(parsed.autoRoute ?? {}) },
				taskProfile: { ...merged.taskProfile, ...(parsed.taskProfile ?? {}) },
				agenticBenchmarks: { ...merged.agenticBenchmarks, ...(parsed.agenticBenchmarks ?? {}) },
				pools: parsed.pools ?? merged.pools,
			};
		} catch (err) {
			console.error(`[pareto-router] Failed to parse config at ${p}: ${err}`);
		}
	}

	return merged;
}
