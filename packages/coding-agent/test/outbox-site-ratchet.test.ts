import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const sourceRoot = fileURLToPath(new URL("../../..", import.meta.url));
const scannerPath = join(sourceRoot, "scripts/check-outbox-sites.mjs");

/** Run the real AST scanner against an isolated miniature repo root via `--root`. */
function fixture(source: string, sites: object[]) {
	const root = mkdtempSync(join(tmpdir(), "outbox-ratchet-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "scripts"), { recursive: true });
	mkdirSync(join(root, "packages/coding-agent/src/core"), { recursive: true });
	writeFileSync(join(root, "scripts/outbox-sites.json"), JSON.stringify({ sites }));
	writeFileSync(join(root, "packages/coding-agent/src/core/example.ts"), source);
	return spawnSync(process.execPath, [scannerPath, "--root", root, "--list"], {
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

it("pins split optional member calls and ignores comments and literal text", () => {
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

it("finds executable template interpolations and catches destructured aliases without counting template text", () => {
	const source = [
		"export function deliver() {",
		"\tconst s = `provider.send(ignored) $" + "{provider.send(payload)}`;",
		"\tconst { send } = provider;",
		"\tsend(payload);",
		"}",
	].join("\n");
	const undeclared = fixture(source, [site("provider.send(", "deliver", { reason: "fixture" })]);
	expect(undeclared.status).toBe(1);
	expect(undeclared.stderr).toMatch(/found 2 call\(s\)/);
	const declared = fixture(source, [site("provider.send(", "deliver", { count: 2, reason: "fixture" })]);
	expect(declared.status).toBe(0);
	expect(declared.stdout).toContain("2 outward call site(s)");
});

it("catches destructured and rebound lexical aliases to watched outward calls", () => {
	const source = [
		"export class Dispatcher {",
		"\tforward(deps: any) {",
		"\t\tconst { deliverParentInput } = deps;",
		"\t\tdeliverParentInput(payload);",
		"\t\tconst send = deps.deliverParentInput;",
		"\t\tsend(payload);",
		"\t\tconst direct = this._durableCustomMessageTurns.deliverParentInput;",
		"\t\tdirect(payload);",
		"\t\tconst { deliverParentInput: aliased } = this.deps;",
		"\t\taliased(payload);",
		"\t}",
		"}",
	].join("\n");
	const result = fixture(source, [
		site("deps.deliverParentInput(", "forward", { count: 2, reason: "fixture" }),
		site("this._durableCustomMessageTurns.deliverParentInput(", "forward", { count: 1, reason: "fixture" }),
		site("this.deps.deliverParentInput(", "forward", { count: 1, reason: "fixture" }),
	]);
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("4 outward call site(s)");
});

it("respects inner lexical shadowing of alias bindings", () => {
	const source = [
		"export function deliver(provider: any) {",
		"\tconst { send } = provider;",
		"\tsend(payload);",
		"\tconst nested = (send: (x: unknown) => void) => {",
		"\t\tsend(payload);",
		"\t};",
		"\treturn nested;",
		"}",
	].join("\n");
	const result = fixture(source, [site("provider.send(", "deliver", { count: 1, reason: "fixture" })]);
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
