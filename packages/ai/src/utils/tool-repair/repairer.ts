import type { TLocalizedValidationError } from "typebox/error";
import type { Tool } from "../../types.ts";
import { escapeRegExp } from "../regexp.ts";
import { getValidator } from "../validator-cache.ts";
import { asRecord, isRecord } from "../value-guards.ts";
import {
	analyzeToolArgumentErrors,
	arrayIndex,
	findNormalizedEnumValue,
	formatRepairPath,
	getSchemaTypes,
	getValueAtPath,
	isEmptyObject,
	isScalarValue,
	type JsonSchemaObject,
	type ToolRepairIssue,
} from "./analyzer.ts";
import type { ToolRepairModeName } from "./registry.ts";

export interface AppliedToolRepair {
	name: ToolRepairModeName;
	path: string;
}

/**
 * Bound on the repairer's transform passes (decision D1, tool-call-repair doctrine). Each pass
 * re-checks the whole args once, so this is also the max number of extra `Check` calls a failed
 * call can cost. Measured deepest tested cascade (outer json-string-parse revealing a nested
 * property-case + scalar-coercion pass) converges in 2 passes; this bound is that plus one
 * margin layer, not an arbitrary ceiling.
 */
export const MAX_REPAIR_PASSES = 3;

const bashCommandWrapperKeys = new Set(["cmd", "command", "script"]);

export interface ToolRepairResult {
	args: Record<string, unknown>;
	repairsApplied: ToolRepairModeName[];
	repairs: AppliedToolRepair[];
}

export interface RepairToolArgumentsOptions {
	/** A selected union branch supplies diagnostics. Only the whole tool schema can accept a repair. */
	wholeValidator?: ReturnType<typeof getValidator>;
	repairEnabled?: boolean;
	/** Test-only instrumentation: called once per attempted pass with its zero-based index. */
	onPass?: (pass: number) => void;
}

function parsedContainerMatchesSchemaType(parsed: unknown, schema: JsonSchemaObject): boolean {
	const expectedTypes = getSchemaTypes(schema);
	if (expectedTypes.includes("array") && !Array.isArray(parsed)) return false;
	if (expectedTypes.includes("object") && !isRecord(parsed)) return false;
	return true;
}

function normalizeJsonQuoteDrift(value: string): string | undefined {
	if (!/[“”]/.test(value)) return undefined;
	const normalizedQuotes = value.replaceAll("“", '"').replaceAll("”", '"');
	return normalizedQuotes.replace(/"([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*"/g, '"$1":"');
}

