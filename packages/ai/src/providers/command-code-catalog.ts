/** Validate and project Command Code public metadata identically for generated and runtime catalogs. */

import type { Model, ModelCost, ModelCostTier, ThinkingLevelMap } from "../types.ts";
import { isRecord } from "../utils/value-guards.ts";
import { AccountRequestError, readBoundedResponseText, retryAfterMs } from "./account-request.ts";
import { commandCodeCatalogPlan } from "./command-code-plans.ts";

export { AccountRequestError };
export const COMMAND_CODE_PROVIDER = "command-code";
export const COMMAND_CODE_BASE_URL = "https://api.commandcode.ai";
export const COMMAND_CODE_CATALOG_URL = `${COMMAND_CODE_BASE_URL}/provider/v1/models?view=client`;
export const COMMAND_CODE_CATALOG_BYTES = 1024 * 1024;

// A profile unknown to Command Code 1.99.1 needs a client update before selection.
const SUPPORTED_PROFILES = new Set([
	"standard-v1",
	"no-deferred-tools-v1",
	"private-reasoning-v1",
	"anthropic-interleaved-v1",
	"anthropic-prefix-bound-v1",
	"anthropic-prefix-bound-forced-v1",
]);
/** The catalogue layout this reader understands. */
const CATALOG_SCHEMA_VERSION = 1;
/** The output cap the service's client asks for when a model declares none. */
const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;
/** pi's thinking levels the route has an effort of the same name for. */
const NAMED_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"] as const;

interface CatalogRates {
	inputCost: number;
	outputCost: number;
	cacheReadCost: number;
	cacheWriteCost?: number;
}

interface CatalogPricing extends CatalogRates {
	/** Ordered by `maxContext`; the last tier has none and takes every larger request. */
	contextTiers?: { maxContext?: number; rates: CatalogRates }[];
}

export interface CommandCodeCatalogModel {
	id: string;
	name: string;
	catalogMinimumPlan?: string;
	catalogAliases?: readonly string[];
	catalogHidden?: true;
	contextWindow: number;
	maxOutputTokens: number | null;
	/** `null` when the service declares no limit on what the model takes. */
	inputModalities: string[] | null;
	reasoningEfforts: string[];
	pricing: CatalogPricing | undefined;
	/** The model family the service forwards the model to, when its catalogue names one pi knows. */
	upstream: Model<"command-code-generate">["upstream"];
}

/** The catalogue's family labels (`display.group`) that name a family pi knows; any other label names none. */
const UPSTREAM_BY_GROUP: Record<string, NonNullable<Model<"command-code-generate">["upstream"]>> = {
	OpenAI: "openai",
	Anthropic: "anthropic",
	Google: "google",
};

function readUpstream(display: unknown): CommandCodeCatalogModel["upstream"] {
	const group = isRecord(display) ? display.group : undefined;
	return typeof group === "string" && Object.hasOwn(UPSTREAM_BY_GROUP, group) ? UPSTREAM_BY_GROUP[group] : undefined;
}

