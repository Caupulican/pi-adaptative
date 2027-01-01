// Validate requested evaluation routes before creating sessions or consuming provider quota.
import { join } from "node:path";
import { accountModelCatalogOf, describeAccessProblem } from "../../packages/coding-agent/src/core/model-router/account-models.ts";
import { isLocalExecutionModel } from "../../packages/coding-agent/src/core/models/model-endpoint.ts";
import { ModelRegistry } from "../../packages/coding-agent/src/core/models/model-registry.ts";
import { AuthStorage } from "../../packages/coding-agent/src/core/storage/auth-storage.ts";

export function evaluationModel(registry, ref, hostedOnly) {
	if (typeof ref !== "string" || !/^[^/\s]+\/[^\s]+$/.test(ref))
		throw new Error("Expected provider/model for each model reference");
	const slash = ref.indexOf("/");
	const model = registry.find(ref.slice(0, slash), ref.slice(slash + 1));
	if (model && hostedOnly && isLocalExecutionModel(model)) throw new Error(`Local inference excluded for ${ref}`);
	if (!model || !registry.hasConfiguredAuth(model)) throw new Error(`Model unavailable or missing credentials for ${ref}`);
	return model;
}

export async function preflightEvaluationModels(
	config, ownerDir,
	registry = ModelRegistry.create(AuthStorage.create(join(ownerDir, "auth.json")), join(ownerDir, "models.json")),
	accounts = accountModelCatalogOf(registry),
) {
	const refs = [...new Set([config.model, ...(config.candidates ?? []), ...(config.probeWorker ? [config.probeWorker] : [])])];
	const models = refs.map((ref) => evaluationModel(registry, ref, config.hostedOnly));
	// Codex can list account entitlements without generating a response. Unknown remains usable.
	if (models.some((model) => model.provider === "openai-codex")) await accounts.ready(undefined, "openai-codex", true);
	for (const [index, model] of models.entries()) {
		if (describeAccessProblem(model, registry, accounts))
			throw new Error(`Evaluation model ${refs[index]} is unavailable on the configured account. Choose an offered model before running trials.`);
	}
}
