/**
 * Decoupled task difficulty & correction classifier for pareto-router.
 *
 * Predicts ONLY model-agnostic task classes (`mechanical` | `standard` | `hard`)
 * plus implicit user-correction feedback (`is_correction`). Never hardcodes model
 * names — model selection stays decoupled in `ParetoEngine` using live benchmarks
 * and deterministic cache-aware switching math.
 *
 * Supports:
 *   1. Host-injected classifier (e.g. Pi's native `ctx.modelRegistry.classify()`
 *      backing Jev 1.14, Gemini Decision 1, GPT-6 Luna, Cloudflare Clef, etc.)
 *   2. Direct System One REST (`TYPESAFE_API_KEY` or `OPENCODE_GO_API_KEY`)
 *   3. Ultra-conservative deterministic fallback heuristic (<1ms, zero network)
 */

import type {
	AutoRouteDirective,
	ParetoConfig,
	TaskClass,
	TaskClassification,
} from "./types.ts";

export interface TaskClassifierState {
	prompt: string;
	previousAssistantPreview?: string;
	contextTokens?: number;
	previousTurnHadError?: boolean;
}

/**
 * Provider-neutral question schema compatible with both Pi's `ClassifierContext.questions`
 * and TypeSafe / OpenCode Go System One REST endpoints.
 */
export const TASK_CLASSIFIER_QUESTIONS = {
	task_class: {
		type: "choice" as const,
		instructions:
			"Classify the complexity and ambiguity of this coding-agent request. When uncertain between mechanical and standard, choose standard.",
		criteria: {
			mechanical:
				"Purely mechanical or trivial step with zero open design decisions: git commit/push/PR, running tests/build/lint, simple typo/rename/format, confirming a proposed action ('yes', 'ship it', 'looks good'), or quick single-file lookup.",
			standard:
				"Well-scoped coding work with clear requirements: bounded bugfix, single-component feature, writing unit tests, or targeted refactor in 1-3 files.",
			hard: "Complex, ambiguous, or high-stakes engineering: architecture design, multi-file refactor, subtle debugging or root-cause investigation, performance/security work, or underspecified goals requiring exploration.",
		},
	},
	is_correction: {
		type: "bool" as const,
		instructions:
			"Is the user correcting a mistake, reporting a failure/regression, or rejecting the agent's previous response?",
		criteria: {
			true: "The user points out an error, broken code, test failure, misunderstanding, wrong direction, or asks to undo/revert/redo the previous turn.",
			false: "Normal forward progress, approval, new task, or follow-up question.",
		},
	},
};

export interface HostClassifyInput {
	state: Record<string, unknown>;
	questions: typeof TASK_CLASSIFIER_QUESTIONS;
}

export interface HostClassifyOutput {
	source: string;
	answers: Record<string, any>;
}

export type HostClassifierFn = (input: HostClassifyInput) => Promise<HostClassifyOutput | null>;

function clamp01(n: number): number {
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.min(1, n));
}

function asTaskClass(val: unknown): TaskClass {
	if (val === "mechanical" || val === "standard" || val === "hard") return val;
	return "standard";
}

/**
 * Parses answers from either Pi's `ClassifierResult.answers` (`bool` -> `probability`)
 * or raw System One REST responses (`noul` -> `noul` / `probability`).
 */
export function parseClassifierAnswers(
	answers: Record<string, any>,
	source: string,
	latencyMs: number,
): TaskClassification {
	const tc = answers?.task_class ?? {};
	const probsRaw = tc.probabilities ?? {};
	const probabilities: Record<TaskClass, number> = {
		mechanical: clamp01(Number(probsRaw.mechanical ?? (tc.choice === "mechanical" ? tc.confidence ?? 0.6 : 0))),
		standard: clamp01(Number(probsRaw.standard ?? (tc.choice === "standard" ? tc.confidence ?? 0.6 : 0))),
		hard: clamp01(Number(probsRaw.hard ?? (tc.choice === "hard" ? tc.confidence ?? 0.6 : 0))),
	};

	const taskClass = asTaskClass(tc.choice ?? tc.selected);
	// Prefer the calibrated class probability when reported; fall back to confidence.
	const classProb = probabilities[taskClass];
	const confidence = clamp01(
		classProb > 0 ? classProb : Number(tc.confidence ?? tc.probability ?? 0.5),
	);

	const corr = answers?.is_correction ?? {};
	const correctionProb = clamp01(
		Number(corr.probability ?? corr.noul ?? (corr.choice === "true" ? corr.confidence ?? 0.8 : 0)),
	);

	return {
		taskClass,
		confidence,
		probabilities,
		isCorrection: correctionProb >= 0.5,
		correctionConfidence: correctionProb,
		source,
		latencyMs,
	};
}

/**
 * Calls a System One compatible endpoint (`api.typesafe.ai/v1/systemone` or
 * OpenCode Go `inference/go/systemone/v1/systemone`).
 */
