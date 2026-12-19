/**
 * Resource-install and shell/compaction command bodies extracted from
 * interactive-mode.
 *
 * `/install-resources` copies a trusted external resource tree into the agent
 * dir; `/curate` proposes/applies skill-curation actions; `!`/`!!` bash runs a
 * shell command (rendering a BashExecutionComponent, deferred while streaming);
 * `/compact` triggers manual compaction. Each takes a narrow host seam;
 * `copyResourcesRecursively` stays host-side (referenced directly by the
 * install-resources test), so interactive-mode keeps thin delegating wrappers.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Container, TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ExtensionRunner } from "../../core/extensions/index.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import type { SettingsScope } from "../../core/settings/settings-schema.ts";
import { getAgentDir } from "../../core/storage/runtime-config.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { BashExecutionComponent } from "./components/bash-execution.ts";
import { confirmResourceChange, type InteractiveSelectionHost } from "./interactive-selection-prompts.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ResourceShellCommandsSettingsSource {
	addTrustedResourceRoot(path: string, scope?: SettingsScope): void;
	canonicalizePath(p: string): string | null;
	getTrustedResourceRoots(): string[];
}

export interface InstallResourcesHost extends InteractiveSelectionHost {
	readonly settingsManager: ResourceShellCommandsSettingsSource;
	showError(message: string): void;
	showStatus(message: string): void;
	handleReloadCommand(): Promise<void>;
	copyResourcesRecursively(
		src: string,
		dest: string,
		force: boolean,
		stats: { installed: string[]; skipped: string[] },
	): void;
}

export interface CurateCommandHost {
	readonly session: Pick<AgentSession, "archivePromotedSkill" | "restorePromotedSkill" | "proposeSkillCuration">;
	showStatus(message: string): void;
}

export interface BashCommandHost {
	readonly session: Pick<AgentSession, "isStreaming" | "recordBashResult" | "executeBash">;
	readonly extensionRunner: Pick<ExtensionRunner, "emitUserBash">;
	readonly sessionManager: Pick<SessionManager, "getCwd">;
	readonly ui: TUI;
	readonly chatContainer: Container;
	readonly pendingMessagesContainer: Container;
	readonly pendingBashComponents: BashExecutionComponent[];
	showError(message: string): void;
}

export interface CompactCommandHost {
	readonly sessionManager: Pick<SessionManager, "getEntries">;
	showWarning(message: string): void;
	readonly session: Pick<AgentSession, "compact">;
}

export async function handleInstallResourcesCommand(host: InstallResourcesHost, argsString: string): Promise<void> {
	const words = interfaceText().resources;
	try {
		const tokens = argsString.split(/\s+/).filter(Boolean);
		let force = false;
		let dir = "";
		for (const t of tokens) {
			if (t === "--force") {
				force = true;
			} else {
				dir = t;
			}
		}

		if (!dir) {
			host.showError(words.install.usage);
			return;
		}

		const canonical = host.settingsManager.canonicalizePath(dir);
		if (!canonical || !fs.existsSync(canonical)) {
			host.showError(words.install.missingDir(dir));
			return;
		}

		const trustedRoots = host.settingsManager.getTrustedResourceRoots();
		const trusted = trustedRoots.includes(canonical);

		if (!trusted) {
			const trust = await confirmResourceChange(host, {
				title: words.install.trustTitle,
				description: words.install.trustDescription(canonical),
				acceptDescription: words.install.trustAccept,
				rejectDescription: words.install.trustReject,
			});

			if (!trust) {
				host.showStatus(words.install.aborted);
				return;
			}

			host.settingsManager.addTrustedResourceRoot(canonical, "global");
		}

		const subdirs = ["skills", "extensions", "prompts", "themes", "profiles", "agents"];
		const stats = { installed: [] as string[], skipped: [] as string[] };
		const userAgentDir = getAgentDir();

		for (const sub of subdirs) {
			const srcSub = path.join(canonical, sub);
			const destSub = path.join(userAgentDir, sub);
			if (fs.existsSync(srcSub)) {
				host.copyResourcesRecursively(srcSub, destSub, force, stats);
			}
		}

		const installedCount = stats.installed.length;
		const skippedCount = stats.skipped.length;
		host.showStatus(words.install.complete(installedCount, skippedCount));

		await host.handleReloadCommand();
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}

/**
 * `/curate` — skill curator (#32). With no args, lists reflection-promoted skills proposed for
 * archival (stale/unused) and pairs proposed for consolidation (overlapping). PROPOSE-ONLY: the user
 * applies actions explicitly via `/curate archive <name>` / `/curate restore <name>`. Never touches
 * hand-authored skills; archival is restorable.
 */
export function handleCurateCommand(host: CurateCommandHost, args: string): void {
	const words = interfaceText().resources.curate;
	const [sub, name] = args.split(/\s+/, 2);
	if (sub === "archive" && name) {
		host.showStatus(host.session.archivePromotedSkill(name) ? words.archived(name) : words.archiveFailed(name));
		return;
	}
	if (sub === "restore" && name) {
		host.showStatus(host.session.restorePromotedSkill(name) ? words.restored(name) : words.restoreFailed(name));
		return;
	}
	const proposals = host.session.proposeSkillCuration();
	if (proposals.archive.length === 0 && proposals.consolidate.length === 0) {
		host.showStatus(words.empty);
		return;
	}
	const lines: string[] = [words.header];
	for (const a of proposals.archive) {
		lines.push(words.archiveProposal(a.name, a.reason));
	}
	for (const c of proposals.consolidate) {
		lines.push(words.mergeProposal(c.names[0], c.names[1], (c.overlap * 100) | 0));
	}
	host.showStatus(lines.join("\n"));
}

export async function handleBashCommand(
	host: BashCommandHost,
	command: string,
	excludeFromContext = false,
): Promise<void> {
	// Keep each command attached to its originating session and its own output, even if another starts.
	const { extensionRunner, session, chatContainer, pendingBashComponents } = host;
	const eventResult = await extensionRunner.emitUserBash({
		type: "user_bash",
		command,
		excludeFromContext,
		cwd: host.sessionManager.getCwd(),
	});

	const component = new BashExecutionComponent(command, host.ui, excludeFromContext);
	if (session.isStreaming) {
		host.pendingMessagesContainer.addChild(component);
		pendingBashComponents.push(component);
	} else {
		chatContainer.addChild(component);
	}

	if (!eventResult?.result) host.ui.requestRender();
	try {
		const result =
			eventResult?.result ??
			(await session.executeBash(
				command,
				(chunk) => {
					component.appendOutput(chunk);
					host.ui.requestRender();
				},
				{ excludeFromContext, operations: eventResult?.operations },
			));
		if (eventResult?.result && result.output) component.appendOutput(result.output);
		component.setComplete(result.exitCode, result.cancelled, result, result.fullOutputPath);
		if (eventResult?.result) session.recordBashResult(command, result, { excludeFromContext });
	} catch (error) {
		if (eventResult?.result) throw error;
		component.setComplete(undefined, false);
		host.showError(
			interfaceText().resources.bash.failed(
				error instanceof Error ? error.message : interfaceText().common.unknownError,
			),
		);
	}
	host.ui.requestRender();
}

export async function handleCompactCommand(host: CompactCommandHost, customInstructions?: string): Promise<void> {
	const entries = host.sessionManager.getEntries();
	const messageCount = entries.filter((e) => e.type === "message").length;

	if (messageCount < 2) {
		host.showWarning(interfaceText().resources.compact.nothing);
		return;
	}

	try {
		await host.session.compact(customInstructions);
	} catch {
		// Ignore, will be emitted as an event
	}
}
