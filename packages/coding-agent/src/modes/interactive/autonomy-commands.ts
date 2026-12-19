/** Interactive commands for autonomy, manual learning and review of learner proposals. */

import type { AgentSession } from "../../core/agent-session.ts";
import { formatAutonomyDiagnostics } from "../../core/autonomy/status.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import {
	applyApprovedAgentsMdProposal,
	formatAgentsMdStewardshipProposal,
	rejectAgentsMdProposal,
	reviewAgentsMdStewardship,
} from "../../core/learning/agents-md-stewardship.ts";
import { AUTONOMY_AUTO_LEARN_PRESETS } from "../../core/learning/auto-learn-settings.ts";
import type {
	AutonomyMode,
	AutonomySettings,
	ResolvedEdgeSettings,
	ResolvedLearningPolicySettings,
} from "../../core/settings/settings-schema.ts";
import { getAgentDir } from "../../core/storage/runtime-config.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { plainLabel } from "../../presentation/plain-text.ts";
import type { AutoLearnController } from "./auto-learn-controller.ts";
import { presentModelFitnessOutcome } from "./model-fitness-presentation.ts";
import { appendReport, type ReportRenderHost } from "./report-commands.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface AutonomyCommandsSettingsSource {
	getAutonomySettings(): Required<AutonomySettings>;
	getLearningPolicySettings?(): ResolvedLearningPolicySettings;
	getEdgeSettings?(): ResolvedEdgeSettings;
}

export interface AutonomyHost extends ReportRenderHost {
	readonly session: AgentSession;
	readonly settingsManager: AutonomyCommandsSettingsSource;
	showStatus(message: string): void;
	readonly autoLearn: Pick<
		AutoLearnController,
		| "applyAutonomyMode"
		| "launchManualAutoLearn"
		| "formatAutoLearnStatus"
		| "getEffectiveAutoLearnSettings"
		| "getRunStatus"
		| "getAutoLearnDataDir"
		| "describeSkillComparison"
		| "exportSkillComparison"
		| "reofferSkillComparison"
	>;
}

export function formatAutonomyStatus(host: Pick<AutonomyHost, "settingsManager" | "autoLearn">): string {
	const words = interfaceText().autonomyCommands.autonomy;
	const autonomy = host.settingsManager.getAutonomySettings();
	const settings = host.autoLearn.getEffectiveAutoLearnSettings();
	const { summary } = host.autoLearn.getRunStatus(settings);
	const safety = autonomy.mode === "full" ? words.authorityFull : words.authorityGated;
	return [
		words.statusTitle,
		words.mode(autonomy.mode, autonomy.mode === "full"),
		words.goalLoopRounds(autonomy.maxStallTurns),
		words.autoLearn(settings.enabled, settings.model, settings.applyHighConfidence),
		summary,
		words.learningAuthority(safety),
		words.executionAuthority,
		words.auditDir(host.autoLearn.getAutoLearnDataDir()),
		words.presets,
	].join("\n");
}

export function handleAutonomyCommand(host: AutonomyHost, text: string): void {
	const words = interfaceText().autonomyCommands.autonomy;
	const action = text.slice("/autonomy".length).trim() || "status";
	if (Object.hasOwn(AUTONOMY_AUTO_LEARN_PRESETS, action)) {
		const mode = action as AutonomyMode;
		host.autoLearn.applyAutonomyMode(mode);
		host.showStatus(words.modeSet(mode, mode === "full"));
		return;
	}
	if (action === "status") {
		appendReport(host, formatAutonomyStatus(host));
		return;
	}
	if (action === "diagnostics") {
		appendReport(host, formatAutonomyDiagnostics(host.session.getAutonomyDiagnosticSnapshot()));
		return;
	}
	if (action.startsWith("rollback")) {
		const auditId = action.slice("rollback".length).trim();
		if (!auditId) {
			host.showStatus(words.rollbackUsage);
			return;
		}
		void host.session
			.rollbackLearningWrite(auditId)
			.then((result) => {
				if (!result.ok)
					harnessLog.debug("ui", "a learning rollback was skipped", { auditId, reason: result.reason });
				host.showStatus(result.ok ? words.rolledBack(auditId) : words.rollbackSkipped(plainLabel(result.reason)));
			})
			.catch((error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				host.showStatus(words.rollbackFailed(message));
			});
		return;
	}
	if (action.startsWith("fitness")) {
		const rest = action.slice("fitness".length).trim().split(/\s+/).filter(Boolean);
		const modelPattern = rest[0];
		if (!modelPattern) {
			host.showStatus(words.fitnessUsage);
			return;
		}
		const trials = rest[1] ? Number(rest[1]) : undefined;
		host.showStatus(words.fitnessRunning(modelPattern));
		void host.session
			.runModelFitness({ model: modelPattern, trials: Number.isFinite(trials) ? trials : undefined })
			.then((outcome) => {
				presentModelFitnessOutcome(host, outcome);
			})
			.catch((error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				host.showStatus(words.fitnessFailed(message));
			});
		return;
	}
	if (action === "research") {
		host.showStatus(words.researchRunning);
		void host.session.backgroundLanes
			.runResearchLaneOnce()
			.then((outcome) => {
				if (!outcome.started) {
					harnessLog.debug("ui", "research lane skipped", { skipReason: outcome.skipReason });
					host.showStatus(words.researchSkipped(plainLabel(outcome.skipReason ?? "unknown")));
					return;
				}
				const status = outcome.record?.status ?? "unknown";
				const reason = outcome.record?.reasonCode
					? words.researchReason(plainLabel(outcome.record.reasonCode))
					: "";
				host.showStatus(words.researchResult(status, reason));
			})
			.catch((error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				host.showStatus(words.researchLaneFailed(message));
			});
		return;
	}
	host.showStatus(words.usage);
}

