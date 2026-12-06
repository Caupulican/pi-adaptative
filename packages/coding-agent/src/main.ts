/**
 * Main entry point for the coding agent CLI.
 *
 * Parses CLI arguments into createAgentSession() options.
 */

import { modelsAreEqual } from "@caupulican/pi-ai";
import type { Api, Model } from "@caupulican/pi-ai/types";
import chalk from "chalk";
import { type AppMode, type Args, type Mode, parseArgs, printHelp, resolveAppMode } from "./cli/args.ts";
import { processFileArguments } from "./cli/file-processor.ts";
import { buildInitialMessage } from "./cli/initial-message.ts";
import { applyLaunchEnvironment, isSupervisedInteractiveLaunch, isTruthyEnvFlag } from "./cli/launch.ts";
import { readPipedInput } from "./cli/piped-stdin.ts";
import { promptConfirm } from "./cli/prompt-confirm.ts";
import { initializeRuntimeChildChannel } from "./cli/runtime-channel.ts";
import { applyRuntimeRestartArgs, bindInteractiveRuntimeRestart } from "./cli/runtime-restart.ts";
import { superviseInteractiveRuntime } from "./cli/runtime-supervision.ts";
import { ENV_SESSION_DIR, expandTildePath, getAgentDir, getSessionsDir, VERSION } from "./config.ts";
import type { AgentSessionRuntime, CreateAgentSessionRuntimeFactory } from "./core/agent-session-runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "./core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./core/auth-guidance.ts";
import { AuthStorage } from "./core/auth-storage.ts";
import { exportWorkerCommitterIdentity } from "./core/autonomy/worker-git-identity.ts";
import type { BedrockScopeSettingsSource } from "./core/bedrock-scope.ts";
import { SessionNativePiActivityRuntime } from "./core/collaboration/native-pi-runtime.ts";
import { createCollaborationPeerContext } from "./core/collaboration/peer-context.ts";
import { onToolOnlyIgnored } from "./core/extensions/tool-only-api.ts";
import type { ExtensionFactory } from "./core/extensions/types.ts";
import { dropSessionSecretsFromProcess } from "./core/harness-environment.ts";
import { configureHttpDispatcher, disposeHttpDispatcher } from "./core/http-dispatcher.ts";
import { applyInterfaceLanguage, bindInterfaceLanguage } from "./core/language/language-binding.ts";
import { configureTuiDiagnosticWorkDir } from "./core/log/debug-work-run.ts";
import { formatLaneWorkerRefusal } from "./core/model-capability.ts";
import type { ModelRegistry } from "./core/model-registry.ts";
import {
	resolveCliModel,
	resolveCliProviderDefault,
	resolveModelScope,
	resolveProfileModelSettings,
	type ScopedModel,
} from "./core/model-resolver.ts";
import { collectModelRouterConfigDiagnostics } from "./core/model-router/config-diagnostics.ts";
import type { OrchestrationProfile } from "./core/orchestration/contracts.ts";
import { resolveConfiguredOrchestrationModel } from "./core/orchestration/model-binding.ts";
import { OrchestrationProfileStore } from "./core/orchestration/profile-store.ts";
import { envelopeCostCeilings } from "./core/orchestration/risk-budget.ts";
import { SessionHostedError } from "./core/orchestration/session-bundle-lifecycle.ts";
import { retryOnSessionHomeChange } from "./core/orchestration-homes.ts";
import { restoreStdout, takeOverStdout } from "./core/output-guard.ts";
import { exitProcess, type ProcessEndReason, thrownDetail } from "./core/process-end-recorder.ts";
import { getOrchestrationAgentId } from "./core/process-identity.ts";
import type { ResumablePayload } from "./core/process-matrix/codes.ts";
import { launchResumablePiAgent } from "./core/process-matrix/resume-launcher.ts";
import type { ResumeWorkerLaunchOutcome } from "./core/process-matrix/runtime.ts";
import { getSelfLaunchTarget } from "./core/process-matrix/self-launch-target.ts";
import { parseResourceProfileInput } from "./core/resource-profile-blocks.ts";
import type { CreateAgentSessionOptions } from "./core/sdk.ts";
import { sweepSessionBundles } from "./core/session-bundle-retention.ts";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdIssue,
	MissingSessionCwdError,
	type SessionCwdIssue,
} from "./core/session-cwd.ts";
import {
	continueRecentSession,
	createSession,
	forkSession,
	inMemorySession,
	listAllSessions,
	listSessions,
	openSession,
} from "./core/session-manager-factory.ts";
import { getSessionRole } from "./core/session-role.ts";
import { SessionSupervisionRuntime } from "./core/session-supervision-runtime.ts";
import { hostedSessionRefusal, hostedSessionRefusalOf } from "./core/session-switch-failures.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { describeCause, neutralizeControls, TerminalWarnings } from "./core/terminal-warnings.ts";
import { printTimings, resetTimings, time } from "./core/timings.ts";
import { startCliPowerShellWarmStart } from "./core/tools/early-powershell-session.ts";
import { ProjectTrustStore, resolveProjectTrust } from "./core/trust-manager.ts";
import { getBoundWorktreeLaneKey } from "./core/worktree-sync/lane-binding.ts";
import { CiSessionResource } from "./host/ci/ci-session-resource.ts";
import { probeProcessLiveness } from "./kernel/reliability/process-tree.ts";
import { assertValidSessionId, type SessionManager } from "./kernel/session/session-manager.ts";
import { runMigrations, showDeprecationWarnings } from "./migrations.ts";
import { normalizePath, resolveCliPaths, resolvePath } from "./utils/paths.ts";
import { getWorkRoot, PI_WORK_ROOT_ENV } from "./utils/work-directory.ts";

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface MainModelSource {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAll(): Model<Api>[];
	getAvailable(): Model<Api>[];
	hasConfiguredAuth(model: Model<Api>): boolean;
}

async function launchResumableWorker(
	payload: ResumablePayload,
	parentSessionId: string,
): Promise<ResumeWorkerLaunchOutcome> {
	const target = getSelfLaunchTarget();
	if (!target) return { started: false, reason: "The current Pi executable cannot be resolved." };
	return launchResumablePiAgent({
		payload,
		target,
		parentPid: process.pid,
		parentSessionId,
		environment: process.env,
	});
}

/**
 * Startup and runtime creation each build their own SettingsManager over the same files, and each
 * records the same diagnostics; the operator reads a diagnostic once, under the first context that
 * produced it.
 */
