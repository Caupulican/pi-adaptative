/**
 * Tool catalog, compact TypeScript signature rendering, namespace resolution, and deterministic prompt indexing for CodeMode.
 */

import type { AgentTool } from "../../kernel/index.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { CODEMODE_EXECUTE_TOOL_NAME, CODEMODE_SEARCH_TOOL_NAME, isCodeModeMutatingTool } from "./receipt.ts";
import { hasStructuredToolData } from "./tool-data.ts";

export const CODEMODE_EXCLUDED_META_TOOLS: ReadonlySet<string> = new Set([
	CODEMODE_SEARCH_TOOL_NAME,
	CODEMODE_EXECUTE_TOOL_NAME,
	"tool_search",
	"lookup",
]);

const RESERVED_TOOL_SURFACE_KEYS: ReadonlySet<string> = new Set([
	"call",
	"mapLimit",
	"search",
	"execute",
	"__proto__",
	"prototype",
	"constructor",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
]);

const JS_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const NAMESPACE_SEPARATORS = ["__", ":", ".", "/"] as const;
const MAX_SCHEMA_DEPTH = 3;
const MAX_OBJECT_FIELDS = 32;
const MAX_UNION_MEMBERS = 24;
const MAX_ACTION_UNION_MEMBERS = 64;
const MAX_SUMMARY_CHARS = 140;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 50;
const EMPTY_SEARCH_INDEX_CHARS = 2_000;

const CORE_TOOL_CATEGORIES: Readonly<Record<string, string>> = {
	read: "files",
	grep: "files",
	find: "files",
	ls: "files",
	edit: "files",
	write: "files",
	repo_read: "git",
	worktree_sync: "git",
	bash: "shell",
	python: "shell",
	webfetch: "web",
	web_search: "web",
	skill: "skills",
	skill_audit: "skills",
	skillify: "skills",
	extensionify: "skills",
	artifact_retrieve: "memory",
	decision_ledger_read: "memory",
	memory_read: "memory",
	memory_write: "memory",
	delegate: "orchestration",
	assign: "orchestration",
	goal: "orchestration",
	plan: "orchestration",
	ask_question: "orchestration",
	tool_task: "orchestration",
	bot: "orchestration",
	bot_mail: "orchestration",
	bot_message: "orchestration",
	peer: "orchestration",
};

export type CodeModeSourceTool = AgentTool<any, any> | ToolDefinition<any, any, any>;

export interface CodeModeToolEntry {
	readonly name: string;
	readonly callPath: string;
	readonly namespace: string;
	readonly category: string;
	readonly summary: string;
	readonly signature: string;
	readonly readOnly: boolean;
	readonly parameters: unknown;
	readonly mutation: boolean;
	readonly deferred: boolean;
}

export interface CodeModeResolvedBinding {
	readonly tool: CodeModeSourceTool;
	readonly entry: CodeModeToolEntry;
	readonly namespace: string;
	readonly member: string;
	readonly safeNamespace?: string;
	readonly safeMember?: string;
	readonly safeFlatName?: string;
}

export interface CodeModeSearchInput {
	readonly query?: string;
	readonly category?: string;
	readonly namespace?: string;
	readonly limit?: number;
	readonly detail?: "compact" | "full";
}

export interface CodeModeSearchMatch {
	readonly name: string;
	readonly callPath: string;
	readonly namespace: string;
	readonly category: string;
	readonly summary: string;
	readonly signature: string;
	readonly readOnly: boolean;
	readonly mutation: boolean;
	readonly deferred: boolean;
	readonly parameters?: unknown;
}

export interface CodeModeSearchResult {
	readonly total: number;
	readonly matches: readonly CodeModeSearchMatch[];
	readonly text: string;
}

function toSafeIdentifier(raw: string): string | undefined {
	if (JS_IDENTIFIER_RE.test(raw)) {
		return RESERVED_TOOL_SURFACE_KEYS.has(raw) ? undefined : raw;
	}
	let cleaned = raw.replace(/[^A-Za-z0-9_$]+/g, "_");
	if (/^[0-9]/.test(cleaned)) cleaned = `_${cleaned}`;
	if (!JS_IDENTIFIER_RE.test(cleaned) || RESERVED_TOOL_SURFACE_KEYS.has(cleaned)) return undefined;
	return cleaned;
}

