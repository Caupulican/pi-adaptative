/**
 * Startup notices and update checks extracted from interactive-mode.
 *
 * These render the "What's New" changelog notice and the untrusted-project
 * warning, probe for package/tmux configuration issues, and surface update
 * notifications. They read
 * session/settings state and render into the chat container through a narrow
 * `StartupChecksHost` seam (`startupNoticesShown` is threaded via get/set);
 * interactive-mode keeps thin delegating wrappers.
 */

import type { Container, MarkdownTheme, TUI } from "@caupulican/pi-tui";
import { getCapabilities, hyperlink, Markdown, Spacer, Text } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { DefaultPackageManager } from "../../core/package-manager.ts";
import type {
	PackageSource,
	ResourceProfileFilterSettings,
	ResourceProfileKind,
	ResourceProfileLookupOptions,
	ResourceProfileSettings,
	Settings,
} from "../../core/settings/settings-schema.ts";
import {
	APP_NAME,
	getAgentDir,
	isRunningManagedStandaloneRelease,
	VERSION,
} from "../../core/storage/runtime-config.ts";
import { hasProjectTrustInputs } from "../../core/trust-manager.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { describeCause, neutralizeControls, type TerminalWarnings } from "../../kernel/terminal-warnings.ts";
import { theme } from "../../presentation/theme-model.ts";
import { getChangelogPath, getNewEntries, parseChangelog } from "../../utils/changelog.ts";
import { spawnProcess, waitForChildProcessWithTermination } from "../../utils/child-process.ts";
import { ensureToolWithDiagnostics, getToolPath, type ManagedToolName } from "../../utils/tools-manager.ts";
import { checkForNewPiVersion, type LatestPiRelease } from "../../utils/version-check.ts";

export type { LatestPiRelease };

import { DynamicBorder } from "./components/dynamic-border.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface StartupChecksSettingsSource {
	areProjectInstructionsEnabled(): boolean;
	getActiveResourceProfileNames(): string[];
	getCollapseChangelog(): boolean;
	getGlobalSettings(): Settings;
	getLastChangelogVersion(): string | undefined;
	getNpmCommand(): string[] | undefined;
	getProjectSettings(): Settings;
	getResourceProfileFilter(kind: ResourceProfileKind): Required<ResourceProfileFilterSettings>;
	isProjectTrusted(): boolean;
	isResourceAllowedByProfile(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir?: string,
		options?: ResourceProfileLookupOptions,
	): boolean;
	isResourceExplicitlyDisabled(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir?: string,
		options?: ResourceProfileLookupOptions,
	): boolean;
	replaceDiscoveredResourceProfileDefinitions(profiles: Record<string, ResourceProfileSettings>): void;
	setLastChangelogVersion(version: string): void;
	setPackages(packages: PackageSource[]): void;
	setProjectPackages(packages: PackageSource[]): void;
}

export interface StartupChecksHost {
	readonly sessionManager: Pick<SessionManager, "getCwd">;
	readonly settingsManager: StartupChecksSettingsSource;
	readonly session: Pick<AgentSession, "state">;
	readonly chatContainer: Container;
	readonly ui: Pick<TUI, "requestRender">;
	readonly version: string;
	readonly changelogMarkdown: string | undefined;
	startupNoticesShown: boolean;
	getMarkdownThemeWithSettings(): MarkdownTheme;
}

