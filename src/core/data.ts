import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getHomeStateDir } from "./config.ts";

const USER_AGENT = "pareto-router/0.1";

const URLS = {
	benchlmModels: "https://benchlm.ai/data/models.json",
	benchlmLeaderboard: "https://benchlm.ai/data/leaderboard.json",
	benchlmSpeed: "https://benchlm.ai/data/speed.json",
	benchlmPricing: "https://benchlm.ai/data/pricing.json",
	epochZip: "https://epoch.ai/data/benchmark_data.zip",
	goModels: "https://opencode.ai/inference/go/v1/models",
	goUsage: "https://opencode.ai/inference/go/v1/usage",
} as const;

export interface RawDataset {
	benchlmModels: { generatedAt?: string; items: any[] };
	benchlmLeaderboard: { categories: Record<string, any[]> };
	benchlmSpeed: { items: any[] };
	benchlmPricing: { items: any[] };
	epochZip: Buffer | null;
	goModels: any[];
	goUsage: Record<string, any> | null;
}

export function getCacheDir(): string {
	return join(getHomeStateDir(), "cache");
}

async function fetchCachedBytes(
	filename: string,
	url: string,
	ttlMs: number,
	refresh: boolean,
): Promise<Buffer> {
	const cacheDir = getCacheDir();
	mkdirSync(cacheDir, { recursive: true });
	const cachePath = join(cacheDir, filename);

	if (!refresh && existsSync(cachePath)) {
		const age = Date.now() - statSync(cachePath).mtimeMs;
		if (age < ttlMs) {
			return readFileSync(cachePath);
		}
	}

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 30_000);
	try {
		const res = await fetch(url, {
			headers: { "User-Agent": USER_AGENT },
			signal: controller.signal,
		});
		if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
		const buf = Buffer.from(await res.arrayBuffer());
		writeFileSync(cachePath, buf);
		return buf;
	} catch (err) {
		if (existsSync(cachePath)) return readFileSync(cachePath);
		throw err;
	} finally {
		clearTimeout(timeout);
	}
}

async function fetchCachedJson<T>(
	filename: string,
	url: string,
	ttlMs: number,
	refresh: boolean,
): Promise<T> {
	const buf = await fetchCachedBytes(filename, url, ttlMs, refresh);
	return JSON.parse(buf.toString("utf-8")) as T;
}

async function fetchGoUsage(apiKey: string | undefined): Promise<Record<string, any> | null> {
	if (!apiKey) return null;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 10_000);
	try {
		const res = await fetch(URLS.goUsage, {
			headers: {
				"User-Agent": USER_AGENT,
				Authorization: `Bearer ${apiKey}`,
			},
			signal: controller.signal,
		});
		if (!res.ok) return null;
		return (await res.json()) as Record<string, any>;
	} catch {
		return null;
	} finally {
		clearTimeout(timeout);
	}
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export async function loadDatasets(options: {
	refresh?: boolean;
	goApiKey?: string;
} = {}): Promise<RawDataset> {
	const refresh = Boolean(options.refresh);

	const [
		benchlmModels,
		benchlmLeaderboard,
		benchlmSpeed,
		benchlmPricing,
		epochZip,
		goModelsDoc,
		goUsage,
	] = await Promise.all([
		fetchCachedJson<{ generatedAt?: string; items: any[] }>(
			"benchlm_models.json",
			URLS.benchlmModels,
			DAY_MS,
			refresh,
		),
		fetchCachedJson<{ categories: Record<string, any[]> }>(
			"benchlm_leaderboard.json",
			URLS.benchlmLeaderboard,
			DAY_MS,
			refresh,
		),
		fetchCachedJson<{ items: any[] }>("benchlm_speed.json", URLS.benchlmSpeed, DAY_MS, refresh),
		fetchCachedJson<{ items: any[] }>("benchlm_pricing.json", URLS.benchlmPricing, DAY_MS, refresh),
		fetchCachedBytes("epoch_benchmark_data.zip", URLS.epochZip, DAY_MS, refresh).catch(() => null),
		fetchCachedJson<{ data?: any[] }>("opencode_go_models.json", URLS.goModels, HOUR_MS, refresh).catch(
			() => ({ data: [] }),
		),
		fetchGoUsage(options.goApiKey ?? process.env.OPENCODE_GO_API_KEY),
	]);

	return {
		benchlmModels,
		benchlmLeaderboard,
		benchlmSpeed,
		benchlmPricing,
		epochZip,
		goModels: goModelsDoc.data ?? [],
		goUsage,
	};
}