function parseJsonLiteralToken(token: string): unknown | undefined {
	try {
		return JSON.parse(token) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * Per-schema cache of the declared-property salvage matchers (decision D4, tool-call-repair
 * doctrine): one `RegExp` per declared property, compiled once per schema object and reused
 * across every salvage attempt against that schema instead of rebuilding it per attempt. Each
 * regex keeps its global flag but is only ever driven via `matchAll`, which iterates over a
 * spec-cloned copy of the regex and never mutates the cached instance's `lastIndex` - safe to share.
 */
const salvageMatcherCache = new WeakMap<object, Map<string, RegExp>>();

function getSalvageMatchers(
	schema: JsonSchemaObject,
	properties: Record<string, JsonSchemaObject>,
): Map<string, RegExp> {
	const key = schema as object;
	const cached = salvageMatcherCache.get(key);
	if (cached) return cached;
	const matchers = new Map<string, RegExp>();
	for (const propertyKey of Object.keys(properties)) {
		matchers.set(
			propertyKey,
			new RegExp(
				`"${escapeRegExp(propertyKey)}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*"|-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?|true|false|null)`,
				"g",
			),
		);
	}
	salvageMatcherCache.set(key, matchers);
	return matchers;
}

function salvageDeclaredObjectProperties(value: string, schema: JsonSchemaObject): Record<string, unknown> | undefined {
	const properties = schema.properties;
	if (!properties) return undefined;
	const trimmed = value.trim();
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
	const normalized = normalizeJsonQuoteDrift(trimmed) ?? trimmed;
	const matchers = getSalvageMatchers(schema, properties);
	const salvaged: Record<string, unknown> = {};
	for (const [key, pattern] of matchers) {
		const matches = [...normalized.matchAll(pattern)];
		if (matches.length > 1) return undefined;
		const token = matches[0]?.[1];
		if (token === undefined) continue;
		const parsed = parseJsonLiteralToken(token);
		if (parsed === undefined && token !== "null") return undefined;
		salvaged[key] = parsed;
	}
	return Object.keys(salvaged).length > 0 ? salvaged : undefined;
}

function parseJsonContainer(value: string, schema: JsonSchemaObject): unknown | undefined {
	const trimmed = value.trim();
	if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return undefined;
	for (const candidate of [trimmed, normalizeJsonQuoteDrift(trimmed)]) {
		if (candidate === undefined) continue;
		try {
			const parsed: unknown = JSON.parse(candidate);
			if (!parsedContainerMatchesSchemaType(parsed, schema)) continue;
			return parsed;
		} catch {}
	}
	return undefined;
}

function parseNumber(value: string, schema: JsonSchemaObject): number | undefined {
	if (value.trim() === "") return undefined;
	const numberValue = Number(value);
	if (!Number.isFinite(numberValue)) return undefined;
	return getSchemaTypes(schema).includes("integer") && !Number.isInteger(numberValue) ? undefined : numberValue;
}

function coerceStringifiedNumberArray(value: unknown, schema: JsonSchemaObject): unknown[] | undefined {
	if (!Array.isArray(value) || !isRecord(schema.items)) return undefined;
	const itemTypes = getSchemaTypes(schema.items);
	if (!itemTypes.some((type) => type === "number" || type === "integer")) return undefined;
	const numbers: number[] = [];
	for (const item of value) {
		if (typeof item !== "string") return undefined;
		const parsed = parseNumber(item, schema.items);
		if (parsed === undefined) return undefined;
		numbers.push(parsed);
	}
	return numbers;
}

function unwrapBashCommand(value: unknown): string | undefined {
	if (!isRecord(value) || Object.keys(value).length !== 1) return undefined;
	const [key] = Object.keys(value);
	if (!bashCommandWrapperKeys.has(key)) return undefined;
	const command = value[key];
	return typeof command === "string" ? command : undefined;
}

function transformValue(
	issue: ToolRepairIssue,
	mode: ToolRepairModeName,
): { type: "set"; value: unknown } | { type: "delete" } | undefined {
	switch (mode) {
		case "jsonStringParse": {
			return typeof issue.value === "string"
				? { type: "set", value: parseJsonContainer(issue.value, issue.schema) }
				: undefined;
		}
		case "jsonObjectPropertySalvage":
			return typeof issue.value === "string"
				? { type: "set", value: salvageDeclaredObjectProperties(issue.value, issue.schema) }
				: undefined;
		case "singleObjectWrap":
			return isRecord(issue.value) ? { type: "set", value: [issue.value] } : undefined;
		case "bareScalarWrap":
			return isScalarValue(issue.value) ? { type: "set", value: [issue.value] } : undefined;
		case "emptyObjectPlaceholder":
			return !issue.required && isEmptyObject(issue.value) ? { type: "delete" } : undefined;
		case "numberFromString": {
			const parsed = typeof issue.value === "string" ? parseNumber(issue.value, issue.schema) : undefined;
			return parsed === undefined ? undefined : { type: "set", value: parsed };
		}
		case "boolFromString": {
			const normalized = typeof issue.value === "string" ? issue.value.trim().toLowerCase() : undefined;
			if (normalized === "true") return { type: "set", value: true };
			if (normalized === "false") return { type: "set", value: false };
			return undefined;
		}
		case "enumCaseNormalize": {
			const enumValue =
				typeof issue.value === "string" ? findNormalizedEnumValue(issue.schema, issue.value) : undefined;
			return enumValue === undefined ? undefined : { type: "set", value: enumValue };
		}
		case "singleElementUnwrap":
			return Array.isArray(issue.value) && issue.value.length === 1
				? { type: "set", value: issue.value[0] }
				: undefined;
		case "stringifiedNumberInArray": {
			const coerced = coerceStringifiedNumberArray(issue.value, issue.schema);
			return coerced === undefined ? undefined : { type: "set", value: coerced };
		}
		case "nullOptionalDrop":
			return !issue.required && issue.value === null ? { type: "delete" } : undefined;
		case "nullRequiredBounce":
			return undefined;
		case "bashCommandArgvJoin":
			return Array.isArray(issue.value) && issue.value.every((item) => typeof item === "string")
				? { type: "set", value: issue.value.join(" ") }
				: undefined;
		case "bashCommandUnwrap": {
			const command = unwrapBashCommand(issue.value);
			return command === undefined ? undefined : { type: "set", value: command };
		}
	}
}

function applyTransform(
	candidate: Record<string, unknown>,
	issue: ToolRepairIssue,
	mode: ToolRepairModeName,
): Record<string, unknown> | undefined {
	const transform = transformValue(issue, mode);
	if (!transform || (transform.type === "set" && transform.value === undefined)) return undefined;
	const path = issue.path;
	if (!path.length) return transform.type === "set" ? asRecord(transform.value) : undefined;
	const parent = getValueAtPath(candidate, path.slice(0, -1));
	const key = path[path.length - 1];
	if (Array.isArray(parent)) {
		const index = arrayIndex(key);
		if (index === undefined) return undefined;
		if (transform.type === "delete") parent.splice(index, 1);
		else parent[index] = transform.value;
	} else if (isRecord(parent)) {
		if (transform.type === "delete") delete parent[key];
		else parent[key] = transform.value;
	} else return undefined;
	return candidate;
}

const PROPERTY_ALIAS_GROUPS: readonly (readonly string[])[] = [
	["replacementContent", "newText", "replacement_content", "new_text"],
	["targetContent", "targetText", "oldText", "target_content", "target_text", "old_text"],
	["startLine", "start_line"],
	["endLine", "end_line"],
	["path", "file_path", "filePath", "filename", "file"],
	["edits", "changes", "replacements"],
];

function collectSchemaProperties(schema: JsonSchemaObject): Record<string, JsonSchemaObject> {
	const properties: Record<string, JsonSchemaObject> = {};
	if (schema.properties) {
		for (const [key, prop] of Object.entries(schema.properties)) {
			if (isRecord(prop)) properties[key] = prop;
		}
	}
	for (const sub of [schema.allOf, schema.anyOf, schema.oneOf]) {
		if (Array.isArray(sub)) {
			for (const item of sub) {
				if (isRecord(item)) {
					Object.assign(properties, collectSchemaProperties(item));
				}
			}
		}
	}
	return properties;
}

function findAliasCanonicalKey(key: string, schemaKeys: Set<string>): string | undefined {
	for (const group of PROPERTY_ALIAS_GROUPS) {
		if (group.includes(key)) {
			for (const targetKey of group) {
				if (targetKey !== key && schemaKeys.has(targetKey)) {
					return targetKey;
				}
			}
		}
	}
	return undefined;
}

function normalizePropertyCaseAtPath(
	value: unknown,
	schema: JsonSchemaObject,
	path: readonly string[],
	repairs: AppliedToolRepair[],
): void {
	if (Array.isArray(value)) {
		if (!isRecord(schema.items)) return;
		for (let index = 0; index < value.length; index++) {
			normalizePropertyCaseAtPath(value[index], schema.items, [...path, String(index)], repairs);
		}
		return;
	}
	if (!isRecord(value)) return;

	const schemaProps = collectSchemaProperties(schema);
	const schemaKeys = new Set(Object.keys(schemaProps));
	if (schemaKeys.size === 0) return;

	const canonicalByLower = new Map<string, string[]>();
	for (const key of schemaKeys) {
		const lower = key.toLowerCase();
		canonicalByLower.set(lower, [...(canonicalByLower.get(lower) ?? []), key]);
	}

	for (const key of Object.keys(value)) {
		if (key in schemaProps) continue;

		const lower = key.toLowerCase();
		const stripped = lower.replace(/_/g, "");
		const canonical = (canonicalByLower.get(lower) ?? [])[0] ?? (canonicalByLower.get(stripped) ?? [])[0];

		if (canonical && !(canonical in value)) {
			value[canonical] = value[key];
			delete value[key];
			repairs.push({ name: "propertyCaseNormalize", path: formatRepairPath([...path, canonical]) });
			continue;
		}

		const aliasCanonical = findAliasCanonicalKey(key, schemaKeys);
		if (aliasCanonical && !(aliasCanonical in value)) {
			value[aliasCanonical] = value[key];
			delete value[key];
			repairs.push({ name: "propertyAliasNormalize", path: formatRepairPath([...path, aliasCanonical]) });
		}
	}

	for (const [key, propertySchema] of Object.entries(schemaProps)) {
		if (!(key in value)) continue;
		normalizePropertyCaseAtPath(value[key], propertySchema, [...path, key], repairs);
	}
}

function normalizePropertyCase(args: Record<string, unknown>, schema: Tool["parameters"]): AppliedToolRepair[] {
	if (!isRecord(args) || !isRecord(schema)) return [];
	const repairs: AppliedToolRepair[] = [];
	normalizePropertyCaseAtPath(args, schema, [], repairs);
	return repairs;
}

function normalizeValidationErrors(errors: TLocalizedValidationError[]): TLocalizedValidationError[] {
	// TypeBox reports a false-schema child and an additionalProperties parent for
	// the same rejection. Keep the actionable parent, without hiding independent
	// false schemas or errors from another schema branch at the same instance path.
	const coveredFalseSchemas = new Set<string>();
	for (const error of errors) {
		if (error.keyword !== "additionalProperties") continue;
		for (const property of error.params.additionalProperties) {
			coveredFalseSchemas.add(
				JSON.stringify([`${error.schemaPath}/additionalProperties`, `${error.instancePath}/${property}`]),
			);
		}
	}
	return errors.filter(
		(error) =>
			error.keyword !== "boolean" ||
			!coveredFalseSchemas.has(JSON.stringify([error.schemaPath, error.instancePath])),
	);
}

/** Analyze the original arguments once, even when the caller has disabled repairs. */
export function repairToolArguments(
	toolName: string,
	schema: Tool["parameters"],
	args: Record<string, unknown>,
	options?: RepairToolArgumentsOptions,
) {
	const validator = getValidator(schema);
	const whole = options?.wholeValidator ?? validator;
	function inspect(value: Record<string, unknown>) {
		const errors = normalizeValidationErrors([...validator.Errors(value)]);
		return { errors, issues: analyzeToolArgumentErrors(toolName, schema, value, errors) };
	}
	const initial = inspect(args);
	const failure = {
		validationErrors: initial.errors,
		modes: initial.issues.flatMap((issue) => issue.modes),
		repaired: undefined,
	};
	if (options?.repairEnabled === false) return failure;
	let candidate = structuredClone(args);
	const repairs: AppliedToolRepair[] = [];
	let issues = initial.issues;
	function success() {
		const repaired: ToolRepairResult = {
			args: candidate,
			repairs,
			repairsApplied: repairs.map((repair) => repair.name),
		};
		return { ...failure, repaired };
	}
	function reanalyze(): boolean {
		try {
			const current = inspect(candidate);
			issues = current.issues;
			return current.errors.length > 0;
		} catch {
			return false;
		}
	}
	for (let pass = 0; pass < MAX_REPAIR_PASSES; pass++) {
		options?.onPass?.(pass);
		const caseRepairs = normalizePropertyCase(candidate, schema);
		if (caseRepairs.length > 0) {
			repairs.push(...caseRepairs);
			if (whole.Check(candidate)) return success();
			if (!reanalyze()) return failure;
		}

		let transformed = false;
		for (const issue of issues) {
			if (issue.modes.includes("nullRequiredBounce")) continue;
			// An earlier repair may have replaced a parent. Always read from the working clone.
			const currentIssue = { ...issue, value: getValueAtPath(candidate, issue.path) };
			for (const mode of currentIssue.modes) {
				const nextCandidate = applyTransform(candidate, currentIssue, mode);
				if (!nextCandidate) continue;
				candidate = nextCandidate;
				repairs.push({ name: mode, path: currentIssue.pathText });
				transformed = true;
				break;
			}
		}

		if (whole.Check(candidate)) return success();
		if (!transformed || pass + 1 === MAX_REPAIR_PASSES || !reanalyze()) return failure;
	}

	return failure;
}
