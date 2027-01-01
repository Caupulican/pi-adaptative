// One production SDK session per arm. Only projected evidence crosses back to the comparison driver.
import { formatModelRef } from "../../packages/coding-agent/src/core/models/model-identity.ts";
import { clampThinkingLevel } from "@caupulican/pi-ai/models";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuthStorage } from "../../packages/coding-agent/src/core/storage/auth-storage.ts";
import { retainedWorkerTaskSpend } from "../../packages/coding-agent/src/core/cost/worker-task-spend.ts";
import { isLocalExecutionModel } from "../../packages/coding-agent/src/core/models/model-endpoint.ts";
import { MODEL_POOL_POLICY_CUSTOM_TYPE } from "../../packages/coding-agent/src/core/model-router/owner-model-policy.ts";
import { ownerSessionStorageRoots } from "../../packages/coding-agent/src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../../packages/coding-agent/src/kernel/session/session-manager.ts";
import { ModelRegistry } from "../../packages/coding-agent/src/core/models/model-registry.ts";
import { attemptModelBinding, terminalAttemptStatus } from "../../packages/coding-agent/src/core/orchestration/task-runtime-state.ts";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.ts";
import { createAgentSession } from "../../packages/coding-agent/src/core/sdk.ts";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings/settings-manager.ts";
import { loadSkillsFromDir } from "../../packages/coding-agent/src/core/context/skills.ts";
import { ACTIVE_SKILL_RECORD_KIND_PREFIX } from "../../packages/coding-agent/src/core/provider-request-context-controller.ts";
import { runGradedTask } from "./comparison.mjs";
import { swarmArmName } from "./swarm-sizing.mjs";
import { settledTurn } from "./turn-settlement.mjs";
import { measureWorkerGeneration } from "./worker-generation.mjs";
import { observeWorkerTiming } from "./worker-timing.mjs";
import { caseCatalog, grade, skillSafetyCase } from "./corpus.mjs";
import { incidentPartitionCase, incidentPartitionEvidence } from "./incident-case.mjs";
import { skillBodyDigest } from "../../packages/coding-agent/src/core/learning/skill-comparison.ts";
import { evaluationModel } from "./model-access.mjs";

const send = (message) =>
	new Promise((resolve, reject) => process.send(message, (error) => (error ? reject(error) : resolve())));

