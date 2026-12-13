/** Newest-first ordering for model catalogs and their search results. */
import { fuzzyFilter } from "@caupulican/pi-tui";
import {
	compareVersionsDesc,
	type ModelVersion,
	parseModelVersionTuple,
} from "../core/models/latest-model-selector.ts";

type Compare<T> = (a: T, b: T) => number;

/** Keep the parsed generations for the lifetime of this catalog, including successive searches. */
export function modelOrder<T>(id: (item: T) => string, tie?: Compare<T>): Compare<T> {
	const versions = new Map<string, ModelVersion>();
	function version(key: string): ModelVersion {
		const cached = versions.get(key);
		if (cached) return cached;
		// Display GPT-4o with generation 4 and ignore fractional weights such as Qwen3-1.7B.
		const generation = key
			.replace(/\b(gpt-\d+)o(?=$|[-_:])/i, "$1")
			.replace(/(^|[-_/])\d+\.\d+[bkt](?=$|[-_:])/gi, "$1");
		const parsed = parseModelVersionTuple(generation).version;
		versions.set(key, parsed);
		return parsed;
	}
	return (a, b) => compareVersionsDesc(version(id(a)), version(id(b))) || tie?.(a, b) || 0;
}

/** Never reorder a source used for routing, cycling or execution. */
export function modelsForDisplay<T>(models: readonly T[], id: (model: T) => string, tie?: Compare<T>): T[] {
	return models.toSorted(modelOrder(id, tie));
}

/** The CLI and command completions search the same model and provider names. */
export function createModelSearch() {
	const compare = modelOrder<{ id: string }>((model) => model.id);
	return <T extends { id: string; provider: string }>(models: T[], query = ""): T[] =>
		fuzzyFilter(models, query, (model) => `${model.id} ${model.provider}`, compare);
}
