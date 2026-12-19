import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WorkerLifecycle } from "../../src/core/delegation/worker-lifecycle.ts";
import { createWorkerExecutionContract } from "../../src/core/orchestration/worker-execution-contract.ts";
import { ownerOrchestrationHome } from "../../src/core/storage/agent-paths.ts";

export const ROOT_AGENT = "root-agent";
export const sessionId = "tree-admission-session";
export const now = "2026-11-12T00:00:00.000Z";

export function executionContract(maxAttempts: number) {
	const profile = {
		schemaVersion: 1 as const,
		profileId: "root-budget-fixture",
		description: "Root profile for a durable worker tree budget test.",
		role: "explorer" as const,
		modelPolicy: {
			mode: "fixed" as const,
			candidates: [{ provider: "fixture", modelId: "model", thinkingLevel: "off" as const }],
		},
		capabilityCeiling: [],
		toolNames: [],
		resourceProfileNames: [],
		dispatchProfileIds: [],
		budget: { maxAttempts },
		maxConcurrent: 1,
		leaseTtlMs: 60_000,
		requireIndependentVerification: false,
		createdAt: now,
		updatedAt: now,
	};
	return createWorkerExecutionContract({
		worker: {
			profile,
			modelBinding: { provider: "fixture", modelId: "model", thinkingLevel: "off" },
			authority: {
				cwd: "/workspace",
				capabilities: [],
				toolNames: [],
				readPaths: ["/workspace"],
				writePaths: [],
				deniedPaths: [],
				budget: { maxAttempts },
			},
			resourcePointers: [],
		},
	});
}

export function openWorkerLifecycle(directory: string): WorkerLifecycle {
	return new WorkerLifecycle({
		orchestrationHome: ownerOrchestrationHome(directory),
		sessionId,
		now: () => Date.parse(now),
	});
}

export function lifecycleFor(maxAttempts: number) {
	const directory = mkdtempSync(path.join(tmpdir(), "pi-worker-lifecycle-"));
	const lifecycle = openWorkerLifecycle(directory);
	const handle = startWorker(lifecycle, ROOT_AGENT, maxAttempts);
	return { lifecycle, directory, handle };
}

export function startWorker(lifecycle: WorkerLifecycle, agentId: string, maxAttempts: number) {
	const resumeContext = {
		provider: "pi" as const,
		sessionId,
		cwd: "/workspace",
		resourceProfileNames: [],
		contextPointers: [],
	};
	lifecycle.ensureAgent({ agentId, role: "explorer", resumeContext });
	lifecycle.prepare(
		{
			instructions: "Root task",
			executionContract: executionContract(maxAttempts),
			requiredCapabilities: [],
		},
		agentId,
	);
	return startTask(lifecycle, agentId, agentId, maxAttempts);
}

export function startTask(lifecycle: WorkerLifecycle, taskId: string, agentId: string, maxAttempts: number) {
	const attempt = lifecycle.getActiveAttempt(taskId)!;
	const objectiveId = lifecycle.getTaskRuntimeSnapshot().tasks[taskId]!.task.objectiveId;
	lifecycle.bindGrant(attempt.attemptId, {
		schemaVersion: 1,
		grantId: `grant-${attempt.attemptId}`,
		objectiveId,
		taskId,
		attemptId: attempt.attemptId,
		subjectId: agentId,
		role: "explorer",
		capabilities: [],
		allowedTools: [],
		resources: [],
		readPaths: [],
		writePaths: [],
		deniedPaths: [],
		budget: { maxAttempts },
		policyVersion: "fixture",
		decisionTrace: [],
		issuedAt: now,
	});
	return lifecycle.startAgent(taskId, agentId, 60_000);
}
