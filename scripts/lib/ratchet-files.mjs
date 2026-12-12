/**
 * Shared file reading for the ratchet checks: header comments, file size, legacy markers and
 * doctrine enforcement all walk TypeScript source the same way and count lines the same way.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Every `.ts` file under `directory` (recursive), excluding declaration files. Sorted, repo-absolute. */
export function walkTypeScriptFiles(directory) {
	const found = [];
	const visit = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) visit(path);
			else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) found.push(path);
		}
	};
	visit(directory);
	return found.sort();
}

/** Lines as an editor shows them: a trailing newline does not start a new line. */
export function countLines(text) {
	let lines = text.endsWith("\n") ? 0 : 1;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lines++;
	return lines;
}

/** The body of an opening `/** ... *\/` block, before any import or code. */
export function leadingDocHeader(text) {
	return /^﻿?\s*\/\*\*([\s\S]*?)\*\//.exec(text)?.[1];
}

const declaration =
	/^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;

export function* exportedDeclarations(root, directory) {
	for (const file of walkTypeScriptFiles(directory)) {
		const lines = readText(file).split("\n");
		const path = repoRelative(root, file);
		for (const [index, line] of lines.entries()) {
			const name = declaration.exec(line)?.[1];
			if (name) yield { name, path, lines, index };
		}
	}
}

/** Repo-relative path with forward slashes, the form every ratchet file uses as its key. */
export function repoRelative(root, path) {
	return relative(root, path).split(sep).join("/");
}

export function readText(path) {
	return readFileSync(path, "utf8");
}
