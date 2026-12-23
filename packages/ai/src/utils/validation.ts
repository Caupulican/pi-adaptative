import type { TLocalizedValidationError } from "typebox/error";
import type { Tool, ToolCall } from "../types.ts";
import { getValueAtPath, parseInstancePath, schemaAlternatives } from "./tool-repair/analyzer.ts";
import {
	formatToolRepairNote,
	type ToolRepairFailureModeName,
	type ToolRepairModeName,
} from "./tool-repair/registry.ts";
import { repairToolArguments } from "./tool-repair/repairer.ts";
import { formatValidationPath, instancePathBase } from "./validation-path.ts";
import { getValidator } from "./validator-cache.ts";
import { asRecord, isRecord } from "./value-guards.ts";

const EXPECTED_FRAGMENT_MAX_LENGTH = 320;
const RECEIVED_VALUE_MAX_LENGTH = 200;
const MINIMAL_EXAMPLE_MAX_STRING_LENGTH = 64;
const MINIMAL_EXAMPLE_MAX_ARRAY_ITEMS = 8;
const MISSING_VALUE = Symbol("missing");

export type ToolArgumentValidationOutcome = "clean" | "repaired" | "bounced";
export type ToolArgumentTeachState = "none" | "note" | "rule";
export type ToolArgumentExecutionOutcome = "not_run" | "succeeded" | "failed";

export interface ToolArgumentFailureShapeEntry {
	path: string;
	expectedType: string;
	receivedType: string;
	keyword?: string;
	/** Validator constraint message plus received measure for well-typed values; absent for type mismatches. */
	constraint?: string;
}

/** Keywords whose failure the expected/received types describe completely. */
const TYPE_LEVEL_KEYWORDS: ReadonlySet<string> = new Set([
	"type",
	"anyOf",
	"oneOf",
	"required",
	"additionalProperties",
	"enum",
	"const",
]);

/** Pairs a non-type constraint message with the received length/count/value so the model can act on it. */
function constraintDescription(error: TLocalizedValidationError, value: unknown): string | undefined {
	if (TYPE_LEVEL_KEYWORDS.has(error.keyword)) return undefined;
	const received =
		typeof value === "string"
			? `received ${value.length} characters`
			: Array.isArray(value)
				? `received ${value.length} items`
				: typeof value === "number"
					? `received ${value}`
					: undefined;
	const message = error.message.trim();
	if (!message) return received;
	return received ? `${message} (${received})` : message;
}

export interface ToolArgumentValidationTelemetryEvent {
	outcome: ToolArgumentValidationOutcome;
	provider?: string;
	model?: string;
	tool: string;
	source?: ToolCall["source"];
	failureModes: ToolRepairFailureModeName[];
	repairsApplied: ToolRepairModeName[];
	failureShape?: ToolArgumentFailureShapeEntry[];
	errorKeywords?: string[];
	taught: ToolArgumentTeachState;
	executionOutcome: ToolArgumentExecutionOutcome;
}

export interface ToolArgumentValidationOptions {
	model?: string;
	provider?: string;
	telemetry?: (event: ToolArgumentValidationTelemetryEvent) => void;
	/** Internal emergency diagnostic kill; user settings do not disable deterministic repair. */
	repairEnabled?: boolean;
}

export class ToolArgumentValidationError extends Error {
	public readonly toolName: string;
	public readonly signature: string;
	declare public readonly enrichment: string;

	constructor(message: string, options: { toolName: string; signature: string; enrichment: string | (() => string) }) {
		super(message);
		this.name = "ToolArgumentValidationError";
		this.toolName = options.toolName;
		this.signature = options.signature;
		const { enrichment } = options;
		let rendered: string | undefined;
		Object.defineProperty(this, "enrichment", {
			enumerable: true,
			configurable: true,
			...(typeof enrichment === "string"
				? { value: enrichment, writable: true }
				: { get: () => (rendered ??= enrichment()) }),
		});
	}
}

function emitToolArgumentValidationTelemetry(
	options: ToolArgumentValidationOptions | undefined,
	event: Omit<ToolArgumentValidationTelemetryEvent, "model" | "provider" | "taught" | "executionOutcome">,
): void {
	try {
		options?.telemetry?.({
			...event,
			model: options.model,
			provider: options.provider,
			taught: "none",
			executionOutcome: "not_run",
		});
	} catch {
		// Telemetry is observe-only; never fail validation because a sink failed.
	}
}