/** Use an installed fd immediately. Terminal-owned probes may stop independently of shared downloads. */
export function startInteractiveTools(
	isActive: () => boolean,
	refreshAutocomplete: () => void,
	warn: (message: string) => void,
	terminalWarnings?: Pick<TerminalWarnings, "write">,
) {
	let fdPath = getToolPath("fd", { installedOnly: true }) ?? undefined;
	const controller = new AbortController();
	const active = () => !controller.signal.aborted && isActive();
	const checks = new Set<Promise<unknown>>();
	const probes = {
		signal: controller.signal,
		track(task: Promise<unknown>) {
			checks.add(task);
			const settled = () => checks.delete(task);
			void task.then(settled, settled);
		},
		onDiagnostic(message: string) {
			if (active()) warn(neutralizeControls(message));
			else terminalWarnings?.write([message]);
		},
	};
	async function check(tool: ManagedToolName): Promise<void> {
		try {
			const result = await ensureToolWithDiagnostics(tool, true, probes);
			if (!active()) return;
			if (result.status === "unavailable") warn(neutralizeControls(result.message));
			else if (tool === "fd" && result.path !== fdPath) {
				fdPath = result.path;
				refreshAutocomplete();
			}
		} catch (error) {
			if (active()) warn(neutralizeControls(describeCause(error)));
		}
	}
	const pending = setImmediate(() => {
		if (!active()) return;
		for (const tool of ["fd", "rg", "jq", "jscpd", "bw"] as const) void check(tool);
	});
	return {
		get fdPath() {
			return fdPath;
		},
		async stop() {
			controller.abort();
			clearImmediate(pending);
			await Promise.allSettled(checks);
		},
	};
}

export async function checkForPackageUpdates(host: StartupChecksHost): Promise<string[]> {
	try {
		const packageManager = new DefaultPackageManager({
			cwd: host.sessionManager.getCwd(),
			agentDir: getAgentDir(),
			settingsManager: host.settingsManager,
		});
		const updates = await packageManager.checkForAvailableUpdates();
		return updates.map((update) => update.displayName);
	} catch {
		return [];
	}
}

export async function checkTmuxKeyboardSetup(): Promise<string | undefined> {
	if (!process.env.TMUX) return undefined;

	const runTmuxShow = async (option: string): Promise<string | undefined> => {
		try {
			const proc = spawnProcess("tmux", ["show", "-gv", option], {
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "ignore"],
			});
			let stdout = "";
			proc.stdout?.on("data", (data) => {
				stdout = `${stdout}${data.toString()}`.slice(-64 * 1024);
			});
			const terminal = await waitForChildProcessWithTermination(proc, {
				timeoutMs: 2_000,
				killGraceMs: 1_000,
			});
			return terminal.reason === "exited" && terminal.code === 0 ? stdout.trim() : undefined;
		} catch {
			return undefined;
		}
	};

	const [extendedKeys, extendedKeysFormat] = await Promise.all([
		runTmuxShow("extended-keys"),
		runTmuxShow("extended-keys-format"),
	]);

	// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
	if (extendedKeys === undefined) return undefined;

	if (extendedKeys !== "on" && extendedKeys !== "always") {
		return interfaceText().commandController.startup.tmuxExtendedKeys;
	}

	if (extendedKeysFormat === "xterm") {
		return interfaceText().commandController.startup.tmuxExtendedKeysFormat;
	}

	return undefined;
}

/**
 * Get changelog entries to display on startup.
 * Only shows new entries since last seen version, skips for resumed sessions.
 */
export function getChangelogForDisplay(host: StartupChecksHost): string | undefined {
	// Skip changelog for resumed/continued sessions (already have messages)
	if (host.session.state.messages.length > 0) {
		return undefined;
	}

	const lastVersion = host.settingsManager.getLastChangelogVersion();

	if (!lastVersion) {
		// Fresh install - record the version without showing the full changelog.
		host.settingsManager.setLastChangelogVersion(VERSION);
		return undefined;
	}

	const newEntries = getNewEntries(parseChangelog(getChangelogPath()), lastVersion);
	if (newEntries.length > 0) {
		host.settingsManager.setLastChangelogVersion(VERSION);
		return newEntries.map((e) => e.content).join("\n\n");
	}

	return undefined;
}

