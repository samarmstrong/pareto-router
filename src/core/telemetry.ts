/**
 * Append-only Shadow Mode & Auto-Route telemetry store (`~/.pareto-router/telemetry.jsonl`).
 *
 * Records actual turn outcomes alongside counterfactual cache-aware Pareto
 * recommendations and computes implicit user-satisfaction / correction rates
 * (Cursor's primary online signal: moving forward vs. correcting the agent).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getHomeStateDir } from "./config.ts";
import type {
	SwitchDecisionMode,
	TaskClass,
	TelemetrySummary,
	TurnTelemetryEntry,
} from "./types.ts";

export function getTelemetryPath(): string {
	return join(getHomeStateDir(), "telemetry.jsonl");
}

export class TelemetryStore {
	readonly path: string;

	constructor(path = getTelemetryPath()) {
		this.path = path;
	}

	append(entry: TurnTelemetryEntry): void {
		mkdirSync(dirname(this.path), { recursive: true });
		appendFileSync(this.path, `${JSON.stringify(entry)}\n`, "utf-8");
	}

	readAll(sinceDays?: number): TurnTelemetryEntry[] {
		if (!existsSync(this.path)) return [];
		const cutoffMs =
			sinceDays !== undefined && Number.isFinite(sinceDays) && sinceDays > 0
				? Date.now() - sinceDays * 86_400_000
				: 0;

		const raw = readFileSync(this.path, "utf-8");
		const out: TurnTelemetryEntry[] = [];
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const entry = JSON.parse(trimmed) as TurnTelemetryEntry;
				if (cutoffMs > 0) {
					const ts = Date.parse(entry.timestamp);
					if (Number.isFinite(ts) && ts < cutoffMs) continue;
				}
				out.push(entry);
			} catch {
				// Skip malformed line
			}
		}
		return out;
	}

	summarize(opts: { sinceDays?: number; mechanicalThreshold?: number; correctionThreshold?: number } = {}): TelemetrySummary {
		const entries = this.readAll(opts.sinceDays);
		const mechThresh = opts.mechanicalThreshold ?? 0.9;
		const corrThresh = opts.correctionThreshold ?? 0.7;

		const byClass: Record<TaskClass, number> = { mechanical: 0, standard: 0, hard: 0 };
		const byDecisionMode: Record<SwitchDecisionMode, number> = {
			"cold-route": 0,
			"stay-same": 0,
			"effort-shift": 0,
			"shared-cache-switch": 0,
			"cold-switch": 0,
		};

		let highConfMechanicalCount = 0;
		let totalActualCostUsd = 0;
		let totalCounterfactualCostUsd = 0;
		let cacheMissesAvoided = 0;

		// Group by sessionId to attribute next-turn corrections cleanly without mutating JSONL
		const bySession = new Map<string, TurnTelemetryEntry[]>();
		for (const e of entries) {
			byClass[e.directive.effectiveClass] = (byClass[e.directive.effectiveClass] ?? 0) + 1;
			if (
				e.classification.taskClass === "mechanical" &&
				e.classification.confidence >= mechThresh &&
				!e.classification.isCorrection
			) {
				highConfMechanicalCount++;
			}
			if (e.recommended) {
				byDecisionMode[e.recommended.decisionMode] =
					(byDecisionMode[e.recommended.decisionMode] ?? 0) + 1;
				if (
					e.contextTokens > 0 &&
					(e.recommended.decisionMode === "stay-same" ||
						e.recommended.decisionMode === "effort-shift" ||
						e.recommended.decisionMode === "shared-cache-switch")
				) {
					cacheMissesAvoided++;
				}
			}

			const actualUsd = Number.isFinite(e.actual.costUsd) ? Math.max(0, e.actual.costUsd) : 0;
			totalActualCostUsd += actualUsd;

			// Counterfactual cost: if we know actual cost & recommended estCostUsd, bound conservatively
			if (e.mode === "shadow" && e.recommended) {
				if (e.recommended.decisionMode === "stay-same") {
					totalCounterfactualCostUsd += actualUsd;
				} else if (e.counterfactualDeltaUsd !== null && Number.isFinite(e.counterfactualDeltaUsd)) {
					totalCounterfactualCostUsd += Math.max(0, actualUsd - e.counterfactualDeltaUsd);
				} else if (e.recommended.estCostUsd !== null && Number.isFinite(e.recommended.estCostUsd)) {
					totalCounterfactualCostUsd += Math.max(0, e.recommended.estCostUsd);
				} else {
					totalCounterfactualCostUsd += actualUsd;
				}
			} else {
				totalCounterfactualCostUsd += actualUsd;
			}

			const list = bySession.get(e.sessionId) ?? [];
			list.push(e);
			bySession.set(e.sessionId, list);
		}

		let evaluatedTurns = 0;
		let totalCorrected = 0;
		let downgradeTurns = 0;
		let downgradeCorrected = 0;

		for (const sessEntries of bySession.values()) {
			sessEntries.sort((a, b) => a.turnIndex - b.turnIndex);
			for (let i = 0; i < sessEntries.length; i++) {
				const cur = sessEntries[i];
				const next = sessEntries[i + 1];
				const wasCorrected =
					cur.nextTurnWasCorrection !== undefined
						? cur.nextTurnWasCorrection
						: next
							? next.classification.correctionConfidence >= corrThresh
							: undefined;

				if (wasCorrected === undefined) continue;
				evaluatedTurns++;
				if (wasCorrected) totalCorrected++;

				const wasDowngrade =
					cur.directive.effectiveClass === "mechanical" ||
					(cur.recommended?.decisionMode === "effort-shift" && cur.directive.preset === "stretch");
				if (wasDowngrade) {
					downgradeTurns++;
					if (wasCorrected) downgradeCorrected++;
				}
			}
		}

		const estimatedSavingsUsd = Math.max(0, totalActualCostUsd - totalCounterfactualCostUsd);
		const estimatedSavingsPct =
			totalActualCostUsd > 0 ? (100 * estimatedSavingsUsd) / totalActualCostUsd : 0;

		return {
			totalTurns: entries.length,
			sinceIso: entries.length > 0 ? entries[0].timestamp : null,
			byClass,
			highConfMechanicalCount,
			byDecisionMode,
			totalActualCostUsd,
			totalCounterfactualCostUsd,
			estimatedSavingsUsd,
			estimatedSavingsPct,
			cacheMissesAvoided,
			correctionStats: {
				evaluatedTurns,
				overallCorrectionRatePct: evaluatedTurns > 0 ? (100 * totalCorrected) / evaluatedTurns : 0,
				downgradeTurns,
				downgradeCorrectionRatePct: downgradeTurns > 0 ? (100 * downgradeCorrected) / downgradeTurns : 0,
			},
		};
	}

	formatReport(opts: { sinceDays?: number; mechanicalThreshold?: number; correctionThreshold?: number } = {}): string {
		const s = this.summarize(opts);
		if (s.totalTurns === 0) {
			return [
				"Pareto Telemetry Report (no turns recorded yet)",
				`Store: ${this.path}`,
				"Enable shadow mode in Pi via `/pareto mode shadow` to start collecting counterfactual data.",
			].join("\n");
		}

		const pct = (n: number) => `${((100 * n) / s.totalTurns).toFixed(1)}%`;
		const windowLabel = opts.sinceDays ? `last ${opts.sinceDays}d` : `since ${(s.sinceIso ?? "").slice(0, 10)}`;

		const lines = [
			`Pareto Shadow / Auto-Route Telemetry (${s.totalTurns} turns, ${windowLabel})`,
			`Store: ${this.path}`,
			"",
			"Task Class Breakdown:",
			`  mechanical : ${String(s.byClass.mechanical).padStart(4)} (${pct(s.byClass.mechanical)})  [P>=${opts.mechanicalThreshold ?? 0.9}: ${s.highConfMechanicalCount}]`,
			`  standard   : ${String(s.byClass.standard).padStart(4)} (${pct(s.byClass.standard)})`,
			`  hard       : ${String(s.byClass.hard).padStart(4)} (${pct(s.byClass.hard)})`,
			"",
			"Cache-Aware Routing Actions:",
			`  stay-same           : ${s.byDecisionMode["stay-same"]}`,
			`  effort-shift (warm) : ${s.byDecisionMode["effort-shift"]}`,
			`  shared-cache-switch : ${s.byDecisionMode["shared-cache-switch"]}`,
			`  cold-switch         : ${s.byDecisionMode["cold-switch"]}`,
			`  cold-route (turn 0) : ${s.byDecisionMode["cold-route"]}`,
			`  warm cache misses avoided: ${s.cacheMissesAvoided}`,
			"",
			"Cost & Counterfactual Savings:",
			`  Actual spend         : $${s.totalActualCostUsd.toFixed(3)}`,
			`  Counterfactual spend : $${s.totalCounterfactualCostUsd.toFixed(3)}`,
			`  Est. savings         : $${s.estimatedSavingsUsd.toFixed(3)} (${s.estimatedSavingsPct.toFixed(1)}%)`,
			"",
			"Implicit Satisfaction (Next-Turn Correction Rate):",
			`  Evaluated turn pairs : ${s.correctionStats.evaluatedTurns}`,
			`  Overall corrections  : ${s.correctionStats.overallCorrectionRatePct.toFixed(1)}%`,
			`  On downgrade turns   : ${s.correctionStats.downgradeCorrectionRatePct.toFixed(1)}% (${s.correctionStats.downgradeTurns} turns)`,
		];
		return lines.join("\n");
	}
}