function isRate(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isStrings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function readRates(value: unknown): CatalogRates | undefined {
	if (!isRecord(value)) return undefined;
	const { inputCost, outputCost, cacheReadCost, cacheWriteCost } = value;
	if (!isRate(inputCost) || !isRate(outputCost) || !isRate(cacheReadCost)) return undefined;
	if (cacheWriteCost !== undefined && cacheWriteCost !== null && !isRate(cacheWriteCost)) return undefined;
	return { inputCost, outputCost, cacheReadCost, ...(isRate(cacheWriteCost) ? { cacheWriteCost } : {}) };
}

function readPricing(value: unknown): CatalogPricing | undefined {
	const rates = readRates(value);
	if (!rates || !isRecord(value) || value.contextTiers === undefined) return rates;
	if (!Array.isArray(value.contextTiers) || value.contextTiers.length === 0) return undefined;
	const tiers: NonNullable<CatalogPricing["contextTiers"]> = [];
	for (const [index, entry] of value.contextTiers.entries()) {
		const tierRates = isRecord(entry) ? readRates(entry.rates) : undefined;
		if (!isRecord(entry) || !tierRates) return undefined;
		const last = index === value.contextTiers.length - 1;
		// Every tier but the last is bounded, each bound past the one before it.
		if (last ? entry.maxContext !== undefined : !isCount(entry.maxContext)) return undefined;
		if (!last && (entry.maxContext as number) <= (tiers.at(-1)?.maxContext ?? 0)) return undefined;
		tiers.push({ ...(last ? {} : { maxContext: entry.maxContext as number }), rates: tierRates });
	}
	return { ...rates, contextTiers: tiers };
}

/** After identity validation, an unknown behavior profile is unsupported, not malformed. */
function readModel(id: string, value: Record<string, unknown>): CommandCodeCatalogModel | string | undefined {
	if (typeof value.behaviorProfile !== "string" || !value.behaviorProfile) return `${id}: missing behavior profile`;
	if (!SUPPORTED_PROFILES.has(value.behaviorProfile)) return undefined;
	const { name, context_length, maxOutputTokens, inputModalities, reasoningEfforts, minimumPlan } = value;
	if (typeof name !== "string" || !name.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) return `${id}: no name`;
	if (!isCount(context_length)) return `${id}: no context window`;
	if (maxOutputTokens !== null && !isCount(maxOutputTokens)) return `${id}: unreadable output cap`;
	if (inputModalities !== null && (!isStrings(inputModalities) || !inputModalities.includes("text")))
		return `${id}: unreadable input modalities`;
	if (
		reasoningEfforts !== null &&
		(!isStrings(reasoningEfforts) ||
			reasoningEfforts.some((effort) => !effort.trim()) ||
			(reasoningEfforts.length > 0 && !NAMED_EFFORTS.some((level) => reasoningEfforts.includes(level))))
	)
		return `${id}: unreadable reasoning efforts`;
	const pricing = readPricing(value.pricing);
	if (value.pricing != null && !pricing) return `${id}: unreadable pricing`;
	return {
		id,
		name,
		...(value.hidden === true ? { catalogHidden: true } : {}),
		catalogMinimumPlan: typeof minimumPlan === "string" ? commandCodeCatalogPlan(minimumPlan) : undefined,
		contextWindow: context_length,
		maxOutputTokens,
		inputModalities,
		reasoningEfforts: reasoningEfforts ?? [],
		pricing,
		upstream: readUpstream(value.display),
	};
}

/** Refuse malformed visible entries rather than publishing a silently incomplete catalogue. */
export function readCommandCodeCatalog(
	body: unknown,
	options?: { includeHidden?: boolean; warn?: (message: string) => void },
): CommandCodeCatalogModel[] {
	if (!isRecord(body)) throw new Error("Command Code catalogue: the body is not an object");
	if (body.schemaVersion !== CATALOG_SCHEMA_VERSION) {
		throw new Error(
			`Command Code catalogue: schema version ${String(body.schemaVersion)} is not ${CATALOG_SCHEMA_VERSION}`,
		);
	}
	if (!Array.isArray(body.data) || body.data.length === 0) throw new Error("Command Code catalogue: no model list");
	const models: CommandCodeCatalogModel[] = [];
	const ids = new Set<string>();
	for (const entry of body.data) {
		if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim() || entry.id !== entry.id.trim()) {
			throw new Error("Command Code catalogue: an entry has no id");
		}
		const aliases = entry.aliases === undefined ? [] : entry.aliases;
		if (!isStrings(aliases)) throw new Error(`Command Code catalogue: ${entry.id}: unreadable aliases`);
		// A case variant on the same row is legitimate (tencent/Hy3 also claims tencent/HY3).
		const names = [entry.id, ...aliases];
		if (new Set(names).size !== names.length) throw new Error("Command Code catalogue: duplicate id or alias");
		for (const name of names) {
			if (!name || /[\s\p{Cc}\p{Cf}]/u.test(name)) throw new Error("Command Code catalogue: invalid id or alias");
			if (ids.has(name.toLowerCase())) throw new Error(`Command Code catalogue: duplicate id or alias ${name}`);
		}
		for (const name of names) ids.add(name.toLowerCase());
		if (entry.hidden !== undefined && typeof entry.hidden !== "boolean") {
			throw new Error(`Command Code catalogue: ${entry.id}: hidden is not a boolean`);
		}
		if (entry.hidden === true && options?.includeHidden !== true) continue;
		const model = readModel(entry.id, entry);
		if (model === undefined) continue;
		if (typeof model === "string") {
			if (!entry.hidden) throw new Error(`Command Code catalogue: ${model}`);
			options?.warn?.(`Command Code catalogue: ${model}; hidden model left out`);
			continue;
		}
		if (aliases.length) model.catalogAliases = [...aliases];
		models.push(model);
	}
	return models;
}

const VERSION_TOKEN = /^[A-Za-z0-9._-]{1,128}$/;

/** Reject missing metadata or a snapshot that no longer contains its own selectable default. */
export function projectCommandCodeCatalog(
	body: unknown,
	warn: (message: string) => void = () => {},
	options?: { includeHidden?: boolean },
) {
	if (
		!isRecord(body) ||
		body.object !== "list" ||
		typeof body.catalogVersion !== "string" ||
		!VERSION_TOKEN.test(body.catalogVersion) ||
		!isCount(body.refreshAfterSeconds) ||
		!isRecord(body.roles)
	) {
		throw new Error("Command Code catalogue: invalid snapshot metadata");
	}
	const defaultId = body.roles.default;
	const models = commandCodeModels(readCommandCodeCatalog(body, { ...options, warn }), warn);
	if (
		typeof defaultId !== "string" ||
		!models.some((m) => !m.catalogHidden && (m.id === defaultId || m.catalogAliases?.includes(defaultId)))
	) {
		throw new Error("Command Code catalogue: default model unavailable");
	}
	return { models, version: body.catalogVersion, refreshAfterSeconds: body.refreshAfterSeconds };
}

