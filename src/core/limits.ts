import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getHomeStateDir } from "./config.ts";
import type { CooldownEntry, ModelDescriptor, ProviderLimitSnapshot, RateLimitWindow } from "./types.ts";

interface PersistedLimits {
	cooldowns: Record<string, CooldownEntry>;
	telemetry: Record<string, ProviderLimitSnapshot>;
}

export const PROVIDER_ALIASES: Record<string, string> = {
	claude: "claude-code",
	"claude-code": "claude-code",
	anthropic: "anthropic",
	codex: "codex",
	"openai-codex": "openai-codex",
	openai: "openai",
	google: "google-vertex",
	vertex: "google-vertex",
	"google-vertex": "google-vertex",
	"vertex-anthropic": "vertex-anthropic",
	go: "opencode-go",
	"opencode-go": "opencode-go",
	openrouter: "openrouter",
};

export function getLimitsPath(): string {
	return join(getHomeStateDir(), "limits.json");
}

export function parseDurationMs(raw: string): number | null {
	const s = raw.trim().toLowerCase();
	if (!s) return null;

	const match = /^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d|day|w|wk)$/.exec(s);
	if (match) {
		const n = Number(match[1]);
		const unit = match[2];
		if (!Number.isFinite(n) || n <= 0) return null;
		const mult =
			unit === "s" || unit === "sec"
				? 1_000
				: unit === "m" || unit === "min"
					? 60_000
					: unit === "h" || unit === "hr"
						? 3_600_000
						: unit === "d" || unit === "day"
							? 86_400_000
							: 7 * 86_400_000;
		return Math.round(n * mult);
	}

	const parsedDate = Date.parse(raw);
	if (Number.isFinite(parsedDate) && parsedDate > Date.now()) {
		return parsedDate - Date.now();
	}

	return null;
}

export function formatRemaining(untilMs: number, nowMs = Date.now()): string {
	const diff = Math.max(0, untilMs - nowMs);
	const mins = Math.ceil(diff / 60_000);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	const remMins = mins % 60;
	if (hrs < 48) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
	const days = Math.floor(hrs / 24);
	const remHrs = hrs % 24;
	return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
}

function parseHeaderTimestamp(val: string | undefined, nowMs: number): number | undefined {
	if (!val) return undefined;
	const trimmed = val.trim();
	const num = Number(trimmed);
	if (Number.isFinite(num) && num > 0) {
		if (num > 1e12) return num;
		if (num > 1e9) return num * 1000;
		return nowMs + num * 1000;
	}
	const dt = Date.parse(trimmed);
	if (Number.isFinite(dt)) return dt;
	return undefined;
}

function parseUtilizationPct(val: string | undefined): number | undefined {
	if (!val) return undefined;
	const num = Number(val.trim().replace(/%$/, ""));
	if (!Number.isFinite(num) || num < 0) return undefined;
	return num <= 1.0 && !val.includes("%") ? Math.round(num * 1000) / 10 : Math.round(num * 10) / 10;
}

export class LimitStore {
	private data: PersistedLimits = { cooldowns: {}, telemetry: {} };
	readonly path: string;

	constructor(path = getLimitsPath()) {
		this.path = path;
		this.reload();
	}