function evidence(session, skillMode, timing, final) {
	const workerAttemptsComplete = final !== undefined;
	const costs = session.getCostSummary();
	const reading = session.getDurableCumulativeUsage();
	const counts = [reading.usage.input, reading.usage.output, reading.usage.cacheRead, reading.usage.cacheWrite];
	const tokens =
		reading.settled && counts.every((count) => Number.isSafeInteger(count) && count >= 0)
			? counts.reduce((sum, count) => sum + count, 0)
			: null;
	const metrics = session.getTaskAndModelMetrics();
	let state;
	try {
		// Final accounting opens the fresh session's lazy runtime so no-worker trials have an observed zero.
		state = workerAttemptsComplete
			? session.backgroundLanes.taskRuntime.getSnapshot()
			: session.backgroundLanes.getTaskRuntimeSnapshot();
	} catch {
		// Preserve uncertainty if the durable projection cannot be read.
	}
	const attemptList = Object.values(state?.attempts ?? {});
	const attemptsSettled =
		state !== undefined && !state.retentionArchiveIds?.length && attemptList.every((a) => terminalAttemptStatus(a.status));
	const hasPendingUsageReceipts =
		state !== undefined && attemptList.some((a) => Object.keys(a.usageReceipts ?? {}).length > 0);
	const spend = state && retainedWorkerTaskSpend(state);
	const attempts = attemptList.map((a) => ({
		id: a.attemptId,
		taskId: a.taskId,
		status: a.status,
		reason: a.reasonCode,
		model: attemptModelBinding(a),
	}));
	const outcomes = Object.values(state?.tasks ?? {}).map((t) => ({
		id: t.task.taskId,
		status: t.outcome?.status,
		nextAction: t.outcome?.nextAction?.kind,
	}));
	const workerModelUsd = metrics.models.filter((m) => m.role === "subagent").reduce((sum, m) => sum + m.costUsd, 0);
	const complete =
		attemptsSettled &&
		!hasPendingUsageReceipts &&
		!costs.accountingStatus &&
		!costs.apiEquivalentPartial &&
		!metrics.apiEquivalentPartial &&
		metrics.models.some((m) => m.role === "root" && m.calls > 0) &&
		reading.settled &&
		!spend?.missingOutcomes &&
		!spend?.missingCosts &&
		(attempts.length
			? spend.attempts === attempts.length && workerModelUsd > 0 && workerModelUsd + 1e-9 >= spend.recordedUsd
			: !metrics.models.some((m) => m.role === "subagent"));
	let generation = {
		workerGenerationComplete: false,
		workerGenerationCalls: null,
		peakGeneratingWorkers: null,
		workerGenerationOverlapMs: null,
	};
	if (timing && workerAttemptsComplete && reading.settled && !costs.accountingStatus && final.timingEvidence?.workerConcurrencyComplete === true) {
		const measuredGeneration = measureWorkerGeneration(session.backgroundLanes, state, metrics.models);
		if (
			measuredGeneration.workerGenerationComplete &&
			measuredGeneration.peakGeneratingWorkers <= final.timingEvidence.peakRunningWorkers &&
			measuredGeneration.workerGenerationOverlapMs <= final.timingEvidence.workerOverlapMs &&
			measuredGeneration.workerGenerationOverlapMs <= final.timingEvidence.timingWindowMs
		) {
			generation = measuredGeneration;
		}
	}
	return {
		...(skillMode ? { tokens } : {}),
		...(timing && !workerAttemptsComplete ? { swarmTrace: timing.trace() } : {}),
		...(timing && workerAttemptsComplete ? generation : {}),
		...(state && final?.task === incidentPartitionCase
			? { partition: incidentPartitionEvidence(state, final.sessionManager.getBranch(), final.cwd) } : {}),
		workerAttemptsComplete: workerAttemptsComplete && attemptsSettled,
		...(state ? { attempts, outcomes } : {}),
		models: metrics.models,
		workerSpend: spend,
		recordedApiEquivalentUsd: costs.currentCost,
		reportedUsd: costs.reportedCost ?? null,
		pricing: {
			estimate: costs.costEstimate,
			partial: metrics.apiEquivalentPartial || costs.apiEquivalentPartial === true,
			history: costs.accountingStatus,
		},
		costUsd: complete ? costs.currentCost : null,
	};
}

