import type { TUI } from "@caupulican/pi-tui";
import { interfaceText } from "../../core/language/interface-text.ts";
import { formatModelFitnessReport, type ModelFitnessReport } from "../../core/research/model-fitness.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { type ForegroundTurnSessionLike, isForegroundTurnLive } from "../../kernel/slash-commands.ts";
import { plainLabel } from "../../presentation/plain-text.ts";
import { canShowInspectionOverlay, showInspectionOverlay } from "./components/inspection-overlay.ts";
import { appendReport, type ReportRenderHost } from "./report-commands.ts";

export type ModelFitnessOutcome =
	| { started: true; model: string; report: ModelFitnessReport }
	| { started: false; skipReason: string };

type StartedModelFitnessOutcome = Extract<ModelFitnessOutcome, { started: true }>;

export interface ModelFitnessPresentationHost extends ReportRenderHost {
	readonly session?: object;
	showStatus(message: string): void;
}

const isForegroundTurnSession = (session: unknown): session is ForegroundTurnSessionLike =>
	typeof session === "object" &&
	session !== null &&
	typeof (session as Partial<ForegroundTurnSessionLike>).isStreaming === "boolean" &&
	typeof (session as Partial<ForegroundTurnSessionLike>).isCompacting === "boolean" &&
	typeof (session as Partial<ForegroundTurnSessionLike>).isRetrying === "boolean";

export function presentModelFitnessOutcome(
	host: ModelFitnessPresentationHost,
	outcome: ModelFitnessOutcome,
): outcome is StartedModelFitnessOutcome {
	if (!outcome.started) {
		harnessLog.debug("ui", "model fitness was skipped", { skipReason: outcome.skipReason });
		host.showStatus(interfaceText().smallCommands.modelFitness.skipped(plainLabel(outcome.skipReason)));
		return false;
	}
	const report = formatModelFitnessReport(outcome.model, outcome.report);
	if (
		isForegroundTurnSession(host.session) &&
		isForegroundTurnLive(host.session) &&
		canShowInspectionOverlay(host.ui)
	) {
		showInspectionOverlay(host.ui as TUI, "/model-fitness", report);
		return true;
	}
	appendReport(host, report);
	return true;
}
