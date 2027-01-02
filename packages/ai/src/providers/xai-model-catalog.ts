/** Only keep model-selection metadata. A catalog row has no authority over headers, hosts or credentials. */
import { getModel } from "../models.ts";
import { type Api, type Model, RANKED_THINKING_LEVELS, type ThinkingLevelMap } from "../types.ts";
import { asRecord } from "../utils/value-guards.ts";
import { requestXaiAccount } from "./xai-account.ts";
import { XAI_CLI_PROXY_BASE_URL } from "./xai-cli-identity.ts";

function tokenLimit(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100_000_000;
}

function selection(value: unknown) {
	const row = asRecord(value);
	if (!row || typeof row.id !== "string" || !/^grok-[a-z0-9][a-z0-9._-]{0,95}$/.test(row.id)) return;
	if (row.api_backend !== "responses" || row.model_family !== "xai" || row.hidden || row.user_selectable === false)
		return;
	if (row.model !== undefined && row.model !== row.id) return;
	const context = row.context_window;
	const max = row.max_completion_tokens ?? context;
	if (!tokenLimit(context) || !tokenLimit(max)) return;
	const levels = Array.isArray(row.reasoning_efforts)
		? row.reasoning_efforts.map((item) => asRecord(item)?.value ?? item)
		: [];
	const efforts = RANKED_THINKING_LEVELS.filter((level) => level !== "off").filter((level) => levels.includes(level));
	return {
		id: row.id,
		api_backend: "responses",
		model_family: "xai",
		context_window: context,
		max_completion_tokens: Math.min(context, max),
		vision: row.vision === true,
		supports_reasoning_effort: row.supports_reasoning_effort === true,
		reasoning_efforts: efforts,
		reasoning_effort: efforts.find((level) => level === row.reasoning_effort),
	};
}

export async function discoverXaiModels(accessToken: string, signal: AbortSignal) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
	const body = asRecord(await requestXaiAccount("/models", { accessToken, signal: deadline }));
	const rows = body?.data;
	if (!Array.isArray(rows) || rows.length > 1024) throw new Error("Invalid xAI model list");
	const catalog = rows.map(selection).filter((row) => row !== undefined);
	if (rows.length && !catalog.length) throw new Error("No compatible xAI model metadata");
	return catalog;
}

export function withXaiCatalog(models: Model<Api>[], catalog: unknown): Model<Api>[] {
	if (!Array.isArray(catalog) || catalog.length > 1024) return models;
	const ids = new Map<string, number>();
	models.forEach((model, index) => {
		if (model.provider === "xai") ids.set(model.id, index);
	});
	const result = models.slice();
	for (const candidate of catalog) {
		const row = selection(candidate);
		if (!row) continue;
		const index = ids.get(row.id);
		const existing = index === undefined ? undefined : result[index];
		if (existing) {
			// A future generated Completions entry can share a subscription ID. Preserve local definitions.
			const bundled = getModel("xai", row.id);
			if (
				existing.api !== "openai-completions" ||
				bundled?.api !== existing.api ||
				JSON.stringify(existing) !== JSON.stringify(bundled)
			)
				continue;
		}
		const thinkingLevelMap: ThinkingLevelMap = {};
		if (row.supports_reasoning_effort) {
			if (row.reasoning_efforts.length)
				for (const level of RANKED_THINKING_LEVELS) {
					thinkingLevelMap[level] = row.reasoning_efforts.find((e) => e === level) ?? null;
				}
			thinkingLevelMap.off = null;
		}
		ids.set(row.id, index ?? result.length);
		result[index ?? result.length] = {
			provider: "xai",
			id: row.id,
			name: row.id.replace(/^grok-/, "Grok "),
			api: "openai-responses",
			baseUrl: XAI_CLI_PROXY_BASE_URL,
			contextWindow: row.context_window,
			maxTokens: row.max_completion_tokens,
			input: row.vision ? ["text", "image"] : ["text"],
			reasoning: row.supports_reasoning_effort,
			defaultThinkingLevel: row.reasoning_effort,
			thinkingLevelMap,
			cost: existing?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			costDefaulted: existing ? existing.costDefaulted : true,
		};
	}
	return result;
}
