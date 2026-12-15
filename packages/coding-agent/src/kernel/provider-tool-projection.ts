import { isRecord, snapshotToolSchema, type Tool, type ToolActivationEvidence } from "@caupulican/pi-ai";
import type { TSchema } from "typebox";
import {
	PARENT_INPUT_WAKE_CUSTOM_TYPE,
	PROACTIVE_ANGLE_CUSTOM_TYPE,
	TASK_STEPS_CONTEXT_CUSTOM_TYPE,
} from "./session/parent-input-custom-types.ts";
import type { AgentMessage } from "./types.ts";

/**
 * Provider-only tool projection.
 *
 * Execution and validation retain the authoritative AgentTool and full TypeBox schema. Providers
 * receive the same names, required fields, alternatives, defaults, and validation constraints, but
 * not recursive schema annotations already available through deterministic validation teaching.
 * This is one request-boundary path for native and text tool protocols.
 */

/** Bound checkpoint metadata for unusually large tool catalogs. */
export function checkpointToolNames(names: readonly unknown[]): string[] {
	const unique = new Set<string>();
	// shortcut: cap checkpoint names at 1,024; revisit if larger tool catalogs are supported.
	for (const name of names.slice(0, 1_024)) {
		if (typeof name === "string" && name.length > 0 && name.length <= 128) unique.add(name);
	}
	return [...unique];
}

const IN_WAKE_CUSTOM_TYPES = new Set([
	PARENT_INPUT_WAKE_CUSTOM_TYPE,
	"pi_tool_failure_ledger",
	"context_visibility_projection",
	"memory_context",
	TASK_STEPS_CONTEXT_CUSTOM_TYPE,
	"active_pipeline_context",
	"parent-note-selection",
	"reflection_turn_cue",
]);

function isInWakeCustomMessage(message: Extract<AgentMessage, { role: "custom" }>): boolean {
	if (IN_WAKE_CUSTOM_TYPES.has(message.customType)) return true;
	const { details } = message;
	if (!isRecord(details)) return false;
	if (
		details.pointer === true ||
		details.superseding === true ||
		details.transientCleared === true ||
		details.requestOnly === true
	) {
		return true;
	}
	return isRecord(details.record) && typeof details.record.v === "number" && typeof details.record.k === "string";
}

/** Keep activation in transcript order even when the provider history is a pruned projection. */
export function* toolActivationHistory(
	messages: readonly AgentMessage[],
	excludeMessage?: (message: AgentMessage) => boolean,
): Iterable<ToolActivationEvidence> {
	let inProactiveAngleWake = false;
	for (const message of messages) {
		if (excludeMessage) {
			if ((message.role === "assistant" || message.role === "toolResult") && !excludeMessage(message)) {
				yield message;
			} else if (message.role === "compactionSummary" && isRecord(message.details)) {
				const names = message.details.activatedTools;
				if (Array.isArray(names)) yield* checkpointToolNames(names);
			}
			continue;
		}
		if (message.role === "custom") {
			if (message.customType === PROACTIVE_ANGLE_CUSTOM_TYPE) inProactiveAngleWake = true;
			else if (!isInWakeCustomMessage(message)) inProactiveAngleWake = false;
		} else if (message.role === "user") {
			inProactiveAngleWake = false;
		} else if (message.role === "assistant" || message.role === "toolResult") {
			if (!inProactiveAngleWake) yield message;
		} else if (message.role === "compactionSummary") {
			inProactiveAngleWake = false;
			if (isRecord(message.details)) {
				const names = message.details.activatedTools;
				if (Array.isArray(names)) yield* checkpointToolNames(names);
			}
		}
	}
}

const OMITTED_SCHEMA_ANNOTATIONS = new Set([
	"$comment",
	"deprecated",
	"description",
	"examples",
	"readOnly",
	"title",
	"writeOnly",
]);
const SCHEMA_MAP_KEYS = new Set([
	"$defs",
	"definitions",
	"dependentSchemas",
	"patternProperties",
	"properties",
	"dependencies",
]);
const SCHEMA_ARRAY_KEYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SCHEMA_SINGLE_KEYS = new Set([
	"additionalProperties",
	"contains",
	"else",
	"if",
	"items",
	"not",
	"propertyNames",
	"then",
	"unevaluatedItems",
	"unevaluatedProperties",
]);

