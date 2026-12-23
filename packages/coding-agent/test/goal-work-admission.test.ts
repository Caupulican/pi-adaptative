import { expect, it, vi } from "vitest";
import { admitGoalWork } from "../src/core/goals/goal-work-admission.ts";
import type { OwnerEvidenceRecord } from "../src/core/learning/owner-evidence-ledger.ts";

function ownerRecord(sessionId: string, entryId: string, text: string): OwnerEvidenceRecord {
	return {
		sessionId,
		sourceId: `${sessionId}/${entryId}`,
		entryId,
		text,
		digest: "abc",
		chars: text.length,
		createdAt: "2026-12-01T00:00:00.000Z",
	};
}

it("prepends originating standing goal and amendment owner messages into prior_owner_turns with explicit criteria", async () => {
	const origin = ownerRecord("sess-1", "entry-origin", "Build feature X and verify CI passes.");
	const amendment = ownerRecord("sess-1", "entry-amend", "Also update the changelog before shipping.");
	const byEntry = new Map([
		[origin.entryId, origin],
		[amendment.entryId, amendment],
	]);
	const evaluate = vi.fn(async () => ({
		answers: { scope_requested: { noul: 0.95 } },
	}));
	const refusal = await admitGoalWork(
		{
			objective: "Verify CI run passes on the PR",
			standingObjective: "Build feature X",
			standingOwnerSourceId: origin.sourceId,
			standingAmendmentEntryId: amendment.entryId,
		},
		() => ({
			priorOwnerTurns: ["turn 1", "turn 2", "turn 3", "turn 4", "turn 5", "turn 6"],
			latestOwnerEntryId: amendment.entryId,
			resolveOwnerEntry: (entryId) => byEntry.get(entryId),
		}),
		{ evaluate } as never,
	);
	expect(refusal).toBeUndefined();
	const [program, inputs] = evaluate.mock.calls[0] as unknown as [
		{ decisions: Array<{ criteria?: { true: string; false: string } }> },
		{ prior_owner_turns?: string[]; standing_goal: boolean },
	];
	expect(inputs.standing_goal).toBe(true);
	expect(inputs.prior_owner_turns).toHaveLength(6);
	expect(inputs.prior_owner_turns?.[0]).toContain(origin.text);
	expect(inputs.prior_owner_turns?.[1]).toContain(amendment.text);
	expect(program.decisions[0]?.criteria?.true).toContain("standing_goal is true");
	expect(program.decisions[0]?.criteria?.false).toContain("unrelated");
});
