/**
 * Session-picker, tree/fork navigation, and model-selector flows extracted from
 * interactive-mode.
 *
 * Each entry opens a selector overlay (via `host.showSelector`) or renders a
 * session-info block, driving `AgentSession`/`AgentSessionRuntime` navigation and
 * the fork/resume/clone/goal-continuation paths. The interdependent selector
 * flows share one narrow `SessionFlowHost` seam; the three prototype-tested leaf
 * commands (`handleCloneCommand`, `handleGoalContinueCommand`,
 * `handleSessionCommand`) take their own minimal host shapes so their behaviour
 * tests keep exercising them through interactive-mode's thin wrappers unchanged.
 */

import { randomUUID } from "node:crypto";
import { type Api, type Model, modelsAreEqual } from "@caupulican/pi-ai";
import type { EditorComponent } from "@caupulican/pi-tui";
import { type Component, type Container, Loader, Spacer, type TUI } from "@caupulican/pi-tui";
import type {
	AgentSession,
	GoalContinuationLoopOptions,
	GoalContinuationLoopResult,
} from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type { ExtensionCommandContext, ExtensionRunner } from "../../core/extensions/index.ts";
import { describeGoalAutoContinue } from "../../core/goals/goal-auto-continue-state.ts";
import {
	clearPersistedGoal,
	editPersistedGoal,
	getGoalStateRevision,
	isSystemBlockedGoal,
	matchesGoalStateRevision,
	type PersistedGoalStateHost,
	persistGoalAction,
	replaceGoal,
	resumeGoal,
} from "../../core/goals/goal-lifecycle.ts";
import { refusedGoalActionText } from "../../core/goals/goal-refusal.ts";
import { isGoalExecutionActive, isGoalResumableStatus } from "../../core/goals/goal-state.ts";
import { applyGoalAction } from "../../core/goals/goal-tool-core.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { isCommandCodeReference, withdrawnModelError } from "../../core/models/catalog-reference.ts";
import type { ModelRegistry } from "../../core/models/model-registry.ts";
import { findExactModelReferenceMatch } from "../../core/models/model-resolver.ts";
import { modelScopeEditor } from "../../core/models/session-model-scope.ts";
import { sessionStorageRootsOfFile } from "../../core/orchestration/orchestration-homes.ts";
import { refuseHostedSession, SessionHostedError } from "../../core/orchestration/session-bundle-lifecycle.ts";
import { hostedSessionRefusal } from "../../core/orchestration/session-switch-failures.ts";
import type { TreeNavigationResult } from "../../core/session-tree-navigator.ts";
import type { ModelFavorite, TreeFilterMode } from "../../core/settings/settings-schema.ts";
import { sessionsDir } from "../../core/storage/agent-paths.ts";
import { parseTaskCommand } from "../../core/tasks/task-command.ts";
import {
	addTaskStep,
	clearTaskSteps,
	compactTaskSteps,
	createTaskStepsState,
	formatTaskSteps,
	type TaskStepsState,
	updateTaskStep,
} from "../../core/tasks/task-state.ts";
import { ProjectTrustStore } from "../../core/trust-manager.ts";
import type { KeybindingsManager } from "../../core/util/keybindings.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { ThinkingLevel } from "../../kernel/index.ts";
import { SessionManager } from "../../kernel/node.ts";
import { proactiveAngleWakeEntryIds } from "../../kernel/session/parent-input-ledger.ts";
import { readSessionHeaderResult } from "../../kernel/session/session-header.ts";
import {
	BUILTIN_SLASH_COMMANDS_BY_NAME,
	isForegroundTurnLive,
	resolveSlashCommandConcurrency,
} from "../../kernel/slash-commands.ts";
import { keyText } from "../../presentation/keybinding-hints.ts";
import { plainLabel } from "../../presentation/plain-text.ts";
import { theme } from "../../presentation/theme-model.ts";
import type { FooterComponent } from "./components/footer.ts";
import { ModelSelectorComponent } from "./components/model-selector.ts";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.ts";
import { SessionSelectorComponent } from "./components/session-selector.ts";
import { ThinkingSelectorComponent } from "./components/thinking-selector.ts";
import { TreeSelectorComponent } from "./components/tree-selector.ts";
import { TrustSelectorComponent } from "./components/trust-selector.ts";
import { UserMessageSelectorComponent } from "./components/user-message-selector.ts";
import type { ExtensionUiHost } from "./extension-ui-host.ts";
import type { OrchestratorCommandSettings } from "./orchestrator-commands.ts";
import { replaceSession, type SessionReplacementHost } from "./session-replacement-errors.ts";