function createProviderRecord(): Record<string, unknown> {
	// Null prototype preserves a legitimate schema property named "__proto__". Object.keys below
	// matches the JSON wire surface and never promotes TypeBox's non-enumerable ~kind/~optional data.
	return Object.create(null) as Record<string, unknown>;
}

function projectSchemaMap(value: unknown): unknown {
	if (!isRecord(value)) return value;
	const projected = createProviderRecord();
	for (const key of Object.keys(value)) {
		projected[key] = projectSchemaNode(value[key]);
	}
	return projected;
}

function isJsonPrimitive(value: unknown): value is string | number | boolean | null {
	return (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isFinite(value))
	);
}

function isBareLiteral(value: unknown): value is { const: string | number | boolean | null; type?: unknown } {
	return (
		isRecord(value) &&
		Object.hasOwn(value, "const") &&
		isJsonPrimitive(value.const) &&
		Object.keys(value).every((key) => key === "const" || key === "type")
	);
}

function compactLiteralUnion(projected: Record<string, unknown>): Record<string, unknown> {
	const branches = projected.anyOf;
	if (!Array.isArray(branches) || branches.length < 2 || Object.hasOwn(projected, "enum")) return projected;
	const values: Array<string | number | boolean | null> = [];
	const types: string[] = [];
	const identities = new Set<string>();
	for (const branch of branches) {
		if (!isBareLiteral(branch) || typeof branch.type !== "string") return projected;
		const identity = `${typeof branch.const}:${JSON.stringify(branch.const)}`;
		if (identities.has(identity)) return projected;
		identities.add(identity);
		values.push(branch.const);
		types.push(branch.type);
	}
	// Keep mixed-type or branch-constrained unions intact. A same-type primitive literal union is
	// validation-equivalent to type+enum and is supported by every provider already accepting enums.
	if (!types.every((type) => type === types[0])) return projected;

	const compacted = createProviderRecord();
	for (const key of Object.keys(projected)) {
		if (key !== "anyOf") compacted[key] = projected[key];
	}
	if (compacted.type === undefined) compacted.type = types[0];
	compacted.enum = values;
	return compacted;
}

function compactDiscriminatedUnion(projected: Record<string, unknown>): Record<string, unknown> {
	const branches = projected.anyOf;
	if (!Array.isArray(branches) || branches.length < 2 || !branches.every(isRecord)) return projected;
	const firstProperties = branches[0].properties;
	if (!isRecord(firstProperties)) return projected;
	for (const discriminator of Object.keys(firstProperties)) {
		const groups = new Map<string, { branch: Record<string, unknown>; values: unknown[] }>();
		let eligible = true;
		for (const branch of branches) {
			const properties = branch.properties;
			const literal = isRecord(properties) ? properties[discriminator] : undefined;
			if (!isRecord(properties) || !isBareLiteral(literal)) {
				eligible = false;
				break;
			}
			const { const: value, ...constraints } = literal;
			// Compare every other constraint exactly. Only anyOf permits folding overlapping
			// branches; oneOf's exclusive-match semantics must remain untouched.
			const shape = { ...branch, properties: { ...properties, [discriminator]: constraints } };
			const key = JSON.stringify(shape);
			const group = groups.get(key);
			if (group) group.values.push(value);
			else groups.set(key, { branch, values: [value] });
		}
		if (!eligible || groups.size === branches.length) continue;
		return {
			...projected,
			anyOf: [...groups.values()].map(({ branch, values }) => {
				if (values.length === 1) return branch;
				const properties = branch.properties as Record<string, Record<string, unknown>>;
				const { const: _value, ...constraints } = properties[discriminator];
				return {
					...branch,
					properties: { ...properties, [discriminator]: { ...constraints, enum: [...new Set(values)] } },
				};
			}),
		};
	}
	return projected;
}

