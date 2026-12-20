/** Newest-first ordering for model catalogs and their search results. */
import { fuzzyFilter } from "@caupulican/pi-tui";
import { interfaceText } from "../core/language/interface-text.ts";
import {
	compareVersionsDesc,
	type ModelVersion,
	parseModelVersionTuple,
} from "../core/models/latest-model-selector.ts";

type Compare<T> = (a: T, b: T) => number;

interface DisplayVersion {
	generation: ModelVersion;
	snapshot: number;
}

/** Rolling names lead dated pins within a generation. The shared parser recognizes ISO, YYYYMMDD,
 * MM-YYYY, YYMM and MMDD suffixes. A stamp without a year compares only by month and day. */
function snapshotRank(stamp: string | undefined): number {
	if (!stamp) return Number.MAX_SAFE_INTEGER;
	if (stamp.length === 7) return Number(stamp.slice(3) + stamp.slice(0, 2)) * 100;
	if (stamp.length === 4 && stamp[0]! >= "2") return Number(`20${stamp}`) * 100;
	return Number(stamp.replaceAll("-", ""));
}

/** Keep the parsed generations for the lifetime of this catalog, including successive searches. */
export function modelOrder<T>(id: (item: T) => string, tie?: Compare<T>): Compare<T> {
	const versions = new Map<string, DisplayVersion>();
	function getVersion(key: string): DisplayVersion {
		const cached = versions.get(key);
		if (cached) return cached;
		// Serving tiers and precision suffixes can hide a snapshot. Model sizes can also
		// make a real version (Nemotron-Nano-9B-v2) look like a Bedrock wrapper.
		const generation = key
			.replace(/(?:-(?:bf16|fp(?:4|8|16)|fast|ultrafast|flex|spot|us))+(?=:|$)/i, "")
			.replace(/(\d{4})-v\d+(?=:\d+$)/i, "$1")
			.replace(/\b(gpt-\d+)o(?=$|[-_:])/i, "$1")
			.replace(/(^|[-_/])\d+(?:\.\d+)?[bkt](?=$|[-_:])/gi, "$1");
		const { version, snapshot } = parseModelVersionTuple(generation);
		const parsed = { generation: version, snapshot: snapshotRank(snapshot) };
		versions.set(key, parsed);
		return parsed;
	}
	return (a, b) => {
		const left = getVersion(id(a));
		const right = getVersion(id(b));
		return (
			compareVersionsDesc(left.generation, right.generation) || right.snapshot - left.snapshot || tie?.(a, b) || 0
		);
	};
}

/** Never reorder a source used for routing, cycling or execution. */
export function modelsForDisplay<T>(models: readonly T[], id: (model: T) => string, tie?: Compare<T>): T[] {
	return models.toSorted(modelOrder(id, tie));
}

/** Alternate IDs are searchable on the canonical row and never become separate choices. */
interface CatalogSearchMetadata {
	catalogAliases?: readonly string[];
	catalogMinimumPlan?: string;
	catalogHidden?: true;
	costDefaulted?: boolean;
}

/** Runtime-only hidden choices remain visibly distinct from the provider's ordinary catalog. */
export function catalogVisibilityLabel(model: CatalogSearchMetadata): string {
	if (!model.catalogHidden) return "";
	const text = interfaceText().selectors.model;
	return text.catalogHidden + (model.costDefaulted ? ` · ${text.catalogUnpriced}` : "");
}

export function catalogSearchTerms(model: CatalogSearchMetadata): string {
	const visibility = catalogVisibilityLabel(model);
	const plan = (model.catalogMinimumPlan ?? "") + (visibility ? ` ${visibility}` : "");
	return model.catalogAliases?.length ? `${plan} ${model.catalogAliases.join(" ")}` : plan;
}

/** The CLI and command completions search the same model and provider names. */
export function createModelSearch() {
	const compare = modelOrder<{ id: string }>((model) => model.id);
	return <T extends CatalogSearchMetadata & { id: string; provider: string }>(models: T[], query = ""): T[] =>
		fuzzyFilter(models, query, (model) => `${model.id} ${model.provider} ${catalogSearchTerms(model)}`, compare);
}