const reportedSettingsDiagnostics = new Set<string>();

export function collectSettingsDiagnostics(
	settingsManager: SettingsManager,
	context: string,
): AgentSessionRuntimeDiagnostic[] {
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	for (const { scope, error } of settingsManager.drainErrors()) {
		const key = `${scope}\u0000${error.message}`;
		if (reportedSettingsDiagnostics.has(key)) continue;
		reportedSettingsDiagnostics.add(key);
		diagnostics.push({ type: "warning", message: `(${context}, ${scope} settings) ${error.message}` });
	}
	return diagnostics;
}

function reportDiagnostics(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

/** Disposes the runtime and ends the process as `reason`; a failing dispose is reported and ends it as a shutdown failure instead. */
export async function disposeRuntimeAndExit(
	runtime: Pick<AgentSessionRuntime, "dispose">,
	exitCode: number,
	reason: ProcessEndReason,
	detail = "",
): Promise<never> {
	const failures: unknown[] = [];
	for (const dispose of [() => runtime.dispose(), () => disposeHttpDispatcher()]) {
		try {
			await dispose();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length === 0) return exitProcess(exitCode, reason, detail);
	console.error(neutralizeControls(`Shutdown failed: ${failures.map(describeCause).join("; ")}`));
	return exitProcess(
		exitCode === 0 ? 1 : exitCode,
		"shutdown-failed",
		`while ending as ${reason}\n\n${failures.map(thrownDetail).join("\n\n")}`,
	);
}

/** Refuses this invocation: the reason is printed and recorded, and the process ends with status 1. */
function refuseInvocation(message: string): never {
	console.error(chalk.red(message));
	return exitProcess(1, "refused", message);
}

function toPrintOutputMode(appMode: AppMode): Exclude<Mode, "rpc"> {
	return appMode === "json" ? "json" : "text";
}

async function prepareInitialMessage(parsed: Args, autoResizeImages: boolean, stdinContent?: string) {
	if (parsed.fileArgs.length === 0) return buildInitialMessage({ parsed, stdinContent });
	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages });
	return buildInitialMessage({ parsed, fileText: text, fileImages: images, stdinContent });
}

/** Result from resolving a session argument */
type ResolvedSession =
	| { type: "path"; path: string } // Direct file path
	| { type: "local"; path: string } // Found in current project
	| { type: "global"; path: string; cwd: string } // Found in different project
	| { type: "not_found"; arg: string }; // Not found anywhere

/**
 * Resolve a session argument to a file path.
 * If it looks like a path, use as-is. Otherwise try to match as session ID prefix.
 */
async function findLocalSessionByExactId(sessionId: string, cwd: string, sessionDir?: string) {
	const localMatch = (await listSessions(cwd, sessionDir)).find((s) => s.id === sessionId);
	return localMatch ? { type: "local" as const, path: localMatch.path } : undefined;
}

async function resolveSessionPath(sessionArg: string, cwd: string, sessionDir?: string): Promise<ResolvedSession> {
	// If it looks like a file path, resolve it before handing it to the session manager.
	if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
		return { type: "path", path: resolvePath(sessionArg, cwd) };
	}

	// Try to match as session ID in current project first, then globally across all projects
	const matchById = (sessions: Awaited<ReturnType<typeof listSessions>>) =>
		sessions.find((s) => s.id === sessionArg) ?? sessions.find((s) => s.id.startsWith(sessionArg));
	const localMatch = matchById(await listSessions(cwd, sessionDir));
	if (localMatch) return { type: "local", path: localMatch.path };
	const globalMatch = matchById(await listAllSessions(sessionDir));
	if (globalMatch) return { type: "global", path: globalMatch.path, cwd: globalMatch.cwd };
	return { type: "not_found", arg: sessionArg };
}

function collectSessionModeConflicts(parsed: Args): string[] {
	return [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);
}

function validateForkFlags(parsed: Args): void {
	const conflicts = parsed.fork ? collectSessionModeConflicts(parsed) : [];
	if (conflicts.length > 0) refuseInvocation(`Error: --fork cannot be combined with ${conflicts.join(", ")}`);
}