function handleAgentsMdStewardshipCommand(host: AutonomyHost, argsText: string): void {
	const [subcommand = "review", ...rest] = argsText.trim().split(/\s+/).filter(Boolean);
	const proposalId = rest[0] ?? "";
	const agentDir = getAgentDir();
	const learningPolicy = host.settingsManager.getLearningPolicySettings?.();
	if (subcommand === "apply") {
		try {
			const res = applyApprovedAgentsMdProposal({ agentDir, proposalId, approvedByOwner: true });
			host.showStatus(res.reason);
		} catch (error) {
			host.showStatus(error instanceof Error ? error.message : String(error));
		}
		return;
	}
	if (subcommand === "reject" || subcommand === "dismiss") {
		const res = rejectAgentsMdProposal({
			agentDir,
			proposalId,
			cooldownDays: learningPolicy?.agentsMdRejectionCooldownDays,
		});
		host.showStatus(res.reason);
		return;
	}
	if (subcommand === "review" || subcommand === "status") {
		const result = reviewAgentsMdStewardship({
			agentDir,
			cwd: host.session.cwd,
			learningPolicy,
			explicitRepoTier: host.settingsManager.getEdgeSettings?.().repoTier,
		});
		if (!result.proposal) {
			host.showStatus("No pending AGENTS.md stewardship updates.");
			return;
		}
		appendReport(host, formatAgentsMdStewardshipProposal(result.proposal));
		return;
	}
	host.showStatus("Usage: /learn [review|apply <id>|reject <id>]");
}

export function handleAutoLearnCommand(host: AutonomyHost, text: string): void {
	const alias = text === "/learn" || text.startsWith("/learn ");
	const action = alias ? text : text.slice("/auto-learn".length).trim() || "status";
	if (alias || action === "agents-md" || action.startsWith("agents-md ")) {
		handleAgentsMdStewardshipCommand(host, action.slice(alias ? "/learn".length : "agents-md".length));
		return;
	}
	const match =
		/^(comparison|export-comparison|reoffer-comparison) ([A-Za-z0-9._-]+) (\d+)(?: ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))?$/.exec(
			action,
		);
	if (match) {
		const [, operation, runId, rawIndex, studyId] = match;
		const index = Number(rawIndex);
		if (!Number.isSafeInteger(index) || (studyId !== undefined && operation !== "reoffer-comparison")) {
			host.showStatus("Invalid Auto Learn entry index");
			return;
		}
		try {
			if (operation === "comparison") {
				host.showStatus(host.autoLearn.describeSkillComparison(runId!, index));
			} else if (operation === "export-comparison") {
				host.showStatus(host.autoLearn.exportSkillComparison(runId!, index));
			} else {
				void host.autoLearn.reofferSkillComparison(runId!, index, studyId).then(
					(message) => host.showStatus(message),
					(error) => host.showStatus(String(error)),
				);
			}
		} catch (error) {
			host.showStatus(String(error));
		}
		return;
	}
	if (action === "run" || action === "now" || action === "run-now") {
		host.showStatus(host.autoLearn.launchManualAutoLearn());
		return;
	}
	if (action === "status") {
		appendReport(host, host.autoLearn.formatAutoLearnStatus());
		return;
	}
	host.showStatus(interfaceText().autonomyCommands.autonomy.autoLearnUsage);
}