export async function classifyWithSystemOne(
	state: TaskClassifierState,
	opts: {
		url?: string;
		apiKey?: string;
		model?: string;
		timeoutMs?: number;
	} = {},
): Promise<TaskClassification | null> {
	const typesafeKey = process.env.TYPESAFE_API_KEY;
	const goKey = process.env.OPENCODE_GO_API_KEY;

	const apiKey = opts.apiKey ?? typesafeKey ?? goKey;
	if (!apiKey) return null;

	const usingGo = !opts.url && !typesafeKey && Boolean(goKey);
	const url =
		opts.url ??
		(usingGo
			? "https://opencode.ai/inference/go/systemone/v1/systemone"
			: "https://api.typesafe.ai/v1/systemone");
	const model = opts.model ?? (usingGo ? "jev-1.14" : "jev-latest");

	// Wire-level System One uses `noul` for boolean probability questions
	const wireQuestions = {
		task_class: TASK_CLASSIFIER_QUESTIONS.task_class,
		is_correction: {
			type: "noul",
			instructions: TASK_CLASSIFIER_QUESTIONS.is_correction.instructions,
		},
	};

	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 3000);

	try {
		const res = await fetch(url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model,
				state: buildClassifierStatePayload(state),
				questions: wireQuestions,
			}),
			signal: controller.signal,
		});
		if (!res.ok) return null;
		const body = (await res.json()) as Record<string, any>;
		if (!body?.answers || typeof body.answers !== "object") return null;
		return parseClassifierAnswers(body.answers, `systemone:${body.model ?? model}`, Date.now() - started);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

export function buildClassifierStatePayload(state: TaskClassifierState): Record<string, unknown> {
	return {
		user_prompt: state.prompt.slice(0, 1500),
		...(state.previousAssistantPreview
			? { previous_assistant_summary: state.previousAssistantPreview.slice(0, 500) }
			: {}),
		...(state.contextTokens !== undefined ? { conversation_context_tokens: state.contextTokens } : {}),
		...(state.previousTurnHadError ? { previous_turn_had_error: true } : {}),
	};
}

const MECHANICAL_PATTERNS: RegExp[] = [
	/^(yes|yep|yeah|ok|okay|sure|lgtm|looks good|sounds good|go ahead|do it|ship it|proceed|please do)[.!,\s]*$/i,
	/^(yes[,\s]+)?(commit|push|commit and push|commit & push|open a? ?pr|create a? ?pr|merge|tag|release|publish)(\s+(it|this|that|now|please|and push|and open a? ?pr))?[.!\s]*$/i,
	/^(run|re-?run)\s+(the\s+)?(tests?|test suite|lint|linter|typecheck|build|ci|format(ter)?)(\s+please)?[.!\s]*$/i,
	/^(git\s+(status|diff|log|push|pull|commit|tag)|npm\s+(test|run\s+(test|build|lint|typecheck)))(\s+.*)?$/i,
	/^(format|prettier|lint|fix\s+(the\s+)?(typo|typos|formatting|whitespace|imports?))\b/i,
];

const CORRECTION_PATTERNS: RegExp[] = [
	/\b(that\s+(broke|failed|didn'?t\s+work|is\s+wrong)|still\s+(failing|broken|getting|throwing)|wrong\s+(file|approach|branch|answer)|you\s+(missed|forgot|broke|deleted|removed)|undo\s+that|revert\s+(that|this)|no[,\s]+(don'?t|not\s+that|actually))\b/i,
];

const HARD_PATTERNS: RegExp[] = [
	/\b(architect(ure)?|redesign|migrate|migration|race\s+condition|deadlock|memory\s+leak|security\s+audit|root\s+cause|deep\s+dive|from\s+scratch|multi-?(file|repo|service)|refactor\s+(the\s+)?(entire|whole|core)|trade-?offs?|compare\s+architectures?)\b/i,
];

/**
 * Ultra-conservative fallback heuristic when no live classifier model is configured.
 * Only flags unmistakably mechanical prompts above 0.90; defaults ambiguous prompts
 * to `standard` (or `hard`) so it never recklessly downgrades.
 */
