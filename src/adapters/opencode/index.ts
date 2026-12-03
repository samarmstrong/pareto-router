/**
 * OpenCode Adapter for pareto-router.
 * Reuses the exact same `src/core/` scoring engine, BenchLM/Epoch/Go cache,
 * and shared `~/.pareto-router/limits.json` cooldown store.
 *
 * Can be imported directly as a library helper or wired as an OpenCode plugin
 * (see https://opencode.ai/docs/plugins/).
 */

import {
	type Candidate,
	LimitStore,
	loadConfig,
	loadDatasets,
	ParetoEngine,
	type ThinkingLevel,
	type Weights,
} from "../../core/index.ts";

export interface OpenCodePickOptions {
	preset?: string;
	weights?: Weights;
	minPerf?: number;
	efforts?: ThinkingLevel[];
	frontierOnly?: boolean;
	pool?: string;
	goApiKey?: string;
	refresh?: boolean;
}

export interface OpenCodePick {
	providerID: string;
	modelID: string;
	effort: ThinkingLevel;
	candidate: Candidate;
}

export async function pickOpenCodeModel(opts: OpenCodePickOptions = {}): Promise<OpenCodePick | null> {
	const cfg = loadConfig({ mode: "meta" });
	const ds = await loadDatasets({ refresh: opts.refresh, goApiKey: opts.goApiKey });
	const engine = new ParetoEngine(ds, cfg);
	const limitStore = new LimitStore();

	const weights =
		opts.weights ?? (opts.preset ? cfg.presets[opts.preset] : undefined) ?? cfg.weights;

	const res = engine.route(engine.buildStandaloneCatalog(), {
		weights,
		poolFilter: opts.pool ?? "opencode-go",
		minPerf: opts.minPerf ?? cfg.defaultMinPerf ?? undefined,
		efforts: opts.efforts,
		frontierOnly: opts.frontierOnly,
		limitStore,
	});

	if (!res.selected) return null;
	return {
		providerID: res.selected.model.provider,
		modelID: res.selected.model.id,
		effort: res.selected.effort,
		candidate: res.selected,
	};
}

/**
 * OpenCode plugin factory (compatible with OpenCode's plugin hook signature).
 * Logs Pareto recommendation on session creation and records rate-limit errors
 * into the shared `~/.pareto-router/limits.json` store.
 */
export async function ParetoOpenCodePlugin(_ctx: { directory?: string }) {
	const limitStore = new LimitStore();

	return {
		async event({ event }: { event: { type?: string; properties?: Record<string, any> } }) {
			if (event?.type === "session.error") {
				const errText = JSON.stringify(event.properties ?? {}).toLowerCase();
				if (errText.includes("429") || errText.includes("rate limit") || errText.includes("quota")) {
					const provider = event.properties?.providerID ?? "opencode-go";
					const modelId = event.properties?.modelID;
					if (modelId) {
						limitStore.park({
							key: `${String(provider).toLowerCase()}/${String(modelId).toLowerCase()}`,
							scope: "model",
							provider: String(provider),
							modelId: String(modelId),
							untilMs: Date.now() + 3_600_000,
							reason: "OpenCode rate-limit error",
							source: "auto-429",
						});
					}
				}
			}
		},
	};
}

export default ParetoOpenCodePlugin;
