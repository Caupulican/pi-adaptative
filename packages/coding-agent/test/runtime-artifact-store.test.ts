import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempDisposableSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RuntimeArtifactStore, type RuntimeOrigin } from "../src/cli/runtime-artifact-store.ts";

describe("RuntimeArtifactStore", () => {
	it("publishes concurrent cold captures as isolated read-only versions", async () => {
		const temporary = mkdtempSync(join(tmpdir(), "pi-runtime-artifact-pool-"));
		const root = join(temporary, "origin");
		const generations = join(temporary, "generations");
		const pool = join(temporary, "pool");
		mkdirSync(root);
		mkdirSync(generations);
		const source = join(root, "cli.mjs");
		const original = "export const version = 'original';\n";
		writeFileSync(source, original);
		const store = new RuntimeArtifactStore(
			{ root, entries: ["cli.mjs"], target: { executable: source, argsPrefix: [] } },
			generations,
			pool,
		);
		const captured: string[] = [];
		try {
			captured.push(...(await Promise.all([store.capture(), store.capture()])));
			writeFileSync(source, "export const version = 'replacement';\n");
			captured.push(await store.capture());
			for (const artifact of captured.slice(0, 2))
				expect(readFileSync(join(artifact, "cli.mjs"), "utf8")).toBe(original);
			expect(readFileSync(join(captured[2], "cli.mjs"), "utf8")).toBe(readFileSync(source, "utf8"));
			const pooledFiles = walk(pool);
			for (const artifact of captured) {
				const copy = statSync(join(artifact, "cli.mjs"));
				expect(copy.ino).not.toBe(statSync(source).ino);
				expect(
					pooledFiles.some(
						(path) => readFileSync(path, "utf8") === readFileSync(join(artifact, "cli.mjs"), "utf8"),
					),
				).toBe(true);
				if (process.platform !== "win32") expect(copy.mode & 0o222).toBe(0);
			}
		} finally {
			for (const artifact of captured) await store.retire(artifact);
			await store.settle();
			rmSync(temporary, { recursive: true, force: true });
		}
	});

	it("lets two supervisors prune the same old entries while keeping fresh and linked copies", async () => {
		using temporary = mkdtempDisposableSync(join(tmpdir(), "pi-runtime-prune-"));
		const root = temporary.path;
		const pool = join(root, "pool");
		const shard = join(pool, "old");
		mkdirSync(shard, { recursive: true });
		const cli = join(root, "cli.mjs");
		writeFileSync(cli, "export {};");
		const origin = { root, entries: ["cli.mjs"], target: { executable: cli, argsPrefix: [] } };
		const stores = [new RuntimeArtifactStore(origin, root, pool), new RuntimeArtifactStore(origin, root, pool)];
		for (let i = 0; i < 32; i++) {
			const file = join(shard, String(i));
			writeFileSync(file, "old");
			utimesSync(file, 1, 1);
		}
		linkSync(join(shard, "0"), join(root, "in-use"));
		writeFileSync(join(shard, "fresh"), "new");
		const captures = await Promise.all(stores.map((store) => store.capture()));
		await Promise.all(stores.map((store) => store.settle()));
		expect(readdirSync(shard).sort()).toEqual(["0", "fresh"]);
		await Promise.all(stores.map((store, index) => store.retire(captures[index]!)));
	});

	it.each([true, false])(
		"captures nested read-only runtime directories without changing the origin (pool=%s)",
		async (usePool) => {
			const temporary = mkdtempSync(join(tmpdir(), "pi-runtime-artifact-readonly-"));
			const root = join(temporary, "origin");
			const resources = join(root, "bundled-resources");
			const extensions = join(resources, "extensions");
			mkdirSync(extensions, { recursive: true });
			writeFileSync(join(extensions, "entry.mjs"), "export const marker = 'copied';\n");
			writeFileSync(join(root, "pi"), "standalone binary bytes\n");
			writeFileSync(join(root, "loader.mjs"), "export {};\n");
			writeFileSync(join(root, "cli.mjs"), "process.exit(0);\n");
			chmodSync(extensions, 0o555);
			chmodSync(resources, 0o555);
			chmodSync(root, 0o555);
			const sourceModes = [root, resources, extensions].map((path) => statSync(path).mode);

			const pool = usePool ? join(temporary, "pool") : undefined;
			const generations = join(temporary, "generations");
			mkdirSync(generations);
			const store = new RuntimeArtifactStore(
				{
					root,
					entries: ["bundled-resources", "pi", "loader.mjs", "cli.mjs"],
					target: {
						executable: join(root, "pi"),
						argsPrefix: ["--import", join(root, "loader.mjs"), join(root, "cli.mjs")],
					},
				} satisfies RuntimeOrigin,
				generations,
				pool,
			);
			let generation: string | undefined;
			try {
				generation = await store.capture();
				const copiedExtension = join(generation, "bundled-resources", "extensions", "entry.mjs");
				expect(readFileSync(copiedExtension, "utf8")).toBe("export const marker = 'copied';\n");
				const snapshotProbe = join(generation, "bundled-resources", "extensions", "snapshot-probe");
				writeFileSync(snapshotProbe, "staging directory is writable");
				expect(readFileSync(snapshotProbe, "utf8")).toBe("staging directory is writable");
				rmSync(snapshotProbe);
				expect(store.target(generation)).toEqual({
					executable: join(generation, "pi"),
					argsPrefix: ["--import", join(generation, "loader.mjs"), join(generation, "cli.mjs")],
				});
				expect([root, resources, extensions].map((path) => statSync(path).mode)).toEqual(sourceModes);
				if (process.platform !== "win32")
					expect(sourceModes.map((mode) => mode & 0o777)).toEqual([0o555, 0o555, 0o555]);

				const retiredGeneration = generation;
				await store.retire(retiredGeneration);
				generation = undefined;
				await store.settle();
				expect(existsSync(copiedExtension)).toBe(false);
				expect(() => store.target(retiredGeneration)).toThrow(/Runtime artifact is not owned by this supervisor/);
				expect(pool ? readdirPoolHasContent(pool) : false).toBe(usePool);
			} finally {
				try {
					if (generation) await store.retire(generation);
					await store.settle();
				} finally {
					chmodSync(root, 0o700);
					chmodSync(resources, 0o700);
					chmodSync(extensions, 0o700);
					rmSync(temporary, { recursive: true, force: true });
				}
			}
		},
	);

	it("links warm pooled entries across captures and copies when the pool entry is missing", async () => {
		using temporary = mkdtempDisposableSync(join(tmpdir(), "pi-runtime-warm-pool-"));
		const root = join(temporary.path, "origin");
		const generations = join(temporary.path, "generations");
		const pool = join(temporary.path, "pool");
		mkdirSync(root);
		mkdirSync(generations);
		const cli = join(root, "cli.mjs");
		writeFileSync(cli, "export const ok = true;\n");
		const store = new RuntimeArtifactStore(
			{ root, entries: ["cli.mjs"], target: { executable: cli, argsPrefix: [] } },
			generations,
			pool,
		);
		const first = await store.capture();
		const second = await store.capture();
		try {
			expect(statSync(join(second, "cli.mjs")).ino).toBe(statSync(join(first, "cli.mjs")).ino);
			expect(statSync(join(second, "cli.mjs")).ino).not.toBe(statSync(cli).ino);
		} finally {
			await store.retire(first);
			await store.retire(second);
			await store.settle();
		}
	});
});

function readdirPoolHasContent(pool: string): boolean {
	return existsSync(pool) && walk(pool).some((path) => statSync(path).isFile());
}

function walk(directory: string): string[] {
	return readdirSync(directory).flatMap((entry) => {
		const path = join(directory, entry);
		return statSync(path).isDirectory() ? walk(path) : [path];
	});
}