/** No account, project or endpoint overrides. Only a conditional request can accept a 304. */
export async function fetchCommandCodeCatalog(signal: AbortSignal, version?: string): Promise<unknown> {
	const headers = new Headers({ accept: "application/json" });
	if (version !== undefined) {
		if (!VERSION_TOKEN.test(version)) throw new Error("Invalid Command Code catalog version");
		headers.set("if-none-match", `"${version}"`);
	}
	const response = await fetch(COMMAND_CODE_CATALOG_URL, { headers, signal, redirect: "error", credentials: "omit" });
	const { status } = response;
	if (status === 304 && version !== undefined) {
		const etag = response.headers.get("etag");
		if (etag === null || etag === headers.get("if-none-match")) return undefined;
	}
	if (status !== 200) {
		await response.body?.cancel().catch(() => {});
		const wait = status === 429 || status === 503 ? retryAfterMs(response, 4 * 86_400_000) : undefined;
		throw new AccountRequestError(`Command Code catalog request failed: ${status}`, status, wait);
	}
	const text = await readBoundedResponseText(response, COMMAND_CODE_CATALOG_BYTES);
	signal.throwIfAborted();
	if (!text) throw new Error("Command Code catalog empty or too large");
	return JSON.parse(text);
}

/** pi's cost of a catalogue price: the first tier is the base rate, each later tier starts past the one before it. */
function toCost(pricing: CatalogPricing): ModelCost {
	const rate = (rates: CatalogRates): Omit<ModelCost, "tiers"> => ({
		input: rates.inputCost,
		output: rates.outputCost,
		cacheRead: rates.cacheReadCost,
		// The service bills no cache write where it lists no rate for one.
		cacheWrite: rates.cacheWriteCost ?? 0,
	});
	const tiers = pricing.contextTiers ?? [];
	const base = rate({ ...pricing, ...tiers[0]?.rates });
	const above: ModelCostTier[] = [];
	for (let index = 1; index < tiers.length; index++) {
		const inputTokensAbove = tiers[index - 1].maxContext;
		if (inputTokensAbove === undefined) break;
		above.push({ inputTokensAbove, ...rate({ ...pricing, ...tiers[index].rates }) });
	}
	return above.length > 0 ? { ...base, tiers: above } : base;
}

/**
 * Which of pi's thinking levels a model takes. An effort the route has a name for is sent under that name; a level
 * the model lists no effort for is marked unsupported, so pi moves the request to the nearest level it does take.
 */
function toThinkingLevelMap(efforts: readonly string[]): ThinkingLevelMap {
	const map: ThinkingLevelMap = { minimal: null };
	for (const level of NAMED_EFFORTS) {
		if (efforts.includes(level)) {
			// pi offers these two only where a model names them.
			if (level === "xhigh" || level === "max") map[level] = level;
		} else if (level !== "xhigh" && level !== "max") map[level] = null;
	}
	return map;
}

/** The catalogue's models as pi lists them. */
export function commandCodeModels(
	catalog: readonly CommandCodeCatalogModel[],
	warn: (message: string) => void,
): Model<"command-code-generate">[] {
	const models: Model<"command-code-generate">[] = [];
	for (const entry of catalog) {
		if (!entry.pricing && !entry.catalogHidden) {
			warn(`Command Code catalogue: ${entry.id} has no list price; left out`);
			continue;
		}
		const reasoning = entry.reasoningEfforts.length > 0;
		const takesImages = entry.inputModalities === null || entry.inputModalities.includes("image");
		models.push({
			id: entry.id,
			name: entry.name,
			api: "command-code-generate",
			provider: COMMAND_CODE_PROVIDER,
			baseUrl: COMMAND_CODE_BASE_URL,
			...(entry.catalogAliases ? { catalogAliases: entry.catalogAliases } : {}),
			...(entry.catalogHidden ? { catalogHidden: true } : {}),
			...(entry.catalogMinimumPlan ? { catalogMinimumPlan: entry.catalogMinimumPlan } : {}),
			reasoning,
			...(reasoning ? { thinkingLevelMap: toThinkingLevelMap(entry.reasoningEfforts) } : {}),
			input: takesImages ? ["text", "image"] : ["text"],
			...(entry.upstream ? { upstream: entry.upstream } : {}),
			...(entry.pricing
				? { cost: toCost(entry.pricing) }
				: { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costDefaulted: true }),
			contextWindow: entry.contextWindow,
			maxTokens: Math.min(entry.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS, entry.contextWindow),
		});
	}
	return models;
}