function validateSessionIdFlags(parsed: Args): void {
	if (parsed.sessionId === undefined) return;
	const conflicts = collectSessionModeConflicts(parsed);
	if (conflicts.length > 0) refuseInvocation(`Error: --session-id cannot be combined with ${conflicts.join(", ")}`);
	try {
		assertValidSessionId(parsed.sessionId);
	} catch (error: unknown) {
		refuseInvocation(`Error: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string, sessionId?: string): SessionManager {
	try {
		return forkSession(sourcePath, cwd, sessionDir, { id: sessionId });
	} catch (error: unknown) {
		refuseInvocation(`Error: ${error instanceof Error ? error.message : String(error)}`);
	}
}

async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
	hasHumanUI: boolean,
): Promise<SessionManager> {
	if (parsed.noSession || parsed.help || parsed.listModels !== undefined) return inMemorySession(cwd);

	if (parsed.fork) {
		if (parsed.sessionId) {
			const existingTarget = await findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
			if (existingTarget) {
				refuseInvocation(`Session already exists with id '${parsed.sessionId}'`);
			}
		}

		const resolved = await resolveSessionPath(parsed.fork, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return forkSessionOrExit(resolved.path, cwd, sessionDir, parsed.sessionId);

			case "not_found":
				refuseInvocation(`No session found matching '${resolved.arg}'`);
		}
	}

	if (parsed.session) {
		const resolved = await resolveSessionPath(parsed.session, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
				return openSession(resolved.path, sessionDir);

			case "global": {
				if (!hasHumanUI) {
					refuseInvocation("Cannot open a cross-project session without a user approval UI.");
				}
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					exitProcess(0, "completed");
				}
				return forkSessionOrExit(resolved.path, cwd, sessionDir);
			}

			case "not_found":
				refuseInvocation(`No session found matching '${resolved.arg}'`);
		}
	}

	if (parsed.resume) {
		if (!hasHumanUI) {
			refuseInvocation("Error: --resume requires --session-mode user; use --session <id> for workers.");
		}
		const [{ selectSession }, { prepareStandaloneScreen }] = await Promise.all([
			import("./cli/session-picker.ts"),
			import("./cli/standalone-screen.ts"),
		]);
		const stopThemeWatcher = await prepareStandaloneScreen(settingsManager, true);
		try {
			const selectedPath = await selectSession(
				(onProgress) => listSessions(cwd, sessionDir, onProgress),
				(onProgress) => listAllSessions(sessionDir, onProgress),
				{
					agentDir: getAgentDir(),
					cwd,
					sessionDir,
					allSessionDir: sessionDir ?? getSessionsDir(),
					allScopeMode: sessionDir ? "flat" : "recursive",
				},
			);
			if (!selectedPath) {
				console.log(chalk.dim("No session selected"));
				exitProcess(0, "completed");
			}
			return openSession(selectedPath, sessionDir);
		} finally {
			stopThemeWatcher();
		}
	}

	if (parsed.continue) return continueRecentSession(cwd, sessionDir);
	const existingSession = parsed.sessionId
		? await findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir)
		: undefined;
	if (existingSession) return openSession(existingSession.path, sessionDir);

	return createSession(cwd, sessionDir, { id: parsed.sessionId });
}

/** @internal Fast `--list-models` gate: only bypass extension loading when no explicit extensions or factories are requested. */
export function canUseFastListModelsPath(
	parsed: Pick<Args, "listModels" | "noExtensions">,
	resolvedExtensionPaths: readonly string[] | undefined,
	extensionFactories?: readonly ExtensionFactory[],
): boolean {
	return (
		parsed.listModels !== undefined &&
		parsed.noExtensions === true &&
		!resolvedExtensionPaths?.length &&
		!extensionFactories?.length
	);
}

/** @internal Fast `--list-models` registry preparation with saved Bedrock scope, exported for boundary regressions. */
export async function prepareFastListModelsRegistry(options: {
	authStorage: AuthStorage;
	settingsManager: BedrockScopeSettingsSource;
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<ModelRegistry> {
	const [{ bindSavedBedrockScope }, { ModelRegistry: Registry }, { configFile }] = await Promise.all([
		import("./core/bedrock-scope.ts"),
		import("./core/model-registry.ts"),
		import("./core/agent-paths.ts"),
	]);
	const registry = options.agentDir
		? Registry.create(options.authStorage, configFile(options.agentDir, "models.json"))
		: Registry.create(options.authStorage);
	bindSavedBedrockScope(options.settingsManager, registry, options.env);
	return registry;
}

async function runListModels(
	modelRegistry: Parameters<typeof import("./cli/list-models.ts").listModels>[0],
	arg: string | true,
) {
	const { listModels } = await import("./cli/list-models.ts");
	await listModels(modelRegistry, typeof arg === "string" ? arg : undefined);
}

/** @internal CLI session construction, exported for boundary regressions. */
export function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	hasExistingSession: boolean,
	modelRegistry: MainModelSource,
	settingsManager: SettingsManager,
	cwd: string,
): {
	options: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	diagnostics: AgentSessionRuntimeDiagnostic[];
} {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliThinkingFromModel = false;

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --provider <name> to select that provider's default model
	// - supports --model <provider>/<pattern>
	if (parsed.model || parsed.provider) {
		const resolved = parsed.model
			? resolveCliModel({
					cliProvider: parsed.provider,
					cliModel: parsed.model,
					modelRegistry,
				})
			: resolveCliProviderDefault({
					cliProvider: parsed.provider,
					modelRegistry,
				});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error });
		}
		if (resolved.model) {
			options.model = resolved.model;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (parsed.model && !parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	// Record whether model/thinking came from an explicit CLI flag (before the profile fills them
	// in below), so AgentSession can re-apply profile model/thinking on reload without clobbering
	// an explicit --model/--thinking.
	options.isExplicitModel = !!parsed.model;
	options.isExplicitThinking = !!parsed.thinking || cliThinkingFromModel;

	// Model/Thinking from active profiles if not explicitly set via CLI flags
	const activeProfileNames = settingsManager.getActiveResourceProfileNames();
	if (activeProfileNames.length > 0) {
		const profileSettings = resolveProfileModelSettings({
			activeProfileNames,
			registry: settingsManager.getProfileRegistry(),
			modelRegistry,
			cwd,
		});
		if (profileSettings.warning) {
			diagnostics.push({ type: "warning", message: profileSettings.warning });
		}
		if (profileSettings.error) {
			diagnostics.push({
				type: "warning",
				message: `Active profile model resolution error: ${profileSettings.error}`,
			});
		}
		if (!options.model && profileSettings.model) {
			options.model = profileSettings.model;
		}
		if (!parsed.thinking && profileSettings.thinkingLevel) {
			options.thinkingLevel = profileSettings.thinkingLevel;
		}
	}

	if (!options.model && scopedModels.length > 0 && !hasExistingSession) {
		// Check if saved default is in scoped models - use it if so, otherwise first scoped model
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModelId = settingsManager.getDefaultModel();
		const savedModel = savedProvider && savedModelId ? modelRegistry.find(savedProvider, savedModelId) : undefined;
		const savedInScope = savedModel ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel)) : undefined;

		if (savedInScope) {
			options.model = savedInScope.model;
			// Use thinking level from scoped model config if explicitly set
			if (!parsed.thinking && savedInScope.thinkingLevel) {
				options.thinkingLevel = savedInScope.thinkingLevel;
			}
		} else {
			options.model = scopedModels[0].model;
			// Use thinking level from first scoped model if explicitly set
			if (!parsed.thinking && scopedModels[0].thinkingLevel) {
				options.thinkingLevel = scopedModels[0].thinkingLevel;
			}
		}
	}

	// Thinking level from CLI (takes precedence over scoped model thinking levels set above)
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
	}
	options.serviceTier = parsed.serviceTier;

	// Scoped models for Ctrl+P cycling
	// Keep thinking level undefined when not explicitly set in the model pattern.
	// Undefined means "inherit current session thinking level" during cycling.
	if (scopedModels.length > 0 || (parsed.models ?? settingsManager.getEnabledModels()) !== undefined) {
		options.scopedModels = scopedModels.map((sm) => ({
			model: sm.model,
			thinkingLevel: sm.thinkingLevel,
		}));
		// The same configured scope is the router's candidate pool, recorded with its provenance so a
		// later orchestration override can pin the cycling list without narrowing the pool. Preserve
		// explicit empty and unmatched scopes: losing them would expand eligibility to all favorites.
		options.routerPool = {
			source: parsed.models !== undefined ? "cli_models" : "enabled_models",
			models: options.scopedModels.map((sm) => ({ model: sm.model, thinkingLevel: sm.thinkingLevel })),
		};
	}

	// API key from CLI - set in authStorage
	// (handled by caller before createAgentSession)

	// Tools
	if (parsed.noTools) {
		options.noTools = "all";
	} else if (parsed.noBuiltinTools) {
		options.noTools = "builtin";
	}
	if (parsed.tools) {
		options.tools = [...parsed.tools];
	}
	if (parsed.excludeTools) {
		options.excludeTools = [...parsed.excludeTools];
	}

	return { options, cliThinkingFromModel, diagnostics };
}

async function showStartupSelector<T>(
	settingsManager: SettingsManager,
	title: string,
	options: Array<{ label: string; value: T }>,
): Promise<T | undefined> {
	const [
		{ applyTerminalSettings, ProcessTerminal, setKeybindings, TUI },
		{ KeybindingsManager },
		{ terminalCapabilityOverridesFromSettings },
		{ ExtensionSelectorComponent },
		{ prepareStandaloneScreen },
	] = await Promise.all([
		import("@caupulican/pi-tui"),
		import("./core/keybindings.ts"),
		import("./modes/interactive/terminal-capability-settings.ts"),
		import("./modes/interactive/components/extension-selector.ts"),
		import("./cli/standalone-screen.ts"),
	]);
	await prepareStandaloneScreen(settingsManager);
	setKeybindings(KeybindingsManager.create());

	return new Promise((resolve) => {
		// Must run before TUI/ProcessTerminal construction can call getCapabilities() and cache a
		// settings-less result (P1g), same as interactive-mode.ts's main TUI startup.
		applyTerminalSettings(terminalCapabilityOverridesFromSettings(settingsManager));
		const ui = new TUI(new ProcessTerminal(), settingsManager.getShowHardwareCursor());
		ui.setClearOnShrink(settingsManager.getClearOnShrink());

		let settled = false;
		const finish = (result: T | undefined) => {
			if (settled) return;
			settled = true;
			ui.stop();
			resolve(result);
		};

		const selector = new ExtensionSelectorComponent(
			title,
			options.map((option) => option.label),
			(option) => finish(options.find((entry) => entry.label === option)?.value),
			() => finish(undefined),
			{ tui: ui },
		);
		ui.addChild(selector);
		ui.setFocus(selector);
		ui.start();
	});
}

async function promptForMissingSessionCwd(
	issue: SessionCwdIssue,
	settingsManager: SettingsManager,
): Promise<string | undefined> {
	return showStartupSelector(settingsManager, formatMissingSessionCwdPrompt(issue), [
		{ label: "Continue", value: issue.fallbackCwd },
		{ label: "Cancel", value: undefined },
	]);
}

function resolveProjectTrusted(options: {
	cwd: string;
	trustStore: ProjectTrustStore;
	trustDefault: "trusted" | "untrusted";
	trustOverride?: boolean;
	appMode: AppMode;
	/** Whether this invocation runs a session (not --help or --list-models), so an untrusted run is worth announcing. */
	runsSession: boolean;
}): boolean {
	if (options.trustOverride !== undefined) return options.trustOverride;
	const trusted = resolveProjectTrust(options.cwd, options.trustStore, options.trustDefault);
	// The interactive app announces it in the conversation; other modes would otherwise read project
	// settings (toolkit scripts, models, extensions) silently not applying as them being broken.
	if (!trusted && options.runsSession && options.appMode !== "interactive")
		console.error(
			chalk.yellow(
				`Project ${options.cwd} is untrusted (a saved decision or the projectTrust setting), so its .pi settings, extensions and instructions are not loaded. Pass --approve (-a) to trust it for this run, or trust it with /trust in the interactive app.`,
			),
		);
	return trusted;
}

export interface MainOptions {
	extensionFactories?: ExtensionFactory[];
}

export async function main(args: string[], options?: MainOptions) {
	if (args[0] === "lfm3") return (await import("./cli/lfm3-command.ts")).runLfm3Cli(args.slice(1));
	if (args[0] === "accounting-reconcile")
		return (await import("./cli/reconcile-accounting.ts")).runAccountingReconcileCommand(args.slice(1));
	if (args[0] === "--collaboration-peer") {
		console.log(
			JSON.stringify(await (await import("./cli/collaboration-peer.ts")).runCollaborationPeer(args.slice(1))),
		);
		return;
	}
	if (args[0] === "--collaboration-worker")
		return (await import("./cli/collaboration-worker.ts")).runCollaborationWorker(args.slice(1));
	const runtimeChannel = initializeRuntimeChildChannel();
	resetTimings();
	const workAgentDir = getAgentDir();
	process.env[PI_WORK_ROOT_ENV] = getWorkRoot(workAgentDir);
	configureTuiDiagnosticWorkDir(workAgentDir);
	const offlineMode = args.includes("--offline") || isTruthyEnvFlag(process.env.PI_OFFLINE);
	if (offlineMode) {
		process.env.PI_OFFLINE = "1";
		process.env.PI_SKIP_VERSION_CHECK = "1";
	}

	if (args[0] === "doctor") {
		const { formatDoctorReport, runDoctor } = await import("./core/doctor.ts");
		const report = await runDoctor(undefined, { silent: false });
		console.log(formatDoctorReport(report));
		process.exitCode = report.checks.some((check) => !check.present) ? 1 : 0;
		return;
	}

	if (["install", "remove", "uninstall", "update", "list"].includes(args[0] ?? "")) {
		if (await (await import("./package-manager-cli.ts")).handlePackageCommand(args)) {
			if (args[0] === "update" && process.exitCode !== 1)
				await (await import("./core/doctor.ts")).runUpdatePreflight();
			return;
		}
	}
	if (args[0] === "config" && (await (await import("./package-manager-cli.ts")).handleConfigCommand(args))) return;
	if (args[0] === "auth" && (await (await import("./cli/auth-check.ts")).handleAuthCommand(args))) return;

	const parsed = parseArgs(args);
	const runtimeRestart = runtimeChannel?.handoff;
	if (runtimeRestart) applyRuntimeRestartArgs(parsed, runtimeRestart);
	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		const errors = parsed.diagnostics.filter((d) => d.type === "error");
		if (errors.length > 0) {
			exitProcess(1, "refused", errors.map((d) => d.message).join("\n"));
		}
	}
	time("parseArgs");
	applyLaunchEnvironment(parsed);
	let appMode = resolveAppMode(parsed, process.stdin.isTTY);
	let hasHumanUI = appMode === "interactive" && getSessionRole() === "main";
	// The CLI entry decides this before loading the program; SDK callers reach it here.
	if (
		!options?.extensionFactories?.length &&
		isSupervisedInteractiveLaunch(args, parsed, process.env, process.stdin.isTTY)
	) {
		if (await superviseInteractiveRuntime(args)) return;
	}
	const shouldTakeOverStdout = appMode !== "interactive";
	if (!parsed.help && parsed.listModels === undefined && !parsed.export && !parsed.version) {
		startCliPowerShellWarmStart({ cwd: process.cwd(), env: process.env });
	}
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.version) {
		console.log(VERSION);
		exitProcess(0, "completed");
	}

	if (parsed.export) {
		let result: string;
		try {
			const { exportFromFile } = await import("./core/export-html/index.ts");
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			result = await exportFromFile(parsed.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			refuseInvocation(`Error: ${message}`);
		}
		console.log(`Exported to: ${result}`);
		exitProcess(0, "completed");
	}

	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		refuseInvocation("Error: @file arguments are not supported in RPC mode");
	}

	validateForkFlags(parsed);
	validateSessionIdFlags(parsed);

	// Run migrations (pass cwd for project-local migrations)
	const { migratedAuthProviders: migratedProviders, deprecationWarnings } = runMigrations(process.cwd());
	time("runMigrations");

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const trustStore = new ProjectTrustStore(agentDir);
	const trustDefault = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getProjectTrustDefault();
	const startupProjectTrusted = parsed.projectTrustOverride ?? resolveProjectTrust(cwd, trustStore, trustDefault);
	const startupSettingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: startupProjectTrusted });
	reportDiagnostics(collectSettingsDiagnostics(startupSettingsManager, "startup session lookup"));

	// Decide the final runtime cwd before creating cwd-bound runtime services.
	// --session and --resume may select a session from another project, so project-local
	// settings, resources, provider registrations, and models must be resolved only after
	// the target session cwd is known. The startup-cwd settings manager is used only for
	// sessionDir lookup during session selection.
	const envSessionDir = process.env[ENV_SESSION_DIR];
	const sessionDir =
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		startupSettingsManager.getSessionDir();
	let sessionManager = await createSessionManager(parsed, cwd, sessionDir, startupSettingsManager, hasHumanUI);
	const missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManager, cwd);
	if (missingSessionCwdIssue) {
		if (hasHumanUI) {
			const selectedCwd = await promptForMissingSessionCwd(missingSessionCwdIssue, startupSettingsManager);
			if (!selectedCwd) {
				exitProcess(0, "completed");
			}
			sessionManager = openSession(missingSessionCwdIssue.sessionFile!, sessionDir, selectedCwd);
		} else {
			refuseInvocation(new MissingSessionCwdError(missingSessionCwdIssue).message);
		}
	}
	// A session a channel or bot host holds is refused with its one message before `--name` or the session writes to it.
	const hosted = hostedSessionRefusalOf(sessionManager);
	if (hosted !== undefined) refuseInvocation(hosted);
	if (parsed.name !== undefined) {
		const name = parsed.name.trim();
		if (!name) refuseInvocation("Error: --name requires a non-empty value");
		sessionManager.appendSessionInfo(name);
	}
	time("createSessionManager");

	const trustPromptMode: AppMode = parsed.help || parsed.listModels !== undefined || !hasHumanUI ? "print" : appMode;
	const projectTrustedForSession = resolveProjectTrusted({
		cwd: sessionManager.getCwd(),
		trustStore,
		trustDefault,
		trustOverride: parsed.projectTrustOverride,
		appMode: trustPromptMode,
		runsSession: !parsed.help && parsed.listModels === undefined,
	});

	const resolvedExtensionPaths = resolveCliPaths(cwd, parsed.extensions);
	const resolvedSkillPaths = resolveCliPaths(cwd, parsed.skills);
	const resolvedPromptTemplatePaths = resolveCliPaths(cwd, parsed.promptTemplates);
	const resolvedThemePaths = resolveCliPaths(cwd, parsed.themes);
	const authStorage = AuthStorage.create();
	if (!offlineMode && !parsed.help) {
		await (await import("./cli/auth-check.ts")).refreshStaleModelCatalogs(authStorage);
	}
	if (canUseFastListModelsPath(parsed, resolvedExtensionPaths, options?.extensionFactories)) {
		const modelRegistry = await prepareFastListModelsRegistry({
			authStorage,
			settingsManager: startupSettingsManager,
			agentDir,
		});
		await runListModels(modelRegistry, parsed.listModels!);
		return;
	}
	const [
		{ CreatedSessionFailure, createAgentSessionRuntime, prepareAgentSessionRuntime },
		{ createAgentSessionFromServices, createAgentSessionServices },
	] = await Promise.all([import("./core/agent-session-runtime.ts"), import("./core/agent-session-services.ts")]);
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
	}) => {
		const projectTrusted =
			cwd === sessionManager.getCwd()
				? projectTrustedForSession
				: (parsed.projectTrustOverride ?? resolveProjectTrust(cwd, trustStore, trustDefault));
		const runtimeSettingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
		const orchestrationDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
		const orchestrationProfileId =
			parsed.orchestrationProfile?.trim() || runtimeSettingsManager.getActiveOrchestrationProfile();
		let orchestrationProfile: OrchestrationProfile | undefined;
		if (orchestrationProfileId) {
			const loaded = new OrchestrationProfileStore({ agentDir, cwd, projectTrusted }).load();
			orchestrationDiagnostics.push(
				...loaded.diagnostics.map((diagnostic) => ({
					type: "warning" as const,
					message: `Orchestration profile ignored (${diagnostic.path}): ${diagnostic.message}`,
				})),
			);
			orchestrationProfile = loaded.registry.get(orchestrationProfileId);
			if (!orchestrationProfile) {
				orchestrationDiagnostics.push({
					type: "error",
					message: `Orchestration profile '${orchestrationProfileId}' was not found.`,
				});
			} else {
				runtimeSettingsManager.setRuntimeResourceProfiles([...orchestrationProfile.resourceProfileNames]);
				const conflictingFlags = [
					...(parsed.model || parsed.provider ? ["--model/--provider"] : []),
					...(parsed.models ? ["--models"] : []),
					...(parsed.thinking ? ["--thinking"] : []),
					...(parsed.tools || parsed.excludeTools || parsed.noTools || parsed.noBuiltinTools
						? ["--tools/--exclude-tools/--no-tools"]
						: []),
					...(parsed.resourceProfiles ? ["--resource-profile"] : []),
				];
				if (conflictingFlags.length > 0) {
					orchestrationDiagnostics.push({
						type: "error",
						message: `Orchestration profile '${orchestrationProfile.profileId}' owns model, thinking, tools, and resources; remove conflicting ${conflictingFlags.join(", ")}.`,
					});
				}
			}
		}
		if (parsed.resourceProfileJson) {
			for (const profileInput of parsed.resourceProfileJson) {
				const { profiles, errors } = parseResourceProfileInput(profileInput);
				if (errors.length > 0) {
					reportDiagnostics(
						errors.map((message) => ({
							type: "warning" as const,
							message: `--resource-profile-json ignored entry: ${message}`,
						})),
					);
				}
				runtimeSettingsManager.addInlineResourceProfileDefinitions(profiles);
			}
		}
		if (!orchestrationProfile && parsed.resourceProfiles && parsed.resourceProfiles.length > 0) {
			runtimeSettingsManager.setRuntimeResourceProfiles(parsed.resourceProfiles);
		}
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			authStorage,
			settingsManager: runtimeSettingsManager,
			extensionFlagValues: parsed.unknownFlags,
			resourceLoaderOptions: {
				additionalExtensionPaths: resolvedExtensionPaths,
				additionalSkillPaths: resolvedSkillPaths,
				additionalPromptTemplatePaths: resolvedPromptTemplatePaths,
				additionalThemePaths: resolvedThemePaths,
				noExtensions: parsed.noExtensions,
				noSkills: parsed.noSkills,
				noPromptTemplates: parsed.noPromptTemplates,
				noThemes: parsed.noThemes,
				noContextFiles: parsed.noContextFiles,
				systemPrompt: parsed.systemPrompt,
				appendSystemPrompt: parsed.appendSystemPrompt,
				extensionFactories: options?.extensionFactories,
			},
		});
		try {
			const { settingsManager, modelRegistry, resourceLoader } = services;
			const diagnostics: AgentSessionRuntimeDiagnostic[] = [
				...services.diagnostics,
				...orchestrationDiagnostics,
				...collectSettingsDiagnostics(settingsManager, "runtime creation"),
				...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
					type: "warning" as const,
					message: `Failed to load extension "${path}": ${error}`,
				})),
			];

			const modelPatterns = parsed.models ?? settingsManager.getEnabledModels();
			const scopedModels =
				modelPatterns && modelPatterns.length > 0 ? await resolveModelScope(modelPatterns, modelRegistry) : [];
			return prepareAgentSessionRuntime({
				activate: async (freshManager, activationSignal) => {
					const {
						options: sessionOptions,
						cliThinkingFromModel,
						diagnostics: sessionOptionDiagnostics,
					} = buildSessionOptions(
						parsed,
						scopedModels,
						freshManager.buildSessionContext().messages.length > 0,
						modelRegistry,
						settingsManager,
						cwd,
					);
					diagnostics.push(...sessionOptionDiagnostics);
					let orchestrationModel: ReturnType<typeof resolveConfiguredOrchestrationModel>;
					if (orchestrationProfile) {
						orchestrationModel = resolveConfiguredOrchestrationModel(orchestrationProfile, modelRegistry);
						if (!orchestrationModel) {
							diagnostics.push({
								type: "error",
								message: `Orchestration profile '${orchestrationProfile.profileId}' has no configured, authenticated model that supports its exact thinking level.`,
							});
						} else {
							// The profile owns the model, thinking level, cycling scope and tools; the SDK derives
							// every one of them from the profile itself, and rejects a caller that also supplies
							// them. So the CLI hands over the profile and nothing it owns. The router's candidate
							// pool is not owned by a profile and is still passed (it is the operator's Models
							// configuration, which a profiled session routes across).
							sessionOptions.orchestrationProfile = orchestrationProfile;
						}
					}

					// A profiled session's model comes from the profile, not from sessionOptions.
					const launchModel = orchestrationModel?.model ?? sessionOptions.model;
					if (parsed.apiKey) {
						if (!launchModel) {
							diagnostics.push({
								type: "error",
								message:
									"--api-key requires a model to be specified via --model, --provider/--model, or --models",
							});
						} else {
							authStorage.setRuntimeApiKey(launchModel.provider, parsed.apiKey);
						}
					}
					const created = await createAgentSessionFromServices({
						services,
						sessionManager: freshManager,
						activationSignal,
						sessionStartEvent,
						serviceTier: sessionOptions.serviceTier,
						// Never owned by an orchestration profile: the pool is the operator's Models configuration.
						routerPool: sessionOptions.routerPool,
						customTools: sessionOptions.customTools,
						...(sessionOptions.orchestrationProfile
							? { orchestrationProfile: sessionOptions.orchestrationProfile }
							: {
									model: sessionOptions.model,
									thinkingLevel: sessionOptions.thinkingLevel,
									isExplicitModel: sessionOptions.isExplicitModel,
									isExplicitThinking: sessionOptions.isExplicitThinking,
									scopedModels: sessionOptions.scopedModels,
									tools: sessionOptions.tools,
									excludeTools: sessionOptions.excludeTools,
									noTools: sessionOptions.noTools,
									toolProfileFilter: settingsManager.getResourceProfileFilter("tools"),
								}),
					});
					try {
						// After the session exists: an unset `modelRouter.enabled` follows whether it has System One.
						diagnostics.push(
							...collectModelRouterConfigDiagnostics(
								settingsManager.getModelRouterSettings(),
								modelRegistry,
								agentDir,
							).map((message) => ({
								type: "warning" as const,
								message,
							})),
						);
						const cliThinkingOverride = parsed.thinking !== undefined || cliThinkingFromModel;
						if (created.session.model && cliThinkingOverride) {
							created.session.setThinkingLevel(created.session.thinkingLevel);
						}
						if (orchestrationProfile && orchestrationModel) {
							const capabilities = [...orchestrationProfile.capabilityCeiling];
							created.session.capabilityEnvelope = {
								id: `orchestration-profile:${orchestrationProfile.profileId}`,
								profileId: orchestrationProfile.profileId,
								capabilities,
								allowedTools: [...orchestrationProfile.toolNames],
								...(capabilities.some(
									(capability) =>
										capability === "filesystem.read" ||
										capability === "filesystem.write" ||
										capability === "worktree.read" ||
										capability === "worktree.mutate",
								)
									? { allowedPaths: [cwd] }
									: {}),
								...envelopeCostCeilings(orchestrationProfile.budget),
								createdAt: new Date().toISOString(),
							};
						}

						return {
							...created,
							services,
							diagnostics,
						};
					} catch (error) {
						// Hand the created session back: the runtime disposes it in full rather than leaking it.
						throw new CreatedSessionFailure(created.session, created.sessionManager, error);
					}
				},
				dispose: () => services.resourceLoader.dispose?.(),
			});
		} catch (error) {
			try {
				await services.resourceLoader.dispose?.();
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "Runtime service preparation and cleanup failed");
			}
			throw error;
		}
	};
	time("createRuntime");
	// The warnings a quitting session still holds: the host that owns the terminal decides where they are shown (see the modes).
	const terminalWarnings = new TerminalWarnings();
	const runtime = await retryOnSessionHomeChange(sessionManager, (manager) =>
		createAgentSessionRuntime(createRuntime, {
			cwd: manager.getCwd(),
			agentDir,
			sessionManager: manager,
			onTerminalWarnings: (warnings) => terminalWarnings.write(warnings),
		}),
	).catch((error: unknown) => {
		// A host that took the session after the check above refuses its lease: the same refusal, in the owner's words.
		if (error instanceof SessionHostedError) refuseInvocation(hostedSessionRefusal(error));
		throw error;
	});
	time("createAgentSessionRuntime");
	const { services, session, modelFallbackMessage } = runtime;
	if (runtimeRestart && session.sessionId !== runtimeRestart.sessionId) {
		await runtime.dispose();
		throw new Error("Core restart resolved a different session; automatic continuation refused.");
	}
	// This session will run commands: warm its shell alongside the rest of startup so the first one
	// does not pay the Windows engine's coordinator start (every Windows bash call runs on it).
	void session.prewarmShell();
	const { settingsManager, modelRegistry, resourceLoader } = services;
	configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());
	if (parsed.resume || parsed.continue || parsed.session !== undefined) {
		// Restoring keeps owner intent (a paused goal stays paused); a bounded system guard's stop reopens, and a usage
		// limit's kept reset is waited for again, the stopped goal or turn continuing at the reset without a question.
		session.restoreGoalRuntimeAfterResume();
	}

	// A worker session (lane-bound, collaboration child, or any launcher-declared worker) refuses
	// AUTHORITATIVELY at its own startup when the model it actually resolved cannot reliably drive
	// complex agentic work unattended (full capability class, a declared context window, a working
	// native tool-call path -- see model-capability.ts's evaluateLaneWorkerModelRefusal). The parent's
	// pre-launch check is a best-effort guess that cannot see every selection input. The refusal is
	// recorded on the collaboration job (when this worker belongs to one) before exiting, so the parent
	// hears a blocked turn with the granular reason instead of a bare pane exit. No silent unbinding --
	// an ineligible model exits before the lane gate or epoch watcher ever start.
	if (getSessionRole() === "worker") {
		dropSessionSecretsFromProcess();
		// Every repository write this worker makes (its shell, python, run_process and the worktree_sync engine's
		// own git calls all inherit this process environment) records the worker as committer.
		exportWorkerCommitterIdentity();
		// The model rule is for lane workers: a worktree lane, a collaboration job member or an orchestration
		// agent. Other worker-role children (the read-only Auto Learn learner) carry no complex agentic work.
		const isLaneWorker =
			getBoundWorktreeLaneKey() !== undefined ||
			getOrchestrationAgentId() !== undefined ||
			process.env.PI_COLLABORATION_JOB_ID !== undefined;
		const laneWorkerRefusal = isLaneWorker ? session.getLaneWorkerRefusal() : undefined;
		if (laneWorkerRefusal) {
			const message = formatLaneWorkerRefusal(laneWorkerRefusal, getBoundWorktreeLaneKey());
			console.error(chalk.red(message));
			try {
				createCollaborationPeerContext()?.refuse({
					reason: laneWorkerRefusal.reason,
					capabilityClass: laneWorkerRefusal.capabilityClass,
					...(laneWorkerRefusal.contextWindow !== undefined
						? { contextWindow: laneWorkerRefusal.contextWindow }
						: {}),
					message,
				});
			} catch (error) {
				console.error(
					chalk.red(
						`Could not record the lane-worker refusal: ${error instanceof Error ? error.message : String(error)}`,
					),
				);
			}
			await disposeRuntimeAndExit(runtime, 1, "refused", message);
			return;
		}
		// What a tool-only extension grant ignores, at startup or later during a tool call, is recorded on the
		// collaboration job the moment it first happens (once per distinct label), so the parent hears it in
		// the turn's terminal summary. A job that cannot be reached is reported, never silently dropped.
		try {
			const peer = createCollaborationPeerContext();
			if (peer) {
				let reportedFailure = false;
				onToolOnlyIgnored((notice) => {
					try {
						peer.notice(notice);
					} catch (error) {
						if (reportedFailure) return;
						reportedFailure = true;
						console.error(
							chalk.red(
								`Could not record an ignored-by-grant notice: ${error instanceof Error ? error.message : String(error)}`,
							),
						);
					}
				});
			}
		} catch (error) {
			console.error(
				chalk.red(
					`Ignored-by-grant notices will not reach the parent: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
	}

	// A read-only command (--help, --list-models) uses an in-memory session and has nothing to
	// supervise. Do not start either runtime: even an awaited startup would create needless state
	// and violate the read-only zero-write contract.
	const isReadOnlyCommand = parsed.help || parsed.listModels !== undefined;

	// Session-owned supervision is replaced with /new, /resume, and /fork. This keeps notices,
	// process identity, orphan recovery, and worktree watchers bound to the active session instead
	// of retaining the initial session after it has been disposed.
	let retentionSweep: Promise<void> | undefined;
	if (!isReadOnlyCommand) {
		const supervision = new SessionSupervisionRuntime({
			agentDir,
			orchestrationProfileId: parsed.orchestrationProfile?.trim() || undefined,
			observeProcess: probeProcessLiveness,
			resumeWorker: launchResumableWorker,
			onDiagnostic: (message) => {
				console.error(chalk.yellow(`Warning: ${message}`));
			},
			requestExit: () => disposeRuntimeAndExit(runtime, 0, "wind-down"),
		});
		runtime.registerSessionResource(supervision);
		await supervision.start(session, runtime);
		// Once per main-session process, after this session's process-matrix entry is registered, so
		// its own and every live peer's bundle is already protected. Bounded; never fails startup.
		if (getSessionRole() === "main") {
			// Interactive startup never waits for the sweep (up to 1,024 bundles across every home); its diagnostics reach the session
			// as warnings, since stderr output would corrupt the running UI. Every other mode awaits it, so an exit
			// cannot cut a removal short.
			const interactiveStart = appMode === "interactive";
			const report = (message: string): void => {
				if (appMode === "interactive") session.emitHostWarning(message);
				else console.error(chalk.yellow(`Warning: ${message}`));
			};
			retentionSweep = sweepSessionBundles({
				agentDir,
				currentSessionId: runtime.sessionManager.getSessionId(),
			}).then(
				(retention) => {
					for (const diagnostic of retention.diagnostics) report(diagnostic);
				},
				(error: unknown) => {
					report(
						`session bundle retention failed: ${error instanceof Error ? error.message : String(error)}`.slice(
							0,
							240,
						),
					);
				},
			);
			if (!interactiveStart) await retentionSweep;
		}
	}

	if (parsed.help) {
		const extensionFlags = resourceLoader
			.getExtensions()
			.extensions.flatMap((extension) => Array.from(extension.flags.values()));
		printHelp(extensionFlags);
		await disposeRuntimeAndExit(runtime, 0, "completed");
		return;
	}

	if (parsed.listModels !== undefined) {
		await runListModels(modelRegistry, parsed.listModels);
		await disposeRuntimeAndExit(runtime, 0, "completed");
		return;
	}

	// Read piped stdin content (if any) - skip for RPC mode which uses stdin for JSON-RPC
	let stdinContent: string | undefined;
	if (appMode !== "rpc") {
		stdinContent = await readPipedInput(process.stdin, process.stdin.isTTY);
		if (stdinContent !== undefined && appMode === "interactive") {
			appMode = "print";
			hasHumanUI = false;
			// Piped input turned this run non-interactive: warnings go to stderr and exit must not cut the sweep.
			await retentionSweep;
		}
	}
	time("readPipedStdin");

	const { initialMessage, initialImages } = await prepareInitialMessage(
		parsed,
		settingsManager.getImageAutoResize(),
		stdinContent,
	);
	time("prepareInitialMessage");
	const { initTheme, stopThemeWatcher } = await import("./presentation/theme/theme.ts");
	initTheme(settingsManager.getTheme(), hasHumanUI);
	time("initTheme");

	// Show deprecation warnings in interactive mode
	if (hasHumanUI && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}

	time("resolveModelScope");
	reportDiagnostics(runtime.diagnostics);
	const diagnosticErrors = runtime.diagnostics.filter((diagnostic) => diagnostic.type === "error");
	if (diagnosticErrors.length > 0) {
		await disposeRuntimeAndExit(
			runtime,
			1,
			"refused",
			diagnosticErrors.map((diagnostic) => diagnostic.message).join("\n"),
		);
		return;
	}
	time("createAgentSession");

	if (appMode !== "interactive" && !session.model) {
		const message = formatNoModelsAvailableMessage();
		console.error(chalk.red(message));
		await disposeRuntimeAndExit(runtime, 1, "refused", message);
		return;
	}

	const startupBenchmark = isTruthyEnvFlag(process.env.PI_STARTUP_BENCHMARK);
	if (startupBenchmark && appMode !== "interactive") {
		console.error(chalk.red("Error: PI_STARTUP_BENCHMARK only supports interactive mode"));
		await disposeRuntimeAndExit(runtime, 1, "refused");
		return;
	}

	if (appMode === "rpc") {
		printTimings();
		const { runRpcMode } = await import("./modes/rpc/rpc-mode.ts");
		await runRpcMode(runtime, terminalWarnings);
	} else if (appMode === "interactive") {
		const nativePiRuntime = new SessionNativePiActivityRuntime({
			deferInitialSettlement: true,
			onError: (error) =>
				console.error(chalk.yellow(`Collaboration activity signal failed: ${String(error).slice(0, 512)}`)),
		});
		runtime.registerSessionResource(nativePiRuntime);
		await nativePiRuntime.start(session, runtime);
		// CI diagnostics use the held warning channel: the interactive host owns the screen meanwhile.
		const ciEvents =
			getSessionRole() === "main"
				? new CiSessionResource((message) => terminalWarnings.write([message]))
				: undefined;
		if (ciEvents) runtime.registerSessionResource(ciEvents);
		await applyInterfaceLanguage(settingsManager, process.env);
		bindInterfaceLanguage(settingsManager, process.env);
		const { InteractiveMode } = await import("./modes/interactive/interactive-mode.ts");
		const interactiveMode = new InteractiveMode(runtime, {
			ciStatus: ciEvents,
			terminalWarnings,
			migratedProviders,
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
			hasHumanAudience: hasHumanUI,
		});
		if (nativePiRuntime.active) {
			await interactiveMode.init();
			await nativePiRuntime.activate();
		}
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			printTimings();
			interactiveMode.stop();
			stopThemeWatcher();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			await disposeRuntimeAndExit(runtime, 0, "completed");
			return;
		}

		await interactiveMode.init();
		// The registered resource retains and joins startup in the background and reports through its
		// diagnostic channel; remote discovery never delays owner input.
		await ciEvents?.start(session, runtime);
		printTimings();
		if (!options?.extensionFactories?.length) {
			await bindInteractiveRuntimeRestart(runtime, () => {
				interactiveMode.stop();
				stopThemeWatcher();
			});
		}
		if (runtimeRestart) {
			await session.runtimeUpdates.resumeRestart(
				runtimeRestart.id,
				runtimeRestart.disposition === "rollback"
					? (runtimeRestart.error ?? "Candidate failed before verification.")
					: undefined,
			);
		} else if (
			session.runtimeUpdates.getState() &&
			!["complete", "stopped"].includes(session.runtimeUpdates.getState()!.status)
		) {
			await session.runtimeUpdates.resumeInterrupted();
		}
		if (!initialMessage && parsed.messages.length === 0) session.restoreOrdinaryWorkAfterResume();
		await interactiveMode.run();
	} else {
		printTimings();
		const { runPrintMode } = await import("./modes/print-mode.ts");
		const exitCode = await runPrintMode(runtime, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			initialMessage,
			initialImages,
			printUsage: parsed.printUsage,
			literalPrompt: parsed.literalPrompt,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) process.exitCode = exitCode;
		return;
	}
}