function splitNamespace(name: string): { namespace: string; member: string } {
	for (const separator of NAMESPACE_SEPARATORS) {
		const index = name.indexOf(separator);
		if (index > 0 && index + separator.length < name.length) {
			return {
				namespace: name.slice(0, index),
				member: name.slice(index + separator.length),
			};
		}
	}
	return { namespace: "core", member: name };
}

function inferCategory(name: string, namespace: string): string {
	if (namespace === "core") return CORE_TOOL_CATEGORIES[name] ?? "core";
	if (namespace.startsWith("mcp_") || namespace.startsWith("mcp-")) return "mcp";
	return namespace;
}

function summarizeDescription(description: string | undefined): string {
	const normalized = (description ?? "").replace(/\s+/g, " ").trim();
	if (!normalized) return "No description.";
	const sentenceEnd = normalized.indexOf(". ");
	const firstSentence =
		sentenceEnd > 0 && sentenceEnd <= MAX_SUMMARY_CHARS ? normalized.slice(0, sentenceEnd + 1) : normalized;
	return firstSentence.length <= MAX_SUMMARY_CHARS
		? firstSentence
		: `${firstSentence.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

function primitiveTsType(kind: string): string {
	switch (kind) {
		case "string":
			return "string";
		case "number":
		case "integer":
			return "number";
		case "boolean":
			return "boolean";
		case "null":
			return "null";
		case "object":
			return "Record<string, unknown>";
		case "array":
			return "unknown[]";
		default:
			return "unknown";
	}
}

function formatPropertyKey(key: string): string {
	return JS_IDENTIFIER_RE.test(key) ? key : JSON.stringify(key);
}

/** Discriminated branches can require fields declared only on the enclosing object. */
function withRequiredProperties(schema: Record<string, unknown>, variant: unknown): unknown {
	if (!isPlainRecord(schema.properties) || !isPlainRecord(variant)) return variant;
	if (!isPlainRecord(variant.properties) && !Array.isArray(variant.required)) return variant;
	const required = [
		...(Array.isArray(schema.required) ? schema.required : []),
		...(Array.isArray(variant.required) ? variant.required : []),
	];
	if (!required.length) return variant;
	const properties = isPlainRecord(variant.properties) ? variant.properties : {};
	const shared = schema.properties;
	const inherited = required
		.filter((key) => typeof key === "string" && !Object.hasOwn(properties, key) && Object.hasOwn(shared, key))
		.map((key) => [key, shared[key]]);
	return { ...variant, required, properties: { ...properties, ...Object.fromEntries(inherited) } };
}

function isActionDiscriminatedVariants(variants: readonly unknown[]): boolean {
	if (variants.length === 0) return false;
	return variants.every((variant) => {
		if (!isPlainRecord(variant) || !isPlainRecord(variant.properties)) return false;
		const action = variant.properties.action;
		if (!isPlainRecord(action)) return false;
		return "const" in action || (Array.isArray(action.enum) && action.enum.length === 1);
	});
}

function renderTsTypeNode(schema: unknown, depth: number, unionLimit: number): string {
	if (!isPlainRecord(schema)) return "unknown";
	if ("const" in schema) return JSON.stringify(schema.const) ?? "unknown";
	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		const parts = schema.enum.slice(0, unionLimit).map((item) => JSON.stringify(item) ?? "unknown");
		if (schema.enum.length > unionLimit) parts.push("...");
		return parts.join(" | ");
	}
	const variants = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
	if (variants && variants.length > 0) {
		if (depth >= MAX_SCHEMA_DEPTH) return "unknown";
		const limit = depth === 0 && isActionDiscriminatedVariants(variants) ? MAX_ACTION_UNION_MEMBERS : unionLimit;
		const rendered: string[] = [];
		for (const variant of variants.slice(0, limit)) {
			const typeStr = renderTsTypeNode(withRequiredProperties(schema, variant), depth + 1, MAX_UNION_MEMBERS);
			if (!rendered.includes(typeStr)) rendered.push(typeStr);
		}
		if (variants.length > limit) rendered.push("...");
		return rendered.join(" | ");
	}
	if (schema.type === "object" || isPlainRecord(schema.properties)) {
		if (depth >= MAX_SCHEMA_DEPTH) return "Record<string, unknown>";
		const properties = isPlainRecord(schema.properties) ? schema.properties : undefined;
		if (!properties) {
			if (isPlainRecord(schema.additionalProperties)) {
				return `Record<string, ${renderTsTypeNode(schema.additionalProperties, depth + 1, MAX_UNION_MEMBERS)}>`;
			}
			return "Record<string, unknown>";
		}
		const required = new Set(
			Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : [],
		);
		const keys = Object.keys(properties);
		if (keys.length === 0) return "{}";
		const fields = keys.slice(0, MAX_OBJECT_FIELDS).map((key) => {
			const optionalMark = required.has(key) ? "" : "?";
			const fieldUnionLimit = depth === 0 && key === "action" ? MAX_ACTION_UNION_MEMBERS : MAX_UNION_MEMBERS;
			return `${formatPropertyKey(key)}${optionalMark}: ${renderTsTypeNode(properties[key], depth + 1, fieldUnionLimit)}`;
		});
		if (keys.length > MAX_OBJECT_FIELDS) fields.push("...");
		return `{ ${fields.join("; ")} }`;
	}
	if (schema.type === "array") {
		if (depth >= MAX_SCHEMA_DEPTH) return "unknown[]";
		const itemType =
			schema.items !== undefined ? renderTsTypeNode(schema.items, depth + 1, MAX_UNION_MEMBERS) : "unknown";
		return itemType.includes("|") || itemType.includes(" ") ? `Array<${itemType}>` : `${itemType}[]`;
	}
	if (Array.isArray(schema.type)) {
		const kinds = [...new Set(schema.type.filter((t): t is string => typeof t === "string").map(primitiveTsType))];
		return kinds.length > 0 ? kinds.join(" | ") : "unknown";
	}
	if (typeof schema.type === "string") return primitiveTsType(schema.type);
	return "unknown";
}

/** Render a compact TypeScript type expression from a TypeBox/JSON schema up to depth 3. */
export function renderTsType(schema: unknown, depth = 0): string {
	return renderTsTypeNode(schema, depth, MAX_UNION_MEMBERS);
}

function isEmptyObjectParameters(schema: unknown): boolean {
	if (!isPlainRecord(schema)) return false;
	return schema.type === "object" && isPlainRecord(schema.properties) && Object.keys(schema.properties).length === 0;
}

/** Nested calls always use the foreground form. Only hide the optional session-task switch on handoff tools. */
function nestedParameters(tool: CodeModeSourceTool): unknown {
	const schema: unknown = tool.parameters;
	if (!tool.backgroundArguments || !isPlainRecord(schema) || !isPlainRecord(schema.properties)) return schema;
	const { background, ...properties } = schema.properties;
	if (!isPlainRecord(background) || background.type !== "boolean") return schema;
	if (Array.isArray(schema.required) && schema.required.includes("background")) return schema;
	return { ...schema, properties };
}

function isDeferredTool(tool: CodeModeSourceTool): boolean {
	const explicit = Reflect.get(tool, "deferred");
	if (typeof explicit === "boolean") return explicit;
	return tool.neverDefer !== true;
}

function isMutationTool(tool: CodeModeSourceTool): boolean {
	return isCodeModeMutatingTool(tool.name, tool);
}

function deduplicateTools(tools: readonly CodeModeSourceTool[]): CodeModeSourceTool[] {
	const seen = new Set<string>();
	const unique: CodeModeSourceTool[] = [];
	for (const tool of tools) {
		if (!tool?.name || CODEMODE_EXCLUDED_META_TOOLS.has(tool.name) || seen.has(tool.name)) continue;
		seen.add(tool.name);
		unique.push(tool);
	}
	return unique;
}

interface CachedToolBindings {
	readonly sources: readonly CodeModeSourceTool[];
	readonly names: readonly (string | undefined)[];
	readonly resolved: CodeModeResolvedBinding[];
	readonly allByName: ReadonlyMap<string, CodeModeSourceTool>;
}

const bindingCache = new WeakMap<readonly CodeModeSourceTool[], CachedToolBindings>();

function buildCodeModeToolBindings(tools: readonly CodeModeSourceTool[]): CodeModeResolvedBinding[] {
	const uniqueTools = deduplicateTools(tools);
	const rawNamespaces = new Set<string>();
	const rawTopLevelNames = new Set<string>();
	const memberCounts = new Map<string, Map<string, number>>();
	for (const tool of uniqueTools) {
		rawTopLevelNames.add(tool.name);
		const { namespace, member } = splitNamespace(tool.name);
		if (namespace === "core") continue;
		rawNamespaces.add(namespace);
		const counts = memberCounts.get(namespace) ?? new Map<string, number>();
		memberCounts.set(namespace, counts);
		for (const key of new Set([member, toSafeIdentifier(member)])) {
			if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
		}
	}
	const countSafeNames = (names: ReadonlySet<string>) => {
		const counts = new Map<string, number>();
		for (const name of names) {
			const safe = toSafeIdentifier(name);
			if (safe) counts.set(safe, (counts.get(safe) ?? 0) + 1);
		}
		return counts;
	};
	const safeNamespaceCounts = countSafeNames(rawNamespaces);
	const safeFlatCounts = countSafeNames(rawTopLevelNames);
	return uniqueTools.map((tool) => {
		const { namespace, member } = splitNamespace(tool.name);
		const category = inferCategory(tool.name, namespace);
		const summary = summarizeDescription(tool.description);
		const readOnly = tool.readOnly === true;
		const mutation = isMutationTool(tool);
		const deferred = isDeferredTool(tool);
		const exactName = JSON.stringify(tool.name);
		const needsDispatcher = RESERVED_TOOL_SURFACE_KEYS.has(tool.name);
		let callPath = needsDispatcher ? "tools.call" : `tools[${exactName}]`;
		let safeNamespace: string | undefined;
		let safeMember: string | undefined;
		let safeFlatName: string | undefined;
		if (namespace === "core") {
			const candidate = toSafeIdentifier(tool.name);
			if (candidate && candidate === tool.name && !rawNamespaces.has(candidate)) {
				callPath = `tools.${candidate}`;
			} else if (
				candidate &&
				safeFlatCounts.get(candidate) === 1 &&
				!rawTopLevelNames.has(candidate) &&
				!rawNamespaces.has(candidate)
			) {
				safeFlatName = candidate;
				callPath = `tools.${candidate}`;
			}
		} else {
			const candidateNs = toSafeIdentifier(namespace);
			const candidateMember = toSafeIdentifier(member);
			if (
				candidateNs &&
				(candidateNs === namespace ||
					(safeNamespaceCounts.get(candidateNs) === 1 && !rawNamespaces.has(candidateNs)))
			) {
				if (!rawTopLevelNames.has(candidateNs)) safeNamespace = candidateNs;
			}
			const counts = memberCounts.get(namespace);
			if (candidateMember && counts?.get(candidateMember) === 1) safeMember = candidateMember;
			const resolvedNs =
				JS_IDENTIFIER_RE.test(namespace) &&
				!RESERVED_TOOL_SURFACE_KEYS.has(namespace) &&
				!rawTopLevelNames.has(namespace)
					? namespace
					: safeNamespace;
			if (resolvedNs && safeMember) {
				callPath = `tools.${resolvedNs}.${safeMember}`;
			} else if (resolvedNs && counts?.get(member) === 1 && !RESERVED_TOOL_SURFACE_KEYS.has(member)) {
				callPath = `tools.${resolvedNs}[${JSON.stringify(member)}]`;
			}
		}
		const parameters = nestedParameters(tool);
		const paramType = isEmptyObjectParameters(parameters) ? "args?: {}" : `args: ${renderTsType(parameters, 0)}`;
		const result = hasStructuredToolData(tool.name)
			? "string & { readonly text: string; readonly data: Record<string, unknown> }"
			: "string";
		const signature = `async ${callPath}(${needsDispatcher ? `name: ${exactName}, ` : ""}${paramType}): Promise<${result}>`;
		return {
			tool,
			namespace,
			member,
			...(safeNamespace ? { safeNamespace } : {}),
			...(safeMember ? { safeMember } : {}),
			...(safeFlatName ? { safeFlatName } : {}),
			entry: {
				name: tool.name,
				callPath,
				namespace,
				category,
				summary,
				signature,
				readOnly,
				parameters,
				mutation,
				deferred,
			},
		};
	});
}

function getCachedToolBindings(tools: readonly CodeModeSourceTool[]): CachedToolBindings {
	const cached = bindingCache.get(tools);
	if (
		cached &&
		cached.sources.length === tools.length &&
		cached.sources.every((tool, idx) => tool === tools[idx] && cached.names[idx] === tool?.name)
	) {
		return cached;
	}
	const allByName = new Map<string, CodeModeSourceTool>();
	for (const tool of tools) {
		if (tool && !allByName.has(tool.name)) {
			allByName.set(tool.name, tool);
		}
	}
	const entry: CachedToolBindings = {
		sources: [...tools],
		names: tools.map((tool) => tool?.name),
		resolved: buildCodeModeToolBindings(tools),
		allByName,
	};
	bindingCache.set(tools, entry);
	return entry;
}

/**
 * Resolve tool entries along with safe namespace/member aliases so `catalog.ts` and `bridge.ts`
 * expose identical call paths.
 */
export function resolveCodeModeToolBindings(tools: readonly CodeModeSourceTool[]): CodeModeResolvedBinding[] {
	return getCachedToolBindings(tools).resolved;
}

/**
 * Resolve the first-seen tool for `name` using the same element-verified cache as `resolveCodeModeToolBindings`.
 */
export function resolveCodeModeToolByName<T extends CodeModeSourceTool>(
	tools: readonly T[],
	name: string,
): T | undefined {
	return getCachedToolBindings(tools).allByName.get(name) as T | undefined;
}

export function buildCodeModeCatalog(tools: readonly CodeModeSourceTool[]): CodeModeToolEntry[] {
	return resolveCodeModeToolBindings(tools).map((binding) => binding.entry);
}

/** Show a useful exact-name query without advertising tools outside the current grant. */
export function codeModeBatchQuery(tools: readonly CodeModeSourceTool[]): string {
	const names = ["read", "edit", "submit_report"].filter((name) => tools.some((tool) => tool.name === name));
	return names.length >= 2 ? `select:${names.join(",")}` : "select:name1,name2";
}

function parseSelectNames(query: string): readonly string[] | undefined {
	const trimmed = query.trim();
	if (!trimmed.toLowerCase().startsWith("select:")) return undefined;
	const names = trimmed
		.slice("select:".length)
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	return names.length > 0 ? names : [];
}

// Record-valued fields describe their accepted keys in prose, which the compact signature omits.
const searchHints = new WeakMap<CodeModeToolEntry, string>();

function parameterHints(entry: CodeModeToolEntry): string {
	const cached = searchHints.get(entry);
	if (cached !== undefined) return cached;
	const schema = entry.parameters;
	const hints: string[] = [];
	if (isPlainRecord(schema) && isPlainRecord(schema.properties)) {
		for (const key of Object.keys(schema.properties).slice(0, MAX_OBJECT_FIELDS)) {
			const field = schema.properties[key];
			if (isPlainRecord(field) && typeof field.description === "string") {
				hints.push(field.description.slice(0, MAX_SUMMARY_CHARS));
			}
		}
	}
	const text = hints.join(" ").toLowerCase();
	searchHints.set(entry, text);
	return text;
}

function scoreEntry(entry: CodeModeToolEntry, queryLower: string, tokens: readonly string[]): number {
	const nameLower = entry.name.toLowerCase();
	const callLower = entry.callPath.toLowerCase();
	const nsLower = entry.namespace.toLowerCase();
	const catLower = entry.category.toLowerCase();
	const summaryLower = entry.summary.toLowerCase();
	const sigLower = entry.signature.toLowerCase();
	const combined = `${nameLower} ${callLower} ${nsLower} ${catLower} ${summaryLower} ${sigLower}`;
	for (const token of tokens) {
		if (!combined.includes(token) && !parameterHints(entry).includes(token)) return 0;
	}
	let score = 1;
	if (nameLower === queryLower || callLower === queryLower) score += 100;
	else if (nameLower.startsWith(queryLower)) score += 50;
	else if (nameLower.includes(queryLower)) score += 30;
	for (const token of tokens) {
		if (nameLower.includes(token)) score += 20;
		if (nsLower.includes(token) || catLower.includes(token)) score += 12;
		if (summaryLower.includes(token)) score += 8;
		if (sigLower.includes(token)) score += 4;
	}
	return score;
}

function toSearchMatch(entry: CodeModeToolEntry, detail: "compact" | "full"): CodeModeSearchMatch {
	return {
		name: entry.name,
		callPath: entry.callPath,
		namespace: entry.namespace,
		category: entry.category,
		summary: entry.summary,
		signature: entry.signature,
		readOnly: entry.readOnly,
		mutation: entry.mutation,
		deferred: entry.deferred,
		...(detail === "full" ? { parameters: JSON.parse(JSON.stringify(entry.parameters)) } : {}),
	};
}

function formatSearchText(total: number, matches: readonly CodeModeSearchMatch[], detail: "compact" | "full"): string {
	const shownNote = matches.length < total ? ` (showing ${matches.length})` : "";
	const lines = [`Found ${total} tool${total === 1 ? "" : "s"}${shownNote}:`];
	for (const match of matches) {
		const tags = match.readOnly ? " [read-only]" : match.mutation ? " [mutates]" : "";
		lines.push(`- ${match.signature}${tags} — ${match.summary}`);
		if (detail === "full") {
			const schemaJson = JSON.stringify(match.parameters);
			lines.push(
				`  name=${match.name} namespace=${match.namespace} category=${match.category} schema=${schemaJson}`,
			);
		}
	}
	return lines.join("\n");
}

export function searchCodeModeCatalog(
	tools: readonly CodeModeSourceTool[],
	input: CodeModeSearchInput = {},
): CodeModeSearchResult {
	const catalog = buildCodeModeCatalog(tools);
	const namespaceFilter = input.namespace?.trim().toLowerCase();
	const categoryFilter = input.category?.trim().toLowerCase();
	const detail: "compact" | "full" = input.detail === "full" ? "full" : "compact";
	const rawLimit =
		typeof input.limit === "number" && Number.isFinite(input.limit) ? Math.trunc(input.limit) : DEFAULT_SEARCH_LIMIT;
	const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, rawLimit));

	// The prompt index labels groups by category or namespace, so either filter accepts either label.
	const inGroup = (entry: CodeModeToolEntry, group: string | undefined) =>
		!group || entry.namespace.toLowerCase() === group || entry.category.toLowerCase() === group;
	let filtered = catalog.filter((entry) => inGroup(entry, namespaceFilter) && inGroup(entry, categoryFilter));
	const query = input.query?.trim() ?? "";
	if (query.length > 0) {
		const selectNames = parseSelectNames(query);
		if (selectNames) {
			const wanted = new Set(selectNames.map((name) => name.toLowerCase()));
			filtered = filtered.filter((entry) => wanted.has(entry.name.toLowerCase()));
		} else {
			const queryLower = query.toLowerCase();
			const tokens = queryLower.split(/[\s,;:./_-]+/).filter((token) => token.length > 0);
			const scored = filtered
				.map((entry) => ({ entry, score: scoreEntry(entry, queryLower, tokens) }))
				.filter((item) => item.score > 0)
				.sort((left, right) => right.score - left.score || left.entry.name.localeCompare(right.entry.name));
			filtered = scored.map((item) => item.entry);
		}
	} else {
		filtered = [...filtered].sort(
			(left, right) => left.namespace.localeCompare(right.namespace) || left.name.localeCompare(right.name),
		);
	}
	const total = filtered.length;
	const matches = filtered.slice(0, limit).map((entry) => toSearchMatch(entry, detail));
	if (total > 0) return { total, matches, text: formatSearchText(total, matches, detail) };
	const index = buildBoundedCodeModeIndex(tools, EMPTY_SEARCH_INDEX_CHARS) || "none";
	return {
		total,
		matches,
		text: `No tool matches every word and filter. Batch exact names in one search without filters, e.g. query "${codeModeBatchQuery(tools)}". Available tools:\n${index}`,
	};
}

/**
 * Deterministic, sorted, 1-line-per-namespace/category tool index suitable for stable system prompts.
 */
export function buildCodeModePromptIndex(tools: readonly CodeModeSourceTool[]): string {
	const groups = new Map<string, string[]>();
	for (const { name } of deduplicateTools(tools)) {
		const { namespace, member } = splitNamespace(name);
		const groupKey = namespace === "core" ? inferCategory(name, namespace) : namespace;
		const displayName = namespace === "core" ? name : member;
		const list = groups.get(groupKey);
		if (list) list.push(displayName);
		else groups.set(groupKey, [displayName]);
	}
	return [...groups.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([group, names]) => `${group}: ${[...new Set(names)].sort((a, b) => a.localeCompare(b)).join(", ")}`)
		.join("\n");
}

/** The index cut to `budget` characters: whole lines, then a shortened line if 24 characters remain. A cut ends in "…". */
export function buildBoundedCodeModeIndex(tools: readonly CodeModeSourceTool[], budget: number): string {
	let index = "";
	for (const line of buildCodeModePromptIndex(tools).split("\n")) {
		if (index.length + line.length + 1 <= budget) {
			index += `${line}\n`;
			continue;
		}
		const remaining = budget - index.length - 1;
		index = remaining >= 24 ? `${index}${line.slice(0, remaining - 1).trimEnd()}…` : index && `${index.trimEnd()}…`;
		break;
	}
	return index.trimEnd();
}
