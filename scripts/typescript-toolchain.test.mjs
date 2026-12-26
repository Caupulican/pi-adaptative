import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { STATIC_CHECKS } from "./run-static-checks.mjs";

const rootPackage = JSON.parse(readFileSync("package.json", "utf8"));

test("source CLI uses the same native TypeScript export condition as its test harness", () => {
	const launcher = readFileSync("pi-test.sh", "utf8");
	assert.match(launcher, /node --conditions=pi-source/);
	assert.doesNotMatch(launcher, /node_modules\/\.bin\/tsx|--tsconfig/);
});

test("pins the stable TypeScript 7 compiler without the preview package", () => {
	assert.equal(rootPackage.devDependencies.typescript, "7.0.2");
	assert.equal(rootPackage.devDependencies["@typescript/native-preview"], undefined);
	assert.equal(rootPackage.devDependencies["@typescript/typescript6"], undefined);

	for (const relativePath of ["packages/coding-agent/package.json"]) {
		const packageJson = JSON.parse(readFileSync(relativePath, "utf8"));
		assert.equal(packageJson.devDependencies.typescript, "7.0.2", relativePath);
	}
});

test("ports import analysis to the TypeScript 7 API", () => {
	const source = readFileSync(join("scripts", "check-ts-relative-imports.mjs"), "utf8");
	assert.match(source, /from "typescript\/unstable\/sync"/);
	assert.match(source, /from "typescript\/unstable\/ast"/);
	assert.doesNotMatch(source, /from "typescript"/);
	assert.doesNotMatch(source, /@typescript\/typescript6|@typescript\/native-preview/);
});

test("resolves host-matched tsrs first and falls back to pinned typescript with no legacy wrapper", () => {
	const source = readFileSync(join("scripts", "run-tsc.mjs"), "utf8");
	assert.match(source, /createRequire\(import\.meta\.url\)/);
	assert.match(source, /resolvePackageDirectory\("tsrs", requireFromScript\)/);
	assert.match(
		source,
		/platform\.os\?\.includes\(process\.platform\) === true && platform\.cpu\?\.includes\(process\.arch\) === true/,
	);
	assert.match(source, /hasHostBinary \? join\(tsrsDirectory, "bin", "tsrs"\) : undefined/);
	assert.match(source, /const typescriptDirectory = resolvePackageDirectory\("typescript", requireFromScript\)/);
	assert.match(source, /compilerEntrypoint = join\(typescriptDirectory, "bin", "tsc"\)/);
	assert.match(source, /run\(process\.execPath, \[compilerEntrypoint, \.\.\.args\]\)/);
	assert.doesNotMatch(source, /\.cmd|shell:|run\("tsgo"|falling back|native-preview/);
	assert.throws(() => readFileSync(join("scripts", "tsgo-or-tsc.mjs"), "utf8"), { code: "ENOENT" });
});

test("type-only feedback runs the full static gate's project compiler without lifecycle hooks", () => {
	const { scripts } = rootPackage;
	assert.equal(scripts["check:types"], "node scripts/run-tsc.mjs --noEmit");
	assert.equal(scripts["precheck:types"], undefined);
	assert.equal(scripts["postcheck:types"], undefined);
	assert.equal(scripts["check:static"], "node scripts/run-static-checks.mjs");
	assert.ok(STATIC_CHECKS.includes("node --run check:types"));
});

test("root typechecking resolves kernel compaction subpaths to workspace source", () => {
	const rootTsconfig = JSON.parse(readFileSync("tsconfig.json", "utf8"));
	assert.deepEqual(rootTsconfig.compilerOptions.paths["@caupulican/pi-agent-core/compaction/*"], [
		"./packages/coding-agent/src/kernel/compaction/*.ts",
	]);
});

test("keeps CI and release toolchain assertions on the pinned Vite, Vitest, TypeScript, and tsrs versions", () => {
	for (const relativePath of [".github/workflows/ci.yml", ".github/workflows/build-binaries.yml"]) {
		const source = readFileSync(relativePath, "utf8");
		const assertions = [...source.matchAll(/npm ls vite@([^\s]+) vitest@([^\s]+)(?:\s+[^\r\n]+)?\s+--depth=0/g)];
		assert.ok(assertions.length > 0, `${relativePath} must assert the native TypeScript test toolchain`);
		for (const [, vite, vitest] of assertions) {
			assert.equal(vite, rootPackage.devDependencies.vite, relativePath);
			assert.equal(vitest, rootPackage.devDependencies.vitest, relativePath);
		}
	}
	for (const relativePath of [
		".github/workflows/ci.yml",
		".github/workflows/build-binaries.yml",
		".github/workflows/release.yml",
	]) {
		const source = readFileSync(relativePath, "utf8");
		const compilerAssertions = [...source.matchAll(/typescript@([^\s]+)\s+tsrs@([^\s]+)\s+--depth=0/g)];
		assert.ok(compilerAssertions.length > 0, `${relativePath} must assert the pinned TypeScript and tsrs compilers`);
		for (const [, typescriptVersion, tsrsVersion] of compilerAssertions) {
			assert.equal(typescriptVersion, rootPackage.devDependencies.typescript, relativePath);
			assert.equal(tsrsVersion, rootPackage.devDependencies.tsrs, relativePath);
		}
	}
});
