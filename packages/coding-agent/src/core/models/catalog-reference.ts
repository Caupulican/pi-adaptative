/** Resolve a provider's saved model reference after exact canonical lookup has failed. */
import { findCatalogAlias } from "@caupulican/pi-ai/models";
import type { Api, Model } from "@caupulican/pi-ai/types";

/** A qualified subscription ID never becomes a literal ID on another service. */
export function isCommandCodeReference(reference: string): boolean {
	return reference.trim().toLowerCase().startsWith("command-code/");
}

export function findProviderModelReplacement(
	models: readonly Model<Api>[],
	provider: string,
	id: string,
): Model<Api> | undefined {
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
	const candidates = providerNorm
		? models.filter((m) => m.kind !== "judge" && m.provider.toLowerCase() === providerNorm)
		: models.filter((m) => m.kind !== "judge");
	const siblingFree = candidates.filter((m) => {
		if (m.provider === "command-code") return false;
		const id = m.id.toLowerCase();
		if (!id.startsWith(familyPrefix) || !id.endsWith(":free")) return false;
		const variantSuffix = id.slice(familyPrefix.length, -":free".length);
		return variantSuffix.length > 0 && !variantSuffix.includes("/");
	});
	return siblingFree.length === 1 ? siblingFree[0] : undefined;
}
