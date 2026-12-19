import { expect, it, onTestFinished, vi } from "vitest";
import { PendingInputQueueController } from "../src/core/pending-input-queue-controller.ts";
import { Agent } from "../src/kernel/agent.ts";
import { OwnerInputLedger, stampOwnerInput } from "../src/kernel/owner-input-ledger.ts";
import {
	captureSessionAppendIdentity,
	captureSessionAppendWriteIdentity,
} from "../src/kernel/session/session-append-receipt.ts";

function inputQueue() {
	const ownerInputs = new OwnerInputLedger(vi.fn());
	const agent = new Agent();
	let branchGeneration = 0;
	const queue = new PendingInputQueueController({
		agent,
		ownerInputs,
		skillVault: {} as never,
		goals: {} as never,
		authorizeParentNoteOwner: vi.fn(),
		getExtensionRunner: () => ({}) as never,
		reloadRuntime: async () => {},
		getPromptTemplates: () => [],
		getInputContext: () => ({ sessionId: "session", branchGeneration }),
		isInputContextCurrent: (context) => context.branchGeneration === branchGeneration,
	});
	onTestFinished(() => queue.close());
	return { queue, ownerInputs, agent, navigate: () => branchGeneration++ };
}

it("rejects handles from another queue at the same position and retires a returned input exactly once", () => {
	const stale = inputQueue().queue.register("steer", "old");
	const { queue, ownerInputs } = inputQueue();
	const current = queue.register("steer", "new");
	expect(stale.id).toBe(current.id);
	const ended = vi.fn();
	const retired = vi.fn();
	ownerInputs.whenUndelivered(current.inputId, ended);
	ownerInputs.onUndelivered(retired);
	expect(queue.admit(stale, { text: "old" })).toBe(false);
	expect(queue.promote(stale)).toBe(false);
	expect(queue.withdraw(stale, { state: "cancelled", reason: "old" })).toBe(false);
	queue.hold(stale);
	expect(queue.promote(current)).toBe(true);
	expect(queue.reclaim(stale)).toBe(false);
	expect(queue.reclaim(current)).toBe(true);
	expect(ended).toHaveBeenCalledWith({ state: "held", reason: "undelivered" });
	expect(retired).not.toHaveBeenCalled();
	expect(queue.takeKept(stale)).toBe(false);
	expect(queue.takeMessages().steering.map((input) => input.text)).toEqual(["new"]);
	expect(ended).toHaveBeenCalledTimes(1);
	expect(retired).toHaveBeenCalledWith(current.inputId, { state: "withdrawn", reason: "taken back" });
	expect(ownerInputs.stateOf(current.inputId)).toBeUndefined();
});

it("holds stale admissions behind an undecided head and hands off current input in order", () => {
	const { queue, ownerInputs, agent, navigate } = inputQueue();
	const first = queue.register("steer", "first");
	const second = queue.register("steer", "second");
	queue.admit(second, { text: "second" });
	expect(queue.hasHandableInput()).toBe(false);
	navigate();
	const third = queue.register("steer", "third");
	queue.admit(third, { text: "third" });
	expect(queue.promote(first)).toBe(false);
	expect(queue.hasHandableInput()).toBe(true);
	queue.handOff();
	expect(ownerInputs.stateOf(first.inputId)).toBe("held");
	expect(ownerInputs.stateOf(second.inputId)).toBe("held");
	expect(ownerInputs.stateOf(third.inputId)).toBe("handed");
	expect(agent.hasQueuedMessages()).toBe(true);
	expect(queue.takeMessages().steering.map((input) => input.text)).toEqual(["first", "second", "third"]);
});

it("restores an unpersisted batch once, retracting its echoes and preserving submission order", () => {
	const { queue, agent } = inputQueue();
	const steer = vi.spyOn(agent, "steer");
	queue.queueSteer("first");
	queue.queueSteer("second");
	const read = steer.mock.calls.map(([message]) => message);
	agent.clearSteeringQueue();
	for (const message of read) expect(queue.noteRead(message)).toBe(true);
	queue.register("steer", "third");
	const onHeld = vi.fn();
	expect(queue.holdUnpersisted(read, onHeld)).toEqual({ held: true, withdrewEcho: true });
	expect(queue.holdUnpersisted(read, onHeld)).toEqual({ held: false, withdrewEcho: false });
	expect(onHeld).toHaveBeenCalledTimes(1);
	expect(queue.getSteering()).toEqual(["first", "second", "third"]);
	expect(queue.deliverableCount).toBe(1);
});

it("requires the exact uncertain append on both replay and delivery", () => {
	const ledger = new OwnerInputLedger(vi.fn());
	const id = ledger.accept("prompt");
	ledger.move(id, "own_turn");
	const message = { role: "user" as const, content: "hello", timestamp: 1 };
	stampOwnerInput(message, id);
	const row = {
		id: "entry",
		type: "message" as const,
		parentId: null,
		timestamp: new Date(1).toISOString(),
		message,
		ownerInputId: id,
	};
	const write = captureSessionAppendWriteIdentity(captureSessionAppendIdentity("session", "file", [row]), [
		JSON.stringify(row),
	]);
	const delivered = vi.fn();
	ledger.whenDelivered(id, delivered);
	ledger.noteUncertain(message, row.id, write);
	ledger.noteUncertain(message, row.id, write);
	for (const mismatch of [{ attempt: Symbol() }, { sessionId: "other" }, { sessionFile: "other" }]) {
		const other = { ...write, ...mismatch };
		expect(() => ledger.noteUncertain(message, row.id, other)).toThrow(/different unresolved/);
		expect(() => ledger.notePersisted(message, row.id, other)).toThrow(/exact uncertain/);
	}
	expect(() => ledger.notePersisted(message, "other", write)).toThrow(/exact uncertain/);
	expect(ledger.end(id, { state: "withdrawn", reason: "stale" })).toBe(false);
	expect(delivered).not.toHaveBeenCalled();
	ledger.notePersisted(message, row.id, write);
	ledger.notePersisted(message, row.id, write);
	expect(delivered).toHaveBeenCalledTimes(1);
});