export { formatSessionInfo, handleSessionCommand, type SessionInfoCommandHost } from "./session-info-view.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface SessionFlowCommandsSettingsSource extends OrchestratorCommandSettings {
	getBranchSummarySkipPrompt(): boolean;
	getEnabledModels(): string[] | undefined;
	getModelFavorites(): ModelFavorite[];
	getTreeFilterMode(): TreeFilterMode;
	isProjectTrusted(): boolean;
	setProjectTrusted(trusted: boolean): void;
	setDefaultModelAndProvider(provider: string, modelId: string): void;
	setDefaultThinkingLevel(level: ThinkingLevel): void;
	setEnabledModels(patterns: string[] | undefined): void;
	toggleModelFavorite(provider: string, modelId: string): void;
}
/** Shared seam for the interdependent selector/navigation flows. */
export interface SessionFlowHost extends SessionReplacementHost {
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SessionFlowCommandsSettingsSource;
	readonly modelRegistry: ModelRegistry;
	readonly extensionRunner: ExtensionRunner;
	readonly runtimeHost: AgentSessionRuntime;
	readonly ui: TUI;
	readonly chatContainer: Container;
	readonly statusContainer: Container;
	readonly editor: EditorComponent;
	readonly footer: FooterComponent;
	readonly extensionUiHost: ExtensionUiHost;
	readonly keybindings: KeybindingsManager;
	loadingAnimation: Loader | undefined;
	captureSelectionContext?(): () => boolean;
	showSelector(
		create: (done: () => void) => { component: Component; focus: Component; onSuperseded?: () => void },
	): void;
	refreshAutonomyFooterStatus(): void;
	renderInitialMessages(options?: { forceHistoryLoad?: boolean }): Promise<void>;
	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void>;
	updateEditorBorderColor(): void;
	updateAvailableProviderCount(): Promise<void>;
	maybeWarnAboutAnthropicSubscriptionAuth(model?: Model<Api>): Promise<void>;
	checkDaxnutsEasterEgg(model: { provider: string; id: string }): void;
	getModelCandidates(): Promise<Model<Api>[]>;
	shutdown(options?: { fromSignal?: boolean }): Promise<void>;
	/** Reloads settings, instructions and extensions; resolves false when a busy session declined. */
	reload(): Promise<boolean>;
}
function finishSelectorCancellation(host: Pick<SessionFlowHost, "ui">, done: () => void): void {
	done();
	host.ui.requestRender();
}
function finishSelectorError(
	host: Pick<SessionFlowHost, "showError">,
	done: (() => void) | undefined,
	error: unknown,
): void {
	done?.();
	host.showError(error instanceof Error ? error.message : String(error));
}
const modelSelectionIntents = new WeakMap<AgentSession, object>();
function beginModelSelection(host: SessionFlowHost) {
	const session = host.session;
	const token = {};
	modelSelectionIntents.set(session, token);
	let context = host.captureSelectionContext?.();
	const isCurrent = () =>
		host.session === session && modelSelectionIntents.get(session) === token && (context?.() ?? true);
	return {
		isCurrent,
		report: (error: unknown) => {
			if (isCurrent()) finishSelectorError(host, undefined, error);
		},
		mounted: () => {
			context = host.captureSelectionContext?.();
		},
		invalidate: () => {
			if (modelSelectionIntents.get(session) === token) modelSelectionIntents.delete(session);
		},
	};
}
async function applyModel(
	host: SessionFlowHost,
	model: Model<Api>,
	isCurrent: () => boolean,
	done?: () => void,
	setDefault = false,
): Promise<void> {
	try {
		if (!isCurrent()) return;
		await host.session.setModel(model, { isCurrent });
		if (!isCurrent()) return;
		host.footer.invalidate();
		host.updateEditorBorderColor();
		done?.();
		const words = interfaceText().sessions.model;
		host.showStatus(setDefault ? words.defaultChosen(model.id) : words.chosen(model.id));
		void host.maybeWarnAboutAnthropicSubscriptionAuth(model);
		host.checkDaxnutsEasterEgg(model);
	} catch (error) {
		if (isCurrent()) finishSelectorError(host, done, error);
	}
}
export async function showModelSelector(
	host: SessionFlowHost,
	initialSearchInput?: string,
	discovery?: Promise<void>,
	intent = beginModelSelection(host),
): Promise<void> {
	try {
		await host.extensionRunner.emit({
			type: "model_selector_open",
			currentModel: host.session.model,
			scopedModels: host.session.scopedModels,
			initialSearchInput,
		});
	} catch (error) {
		intent.report(error);
		return;
	}
	if (!intent.isCurrent()) return;
	host.showSelector((done) => {
		let revision = 0;
		const choose = (model: Model<Api>, setDefault: boolean) => {
			const choice = ++revision;
			return applyModel(host, model, () => choice === revision && intent.isCurrent(), done, setDefault);
		};
		const selector = new ModelSelectorComponent(
			host.ui,
			host.session.model,
			host.settingsManager,
			host.modelRegistry,
			host.session.scopedModels,
			(model) => choose(model, false),
			() => {
				if (!intent.isCurrent()) return;
				intent.invalidate();
				finishSelectorCancellation(host, done);
			},
			initialSearchInput,
			(model) => choose(model, true),
			discovery,
		);
		return { component: selector, focus: selector, onSuperseded: intent.invalidate };
	});
	intent.mounted();
}
export async function showModelsSelector(host: SessionFlowHost): Promise<"mounted" | "empty" | "superseded"> {
	const session = host.session;
	const intent = beginModelSelection(host);
	const selection = session.modelScope.selection;
	let allModels: Model<Api>[];
	let editor: Awaited<ReturnType<typeof modelScopeEditor>>;
	try {
		await host.modelRegistry.refreshForDiscovery();
		if (!intent.isCurrent() || session.modelScope.selection !== selection) return "superseded";
		allModels = host.modelRegistry.getAvailable({ includeHidden: true });
		const patterns = selection === undefined ? host.settingsManager.getEnabledModels() : selection;
		editor = await modelScopeEditor(allModels, patterns);
	} catch (error) {
		intent.report(error);
		return "superseded";
	}
	const { initial } = editor;
	if (!intent.isCurrent() || session.modelScope.selection !== selection) return "superseded";
	if (!allModels.length && !initial?.size) {
		host.showStatus(interfaceText().sessions.model.noneAvailable);
		return "empty";
	}
	let revision = 0;
	let active = selection;
	let pending: string[] | null | undefined;
	const current = () => intent.isCurrent() && session.modelScope.selection === active;
	const applyPending = async () => {
		if (pending === undefined || !current()) return;
		const edit = revision;
		session.modelScope.apply(editor.select(pending));
		pending = undefined;
		active = session.modelScope.selection;
		await host.updateAvailableProviderCount();
		if (current() && edit === revision) host.ui.requestRender();
	};
	const updateSessionModels = async (enabledIds: string[] | null) => {
		if (!current()) return;
		++revision;
		pending = enabledIds;
		// Coalesce synchronous edits, but commit the last one before a normal close.
		await Promise.resolve();
		await applyPending();
	};
	host.showSelector((done) => {
		const selector = new ScopedModelsSelectorComponent(
			{
				allModels,
				enabledModelIds: initial ? [...initial.keys()] : null,
			},
			{
				onChange: updateSessionModels,
				onPersist: (enabledIds) => {
					if (!current()) return;
					// A refreshed catalog can restore an exact model without changing the ordered IDs.
					if (revision === 0) void updateSessionModels(enabledIds);
					host.settingsManager.setEnabledModels(editor.patterns(enabledIds));
					host.showStatus(interfaceText().sessions.model.selectionSaved);
				},
				onCancel: () => {
					if (!intent.isCurrent()) return;
					void applyPending();
					intent.invalidate();
					finishSelectorCancellation(host, done);
				},
			},
		);
		return { component: selector, focus: selector, onSuperseded: intent.invalidate };
	});
	intent.mounted();
	return "mounted";
}
export function showUserMessageSelector(host: SessionFlowHost, newSessionName?: string): void {
	const words = interfaceText().sessions.resume;
	const userMessages = host.session.getUserMessagesForForking();
	if (userMessages.length === 0) {
		host.showStatus(words.forkNoMessages);
		return;
	}
	const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;
	host.showSelector((done) => {
		const selector = new UserMessageSelectorComponent(
			userMessages.map((m) => ({ id: m.entryId, text: m.text })),
			async (entryId) => {
				try {
					const result = await host.runtimeHost.fork(entryId);
					if (result.cancelled) {
						finishSelectorCancellation(host, done);
						return;
					}
					host.renderCurrentSessionState();
					if (newSessionName) {
						await host.session.setSessionNameAsync(newSessionName);
					}
					host.editor.setText(result.selectedText ?? "", result.pasted);
					done();
					host.showStatus(newSessionName ? words.forked(newSessionName) : words.forkedUnnamed);
				} catch (error: unknown) {
					finishSelectorError(host, done, error);
				}
			},
			() => {
				finishSelectorCancellation(host, done);
			},
			initialSelectedId,
		);
		return { component: selector, focus: selector.getMessageList() };
	});
}
export async function finishTreeNavigation(
	host: SessionFlowHost,
	result: TreeNavigationResult,
	status: string,
): Promise<void> {
	await host.renderInitialMessages();
	if (result.editorText && !host.editor.getText().trim()) host.editor.setText(result.editorText, result.pasted);
	host.showStatus(status);
	void host.flushCompactionQueue({ willRetry: false });
}
export function showTreeSelector(host: SessionFlowHost, initialSelectedId?: string): void {
	const words = interfaceText().sessions.tree;
	const manager = host.sessionManager;
	const tree = manager.getTree();
	const realLeafId = manager.getLeafId();
	const initialFilterMode = host.settingsManager.getTreeFilterMode();
	if (tree.length === 0) {
		host.showStatus(words.noEntries);
		return;
	}
	host.showSelector((done) => {
		const selector = new TreeSelectorComponent(
			tree,
			realLeafId,
			host.ui.terminal.rows,
			async (entryId) => {
				// Selecting the current leaf is a no-op (already there)
				if (entryId === realLeafId) {
					done();
					host.showStatus(words.alreadyHere);
					return;
				}
				// Keep tree inspection non-blocking; block branch navigation/summarization while a turn is live.
				if (isForegroundTurnLive(host.session)) {
					host.showStatus(
						`Wait for the active turn to finish or abort it (${keyText("app.interrupt")}) before navigating or summarizing to another branch.`,
					);
					return;
				}
				// Ask about summarization
				done(); // Close selector first
				// Loop until user makes a complete choice or cancels to tree
				let wantsSummary = false;
				let customInstructions: string | undefined;
				// The answers are identifiers: the label the owner reads never decides what happens next.
				const summaryChoices = [
					{ id: "none", label: words.noSummary },
					{ id: "summary", label: words.summarize },
					{ id: "custom", label: words.summarizeCustom },
				] as const;
				// Check if we should skip the prompt (user preference to always default to no summary)
				if (!host.settingsManager.getBranchSummarySkipPrompt()) {
					while (true) {
						const answer = await host.extensionUiHost.showExtensionSelector(
							words.summarizeTitle,
							summaryChoices.map((choice) => choice.label),
						);
						if (answer === undefined) {
							// User pressed escape - re-show tree selector with same selection
							showTreeSelector(host, entryId);
							return;
						}
						const choice = summaryChoices.find((candidate) => candidate.label === answer)?.id ?? "none";
						wantsSummary = choice !== "none";
						if (choice === "custom") {
							customInstructions = await host.extensionUiHost.showExtensionEditor(words.customInstructionsTitle);
							if (customInstructions === undefined) {
								// User cancelled - loop back to summary selector
								continue;
							}
						}
						// User made a complete choice
						break;
					}
				}
				let summaryLoader: Loader | undefined;
				if (wantsSummary) {
					host.chatContainer.addChild(new Spacer(1));
					summaryLoader = new Loader(
						host.ui,
						(spinner) => theme.fg("accent", spinner),
						(text) => theme.fg("muted", text),
						words.loader(keyText("app.interrupt")),
					);
					host.statusContainer.addChild(summaryLoader);
					host.ui.requestRender();
				}
				try {
					const result = await host.session.navigateTree(entryId, {
						summarize: wantsSummary,
						customInstructions,
					});
					if (result.aborted) {
						// Summarization aborted - re-show tree selector with same selection
						host.showStatus(words.summarizationCancelled);
						showTreeSelector(host, entryId);
						return;
					}
					if (result.cancelled) {
						host.showStatus(words.navigationCancelled);
						return;
					}
					await finishTreeNavigation(host, result, words.navigated);
				} catch (error) {
					host.showError(error instanceof Error ? error.message : String(error));
				} finally {
					if (summaryLoader) {
						summaryLoader.stop();
						host.statusContainer.clear();
					}
				}
			},
			() => {
				finishSelectorCancellation(host, done);
			},
			(entryId, label) => {
				const manager = host.sessionManager;
				void manager
					.queueMutation(() => manager.appendLabelChange(entryId, label))
					.then(() => host.ui.requestRender())
					.catch((error: unknown) => host.showError(error instanceof Error ? error.message : String(error)));
			},
			initialSelectedId,
			initialFilterMode,
			(id) => {
				if (manager.isEntryOnDurableBranch(id)) return manager.getProactiveAngleWakeEntryIds().has(id);
				// Only exact control replies on a sibling branch need its own ledger, once when the tree opens.
				try {
					return proactiveAngleWakeEntryIds(manager.getBranch(id), manager.getSessionId()).has(id);
				} catch {
					return false;
				}
			},
		);
		return { component: selector, focus: selector };
	});
}
const pendingTrustReloads = new WeakMap<object, () => void>();
function cancelTrustReload(session: SessionFlowHost["session"] | undefined): void {
	if (!session) return;
	pendingTrustReloads.get(session)?.();
	pendingTrustReloads.delete(session);
}
function scheduleTrustReload(host: SessionFlowHost): void {
	const session = host.session;
	if (!session?.nativeActivity) return;
	cancelTrustReload(session);
	pendingTrustReloads.set(
		session,
		session.nativeActivity.subscribeActivity(() => {
			if (session.isStreaming || session.isCompacting || isForegroundTurnLive(session)) return;
			cancelTrustReload(session);
			if (host.session === session && !host.settingsManager.isProjectTrusted()) {
				void host
					.reload()
					.then((ok) => {
						if (ok) host.showStatus(interfaceText().sessions.trust.applied(false));
						else if (host.session === session && !host.settingsManager.isProjectTrusted()) {
							scheduleTrustReload(host);
						}
					})
					.catch(() => {});
			}
		}),
	);
}
export function showTrustSelector(host: SessionFlowHost): void {
	const words = interfaceText().sessions.trust;
	const cwd = host.sessionManager.getCwd();
	const trustStore = new ProjectTrustStore(host.runtimeHost.services.agentDir);
	const savedDecision = trustStore.get(cwd);
	host.showSelector((done) => {
		const selector = new TrustSelectorComponent({
			cwd,
			savedDecision,
			projectTrusted: host.settingsManager.isProjectTrusted(),
			onSelect: (trusted) => {
				trustStore.set(cwd, trusted);
				done();
				if (trusted) cancelTrustReload(host.session);
				// The decision applies to this session now: project settings, instructions and extensions load or drop.
				host.settingsManager.setProjectTrusted(trusted);
				void host.reload().then((reloaded) => {
					host.showStatus(reloaded ? words.applied(trusted) : words.saved(trusted));
					if (!reloaded && !trusted) scheduleTrustReload(host);
				});
			},
			onCancel: () => {
				finishSelectorCancellation(host, done);
			},
		});
		return { component: selector, focus: selector };
	});
}
export function showSessionSelector(host: SessionFlowHost): void {
	const agentDir = host.runtimeHost.services.agentDir;
	const cwd = host.sessionManager.getCwd();
	const sessionDir = host.sessionManager.getSessionDir();
	const defaultSessionsRoot = sessionsDir(agentDir);
	const usesDefaultSessionDir = host.sessionManager.usesDefaultSessionDir();
	const allScopeMode = usesDefaultSessionDir ? "recursive" : "flat";
	host.showSelector((done) => {
		const selector = new SessionSelectorComponent(
			(onProgress) => SessionManager.list(cwd, agentDir, sessionDir, onProgress),
			(onProgress) =>
				usesDefaultSessionDir
					? SessionManager.listAll(defaultSessionsRoot, onProgress)
					: SessionManager.listAll(defaultSessionsRoot, sessionDir, onProgress),
			async (sessionPath) => {
				done();
				await handleResumeSession(host, sessionPath);
			},
			() => {
				finishSelectorCancellation(host, done);
			},
			() => {
				void host.shutdown();
			},
			() => host.ui.requestRender(),
			{
				agentDir,
				cwd,
				sessionDir,
				allSessionDir: usesDefaultSessionDir ? defaultSessionsRoot : sessionDir,
				allScopeMode,
				renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
					const next = (nextName ?? "").trim();
					if (!next) return;
					// A session a channel or bot host holds is never written from here (`SessionHostedError`), asked in the
					// home the file is opened in.
					const roots = sessionStorageRootsOfFile(agentDir, sessionFilePath);
					const header = readSessionHeaderResult(sessionFilePath);
					try {
						if (header.ok) refuseHostedSession(roots.orchestrationHome, header.header.id);
					} catch (error) {
						if (!(error instanceof SessionHostedError)) throw error;
						host.showError(hostedSessionRefusal(error));
						return;
					}
					const mgr = SessionManager.open(sessionFilePath, roots);
					mgr.appendSessionInfo(next);
				},
				showRenameHint: true,
				keybindings: host.keybindings,
			},
			host.sessionManager.getSessionFile(),
		);
		return { component: selector, focus: selector, onSuperseded: () => selector.dispose() };
	});
}
async function offerRestoredGoalResume(host: SessionFlowHost): Promise<boolean> {
	const state = host.session.getGoalStateSnapshot();
	if (state && (isSystemBlockedGoal(state) || state.status === "usage_limited")) {
		const restored = host.session.restoreGoalRuntimeAfterResume();
		if (restored.resumed) {
			host.refreshAutonomyFooterStatus();
			return true;
		}
		// A goal waiting for its subscription's usage reset resumes on its own at the reset: nothing is asked.
		if (restored.usageWait?.goal) return false;
	}
	if (!state || !isGoalResumableStatus(state.status)) {
		host.session.restoreGoalRuntimeAfterResume();
		host.session.restoreOrdinaryWorkAfterResume();
		return false;
	}
	const words = interfaceText().sessions.resume;
	// The answers are identifiers: the label the owner reads never decides what happens next.
	const resumeChoices = [
		{ id: "resume", label: words.resumeGoal },
		{ id: "leave", label: words.leaveStopped },
	] as const;
	const session = host.session;
	const expected = getGoalStateRevision(state);
	const entryId = session.goalSourcePosition(state)?.goalEntryId;
	const answer = await host.extensionUiHost?.showExtensionSelector(
		words.resumeGoalTitle,
		resumeChoices.map((choice) => choice.label),
	);
	const choice = resumeChoices.find((candidate) => candidate.label === answer)?.id;
	if (choice !== "resume") return false;
	// A selector answer belongs only to the session and goal revision that opened it.
	if (
		host.session !== session ||
		!matchesGoalStateRevision(session.getGoalStateSnapshot(), expected) ||
		session.goalSourcePosition(state)?.goalEntryId !== entryId
	)
		return false;
	const resumed = resumeCurrentGoal(host);
	if (!resumed.ok) {
		throw new Error(words.goalResumeFailed(refusedGoalActionText(resumed, interfaceText().sessions.goal)));
	}
	return true;
}
export async function handleResumeSession(
	host: SessionFlowHost,
	sessionPath: string,
	options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
): Promise<{ cancelled: boolean }> {
	const words = interfaceText().sessions.resume;
	return replaceSession(host, {
		replace: (cwdOverride) =>
			host.runtimeHost.switchSession(sessionPath, {
				...(cwdOverride ? { cwdOverride } : {}),
				withSession: options?.withSession,
			}),
		committed: async (cwdOverride) => {
			const goalResumed = await offerRestoredGoalResume(host);
			host.showStatus(
				cwdOverride
					? goalResumed
						? words.resumedWithGoalHere
						: words.resumedGoalPreservedHere
					: goalResumed
						? words.resumedWithGoal
						: words.resumedGoalPreserved,
			);
		},
		failed: words.failed,
		cwdCancelled: words.cancelled,
	});
}
export async function handleModelCommand(host: SessionFlowHost, searchTerm?: string): Promise<void> {
	if (!searchTerm) return showModelSelector(host);
	const session = host.session;
	const intent = beginModelSelection(host);
	try {
		const qualified = isCommandCodeReference(searchTerm);
		const candidates = qualified ? [] : await host.getModelCandidates();
		if (!intent.isCurrent()) return;
		const error = withdrawnModelError(undefined, searchTerm, candidates);
		if (error) return host.showError(error);
		let model = findExactModelReferenceMatch(searchTerm, candidates);
		let discovery: Promise<void> | undefined;
		if (qualified || model?.provider === "command-code") {
			// An exact selection bypasses the picker. Resolve it again with current prices and permissions.
			discovery = host.modelRegistry.refreshForDiscovery();
			await discovery;
			if (!intent.isCurrent()) return;
			const scope = session.scopedModels;
			const unrestricted = scope.length === 0 && session.modelScope.selection == null;
			const available = host.modelRegistry
				.getAvailable({ includeHidden: qualified })
				.filter(
					(item) =>
						item.provider === "command-code" &&
						(unrestricted || scope.some(({ model }) => modelsAreEqual(item, model))),
				);
			model = findExactModelReferenceMatch(searchTerm, available);
		}
		return model ? applyModel(host, model, intent.isCurrent) : showModelSelector(host, searchTerm, discovery, intent);
	} catch (error) {
		intent.report(error);
	}
}
export async function handleThinkingCommand(host: SessionFlowHost, arg?: string): Promise<void> {
	const words = interfaceText().sessions.thinking;
	const availableLevels = host.session.getAvailableThinkingLevels();
	if (availableLevels.length === 0) {
		host.showStatus(words.unsupported);
		return;
	}
	const report = (level: ThinkingLevel, setDefault = false) => {
		host.footer.invalidate();
		host.updateEditorBorderColor();
		host.showStatus(setDefault ? words.defaultLevelSet(level) : words.levelSet(level));
	};
	if (arg) {
		const level = arg.trim().toLowerCase() as ThinkingLevel;
		if (!availableLevels.includes(level)) {
			host.showError(words.invalid(arg, availableLevels.join(", ")));
			return;
		}
		await host.session.setThinkingLevelAsync(level);
		report(level);
		return;
	}
	const currentLevel = host.session.thinkingLevel;
	host.showSelector((done) => {
		const apply = (level: ThinkingLevel, setDefault: boolean): void => {
			const session = host.session;
			done();
			void host.sessionManager
				.queueMutation(() => {
					if (host.session !== session) return;
					session.setThinkingLevel(level);
					if (setDefault) host.settingsManager.setDefaultThinkingLevel(session.thinkingLevel);
					report(level, setDefault);
				})
				.catch((error: unknown) => host.showError(error instanceof Error ? error.message : String(error)));
		};
		const selector = new ThinkingSelectorComponent(
			currentLevel,
			availableLevels,
			(level) => apply(level, false),
			() => finishSelectorCancellation(host, done),
			(level) => apply(level, true),
		);
		return { component: selector, focus: selector };
	});
}
// ===========================================================================
// Prototype-tested leaf commands — narrow host shapes matching their fakes.
// ===========================================================================
export interface CloneCommandHost {
	readonly sessionManager: { getLeafId: () => string | null };
	readonly runtimeHost: {
		fork: (entryId: string, options?: { position?: "before" | "at" }) => Promise<{ cancelled: boolean }>;
	};
	renderCurrentSessionState(): void;
	readonly editor: { setText: (text: string) => void };
	readonly session: Pick<AgentSession, "setSessionNameAsync">;
	showStatus(message: string): void;
	showError(message: string): void;
	readonly ui: { requestRender: () => void };
}
export async function handleCloneCommand(host: CloneCommandHost, newSessionName?: string): Promise<void> {
	const words = interfaceText().sessions.clone;
	const leafId = host.sessionManager.getLeafId();
	if (!leafId) {
		host.showStatus(words.nothing);
		return;
	}
	try {
		const result = await host.runtimeHost.fork(leafId, { position: "at" });
		if (result.cancelled) {
			host.ui.requestRender();
			return;
		}
		host.renderCurrentSessionState();
		if (newSessionName) {
			await host.session.setSessionNameAsync(newSessionName);
		}
		host.showStatus(newSessionName ? words.cloned(newSessionName) : words.clonedUnnamed);
	} catch (error: unknown) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}
