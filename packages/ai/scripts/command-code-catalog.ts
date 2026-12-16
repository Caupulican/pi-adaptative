/** Generator-only file access; ordinary builds use the committed model catalog. */
import { readFile } from "node:fs/promises";
import {
	COMMAND_CODE_CATALOG_URL,
	fetchCommandCodeCatalog,
	projectCommandCodeCatalog,
} from "../src/providers/command-code-catalog.ts";
import type { Model } from "../src/types.ts";

export { COMMAND_CODE_PROVIDER } from "../src/providers/command-code-catalog.ts";

/** Both the installed CLI snapshot and the live service use the same versioned catalogue body. */
export async function loadCommandCodeModels(snapshotFile?: string): Promise<Model<"command-code-generate">[]> {
	const body = snapshotFile === undefined
		? await fetchCommandCodeCatalog(AbortSignal.timeout(30_000))
		: JSON.parse(await readFile(snapshotFile, "utf8"));
	const { models } = projectCommandCodeCatalog(body, (message) => console.warn(message));
	console.log(`Loaded ${models.length} Command Code models from ${snapshotFile ?? COMMAND_CODE_CATALOG_URL}`);
	return models;
}