function compactRedundantEnumConstraints(projected: Record<string, unknown>): Record<string, unknown> {
	const values = projected.enum;
	if (!Array.isArray(values) || values.length === 0 || !values.every(isJsonPrimitive)) return projected;
	// `type` is never dropped here even though every enum value satisfies it: providers whose
	// function-declaration schema requires `type` per property (e.g. Google's OpenAPI subset)
	// reject the entire tool list with a 400 if it is missing. minLength/maxLength stay safe to
	// drop because they constrain the value's shape, not its provider-required schema kind.
	if (values.every((value): value is string => typeof value === "string")) {
		const minLength = projected.minLength;
		if (typeof minLength === "number" && values.every((value) => value.length >= minLength)) {
			delete projected.minLength;
		}
		const maxLength = projected.maxLength;
		if (typeof maxLength === "number" && values.every((value) => value.length <= maxLength)) {
			delete projected.maxLength;
		}
	}
	return projected;
}

function projectSchemaNode(value: unknown): unknown {
	if (!isRecord(value)) return value;
	const projected = createProviderRecord();
	for (const key of Object.keys(value)) {
		if (OMITTED_SCHEMA_ANNOTATIONS.has(key)) continue;
		const child = value[key];
		if (SCHEMA_MAP_KEYS.has(key)) {
			projected[key] = projectSchemaMap(child);
			continue;
		}
		if (SCHEMA_ARRAY_KEYS.has(key)) {
			projected[key] = Array.isArray(child) ? child.map(projectSchemaNode) : child;
			continue;
		}
		if (SCHEMA_SINGLE_KEYS.has(key)) {
			projected[key] = Array.isArray(child) ? child.map(projectSchemaNode) : projectSchemaNode(child);
			continue;
		}
		projected[key] = child;
	}
	// Some providers require an explicit object kind even when every union branch already
	// guarantees it. Retain the alternatives verbatim; never narrow mixed or untyped branches.
	if (
		projected.type === undefined &&
		Array.isArray(projected.anyOf) &&
		projected.anyOf.length > 0 &&
		projected.anyOf.every((branch) => isRecord(branch) && branch.type === "object")
	) {
		projected.type = "object";
	}
	return compactRedundantEnumConstraints(compactDiscriminatedUnion(compactLiteralUnion(projected)));
}

interface UnionBranch {
	/** Discriminator literals for this branch; empty when the union has no literal discriminator. */
	values: string[];
	properties: Record<string, unknown>;
	required: string[];
}

function branchDiscriminatorValues(properties: Record<string, unknown>, key: string): string[] | undefined {
	const literal = properties[key];
	// Flattening emits only type and enum. A sibling constraint must stay on the property.
	if (!isRecord(literal) || literal.type !== "string" || Object.keys(literal).length !== 2) return undefined;
	if (typeof literal.const === "string") return [literal.const];
	if (Array.isArray(literal.enum) && literal.enum.every((value) => typeof value === "string")) {
		return literal.enum as string[];
	}
	return undefined;
}

function branchRequired(branch: Record<string, unknown>): string[] {
	return Array.isArray(branch.required)
		? branch.required.filter((name): name is string => typeof name === "string")
		: [];
}

/** Only a required string-literal key can identify every accepted argument set. */
function readObjectUnion(
	value: readonly unknown[],
	parentRequired: readonly string[],
): { discriminator?: string; branches: UnionBranch[] } | undefined {
	if (value.length < 2) return undefined;
	const branches: UnionBranch[] = [];
	for (const branch of value) {
		if (!isRecord(branch) || branch.type !== "object" || !isRecord(branch.properties)) return undefined;
		branches.push({ values: [], properties: branch.properties, required: branchRequired(branch) });
	}
	for (const discriminator of Object.keys(branches[0]!.properties)) {
		if (
			!parentRequired.includes(discriminator) &&
			!branches.every((branch) => branch.required.includes(discriminator))
		)
			continue;
		const values = branches.map((branch) => branchDiscriminatorValues(branch.properties, discriminator));
		if (!values.every((items) => items !== undefined)) continue;
		for (const [index, branch] of branches.entries()) branch.values = values[index]!;
		return { discriminator, branches };
	}
	return { branches };
}

