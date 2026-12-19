/**
 * Scout model admission: the model the context scout runs on, chosen by the scout setting (an explicit model, or `auto` for
 * the fast-context model) and admitted only when its fitness, tool probe and credentials allow a scout to run. A refusal is
 * returned as a plain failure reason; an admitted model comes with the auth and tool-call protocol its requests use.
 */
import type { Api, Model } from "@caupulican/pi-ai";
import { evaluateModelFitness, formatFitnessVerdict } from "./model-router/fitness-gate.ts";
import { ModelAdaptationStore } from "./models/adaptation-store.ts";
import { FitnessStore } from "./models/fitness-store.ts";
import { formatModelRef } from "./models/model-identity.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import { resolveCliModel } from "./models/model-resolver.ts";
import { resolveModelToolProtocol } from "./models/model-tool-protocol.ts";

export async function resolveScoutModel(
	modelRegistry: ModelRegistry,
	modelSetting: string,
	agentDir: string,
	isModelExhausted: (model: Model<Api>) => boolean = () => false,
	textProtocolOverride?: boolean,
) {
	const model =
		modelSetting === "auto"
			? findFastContextModel(modelRegistry)
			: resolveCliModel({ cliModel: modelSetting, modelRegistry }).model;
	if (!model) {
		return { failure: `no scout model matched ${modelSetting}` };
	}
	const modelRef = formatModelRef(model);
	if (isModelExhausted(model)) {
		return { failure: `${modelRef} exhausted: quota` };
	}
	const adaptation = ModelAdaptationStore.forAgentDir(agentDir).get(modelRef);
	const protocolResolution = resolveModelToolProtocol({
		model,
		settingsOverride: textProtocolOverride,
		adaptation,
	});
	if (modelSetting === "auto") {
		const fitness = FitnessStore.forAgentDir(agentDir).createReportLookup();
		const verdict = evaluateModelFitness("scout_auto", model, fitness);
		if (!verdict.fit) {
			return verdict.reason === "unprobed"
				? { failure: `${modelRef} unprobed — run /fitness before auto-selection` }
				: { failure: `${modelRef} ${formatFitnessVerdict(verdict)}` };
		}
		const toolProbe = adaptation.toolProbe;
		if (!toolProbe) {
			return { failure: `${modelRef} unprobed — run /toolprobe before auto-selection` };
		}
		if (toolProbe.status === "none") {
			return { failure: `${modelRef} unfit (real tool execution: none)` };
		}
		if (toolProbe.status === "native" && toolProbe.nativeGrade !== "task") {
			return {
				failure: `${modelRef} unfit (real tool execution: native ${toolProbe.nativeGrade ?? "ungraded"})`,
			};
		}
		if (toolProbe.status === "text-protocol" && !protocolResolution.protocol) {
			return { failure: `${modelRef} unfit (real tool execution: phone calibration unavailable)` };
		}
	}
	const auth = await modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) {
		return { failure: auth.error ?? `no usable auth for scout model ${modelRef}` };
	}
	return {
		model,
		apiKey: auth.apiKey,
		headers: auth.headers,
		credentialHeaders: auth.credentialHeaders,
		providerRequestContext: auth.providerRequestContext,
		providerAccountKey: auth.providerAccountKey,
		textToolCallProtocol: protocolResolution.protocol,
	};
}

function findFastContextModel(modelRegistry: ModelRegistry) {
	return modelRegistry.getAll().find((model) => {
		const text = `${formatModelRef(model)} ${model.name}`.toLowerCase();
		return text.includes("fastcontext");
	});
}
