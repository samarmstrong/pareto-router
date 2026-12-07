/**
 * Pi Extension Adapter for pareto-router.
 * All scoring, benchmark ingestion, effort curves, and cooldown tracking live in `src/core/`.
 */

import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	Container,
	Key,
	type SelectItem,
	SelectList,
	Text,
} from "@earendil-works/pi-tui";
import {
	type AutoRouteDirective,
	type AutoRouteMode,
	type Candidate,
	classifyTask,
	EFFORT_ORDER,
	ensureGlobalConfig,
	formatRemaining,
	type HostClassifierFn,
	LimitStore,
	loadConfig,
	loadDatasets,
	type ModelDescriptor,
	type ParetoConfig,
	ParetoEngine,
	resolveAutoRouteDirective,
	type SessionContext,
	type TaskClassification,
	TelemetryStore,
	type ThinkingLevel,
	type Weights,
} from "../../core/index.ts";

interface ActiveRouteState {
	label: string;
	weights: Weights;
	pool?: string;
	perfScore?: number;
	autoMode?: AutoRouteMode;
}

interface PendingTurnTelemetry {
	sessionId: string;
	turnIndex: number;
	startedAtMs: number;
	mode: AutoRouteMode;
	promptPreview: string;
	contextTokens: number;
	classification: TaskClassification;
	directive: AutoRouteDirective;
	recommended: Candidate<Model<Api>> | null;
	modelBeforeTurn: { provider: string; modelId: string; effort: ThinkingLevel } | null;
}

interface ParsedArgs {
	action:
		| "picker"
		| "apply"
		| "inspect"
		| "refresh"
		| "config"
		| "park"
		| "unpark"
		| "limits"
		| "mode"
		| "report";
	preset?: string;
	weights?: Weights;
	pool?: string;
	minPerf?: number;
	efforts?: ThinkingLevel[];
	frontierOnly?: boolean;
	refresh?: boolean;
	inspectQuery?: string;
	parkTarget?: string;
	parkDuration?: string;
	unparkTarget?: string;
	autoMode?: AutoRouteMode;
	reportDays?: number;
}

function parseWeightsToken(raw: string): Weights | null {
	const parts = raw.split(",").map((s) => Number(s.trim()));
	if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
	if (parts[0] + parts[1] + parts[2] <= 0) return null;
	return { performance: parts[0], cost: parts[1], time: parts[2] };
}

function parseCommandArgs(rawArgs: string, cfg: ParetoConfig): ParsedArgs {
	const tokens = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
	if (tokens.length === 0) return { action: "picker" };

	if (tokens[0] === "refresh") return { action: "refresh", refresh: true };
	if (tokens[0] === "config") return { action: "config" };
	if (tokens[0] === "limits") return { action: "limits" };
	if (tokens[0] === "report") {
		const days = tokens[1] ? Number(tokens[1].replace(/d$/i, "")) : undefined;
		return { action: "report", reportDays: Number.isFinite(days) && (days ?? 0) > 0 ? days : undefined };
	}
	if (tokens[0] === "mode") {
		const m = tokens[1]?.toLowerCase();
		if (m && m !== "off" && m !== "shadow" && m !== "effort-only" && m !== "auto") {
			throw new Error(`Invalid mode "${tokens[1]}". Expected: off | shadow | effort-only | auto`);
		}
		return { action: "mode", autoMode: m as AutoRouteMode | undefined };
	}
	if (tokens[0] === "park") {
		return { action: "park", parkTarget: tokens[1], parkDuration: tokens[2] ?? "5h" };
	}
	if (tokens[0] === "unpark") {
		return { action: "unpark", unparkTarget: tokens[1] ?? "all" };
	}
	if (tokens[0] === "inspect") {
		return { action: "inspect", inspectQuery: tokens.slice(1).join(" ").trim() || undefined };
	}

	const parsed: ParsedArgs = { action: "apply" };
	const positional: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t === "--pool" && tokens[i + 1]) {
			parsed.pool = tokens[++i];
		} else if ((t === "--min-perf" || t === "--min") && tokens[i + 1]) {
			const v = Number(tokens[++i]);
			if (Number.isFinite(v)) parsed.minPerf = v;
		} else if (t === "--effort" && tokens[i + 1]) {
			const list = tokens[++i]
				.split(",")
				.map((e) => e.trim().toLowerCase())
				.filter((e): e is ThinkingLevel => (EFFORT_ORDER as readonly string[]).includes(e));
			if (list.length > 0) parsed.efforts = list;
		} else if (t === "--frontier" || t === "--frontier-only") {
			parsed.frontierOnly = true;
		} else if (t === "--refresh") {
			parsed.refresh = true;
		} else if (t === "--pick" || t === "--ui") {
			parsed.action = "picker";
		} else {
			positional.push(t);
		}
	}

	if (positional.length === 3 && positional.every((p) => Number.isFinite(Number(p)))) {
		const nums = positional.map(Number);
		if (nums.every((n) => n >= 0) && nums[0] + nums[1] + nums[2] > 0) {
			parsed.weights = { performance: nums[0], cost: nums[1], time: nums[2] };
		}
	} else if (positional.length === 1) {
		const w = parseWeightsToken(positional[0]);
		if (w) {
			parsed.weights = w;
		} else if (positional[0] in cfg.presets) {
			parsed.preset = positional[0];
			parsed.weights = cfg.presets[positional[0]];
		} else {
			throw new Error(
				`Unknown preset or weights "${positional[0]}". Try: ${Object.keys(cfg.presets).join(", ")}, or "60 20 20"`,
			);
		}
	} else if (positional.length > 0) {
		throw new Error(`Unexpected arguments: ${positional.join(" ")}`);
	}

	return parsed;
}