function uniqueRepairModes(modes: Iterable<ToolRepairModeName>): ToolRepairModeName[] {
	return [...new Set(modes)];
}

function uniqueFailureModes(modes: Iterable<ToolRepairModeName>): ToolRepairFailureModeName[] {
	const uniqueModes = uniqueRepairModes(modes);
	return uniqueModes.length > 0 ? uniqueModes : ["other"];
}

function truncateText(text: string, maxLength: number): string {
	return text.length <= maxLength ? text : `${text.slice(0, maxLength)}...[truncated]`;
}

function formatCompactJson(value: unknown, maxLength: number): string {
	if (value === MISSING_VALUE) return "<missing>";
	if (value === undefined) return "undefined";
	return truncateText(JSON.stringify(value), maxLength);
}

function validationPathSegments(error: TLocalizedValidationError): string[] {
	const path = formatValidationPath(error);
	return path === "root" ? [] : path.split(".");
}

function schemaAtPath(schema: unknown, pathSegments: readonly string[]): unknown {
	let current: unknown = schema;
	for (const segment of pathSegments) {
		const record = asRecord(current);
		if (!record) return current;

		const properties = asRecord(record.properties);
		if (properties && segment in properties) {
			current = properties[segment];
			continue;
		}

		if (record.items !== undefined) {
			current = record.items;
			continue;
		}

		// Merge matching property schemas across union alternatives so literal aggregation sees all options.
		const alternatives = schemaAlternatives(record);
		if (alternatives.length > 0) {
			const resolved = dedupeSchemas(
				alternatives
					.map((alternative) => asRecord(asRecord(alternative)?.properties)?.[segment])
					.filter((property) => property !== undefined),
			);
			if (resolved.length === 0) return current;
			current = resolved.length === 1 ? resolved[0] : { anyOf: resolved };
			continue;
		}

		return current;
	}
	return current;
}

function schemaAtPointer(schema: unknown, pointer: string): unknown {
	return getValueAtPath(schema, parseInstancePath(pointer.slice(1)), MISSING_VALUE);
}

function schemaAtValidationError(schema: unknown, error: TLocalizedValidationError): unknown {
	const pointer = error.schemaPath;
	const target = pointer.startsWith("#/") ? schemaAtPointer(schema, pointer) : MISSING_VALUE;
	// Fall back to instance-path walk when the pointer resolves to a non-schema value (e.g. an `anyOf` array).
	return asRecord(target) ?? schemaAtPath(schema, validationPathSegments(error));
}

