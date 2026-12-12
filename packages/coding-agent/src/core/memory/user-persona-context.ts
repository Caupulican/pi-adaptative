/** Composes the existing current-persona transient without turning guidance into permission. */

import { HOST_TRANSIENT_CLEARED_DETAILS } from "../../kernel/transient-records.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { providerTransient } from "../context/host-transient.ts";
import type { MemoryPromptBudget } from "../context/memory-prompt-budget.ts";
import { type FileStoreProvider, USER_PERSONA_CUSTOM_TYPE } from "./providers/file-store.ts";

export function userPersonaRecords(input: {
	writer: FileStoreProvider | undefined;
	withheld: boolean;
	enabled: boolean;
	budget: MemoryPromptBudget | undefined;
}): AgentMessage[] {
	const { writer } = input;
	if (!writer) return [];
	if (input.withheld)
		return [
			providerTransient(
				USER_PERSONA_CUSTOM_TYPE,
				"USER PERSONA: withheld from this run, which carries a third party's words; earlier persona records are stale.",
				HOST_TRANSIENT_CLEARED_DETAILS,
			),
		];
	if (!input.enabled)
		return [
			providerTransient(
				USER_PERSONA_CUSTOM_TYPE,
				"USER PERSONA: memory is disabled or excluded from the prompt in this session; earlier persona records are stale.",
				HOST_TRANSIENT_CLEARED_DETAILS,
			),
		];
	const projection = writer.userPersonaProjection(input.budget);
	if (!projection) return [];
	if (!projection.changed)
		return projection.content === undefined
			? []
			: [providerTransient(USER_PERSONA_CUSTOM_TYPE, projection.content, HOST_TRANSIENT_CLEARED_DETAILS)];
	if (projection.content !== undefined) return [providerTransient(USER_PERSONA_CUSTOM_TYPE, projection.content)];
	return [
		providerTransient(
			USER_PERSONA_CUSTOM_TYPE,
			projection.unavailable
				? "USER PERSONA: some preference sources are unavailable or outside this snapshot. Current guidance is incomplete; do not infer removals from missing lines."
				: `USER PERSONA: USER.md changed (revision ${projection.revision}) beyond this model's memory budget; earlier persona records are stale. Read USER.md when preferences matter.`,
		),
	];
}