function toDescriptors(models: Model<Api>[]): ModelDescriptor<Model<Api>>[] {
	return models.map((m) => ({
		provider: String(m.provider),
		id: m.id,
		name: m.name,
		reasoning: m.reasoning,
		cost: m.cost,
		thinkingLevelMap: m.thinkingLevelMap as Record<string, unknown> | undefined,
		ref: m,
	}));
}

function getAvailableDescriptors(ctx: ExtensionContext): ModelDescriptor<Model<Api>>[] {
	const models =
		ctx.scopedModels && ctx.scopedModels.length > 0
			? ctx.scopedModels.map((s) => s.model)
			: ctx.modelRegistry.getAvailable();
	return toDescriptors(models);
}

async function resolveGoApiKey(ctx: ExtensionContext): Promise<string | undefined> {
	if (process.env.OPENCODE_GO_API_KEY) return process.env.OPENCODE_GO_API_KEY;
	for (const prov of ["opencode-go", "opencode"]) {
		try {
			const auth = await ctx.modelRegistry.getProviderAuth(prov);
			if (auth && "apiKey" in auth && typeof (auth as any).apiKey === "string") {
				return (auth as any).apiKey;
			}
		} catch {
			// Not configured
		}
	}
	return undefined;
}

function formatWeightStr(w: Weights): string {
	return `${w.performance}/${w.cost}/${w.time}`;
}

function formatCandidateDescription(c: Candidate<Model<Api>>): string {
	const src = c.effortSource.startsWith("epoch:")
		? "epch"
		: c.effortSource === "default"
			? "dflt"
			: "~est";
	const speed = c.tps ? `${Math.round(c.tps)}t/s` : "~est";
	return `score:${c.compositeScore.toFixed(0)} | AgtCod:${c.perfScore.toFixed(1)} | ${c.costLabel} | ${speed} (~${Math.round(c.estTimeSec)}s) [${src}]`;
}

const CLASSIFIER_PREFERENCE = [
	"jev-1.14",
	"jev-latest",
	"gemini-decision-1",
	"gpt-6-luna-decision",
	"gpt-6-luna",
	"jev-1.13-free",
];

async function pickPiClassifierModel(ctx: ExtensionContext, preferred?: string | null): Promise<any | null> {
	const reg = ctx.modelRegistry as any;
	if (typeof reg?.getAvailableOfType !== "function") return null;
	try {
		const available: any[] = (await reg.getAvailableOfType("classifier")) ?? [];
		if (available.length === 0) return null;
		if (preferred) {
			const norm = preferred.toLowerCase();
			const exact = available.find(
				(m) =>
					`${m.provider}/${m.id}`.toLowerCase() === norm ||
					String(m.id).toLowerCase() === norm,
			);
			if (exact) return exact;
		}
		for (const wanted of CLASSIFIER_PREFERENCE) {
			const hit = available.find((m) => String(m.id).toLowerCase().includes(wanted));
			if (hit) return hit;
		}
		return available[0];
	} catch {
		return null;
	}
}

function makePiHostClassifier(ctx: ExtensionContext, preferred?: string | null): HostClassifierFn {
	return async ({ state, questions }) => {
		const reg = ctx.modelRegistry as any;
		if (typeof reg?.classify !== "function") return null;
		const model = await pickPiClassifierModel(ctx, preferred);
		if (!model) return null;
		const res = await reg.classify(model, { state, questions }, { signal: AbortSignal.timeout(3000) });
		if (!res || res.stopReason !== "stop" || !res.answers) return null;
		return {
			source: `pi-classifier:${model.provider}/${model.id}`,
			answers: res.answers,
		};
	};
}

function extractTextFromMessage(msg: any): string {
	if (!msg) return "";
	if (typeof msg.content === "string") return msg.content;
	if (Array.isArray(msg.content)) {
		return msg.content
			.filter((b: any) => b?.type === "text" && typeof b.text === "string")
			.map((b: any) => b.text)
			.join("\n");
	}
	return "";
}

