import { interfaceText } from "../../core/language/interface-text.ts";
import { formatModelFitnessReport, type ModelFitnessReport } from "../../core/research/model-fitness.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { plainLabel } from "../../presentation/plain-text.ts";
import { appendReport, type ReportRenderHost } from "./report-commands.ts";

export type ModelFitnessOutcome =
	| { started: true; model: string; report: ModelFitnessReport }
	| { started: false; skipReason: string };

type StartedModelFitnessOutcome = Extract<ModelFitnessOutcome, { started: true }>;

export interface ModelFitnessPresentationHost extends ReportRenderHost {
	showStatus(message: string): void;
}

export function presentModelFitnessOutcome(
	host: ModelFitnessPresentationHost,
	outcome: ModelFitnessOutcome,
): outcome is StartedModelFitnessOutcome {
	if (!outcome.started) {
		harnessLog.debug("ui", "model fitness was skipped", { skipReason: outcome.skipReason });
		host.showStatus(interfaceText().smallCommands.modelFitness.skipped(plainLabel(outcome.skipReason)));
		return false;
	}
	appendReport(host, formatModelFitnessReport(outcome.model, outcome.report));
	return true;
}