/**
 * Providers that speak the OpenAI function-calling dialect expect one flat object schema per
 * function. A root-level `anyOf` of object branches is read by some models as separate functions
 * (`task_steps` × `set`) or answered with empty arguments (`write`), which surfaces as invented
 * tool names and repeated validation bounces. The wire schema therefore becomes one object: a
 * literal discriminator carries every action as an enum, every branch property is merged
 * (differing shapes become a property-level anyOf), and only properties required by every branch
 * stay required. Per-branch requirements travel in the description; validation keeps the union.
 */
function flattenRootObjectUnion(projected: Record<string, unknown>): {
	schema: Record<string, unknown>;
	guidance?: string;
} {
	if (!Array.isArray(projected.anyOf)) return { schema: projected };
	const parentRequired = branchRequired(projected);
	const read = readObjectUnion(projected.anyOf, parentRequired);
	if (!read) return { schema: projected };
	const { discriminator } = read;
	const parentProperties = isRecord(projected.properties) ? projected.properties : undefined;
	const commonRequired = parentRequired.filter((key) => key !== discriminator);
	const commonOptional = Object.keys(parentProperties ?? {}).filter(
		(key) => key !== discriminator && !parentRequired.includes(key),
	);
	const commonArguments = [
		...(commonRequired.length > 0 ? [`requires ${commonRequired.join(", ")}`] : []),
		...(commonOptional.length > 0 ? [`accepts ${commonOptional.join(", ")}`] : []),
	];
	const values: string[] = [];
	const shapes = new Map<string, { schemas: unknown[]; identities: Set<string> }>();
	let sharedRequired: Set<string> | undefined;
	const guidance: string[] = [];
	for (const branch of read.branches) {
		for (const value of branch.values) if (!values.includes(value)) values.push(value);
		for (const key of Object.keys(branch.properties)) {
			if (key === discriminator) continue;
			const shape = shapes.get(key) ?? { schemas: [], identities: new Set<string>() };
			const identity = JSON.stringify(branch.properties[key]);
			if (!shape.identities.has(identity)) {
				shape.identities.add(identity);
				shape.schemas.push(branch.properties[key]);
			}
			shapes.set(key, shape);
		}
		const required = branch.required.filter((name) => name !== discriminator);
		sharedRequired = sharedRequired
			? new Set(required.filter((name) => sharedRequired?.has(name)))
			: new Set(required);
		const optional = Object.keys(branch.properties).filter((key) => key !== discriminator && !required.includes(key));
		if (discriminator) {
			const label = branch.values.map((value) => JSON.stringify(value)).join(" | ");
			const parts = [
				...(required.length > 0 ? [`requires ${required.join(", ")}`] : []),
				...(optional.length > 0 ? [`accepts ${optional.join(", ")}`] : []),
			];
			guidance.push(
				`${label} ${parts.length > 0 ? parts.join(", ") : commonArguments.length > 0 ? "takes no additional arguments" : "takes no other arguments"}`,
			);
		} else {
			const head = required.length > 0 ? required.join(", ") : "no required arguments";
			guidance.push(optional.length > 0 ? `${head} (accepts ${optional.join(", ")})` : head);
		}
	}
	const properties = createProviderRecord();
	if (discriminator) properties[discriminator] = { type: "string", enum: values };
	for (const [key, shape] of shapes) {
		properties[key] = shape.schemas.length === 1 ? shape.schemas[0] : { anyOf: shape.schemas };
	}
	// Parent fields constrain every alternative; they are not another union branch. In
	// particular, optional parent-only fields must remain visible to the provider.
	if (parentProperties) {
		for (const [key, parentSchema] of Object.entries(parentProperties)) {
			const branchSchema = properties[key];
			properties[key] =
				branchSchema === undefined || JSON.stringify(parentSchema) === JSON.stringify(branchSchema)
					? parentSchema
					: {
							...(isRecord(parentSchema) && typeof parentSchema.type === "string"
								? { type: parentSchema.type }
								: {}),
							allOf: [parentSchema, branchSchema],
						};
		}
	}
	const schema = createProviderRecord();
	for (const key of Object.keys(projected)) {
		if (key !== "anyOf" && key !== "type" && key !== "properties" && key !== "required") schema[key] = projected[key];
	}
	schema.type = "object";
	schema.properties = properties;
	const required = [
		...new Set([...(discriminator ? [discriminator] : []), ...(sharedRequired ?? []), ...parentRequired]),
	];
	if (required.length > 0) schema.required = required;
	return {
		schema,
		guidance:
			(commonArguments.length > 0 ? `Common arguments: ${commonArguments.join("; ")}. ` : "") +
			(discriminator
				? `Arguments by ${discriminator}: ${guidance.join("; ")}.`
				: `Accepted argument sets: ${guidance.join("; ")}.`),
	};
}