	reload(): void {
		if (!existsSync(this.path)) {
			this.data = { cooldowns: {}, telemetry: {} };
			return;
		}
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf-8")) as Partial<PersistedLimits>;
			this.data = {
				cooldowns: parsed.cooldowns ?? {},
				telemetry: parsed.telemetry ?? {},
			};
			this.pruneExpired();
		} catch {
			this.data = { cooldowns: {}, telemetry: {} };
		}
	}

	private save(): void {
		this.pruneExpired();
		mkdirSync(dirname(this.path), { recursive: true });
		writeFileSync(this.path, JSON.stringify(this.data, null, 2) + "\n", "utf-8");
	}

	pruneExpired(nowMs = Date.now()): void {
		for (const [k, entry] of Object.entries(this.data.cooldowns)) {
			if (entry.untilMs <= nowMs) {
				delete this.data.cooldowns[k];
			}
		}
	}

	activeCooldowns(nowMs = Date.now()): CooldownEntry[] {
		this.pruneExpired(nowMs);
		return Object.values(this.data.cooldowns).sort((a, b) => a.untilMs - b.untilMs);
	}

	telemetrySnapshots(): ProviderLimitSnapshot[] {
		return Object.values(this.data.telemetry).sort((a, b) => a.provider.localeCompare(b.provider));
	}

	park(entry: Omit<CooldownEntry, "updatedAt">): CooldownEntry {
		const full: CooldownEntry = { ...entry, updatedAt: Date.now() };
		this.data.cooldowns[full.key] = full;
		this.save();
		return full;
	}

	/**
	 * Shared target resolver for CLI, MCP, and Pi `/pareto park <target> [duration]`.
	 */
	parkByQuery(
		target: string,
		duration: string,
		availableModels: ModelDescriptor[] = [],
		providerAliasOverrides: Record<string, string> = {},
	): CooldownEntry {
		const durMs = parseDurationMs(duration);
		if (!durMs) {
			throw new Error(`Invalid duration "${duration}". Examples: 30m, 5h, 2d, 7d`);
		}
		const untilMs = Date.now() + durMs;
		const low = target.trim().toLowerCase();
		const aliases = { ...PROVIDER_ALIASES, ...providerAliasOverrides };

		if (low in aliases) {
			const prov = aliases[low];
			return this.park({
				key: prov,
				scope: "provider",
				provider: prov,
				untilMs,
				reason: "manual park",
				source: "manual",
			});
		}

		if (target.includes("/")) {
			const [prov, ...rest] = target.split("/");
			const mid = rest.join("/");
			return this.park({
				key: `${prov.toLowerCase()}/${mid.toLowerCase()}`,
				scope: "model",
				provider: prov,
				modelId: mid,
				untilMs,
				reason: "manual park",
				source: "manual",
			});
		}

		const matches = availableModels.filter((m) => m.id.toLowerCase().includes(low));
		const exact = matches.find((m) => m.id.toLowerCase() === low);
		if (exact || matches.length === 1) {
			const m = exact ?? matches[0];
			return this.park({
				key: `${m.provider.toLowerCase()}/${m.id.toLowerCase()}`,
				scope: "model",
				provider: m.provider,
				modelId: m.id,
				untilMs,
				reason: "manual park",
				source: "manual",
			});
		}

		return this.park({
			key: `model:${low}`,
			scope: "model",
			modelId: low,
			untilMs,
			reason: "manual park",
			source: "manual",
		});
	}

	unpark(target?: string): number {
		if (!target || target === "all") {
			const count = Object.keys(this.data.cooldowns).length;
			this.data.cooldowns = {};
			this.save();
			return count;
		}
		const q = target.toLowerCase();
		let removed = 0;
		for (const [k, entry] of Object.entries(this.data.cooldowns)) {
			if (
				k.toLowerCase() === q ||
				k.toLowerCase().includes(q) ||
				entry.modelId?.toLowerCase().includes(q) ||
				entry.provider?.toLowerCase() === q
			) {
				delete this.data.cooldowns[k];
				removed++;
			}
		}
		if (removed > 0) this.save();
		return removed;
	}

	getBlockingCooldown(provider: string, modelId: string, nowMs = Date.now()): CooldownEntry | null {
		const pLow = provider.toLowerCase();
		const mLow = modelId.toLowerCase();
		const exactKey = `${pLow}/${mLow}`;

		for (const entry of Object.values(this.data.cooldowns)) {
			if (entry.untilMs <= nowMs) continue;
			if (entry.scope === "provider" && entry.provider?.toLowerCase() === pLow) {
				return entry;
			}
			if (entry.scope === "model") {
				if (entry.key.toLowerCase() === exactKey) return entry;
				if (
					(!entry.provider || entry.provider.toLowerCase() === pLow) &&
					entry.modelId &&
					mLow.includes(entry.modelId.toLowerCase())
				) {
					return entry;
				}
			}
		}
		return null;
	}

	recordProviderResponse(
		provider: string,
		modelId: string,
		status: number,
		rawHeaders: Record<string, string>,
		softAvoidPct = 98,
	): { parked: CooldownEntry | null; telemetryUpdated: boolean } {
		const nowMs = Date.now();
		const headers: Record<string, string> = {};
		for (const [k, v] of Object.entries(rawHeaders ?? {})) {
			headers[k.toLowerCase()] = v;
		}

		const windows: RateLimitWindow[] = [];

		const a5u = parseUtilizationPct(headers["anthropic-ratelimit-unified-5h-utilization"]);
		if (a5u !== undefined) {
			windows.push({
				label: "5h",
				utilizationPct: a5u,
				resetAtMs: parseHeaderTimestamp(headers["anthropic-ratelimit-unified-5h-reset"], nowMs),
			});
		}
		const a7u = parseUtilizationPct(headers["anthropic-ratelimit-unified-7d-utilization"]);
		if (a7u !== undefined) {
			windows.push({
				label: "7d",
				utilizationPct: a7u,
				resetAtMs: parseHeaderTimestamp(headers["anthropic-ratelimit-unified-7d-reset"], nowMs),
			});
		}

		const c1u = parseUtilizationPct(headers["x-codex-primary-used-percent"]);
		if (c1u !== undefined) {
			windows.push({
				label: "5h",
				utilizationPct: c1u,
				resetAtMs: parseHeaderTimestamp(
					headers["x-codex-primary-reset-at"] ?? headers["x-codex-primary-reset-after-seconds"],
					nowMs,
				),
			});
		}
		const c2u = parseUtilizationPct(headers["x-codex-secondary-used-percent"]);
		if (c2u !== undefined) {
			windows.push({
				label: "7d",
				utilizationPct: c2u,
				resetAtMs: parseHeaderTimestamp(
					headers["x-codex-secondary-reset-at"] ?? headers["x-codex-secondary-reset-after-seconds"],
					nowMs,
				),
			});
		}

		const unifiedStatus = headers["anthropic-ratelimit-unified-status"];
		const claim = headers["anthropic-ratelimit-unified-representative-claim"];

		let telemetryUpdated = false;
		if (windows.length > 0 || unifiedStatus) {
			this.data.telemetry[provider.toLowerCase()] = {
				provider,
				status: unifiedStatus,
				claim,
				windows,
				updatedAt: nowMs,
			};
			telemetryUpdated = true;
		}

		const isHard429 = status === 429 || unifiedStatus === "rejected";
		const exhaustedWindow = windows.find((w) => w.utilizationPct >= softAvoidPct);

		if (!isHard429 && !exhaustedWindow) {
			if (telemetryUpdated) this.save();
			return { parked: null, telemetryUpdated };
		}

		const retryAfterMs = parseHeaderTimestamp(headers["retry-after"], nowMs);
		const claimLow = (claim ?? "").toLowerCase();

		const isModelSpecificClaim =
			claimLow.includes("opus") ||
			claimLow.includes("sonnet") ||
			claimLow.includes("fable") ||
			claimLow.includes("haiku") ||
			claimLow.includes("model");
		const isProviderWideClaim =
			!isModelSpecificClaim &&
			(claimLow.includes("five_hour") ||
				claimLow === "seven_day" ||
				exhaustedWindow?.label === "5h");

		const untilMs =
			exhaustedWindow?.resetAtMs ??
			retryAfterMs ??
			windows.find((w) => w.resetAtMs)?.resetAtMs ??
			nowMs + (isProviderWideClaim ? 5 * 3_600_000 : 3_600_000);

		const reason = isHard429
			? `HTTP 429${claim ? ` (${claim})` : ""}`
			: `${exhaustedWindow!.label} quota at ${exhaustedWindow!.utilizationPct}%`;

		const source: CooldownEntry["source"] = isHard429 ? "auto-429" : "auto-header";

		const parked = isProviderWideClaim
			? this.park({
					key: provider.toLowerCase(),
					scope: "provider",
					provider,
					untilMs,
					reason,
					source,
				})
			: this.park({
					key: `${provider.toLowerCase()}/${modelId.toLowerCase()}`,
					scope: "model",
					provider,
					modelId,
					untilMs,
					reason,
					source,
				});

		return { parked, telemetryUpdated };
	}

	formatReport(nowMs = Date.now()): string {
		const active = this.activeCooldowns(nowMs);
		const snaps = this.telemetrySnapshots();
		const lines: string[] = [];

		lines.push("Active Cooldowns (shared across all harnesses):");
		if (active.length === 0) {
			lines.push("  (none)");
		} else {
			for (const c of active) {
				lines.push(
					`  [${c.scope}] ${c.key.padEnd(32)} resets in ${formatRemaining(c.untilMs, nowMs).padStart(7)}  (${c.reason}, ${c.source})`,
				);
			}
		}

		lines.push("", "Observed Provider Rate-Limit Headers:");
		if (snaps.length === 0) {
			lines.push("  (none observed yet)");
		} else {
			for (const s of snaps) {
				const wStr = s.windows
					.map(
						(w) =>
							`${w.label}=${w.utilizationPct}%${w.resetAtMs ? ` (reset ${formatRemaining(w.resetAtMs, nowMs)})` : ""}`,
					)
					.join(", ");
				const meta = [s.status, s.claim].filter(Boolean).join(" / ");
				lines.push(`  ${s.provider.padEnd(18)} ${wStr || "(no windows)"}${meta ? `  [${meta}]` : ""}`);
			}
		}

		lines.push("", `Limits file: ${this.path}`);
		return lines.join("\n");
	}
}
