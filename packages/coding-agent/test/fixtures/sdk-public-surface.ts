import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@caupulican/pi-ai";
import type { getApiProvider } from "@caupulican/pi-ai/api-registry";
import type { ModelRegistry } from "../../src/index.ts";

export function createTempDirRegistry() {
	const tempDirs: string[] = [];
	const makeTempDir = (prefix: string): string => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};
	const cleanupTempDirs = async (): Promise<void> => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
		}
	};
	return { makeTempDir, cleanupTempDirs };
}

export const testModelDef = (id: string) => ({
	id,
	name: id,
	reasoning: false,
	input: ["text"] as ("text" | "image")[],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 16_384,
	maxTokens: 4_096,
});

export const createStreamProbe = (api: Api) => {
	const hits: string[] = [];
	const makeHandler = (tag: string) =>
		(() => {
			hits.push(tag);
			return {};
		}) as unknown as NonNullable<Parameters<ModelRegistry["registerProvider"]>[1]["streamSimple"]>;
	const ctx = { messages: [] } as unknown as Parameters<
		NonNullable<ReturnType<typeof getApiProvider>>["streamSimple"]
	>[1];
	const probe = { api } as unknown as Model<Api>;
	return { hits, makeHandler, ctx, probe };
};
