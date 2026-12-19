import { FitnessStore } from "../models/fitness-store.ts";
import { formatModelRef } from "../models/model-identity.ts";
import { type ModelResolverModelSource, resolveConfiguredModel } from "../models/model-resolver.ts";
import { evaluateModelFitness, formatFitnessFailure, routerSurfaceForTier } from "./fitness-gate.ts";
import type { ModelRouterStatusSettings } from "./status.ts";

export function collectModelRouterConfigDiagnostics(
	settings: ModelRouterStatusSettings,
	modelRegistry: ModelResolverModelSource,
	agentDir?: string,
): string[] {
	if (!settings.enabled) return [];
	const fitness =
		settings.fitnessGate && agentDir ? FitnessStore.forAgentDir(agentDir).createReportLookup() : undefined;
	const diagnostics: string[] = [];
	const admitted = [];
	for (const tier of ["cheap", "medium", "expensive"] as const) {
		const pattern = settings[`${tier}Model`];
		const label = `Model router ${tier} model`;
		if (!pattern) {
			if (settings.selectionMode === "manual") {
				diagnostics.push(`${label} is unset; configure modelRouter.${tier}Model or disable modelRouter.enabled.`);
			}
			continue;
		}
		const selected = resolveConfiguredModel(pattern, modelRegistry);
		if (selected.cause === "unresolved") diagnostics.push(`${label} is unresolved: ${pattern}.`);
		else if (selected.cause === "unauthed") {
			diagnostics.push(`${label} is missing auth: ${formatModelRef(selected.candidate)}.`);
		} else if (fitness) admitted.push({ tier, label, model: selected.model });
	}
	if (!fitness) return diagnostics;
	for (const { tier, label, model } of admitted) {
		const verdict = evaluateModelFitness(routerSurfaceForTier(tier), model, fitness);
		if (verdict.fit) continue;
		const modelRef = formatModelRef(model);
		diagnostics.push(
			verdict.reason === "unprobed"
				? `${label} is unprobed for the fitness gate: ${modelRef}.`
				: `${label} is unfit for the fitness gate: ${modelRef} (${formatFitnessFailure(verdict)}).`,
		);
	}
	return diagnostics;
}
