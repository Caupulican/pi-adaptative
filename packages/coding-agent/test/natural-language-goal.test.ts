import { describe, expect, it } from "vitest";
import { admitGoalWork, type GoalWorkSource } from "../src/core/goals/goal-work-admission.ts";
import { parseExplicitChatGoal, parseExplicitGoalStartAuthority } from "../src/core/goals/natural-language-goal.ts";
import type { ClarificationDecisionEngine } from "../src/core/system-one/clarification.ts";

describe("explicit goal declarations at sentence boundaries", () => {
	it("matches explicit goal declarations after leading sentences", () => {
		const text =
			"why are you stalling? this is a goal, and the goal is met when a new release patch version is out for me to use pi";
		expect(parseExplicitChatGoal(text)).toEqual({
			objective: "the goal is met when a new release patch version is out for me to use pi",
		});
		expect(parseExplicitGoalStartAuthority(text)).toEqual({});

		const setGoal = parseExplicitChatGoal(
			"Stop stalling. Set a goal: publish a new patch release. Token budget 50k.",
		);
		expect(setGoal).toEqual({
			objective: "publish a new patch release. Token budget 50k.",
			tokenBudget: 50_000,
		});
		expect(parseExplicitGoalStartAuthority("Stop stalling. Set a goal: publish a new patch release.")).toEqual({});

		const newlineGoal = parseExplicitChatGoal("First check CI.\nTreat this as a goal, finish the patch release");
		expect(newlineGoal).toEqual({
			objective: "finish the patch release",
		});
	});

	it("does not match mid-clause hypotheticals, questions, quotes, abbreviations, cross-sentence instead-of, or hyphenated compounds", () => {
		expect(parseExplicitChatGoal("whether this is a goal depends on the user")).toBeUndefined();
		expect(parseExplicitChatGoal("if this is a goal, we should track it")).toBeUndefined();
		expect(parseExplicitChatGoal("is this a goal?")).toBeUndefined();
		expect(parseExplicitChatGoal("This is a goal?")).toBeUndefined();
		expect(parseExplicitChatGoal("That is a goal?")).toBeUndefined();
		expect(parseExplicitChatGoal("This is a goal, right?")).toBeUndefined();
		expect(parseExplicitChatGoal("Isso é uma meta?")).toBeUndefined();
		expect(parseExplicitGoalStartAuthority("This is a goal?")).toBeUndefined();
		expect(parseExplicitGoalStartAuthority("This is a goal, right?")).toBeUndefined();
		expect(parseExplicitGoalStartAuthority("Isso é uma meta?")).toBeUndefined();
		expect(parseExplicitChatGoal("this is a goal-oriented architecture")).toBeUndefined();
		expect(parseExplicitChatGoal('He wrote "this is a goal" in the README')).toBeUndefined();
		expect(parseExplicitChatGoal('He wrote "Wait. This is a goal." in the README')).toBeUndefined();
		expect(parseExplicitChatGoal("He wrote 'Wait. This is a goal.' in the README")).toBeUndefined();
		expect(parseExplicitGoalStartAuthority('He wrote "Wait. This is a goal." in the README')).toBeUndefined();
		expect(parseExplicitChatGoal("e.g. this is a goal")).toBeUndefined();
		expect(parseExplicitChatGoal("i.e. this is a goal")).toBeUndefined();
		expect(parseExplicitChatGoal("etc. this is a goal")).toBeUndefined();
		expect(parseExplicitChatGoal("ex. isso é uma meta")).toBeUndefined();
		expect(parseExplicitGoalStartAuthority("e.g. this is a goal")).toBeUndefined();
		expect(parseExplicitChatGoal("Instead of fixing that. Later, i want to check status")).toBeUndefined();
		expect(parseExplicitChatGoal("Instead of fixing that\nLater, i want to check status")).toBeUndefined();
		expect(parseExplicitChatGoal("Em vez de corrigir aquilo. Depois, eu quero ver o status")).toBeUndefined();
		expect(parseExplicitGoalStartAuthority("whether this is a goal depends on the user")).toBeUndefined();
	});
});

describe("goal-work-admission semantic fallback with prior_owner_turns", () => {
	it("instructs System One that prior_owner_turns may ground explicit goal declarations when standing_goal is false", async () => {
		const ownerText =
			"why are you stalling? this is a goal, and the goal is met when a new release patch version is out for me to use pi";
		const source: GoalWorkSource = {
			owner: {
				sourceId: "session/turn-2",
				entryId: "entry-2",
				text: ownerText,
				chars: ownerText.length,
				digest: "digest-2",
				createdAt: "2026-12-08T00:00:00Z",
			},
			priorOwnerTurns: ["Fix the pi release blocker and publish a patch release"],
			latestOwnerEntryId: "entry-2",
		};

		let capturedInstruction = "";
		let capturedState: Record<string, unknown> | undefined;
		const engine: ClarificationDecisionEngine = {
			evaluate: async (program, state) => {
				capturedInstruction = (program.decisions[0] as { instruction: string }).instruction;
				capturedState = state;
				return {
					answers: {
						scope_requested: { type: "noul", noul: 0.96 },
					},
				};
			},
		};

		const refusal = await admitGoalWork(
			{
				objective: "Ship a new release patch version of pi so the owner can use pi",
				outcomes: ["Publish a new patch release of pi", "Verify pi is usable after the release"],
			},
			() => source,
			engine,
		);

		expect(refusal).toBeUndefined();
		expect(capturedState?.standing_goal).toBe(false);
		expect(Array.isArray(capturedState?.prior_owner_turns)).toBe(true);
		expect(capturedInstruction).toMatch(/standing_goal is false/i);
		expect(capturedInstruction).toMatch(/prior_owner_turns may ground/i);
		expect(capturedInstruction).toMatch(/unrelated or unrequested objectives must still be rejected/i);
	});

	it("still rejects unrelated or unrequested objectives when System One returns low confidence", async () => {
		const ownerText =
			"why are you stalling? this is a goal, and the goal is met when a new release patch version is out for me to use pi";
		const source: GoalWorkSource = {
			owner: {
				sourceId: "session/turn-2",
				entryId: "entry-2",
				text: ownerText,
				chars: ownerText.length,
				digest: "digest-2",
				createdAt: "2026-12-08T00:00:00Z",
			},
			priorOwnerTurns: ["Fix the pi release blocker"],
			latestOwnerEntryId: "entry-2",
		};
		const rejectingEngine: ClarificationDecisionEngine = {
			evaluate: async () => ({
				answers: {
					scope_requested: { type: "noul", noul: 0.15 },
				},
			}),
		};

		const refusal = await admitGoalWork(
			{
				objective: "Rewrite the unrelated billing service",
				outcomes: ["Migrate billing database"],
			},
			() => source,
			rejectingEngine,
		);
		expect(refusal).toBe("The current owner request does not establish the proposed goal scope.");
	});
});
