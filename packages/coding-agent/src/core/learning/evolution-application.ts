/** Binds semantic skill review to a journaled, compare-before-write file mutation. */
import {
	prepareSkillRepairFile,
	type SkillInspectSuccess,
	type SkillRepairInput,
	type SkillRepairResult,
} from "../context/skill-repair.ts";
import type { EvolutionGate } from "./evolution-gate.ts";
import { createLearningAuditId, type LearningAuditRecord, type LearningRollbackPlan } from "./learning-audit.ts";
import { canRestoreSkill, MAX_EVOLUTION_SNAPSHOT_BYTES } from "./learning-rollback-executor.ts";
import type { LearningApplicationGuard, LearningWriteJournal } from "./learning-write-journal.ts";

export async function applyAuditedSkillEvolution(input: {
	baseline: SkillInspectSuccess;
	update: SkillRepairInput;
	proposalId: string;
	eligible: () => boolean;
	guard: LearningApplicationGuard;
	apply: (update: SkillRepairInput) => SkillRepairResult;
	assess: EvolutionGate["decide"];
	journal: LearningWriteJournal;
	scope: { agentDir: string; cwd: string };
	signal?: AbortSignal;
}): Promise<SkillRepairResult> {
	const hold = (message: string): SkillRepairResult => ({ ok: false, reason: "evolution_held", message });
	const prepared = prepareSkillRepairFile(input.baseline.filePath, input.update, input.baseline.description);
	if (!prepared.ok) return prepared;
	if (
		Buffer.byteLength(prepared.previous) > MAX_EVOLUTION_SNAPSHOT_BYTES ||
		Buffer.byteLength(prepared.content) > MAX_EVOLUTION_SNAPSHOT_BYTES ||
		!canRestoreSkill(prepared.filePath, input.scope)
	) {
		return hold("Limit the update to a skill in the authorized roots with a bounded rollback snapshot.");
	}
	const rollback: LearningRollbackPlan = {
		kind: "skill_restore",
		target: prepared.filePath,
		previous: prepared.previous,
		expectedDigest: prepared.expectedDigest,
		instructions: "Restore the exact former definition if the updated skill still matches its digest.",
	};
	const summary = `Update skill ${input.update.name}`;
	const decision = await input.assess(
		{
			kind: "skill_update",
			summary,
			evidence: `Existing definition:\n${prepared.previous}\n\nProposed definition:\n${prepared.content}`,
			target: rollback.target,
			expectedDigest: rollback.expectedDigest,
			rollback,
		},
		input.signal,
	);
	if (decision.disposition !== "admit") return hold(decision.guidance.join(" "));
	if (input.guard() || !input.eligible() || input.signal?.aborted || !canRestoreSkill(prepared.filePath, input.scope))
		return hold("The session, loaded skill, or its write authority changed during review. Reopen the proposal.");

	const audit: LearningAuditRecord = {
		id: createLearningAuditId(),
		proposalId: input.proposalId,
		layer: "skill",
		action: "apply",
		summary,
		reasonCode: "evolution_admitted",
		decision: { kind: "apply", confidence: 0, requiresApproval: false, reasonCode: "evolution_admitted", summary },
		rollback,
		createdAt: new Date().toISOString(),
	};
	const ticket = input.journal.begin(input.guard, audit);
	if (!ticket) return hold("Capture a durable rollback intent before applying the skill.");
	const repaired = input.apply({ ...input.update, expectedCanonicalFile: prepared.filePath });
	input.journal.settle(
		ticket,
		repaired.ok
			? audit
			: {
					...audit,
					action: "apply_failed",
					reasonCode: repaired.reason,
					rollback: undefined,
				},
	);
	return repaired;
}