export function showStartupNoticesIfNeeded(host: StartupChecksHost): void {
	if (host.startupNoticesShown) {
		return;
	}
	host.startupNoticesShown = true;

	if (!host.changelogMarkdown) {
		return;
	}

	if (host.chatContainer.children.length > 0) {
		host.chatContainer.addChild(new Spacer(1));
	}
	host.chatContainer.addChild(new DynamicBorder());
	if (host.settingsManager.getCollapseChangelog()) {
		const versionMatch = host.changelogMarkdown.match(/##\s+\[?(\d+\.\d+\.\d+)\]?/);
		const latestVersion = versionMatch ? versionMatch[1] : host.version;
		const condensedText = interfaceText().commandController.startup.updated(latestVersion, theme.bold("/changelog"));
		host.chatContainer.addChild(new Text(condensedText, 1, 0));
	} else {
		host.chatContainer.addChild(
			new Text(theme.bold(theme.fg("accent", interfaceText().reports.changelog.title)), 1, 0),
		);
		addNoticeMarkdown(host, host.changelogMarkdown.trim());
	}
	host.chatContainer.addChild(new DynamicBorder());
}

export function renderProjectTrustWarningIfNeeded(host: StartupChecksHost): void {
	if (host.settingsManager.isProjectTrusted() || !hasProjectTrustInputs(host.sessionManager.getCwd())) {
		return;
	}

	if (host.chatContainer.children.length > 0) {
		host.chatContainer.addChild(new Spacer(1));
	}
	host.chatContainer.addChild(
		new Text(theme.fg("warning", interfaceText().commandController.startup.trustWarning), 1, 0),
	);
}

function addNoticeMarkdown(host: StartupChecksHost, markdown: string, muted = false): void {
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(
		new Markdown(
			markdown,
			1,
			0,
			host.getMarkdownThemeWithSettings(),
			muted ? { color: (text) => theme.fg("muted", text) } : undefined,
		),
	);
	host.chatContainer.addChild(new Spacer(1));
}

export function showUpdateNotification(host: StartupChecksHost, update: LatestPiRelease | string[]): void {
	const text = interfaceText().commandController.startup;
	const action = theme.fg("accent", `${APP_NAME} update`);
	const packages = Array.isArray(update);
	const title = packages ? text.packageUpdatesAvailable : text.updateAvailable;
	const instruction = packages ? text.packageUpdates(APP_NAME) : text.newVersion(APP_NAME, update.version);
	let message = `${theme.bold(theme.fg("warning", title))}\n${theme.fg("muted", instruction)}${action}`;
	if (packages) {
		message += `\n${theme.fg("muted", text.packagesLabel)}\n${update.map((pkg) => `- ${pkg}`).join("\n")}`;
	}
	const border = (line: string) => theme.fg("warning", line);
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(new DynamicBorder(border));
	host.chatContainer.addChild(new Text(message, 1, 0));
	if (!packages) {
		const note = update.note?.trim();
		if (note) addNoticeMarkdown(host, note, true);
		const url = "https://github.com/Caupulican/pi-adaptative/blob/main/packages/coding-agent/CHANGELOG.md";
		const link = getCapabilities().hyperlinks
			? hyperlink(theme.fg("accent", text.openChangelog), url)
			: theme.fg("accent", url);
		host.chatContainer.addChild(new Text(theme.fg("muted", text.changelogLabel) + link, 1, 0));
	}
	host.chatContainer.addChild(new DynamicBorder(border));
	host.ui.requestRender();
}

export type StandaloneReleaseUpdater = () => Promise<{ status: "unavailable" } | { status: "updated" }>;

/** Install GitHub's latest stable release when this process is a managed standalone binary and that release is newer. */
export async function applyManagedPiRelease(
	currentVersion: string,
	notify: (release: LatestPiRelease) => void,
	reportUpdated: (version: string) => void,
	updateStandaloneRelease?: StandaloneReleaseUpdater,
): Promise<void> {
	const release = await checkForNewPiVersion(currentVersion);
	if (!release) return;
	if (!isRunningManagedStandaloneRelease() || !updateStandaloneRelease) {
		notify(release);
		return;
	}
	try {
		const result = await updateStandaloneRelease();
		if (result.status === "updated") {
			reportUpdated(release.version);
			return;
		}
	} catch {
		notify(release);
		return;
	}
	notify(release);
}
