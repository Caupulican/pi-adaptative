import { expect, it, vi } from "vitest";
import { applyContextGc } from "../src/core/context/context-gc.ts";
import { ProviderRequestContextController } from "../src/core/provider-request-context-controller.ts";
import { createCompactionSummaryMessage } from "../src/kernel/messages.ts";
import { adaptHostTransients } from "../src/kernel/transient-records.ts";

const latest = { role: "user" as const, content: "The second question is about the deadline.", timestamp: 20 };
const summarized = [createCompactionSummaryMessage("Latest task only", 15000, new Date(10).toISOString()), latest];

function planner(openReplyCount?: () => number) {
	return new ProviderRequestContextController({
		openReplyCount,
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
}

it("recovers an earlier unanswered question after a later control displaced it in the summary", async () => {
	const count = vi.fn(() => 1);
	const controller = planner(count);
	const raw = await controller.plan([latest], 0, undefined, {});
	expect(count).not.toHaveBeenCalled();
	expect(adaptHostTransients(raw.transientMessages ?? []).requestOnly).toEqual([]);
	const plan = await controller.plan(summarized, 0, undefined, {});
	const view = adaptHostTransients(plan.transientMessages ?? []);
	expect(view.requestOnly).toHaveLength(1);
	expect(view.requestOnly[0]).toMatchObject({
		role: "custom",
		customType: "worker-open-replies",
		content: expect.stringMatching(/1 request awaits.*bot_message list/),
	});
	expect(view.slots.some((slot) => slot.kind === "worker-open-replies")).toBe(false);
	expect(plan.messages).toEqual(summarized);
	expect(plan.isDispatchCurrent?.()).toBe(true);
	// Another delivery finished the reply while this provider request was being planned.
	count.mockReturnValue(0);
	expect(plan.isCurrent?.()).toBe(false);
	expect(plan.prepareCommit?.()).toBe(false);
	expect(plan.isDispatchCurrent?.()).toBe(false);
	const settled = await controller.plan(summarized, 0, undefined, {});
	expect(adaptHostTransients(settled.transientMessages ?? []).requestOnly).toEqual([]);
	count.mockReturnValue(1);
	expect(settled.isDispatchCurrent?.()).toBe(false);
});

it("keeps the reminder request-only and scoped to workers with a live mailbox broker", async () => {
	const root = await planner().plan(summarized, 0, undefined, {});
	expect(adaptHostTransients(root.transientMessages ?? []).requestOnly).toEqual([]);
	const worker = planner(() => 2);
	const a = await worker.plan(summarized, 0, undefined, {});
	const b = await worker.plan(summarized, 0, undefined, {});
	const reminders = adaptHostTransients(a.transientMessages ?? []).requestOnly;
	expect(reminders).toEqual(adaptHostTransients(b.transientMessages ?? []).requestOnly);
	expect(reminders).toHaveLength(1);
	expect(reminders[0]).toMatchObject({ content: expect.stringContaining("2 requests await") });
});
