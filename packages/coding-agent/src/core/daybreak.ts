/** Resolves the branch's Daybreak choice against the current Codex account and model for each turn. */
import type { Api, Model, OpenAICodexAccessPrograms, OpenAICodexCyberAccessProgram } from "@caupulican/pi-ai";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import type { AccountModelCatalog } from "./model-router/account-models.ts";

const DAYBREAK_CHOICE = "pi:daybreak";
export type DaybreakAction = "on" | "off" | "toggle" | "status";

/** Store intent on this branch, never a grant, an account identifier or a resolved program. */
export function daybreakPreference(manager: Pick<SessionManager, "getLatestCustomEntryOnBranch">): boolean | undefined {
	const choice = manager.getLatestCustomEntryOnBranch(DAYBREAK_CHOICE)?.data;
	return typeof choice === "boolean" ? choice : undefined;
}

export interface DaybreakStatus {
	preference: boolean | undefined;
	program: OpenAICodexCyberAccessProgram | undefined;
	required: boolean;
	unavailable?: "unknown" | "enrollment_required" | "unavailable_for_model";
}

/** Codex uses the current model's advertised choices, independent of their order. */
export function resolveDaybreak(
	programs: OpenAICodexAccessPrograms | null | undefined,
	preference: boolean | undefined,
): DaybreakStatus {
	const choices = programs?.cyber;
	const standard = choices?.includes("standard");
	const daybreak = choices?.includes("daybreak_blue")
		? "daybreak_blue"
		: choices?.includes("daybreak_red")
			? "daybreak_red"
			: undefined;
	const required = !!daybreak && !standard;
	const program = required || preference ? daybreak : preference === false && standard ? "standard" : undefined;
	if (daybreak) return { preference, program, required };
	const hint = programs?.daybreakAvailability;
	const unavailable =
		hint === "enrollment_required" || hint === "unavailable_for_model"
			? hint
			: standard || programs === null
				? "unavailable_for_model"
				: "unknown";
	return { preference, program, required, unavailable };
}

/** A program belongs to one owner request, never to the catalog model, a worker or a previous account. */
export async function daybreakProgramForRequest(
	model: Model<Api>,
	accounts: Pick<AccountModelCatalog, "ready" | "codexPrograms">,
	owner: SessionManager | undefined,
	signal?: AbortSignal,
): Promise<OpenAICodexCyberAccessProgram | undefined> {
	const assertCurrent = owner?.captureBranchContext();
	await accounts.ready(signal, model.provider);
	if (signal?.aborted) throw new Error("Request was aborted");
	assertCurrent?.();
	if (model.api !== "openai-codex-responses") return undefined;
	const programs = accounts.codexPrograms(model);
	if (programs === null)
		throw new Error(`This Codex account does not offer ${model.id}. Choose another model with /model.`);
	if (!owner) return undefined;
	const preference = daybreakPreference(owner);
	const { program } = resolveDaybreak(programs, preference);
	if (preference && !program) {
		throw new Error(
			`Daybreak support for ${model.id} could not be confirmed. Check /daybreak status, use /daybreak off or choose another model.`,
		);
	}
	return program;
}

export async function sessionDaybreak(
	manager: SessionManager,
	accounts: AccountModelCatalog,
	currentModel: () => Model<Api> | undefined,
	action: DaybreakAction,
): Promise<DaybreakStatus | undefined> {
	const model = currentModel();
	if (model?.provider !== "openai-codex" || model.api !== "openai-codex-responses") return undefined;
	const assertCurrent = manager.captureBranchContext();
	await accounts.ready(undefined, model.provider, true);
	const apply = () => {
		assertCurrent();
		if (model !== currentModel()) throw new Error("The model changed. Retry /daybreak.");
		const programs = accounts.codexPrograms(model);
		const previous = daybreakPreference(manager);
		const status = resolveDaybreak(programs, previous);
		if (action === "status" || status.required) return status;
		const enabled = action === "toggle" ? !previous : action === "on";
		if (enabled === previous || (enabled && status.unavailable)) return status;
		manager.appendCustomEntry(DAYBREAK_CHOICE, enabled);
		return resolveDaybreak(programs, enabled);
	};
	return action === "status" ? apply() : manager.queueMutation(apply);
}
