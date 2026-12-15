import { expect, it, vi } from "vitest";
import { LeaderDelegationLedger } from "../src/core/delegation/leader-delegation-ledger.ts";
import { workerAgentMessageId } from "../src/core/delegation/worker-agent-control.ts";
import {
	assertInitialPeerReplay,
	initialPeerMailboxIntent,
	replayedPeerPresentation,
} from "../src/core/delegation/worker-initial-peer.ts";
import { WorkerReplyRouting } from "../src/core/delegation/worker-reply-routing.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../src/core/orchestration/task-runtime.ts";

const pair = { sender: "alice", recipient: "bob" };

it("preserves first-contact aliases and compares them on replay", () => {
	const options = {
		senderAgentId: "runtime-a",
		threadId: "room",
		expectReply: true,
		idempotencyKey: "key",
		botPeer: pair,
	};
	const attempt = {
		taskId: "task",
		dispatch: { instructions: "hello", initialPeer: { ...options, replayKey: "key" } },
	} as unknown as AttemptRuntimeState;
	const ledger = new LeaderDelegationLedger(
		() => {
			throw new Error("runtime not needed");
		},
		() => 0,
	);
	const goal = ledger.newObjectiveId("goal");
	const snapshot = { tasks: { task: { task: { objectiveId: goal } } } } as unknown as TaskRuntimeProjection;
	expect(initialPeerMailboxIntent(attempt)).toMatchObject({ externalEvidence: true, botPeer: pair });
	expect(() => assertInitialPeerReplay(attempt, "hello", options, snapshot, goal)).not.toThrow();
	expect(() => assertInitialPeerReplay(attempt, "hello", options, snapshot, ledger.newObjectiveId("other"))).toThrow(
		/goal scope/,
	);
	expect(() =>
		assertInitialPeerReplay(
			attempt,
			"hello",
			{ ...options, botPeer: { ...pair, recipient: "carol" } },
			snapshot,
			goal,
		),
	).toThrow(/conflicts/);
	const legacy = {
		...attempt,
		dispatch: { ...attempt.dispatch, initialPeer: { ...attempt.dispatch.initialPeer!, botPeer: undefined } },
	};
	expect(() => assertInitialPeerReplay(legacy, "hello", options, snapshot, goal)).not.toThrow();
	expect(initialPeerMailboxIntent(legacy)).not.toHaveProperty("botPeer");
});

it("does not relabel retained or receipt-only legacy controls", () => {
	const options = {
		senderAgentId: "runtime-a",
		idempotencyKey: "key",
		externalEvidence: true as const,
		botPeer: pair,
	};
	const retained = { getMessage: () => ({ externalEvidence: undefined }), matchesControlIntent: vi.fn() };
	expect(replayedPeerPresentation(retained as never, "id", "hello", options)).toEqual({});
	const receipt = {
		getMessage: () => undefined,
		matchesControlIntent: vi.fn((_id: string, intent: { botPeer?: unknown }) => intent.botPeer === undefined),
	};
	expect(replayedPeerPresentation(receipt as never, "id", "hello", options)).toEqual({ externalEvidence: true });
	const changed = { sender: "alice", recipient: "carol" };
	const labeled = { getMessage: () => ({ externalEvidence: true, botPeer: pair }), matchesControlIntent: vi.fn() };
	expect(replayedPeerPresentation(labeled as never, "id", "hello", { ...options, botPeer: changed })).toEqual({
		externalEvidence: true,
		botPeer: changed,
	});
});

it("reverses admitted aliases for the worker reply transcript", () => {
	const reconcile = vi.fn(() => ({ delivered: true }));
	const target = { agentId: "runtime-a", status: "active" };
	const mailbox = {
		getReplyAcknowledgementId: () => undefined,
		beginReplyAcknowledgement: () => true,
		commitReplyAcknowledgement: () => true,
	};
	const routing = new WorkerReplyRouting({
		options: { parentSessionId: "parent" },
		sessionRootAddress: "root",
		requireKnownAgent: () => target,
		activityForAgent: () => "active",
		assertIdempotencyTarget: () => {},
		transcript: { reconcileMandatoryControlTranscript: reconcile },
		notifyStateChangedBestEffort: () => {},
	} as never);
	routing.routeWorkerReply(
		{ agentId: "runtime-b" } as never,
		mailbox as never,
		{
			messageId: "request",
			senderAgentId: "runtime-a",
			externalEvidence: true,
			botPeer: pair,
			threadId: "room",
		} as never,
		"answer",
		undefined,
	);
	expect(reconcile).toHaveBeenCalledWith(
		target,
		expect.objectContaining({
			senderAgentId: "runtime-b",
			externalEvidence: true,
			botPeer: { sender: "bob", recipient: "alice" },
			threadId: "room",
		}),
		false,
	);
});

it("reconstructs reversed aliases when a reserved worker reply is retried", () => {
	const replyId = workerAgentMessageId("parent", "peer-reply:runtime-b:request");
	const mailbox = { getReplyAcknowledgementId: () => replyId, beginReplyAcknowledgement: () => true };
	const enqueue = vi.fn(() => {
		throw new Error("stop after admission input");
	});
	const routing = new WorkerReplyRouting({
		options: { parentSessionId: "parent" },
		sessionRootAddress: "root",
		requireKnownAgent: () => ({ agentId: "runtime-a", status: "active" }),
		activityForAgent: () => "active",
		assertIdempotencyTarget: () => {},
		transcript: { reconcileMandatoryControlTranscript: () => ({ delivered: false }) },
		getMailbox: () => ({ enqueueWithReceipt: enqueue }),
		senderTurnOrigin: () => undefined,
	} as never);
	expect(() =>
		routing.routeWorkerReply(
			{ agentId: "runtime-b" } as never,
			mailbox as never,
			{ messageId: "request", senderAgentId: "runtime-a", externalEvidence: true, botPeer: pair } as never,
			"answer",
			replyId,
		),
	).toThrow("stop after admission input");
	expect(enqueue).toHaveBeenCalledWith(
		expect.objectContaining({
			senderAgentId: "runtime-b",
			externalEvidence: true,
			botPeer: { sender: "bob", recipient: "alice" },
		}),
	);
});
