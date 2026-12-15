/** Ordinary builds retain the checked-in catalogs. Only the refresh coordinator publishes a change. */
import { existsSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

interface ModelCatalogGenerationOptions {
	catalogPath: string;
	fetchRequested: string | undefined;
	outputPath: string | undefined;
	generate: () => Promise<string>;
}

const refreshHint = "Run node packages/ai/scripts/check-model-catalog.mjs --write from the repository root.";

export async function runModelCatalogGeneration(
	options: ModelCatalogGenerationOptions,
): Promise<"generated" | "retained"> {
	if (options.fetchRequested === "1") {
		// A live generator can only create a fresh scratch file. Existing files and symlinks must survive.
		const output = options.outputPath && resolve(options.outputPath);
		if (!output || output === resolve(options.catalogPath) || existsSync(output)) {
			throw new Error("Model generation requires a new staging file. " + refreshHint);
		}
		writeFileSync(output, await options.generate(), { flag: "wx" });
		return "generated";
	}
	if (!existsSync(options.catalogPath)) {
		throw new Error("Missing committed catalog " + options.catalogPath + ". " + refreshHint);
	}
	console.log("Hermetic build - keeping committed " + basename(options.catalogPath));
	return "retained";
}