function receivedTypeOf(value: unknown): string {
	if (value === MISSING_VALUE) return "missing";
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

/** Joins literal/enum values for display, without the "literal"/"one of" wrapper. */
function formatAllowedValueList(values: unknown[]): string {
	return values.map((value) => formatCompactJson(value, RECEIVED_VALUE_MAX_LENGTH)).join(", ");
}

/** The "expected type" label for a schema known to allow only specific literal values. */
function formatAllowedValuesTypeLabel(values: unknown[]): string {
	const allowed = formatAllowedValueList(values);
	return values.length === 1 ? `literal ${allowed}` : `one of ${allowed}`;
}

function expectedTypeOf(schema: unknown): string {
	const record = asRecord(schema);
	if (!record) return "unknown";
	const values = literalValues(record);
	if (values?.length) return formatAllowedValuesTypeLabel(values);
	if (Array.isArray(record.type)) return record.type.filter((type) => typeof type === "string").join("|") || "unknown";
	if (typeof record.type === "string") return record.type;
	if (record.properties !== undefined) return "object";
	if (record.items !== undefined) return "array";
	const alternatives = schemaAlternatives(record);
	if (alternatives.length > 0) {
		const types = [...new Set(alternatives.map(expectedTypeOf).filter((type) => type !== "unknown"))];
		if (types.length === 1) return types[0];
	}
	return "unknown";
}

/** Same label as `expectedTypeOf`, but sourced directly from a schema fragment with no validator error. */
function expectedTypeFromSchema(schema: unknown): string {
	const values = literalValues(schema);
	return values?.length ? formatAllowedValuesTypeLabel(values) : expectedTypeOf(schema);
}

/** Resolves the object/branch schema named by a `required` error's `schemaPath` JSON pointer. */
function requiredObjectSchema(schema: unknown, error: TLocalizedValidationError): Record<string, unknown> | undefined {
	const pointer = error.schemaPath;
	if (pointer === "#" || !pointer.startsWith("#/")) return asRecord(schema);
	const target = schemaAtPointer(schema, pointer);
	return asRecord(target === MISSING_VALUE ? schema : target);
}

/** The property names a `required` validation error is missing, in schema-declared order. */
function requiredMissingProperties(error: TLocalizedValidationError): string[] {
	if (error.keyword !== "required") return [];
	const requiredProperties = asRecord(error.params)?.requiredProperties;
	return Array.isArray(requiredProperties)
		? requiredProperties.filter((name): name is string => typeof name === "string")
		: [];
}

function dedupeSchemas(schemas: readonly unknown[]): unknown[] {
	const seen = new Set<string>();
	const result: unknown[] = [];
	for (const schema of schemas) {
		const key = JSON.stringify(schema);
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(schema);
	}
	return result;
}

/** Expands `required` errors to per-property entries, combining union-branch schemas for the same path. */
function requiredFailureEntries(
	errors: readonly TLocalizedValidationError[],
	schema: unknown,
): Array<{ path: string; schema: unknown }> {
	const order: string[] = [];
	const schemasByPath = new Map<string, unknown[]>();
	for (const error of errors) {
		const missingProperties = requiredMissingProperties(error);
		if (missingProperties.length === 0) continue;
		const objectSchema = requiredObjectSchema(schema, error);
		const objectProperties = asRecord(objectSchema?.properties);
		const basePath = instancePathBase(error);
		for (const property of missingProperties) {
			const path = basePath ? `${basePath}.${property}` : property;
			let schemas = schemasByPath.get(path);
			if (!schemas) {
				schemas = [];
				schemasByPath.set(path, schemas);
				order.push(path);
			}
			const propertySchema = objectProperties?.[property];
			if (propertySchema !== undefined) schemas.push(propertySchema);
		}
	}
	return order.map((path) => {
		const schemas = schemasByPath.get(path) ?? [];
		return { path, schema: schemas.length <= 1 ? schemas[0] : { anyOf: dedupeSchemas(schemas) } };
	});
}

/** Human-readable guidance for a missing required property, resolved from its own schema. */
function requiredGuidance(schema: unknown): string {
	const values = literalValues(schema);
	if (values?.length) {
		const allowed = formatAllowedValueList(values);
		return values.length === 1 ? `required, must equal ${allowed}` : `required, one of ${allowed}`;
	}
	const expectedType = expectedTypeOf(schema);
	return expectedType === "unknown" ? "required" : `required, expected ${expectedType}`;
}

/** Appends `entry` unless an identical (path, expectedType, receivedType, keyword) tuple was already pushed. */
function pushUniqueFailureShapeEntry(
	shape: ToolArgumentFailureShapeEntry[],
	seen: Set<string>,
	entry: ToolArgumentFailureShapeEntry,
): void {
	const key = `${entry.path}\0${entry.expectedType}\0${entry.receivedType}\0${entry.keyword}`;
	if (seen.has(key)) return;
	seen.add(key);
	shape.push(entry);
}

function formatFailureShape(
	errors: readonly TLocalizedValidationError[],
	args: unknown,
	schema: unknown,
): ToolArgumentFailureShapeEntry[] {
	const seen = new Set<string>();
	const shape: ToolArgumentFailureShapeEntry[] = [];
	for (const { path, schema: propertySchema } of requiredFailureEntries(errors, schema)) {
		const pathSegments = path.split(".");
		pushUniqueFailureShapeEntry(shape, seen, {
			path,
			expectedType: expectedTypeFromSchema(propertySchema),
			receivedType: receivedTypeOf(getValueAtPath(args, pathSegments, MISSING_VALUE)),
			keyword: "required",
		});
	}
	for (const error of errors) {
		if (error.keyword === "required") continue;
		const path = formatValidationPath(error);
		const pathSegments = path === "root" ? [] : path.split(".");
		const expectedSchema = schemaAtValidationError(schema, error);
		const value = getValueAtPath(args, pathSegments, MISSING_VALUE);
		const constraint = constraintDescription(error, value);
		pushUniqueFailureShapeEntry(shape, seen, {
			path,
			expectedType:
				error.keyword === "additionalProperties" ? "forbidden" : expectedFailureType(error, expectedSchema),
			receivedType: receivedTypeOf(value),
			keyword: error.keyword,
			...(constraint ? { constraint } : {}),
		});
	}
	return shape;
}

function errorKeywords(errors: readonly TLocalizedValidationError[]): string[] {
	return [...new Set(errors.map((error) => error.keyword))].sort();
}

function literalValues(schema: unknown, depth = 0): unknown[] | undefined {
	if (depth > 8) return undefined;
	const record = asRecord(schema);
	if (!record) return undefined;
	if (Array.isArray(record.enum)) return record.enum;
	if (record.const !== undefined) return [record.const];
	const alternatives = schemaAlternatives(record);
	if (alternatives.length > 0) {
		const values: unknown[] = [];
		for (const option of alternatives) {
			const branchValues = literalValues(option, depth + 1);
			if (!branchValues || branchValues.length === 0) return undefined;
			values.push(...branchValues);
		}
		return dedupeSchemas(values);
	}
	return undefined;
}

/** Returns the unique union branch matching a literal discriminator or unique argument key, if any. */
export function selectUnionBranch(schema: unknown, args: unknown): Record<string, unknown> | undefined {
	const root = asRecord(schema);
	const record = asRecord(args);
	if (!root || !record) return undefined;
	const discriminators = unionDiscriminators(root);
	if (discriminators && discriminators.length > 0) {
		for (const { key, alternatives } of discriminators) {
			const matches = alternatives.filter((alternative) => alternative.value === record[key]);
			if (matches.length === 1) return matches[0]?.schema;
		}
		return undefined;
	}

	const alternatives = schemaAlternatives(root).filter(isRecord);
	if (alternatives.length >= 2) {
		const argKeys = Object.keys(record);
		const candidates = alternatives.map((alt) => {
			const properties = asRecord(alt.properties) ?? {};
			const altPropKeys = Object.keys(properties);
			const uniqueToThisBranch = altPropKeys.filter((k) =>
				alternatives.some((other) => other !== alt && !asRecord(other.properties)?.[k]),
			);
			const matchedUnique = uniqueToThisBranch.filter((k) => argKeys.includes(k));
			const forbiddenMatched = argKeys.filter(
				(k) => alt.additionalProperties === false && properties[k] === undefined,
			);
			return {
				alt,
				score: matchedUnique.length,
				hasForbidden: forbiddenMatched.length > 0,
			};
		});

		const viable = candidates.filter((c) => c.score > 0 && !c.hasForbidden);
		if (viable.length === 1 && viable[0]) {
			return viable[0].alt;
		}
		const sorted = candidates.filter((c) => c.score > 0).sort((a, b) => b.score - a.score);
		if (sorted.length > 0 && sorted[0] && (sorted.length === 1 || sorted[0].score > (sorted[1]?.score ?? 0))) {
			return sorted[0].alt;
		}
	}

	return undefined;
}

interface UnionDiscriminator {
	key: string;
	/** Every alternative paired with the literal it declares for `key`, in schema order. */
	alternatives: Array<{ value: unknown; schema: Record<string, unknown> }>;
}

/** Properties pinned to a single literal across every branch of an object union. */
function unionDiscriminators(schema: Record<string, unknown>): UnionDiscriminator[] | undefined {
	const alternatives = schemaAlternatives(schema);
	if (alternatives.length < 2 || !alternatives.every(isRecord)) return undefined;
	const literalKeys = alternatives.map((alternative) => {
		const properties = asRecord(alternative.properties);
		const keys = new Map<string, unknown>();
		for (const [key, property] of Object.entries(properties ?? {})) {
			const values = literalValues(property);
			if (values && values.length === 1) keys.set(key, values[0]);
		}
		return keys;
	});
	const shared = [...(literalKeys[0]?.keys() ?? [])].filter((key) => literalKeys.every((keys) => keys.has(key)));
	return shared.map((key) => ({
		key,
		alternatives: alternatives.map((alternative, index) => ({
			value: literalKeys[index]?.get(key),
			schema: alternative,
		})),
	}));
}

/** Rewrites union failures to report the failed decision (non-object, missing/bad discriminator) instead of per-branch noise. */
function isSameOrNestedInstancePath(childPath: string, unionPath: string): boolean {
	return unionPath === "" || childPath === unionPath || childPath.startsWith(`${unionPath}/`);
}

function consolidateUnionErrors(
	errors: readonly TLocalizedValidationError[],
	schema: unknown,
	args: unknown,
): TLocalizedValidationError[] {
	const unions = errors.filter((error) => error.keyword === "anyOf" || error.keyword === "oneOf");
	if (unions.length === 0) return [...errors];
	const rewrite = new Map<TLocalizedValidationError, TLocalizedValidationError[]>();
	for (const union of unions) {
		const branchPrefix = `${union.schemaPath}/${union.keyword}/`;
		const children = errors.filter(
			(error) =>
				error.schemaPath.startsWith(branchPrefix) &&
				isSameOrNestedInstancePath(error.instancePath, union.instancePath),
		);
		if (children.length === 0) continue;
		const unionSchema = asRecord(union.schemaPath === "#" ? schema : schemaAtPointer(schema, union.schemaPath));
		const scalarLiterals = unionSchema ? literalValues(unionSchema) : undefined;
		if (scalarLiterals?.length) {
			for (const child of children) {
				if (child.instancePath === union.instancePath) rewrite.set(child, []);
			}
			rewrite.set(union, [
				{
					...union,
					keyword: scalarLiterals.length === 1 ? "const" : "enum",
					params:
						scalarLiterals.length === 1 ? { allowedValue: scalarLiterals[0] } : { allowedValues: scalarLiterals },
					message:
						scalarLiterals.length === 1
							? `must equal ${formatAllowedValueList(scalarLiterals)}`
							: `must be one of ${formatAllowedValueList(scalarLiterals)}`,
				} as TLocalizedValidationError,
			]);
			continue;
		}
		const pathSegments = instancePathBase(union) ? instancePathBase(union).split(".") : [];
		const received = asRecord(getValueAtPath(args, pathSegments, MISSING_VALUE));
		if (!received) {
			for (const child of children) {
				if (child.instancePath === union.instancePath && child.keyword === "type") rewrite.set(child, []);
			}
			continue;
		}
		rewrite.set(union, []);
		const discriminator = unionSchema ? unionDiscriminators(unionSchema)?.[0] : undefined;
		if (!discriminator) continue;
		if (!(discriminator.key in received)) {
			for (const child of children) {
				const narrowed =
					child.keyword === "required" && requiredMissingProperties(child).includes(discriminator.key)
						? [{ ...child, params: { requiredProperties: [discriminator.key] } } as TLocalizedValidationError]
						: [];
				rewrite.set(child, narrowed);
			}
			continue;
		}
		const keyPath = `${union.instancePath}/${discriminator.key}`;
		const literalErrors = children.filter(
			(child) => child.instancePath === keyPath && (child.keyword === "const" || child.keyword === "enum"),
		);
		const first = literalErrors[0];
		if (!first) continue;
		const allowedValues = dedupeSchemas(discriminator.alternatives.map((alternative) => alternative.value));
		for (const child of children) rewrite.set(child, []);
		rewrite.set(first, [
			{
				...first,
				keyword: "enum",
				schemaPath: `${union.schemaPath}/${union.keyword}`,
				params: { allowedValues },
				message: `must be one of ${formatAllowedValueList(allowedValues)}`,
			} as TLocalizedValidationError,
		]);
	}
	return errors.flatMap((error) => rewrite.get(error) ?? [error]);
}

function compactSchemaFragment(schema: unknown): Record<string, unknown> {
	const record = asRecord(schema);
	if (!record) return {};

	const fragment: Record<string, unknown> = {};
	const values = literalValues(record);
	if (values) {
		fragment.enum = values;
		return fragment;
	}
	const alternatives = schemaAlternatives(record);
	if (alternatives.length > 0) {
		// Present the first branch deterministically, matching `minimalExample`.
		return compactSchemaFragment(alternatives[0]);
	}

	for (const key of ["type", "required", "minimum", "maximum", "minLength", "maxLength", "format"] as const) {
		if (record[key] !== undefined) fragment[key] = record[key];
	}

	const properties = asRecord(record.properties);
	if (properties) fragment.properties = Object.keys(properties);
	if (record.items !== undefined) fragment.items = compactSchemaFragment(record.items);
	return fragment;
}

function minimalExample(schema: unknown): unknown {
	const record = asRecord(schema);
	if (!record) return undefined;
	if (record.default !== undefined) return record.default;
	const values = literalValues(record);
	if (values?.length) return values[0];
	const alternatives = schemaAlternatives(record);
	if (alternatives.length > 0) return minimalExample(alternatives[0]);

	const type = Array.isArray(record.type) ? record.type[0] : record.type;
	switch (type) {
		case "string": {
			const minimumLength = typeof record.minLength === "number" && record.minLength > 0 ? record.minLength : 0;
			return minimumLength <= MINIMAL_EXAMPLE_MAX_STRING_LENGTH ? "x".repeat(minimumLength) : undefined;
		}
		case "number":
			return typeof record.minimum === "number" ? record.minimum : 0;
		case "integer":
			return typeof record.minimum === "number" ? Math.ceil(record.minimum) : 0;
		case "boolean":
			return true;
		case "array": {
			const minimumItems = typeof record.minItems === "number" && record.minItems > 0 ? record.minItems : 0;
			if (minimumItems > MINIMAL_EXAMPLE_MAX_ARRAY_ITEMS) return undefined;
			if (minimumItems === 0) return [];
			const item = minimalExample(record.items);
			return item === undefined ? undefined : Array.from({ length: minimumItems }, () => item);
		}
		case "object": {
			const properties = asRecord(record.properties) ?? {};
			const required = Array.isArray(record.required)
				? record.required.filter((key) => typeof key === "string")
				: [];
			const example: Record<string, unknown> = {};
			for (const key of required) {
				const value = minimalExample(properties[key]);
				if (value === undefined) return undefined;
				example[key] = value;
			}
			return example;
		}
		case "null":
			return null;
		default:
			return undefined;
	}
}

function valuesFromValidationError(error: TLocalizedValidationError, schema: unknown): unknown[] | undefined {
	const params = asRecord(error.params);
	if (params?.allowedValue !== undefined) return [params.allowedValue];
	if (Array.isArray(params?.allowedValues)) return params.allowedValues;
	return literalValues(schema);
}

function expectedFailureType(error: TLocalizedValidationError, schema: unknown): string {
	const values = valuesFromValidationError(error, schema);
	return values?.length ? formatAllowedValuesTypeLabel(values) : expectedTypeOf(schema);
}

function validationGuidance(error: TLocalizedValidationError, schema: unknown): string {
	const values = valuesFromValidationError(error, schema);
	if (values?.length) {
		const allowed = formatAllowedValueList(values);
		return `${values.length === 1 ? `must equal ${allowed}` : `must be one of ${allowed}`}; Allowed values: ${allowed}`;
	}
	const expectedType = expectedTypeOf(schema);
	if (
		expectedType !== "unknown" &&
		(error.keyword === "type" || error.keyword === "anyOf" || error.keyword === "oneOf")
	) {
		return `expected ${expectedType}`;
	}
	return error.message;
}

function formatFailureLine(
	path: string,
	pathSegments: readonly string[],
	guidance: string,
	args: unknown,
	expectedSchema: unknown,
	includeDescriptionNote = false,
): string {
	const expectedFragment = formatCompactJson(compactSchemaFragment(expectedSchema), EXPECTED_FRAGMENT_MAX_LENGTH);
	const example = minimalExample(expectedSchema);
	const received = formatCompactJson(getValueAtPath(args, pathSegments, MISSING_VALUE), RECEIVED_VALUE_MAX_LENGTH);
	const desc = includeDescriptionNote ? asRecord(expectedSchema)?.description : undefined;
	const noteText =
		typeof desc === "string" && desc.trim().length > 0
			? `; Note: ${truncateText(desc.replace(/\s+/g, " ").trim(), 160)}`
			: "";
	const exampleText =
		example === undefined ? "" : `; Example: ${formatCompactJson(example, RECEIVED_VALUE_MAX_LENGTH)}`;
	return `  - ${path}: ${guidance}${noteText}; Expected schema: ${expectedFragment}${exampleText}; Received: ${received}`;
}

function formatValidationErrors(errors: readonly TLocalizedValidationError[], args: unknown, schema: unknown): string {
	const lines: string[] = [];
	for (const { path, schema: propertySchema } of requiredFailureEntries(errors, schema)) {
		lines.push(formatFailureLine(path, path.split("."), requiredGuidance(propertySchema), args, propertySchema));
	}
	for (const error of errors) {
		if (error.keyword === "required") continue;
		const path = formatValidationPath(error);
		const pathSegments = validationPathSegments(error);
		const expectedSchema = schemaAtValidationError(schema, error);
		lines.push(
			formatFailureLine(
				path,
				pathSegments,
				validationGuidance(error, expectedSchema),
				args,
				expectedSchema,
				!TYPE_LEVEL_KEYWORDS.has(error.keyword),
			),
		);
	}
	return lines.join("\n") || "Unknown validation error";
}

function validationFailureSignature(errors: readonly TLocalizedValidationError[]): string {
	return JSON.stringify(
		errors.map((error) => ({
			path: formatValidationPath(error),
			keyword: error.keyword,
			message: error.message,
		})),
	);
}

/** Bounded schema guidance and validator-checked minimal example for rejected tool calls. */
export function formatToolValidationEnrichment(tool: Pick<Tool, "parameters">): string {
	const schema = `Full tool schema:\n${formatCompactJson(tool.parameters, 4000)}`;
	try {
		const example = minimalExample(tool.parameters);
		if (example !== undefined && getValidator(tool.parameters).Check(example)) {
			return `${schema}\nValid example:\n${formatCompactJson(example, 2000)}`;
		}
	} catch {
		// An unrenderable example must not replace the diagnostic for the rejected call.
	}
	return schema;
}

/** Finds a tool by name and validates the tool call arguments against its TypeBox schema. */
export function validateToolCall(
	tools: Tool[],
	toolCall: ToolCall,
	options?: ToolArgumentValidationOptions,
): Record<string, unknown> {
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		throw new Error(`Tool "${toolCall.name}" not found`);
	}
	return validateToolArguments(tool, toolCall, options);
}

