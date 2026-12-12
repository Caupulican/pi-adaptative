import type { TLocalizedValidationError } from "typebox/error";
import type { Tool } from "../../types.ts";
import { isRecord } from "../value-guards.ts";
import type { ToolRepairModeName } from "./registry.ts";

export interface JsonSchemaObject {
	type?: string | string[];
	properties?: Record<string, JsonSchemaObject>;
	items?: JsonSchemaObject | JsonSchemaObject[];
	required?: string[];
	additionalProperties?: boolean | JsonSchemaObject;
	allOf?: JsonSchemaObject[];
	anyOf?: JsonSchemaObject[];
	oneOf?: JsonSchemaObject[];
	enum?: unknown[];
	const?: unknown;
	default?: unknown;
}

export interface ToolRepairIssue {
	path: string[];
	pathText: string;
	value: unknown;
	schema: JsonSchemaObject;
	required: boolean;
	modes: ToolRepairModeName[];
}

export function parseInstancePath(instancePath: string): string[] {
	if (!instancePath) return [];
	return instancePath
		.replace(/^\//, "")
		.split("/")
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

export function formatRepairPath(path: readonly string[]): string {
	return path.length === 0 ? "root" : path.join(".");
}

export function arrayIndex(segment: string): number | undefined {
	const index = Number(segment);
	return Number.isInteger(index) ? index : undefined;
}

export function getValueAtPath(value: unknown, path: readonly string[], missing?: symbol): unknown {
	let cursor = value;
	for (const segment of path) {
		if (Array.isArray(cursor)) {
			const index = arrayIndex(segment);
			if (index === undefined || index < 0 || index >= cursor.length) return missing;
			cursor = cursor[index];
		} else if (isRecord(cursor) && segment in cursor) {
			cursor = cursor[segment];
		} else {
			return missing;
		}
	}
	return cursor;
}

export function getSchemaTypes(schema: JsonSchemaObject): string[] {
	const types = new Set<string>();
	const addTypes = (candidate: JsonSchemaObject): void => {
		if (typeof candidate.type === "string") {
			types.add(candidate.type);
		} else if (Array.isArray(candidate.type)) {
			for (const type of candidate.type) {
				if (typeof type === "string") types.add(type);
			}
		}
		if (candidate.enum?.every((value) => typeof value === "string")) {
			types.add("string");
		}
		if (typeof candidate.const === "string") {
			types.add("string");
		}
	};

	addTypes(schema);
	for (const nested of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) {
		addTypes(nested);
	}
	return [...types];
}

export function schemaAlternatives(schema: Record<string, unknown>): unknown[] {
	if (Array.isArray(schema.anyOf)) return schema.anyOf;
	return Array.isArray(schema.oneOf) ? schema.oneOf : [];
}

function getEnumValues(schema: JsonSchemaObject): string[] {
	const values: string[] = [];
	const addValues = (candidate: JsonSchemaObject): void => {
		if (Array.isArray(candidate.enum)) {
			for (const value of candidate.enum) {
				if (typeof value === "string") values.push(value);
			}
		}
		if (typeof candidate.const === "string") {
			values.push(candidate.const);
		}
	};

	addValues(schema);
	for (const nested of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) {
		addValues(nested);
	}
	return values;
}

export function resolveSchemaAtPath(
	schema: JsonSchemaObject,
	path: readonly string[],
): {
	schema?: JsonSchemaObject;
	parentSchema?: JsonSchemaObject;
	propertyKey?: string;
} {
	let cursor: JsonSchemaObject | undefined = schema;
	let parentSchema: JsonSchemaObject | undefined;
	let propertyKey: string | undefined;

	walk: for (const segment of path) {
		if (!cursor) return { schema: undefined, parentSchema, propertyKey };
		parentSchema = cursor;
		propertyKey = segment;
		if (cursor.properties?.[segment]) {
			cursor = cursor.properties[segment];
			continue;
		}
		const unionBranches: JsonSchemaObject[] = [
			...(cursor.anyOf ?? []),
			...(cursor.oneOf ?? []),
			...(cursor.allOf ?? []),
		];
		for (const branch of unionBranches) {
			const property = branch.properties?.[segment];
			if (isRecord(property)) {
				cursor = property;
				continue walk;
			}
		}
		if (Array.isArray(cursor.items)) {
			const index = arrayIndex(segment);
			cursor = index === undefined ? undefined : cursor.items[index];
			continue;
		}
		if (isRecord(cursor.items)) {
			cursor = cursor.items;
			continue;
		}
		if (isRecord(cursor.additionalProperties)) {
			cursor = cursor.additionalProperties;
			continue;
		}
		return { schema: undefined, parentSchema, propertyKey };
	}

	return { schema: cursor, parentSchema, propertyKey };
}

function isRequired(parentSchema: JsonSchemaObject | undefined, propertyKey: string | undefined): boolean {
	return Boolean(propertyKey && parentSchema?.required?.includes(propertyKey));
}

function normalizeEnumValue(value: string): string {
	return value.trim().replace(/\s+/g, " ").toLowerCase();
}

export function findNormalizedEnumValue(schema: JsonSchemaObject, value: string): string | undefined {
	const normalized = normalizeEnumValue(value);
	let match: string | undefined;
	for (const candidate of getEnumValues(schema)) {
		if (normalizeEnumValue(candidate) !== normalized) continue;
		if (match !== undefined) return undefined;
		match = candidate;
	}
	return match;
}

export function isEmptyObject(value: unknown): boolean {
	return isRecord(value) && Object.keys(value).length === 0;
}

export function isScalarValue(value: unknown): boolean {
	return ["string", "number", "boolean"].includes(typeof value);
}

function numericArrayParent(args: Record<string, unknown>, rootSchema: JsonSchemaObject, path: readonly string[]) {
	if (path.length === 0) return undefined;
	const parentPath = path.slice(0, -1);
	const parentLookup = resolveSchemaAtPath(rootSchema, parentPath);
	const parentSchema = parentLookup.schema;
	if (!parentSchema || !getSchemaTypes(parentSchema).includes("array") || !isRecord(parentSchema.items))
		return undefined;
	const itemTypes = getSchemaTypes(parentSchema.items);
	if (!itemTypes.some((type) => type === "number" || type === "integer")) return undefined;
	const parentValue = getValueAtPath(args, parentPath);
	if (!Array.isArray(parentValue) || !parentValue.every((item) => typeof item === "string")) return undefined;
	return { path: parentPath, lookup: parentLookup, value: parentValue };
}

function classifyModes(toolName: string, issue: Omit<ToolRepairIssue, "modes">): ToolRepairModeName[] {
	const modes: ToolRepairModeName[] = [];
	const expectedTypes = getSchemaTypes(issue.schema);
	const array = expectedTypes.includes("array");
	const object = expectedTypes.includes("object");
	const scalar = expectedTypes.some((type) => ["string", "number", "integer", "boolean"].includes(type));

	if ((toolName === "bash" || toolName === "powershell") && issue.pathText === "command") {
		if (Array.isArray(issue.value) && issue.value.every((item) => typeof item === "string")) {
			modes.push("bashCommandArgvJoin");
		}
		if (isRecord(issue.value)) {
			modes.push("bashCommandUnwrap");
		}
	}

	if (typeof issue.value === "string" && (array || object)) {
		modes.push("jsonStringParse");
		if (object) modes.push("jsonObjectPropertySalvage");
	}
	if (array && isRecord(issue.value)) {
		modes.push("singleObjectWrap", "emptyObjectPlaceholder");
	}
	if (array && isScalarValue(issue.value)) {
		modes.push("bareScalarWrap");
	}
	if (typeof issue.value === "string" && expectedTypes.some((type) => type === "number" || type === "integer")) {
		modes.push("numberFromString");
	}
	if (typeof issue.value === "string" && expectedTypes.includes("boolean")) {
		modes.push("boolFromString");
	}
	if (typeof issue.value === "string" && findNormalizedEnumValue(issue.schema, issue.value) !== undefined) {
		modes.push("enumCaseNormalize");
	}
	if (Array.isArray(issue.value) && issue.value.length === 1 && scalar) {
		modes.push("singleElementUnwrap");
	}
	if (!issue.required && isEmptyObject(issue.value) && scalar) {
		modes.push("emptyObjectPlaceholder");
	}
	if (issue.value === null) {
		modes.push(issue.required ? "nullRequiredBounce" : "nullOptionalDrop");
	}

	return modes;
}

function comparePaths(a: readonly string[], b: readonly string[]): number {
	const length = Math.min(a.length, b.length);
	for (let index = 0; index < length; index++) {
		const left = a[index];
		const right = b[index];
		const leftNumber = Number(left);
		const rightNumber = Number(right);
		if (Number.isInteger(leftNumber) && Number.isInteger(rightNumber) && leftNumber !== rightNumber) {
			return leftNumber - rightNumber;
		}
		if (left !== right) return left < right ? -1 : 1;
	}
	return a.length - b.length;
}

export function analyzeToolArgumentErrors(
	toolName: string,
	schema: Tool["parameters"],
	args: Record<string, unknown>,
	errors: readonly TLocalizedValidationError[],
): ToolRepairIssue[] {
	const rootSchema = schema as JsonSchemaObject;
	const issues = new Map<string, ToolRepairIssue>();

	for (const error of errors) {
		if (error.keyword === "required") continue;
		const reported = parseInstancePath(error.instancePath);
		const parent = numericArrayParent(args, rootSchema, reported);
		const path = parent?.path ?? reported;
		const lookup = parent?.lookup ?? resolveSchemaAtPath(rootSchema, path);
		if (!lookup.schema) continue;
		const value = parent?.value ?? getValueAtPath(args, path);
		const issueBase = {
			path,
			pathText: formatRepairPath(path),
			value,
			schema: lookup.schema,
			required: isRequired(lookup.parentSchema, lookup.propertyKey),
		};
		const modes: ToolRepairModeName[] = parent ? ["stringifiedNumberInArray"] : classifyModes(toolName, issueBase);
		if (modes.length > 0) {
			issues.set(issueBase.pathText, { ...issueBase, modes });
		}
	}

	return [...issues.values()].sort((left, right) => comparePaths(left.path, right.path));
}
