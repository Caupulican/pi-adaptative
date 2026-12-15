import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const sourceRoot = fileURLToPath(new URL("../../..", import.meta.url));

/** Run the unchanged scanner against an isolated miniature source tree. */
function fixture(source: string, sites: object[]) {
	const root = mkdtempSync(join(tmpdir(), "outbox-ratchet-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "scripts/lib"), { recursive: true });
	mkdirSync(join(root, "packages/coding-agent/src/core"), { recursive: true });
	for (const file of ["check-outbox-sites.mjs", "lib/cli-flags.mjs", "lib/ratchet-files.mjs"])
		copyFileSync(join(sourceRoot, "scripts", file), join(root, "scripts", file));
	writeFileSync(join(root, "scripts/outbox-sites.json"), JSON.stringify({ sites }));
	writeFileSync(join(root, "packages/coding-agent/src/core/example.ts"), source);
	return spawnSync(process.execPath, [join(root, "scripts/check-outbox-sites.mjs"), "--list"], {
		encoding: "utf8",
		timeout: 10_000,
	});
}

const site = (transport: string, enclosing: string, extra: object = {}) => ({
	file: "packages/coding-agent/src/core/example.ts",
	transport,
	enclosing: [enclosing],
	count: 1,
	...extra,
});

it("pins split optional member calls and masks comments and literal text", () => {
	const source = [
		"export class Watch {",
		"\treportWatchFailing() {",
		"\t\tconst text = 'this.deps.deliverParentInput(ignored)';",
		"\t\t// this.deps.deliverParentInput(ignored)",
		"\t\tconst text2 = `provider.send(ignored)`;",
		"\t\tthis /* comment */",
		"\t\t  ?.deps",
		"\t\t  .deliverParentInput",
		"\t\t  ?.(text);",
		"\t}",
		"}",
	].join("\n");
	const result = fixture(source, [site("this.deps.deliverParentInput(", "reportWatchFailing", { reason: "fixture" })]);
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("example.ts:6  this.deps.deliverParentInput in reportWatchFailing");
	expect(result.stdout).toContain("1 outward call site(s)");
});

it("checks every whitespace-split transport against the literal effect callback and count", () => {
	const source = [
		"export function deliver() {",
		"\treturn claimThenEffect",
		"\t  ({ effect: () => provider",
		"\t    .send",
		"\t    (payload) });",
		"}",
	].join("\n");
	const declaration = site("provider.send(", "deliver", { effectCount: 1 });
	expect(fixture(source, [declaration]).status).toBe(0);
	const outside = source.replace("\treturn claimThenEffect", "\tprovider.send(payload);\n\treturn claimThenEffect");
	const result = fixture(outside, [declaration]);
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/found 2 call\(s\)/);
	const misplaced = [
		"export function deliver() {",
		"\tclaimThenEffect ({ effect: () => 1 });",
		"\tprovider",
		"\t  .send(payload);",
		"}",
	].join("\n");
	const invalid = fixture(misplaced, [declaration]);
	expect(invalid.status).toBe(1);
	expect(invalid.stderr).toMatch(/found 0 call\(s\) inside/);
});

it("finds executable template interpolations without counting template text or aliases", () => {
	const source = [
		"export function deliver() {",
		"\tconst s = `provider.send(ignored) $" + "{provider.send(payload)}`;",
		"\tconst { send } = provider;",
		"\tsend(payload);",
		"}",
	].join("\n");
	const result = fixture(source, [site("provider.send(", "deliver", { reason: "fixture" })]);
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("1 outward call site(s)");
});

it("ignores transport declarations while pinning direct calls split before the opening parenthesis", () => {
	const source = [
		"export function sendReplyParts() {",
		"}",
		"export function dispatch() {",
		"\tsendReplyParts",
		"\t  ?.(payload);",
		"}",
	].join("\n");
	const result = fixture(source, [site("sendReplyParts(", "dispatch", { reason: "fixture" })]);
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("example.ts:4  sendReplyParts in dispatch");
	expect(result.stdout).toContain("1 outward call site(s)");
});
