/** Materialize a worker plan from its host's current scope and optional goal ceiling. */
import type { OrchestrationProfile } from "../orchestration/contracts.ts";
import { envelopeCostBudget } from "../orchestration/risk-budget.ts";
import type { ResolvedWorkerDelegationSettings } from "../settings/settings-schema.ts";
import { SYSTEM_ONE_TOOL_NAME } from "../system-one/tool-names.ts";
import { BOT_MESSAGE_TOOL_NAME } from "./bot-message-contract.ts";
import { goalScopedWorkerHostScope } from "./goal-worker-ceiling.ts";
import type { WorkerDelegationControllerDeps } from "./worker-delegation-controller.ts";
import { buildWorkerExecutionPlan, type WorkerExecutionPlan } from "./worker-execution-policy.ts";
import { type WorkerLanePlacement, workerHostScope } from "./worker-parent-ceiling.ts";

export function workerToolAdapterNames(host: WorkerDelegationControllerDeps): readonly string[] {
	const active = new Set(host.getForegroundToolNames?.() ?? host.getCapabilityEnvelope()?.allowedTools ?? []);
	const names: string[] = [];
	if (host.createBotMessageDirectory) names.push(BOT_MESSAGE_TOOL_NAME);
	if (active.has("artifact_retrieve") && host.getArtifactStore) names.push("artifact_retrieve");
	if (active.has("skill") && host.getSkillReadBroker) names.push("skill");
	if (active.has("skill_audit") && host.getSkillAuditSource) names.push("skill_audit");
	if (active.has("run_toolkit_script")) names.push("run_toolkit_script");
	if (active.has(SYSTEM_ONE_TOOL_NAME)) names.push(SYSTEM_ONE_TOOL_NAME);
	return names;
}

export function buildWorkerHostExecutionPlan(
	host: WorkerDelegationControllerDeps,
	profile: OrchestrationProfile,
	settings: ResolvedWorkerDelegationSettings,
	executionCwd: string | undefined,
	goalRoots: readonly string[] | undefined,
	lanes: WorkerLanePlacement | undefined,
): WorkerExecutionPlan {
	return buildWorkerExecutionPlan({
		yolo: host.getSettingsManager().getEdgeSettings().mode === "yolo",
		profile,
		settings,
		cwd: host.getCwd(),
		executionCwd,
		foregroundBudget: envelopeCostBudget(host.getCapabilityEnvelope()),
		workerToolAdapterNames: workerToolAdapterNames(host),
		...goalScopedWorkerHostScope(workerHostScope(host, executionCwd ?? profile.workspacePath, lanes), goalRoots),
	});
}
