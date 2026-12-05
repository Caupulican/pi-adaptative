import hljs from "highlight.js/lib/core";
import {
	HIGHLIGHT_LANGUAGE_ALIASES,
	HIGHLIGHT_LANGUAGE_MODULES,
	loadHighlightLanguage,
} from "./highlight-js-languages.ts";
import { decodeHtmlEntityAt } from "./html.ts";

export type HighlightFormatter = (text: string) => string;
export type HighlightTheme = Partial<Record<string, HighlightFormatter>>;

export interface HighlightOptions {
	language?: string;
	ignoreIllegals?: boolean;
	languageSubset?: string[];
	theme?: HighlightTheme;
}

const SPAN_CLOSE = "</span>";
const HIGHLIGHT_CLASS_PREFIX = "hljs-";

function getScopeFromSpanTag(tag: string): string | undefined {
	const match = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
	const classValue = match?.[1] ?? match?.[2];
	if (!classValue) {
		return undefined;
	}

	// highlight.js marks a sub-kind with a trailing-underscore class after the scope (`hljs-title class_`,
	// `hljs-variable language_`); it is carried as `title.class` so a theme can tell a class from a function.
	const classNames = classValue.split(/\s+/);
	const scopeIndex = classNames.findIndex((className) => className.startsWith(HIGHLIGHT_CLASS_PREFIX));
	if (scopeIndex === -1) {
		return undefined;
	}
	const scope = classNames[scopeIndex].slice(HIGHLIGHT_CLASS_PREFIX.length);
	const modifier = classNames
		.slice(scopeIndex + 1)
		.find((className) => className.endsWith("_") && !className.startsWith(HIGHLIGHT_CLASS_PREFIX));
	return modifier ? `${scope}.${modifier.replace(/_+$/, "")}` : scope;
}

function getScopeFormatter(scope: string, theme: HighlightTheme): HighlightFormatter | undefined {
	const exact = theme[scope];
	if (exact) {
		return exact;
	}

	const dotIndex = scope.indexOf(".");
	if (dotIndex !== -1) {
		const prefixFormatter = theme[scope.slice(0, dotIndex)];
		if (prefixFormatter) {
			return prefixFormatter;
		}
	}

	const dashIndex = scope.indexOf("-");
	if (dashIndex !== -1) {
		const prefixFormatter = theme[scope.slice(0, dashIndex)];
		if (prefixFormatter) {
			return prefixFormatter;
		}
	}

	return undefined;
}

function getActiveFormatter(scopes: Array<string | undefined>, theme: HighlightTheme): HighlightFormatter | undefined {
	for (let i = scopes.length - 1; i >= 0; i--) {
		const scope = scopes[i];
		if (!scope) {
			continue;
		}
		const formatter = getScopeFormatter(scope, theme);
		if (formatter) {
			return formatter;
		}
	}
	return theme.default;
}

function isSpanOpenTagStart(html: string, index: number): boolean {
	if (!html.startsWith("<span", index)) {
		return false;
	}
	const nextChar = html[index + "<span".length];
	return nextChar === ">" || nextChar === " " || nextChar === "\t" || nextChar === "\n" || nextChar === "\r";
}

export function renderHighlightedHtml(html: string, theme: HighlightTheme = {}): string {
	const outputParts: string[] = [];
	let textParts: string[] = [];
	let textStart = 0;
	const scopes: Array<string | undefined> = [];

	const flushText = (end: number) => {
		if (textStart < end) textParts.push(html.slice(textStart, end));
		if (textParts.length === 0) return;
		const text = textParts.length === 1 ? textParts[0] : textParts.join("");
		const formatter = getActiveFormatter(scopes, theme);
		// Each terminal row must restore its scope after a diff marker or row painter resets color.
		outputParts.push(formatter ? text.split("\n").map(formatter).join("\n") : text);
		textParts = [];
	};

	let index = 0;
	while (index < html.length) {
		if (isSpanOpenTagStart(html, index)) {
			const tagEndIndex = html.indexOf(">", index + 5);
			if (tagEndIndex !== -1) {
				flushText(index);
				const tag = html.slice(index, tagEndIndex + 1);
				const scope = getScopeFromSpanTag(tag);
				scopes.push(scope);
				index = tagEndIndex + 1;
				textStart = index;
				continue;
			}
		}

		if (html.startsWith(SPAN_CLOSE, index)) {
			flushText(index);
			if (scopes.length > 0) {
				scopes.pop();
			}
			index += SPAN_CLOSE.length;
			textStart = index;
			continue;
		}

		if (html[index] === "&") {
			const decoded = decodeHtmlEntityAt(html, index);
			if (decoded) {
				if (textStart < index) textParts.push(html.slice(textStart, index));
				textParts.push(decoded.text);
				index += decoded.length;
				textStart = index;
				continue;
			}
		}

		index++;
	}

	flushText(html.length);
	return outputParts.join("");
}