/**
 * Projections by source tool identity. A tool definition is projected on every provider request,
 * and a tool surface of a few dozen schemas is tens of kilobytes of schema walking per request for
 * the same answer. Memoizing by the source object also makes the projected object itself stable
 * across requests, which is what lets everything downstream that keys on it -- the request
 * estimator, the request fingerprint -- memoize per tool instead of re-measuring the surface.
 * A tool reload registers a new definition. The isolated wire schema can be shared by transports.
 */
const projectedTools = new WeakMap<Tool, Tool>();

function projectToolForProvider(tool: Tool): Tool {
	const cached = projectedTools.get(tool);
	if (cached) return cached;
	const projectedSchema = projectSchemaNode(tool.parameters);
	const root: { schema: unknown; guidance?: string } = isRecord(projectedSchema)
		? flattenRootObjectUnion(projectedSchema)
		: { schema: projectedSchema };
	const description = (
		"providerDescription" in tool && typeof tool.providerDescription === "string"
			? tool.providerDescription
			: tool.description
	)
		.replace(/\s+/g, " ")
		.trim();
	// The argument guidance sits on its own line, so the description's first line stays the tool's own summary (the
	// line a deferred-schema catalog lists). `neverDefer` is not wire data: the schema-disclosure planner reads it.
	const projected = snapshotToolSchema({
		name: tool.name,
		description: root.guidance ? `${description}\n${root.guidance}` : description,
		parameters: root.schema as TSchema,
		...(tool.neverDefer === true ? { neverDefer: true } : {}),
	});
	projectedTools.set(tool, projected);
	return projected;
}

export const CODEMODE_PURE_WIRE_SYMBOL = Symbol.for("@caupulican/pi-adaptative:codemode-pure-wire");

export function pureWireMetadata(tool: object) {
	return Reflect.get(tool, CODEMODE_PURE_WIRE_SYMBOL) === true
		? { [CODEMODE_PURE_WIRE_SYMBOL]: true as const }
		: undefined;
}

export function projectToolsForProvider(tools: undefined): undefined;
export function projectToolsForProvider(tools: readonly Tool[]): Tool[];
export function projectToolsForProvider(tools: readonly Tool[] | undefined): Tool[] | undefined;
export function projectToolsForProvider(tools: readonly Tool[] | undefined): Tool[] | undefined {
	if (!tools) return undefined;
	if (!tools.some((tool) => Reflect.get(tool, CODEMODE_PURE_WIRE_SYMBOL) === true))
		return tools.map(projectToolForProvider);
	const selected: Tool[] = [];
	for (const name of ["search", "execute"]) {
		const tool = tools.find((candidate) => candidate.name === name);
		if (tool) selected.push(projectToolForProvider(tool));
	}
	return selected;
}