/** Validate-first tool argument check; only invalid calls clone and run deterministic repairs. */
export function validateToolArguments(
	tool: Tool,
	toolCall: ToolCall,
	options?: ToolArgumentValidationOptions,
): Record<string, unknown> {
	const args = toolCall.arguments;
	const parameters = tool.parameters;
	const validator = getValidator(parameters);

	if (validator.Check(args)) {
		return args;
	}

	// Validate discriminated unions against the selected branch so errors and repairs match it.
	const branch = selectUnionBranch(parameters, args);
	const schema = branch ?? parameters;
	const { validationErrors, modes, repaired } = repairToolArguments(toolCall.name, schema, args, {
		repairEnabled: options?.repairEnabled,
		wholeValidator: validator,
	});
	const failureModes = uniqueFailureModes(modes);
	if (repaired) {
		const repairsApplied = uniqueRepairModes(repaired.repairsApplied);
		toolCall.repairNotes = repaired.repairs.map(
			(repair) =>
				`[harness] ${repair.name}: ${formatToolRepairNote(repair.name, repair.path)}; executed with repaired arguments.`,
		);
		emitToolArgumentValidationTelemetry(options, {
			outcome: "repaired",
			tool: toolCall.name,
			source: toolCall.source,
			failureModes,
			repairsApplied,
		});
		return repaired.args;
	}

	// Repairs inspect raw branch errors; outward messages and telemetry report consolidated union errors.
	const reportedErrors = consolidateUnionErrors(validationErrors, schema, toolCall.arguments);
	emitToolArgumentValidationTelemetry(options, {
		outcome: "bounced",
		tool: toolCall.name,
		source: toolCall.source,
		failureModes,
		repairsApplied: [],
		failureShape: formatFailureShape(reportedErrors, toolCall.arguments, schema),
		errorKeywords: errorKeywords(reportedErrors),
	});

	const errorMessage = `Validation failed for tool "${toolCall.name}":\n${formatValidationErrors(
		reportedErrors,
		toolCall.arguments,
		schema,
	)}\n\nReceived arguments:\n${truncateText(JSON.stringify(toolCall.arguments, null, 2), 2000)}`;

	throw new ToolArgumentValidationError(errorMessage, {
		toolName: toolCall.name,
		signature: validationFailureSignature(reportedErrors),
		enrichment: () => formatToolValidationEnrichment({ parameters }),
	});
}
