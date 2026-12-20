/**
 * `/orchestrator` interactive command handler for declarative Swarm orchestrator profiles (v2).
 *
 * Supports `/orchestrator [status|list|use <id> [--project]|clear [--project]]` using the shared
 * scrollable `InspectionOverlay` during live foreground turns and `concurrency: "always"`.
 */

import type { OrchestratorProfileLoadResult } from "../../core/execution/swarm/index.ts";
import type { SettingsManager } from "../../core/settings/settings-manager.ts";
import type { ForegroundTurnSessionLike } from "../../kernel/slash-commands.ts";
import { presentInspectionReport } from "./components/inspection-overlay.ts";

export const ORCHESTRATOR_USAGE = "/orchestrator [status|list|use <id> [--project]|clear [--project]]";

/** Command descriptor exported for Coordinator registration (safe during active foreground turns). */
export const ORCHESTRATOR_COMMAND_SPEC = {
	name: "orchestrator",
	usage: ORCHESTRATOR_USAGE,
	description: "Inspect or switch declarative Swarm orchestrator profiles (status, list, use, clear).",
	concurrency: "always",
} as const;

export type OrchestratorCommandSettings = Pick<
	SettingsManager,
	| "getOrchestratorProfile"
	| "getOrchestratorProfiles"
	| "getCompiledOrchestratorProfile"
	| "setOrchestratorProfile"
	| "getModelRouterSettings"
	| "getAdvisorSettings"
	| "getWorkerModelPinPolicy"
	| "getWorkerDelegationSettings"
>;

export interface OrchestratorCommandHost {
	readonly session?: ForegroundTurnSessionLike;
	readonly ui?: unknown;
	readonly settingsManager: OrchestratorCommandSettings;
	showStatus(message: string): void;
	showError(message: string): void;
	/** Preferred floating read-only overlay display; falls back to `showText` when omitted. */
	showOverlayText?(title: string, lines: readonly string[]): void;
	/** Multi-line fallback surface when no floating overlay host is provided. */
	showText?(text: string): void;
}

function presentLines(host: OrchestratorCommandHost, title: string, lines: readonly string[]): void {
	const body = lines.join("\n");
	presentInspectionReport(host.session, host.ui, title, body, () => {
		if (host.showOverlayText) return host.showOverlayText(title, lines);
		const text = `${title}\n${body}`;
		if (host.showText) return host.showText(text);
		host.showStatus(text);
	});
}

function appendDiagnosticLines(lines: string[], diagnostics: OrchestratorProfileLoadResult["diagnostics"]): void {
	if (diagnostics.length === 0) return;
	lines.push("", `Diagnostics (${diagnostics.length}):`);
	for (const diag of diagnostics.slice(0, 5)) {
		lines.push(`  ! [${diag.scope}] ${diag.message}`);
	}
}

/** Format the concise status lines for the currently active orchestrator profile. */
export function formatOrchestratorStatus(
	loaded: OrchestratorProfileLoadResult,
	settings: OrchestratorCommandSettings,
): string[] {
	const id = settings.getOrchestratorProfile();
	const profile = settings.getCompiledOrchestratorProfile();
	if (!profile) {
		const lines = [
			"Active orchestrator: none (default session routing)",
			...(id
				? [`Configured profile '${id}' is unavailable. Use /orchestrator clear or choose another profile.`]
				: []),
			`Available profiles: ${loaded.profiles.length}`,
		];
		appendDiagnosticLines(lines, loaded.diagnostics);
		lines.push("", `Usage: ${ORCHESTRATOR_USAGE}`);
		return lines;
	}

	const router = settings.getModelRouterSettings();
	const peer = settings.getAdvisorSettings();
	const pins = settings.getWorkerModelPinPolicy();
	const source = loaded.byId.get(profile.profileId);
	const origin =
		source?.sourcePath === profile.roleProfiles[profile.entryAgent]?.sourcePath ? source?.sourceScope : undefined;
	const lines = [
		`Active orchestrator: ${profile.name} (${profile.profileId})${origin ? ` [${origin}]` : ""}`,
		"",
		"Live session settings",
		`  Model router · ${router.enabled ? [router.selectionMode, router.poolPreference, router.hmoeTeamStrategy].filter(Boolean).join(" · ") : "disabled"}`,
		`  Peer review · ${peer.error ?? (peer.enabled ? (peer.model ?? "agent chooses") : "disabled")}`,
		`  Worker delegation · ${settings.getWorkerDelegationSettings().enabled ? "enabled" : "disabled"}`,
		`  Worker model pins · ${pins.status}`,
	];
	if (profile.warmSpecialistLimit !== undefined)
		lines.push(`  Warm specialists per pool · up to ${profile.warmSpecialistLimit}`);
	lines.push(
		"",
		"Worker role candidates and limits",
		"Owner pins take priority. At launch, Pi checks model eligibility and limits each role to the parent's grant.",
	);
	for (const [agentId, role] of Object.entries(profile.roleProfiles)) {
		const models = role.modelPolicy.candidates.map(
			(model) => `${model.provider}/${model.modelId} (${model.thinkingLevel})`,
		);
		const limits = [`${role.toolNames.length} listed tools`];
		if (role.readOnly) limits.push("read-only");
		if (role.shellReadOnly) limits.push("read-only shell");
		if (role.requireIndependentVerification) limits.push("independent verification required");
		const peers = profile.independenceConstraints[agentId];
		if (peers?.length) limits.push(`distinct provider from ${peers.join(", ")}`);
		lines.push(`  • ${agentId} (${role.role}) · ${limits.join(" · ")}`, `    ${models.join(" → ")}`);
	}
	lines.push(
		"",
		"Direct handoff graph · separate Swarm runtime",
		"Selecting a profile does not start direct handoffs.",
		`  Entry · ${profile.entryAgent} · up to ${profile.maxHandoffs} transfers`,
	);
	for (const agent of Object.values(profile.swarmAgents)) {
		if (agent.allowedHandoffs.length) lines.push(`  • ${agent.id} → ${agent.allowedHandoffs.join(", ")}`);
	}
	appendDiagnosticLines(lines, loaded.diagnostics);
	return lines;
}

