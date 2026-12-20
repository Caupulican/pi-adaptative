import { isDeepStrictEqual } from "node:util";
import type { OAuthCredentials, OAuthProviderInterface } from "@caupulican/pi-ai/oauth";
import type { Api, Model } from "@caupulican/pi-ai/types";
import { findProviderModelReplacement, type ModelCatalogOptions } from "./catalog-reference.ts";
import { modelIdentityKey } from "./model-identity.ts";

/** One detached execution path for account-derived model changes, including caller-owned definitions. */
export function applyOAuthModelModifier(
	models: readonly Model<Api>[],
	credentials: OAuthCredentials,
	provider: Pick<OAuthProviderInterface, "modifyModels">,
): Model<Api>[] {
	const input = structuredClone([...models]);
	return structuredClone(provider.modifyModels ? provider.modifyModels(input, structuredClone(credentials)) : input);
}

type RequestModelOrigin = { kind: "registry" } | { kind: "caller"; baseline: Model<Api> };

/** Retains model ownership without retaining obsolete catalog generations or credential-derived caller state. */
export class RequestModelSnapshots {
	private readonly detachedModels = new WeakSet<Model<Api>>();
	private readonly origins = new WeakMap<Model<Api>, RequestModelOrigin>();
	private readonly selectionIndexes = new WeakMap<Model<Api>[], Map<string, number>>();

	publishRegistry(models: readonly Model<Api>[]): void {
		for (const model of models) this.origins.set(model, { kind: "registry" });
	}

	private isRegistryModel(model: Model<Api>): boolean {
		return this.origins.get(model)?.kind === "registry";
	}

	/** A scope can span the catalog. Index each published generation at most once, without resolving aliases. */
	currentSelection(models: Model<Api>[], selected: Model<Api>): Model<Api> | undefined {
		if (!this.isRegistryModel(selected)) return selected;
		let positions = this.selectionIndexes.get(models);
		if (!positions) {
			positions = new Map();
			for (const [index, model] of models.entries()) {
				const key = modelIdentityKey(model.provider, model.id);
				positions.set(key, positions.has(key) ? -1 : index);
			}
			this.selectionIndexes.set(models, positions);
		}
		const at = positions.get(modelIdentityKey(selected.provider, selected.id));
		if (at === undefined || at < 0) return undefined;
		const model = models[at]!;
		return model.provider === selected.provider && model.id === selected.id
			? this.detachModelAt(at, models)
			: undefined;
	}

	private detachModelAt(index: number, models: Model<Api>[]): Model<Api> {
		const model = models[index]!;
		if (this.detachedModels.has(model)) return model;
		const cloned = structuredClone(model);
		models[index] = cloned;
		this.detachedModels.add(cloned);
		this.publishRegistry([cloned]);
		return cloned;
	}

	conversationalModels(
		models: Model<Api>[],
		options?: ModelCatalogOptions,
		allowed?: (model: Model<Api>) => boolean,
	): Model<Api>[] {
		const listed: Model<Api>[] = [];
		for (let i = 0; i < models.length; i++) {
			const model = models[i]!;
			if (model.kind === "judge" || (model.catalogHidden && !options?.includeHidden) || (allowed && !allowed(model)))
				continue;
			listed.push(this.detachModelAt(i, models));
		}
		return listed;
	}

	find(models: Model<Api>[], provider: string, modelId: string): Model<Api> | undefined {
		const exact = models.findIndex((m) => m.provider === provider && m.id === modelId);
		if (exact >= 0) return this.detachModelAt(exact, models);
		const match = findProviderModelReplacement(models, provider, modelId);
		return match ? this.detachModelAt(models.indexOf(match), models) : undefined;
	}

	bindAccountListing(
		selected: Model<Api>,
		effective: Model<Api>,
		catalog: readonly Model<Api>[],
		modifiesCaller: boolean,
		headersFor: (id: string) => Record<string, string> | undefined,
	): (target: Model<Api>) => boolean {
		let routes: Map<string, Model<Api> | undefined> | undefined;
		const registeredRoute = (id: string) => {
			if (id === selected.id && this.isRegistryModel(selected)) return effective;
			if (!routes) {
				routes = new Map();
				for (const model of catalog) {
					if (model.provider === effective.provider)
						routes.set(model.id, routes.has(model.id) ? undefined : model);
				}
			}
			return routes.get(id);
		};
		const checkedHeaders = structuredClone(headersFor(effective.id));
		return (target) => {
			if (target.provider !== effective.provider || !isDeepStrictEqual(headersFor(target.id), checkedHeaders))
				return false;
			const origin = this.origins.get(target);
			const route =
				origin?.kind === "registry"
					? registeredRoute(target.id)
					: target === selected || target === effective
						? effective
						: modifiesCaller
							? undefined
							: (origin?.baseline ?? target);
			return (
				route !== undefined &&
				route.api === effective.api &&
				route.baseUrl === effective.baseUrl &&
				isDeepStrictEqual(route.headers, effective.headers)
			);
		};
	}

	resolve(
		selected: Model<Api>,
		catalog: readonly Model<Api>[],
		provider: Pick<OAuthProviderInterface, "modifyModels"> | undefined,
		credentials: OAuthCredentials | undefined,
	): Model<Api> {
		let origin = this.origins.get(selected);
		if (!origin) {
			// An untracked SDK definition is caller configuration, even when its ID matches the catalog.
			origin = { kind: "caller", baseline: structuredClone(selected) };
			this.origins.set(selected, origin);
		}
		const candidates =
			origin.kind === "registry"
				? catalog
				: provider && credentials
					? applyOAuthModelModifier([origin.baseline], credentials, provider)
					: [origin.baseline];
		const matches = candidates.filter((model) => model.provider === selected.provider && model.id === selected.id);
		if (matches.length !== 1) {
			throw new Error(`Model ${selected.provider}/${selected.id} is no longer uniquely available for this account`);
		}
		const snapshot = structuredClone(matches[0]);
		this.origins.set(snapshot, origin);
		return snapshot;
	}
}