let allLanguagesRegistered = false;

// Register a language with highlight.js/lib/core on first use instead of eagerly
// registering all ~190 bundled languages at import time. `HIGHLIGHT_LANGUAGE_MODULES`
// and `HIGHLIGHT_LANGUAGE_ALIASES` are generated from the same registration data as
// highlight.js/lib/index.js (see highlight-js-languages.ts), so resolution is
// identical: an exact canonical name always wins over an alias (mirrors hljs's own
// `languages[name] || languages[aliases[name]]` lookup), and when two languages
// declare the same alias, the language registered last wins (mirrors hljs's
// registration-order overwrite of its internal alias table).
function ensureLanguageRegistered(name: string): void {
	const lower = name.toLowerCase();
	if (hljs.getLanguage(lower)) {
		return;
	}
	const canonicalName = Object.hasOwn(HIGHLIGHT_LANGUAGE_MODULES, lower) ? lower : HIGHLIGHT_LANGUAGE_ALIASES[lower];
	const languageModule = canonicalName ? loadHighlightLanguage(canonicalName) : undefined;
	if (canonicalName && languageModule) {
		hljs.registerLanguage(canonicalName, languageModule);
	}
}

function ensureAllLanguagesRegistered(): void {
	if (allLanguagesRegistered) {
		return;
	}
	for (const [canonicalName, languageModule] of Object.entries(HIGHLIGHT_LANGUAGE_MODULES)) {
		if (!hljs.getLanguage(canonicalName)) {
			hljs.registerLanguage(canonicalName, languageModule);
		}
	}
	allLanguagesRegistered = true;
}

export function highlight(code: string, options: HighlightOptions = {}): string {
	let html: string;
	if (options.language) {
		ensureLanguageRegistered(options.language);
		html = hljs.highlight(code, {
			language: options.language,
			ignoreIllegals: options.ignoreIllegals,
		}).value;
	} else if (options.languageSubset) {
		for (const name of options.languageSubset) {
			ensureLanguageRegistered(name);
		}
		html = hljs.highlightAuto(code, options.languageSubset).value;
	} else {
		// Full auto-detection with no subset scans every registered language, so there is
		// no lazy subset to resolve first — register everything to preserve identical
		// detection results to the eager bundle.
		ensureAllLanguagesRegistered();
		html = hljs.highlightAuto(code).value;
	}
	return renderHighlightedHtml(html, options.theme);
}

export function supportsLanguage(name: string): boolean {
	try {
		ensureLanguageRegistered(name);
		return hljs.getLanguage(name) !== undefined;
	} catch {
		return false;
	}
}

const SHEBANG_LANGUAGES: ReadonlyArray<readonly [RegExp, string]> = [
	[/^#!.*\b(?:ba|z|da)?sh\b/, "bash"],
	[/^#!.*\bpython[\d.]*\b/, "python"],
	[/^#!.*\b(?:node|bun|deno)\b/, "javascript"],
	[/^#!.*\bruby\b/, "ruby"],
];
const JSON_SHAPE = /^\s*[{[][\s\S]{0,2000}?"[^"\n]*"\s*:/;

/**
 * Language of an unlabeled code block, from evidence in the text itself: an interpreter shebang or
 * the shape of a JSON object. Free-form auto-detection is deliberately absent because it
 * misreads prose as code; anything this does not recognize stays plain.
 */
export function detectCodeLanguage(code: string): string | undefined {
	const firstLine = code.slice(0, code.indexOf("\n") === -1 ? undefined : code.indexOf("\n"));
	if (firstLine.startsWith("#!")) {
		for (const [pattern, language] of SHEBANG_LANGUAGES) {
			if (pattern.test(firstLine)) return language;
		}
		return undefined;
	}
	return JSON_SHAPE.test(code) ? "json" : undefined;
}