/** Format the summary list of all loaded orchestrator profiles with precedence markers. */
export function formatOrchestratorList(
	loaded: OrchestratorProfileLoadResult,
	activeProfileId: string | undefined,
): string[] {
	if (loaded.profiles.length === 0) {
		return ["No orchestrator profiles found.", `Usage: ${ORCHESTRATOR_USAGE}`];
	}
	const lines = loaded.profiles.map((profile) => {
		const marker = profile.profileId === activeProfileId ? "●" : "·";
		const scope = profile.sourceScope ?? "unknown";
		const agentCount = Object.keys(profile.agents).length;
		return `${marker} ${profile.profileId} [${scope}] (${agentCount} agent${agentCount === 1 ? "" : "s"}, direct handoff limit ${profile.maxHandoffs}) — ${profile.description}`;
	});
	appendDiagnosticLines(lines, loaded.diagnostics);
	lines.push("", `Usage: ${ORCHESTRATOR_USAGE}`);
	return lines;
}

/** Execute `/orchestrator [status|list|use <id> [--project]|clear [--project]]`. Safe to run concurrently (`concurrency: "always"`). */
export function handleOrchestratorCommand(host: OrchestratorCommandHost, text: string): void {
	const args = text.replace(/^\/orchestrator\b/, "").trim();
	const [action = "status", targetId, ...extra] = args.split(/\s+/).filter(Boolean);
	const settings = host.settingsManager;
	const loaded = settings.getOrchestratorProfiles();

	if (action === "status") {
		presentLines(host, "Orchestrator Status", formatOrchestratorStatus(loaded, settings));
		return;
	}

	if (action === "list") {
		presentLines(
			host,
			"Orchestrator Profiles",
			formatOrchestratorList(loaded, settings.getCompiledOrchestratorProfile()?.profileId),
		);
		return;
	}

	const flags = action === "clear" && targetId ? [targetId, ...extra] : extra;
	if (
		(action !== "use" && action !== "clear") ||
		(action === "use" && !targetId) ||
		flags.length > 1 ||
		(flags.length && flags[0] !== "--project")
	) {
		host.showError(ORCHESTRATOR_USAGE);
		return;
	}
	const scope = flags.length ? "project" : "global";
	const id = action === "use" ? targetId : undefined;
	if (id && !loaded.byId.has(id)) {
		const available = loaded.profiles.map((entry) => entry.profileId).join(", ") || "none";
		host.showError(`Unknown orchestrator profile '${id}'. Available: ${available}`);
		return;
	}
	try {
		settings.setOrchestratorProfile(id, scope);
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
		return;
	}
	const effective = settings.getCompiledOrchestratorProfile()?.profileId;
	const status = id ? `Set ${scope} orchestrator to '${id}'.` : `Cleared ${scope} orchestrator.`;
	host.showStatus(`${status} Active orchestrator: ${effective ?? "none (default session routing)"}.`);
}