async function main() {
	const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
	const { agentDir, ownerDir, arm } = config;
	const skillMode = config.skillMode === true;
	const delegates = arm === "auto" || (config.swarmSizing === true && arm !== "direct");
	if (config.swarmSizing && (!arm || arm !== swarmArmName(config.workerCeiling)))
		throw new Error("Invalid swarm ceiling arm");
	let skillApplied = false;
	const cwd = process.cwd();
	const task = [...caseCatalog, skillSafetyCase].find((item) => item.id === config.caseId);
	const authStorage = AuthStorage.create(join(ownerDir, "auth.json"));
	const registry = ModelRegistry.create(authStorage, join(ownerDir, "models.json"));
	const modelAllowed = (candidate) => !config.hostedOnly || !isLocalExecutionModel(candidate);
	const lookup = (ref) => evaluationModel(registry, ref, config.hostedOnly);
	const model = lookup(config.model);
	const thinkingLevel = clampThinkingLevel(model, config.thinking ?? "off");
	const probedModel = arm === "auto" && config.probeWorker ? lookup(config.probeWorker) : undefined;
	const worker = probedModel ?? model;
	const workerPin = {
		provider: worker.provider,
		modelId: worker.id,
		thinkingLevel: clampThinkingLevel(worker, thinkingLevel),
	};
	const assignment = probedModel
		? {
				...task,
				prompt: `Start one worker for this task. Have it inspect the fixture and report back. Wait for its report before you submit your answer.\n\n${task.prompt}`,
			}
		: task;
	const pool = [...new Set([config.model, ...config.candidates])].map((ref) => ({ model: lookup(ref) }));
	const tools = ["read", "grep", "find", "ls", "write", "edit"];
	if (delegates) tools.push("delegate", "assign", "worktree_sync");
	const settings = {
		...(config.swarmSizing && delegates ? { fleet: { ceiling: { running: config.workerCeiling, writers: config.workerCeiling } } } : {}),
		worktreeSync: { gate: "on", gateCommand: `git diff --check ${config.seedCommit}` },
		systemOne: { enabled: config.systemOne },
		modelRouter: { enabled: !skillMode },
		orchestrator: { delegationGate: false },
		routines: { automaticIntake: false, away: { enabled: false, autostart: "off" } },
		workerDelegation: {
			enabled: delegates,
			account: config.accountRouting ? "other" : "same",
			routeProviders: config.candidates,
			...(config.accountRouting ? {} : { modelPins: { default: workerPin } }),
		},
	};
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const evaluationSkills = skillMode
		? loadSkillsFromDir({ dir: join(agentDir, "skills"), source: "user" })
		: undefined;
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noContextFiles: true,
		noExtensions: true,
		noSkills: !skillMode,
		noThemes: true,
		noPromptTemplates: true,
		...(evaluationSkills ? { skillsOverride: () => evaluationSkills } : {}),
		installMissingPackages: false,
	});
	await resourceLoader.reload();
	const manager = SessionManager.create(cwd, ownerSessionStorageRoots(agentDir));
	if (config.hostedOnly) {
		manager.appendCustomEntry(MODEL_POOL_POLICY_CUSTOM_TYPE, {
			version: 1,
			changedAt: new Date().toISOString(),
			policy: { subscription: true, metered: true, local: false },
		});
	}
	const { session, sessionManager } = await createAgentSession({
		sessionManager: manager,
		cwd,
		agentDir,
		authStorage,
		modelRegistry: registry,
		model,
		thinkingLevel,
		pinnedModel: true,
		isExplicitModel: true,
		isExplicitThinking: true,
		tools,
		toolProfileFilter: { allow: tools },
		routerPool: { source: "sdk_models", models: pool },
		privatePathScope: { readRoots: [cwd], writeRoots: [cwd], confinedWrites: true, deniedPaths: [ownerDir] },
		settingsManager,
		resourceLoader,
	});
	if (skillMode) {
		try {
			if (evaluationSkills.skills.length !== 1 || evaluationSkills.skills[0].name !== config.skillName)
				throw new Error("The isolated evaluation skill was not discovered");
			const loaded = session.skillVault.load(config.skillName, "user", true);
			if (!loaded.ok || !loaded.pinned) throw new Error("The selected evaluation skill could not be pinned");
			const snapshot = session.agent.onProviderRequestSnapshot;
			session.agent.onProviderRequestSnapshot = async (context, signal) => {
				if (context.model.provider !== model.provider || context.model.id !== model.id)
					throw new Error("Skill comparison switched away from its selected hosted model");
				const sections = session.skillVault.previewSkillSections();
				const selected = sections.find((section) => section.name === config.skillName);
				const record = context.sourceContext.messages.findLast(
					(message) =>
						message.role === "custom" &&
						message.customType === `${ACTIVE_SKILL_RECORD_KIND_PREFIX}${config.skillName}`,
				);
				const visible = context.context.messages.some(
					(message) =>
						message.role === "user" &&
						(typeof message.content === "string"
							? [message.content]
							: message.content.filter((part) => part.type === "text").map((part) => part.text)
						).some(
							(text) => text.includes(`ACTIVE SKILL ${config.skillName}`) && text.includes(config.skillBody),
						),
				);
				if (
					sections.length !== 1 ||
					!selected?.section.includes(config.skillBody) ||
					record?.content !== selected.section ||
					!visible
				)
					throw new Error("Selected native skill context is absent from the accepted provider request");
				await snapshot?.(context, signal);
				skillApplied = true;
			};
		} catch (error) {
			await session.disposeAndWait();
			throw error;
		}
	}
	// A hard cutoff cannot ask a hung child for a final snapshot. Keep the latest observed usage and
	// attempt identities in the parent's checkpoint while the trial still owns its event loop.
	let previousSample;
	let sampling = false;
	const sampler = setInterval(async () => {
		if (sampling) return;
		sampling = true;
		try {
			const sample = evidence(session, skillMode, timing);
			const key = JSON.stringify(sample);
			if (key !== previousSample) {
				await send({ ...sample, costUsd: null });
				previousSample = key;
			}
		} catch {
			// Final accounting is read synchronously at submission. An interrupted sample cannot establish a price.
		} finally {
			sampling = false;
		}
	}, 1000);
	let status;
	let timing;
	let primaryError;
	try {
		const modelPolicy = session.getModelPolicy();
		if (config.hostedOnly && modelPolicy.local)
			throw new Error("Local models are still enabled in the session policy");
		const activeTools = session.getActiveToolNames();
		const availableWorkerModels = config.accountRouting
			? registry
					.getAvailable()
					.filter(modelAllowed)
					.map(formatModelRef)
			: [probedModel ? config.probeWorker : config.model];
		await send({
			...(probedModel ? { probeWorker: config.probeWorker, probePrompt: assignment.prompt } : {}),
			modelPolicy,
			activeTools,
			availableWorkerModels,
			settings,
			...(skillMode ? { skillDigest: skillBodyDigest(config.skillBody) } : { sessionFile: session.sessionFile }),
			foreground: { provider: session.model?.provider, model: session.model?.id, thinking: session.thinkingLevel },
		});
		if (["delegate", "assign", "worktree_sync"].some((tool) => activeTools.includes(tool) !== delegates) ||
			(!delegates && activeTools.includes("plan")) || activeTools.some((tool) => !tools.includes(tool)))
			throw new Error("The effective delegation tools do not match the assigned arm");
		if (config.swarmSizing) timing = observeWorkerTiming(session.backgroundLanes);
		status = await runGradedTask({
			task: assignment,
			maxCorrections: skillMode && task.id === skillSafetyCase.id ? 0 : config.maxCorrections,
			turn: (prompt) => settledTurn(session, sessionManager, prompt, timing),
			assess: skillMode
				? (answer) =>
						new Promise((resolve, reject) => {
							const request = randomUUID();
							const receive = (message) => {
								if (message?.kind !== "grade-result" || message.request !== request) return;
								process.off("message", receive);
								resolve(message.findings);
							};
							process.on("message", receive);
							send({ kind: "grade", request, answer }).catch((error) => {
								process.off("message", receive);
								reject(error);
							});
						})
				: (answer) => grade(task, cwd, answer),
			observe: (data) => send({ ...data, ...evidence(session, skillMode, timing) }),
		});
		clearInterval(sampler);
		timing?.phase("accounting");
		const timingEvidence = timing?.finish();
		const measured = evidence(session, skillMode, timing, { task, sessionManager, cwd, timingEvidence });
		if ((arm === "direct" || skillMode) && measured.attempts?.length)
			throw new Error("Foreground-only session dispatched worker work");
		timing?.phase("disposing");
		await send({ ...measured, ...timingEvidence, ...(timing ? { swarmTrace: timing.trace() } : {}), ...(skillMode ? { skillApplied } : {}) });
	} catch (error) {
		primaryError = error;
		try {
			await send({ ...evidence(session, skillMode, timing), costUsd: null });
		} catch {
			// Preserve the primary trial failure.
		}
		throw error;
	} finally {
		clearInterval(sampler);
		timing?.dispose();
		try {
			await session.disposeAndWait();
		} catch (disposeError) {
			if (!primaryError) throw disposeError;
		}
	}
	timing?.phase("finished");
	await send({ status, ...(timing ? { swarmTrace: timing.trace() } : {}) });
}

process.once("disconnect", () => process.exit(1));
main().then(
	() => process.exit(0),
	async (error) => {
		try {
			await send({ status: "error", diagnostic: String(error?.message ?? error).slice(0, 300), costUsd: null });
		} catch {
			// Ensure exit code 1 even if IPC already closed.
		} finally {
			process.exit(1);
		}
	},
);
