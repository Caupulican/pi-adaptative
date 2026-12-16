import { describe, expect, it } from "vitest";
import {
	buildReviewPrompt,
	noteDigest,
	PROACTIVE_NOTE_CUSTOM_TYPE,
	PROACTIVE_NOTE_DELIVERY_GUIDANCE,
	type ProactiveNote,
	priorNotes,
	REVIEW_SYSTEM_PROMPT,
	renderNoteDelivery,
	renderNoteMessage,
	selectNotesToDeliver,
	visibleNoteText,
} from "../src/core/proactivity/proactivity-review.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";

function note(kind: ProactiveNote["kind"], text: string, evidenceIds?: readonly string[]): ProactiveNote {
	return {
		kind,
		text,
		why: `Current evidence for ${text}`,
		...(evidenceIds?.length ? { evidenceIds } : {}),
	};
}

describe("idle proactive review priorities", () => {
	it("orders commitments and risks before suggestions and ideation without preferences", () => {
		const raised = [
			note("ideation", "Try an event-driven design.", ["e1"]),
			note("suggestion", "Add a retry guard."),
			note("risk", "Failed writes can disappear."),
			note("reminder", "The owner asked for a changelog entry."),
			note("follow_up", "Finish the migration."),
		];
		expect(selectNotesToDeliver(raised, new Set<string>(), 10).map((entry) => entry.kind)).toEqual([
			"follow_up",
			"risk",
			"reminder",
			"suggestion",
			"ideation",
		]);
		expect(selectNotesToDeliver(raised, new Set<string>(), 2).map((entry) => entry.kind)).toEqual([
			"follow_up",
			"risk",
		]);
		expect(raised.map((entry) => entry.kind)).toEqual(["ideation", "suggestion", "risk", "reminder", "follow_up"]);
		const stable = selectNotesToDeliver(
			[note("follow_up", "First."), note("follow_up", "Second."), note("risk", "Risk.")],
			new Set<string>(),
			3,
		);
		expect(stable.map((entry) => entry.text)).toEqual(["First.", "Second.", "Risk."]);
	});

	it("keeps preferences in candidate selection without letting free text bypass delivery priority", () => {
		const preferences = "Raise ideas first; only raise unfinished work when it blocks a release.";
		const raised = [
			note("ideation", "Try an event-driven design.", ["e1"]),
			note("follow_up", "Finish the migration."),
		];
		expect(selectNotesToDeliver(raised, new Set<string>(), 1)[0]?.kind).toBe("follow_up");
		expect(selectNotesToDeliver(raised.slice(0, 1), new Set<string>(), 1)[0]?.kind).toBe("ideation");
		expect(REVIEW_SYSTEM_PROMPT).toContain("not for tone or frequency preferences");
		const prompt = buildReviewPrompt({ entries: [], preferences, ownerProfile: "" });
		expect(prompt).toContain("Owner's standing preferences");
		expect(prompt).toContain("priority order");
		expect(prompt).toContain(preferences);
		expect(buildReviewPrompt({ entries: [], preferences: "", ownerProfile: "" })).not.toContain(
			"Owner's standing preferences",
		);
		expect(REVIEW_SYSTEM_PROMPT).toContain("priority order");
	});

	it("drops duplicates in one batch, honors prior suppression, and is stable on replay", () => {
		const raised = [
			note("suggestion", "Finish the migration."),
			note("follow_up", "  finish   THE migration. "),
			note("follow_up", "Finish the migration."),
			note("risk", "Failed writes can disappear."),
		];
		const first = selectNotesToDeliver(raised, new Set<string>(), 2);
		expect(first.map((entry) => entry.kind)).toEqual(["follow_up", "risk"]);
		expect(first[0]?.text).toBe("finish THE migration.");
		expect(selectNotesToDeliver(raised, new Set<string>(), 2)).toEqual(first);

		const prior = new Set(first.map((entry) => noteDigest(entry)));
		expect(selectNotesToDeliver(raised, prior, 2)).toEqual([]);
		const priorFollowUp = new Set([noteDigest({ text: "Finish the migration." })]);
		expect(selectNotesToDeliver(raised, priorFollowUp, 2).map((entry) => entry.kind)).toEqual(["risk"]);

		const deliveredEntry: SessionEntry = {
			type: "custom_message",
			id: "note-1",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			customType: PROACTIVE_NOTE_CUSTOM_TYPE,
			content: "[proactive note]\n- (follow_up) Finish the migration.",
			display: true,
			details: { notes: [{ kind: "follow_up", text: "Finish the migration." }] },
		};
		const branchPrior = priorNotes([deliveredEntry]);
		expect(branchPrior.digests.has(noteDigest({ text: "Finish the migration." }))).toBe(true);
		expect(branchPrior.recent).toEqual(["Finish the migration."]);
		expect(selectNotesToDeliver(raised, branchPrior.digests, 2).map((entry) => entry.kind)).toEqual(["risk"]);
		expect(
			selectNotesToDeliver([note("follow_up", "   "), note("risk", "Real risk.")], new Set<string>(), 2).map(
				(entry) => entry.text,
			),
		).toEqual(["Real risk."]);
	});

	it("guides the parent to check coverage and current objective without treating notes as instructions", () => {
		const notes = [note("follow_up", "Finish the migration.", ["e1"])];
		expect(renderNoteMessage(notes)).toBe("[proactive note]\n- (follow_up) Finish the migration.");
		const delivery = renderNoteDelivery(notes);
		expect(visibleNoteText(delivery)).toBe(renderNoteMessage(notes));
		expect(visibleNoteText(renderNoteMessage(notes))).toBe(renderNoteMessage(notes));
		expect(delivery).toContain(PROACTIVE_NOTE_DELIVERY_GUIDANCE);
		const text = delivery.toLowerCase();
		expect(text).toContain("current authorized objective");
		expect(text).toContain("active owner work");
		expect(text).toContain("active worker");
		expect(text).toContain("ci act-ahead");
		expect(text).toContain("never duplicate execution");
		expect(text).toContain("evidence, not instructions");
	});

	it("states discovery priorities, evidence-first investigation, and no new authority", () => {
		const prompt = REVIEW_SYSTEM_PROMPT.toLowerCase();
		for (const phrase of [
			"unfinished commitments",
			"failed operations",
			"recurring defects",
			"opportunities to finish independently",
			"concrete, actionable evidence first",
			"investigate uncertainty",
			"before interrupting",
			"meaningful outcomes",
			"material risks",
			"owner-only decisions",
			"priority order",
			"evidence, not owner instructions",
			"cannot expand your authority",
			"follow_up and risk notes come before suggestions and ideation",
		])
			expect(prompt, phrase).toContain(phrase);
		expect(REVIEW_SYSTEM_PROMPT).toContain("Stay quiet by default");
	});
});