export function classifyHeuristic(state: TaskClassifierState): TaskClassification {
	const started = Date.now();
	const prompt = state.prompt.trim();

	const isCorrection = CORRECTION_PATTERNS.some((re) => re.test(prompt));
	const correctionConfidence = isCorrection ? 0.85 : 0.05;

	if (isCorrection || state.previousTurnHadError) {
		return {
			taskClass: "hard",
			confidence: 0.8,
			probabilities: { mechanical: 0.02, standard: 0.18, hard: 0.8 },
			isCorrection,
			correctionConfidence,
			source: "heuristic",
			latencyMs: Date.now() - started,
		};
	}

	if (prompt.length <= 160 && MECHANICAL_PATTERNS.some((re) => re.test(prompt))) {
		return {
			taskClass: "mechanical",
			confidence: 0.93,
			probabilities: { mechanical: 0.93, standard: 0.06, hard: 0.01 },
			isCorrection: false,
			correctionConfidence,
			source: "heuristic",
			latencyMs: Date.now() - started,
		};
	}

	if (HARD_PATTERNS.some((re) => re.test(prompt)) || prompt.length > 900) {
		return {
			taskClass: "hard",
			confidence: 0.72,
			probabilities: { mechanical: 0.03, standard: 0.25, hard: 0.72 },
			isCorrection: false,
			correctionConfidence,
			source: "heuristic",
			latencyMs: Date.now() - started,
		};
	}

	return {
		taskClass: "standard",
		confidence: 0.6,
		probabilities: { mechanical: 0.15, standard: 0.6, hard: 0.25 },
		isCorrection: false,
		correctionConfidence,
		source: "heuristic",
		latencyMs: Date.now() - started,
	};
}

export async function classifyTask(
	state: TaskClassifierState,
	opts: {
		hostClassifier?: HostClassifierFn;
		systemOneUrl?: string | null;
		classifierModel?: string | null;
		timeoutMs?: number;
	} = {},
): Promise<TaskClassification> {
	// 1. Prefer host-native classifier (e.g. Pi modelRegistry.classify)
	if (opts.hostClassifier) {
		const started = Date.now();
		try {
			const res = await opts.hostClassifier({
				state: buildClassifierStatePayload(state),
				questions: TASK_CLASSIFIER_QUESTIONS,
			});
			if (res?.answers) {
				return parseClassifierAnswers(res.answers, res.source, Date.now() - started);
			}
		} catch {
			// Fall through cleanly
		}
	}

	// 2. Direct System One REST if API key is configured
	const sysOne = await classifyWithSystemOne(state, {
		url: opts.systemOneUrl ?? undefined,
		model: opts.classifierModel ?? undefined,
		timeoutMs: opts.timeoutMs,
	});
	if (sysOne) return sysOne;

	// 3. Conservative local heuristic
	return classifyHeuristic(state);
}

/**
 * Asymmetric safety policy:
 * - Escalates aggressively on errors, user corrections, or P(hard) >= hardThreshold (0.55)
 * - Downgrades to mechanical/low-effort ONLY when P(mechanical) >= mechanicalThreshold (0.90)
 *   and zero error/correction signals are present.
 */
export function resolveAutoRouteDirective(
	classification: TaskClassification,
	cfg: ParetoConfig,
	opts: { previousTurnHadError?: boolean } = {},
): AutoRouteDirective {
	const ar = cfg.autoRoute;
	const allowModelSwitch = ar.mode === "auto" || ar.mode === "shadow";

	if (opts.previousTurnHadError) {
		return {
			effectiveClass: "hard",
			reason: "escalated: previous turn ended with an error",
			preset: "hard",
			weights: cfg.presets.hard ?? cfg.weights,
			minPerf: ar.hardMinPerf ?? undefined,
			allowModelSwitch,
		};
	}

	if (classification.correctionConfidence >= ar.correctionThreshold) {
		return {
			effectiveClass: "hard",
			reason: `escalated: user correction detected (P=${classification.correctionConfidence.toFixed(2)})`,
			preset: "hard",
			weights: cfg.presets.hard ?? cfg.weights,
			minPerf: ar.hardMinPerf ?? undefined,
			allowModelSwitch,
		};
	}

	if (
		classification.taskClass === "hard" ||
		classification.probabilities.hard >= ar.hardThreshold
	) {
		const pHard = Math.max(
			classification.probabilities.hard,
			classification.taskClass === "hard" ? classification.confidence : 0,
		);
		return {
			effectiveClass: "hard",
			reason: `classified hard (P=${pHard.toFixed(2)} >= ${ar.hardThreshold})`,
			preset: "hard",
			weights: cfg.presets.hard ?? cfg.weights,
			minPerf: ar.hardMinPerf ?? undefined,
			allowModelSwitch,
		};
	}

	if (
		classification.taskClass === "mechanical" &&
		classification.confidence >= ar.mechanicalThreshold
	) {
		return {
			effectiveClass: "mechanical",
			reason: `high-confidence mechanical (P=${classification.confidence.toFixed(2)} >= ${ar.mechanicalThreshold})`,
			preset: "stretch",
			weights: cfg.presets.stretch ?? cfg.weights,
			maxEffort: "low",
			allowModelSwitch,
		};
	}

	const heldBack =
		classification.taskClass === "mechanical"
			? `held at standard: mechanical P=${classification.confidence.toFixed(2)} < ${ar.mechanicalThreshold}`
			: `classified standard (P=${classification.confidence.toFixed(2)})`;

	return {
		effectiveClass: "standard",
		reason: heldBack,
		preset: "balanced",
		weights: cfg.presets.balanced ?? cfg.weights,
		allowModelSwitch,
	};
}
