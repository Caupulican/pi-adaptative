/** Resolve a provider's saved model reference after exact canonical lookup has failed. */
import { findCatalogAlias } from "@caupulican/pi-ai/models";
import type { Api, Model } from "@caupulican/pi-ai/types";
import { isValidThinkingLevel } from "../../kernel/thinking-level.ts";

/** Only explicit selection surfaces request locally enabled hidden models. */
export type ModelCatalogOptions = { includeHidden?: boolean };

// These removed routes used to resolve exactly. Never give a saved choice a sibling's route or prices.
const withdrawn = [
	["cloudflare-ai-gateway", "claude-sonnet-4-5"],
	["cloudflare-ai-gateway", "o4-mini"],
	["openrouter", "z-ai/glm-4.5v"],
] as const;

export function withdrawnModelError(provider: string | undefined, reference: string, models?: readonly Model<Api>[]) {
	const name = reference.trim().toLowerCase();
	const colon = name.lastIndexOf(":");
	const ref = colon > 0 && isValidThinkingLevel(name.slice(colon + 1)) ? name.slice(0, colon) : name;
	for (const [owner, id] of withdrawn) {
		if (provider && provider !== owner) continue;
		if (ref !== id && ref !== `${owner}/${id}`) continue;
		// A relisted ID or an explicit local definition still owns its exact route.
		if (models?.some((m) => m.id.toLowerCase() === id && (m.provider === owner || (!provider && ref === id))))
			continue;
		return `Model ${owner}/${id} is no longer listed. Choose another model with --model or /model.`;
	}
	return undefined;
}

/** A qualified subscription ID never becomes a literal ID on another service. */
export function isCommandCodeReference(reference: string): boolean {
	return reference.trim().toLowerCase().startsWith("command-code/");
}

export function findProviderModelReplacement(
	models: readonly Model<Api>[],
	provider: string,
	id: string,
): Model<Api> | undefined {
	if (withdrawnModelError(provider, id)) return undefined;
	return findCatalogAlias(models, provider, id) ?? findRenamedFreeTierModel(models, provider, id);
}

/**
 * Resolves a renamed `:free` catalog model ID when upstream changes a vendor family's free-tier
 * variant suffix (e.g. `inclusionai/ling-3.0-flash-fin:free` -> `inclusionai/ling-3.0-flash-sante:free`).
 * Only activates for `:free` references and only resolves to another `:free` model in the same family.
 */
export function findRenamedFreeTierModel(
	models: readonly Model<Api>[],
	provider: string | undefined,
	modelId: string,
): Model<Api> | undefined {
	const normalizedId = modelId.trim().toLowerCase();
	if (!normalizedId.endsWith(":free")) return undefined;
	const baseId = normalizedId.slice(0, -":free".length);
	if (!baseId) return undefined;
	const lastSlashIndex = baseId.lastIndexOf("/");
	const lastDashIndex = baseId.lastIndexOf("-");
	if (lastDashIndex <= lastSlashIndex + 1) return undefined;
	const familyPrefix = baseId.slice(0, lastDashIndex + 1);
	const providerNorm = provider?.trim().toLowerCase();
	const siblingFree = models.filter((m) => {
		if (
			m.kind === "judge" ||
			m.provider === "command-code" ||
			(providerNorm && m.provider.toLowerCase() !== providerNorm)
		)
			return false;
		const id = m.id.toLowerCase();
		if (!id.startsWith(familyPrefix) || !id.endsWith(":free")) return false;
		const variantSuffix = id.slice(familyPrefix.length, -":free".length);
		return variantSuffix.length > 0 && !variantSuffix.includes("/");
	});
	return siblingFree.length === 1 ? siblingFree[0] : undefined;
}
