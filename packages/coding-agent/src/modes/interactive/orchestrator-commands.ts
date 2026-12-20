/**
 * `/orchestrator` interactive command handler for declarative Swarm orchestrator profiles (v2).
 *
 * Supports `/orchestrator [status|list|use <id> [--project]|clear [--project]]` using the shared
 * scrollable `InspectionOverlay` during live foreground turns and `concurrency: "always"`.
 */

import {
	type CompiledOrchestratorProfile,
	compileOrchestratorProfile,
	loadOrchestratorProfiles,
	type OrchestratorProfileLoadResult,
	type OrchestratorProfileV2,
} from "../../core/execution/swarm/index.ts";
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

export interface OrchestratorCommandHost {
	readonly agentDir: string;
	readonly cwd: string;
	readonly bundledDir?: string;
	readonly configDirName?: string;
	readonly session?: ForegroundTurnSessionLike;
	readonly ui?: unknown;
	readonly settingsManager?: {
		setOrchestratorProfile?(profileId: string | undefined, scope?: "global" | "project"): void;
	};
	isProjectTrusted(): boolean;
	getActiveProfileId(): string | undefined;
	setActiveProfile(compiled: CompiledOrchestratorProfile | undefined): void;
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

function formatPrimaryModel(profile: OrchestratorProfileV2, agentId: string): string {
	const candidate = profile.agents[agentId]?.modelPolicy.candidates[0];
	return candidate ? `${candidate.provider}/${candidate.modelId} (${candidate.thinkingLevel})` : "unassigned";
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
	activeProfileId: string | undefined,
): string[] {
	if (!activeProfileId) {
		return [
			"Active orchestrator: none (default session routing)",
			`Available profiles: ${loaded.profiles.length}`,
			...(loaded.diagnostics.length > 0
				? [`Diagnostics: ${loaded.diagnostics.length} skipped/invalid file(s)`]
				: []),
			`Usage: ${ORCHESTRATOR_USAGE}`,
		];
	}
	const profile = loaded.byId.get(activeProfileId);
	if (!profile) {
		return [
			`Active orchestrator: ${activeProfileId} (not found in current profile layers)`,
			`Use '/orchestrator clear' or '/orchestrator use <id>' to switch.`,
		];
	}
	const lines = [
		`Active: ${profile.name} (${profile.profileId}) [${profile.sourceScope ?? "unknown"}]`,
		profile.description,
		`Entry: ${profile.entryAgent} · maxHandoffs: ${profile.maxHandoffs}${profile.warmSpecialistLimit !== undefined ? ` · warmSpecialists: ${profile.warmSpecialistLimit}` : ""}`,
		"",
		"Agents:",
	];
	for (const [agentId, agent] of Object.entries(profile.agents)) {
		const handoffs = agent.allowedHandoffs.length > 0 ? ` -> [${agent.allowedHandoffs.join(", ")}]` : "";
		const indep =
			agent.requireIndependentProviderFrom && agent.requireIndependentProviderFrom.length > 0
				? ` · distinct-provider(${agent.requireIndependentProviderFrom.join(", ")})`
				: "";
		lines.push(`  • ${agentId} (${agent.role}): ${formatPrimaryModel(profile, agentId)}${handoffs}${indep}`);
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
		return `${marker} ${profile.profileId} [${scope}] (${agentCount} agent${agentCount === 1 ? "" : "s"}, maxHandoffs=${profile.maxHandoffs}) — ${profile.description}`;
	});
	appendDiagnosticLines(lines, loaded.diagnostics);
	lines.push("", `Usage: ${ORCHESTRATOR_USAGE}`);
	return lines;
}

/** Execute `/orchestrator [status|list|use <id> [--project]|clear [--project]]`. Safe to run concurrently (`concurrency: "always"`). */
export function handleOrchestratorCommand(host: OrchestratorCommandHost, text: string): void {
	const args = text.replace(/^\/orchestrator\b/, "").trim();
	const [action = "status", targetId, ...extra] = args.split(/\s+/).filter(Boolean);
	const loaded = loadOrchestratorProfiles({
		agentDir: host.agentDir,
		cwd: host.cwd,
		projectTrusted: host.isProjectTrusted(),
		bundledDir: host.bundledDir,
		configDirName: host.configDirName,
	});
	const activeProfileId = host.getActiveProfileId();

	if (action === "status") {
		presentLines(host, "Orchestrator Status", formatOrchestratorStatus(loaded, activeProfileId));
		return;
	}

	if (action === "list") {
		presentLines(host, "Orchestrator Profiles", formatOrchestratorList(loaded, activeProfileId));
		return;
	}

	if (action === "use") {
		const scope: "global" | "project" = extra.includes("--project") ? "project" : "global";
		const unknown = extra.filter((arg) => arg !== "--project");
		if (!targetId || unknown.length > 0) {
			host.showError(ORCHESTRATOR_USAGE);
			return;
		}
		const profile = loaded.byId.get(targetId);
		if (!profile) {
			const available = loaded.profiles.map((entry) => entry.profileId).join(", ") || "none";
			host.showError(`Unknown orchestrator profile '${targetId}'. Available: ${available}`);
			return;
		}
		const compiled = compileOrchestratorProfile(profile);
		host.setActiveProfile(compiled);
		host.settingsManager?.setOrchestratorProfile?.(compiled.profileId, scope);
		host.showStatus(`Active orchestrator set to '${compiled.profileId}' (${scope}, entry: ${compiled.entryAgent}).`);
		return;
	}

	if (action === "clear") {
		const scope: "global" | "project" = targetId === "--project" ? "project" : "global";
		if ((targetId !== undefined && targetId !== "--project") || extra.length > 0) {
			host.showError(ORCHESTRATOR_USAGE);
			return;
		}
		host.setActiveProfile(undefined);
		host.settingsManager?.setOrchestratorProfile?.(undefined, scope);
		host.showStatus(`Cleared active orchestrator profile (${scope}); reverted to default session routing.`);
		return;
	}

	host.showError(ORCHESTRATOR_USAGE);
}
