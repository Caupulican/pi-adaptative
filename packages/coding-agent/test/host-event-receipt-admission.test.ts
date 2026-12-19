import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WorkerAgentMailbox } from "../src/core/delegation/worker-agent-control.ts";
import { ciThreadKey, createCiAttemptTerminalEvent } from "../src/core/events/host-event-contract.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { retainWorkerReceiptAdmission } from "../src/core/orchestration/worker-receipt-origin.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

it("reads the locked projection during host event and mailbox admission without repeating guards on replay", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-host-event-admission-"));
	const orchestrationHome = ownerOrchestrationHome(home.path);
	const now = Date.parse("2026-11-05T00:00:00.000Z");
	const store = new OrchestrationEventStore({
		orchestrationHome,
		sessionId: "parent",
		now: () => new Date(now).toISOString(),
	});
	const runtime = new DurableTaskRuntime({ store, now: () => now });
	const subject = { host: "github.com", repositoryId: 501, workflowId: 601, headSha: "a".repeat(40) };
	const objective = runtime.createObjective({ title: "Inspect CI", description: "Review evidence" });
	const { attempt } = runtime.prepareTaskAttempt(
		{
			taskId: "task",
			objectiveId: objective.objectiveId,
			title: "Inspect",
			description: "Read",
			role: "implementer",
			subscriptions: [{ threadKey: ciThreadKey(subject), subject, wake: "never" }],
		},
		{ taskId: "task", profileId: "reader", instructions: "Read", resourcePointerIds: [] },
		"grant",
	);
	const sessionFile = join(home.path, "worker.jsonl");
	runtime.registerAgent({
		agentId: "worker",
		role: "implementer",
		resumeContext: {
			provider: "pi",
			sessionId: "worker-session",
			sessionFile,
			cwd: home.path,
			resourceProfileNames: [],
			contextPointers: [],
		},
	});
	const lease = runtime.leaseAttempt(attempt.attemptId, "worker", 60_000, "worker");
	runtime.startAttempt(attempt.attemptId, lease.leaseId, lease.fencingToken);
	const source = { sourceId: "ci", sourceEpoch: "epoch", scopeVersion: 1 };
	const events = runtime.hostEvents;
	const lifetime = events.openSourceLifetime();
	events.registerSource({ ...source, subjects: [subject], rootSubjects: [], startingSequence: 1 }, lifetime);
	events.beginCatchUp({ ...source, generation: 1 }, lifetime);
	const event = createCiAttemptTerminalEvent({
		identity: {
			provider: "github-actions",
			host: subject.host,
			repositoryId: 501,
			workflowId: 601,
			runId: 701,
			runNumber: 1,
			runAttempt: 1,
		},
		headSha: subject.headSha,
		conclusion: "failure",
		workflowPath: ".github/workflows/ci.yml",
		observedAt: "2026-11-05T00:00:00.000Z",
		runUrl: "https://github.com/example/repo/actions/runs/701",
	});
	const envelope = { sourceId: source.sourceId, sourceEpoch: source.sourceEpoch, sourceSequence: 1, event };
	const origin = { sessionId: "parent", leafId: "owner" };
	let guardReads = 0;
	let expectedOrdinal = store.lastCommittedOrdinal();
	const guard = () => {
		guardReads++;
		const snapshot = runtime.getSnapshot();
		expect(snapshot.lastOrdinal).toBe(expectedOrdinal);
		expect(snapshot.eventSources.ci).toBeDefined();
		expect(snapshot.attempts[attempt.attemptId]?.status).toBe("running");
	};
	retainWorkerReceiptAdmission(origin, guard);
	const context = { consumerId: "parent", origin, lifetime };
	const receipt = events.accept(envelope, context);
	expect(guardReads).toBe(1);
	expect(events.accept(envelope, context)).toEqual(receipt);
	expect(guardReads).toBe(1);
	expectedOrdinal = store.lastCommittedOrdinal();
	const seal = {
		...source,
		generation: 1,
		throughSequence: 1,
		observations: [
			{
				subject,
				runId: 701,
				runNumber: 1,
				runAttempt: 1,
				status: "completed" as const,
				conclusion: "failure" as const,
				eventId: event.eventId,
				sourceSequence: 1,
			},
		],
	};
	events.seal(seal, context);
	expect(guardReads).toBe(2);
	events.seal(seal, context);
	expect(guardReads).toBe(2);
	const delivery = events
		.getEvent(event.eventId)!
		.deliveryIds.map((id) => events.getDelivery(id)!)
		.find((item) => item.target.kind === "task")!;
	const content = "CI failed.";
	const binding = events.bindDelivery(
		delivery.deliveryId,
		{
			taskId: "task",
			attemptId: attempt.attemptId,
			agentId: "worker",
			leaseId: lease.leaseId,
			fencingToken: lease.fencingToken,
			sessionId: "worker-session",
			sessionFile,
		},
		sha256Hex(content),
	);
	const retainedOrigin = events.getEvent(event.eventId)!.origin;
	retainWorkerReceiptAdmission(retainedOrigin, guard);
	expectedOrdinal = store.lastCommittedOrdinal();
	const mailbox = new WorkerAgentMailbox({
		agentDir: home.path,
		orchestrationHome,
		parentSessionId: "parent",
		agentId: "worker",
	});
	const first = mailbox.enqueueHostEvent(binding, content, events);
	expect(first).toMatchObject({ status: "retained", created: true });
	expect(guardReads).toBe(3);
	const replay = mailbox.enqueueHostEvent(binding, content, events);
	expect(replay).toMatchObject({ status: "retained", created: false, messageId: first.messageId });
	expect(guardReads).toBe(3);
	expect(events.getDelivery(delivery.deliveryId)?.mailboxAccepted).toBe(true);
	expect(mailbox.getResourceSnapshot().pendingMessageIds).toEqual([binding.messageId]);
	events.closeSourceLifetime(lifetime);
});
