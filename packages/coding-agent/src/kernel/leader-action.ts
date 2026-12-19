/** Validated requests a restricted remote leader may return to its owning hub. */
import { Type } from "typebox";

export const LEADER_ACTION_TEXT_LIMIT = 2000;
export const LEADER_ACTION_TASK_LIMIT = 4;
const text = Type.String({ minLength: 1, maxLength: LEADER_ACTION_TEXT_LIMIT, pattern: "\\S" });

export const leaderActionSchema = Type.Union([
	Type.Object({ action: Type.Literal("ask_root"), question: text }, { additionalProperties: false }),
	Type.Object(
		{
			action: Type.Literal("delegate"),
			tasks: Type.Array(text, { minItems: 1, maxItems: LEADER_ACTION_TASK_LIMIT, uniqueItems: true }),
		},
		{ additionalProperties: false },
	),
]);

export type LeaderAction =
	| { readonly action: "ask_root"; readonly question: string }
	| { readonly action: "delegate"; readonly tasks: readonly string[] };

/** Closed data objects only. Normalize whitespace once at the report and wire boundary. */
export function parseLeaderAction(value: unknown): LeaderAction | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const fields = Object.getOwnPropertyDescriptors(value);
	if (Reflect.ownKeys(fields).length !== 2 || Object.values(fields).some((field) => !("value" in field)))
		return undefined;
	const validText = (entry: unknown): entry is string =>
		typeof entry === "string" && entry.length <= LEADER_ACTION_TEXT_LIMIT && entry.trim().length > 0;
	if (fields.action?.value === "ask_root" && fields.question && validText(fields.question.value))
		return { action: "ask_root", question: fields.question.value.trim() };
	if (fields.action?.value !== "delegate" || !Array.isArray(fields.tasks?.value)) return undefined;
	const tasks: unknown[] = fields.tasks.value;
	if (tasks.length < 1 || tasks.length > LEADER_ACTION_TASK_LIMIT) return undefined;
	const entries = Object.getOwnPropertyDescriptors(tasks);
	if (Reflect.ownKeys(entries).length !== tasks.length + 1) return undefined;
	const normalized: string[] = [];
	for (let index = 0; index < tasks.length; index++) {
		const entry = entries[String(index)];
		if (!entry || !("value" in entry) || !validText(entry.value)) return undefined;
		normalized.push(entry.value.trim());
	}
	return new Set(normalized).size === normalized.length ? { action: "delegate", tasks: normalized } : undefined;
}
