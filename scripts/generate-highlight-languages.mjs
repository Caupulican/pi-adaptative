import { readFileSync, writeFileSync } from "node:fs";
import hljs from "highlight.js";

const outputPath = new URL("../packages/coding-agent/src/utils/highlight-js-languages.ts", import.meta.url);
const languageNames = hljs.listLanguages();
const aliases = new Map();
for (const name of languageNames) {
	for (const alias of hljs.getLanguage(name)?.aliases ?? []) aliases.set(alias, name);
}

function key(name) {
	return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

const source = [
	"// GENERATED. Do not hand-edit.",
	"// Static grammar factories and aliases from the installed highlight.js registration order.",
	"// Regenerate: node scripts/generate-highlight-languages.mjs",
	"",
	'import { createRequire } from "node:module";',
	'import type { LanguageFn } from "highlight.js";',
	"",
	"declare const require: ((id: string) => unknown) | undefined;",
	"",
	"const nodeRequire = createRequire(import.meta.url);",
	"const loadedLanguages: Record<string, LanguageFn> = Object.create(null);",
	"",
	"function normalizeLanguageModule(mod: unknown): LanguageFn {",
	"\treturn ((mod as { default?: LanguageFn }).default ?? mod) as LanguageFn;",
	"}",
	"",
	"// Canonical names precede aliases; registration order determines alias collisions.",
	"const languageLoaders: Record<string, () => unknown> = {",
	...languageNames.map(
		(name) =>
			`\t${key(name)}: () =>\n\t\ttypeof require === "function"\n\t\t\t? require("highlight.js/lib/languages/${name}")\n\t\t\t: nodeRequire("highlight.js/lib/languages/${name}"),`,
	),
	"};",
	"",
	"/** Synchronously load and cache a single highlight.js language module on demand. */",
	"export function loadHighlightLanguage(canonicalName: string): LanguageFn | undefined {",
	"\tconst existing = loadedLanguages[canonicalName];",
	"\tif (existing) return existing;",
	"\tconst loader = Object.hasOwn(languageLoaders, canonicalName) ? languageLoaders[canonicalName] : undefined;",
	"\tif (!loader) return undefined;",
	"\tconst loaded = normalizeLanguageModule(loader());",
	"\tloadedLanguages[canonicalName] = loaded;",
	"\treturn loaded;",
	"}",
	"",
	"export const HIGHLIGHT_LANGUAGE_MODULES: Record<string, LanguageFn> = new Proxy(loadedLanguages, {",
	"\tget(_target, prop) {",
	'\t\treturn typeof prop === "string" ? loadHighlightLanguage(prop) : undefined;',
	"\t},",
	"\thas(_target, prop) {",
	'\t\treturn typeof prop === "string" && Object.hasOwn(languageLoaders, prop);',
	"\t},",
	"\townKeys() {",
	"\t\treturn Object.keys(languageLoaders);",
	"\t},",
	"\tgetOwnPropertyDescriptor(_target, prop) {",
	'\t\tif (typeof prop !== "string" || !Object.hasOwn(languageLoaders, prop)) return undefined;',
	"\t\treturn { configurable: true, enumerable: true, writable: true, value: loadHighlightLanguage(prop) };",
	"\t},",
	"});",
	"",
	"export const HIGHLIGHT_LANGUAGE_ALIASES: Record<string, string> = {",
	...[...aliases].map(([alias, name]) => `\t${key(alias)}: ${JSON.stringify(name)},`),
	"};",
	"",
].join("\n");

const arguments_ = process.argv.slice(2);
if (arguments_.length === 0) {
	writeFileSync(outputPath, source);
} else if (arguments_.length === 1 && arguments_[0] === "--check") {
	if (readFileSync(outputPath, "utf8") !== source) throw new Error("highlight.js language catalog is stale; run node scripts/generate-highlight-languages.mjs");
} else {
	throw new Error("usage: node scripts/generate-highlight-languages.mjs [--check]");
}
