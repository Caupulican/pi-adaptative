/** Keep configured model order separate from live router eligibility and a profile's pinned cycle. */
import type { Api, Model } from "@caupulican/pi-ai";
import { type ModelScope, resolveModelScopeWithDiagnostics, type ScopedModel } from "../model-resolver.ts";
import type { RouterPoolState } from "../model-router/candidate-pool.ts";
import { formatModelRef } from "./model-identity.ts";

export interface InitialRouterPool {
	source: Exclude<RouterPoolState["source"], "models_selector">;
	models: ScopedModel[];
	/** Expanded CLI or settings order, including unresolved patterns. SDK lists use their given order. */
	selection?: ModelScope["selection"];
}

export class SessionModelScope {
	private readonly pinned: boolean;
	private cycle: ScopedModel[] | undefined;
	/** Undefined inherits settings until the first choice. Null explicitly follows the live catalog. */
	private pool: (RouterPoolState & { selection: ModelScope["selection"] }) | null | undefined;

	constructor(config: { scopedModels?: ScopedModel[]; routerPool?: InitialRouterPool }, pinned?: ScopedModel) {
		this.pinned = !!pinned;
		this.cycle = pinned ? [pinned] : config.scopedModels;
		if (config.routerPool) this.configure(config.routerPool);
		else if (!pinned && config.scopedModels) this.configure({ source: "sdk_models", models: config.scopedModels });
	}

	get cycling(): ScopedModel[] | undefined {
		return this.cycle;
	}

	set cycling(models: ScopedModel[] | undefined) {
		if (!this.pinned) this.cycle = models;
	}

	get router(): RouterPoolState | undefined {
		return this.pool ?? undefined;
	}

	set router(pool: RouterPoolState | undefined) {
		this.configure(pool && { source: pool.source, models: pool.models.map((model) => ({ model })) });
	}

	get selection(): ModelScope["selection"] | null | undefined {
		return this.pool === null ? null : this.pool?.selection;
	}

	apply(scope: ModelScope | undefined): void {
		this.cycling = scope?.scopedModels;
		this.configure(scope && { source: "models_selector", models: scope.scopedModels, selection: scope.selection });
	}

	private configure(
		config:
			| { source: RouterPoolState["source"]; models: ScopedModel[]; selection?: ModelScope["selection"] }
			| undefined,
	): void {
		this.pool = config
			? {
					source: config.source,
					models: config.models.map(({ model }) => model),
					selection:
						config.selection ??
						new Map(config.models.map(({ model, thinkingLevel }) => [formatModelRef(model), thinkingLevel])),
				}
			: null;
	}
}

/** Capture a single catalog for the editor. An edit is an exact selection, never a fuzzy lookup. */
export async function modelScopeEditor(
	available: Model<Api>[],
	patterns: string[] | ModelScope["selection"] | null | undefined,
) {
	const resolve = async (input: string[] | ModelScope["selection"]) =>
		(await resolveModelScopeWithDiagnostics(input, { getAvailable: () => available })).selection;
	let initial = Array.isArray(patterns) ? await resolve(patterns) : (patterns ?? undefined);
	if (patterns && !Array.isArray(patterns)) {
		for (const level of patterns.values()) {
			if (level !== null) continue;
			initial = await resolve(patterns);
			break;
		}
	}
	const catalog = new Map(available.map((model) => [formatModelRef(model), model]));
	return {
		initial,
		select(ids: string[] | null): ModelScope | undefined {
			if (ids === null) return undefined;
			const selection = new Map<string, ScopedModel["thinkingLevel"] | null>();
			const scopedModels: ScopedModel[] = [];
			for (const ref of ids) {
				const model = catalog.get(ref);
				const thinkingLevel = initial?.get(ref);
				selection.set(ref, thinkingLevel);
				if (model && thinkingLevel !== null) scopedModels.push({ model, thinkingLevel });
			}
			return { scopedModels, selection };
		},
		patterns(ids: string[] | null): string[] | undefined {
			return ids?.map((id) => {
				const level = initial?.get(id);
				return level ? `${id}:${level}` : id;
			});
		},
	};
}