export default function paretoRouterExtension(pi: ExtensionAPI) {
	const loadPiConfig = (cwd: string): ParetoConfig =>
		loadConfig({
			cwd,
			mode: "pi",
			extraPaths: [join(getAgentDir(), "pareto-router.json")],
		});

	let cfg: ParetoConfig = loadPiConfig(process.cwd());
	let engine: ParetoEngine | null = null;
	let activeState: ActiveRouteState | null = null;
	let autoMode: AutoRouteMode = cfg.autoRoute.mode;
	let turnCounter = 0;
	let sessionId = `pi-${Date.now().toString(36)}`;
	let previousAssistantPreview = "";
	let previousTurnHadError = false;
	let pendingTurn: PendingTurnTelemetry | null = null;
	const limitStore = new LimitStore();
	const telemetryStore = new TelemetryStore();
	let fallbackInFlight = false;

	pi.registerFlag("pareto", {
		description:
			"Auto-route model & thinking level via Pareto preset or weights (e.g. balanced, hard, 60,20,20)",
		type: "string",
	});

	function buildSessionContext(ctx: ExtensionContext): SessionContext {
		const usage = ctx.getContextUsage?.();
		return {
			currentProvider: ctx.model ? String(ctx.model.provider) : undefined,
			currentModelId: ctx.model?.id,
			currentEffort: pi.getThinkingLevel() as ThinkingLevel,
			contextTokens: usage?.tokens ?? 0,
			sharedCacheGroups: cfg.autoRoute.sharedCacheGroups,
		};
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		const modeTag =
			autoMode === "shadow"
				? "shadow"
				: autoMode === "effort-only"
					? "effort"
					: autoMode === "auto"
						? "auto"
						: "";
		if (!activeState && !modeTag) {
			ctx.ui.setStatus("pareto", undefined);
			return;
		}
		const base = activeState ? activeState.label : modeTag;
		const modeSuffix = activeState && modeTag ? `:${modeTag}` : "";
		const scoreTag = activeState?.perfScore !== undefined ? ` ★${activeState.perfScore.toFixed(1)}` : "";
		ctx.ui.setStatus("pareto", ctx.ui.theme.fg("accent", `pareto:${base}${modeSuffix}${scoreTag}`));
	}

	async function ensureEngine(ctx: ExtensionContext, refresh = false): Promise<ParetoEngine> {
		cfg = loadPiConfig(ctx.cwd);
		if (engine && !refresh) return engine;
		if (ctx.hasUI) {
			ctx.ui.setStatus("pareto", ctx.ui.theme.fg("dim", "pareto: loading benchmarks..."));
		}
		const goApiKey = await resolveGoApiKey(ctx);
		const ds = await loadDatasets({ refresh, goApiKey });
		engine = new ParetoEngine(ds, cfg);
		updateStatus(ctx);
		return engine;
	}

	async function applyCandidate(
		c: Candidate<Model<Api>>,
		label: string,
		weights: Weights,
		ctx: ExtensionContext,
		skippedPools: Array<{ pool: string; reason: string }> = [],
	): Promise<boolean> {
		if (!c.model.ref) return false;
		const ok = await pi.setModel(c.model.ref);
		if (!ok) {
			ctx.ui.notify(`Auth failed for ${c.model.provider}/${c.model.id}`, "error");
			return false;
		}
		pi.setThinkingLevel(c.effort);

		activeState = { label, weights, pool: c.pool, perfScore: c.perfScore, autoMode };
		pi.appendEntry("pareto-state", activeState);
		updateStatus(ctx);

		const skipNote =
			skippedPools.length > 0 ? ` (skipped ${skippedPools.map((s) => s.pool).join(", ")})` : "";
		const star = c.paretoOptimal ? "★ " : "";
		ctx.ui.notify(
			`${star}[${c.pool}] ${c.model.provider}/${c.model.id} @ ${c.effort} — AgtCod ${c.perfScore.toFixed(1)}, ${c.costLabel}, ~${Math.round(c.estTimeSec)}s${skipNote}`,
			"info",
		);
		return true;
	}

	async function showInteractivePicker(
		ctx: ExtensionContext,
		initial: Omit<ParsedArgs, "action"> = {},
	): Promise<void> {
		const eng = await ensureEngine(ctx, initial.refresh);
		limitStore.reload();
		const available = getAvailableDescriptors(ctx);
		if (available.length === 0) {
			ctx.ui.notify("No authenticated models available in Pi.", "warning");
			return;
		}

		const presetNames = Object.keys(cfg.presets);
		let presetIdx = initial.preset ? Math.max(0, presetNames.indexOf(initial.preset)) : 0;
		let customWeights: Weights | undefined = initial.preset ? undefined : initial.weights;
		let frontierOnly = Boolean(initial.frontierOnly);
		const effectiveMinPerf = initial.minPerf ?? cfg.defaultMinPerf ?? undefined;

		const probe = eng.route(available, {
			weights: customWeights ?? cfg.presets[presetNames[presetIdx]] ?? cfg.weights,
			minPerf: effectiveMinPerf,
			efforts: initial.efforts,
			limitStore,
		});
		const poolNames = [...probe.activePools.map((p) => p.name), "all"];
		let poolIdx = initial.pool ? Math.max(0, poolNames.indexOf(initial.pool)) : 0;

		if (probe.activePools.length === 0) {
			ctx.ui.notify(
				probe.parkedModels.length > 0
					? `All available models are currently parked (${probe.parkedModels.length}). Run /pareto unpark.`
					: "None of your available Pi models matched BenchLM benchmarks.",
				"warning",
			);
			return;
		}

		const chosen = await ctx.ui.custom<{
			candidate: Candidate<Model<Api>>;
			label: string;
			weights: Weights;
		} | null>((tui, theme, _kb, done) => {
			let currentList: Candidate<Model<Api>>[] = [];
			let selectList: SelectList;
			const container = new Container();
			const headerText = new Text("");
			const subHeaderText = new Text("");

			const currentWeights = (): { label: string; weights: Weights } => {
				if (customWeights) return { label: formatWeightStr(customWeights), weights: customWeights };
				const pname = presetNames[presetIdx] ?? "default";
				return { label: pname, weights: cfg.presets[pname] ?? cfg.weights };
			};

			const buildItems = (): SelectItem[] => {
				const { label, weights } = currentWeights();
				const poolKey = poolNames[poolIdx] ?? "all";
				const res = eng.route(available, {
					weights,
					poolFilter: poolKey,
					minPerf: effectiveMinPerf,
					efforts: initial.efforts,
					frontierOnly,
					session: buildSessionContext(ctx),
					limitStore,
				});
				const list = res.poolRankings.get(poolKey) ?? [];
				currentList = frontierOnly ? list.filter((c) => c.paretoOptimal) : list;

				const currentModelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
				const currentEffort = pi.getThinkingLevel();

				const presetBar = presetNames
					.map((p, i) => {
						const active = !customWeights && i === presetIdx;
						const txt = `${i + 1}:${p}`;
						return active ? theme.fg("accent", theme.bold(`[${txt}]`)) : theme.fg("dim", txt);
					})
					.join("  ");

				const poolBar = poolNames
					.map((p, i) =>
						i === poolIdx ? theme.fg("accent", theme.bold(`[${p}]`)) : theme.fg("dim", p),
					)
					.join("  ");

				const parkedCount = res.parkedModels.length;
				headerText.setText(
					theme.fg("accent", theme.bold("Pareto Stack Router")) +
						theme.fg("dim", `  (${label}: ${formatWeightStr(weights)})`) +
						(frontierOnly ? theme.fg("warning", "  [★ frontier only]") : "") +
						(effectiveMinPerf !== undefined ? theme.fg("warning", `  [min-perf ≥ ${effectiveMinPerf}]`) : "") +
						(parkedCount > 0 ? theme.fg("warning", `  [${parkedCount} parked]`) : ""),
				);
				subHeaderText.setText(`Presets: ${presetBar}   ${theme.fg("dim", "|")}   Pool: ${poolBar}`);

				return currentList.slice(0, 30).map((c, idx) => {
					const isCurrent =
						`${c.model.provider}/${c.model.id}` === currentModelKey && c.effort === currentEffort;
					const star = c.paretoOptimal ? "★" : " ";
					const poolTag = poolKey === "all" ? `[${c.pool}] ` : "";
					const activeTag = isCurrent ? " (current)" : "";
					return {
						value: String(idx),
						label: `${star} ${poolTag}${c.model.id} @ ${c.effort}${activeTag}`,
						description: formatCandidateDescription(c),
					};
				});
			};

			const rebuildList = () => {
				const items = buildItems();
				const newList = new SelectList(items, Math.min(Math.max(items.length, 4), 12), {
					selectedPrefix: (text) => theme.fg("accent", text),
					selectedText: (text) => theme.fg("accent", text),
					description: (text) => theme.fg("muted", text),
					scrollInfo: (text) => theme.fg("dim", text),
					noMatch: (text) => theme.fg("warning", text),
				});
				newList.onSelect = (item) => {
					const cand = currentList[Number(item.value)];
					if (!cand) return done(null);
					const { label, weights } = currentWeights();
					done({ candidate: cand, label, weights });
				};
				newList.onCancel = () => done(null);

				if (selectList) container.removeChild(selectList);
				selectList = newList;
				const children = (container as any).children as any[];
				if (Array.isArray(children) && children.length >= 2) {
					children.splice(children.length - 2, 0, selectList);
				} else {
					container.addChild(selectList);
				}
				container.invalidate();
			};

			container.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
			container.addChild(headerText);
			container.addChild(subHeaderText);
			container.addChild(
				new Text(
					theme.fg(
						"dim",
						"↑↓ move • enter select • tab/1-4 preset • p cycle pool • f frontier-only • esc cancel",
					),
				),
			);
			container.addChild(new DynamicBorder((s) => theme.fg("accent", s)));

			rebuildList();

			return {
				capturesViewportInput: true,
				render: (width: number) => container.render(width),
				invalidate: () => container.invalidate(),
				handleInput(data: string) {
					if (data === "\t") {
						customWeights = undefined;
						presetIdx = (presetIdx + 1) % Math.max(1, presetNames.length);
						rebuildList();
						tui.requestRender();
						return;
					}
					if (/^[1-9]$/.test(data)) {
						const idx = Number(data) - 1;
						if (idx < presetNames.length) {
							customWeights = undefined;
							presetIdx = idx;
							rebuildList();
							tui.requestRender();
							return;
						}
					}
					if (data === "p" || data === "P") {
						poolIdx = (poolIdx + 1) % poolNames.length;
						rebuildList();
						tui.requestRender();
						return;
					}
					if (data === "f" || data === "F") {
						frontierOnly = !frontierOnly;
						rebuildList();
						tui.requestRender();
						return;
					}
					selectList.handleInput(data);
					tui.requestRender();
				},
			};
		});

		if (!chosen) return;
		await applyCandidate(chosen.candidate, chosen.label, chosen.weights, ctx);
	}

	async function runQuickRoute(
		ctx: ExtensionContext,
		opts: Omit<ParsedArgs, "action">,
	): Promise<void> {
		const eng = await ensureEngine(ctx, opts.refresh);
		limitStore.reload();
		const available = getAvailableDescriptors(ctx);
		const weights =
			opts.weights ?? (opts.preset ? cfg.presets[opts.preset] : undefined) ?? cfg.weights;
		const label = opts.preset ?? formatWeightStr(weights);
		const effectiveMinPerf = opts.minPerf ?? cfg.defaultMinPerf ?? undefined;

		const res = eng.route(available, {
			weights,
			poolFilter: opts.pool,
			minPerf: effectiveMinPerf,
			efforts: opts.efforts,
			frontierOnly: opts.frontierOnly,
			session: buildSessionContext(ctx),
			limitStore,
		});

		const picked =
			opts.pool === "all"
				? (res.poolRankings.get("all") ?? []).find((c) => !opts.frontierOnly || c.paretoOptimal) ??
					null
				: res.selected;

		if (!picked) {
			ctx.ui.notify(
				effectiveMinPerf !== undefined
					? `No available (model, effort) meets min-perf ${effectiveMinPerf}.`
					: "No matching models found in BenchLM for your available Pi providers.",
				"warning",
			);
			return;
		}

		await applyCandidate(picked, label, weights, ctx, res.skippedPools);
	}

	pi.registerCommand("pareto", {
		description: "Route model & thinking level along the agentic-coding Pareto frontier",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const base = [
				...Object.keys(cfg.presets).map((p) => ({
					value: p,
					label: p,
					description: `preset (${formatWeightStr(cfg.presets[p])})`,
				})),
				{ value: "mode ", label: "mode", description: "Auto-route mode: off | shadow | effort-only | auto" },
				{ value: "report", label: "report", description: "Show shadow/auto telemetry & savings report" },
				{ value: "park ", label: "park", description: "Park model/provider on cooldown (e.g. fable 7d, anthropic 5h)" },
				{ value: "unpark ", label: "unpark", description: "Clear cooldown(s) (all | target)" },
				{ value: "limits", label: "limits", description: "Show active cooldowns & rate-limit headers" },
				{ value: "inspect", label: "inspect", description: "Show benchmarks & effort curve" },
				{ value: "refresh", label: "refresh", description: "Refresh BenchLM + Epoch AI cache" },
				{ value: "config", label: "config", description: "Create/show ~/.pareto-router/config.json" },
				{ value: "--min-perf ", label: "--min-perf", description: "Minimum agentic coding score (e.g. 82)" },
				{ value: "--pool all", label: "--pool all", description: "Rank across all available pools" },
			];
			const trimmed = prefix.trimStart();
			const filtered = base.filter((i) => i.value.startsWith(trimmed));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			cfg = loadPiConfig(ctx.cwd);
			let parsed: ParsedArgs;
			try {
				parsed = parseCommandArgs(args ?? "", cfg);
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				return;
			}

			try {
				if (parsed.action === "mode") {
					if (!parsed.autoMode) {
						const cls = await pickPiClassifierModel(ctx, cfg.autoRoute.classifierModel);
						const backend = cls
							? `${cls.provider}/${cls.id}`
							: process.env.TYPESAFE_API_KEY
								? "systemone:jev-latest"
								: process.env.OPENCODE_GO_API_KEY
									? "opencode-go:jev-1.14"
									: "heuristic (configure a Pi classifier or TYPESAFE_API_KEY for calibrated Jev/Gemini Decisions)";
						ctx.ui.notify(
							`Pareto auto-route mode: ${autoMode} | classifier: ${backend} | usage: /pareto mode <off|shadow|effort-only|auto>`,
							"info",
						);
						return;
					}
					autoMode = parsed.autoMode;
					activeState = {
						...(activeState ?? { label: "balanced", weights: cfg.weights }),
						autoMode,
					};
					pi.appendEntry("pareto-state", activeState);
					updateStatus(ctx);
					const cls = await pickPiClassifierModel(ctx, cfg.autoRoute.classifierModel);
					const backend = cls
						? `${cls.provider}/${cls.id}`
						: process.env.TYPESAFE_API_KEY || process.env.OPENCODE_GO_API_KEY
							? "systemone"
							: "heuristic";
					ctx.ui.notify(`Pareto auto-route mode set to "${autoMode}" (classifier: ${backend}).`, "info");
					return;
				}
				if (parsed.action === "report") {
					const report = telemetryStore.formatReport({
						sinceDays: parsed.reportDays,
						mechanicalThreshold: cfg.autoRoute.mechanicalThreshold,
						correctionThreshold: cfg.autoRoute.correctionThreshold,
					});
					pi.sendMessage({
						customType: "pareto-report",
						content: `\`\`\`\n${report}\n\`\`\``,
						display: true,
					});
					return;
				}
				if (parsed.action === "config") {
					const path = ensureGlobalConfig("pi", join(getAgentDir(), "pareto-router.json"));
					ctx.ui.notify(`Pareto Pi config ready at: ${path}`, "info");
					return;
				}
				if (parsed.action === "limits") {
					limitStore.reload();
					pi.sendMessage({
						customType: "pareto-limits",
						content: `\`\`\`\n${limitStore.formatReport()}\n\`\`\``,
						display: true,
					});
					return;
				}
				if (parsed.action === "park") {
					limitStore.reload();
					if (!parsed.parkTarget) {
						ctx.ui.notify("Usage: /pareto park <model|provider> [duration, e.g. 5h, 7d]", "warning");
						return;
					}
					const entry = limitStore.parkByQuery(
						parsed.parkTarget,
						parsed.parkDuration ?? "5h",
						getAvailableDescriptors(ctx),
						{ claude: "anthropic", codex: "openai-codex" },
					);
					ctx.ui.notify(
						`Parked [${entry.scope}] ${entry.key} for ${formatRemaining(entry.untilMs)}`,
						"info",
					);
					if (ctx.model && limitStore.getBlockingCooldown(String(ctx.model.provider), ctx.model.id)) {
						await runQuickRoute(ctx, {
							weights: activeState?.weights ?? cfg.weights,
							preset: activeState?.label && activeState.label in cfg.presets ? activeState.label : undefined,
						});
					}
					return;
				}
				if (parsed.action === "unpark") {
					limitStore.reload();
					const removed = limitStore.unpark(parsed.unparkTarget);
					ctx.ui.notify(
						removed > 0
							? `Cleared ${removed} cooldown(s).`
							: `No active cooldown matching "${parsed.unparkTarget ?? "all"}".`,
						"info",
					);
					return;
				}
				if (parsed.action === "refresh") {
					await ensureEngine(ctx, true);
					ctx.ui.notify(
						`Refreshed BenchLM (${engine?.benchlm.generatedAt.slice(0, 10)}) + Epoch AI + OpenCode Go caches`,
						"info",
					);
					return;
				}
				if (parsed.action === "inspect") {
					const eng = await ensureEngine(ctx, parsed.refresh);
					const query = parsed.inspectQuery ?? ctx.model?.id;
					if (!query) {
						ctx.ui.notify("Pass a model name: /pareto inspect gemini-4-neon", "warning");
						return;
					}
					const report = eng.formatInspect(query, parsed.inspectQuery ? undefined : ctx.model?.name);
					pi.sendMessage({
						customType: "pareto-inspect",
						content: `\`\`\`\n${report}\n\`\`\``,
						display: true,
					});
					return;
				}
				if (parsed.action === "picker") {
					await showInteractivePicker(ctx, parsed);
					return;
				}
				await runQuickRoute(ctx, parsed);
			} catch (err) {
				ctx.ui.notify(
					`Pareto router error: ${err instanceof Error ? err.message : String(err)}`,
					"error",
				);
			}
		},
	});

	pi.registerShortcut(Key.ctrlShift("r"), {
		description: "Open Pareto Stack Router picker",
		handler: async (ctx) => {
			try {
				await showInteractivePicker(ctx);
			} catch (err) {
				ctx.ui.notify(
					`Pareto router error: ${err instanceof Error ? err.message : String(err)}`,
					"error",
				);
			}
		},
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (autoMode === "off") return;
		if ((event as any).messageType && (event as any).messageType !== "user") return;
		const prompt = typeof (event as any).prompt === "string" ? (event as any).prompt.trim() : "";
		if (!prompt) return;

		try {
			const eng = await ensureEngine(ctx, false);
			limitStore.reload();
			const session = buildSessionContext(ctx);
			const classification = await classifyTask(
				{
					prompt,
					previousAssistantPreview,
					contextTokens: session.contextTokens,
					previousTurnHadError,
				},
				{
					hostClassifier: makePiHostClassifier(ctx, cfg.autoRoute.classifierModel),
					systemOneUrl: cfg.autoRoute.systemOneUrl,
					classifierModel: cfg.autoRoute.classifierModel,
				},
			);

			const effectiveCfg: ParetoConfig = {
				...cfg,
				autoRoute: { ...cfg.autoRoute, mode: autoMode },
			};
			const directive = resolveAutoRouteDirective(classification, effectiveCfg, {
				previousTurnHadError,
			});

			const available = getAvailableDescriptors(ctx);
			const modelPool =
				autoMode === "effort-only" && ctx.model
					? available.filter(
							(m) => m.provider === String(ctx.model!.provider) && m.id === ctx.model!.id,
						)
					: available;

			const res = eng.route(modelPool.length > 0 ? modelPool : available, {
				weights: directive.weights,
				minPerf: directive.minPerf,
				maxEffort: directive.maxEffort,
				session,
				limitStore,
			});

			const rec = res.selected;
			const modelBeforeTurn = ctx.model
				? {
						provider: String(ctx.model.provider),
						modelId: ctx.model.id,
						effort: pi.getThinkingLevel() as ThinkingLevel,
					}
				: null;

			if (rec && autoMode === "effort-only") {
				if (rec.effort !== pi.getThinkingLevel()) {
					pi.setThinkingLevel(rec.effort);
				}
			} else if (rec && autoMode === "auto") {
				const sameModel =
					ctx.model &&
					String(ctx.model.provider) === rec.model.provider &&
					ctx.model.id === rec.model.id;
				if (!sameModel && rec.model.ref) {
					await pi.setModel(rec.model.ref);
				}
				if (rec.effort !== pi.getThinkingLevel()) {
					pi.setThinkingLevel(rec.effort);
				}
			}

			pendingTurn = {
				sessionId,
				turnIndex: ++turnCounter,
				startedAtMs: Date.now(),
				mode: autoMode,
				promptPreview: prompt.replace(/\s+/g, " ").slice(0, 120),
				contextTokens: session.contextTokens ?? 0,
				classification,
				directive,
				recommended: rec,
				modelBeforeTurn,
			};
			updateStatus(ctx);
		} catch {
			// Auto-route / shadow mode must never block normal agent execution
		}
	});

	pi.on("agent_end", async (event, ctx) => {
		const msgs = (event as any).messages as any[] | undefined;
		const lastAssistant = Array.isArray(msgs)
			? [...msgs].reverse().find((m) => m?.role === "assistant")
			: undefined;

		if (lastAssistant) {
			previousAssistantPreview = extractTextFromMessage(lastAssistant).replace(/\s+/g, " ").slice(0, 400);
			previousTurnHadError = lastAssistant.stopReason === "error";
		}

		if (!pendingTurn || !cfg.autoRoute.telemetryEnabled) {
			pendingTurn = null;
			return;
		}

		const pending = pendingTurn;
		pendingTurn = null;

		let inputTokens = 0;
		let outputTokens = 0;
		let cacheReadTokens = 0;
		let costUsd = 0;
		if (Array.isArray(msgs)) {
			for (const m of msgs) {
				if (m?.role !== "assistant" || !m?.usage) continue;
				inputTokens += Number(m.usage.input ?? 0);
				outputTokens += Number(m.usage.output ?? 0);
				cacheReadTokens += Number(m.usage.cacheRead ?? 0);
				costUsd += Number(m.usage.cost?.total ?? 0);
			}
		}

		const wallSec = Math.round(((Date.now() - pending.startedAtMs) / 1000) * 10) / 10;
		const rec = pending.recommended;
		const actualProvider = ctx.model
			? String(ctx.model.provider)
			: pending.modelBeforeTurn?.provider ?? "unknown";
		const actualModelId = ctx.model?.id ?? pending.modelBeforeTurn?.modelId ?? "unknown";
		const actualEffort = pi.getThinkingLevel() as ThinkingLevel;

		let counterfactualDeltaUsd: number | null = null;
		if (pending.mode === "shadow" && rec && rec.taskUsd !== null && costUsd > 0) {
			if (rec.decisionMode === "stay-same") {
				counterfactualDeltaUsd = 0;
			} else if (rec.decisionMode === "effort-shift" && pending.modelBeforeTurn) {
				// Scale observed output/thinking spend conservatively by effort cost ratio
				const curSlug = engine?.benchlm.resolveSlug(actualModelId) ?? rec.benchlmSlug;
				const curAdj = engine?.epoch.getAdjustment(curSlug, actualEffort, [actualEffort, rec.effort]);
				const recAdj = engine?.epoch.getAdjustment(curSlug, rec.effort, [actualEffort, rec.effort]);
				const ratio =
					curAdj && recAdj && curAdj.costRatio > 0
						? Math.min(1.5, recAdj.costRatio / curAdj.costRatio)
						: 0.4;
				const estAltUsd = costUsd * (0.25 + 0.75 * ratio);
				counterfactualDeltaUsd = Math.round((costUsd - estAltUsd) * 100_000) / 100_000;
			} else {
				const estAltUsd = Math.max(0, rec.taskUsd);
				counterfactualDeltaUsd = Math.round((costUsd - estAltUsd) * 100_000) / 100_000;
			}
		}

		try {
			telemetryStore.append({
				id: `${pending.sessionId}:${pending.turnIndex}`,
				timestamp: new Date().toISOString(),
				sessionId: pending.sessionId,
				turnIndex: pending.turnIndex,
				mode: pending.mode,
				promptPreview: pending.promptPreview,
				contextTokens: pending.contextTokens,
				classification: pending.classification,
				directive: {
					effectiveClass: pending.directive.effectiveClass,
					preset: pending.directive.preset,
					reason: pending.directive.reason,
				},
				actual: {
					provider: actualProvider,
					modelId: actualModelId,
					effort: actualEffort,
					inputTokens,
					outputTokens,
					cacheReadTokens,
					costUsd: Math.round(costUsd * 100_000) / 100_000,
					wallSec,
					hadError: previousTurnHadError,
				},
				recommended: rec
					? {
							provider: rec.model.provider,
							modelId: rec.model.id,
							effort: rec.effort,
							decisionMode: rec.decisionMode,
							cacheMissPenaltyUsd: Math.round(rec.cacheMissPenaltyUsd * 100_000) / 100_000,
							estCostUsd: rec.taskUsd !== null ? Math.round(rec.taskUsd * 100_000) / 100_000 : null,
							estTimeSec: Math.round(rec.estTimeSec * 10) / 10,
							perfScore: rec.perfScore,
						}
					: null,
				counterfactualDeltaUsd,
			});
		} catch {
			// Ignore telemetry write errors
		}
	});

	pi.on("after_provider_response", async (event, ctx) => {
		const model = ctx.model;
		if (!model) return;
		const { parked } = limitStore.recordProviderResponse(
			String(model.provider),
			model.id,
			event.status,
			event.headers,
			cfg.softLimitAvoidPct,
		);
		if (!parked) return;

		ctx.ui.notify(
			`Limit hit on [${parked.scope}] ${parked.key} (${parked.reason}) — parked for ${formatRemaining(parked.untilMs)}`,
			"warning",
		);

		if (cfg.autoFallbackOn429 && !fallbackInFlight) {
			fallbackInFlight = true;
			try {
				await runQuickRoute(ctx, {
					weights: activeState?.weights ?? cfg.weights,
					preset: activeState?.label && activeState.label in cfg.presets ? activeState.label : undefined,
				});
			} catch (err) {
				ctx.ui.notify(
					`Pareto auto-fallback failed: ${err instanceof Error ? err.message : String(err)}`,
					"warning",
				);
			} finally {
				fallbackInFlight = false;
			}
		}
	});

	pi.on("session_start", async (event, ctx) => {
		cfg = loadPiConfig(ctx.cwd);
		const flagVal = pi.getFlag("pareto");
		if (typeof flagVal === "string" && flagVal.trim()) {
			try {
				const parsed = parseCommandArgs(flagVal, cfg);
				await runQuickRoute(ctx, parsed);
				return;
			} catch (err) {
				ctx.ui.notify(
					`--pareto error: ${err instanceof Error ? err.message : String(err)}`,
					"warning",
				);
			}
		}

		const entries = ctx.sessionManager.getEntries();
		const saved = entries
			.filter((e: any) => e.type === "custom" && e.customType === "pareto-state")
			.pop() as { data?: ActiveRouteState } | undefined;

		if (saved?.data) {
			activeState = saved.data;
			if (saved.data.autoMode) autoMode = saved.data.autoMode;
			updateStatus(ctx);
			return;
		}
		autoMode = cfg.autoRoute.mode;
		sessionId = `pi-${Date.now().toString(36)}`;
		turnCounter = 0;
		previousAssistantPreview = "";
		previousTurnHadError = false;
		updateStatus(ctx);

		if (cfg.autoRouteOnStart && (event.reason === "startup" || event.reason === "new")) {
			try {
				await runQuickRoute(ctx, {});
			} catch (err) {
				ctx.ui.notify(
					`Pareto auto-route skipped: ${err instanceof Error ? err.message : String(err)}`,
					"warning",
				);
			}
		}
	});
}