export type ParsedGoalContinueCommand =
	| { ok: true; maxTurns: number; maxStallTurns: number; maxWallClockMinutes: number }
	| { ok: false; error: string };
export interface GoalResumeHost {
	readonly session: PersistedGoalStateHost & {
		restoreGoalRuntimeAfterResume: () => void;
	};
	refreshAutonomyFooterStatus(): void;
}
export interface GoalCommandHost extends GoalResumeHost {
	readonly session: GoalResumeHost["session"] & {
		continueGoalLoop: (options: GoalContinuationLoopOptions) => Promise<GoalContinuationLoopResult>;
		getGoalRuntimeSnapshot: (settings: {
			maxStallTurns: number;
		}) => ReturnType<AgentSession["getGoalRuntimeSnapshot"]>;
	};
	promptForGoalEdit?(currentObjective: string): Promise<string | undefined>;
	/** Keeps an owner correction of finished or given-up work as a candidate lesson; never holds the command. */
	recordLessonCandidate?(entry: {
		signal: "completed-goal-edited" | "blocked-requirement-reopened";
		goalId: string;
		goal: string;
		ownerWords?: string;
		hostGaps?: readonly string[];
	}): void;
	getMaxStallTurns?(): number;
	showStatus(message: string): void;
	showError(message: string): void;
}
/** Both the restored session prompt and an explicit command resume the same persisted goal and runtime. */
function resumeCurrentGoal(host: GoalResumeHost) {
	const result = persistGoalAction(host.session, "resume");
	if (result.ok) {
		host.session.restoreGoalRuntimeAfterResume();
		host.refreshAutonomyFooterStatus();
	}
	return result;
}
/** A stop reason the host recorded as `machine_code: detail`, with the code in the owner's words. */
function plainStopReason(reason: string): string {
	return reason.replace(/^([a-z][a-z0-9]*(?:_[a-z0-9]+)+):/, (_match, code: string) => `${plainLabel(code)}:`);
}
function formatGoalStatus(snapshot: ReturnType<AgentSession["getGoalRuntimeSnapshot"]>): string {
	const words = interfaceText().sessions.goal;
	const state = snapshot.goalState;
	if (!state) return words.none;
	const requirements = state.requirements.map((requirement) =>
		words.requirement({
			id: requirement.id,
			status: requirement.status,
			blockedReason: requirement.blockedReason,
		}),
	);
	const blockedReason = state.blockedReason ? `\n${words.blockedReason(plainStopReason(state.blockedReason))}` : "";
	const autoContinue =
		snapshot.autoContinue === undefined ? "" : `\n${describeGoalAutoContinue(snapshot.autoContinue)}`;
	const requirementDetails = requirements.length > 0 ? `\n${requirements.join("\n")}` : "";
	const tokenUsage =
		state.tokenBudget !== undefined
			? `\n${words.tokens(state.tokensUsed ?? 0, state.tokenBudget)}`
			: (state.tokensUsed ?? 0) > 0
				? `\n${words.tokens(state.tokensUsed ?? 0)}`
				: "";
	return [
		words.head(state.userGoal),
		`${words.status(words.statusWords[state.status])}${blockedReason}${tokenUsage}`,
		`${words.counts({
			open: snapshot.continuation.openRequirementIds.length,
			blocked: snapshot.continuation.blockedRequirementIds.length,
			satisfied: snapshot.continuation.satisfiedRequirementIds.length,
		})}${requirementDetails}${autoContinue}`,
		words.controls,
	].join("\n");
}
/** The router passes direct /goal invocations only. Changes that start new work need an idle session. */
export async function tryHandleGoalEditorSubmit(
	text: string,
	host: {
		session: Pick<AgentSession, "getSessionWorkState">;
		editor: Pick<EditorComponent, "setText">;
		handleGoalCommand(text: string): Promise<void>;
		showError(message: string): void;
	},
): Promise<boolean> {
	const goalCmd = BUILTIN_SLASH_COMMANDS_BY_NAME.get("goal");
	const goalArgs = text.replace(/^\/goal(?:\s+|$)/, "");
	if (
		host.session.getSessionWorkState().foregroundBusy &&
		(!goalCmd || resolveSlashCommandConcurrency(goalCmd, goalArgs) !== "always")
	)
		return false;
	host.editor.setText("");
	try {
		await host.handleGoalCommand(text);
	} catch (error) {
		host.showError(interfaceText().sessions.goal.failed(error instanceof Error ? error.message : String(error)));
	}
	return true;
}
export async function handleGoalCommand(host: GoalCommandHost, text: string): Promise<void> {
	const words = interfaceText().sessions.goal;
	const input = text.replace(/^\/goal\s*/, "").trim();
	if (!input || input === "status") {
		host.showStatus(
			formatGoalStatus(host.session.getGoalRuntimeSnapshot({ maxStallTurns: host.getMaxStallTurns?.() ?? 20 })),
		);
		return;
	}
	if (input === "resume") {
		const resumed = resumeCurrentGoal(host);
		if (!resumed.ok) host.showError(refusedGoalActionText(resumed, words));
		else host.showStatus(words.resumed);
		return;
	}
	const now = new Date().toISOString();
	if (input === "pause" || input === "close" || input === "cancel" || input === "complete") {
		const result = persistGoalAction(host.session, input === "close" ? "cancel" : input, now);
		if (!result.ok) {
			host.showError(refusedGoalActionText(result, words));
			return;
		}
		host.showStatus(input === "pause" ? words.paused : input === "complete" ? words.completed : words.closed);
		host.refreshAutonomyFooterStatus();
		return;
	}
	const current = host.session.getGoalStateSnapshot();
	if (input === "edit" || input.startsWith("edit ")) {
		const expectedEntryId = current ? host.session.goalSourcePosition?.(current)?.goalEntryId : undefined;
		const inlineObjective = input.slice("edit".length).trim();
		const objective = inlineObjective || (current ? await host.promptForGoalEdit?.(current.userGoal) : undefined);
		if (!objective) {
			host.showError(current ? words.editUsage : words.nothingToEdit);
			return;
		}
		const edited = editPersistedGoal(
			host.session,
			{ userGoal: objective, expected: current ? getGoalStateRevision(current) : undefined, expectedEntryId },
			now,
		);
		if (!edited.ok) {
			host.showError(refusedGoalActionText(edited, words));
			return;
		}
		// Rewriting a goal the work called complete is the owner correcting finished work.
		if (current?.status === "completed") {
			host.recordLessonCandidate?.({
				signal: "completed-goal-edited",
				goalId: current.goalId,
				goal: current.userGoal,
				ownerWords: objective,
			});
		}
		if (isGoalExecutionActive(edited.state.status)) host.session.restoreGoalRuntimeAfterResume();
		host.showStatus(words.updated);
		host.refreshAutonomyFooterStatus();
		return;
	}
	if (input === "clear") {
		const cleared = clearPersistedGoal(host.session, now);
		if (!cleared.ok) {
			host.showError(refusedGoalActionText(cleared, words));
			return;
		}
		host.showStatus(cleared.cleared ? words.cleared : words.nothingToClear);
		host.refreshAutonomyFooterStatus();
		return;
	}
	if (input === "reopen" || input.startsWith("reopen ")) {
		const requirementId = input.slice("reopen".length).trim();
		if (!requirementId) {
			host.showError(words.reopenUsage);
			return;
		}
		if (!current) {
			host.showError(words.nothingToUpdate);
			return;
		}
		const requirement = current.requirements.find((candidate) => candidate.id === requirementId);
		if (requirement?.status !== "blocked") {
			host.showError(
				requirement
					? words.requirementNotBlocked(requirementId, requirement.status)
					: words.requirementUnknown(requirementId),
			);
			return;
		}
		let active = current;
		if (active.status === "blocked") {
			const resumed = resumeGoal(active, now);
			if (!resumed.ok) {
				host.showError(refusedGoalActionText(resumed, words));
				return;
			}
			active = resumed.state;
		}
		const reopened = applyGoalAction(active, { action: "reopen_requirement", requirementId }, now);
		if (!reopened.ok) {
			host.showError(refusedGoalActionText(reopened, words));
			return;
		}
		host.session.saveGoalStateSnapshot(reopened.state, getGoalStateRevision(current));
		// Reopening a requirement the work gave up on is the owner correcting that call.
		host.recordLessonCandidate?.({
			signal: "blocked-requirement-reopened",
			goalId: current.goalId,
			goal: current.userGoal,
			hostGaps: [`${requirement.id} blocked: ${requirement.blockedReason ?? "no reason recorded"}`],
		});
		if (isGoalExecutionActive(reopened.state.status)) host.session.restoreGoalRuntimeAfterResume();
		host.showStatus(words.requirementReopened(requirementId, current.status === "blocked"));
		host.refreshAutonomyFooterStatus();
		return;
	}
	const overriding = input === "override" || input.startsWith("override ");
	const goalText = overriding ? input.slice("override".length).trim() : input;
	if (!goalText) {
		host.showError(words.overrideUsage);
		return;
	}
	const goalId = `goal-${randomUUID()}`;
	const started = overriding
		? replaceGoal({ goalId, userGoal: goalText }, now)
		: applyGoalAction(current, { action: "start", goalId, userGoal: goalText }, now);
	if (!started.ok) {
		host.showError(`${refusedGoalActionText(started, words)}${words.overrideHint}`);
		return;
	}
	host.session.saveGoalStateSnapshot(started.state, current ? getGoalStateRevision(current) : undefined);
	const verb = overriding ? words.verbOverridden : words.verbStarted;
	try {
		// Submit one bootstrap pass, then yield to the event-driven idle scheduler. This is a scheduling
		// quantum, not a goal ceiling: an active goal is immediately rearmed and the configured goal turn
		// limit (unbounded by default) governs subsequent continuation.
		const result = await host.session.continueGoalLoop({
			maxTurns: 1,
			maxStallTurns: host.getMaxStallTurns?.() ?? 20,
			maxWallClockMinutes: 0,
		});
		if (result.stopReason === "already_continuing") {
			host.showStatus(words.alreadyContinuing(verb));
		} else if (result.stopReason === "session_disposed") {
			host.showStatus(words.disposedBeforeContinuation(verb));
		} else {
			const continuation = result.finalSnapshot.continuation;
			harnessLog.debug("ui", "a goal continuation decided", {
				action: continuation.action,
				reasonCode: continuation.reasonCode,
			});
			host.showStatus(
				words.started({
					verb,
					action: plainLabel(continuation.action),
					reason: plainLabel(continuation.reasonCode),
				}),
			);
			if (continuation.action === "continue") host.session.restoreGoalRuntimeAfterResume();
		}
	} catch (error) {
		host.showError(words.continuationFailed(error instanceof Error ? error.message : String(error)));
	} finally {
		host.refreshAutonomyFooterStatus();
	}
}
export interface TaskCommandHost {
	readonly session: {
		getTaskStepsStateSnapshot: () => TaskStepsState | undefined;
		saveTaskStepsStateSnapshot: (state: TaskStepsState) => string;
	};
	showStatus(message: string): void;
	showError(message: string): void;
}
export function handleTaskCommand(host: TaskCommandHost, text: string): void {
	const parsed = parseTaskCommand(text);
	if (!parsed.ok) {
		host.showError(parsed.error);
		return;
	}
	if (parsed.command.type === "retired_execution") {
		host.showStatus(interfaceText().sessions.task.retired(parsed.command.operation));
		return;
	}
	const now = new Date().toISOString();
	let state = host.session.getTaskStepsStateSnapshot() ?? createTaskStepsState(now);
	try {
		switch (parsed.command.type) {
			case "list":
				host.showStatus(formatTaskSteps(state, { includeTerminal: parsed.command.includeTerminal }));
				return;
			case "add":
				state = addTaskStep(state, { content: parsed.command.content }, now);
				break;
			case "update":
				state = updateTaskStep(
					state,
					parsed.command.selector,
					{
						status: parsed.command.status,
						note: parsed.command.note,
						evidence: parsed.command.evidence ? [parsed.command.evidence] : undefined,
					},
					now,
				);
				break;
			case "clear":
				state = clearTaskSteps(state, now);
				break;
			case "compact":
				state = compactTaskSteps(state, now);
				break;
		}
		host.session.saveTaskStepsStateSnapshot(state);
		host.showStatus(formatTaskSteps(state));
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}
export interface GoalContinueCommandHost {
	readonly session: {
		continueGoalLoop: (options: GoalContinuationLoopOptions) => Promise<GoalContinuationLoopResult>;
	};
	parseGoalContinueCommand(text: string): ParsedGoalContinueCommand;
	showStatus(message: string): void;
	showError(message: string): void;
	refreshAutonomyFooterStatus(): void;
}
export async function handleGoalContinueCommand(host: GoalContinueCommandHost, text: string): Promise<void> {
	const words = interfaceText().sessions.goal;
	const parsed = host.parseGoalContinueCommand(text);
	if (!parsed.ok) {
		host.showError(parsed.error);
		return;
	}
	host.showStatus(
		words.continueStarted({
			turns: parsed.maxTurns === 0 ? words.unboundedTurns : words.upToTurns(parsed.maxTurns),
			stallTurns: parsed.maxStallTurns,
			wallClock: parsed.maxWallClockMinutes ? String(parsed.maxWallClockMinutes) : words.disabled,
		}),
	);
	try {
		const result = await host.session.continueGoalLoop({
			maxTurns: parsed.maxTurns,
			maxStallTurns: parsed.maxStallTurns,
			maxWallClockMinutes: parsed.maxWallClockMinutes,
		});
		const continuation = result.finalSnapshot.continuation;
		harnessLog.debug("ui", "a goal continuation loop stopped", {
			stopReason: result.stopReason,
			action: continuation.action,
			reasonCode: continuation.reasonCode,
		});
		host.showStatus(
			words.continueStopped({
				stopReason: plainLabel(result.stopReason),
				turns: result.turnsSubmitted,
				action: plainLabel(continuation.action),
				reason: plainLabel(continuation.reasonCode),
			}),
		);
	} catch (error) {
		host.showError(words.continuationFailed(error instanceof Error ? error.message : String(error)));
	} finally {
		host.refreshAutonomyFooterStatus();
	}
}
