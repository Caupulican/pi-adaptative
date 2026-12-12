import type { Tool } from "../../types.ts";
import { asRecord, isRecord } from "../value-guards.ts";
import { TOOL_REPAIR_MODE_NAMES, type ToolRepairFailureModeName, type ToolRepairModeName } from "./registry.ts";
import { repairToolArguments } from "./repairer.ts";

interface ReplayJsonSchemaObject {
	type?: string | string[];
	properties?: Record<string, ReplayJsonSchemaObject>;
	required?: string[];
	items?: ReplayJsonSchemaObject;
	enum?: unknown[];
	additionalProperties?: boolean;
}

export interface ToolRepairCorpusShapeEntry {
	path: string;
	expectedType?: string;
	receivedType: string;
	keyword?: string;
}

export interface ToolRepairCorpusRecord {
	kind: "tool_validation";
	provider?: string;
	modelId?: string;
	tool: string;
	failureModes?: readonly string[];
	shape: readonly ToolRepairCorpusShapeEntry[];
	errorKeywords?: readonly string[];
}

export interface ToolRepairReplayFixture {
	tool: string;
	parameters: Tool["parameters"];
	arguments: Record<string, unknown>;
}

export interface ToolRepairReplayResult {
	record: number;
	provider?: string;
	modelId?: string;
	tool: string;
	classifiedModes: ToolRepairFailureModeName[];
	outcome: "would-repair" | "would-bounce";
	repairsApplied: ToolRepairModeName[];
	fixture: ToolRepairReplayFixture;
}

function splitReplayPath(path: string): string[] {
	return path === "root" ? [] : path.split(".").filter((segment) => segment.length > 0);
}

function schemaForExpectedType(expectedType: string | undefined): ReplayJsonSchemaObject {
	if (!expectedType || expectedType === "unknown") return { type: "null" };
	if (expectedType === "enum") return { enum: ["expected"] };
	const types = expectedType.split("|").filter((type) => type.length > 0);
	return { type: types.length <= 1 ? (types[0] ?? "null") : types };
}

function isNumericSegment(segment: string): boolean {
	return /^\d+$/.test(segment);
}

function sampleValue(receivedType: string, expectedType: string | undefined): unknown {
	if (receivedType === "missing") return undefined;
	if (receivedType === "null") return null;
	if (receivedType === "array") return [];
	if (receivedType === "object") return {};
	if (receivedType === "boolean") return true;
	if (receivedType === "number" || receivedType === "integer") return 1;
	if (receivedType === "string") {
		if (expectedType?.includes("number") || expectedType?.includes("integer")) return "not-a-number";
		if (expectedType?.includes("boolean")) return "not-a-boolean";
		if (expectedType?.includes("array") || expectedType?.includes("object")) return "not-json";
		return "not-a-valid-replay-value";
	}
	return {};
}

function buildFixture(record: ToolRepairCorpusRecord): ToolRepairReplayFixture {
	const parameters: ReplayJsonSchemaObject = { type: "object", properties: Object.create(null), required: [] };
	const args: Record<string, unknown> = {};
	for (const shape of record.shape) {
		const path = splitReplayPath(shape.path);
		const leaf = schemaForExpectedType(shape.expectedType);
		const sample = sampleValue(shape.receivedType, shape.expectedType);
		if (!path.length) {
			Object.assign(parameters, leaf);
			continue;
		}
		let schema = parameters;
		let container: Record<string, unknown> | unknown[] = args;
		// Consume each segment once for both trees. A missing sample contributes only to the schema.
		for (const [i, key] of path.entries()) {
			const last = i === path.length - 1;
			if (isNumericSegment(key)) {
				schema.type = "array";
				schema.items ??= {};
				schema = schema.items;
				if (last) Object.assign(schema, leaf);
			} else {
				schema.type = "object";
				schema.required ??= [];
				if (!schema.required.includes(key)) schema.required.push(key);
				schema.properties ??= Object.create(null) as Record<string, ReplayJsonSchemaObject>;
				if (last) schema.properties[key] = leaf;
				schema.properties[key] ??= {};
				schema = schema.properties[key];
			}
			if (sample === undefined) continue;
			const parent = container;
			let value: unknown = sample;
			if (!last) {
				const existing: unknown = Object.hasOwn(parent, key) ? Reflect.get(parent, key) : undefined;
				container = isNumericSegment(path[i + 1])
					? Array.isArray(existing)
						? existing
						: []
					: (asRecord(existing) ?? {});
				value = container;
			}
			Object.defineProperty(parent, key, { value, enumerable: true, writable: true, configurable: true });
		}
	}
	return { tool: record.tool, parameters: parameters as Tool["parameters"], arguments: args };
}

const KNOWN_FAILURE_MODES = new Set<string>([...TOOL_REPAIR_MODE_NAMES, "other"]);

function normalizedFailureModes(modes: readonly string[] | undefined): ToolRepairFailureModeName[] {
	const unique = [...new Set(modes ?? [])]
		.map((mode) => (KNOWN_FAILURE_MODES.has(mode) ? mode : "other"))
		.sort() as ToolRepairFailureModeName[];
	return unique.length > 0 ? unique : ["other"];
}

export function isToolRepairCorpusRecord(value: unknown): value is ToolRepairCorpusRecord {
	return (
		isRecord(value) &&
		value.kind === "tool_validation" &&
		typeof value.tool === "string" &&
		Array.isArray(value.shape)
	);
}

export function replayToolRepairCorpus(records: readonly ToolRepairCorpusRecord[]): ToolRepairReplayResult[] {
	return records.map((record, index) => {
		const fixture = buildFixture(record);
		const { modes, repaired } = repairToolArguments(fixture.tool, fixture.parameters, fixture.arguments);
		const classifiedModes = normalizedFailureModes(modes.length ? modes : record.failureModes);
		return {
			record: index + 1,
			provider: record.provider,
			modelId: record.modelId,
			tool: record.tool,
			classifiedModes,
			outcome: repaired ? "would-repair" : "would-bounce",
			repairsApplied: repaired?.repairsApplied ?? [],
			fixture,
		};
	});
}
