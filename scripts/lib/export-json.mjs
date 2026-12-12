import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { flag } from "../live-args.mjs";

/** Validate before reading provider configuration. Create the directory only after the first successful listing. */
export function exportDirectory(tool) {
	const out = flag("out");
	if (!out) {
		console.error(`${tool}: --out <dir> is required.`);
		process.exit(2);
	}
	return () => {
		const directory = resolve(out);
		mkdirSync(directory, { recursive: true });
		return directory;
	};
}

/** Providers supply their own authorization and safe diagnostic path. Only issue read-only requests. */
export function exportJsonReader(service, baseUrl, authorization, displayPath = (path) => path) {
	return async (path, query = {}) => {
		const url = new URL(`${baseUrl}${path}`);
		for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
		const response = await fetch(url, { method: "GET", headers: { Authorization: authorization, Accept: "application/json" } });
		if (!response.ok) throw new Error(`${service} answered HTTP ${response.status} for GET ${displayPath(path)}`);
		return response.json();
	};
}
