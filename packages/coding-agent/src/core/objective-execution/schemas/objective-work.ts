/** The public route and repair records share a work vocabulary and a closed JSON contract. */
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isRecordObject } from "../../util/value-guards.ts";

const repairClass = Type.Enum([
	"retrieve",
	"investigate",
	"implement",
	"deterministic_test",
	"verify",
	"review",
	"replan",
]);
export const waitRoutes = ["wait_for_worker", "wait_for_tool"] as const;
const route = Type.Enum([
	...repairClass.enum,
	"continue_current_worker",
	...waitRoutes,
	"escalate_capability",
	"completion_candidate",
	"blocked_external",
	"owner_required",
	"cancel",
	"unrecoverable",
]);

const nonblank = Type.String({ pattern: "\\S" });
const optionalId = Type.Optional(Type.Union([Type.String(), Type.Null()]));
// TypeBox uses Array.every, which skips holes. A missing element cannot be a string.
const dense = (items: readonly string[]) => !Array.prototype.includes.call(items, undefined);
const optionalStrings = Type.Optional(Type.Refine(Type.Immutable(Type.Array(Type.String())), dense));
const closed = { additionalProperties: false, $schema: "https://json-schema.org/draft/2020-12/schema" };

export const objectiveRouteSchema = Type.Object(
	{
		schema_version: Type.Literal("1.0"),
		cycle_id: nonblank,
		objective_id: nonblank,
		route,
		reason_codes: Type.Refine(Type.Immutable(Type.Array(nonblank, { minItems: 1 })), dense),
		task_id: optionalId,
		attempt_id: optionalId,
		target_requirement_ids: optionalStrings,
		target_hypothesis_ids: optionalStrings,
		validation_decision_ids: optionalStrings,
	},
	closed,
);

export const repairWorkSchema = Type.Object(
	{
		schema_version: Type.Literal("1.0"),
		repair_id: nonblank,
		objective_id: nonblank,
		failed_gate_id: nonblank,
		reason: nonblank,
		required_next_proof: nonblank,
		recommended_work_class: repairClass,
		acceptance_criterion_ids: optionalStrings,
		prior_failed_strategy_fingerprints: optionalStrings,
		independent_worker_required: Type.Optional(Type.Boolean()),
	},
	closed,
);

/** Keep SDK diagnostics in field order without collecting every error in a malformed array. */
export function objectiveWorkError(
	schema: typeof objectiveRouteSchema | typeof repairWorkSchema,
	value: unknown,
): string | undefined {
	if (Value.Check(schema, value)) return undefined;
	if (!isRecordObject(value))
		return `${schema === objectiveRouteSchema ? "Route" : "RepairWork"} must be a non-null object.`;
	for (const [key, field] of Object.entries(schema.properties)) {
		const input = value[key];
		const matches: boolean = (input === undefined && Type.IsOptional(field)) || Value.Check(field, input);
		if (matches) continue;
		switch (key) {
			case "schema_version":
				return `Invalid schema_version '${String(input)}', expected '${schema.properties.schema_version.const}'.`;
			case "route":
			case "recommended_work_class":
				return `Invalid ${key} '${String(input)}'.`;
			case "reason_codes":
				return Array.isArray(input) && input.length > 0
					? "Each reason_code must be a non-empty string."
					: "reason_codes must be a non-empty array of strings.";
			case "task_id":
			case "attempt_id":
				return `${key} must be string or null.`;
			default:
				return Type.IsString(field) ? `${key} must be a non-empty string.` : `Invalid ${key}.`;
		}
	}
	return "Unexpected additional properties.";
}
