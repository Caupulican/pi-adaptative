/**
 * Read-only report and easter-egg commands extracted from interactive-mode.
 *
 * These build informational output (usage/cost summary, changelog, hotkeys
 * table, render debug dump) or render an easter-egg component, appending to the
 * chat container and requesting a render. None mutate agent/session state, so
 * they operate through narrow `host` seams (chat container, TUI, and a few
 * read accessors) while interactive-mode keeps thin delegating wrappers.
 */

import type { Component, Container, Keybinding, MarkdownTheme, TUI } from "@caupulican/pi-tui";
import { Markdown, Spacer, Text, visibleWidth } from "@caupulican/pi-tui";
import { getDebugLogPath } from "../../config.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import {
	backgroundCostBreakdown,
	formatCompactTaskDuration,
	type SessionCostSummary,
} from "../../core/cost/cost-summary.ts";
import { retainedWorkerTaskSpend } from "../../core/cost/worker-task-spend.ts";
import type { ExtensionRunner } from "../../core/extensions/index.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { type AutoLearnSettingsSource, readAutoLearnPolicy } from "../../core/learning/auto-learn-settings.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { writeFileAtomicSync } from "../../core/util/atomic-file.ts";
import { formatKeyText, keyDisplayText } from "../../presentation/keybinding-hints.ts";
import { plainLabel } from "../../presentation/plain-text.ts";
import { theme } from "../../presentation/theme-model.ts";
import { getChangelogPath, parseChangelog } from "../../utils/changelog.ts";
import { getProcessMemoryMb } from "../../utils/process-memory.ts";
import { ArminComponent } from "./components/armin.ts";
import { DaxnutsComponent } from "./components/daxnuts.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { EarendilAnnouncementComponent } from "./components/earendil-announcement.ts";
import { selfCompactionGauge } from "./components/self-compaction-gauge.ts";
import type { ShortcutSection } from "./components/shortcuts-window.ts";

export interface ReportRenderHost {
	readonly chatContainer: Pick<Container, "addChild">;
	readonly ui: Pick<TUI, "requestRender">;
}

export function appendReport(host: ReportRenderHost, ...components: (Component | string)[]): void {
	host.chatContainer.addChild(new Spacer(1));
	for (const component of components)
		host.chatContainer.addChild(typeof component === "string" ? new Text(component, 1, 0) : component);
	host.ui.requestRender();
}

export interface UsageReportHost extends ReportRenderHost {
	readonly session: AgentSession;
	readonly settingsManager: Pick<SettingsManager, "getCostGuardSettings"> & AutoLearnSettingsSource;
	readonly modelRegistry: Pick<ModelRegistry, "isUsingSubscription">;
}

export interface ChangelogReportHost extends ReportRenderHost {
	getMarkdownThemeWithSettings(): MarkdownTheme;
}

export interface HotkeysReportHost {
	readonly extensionRunner: Pick<ExtensionRunner, "getShortcuts">;
	readonly keybindings: KeybindingsManager;
	/** Opens the shortcuts window over the conversation; nothing is written into it. */
	showShortcuts(sections: readonly ShortcutSection[]): void;
}

export interface DebugReportHost extends ReportRenderHost {
	readonly ui: TUI;
	readonly session: AgentSession;
}

/** A count of tokens or characters, written the way the interface language writes numbers. */
function localeNumber(value: number): string {
	return interfaceText().reports.formats.number(value);
}

/** An amount of money, with the decimal separator of the interface language and the digits the line asks for. */
function usd(value: number, fractionDigits: number): string {
	return interfaceText().reports.formats.amount(value, fractionDigits);
}

export function formatCostReport(costs: SessionCostSummary, usingSubscription = false): string {
	const text = interfaceText().reports.cost;
	const { agentCost, agentReports, icmCost, icmReports } = backgroundCostBreakdown(costs);
	const subNote = costs.costEstimate ? text.estimated : usingSubscription ? text.subscription : "";
	const lines = [
		`${theme.fg("dim", text.current)} $${usd(costs.currentCost, 4)}${subNote}`,
		`${theme.fg("dim", text.root)} $${usd(costs.ownCost, 4)}`,
		`${theme.fg("dim", text.subagents)} $${usd(agentCost, 4)}${text.reports(agentReports)}`,
	];
	if (costs.reportedCost !== undefined) lines.push(`${theme.fg("dim", text.recorded)} $${usd(costs.reportedCost, 4)}`);
	if (costs.accountingStatus) lines.push(theme.fg("warning", text.historicalAccounting(costs.accountingStatus)));
	if (costs.unresolvedUsageRequests || costs.usageAccountingIncomplete)
		lines.push(theme.fg("warning", text.unresolvedUsage(costs.unresolvedUsageRequests)));
	if (costs.apiEquivalentPartial)
		lines.push(
			theme.fg(
				"warning",
				text.partialCatalogTotal(costs.modelUnknownTokens ?? 0, costs.modelUnknownOperations ?? 0),
			),
		);
	if (costs.todayApiEquivalentPartial)
		lines.push(theme.fg("warning", text.partialTodayPricing(costs.todayModelUnknownTokens ?? 0)));
	if (icmReports > 0 || icmCost > 0) {
		lines.push(`${theme.fg("dim", text.icmSummaries)} $${usd(icmCost, 4)}${text.icmCalls(icmReports)}`);
	}
	lines.push(
		`${theme.fg("dim", text.today)} ${costs.todayCostEstimate ? "~" : ""}$${usd(costs.todayCost, 4)}${costs.todayCostEstimate ? text.estimated : ""}${costs.todayPending ? text.todayPending : ""}`,
		`${theme.fg("dim", text.rollover)} ${text.localMidnight}`,
	);
	return lines.join("\n");
}

export interface SelfCompactionReportHost extends ReportRenderHost {
	readonly session: AgentSession;
}

export function formatSelfCompactionInfo(session: Pick<AgentSession, "getSelfCompactionInfo">): string {
	const text = interfaceText().reports.selfCompaction;
	const { view, settings, promptSources, note, running } = session.getSelfCompactionInfo();
	const label = (words: string) => theme.fg("dim", words);
	const count = (tokens: number | null) => (tokens === null ? text.unknown : localeNumber(tokens));
	const lines = [theme.bold(text.title)];
	if (view.settingsError) {
		lines.push(`${label(text.state)} ${text.settingsRejected(view.settingsError)}`);
	} else if (!view.thresholds) {
		const state = !view.enabled ? text.disabled : view.toolActive ? text.unavailable : text.toolInactive;
		lines.push(`${label(text.state)} ${state}`);
	} else {
		const t = view.thresholds;
		const gauge = selfCompactionGauge(view);
		const gaugeText = gauge ? [gauge.bar, gauge.percent, gauge.tag].filter(Boolean).join(" ") : text.unknown;
		lines.push(`${label(text.gauge)} ${gaugeText}`);
		lines.push(
			`${label(text.phase)} ${text.phaseDetail(view.phase, String(view.level))}; ${text.tools(view.toolsLocked)}`,
		);
		lines.push(
			`${label(text.usage)} ${text.usageDetail(count(view.usedTokens), localeNumber(t.contextWindow), view.usedPercent, count(view.cachedTokens))}`,
		);
		lines.push(
			`${label(text.lines)} ${text.linesDetail(count(t.noticeTokens), String(settings.notice), count(t.warningTokens), String(settings.warning), count(t.forcedTokens), String(settings.forced))}`,
		);
		const early = t.earlyTokens === null ? text.hostCompactionOff : count(t.earlyTokens);
		lines.push(`${label(text.hostCompaction)} ${text.hostCompactionDetail(early, count(t.hardTokens))}`);
		lines.push(
			`${label(text.until)} ${text.untilDetail(count(view.tokensUntilWarning), count(view.tokensUntilForced))}`,
		);
	}
	lines.push(`${label(text.cycles)} ${view.cycles}`);
	lines.push(
		`${label(text.handoff)} ${text.handoffDetail(view.handoff.status, view.handoff.attempts, view.handoff.lastError ?? undefined, view.handoff.ownerRequested, running)}`,
	);
	lines.push(
		`${label(text.prompts)} ${text.promptsDetail(promptSources.notice, promptSources.warning, promptSources.summary)}`,
	);
	if (note !== null) {
		lines.push(`${label(text.savedNote(localeNumber(note.length)))}`, note);
	}
	lines.push("", `${label(text.nowHint)}${text.nowHintDetail}`);
	return lines.join("\n");
}

export function handleSelfCompactInfoCommand(host: SelfCompactionReportHost): void {
	appendReport(host, formatSelfCompactionInfo(host.session));
}

export function handleUsageCommand(host: UsageReportHost): void {
	const text = interfaceText().reports.usage;
	const stats = host.session.getSessionStats();
	const costs = host.session.getCostSummary();
	const context = host.session.getContextUsage();
	const autoLearn = readAutoLearnPolicy(host.settingsManager).autoLearn;
	const costGuard = host.session.getLastCostGuardDecision();
	const costGuardSettings = host.settingsManager.getCostGuardSettings();
	const activeModel = host.session.model;
	const usingSubscription = activeModel ? host.modelRegistry.isUsingSubscription(activeModel) : false;
	const isChatGptSubscription = usingSubscription && activeModel?.provider === "openai-codex";

	let info = `${theme.bold(text.title)}\n\n`;
	info += `${theme.bold(text.sessionTokens)}\n`;
	info += `${theme.fg("dim", text.input)} ${localeNumber(stats.tokens.input)}\n`;
	info += `${theme.fg("dim", text.output)} ${localeNumber(stats.tokens.output)}\n`;
	info += `${theme.fg("dim", text.cacheRead)} ${localeNumber(stats.tokens.cacheRead)}\n`;
	info += `${theme.fg("dim", text.cacheWrite)} ${localeNumber(stats.tokens.cacheWrite)}\n`;
	info += `${theme.fg("dim", text.total)} ${localeNumber(stats.tokens.total)}\n\n`;

	info += `${theme.bold(text.costTitle)}\n`;
	info += `${formatCostReport(costs, usingSubscription)}\n\n`;

	const ledger = host.session.backgroundLanes.getTaskRuntimeSnapshot();
	if (ledger) {
		const workers = retainedWorkerTaskSpend(ledger);
		if (workers.settledTasks > 0) {
			info += `${text.workerTaskSpend(usd(workers.recordedUsd, 4), workers.attempts, workers.settledTasks, workers.acceptedTasks)}\n`;
			if (workers.missingCosts || workers.missingOutcomes)
				info += `${text.workerTaskEvidenceMissing(workers.missingCosts, workers.missingOutcomes)}\n`;
			else if (workers.perAcceptedUsd !== undefined)
				info += `${text.workerTaskUnitCost(usd(workers.perAcceptedUsd, 4))}\n`;
			else info += `${text.workerTaskNoAcceptances}\n`;
			info += "\n";
		}
	}

	const taskMetrics = host.session.getTaskAndModelMetrics();
	if (taskMetrics && (taskMetrics.tasks.length > 0 || taskMetrics.models.length > 0)) {
		if (taskMetrics.unassignedCostUsd > 0)
			info += `${theme.fg("dim", text.unassignedReceipts)} $${usd(taskMetrics.unassignedCostUsd, 4)}${text.noTaskIdentity}\n`;
		if (taskMetrics.currentTask) {
			const ct = taskMetrics.currentTask;
			const stepsPart =
				ct.stepsTotal !== undefined && ct.stepsCompleted !== undefined
					? text.steps(ct.stepsCompleted, ct.stepsTotal)
					: "";
			info += `${theme.bold(text.taskMetricsTitle)}\n`;
			info += `${theme.fg("dim", text.currentTask)} ${ct.title}${text.taskStatus(ct.status)}\n`;
			info += `${theme.fg("dim", text.durationRounds)} ${ct.timingEstimated ? "~" : ""}${text.durationDetail(formatCompactTaskDuration(ct.activeMs), formatCompactTaskDuration(ct.wallMs), ct.rounds, ct.toolCalls)}${stepsPart}\n`;
			if (ct.goalActiveMs !== undefined)
				info += `${theme.fg("dim", text.goalClock)} ${formatCompactTaskDuration(ct.goalActiveMs)}\n`;
			if (ct.workerActiveMs !== undefined)
				info += `${theme.fg("dim", text.workerActive)} ${formatCompactTaskDuration(ct.workerActiveMs)}\n`;
			const icmPart = ct.icmCostUsd > 0 ? text.icmPart(`$${usd(ct.icmCostUsd, 4)}`) : "";
			info += `${theme.fg("dim", text.taskCost)} ${text.taskCostDetail(`$${usd(ct.totalCostUsd, 4)}`, `$${usd(ct.rootCostUsd, 4)}`, `$${usd(ct.subagentCostUsd, 4)}`, icmPart)}\n\n`;
		}
		if (taskMetrics.models.length > 0) {
			info += `${theme.bold(text.modelBreakdownTitle)}\n`;
			for (const row of taskMetrics.models.slice(0, 8)) {
				info += `${theme.fg("dim", text.modelLabel(row.model, plainLabel(row.role)))} $${usd(row.costUsd, 4)}${text.modelUsage(row.calls, row.role === "subagent", localeNumber(row.tokens))}\n`;
			}
			info += "\n";
		}
	}

	const processMemory = getProcessMemoryMb();
	info += `${theme.bold(text.processTitle)}\n`;
	info += `${theme.fg("dim", text.memory)} ${text.memoryDetail(String(processMemory.rssMb), String(processMemory.heapUsedMb), String(processMemory.externalMb))}\n\n`;

	info += `${theme.bold(text.optimizationTitle)}\n`;
	const contextPercent = context?.percent;
	const contextTokens = context?.tokens;
	if (
		context &&
		contextPercent !== undefined &&
		contextPercent !== null &&
		contextTokens !== undefined &&
		contextTokens !== null
	) {
		info += `${theme.fg("dim", text.context)} ${text.contextDetail(contextPercent.toFixed(1), localeNumber(contextTokens), localeNumber(context.contextWindow))}\n`;
	} else {
		info += `${theme.fg("dim", text.context)} ${text.contextUnknown}\n`;
	}
	info += `${theme.fg("dim", text.autoCompaction)} ${host.session.autoCompactionEnabled ? text.enabled : text.disabled}\n`;
	const compactionGates = stats.compactionGates ?? {
		gateFailures: 0,
		deterministicGapFills: 0,
		compactionsWithGateFailures: 0,
		checks: {},
	};
	info += `${theme.fg("dim", text.gateFailures)} ${text.gateFailuresDetail(compactionGates.gateFailures, compactionGates.deterministicGapFills)}\n`;
	const failingChecks = Object.entries(compactionGates.checks).sort(
		([leftName, left], [rightName, right]) => right.failures - left.failures || leftName.localeCompare(rightName),
	);
	if (failingChecks.length > 0) {
		const visibleChecks = failingChecks.slice(0, 3).map(([check, checkStats]) => {
			let score = "";
			if (checkStats.minScore !== undefined && checkStats.maxScore !== undefined) {
				const range =
					checkStats.minScore === checkStats.maxScore
						? checkStats.minScore.toFixed(2)
						: `${checkStats.minScore.toFixed(2)}-${checkStats.maxScore.toFixed(2)}`;
				const threshold =
					checkStats.threshold === undefined
						? ""
						: ` ${checkStats.comparator === "maximum" ? ">" : "<"} ${checkStats.threshold.toFixed(2)}`;
				score = ` (${range}${threshold})`;
			}
			return `${plainLabel(check)} x${checkStats.failures}${score}`;
		});
		if (failingChecks.length > visibleChecks.length) {
			visibleChecks.push(text.moreChecks(failingChecks.length - visibleChecks.length));
		}
		info += `${theme.fg("dim", text.failingChecks)} ${visibleChecks.join("; ")}\n`;
	}
	if (!costGuardSettings.enabled) {
		info += `${theme.fg("dim", text.costGuard)} ${text.disabled}\n`;
	} else if (isChatGptSubscription) {
		info += `${theme.fg("dim", text.costGuard)} ${text.costGuardNotApplicable}\n`;
	} else if (costGuard) {
		const status = costGuard.over ? text.costGuardOver : text.costGuardOk;
		info += `${theme.fg("dim", text.costGuard)} ${text.costGuardMeasured(status, usd(costGuard.estUsd, 4), usd(costGuard.thresholdUsd, 4), costGuard.action)}\n`;
	} else {
		info += `${theme.fg("dim", text.costGuard)} ${text.costGuardPending}\n`;
	}
	const hostTurn = host.session.hostTurnReasoning.getLastDecision();
	const loweredHostTurns = host.session.hostTurnReasoning.getLoweredRequestCount();
	if (hostTurn) {
		const effect = hostTurn.held
			? text.hostTurnHeld(hostTurn.sessionLevel, hostTurn.resolvedLevel)
			: hostTurn.lowered
				? text.hostTurnLowered(hostTurn.sessionLevel, hostTurn.resolvedLevel)
				: text.hostTurnInherited;
		const last = hostTurn.customType ? plainLabel(hostTurn.customType) : text.hostTurnLastNone;
		info += `${theme.fg("dim", text.hostTurn)} ${effect}${text.hostTurnDetail(loweredHostTurns, last)}\n`;
	} else {
		info += `${theme.fg("dim", text.hostTurn)} ${text.hostTurnNone}\n`;
	}
	info += `${theme.fg("dim", text.autoLearn)} ${autoLearn.enabled ? text.enabled : text.disabled}\n`;
	info += `${theme.fg("dim", text.scavengerModel)} ${autoLearn.model || text.activeModel}\n`;
	info += `${interfaceText().autoLearn.reflection(host.session.automaticReflectionEnabled, autoLearn.complexTaskToolCalls)}\n`;
	info += `${theme.fg("dim", text.concurrency)} ${text.concurrencyDetail(autoLearn.maxConcurrentLearners)}\n\n`;

	info += `${theme.bold(text.modelRouter)}\n`;
	info += `${host.session.getModelRouterStatus((label) => theme.fg("dim", label))}\n\n`;

	info += `${theme.bold(text.manualControls)}\n`;
	info += `${theme.fg("dim", "/compact")}: ${text.manualCompact}\n`;
	info += `${theme.fg("dim", "/settings")}: ${text.manualSettings}\n`;
	info += `${theme.fg("dim", "/auto-learn status|run")}: ${text.manualAutoLearn}\n`;
	info += `${theme.fg("dim", "/context")}: ${text.manualContext}\n`;

	appendReport(host, info);
}

export function handleChangelogCommand(host: ChangelogReportHost): void {
	const text = interfaceText().reports.changelog;
	const changelogPath = getChangelogPath();
	const allEntries = parseChangelog(changelogPath);

	const changelogMarkdown =
		allEntries.length > 0
			? allEntries
					.reverse()
					.map((e) => e.content)
					.join("\n\n")
			: text.empty;

	appendReport(
		host,
		new DynamicBorder(),
		new Text(theme.bold(theme.fg("accent", text.title)), 1, 0),
		new Spacer(1),
		new Markdown(changelogMarkdown, 1, 1, host.getMarkdownThemeWithSettings()),
		new DynamicBorder(),
	);
}

export function handleHotkeysCommand(host: HotkeysReportHost): void {
	const keys = (...actions: Keybinding[]) =>
		actions.map((action) => keyDisplayText(action, host.keybindings)).join(" / ");
	const { window, bindings } = interfaceText().keys;
	const rows = window.rows;
	const sections: ShortcutSection[] = [
		{
			title: window.sections.navigation,
			rows: [
				{
					keys: keys(
						"tui.editor.cursorUp",
						"tui.editor.cursorDown",
						"tui.editor.cursorLeft",
						"tui.editor.cursorRight",
					),
					action: rows.moveCursor,
				},
				{ keys: keys("tui.editor.cursorWordLeft", "tui.editor.cursorWordRight"), action: rows.moveByWord },
				{ keys: keys("tui.editor.cursorLineStart"), action: rows.lineStart },
				{ keys: keys("tui.editor.cursorLineEnd"), action: rows.lineEnd },
				{ keys: keys("tui.editor.jumpForward"), action: rows.jumpForward },
				{ keys: keys("tui.editor.jumpBackward"), action: rows.jumpBackward },
				{ keys: keys("tui.editor.pageUp", "tui.editor.pageDown"), action: rows.scrollByPage },
			],
		},
		{
			title: window.sections.editing,
			rows: [
				{ keys: keys("tui.input.submit"), action: rows.send },
				{
					keys: keys("tui.input.newLine"),
					action: rows.newLine(process.platform === "win32"),
				},
				{ keys: keys("tui.editor.deleteWordBackward"), action: rows.deleteWordBackwards },
				{ keys: keys("tui.editor.deleteWordForward"), action: rows.deleteWordForwards },
				{ keys: keys("tui.editor.deleteToLineStart"), action: rows.deleteToLineStart },
				{ keys: keys("tui.editor.deleteToLineEnd"), action: rows.deleteToLineEnd },
				{ keys: keys("tui.editor.yank"), action: rows.pasteDeleted },
				{ keys: keys("tui.editor.yankPop"), action: rows.cyclePasted },
				{ keys: keys("tui.editor.undo"), action: rows.undo },
			],
		},
		{
			title: window.sections.workbench,
			rows: (
				[
					"app.mouse.toggle",
					"app.graph.toggle",
					"app.graph.narrow",
					"app.graph.widen",
					"app.graph.view",
					"app.graph.follow",
					"app.workbench.layout",
					"app.execution.toggle",
					"app.workbench.grow",
					"app.workbench.shrink",
					"app.inspector.toggle",
					"app.execution.maximize",
				] as const
			).map((action) => ({ keys: keys(action), action: bindings[action] })),
		},
		{
			title: window.sections.other,
			rows: [
				{ keys: keys("tui.input.tab"), action: rows.pathCompletion },
				{ keys: keys("app.interrupt"), action: rows.cancelAutocomplete },
				{ keys: keys("app.clear"), action: rows.clearEditor },
				{ keys: keys("app.exit"), action: rows.exitWhenEmpty },
				{ keys: keys("app.suspend"), action: rows.suspend },
				{ keys: keys("app.thinking.cycle"), action: rows.cycleThinkingLevel },
				{ keys: keys("app.model.cycleForward", "app.model.cycleBackward"), action: rows.cycleModels },
				{ keys: keys("app.model.select"), action: rows.openModelSelector },
				{ keys: keys("app.tools.expand"), action: rows.toggleToolOutput },
				{ keys: keys("app.thinking.toggle"), action: rows.toggleThinking },
				{ keys: keys("app.editor.external"), action: rows.externalEditor },
				{ keys: keys("app.message.followUp"), action: rows.queueFollowUp },
				{ keys: keys("app.message.dequeue"), action: rows.restoreQueued },
				{ keys: keys("app.clipboard.pasteImage"), action: rows.pasteImage },
				{ keys: "/", action: rows.slashCommands },
				{ keys: "!", action: rows.runBash },
				{ keys: "!!", action: rows.runBashExcluded },
			],
		},
	];

	// Add extension-registered shortcuts
	const shortcuts = host.extensionRunner.getShortcuts(host.keybindings.getEffectiveConfig());
	if (shortcuts.size > 0) {
		sections.push({
			title: window.sections.extensions,
			rows: [...shortcuts].map(([key, shortcut]) => ({
				keys: formatKeyText(key, { capitalize: true }),
				action: shortcut.description ?? shortcut.extensionPath,
			})),
		});
	}

	host.showShortcuts(sections);
}

function recentDebugLines<T>(items: readonly T[], format: (item: T, index: number) => string): string[] {
	let remaining = 2 * 1024 * 1024 - 4096;
	const lines: string[] = [];
	let index = items.length - 1;
	for (; index >= Math.max(0, items.length - 512); index--) {
		const item = items[index];
		if (item === undefined) continue;
		const line = format(item, index);
		const bytes = Buffer.byteLength(line) + 1;
		if (bytes > remaining) break;
		remaining -= bytes;
		lines.push(line);
	}
	if (index >= 0) lines.push(`[${index + 1} earlier or oversized entries omitted]`);
	return lines.reverse();
}

export function handleDebugCommand(host: DebugReportHost): void {
	const text = interfaceText().reports.debug;
	const width = host.ui.terminal.columns;
	const height = host.ui.terminal.rows;
	const allLines = host.ui.render(width);

	const debugLogPath = getDebugLogPath();
	const debugData = [
		text.header(new Date().toISOString()),
		text.terminal(width, height),
		text.totalLines(allLines.length),
		"",
		text.renderedSection,
		...recentDebugLines(allLines, (line, idx) => {
			const vw = visibleWidth(line);
			const escaped = JSON.stringify(line);
			return `[${idx}] (w=${vw}) ${escaped}`;
		}),
		"",
		text.messagesSection,
		...recentDebugLines(host.session.messages, (msg) => JSON.stringify(msg)),
		"",
	].join("\n");

	writeFileAtomicSync(debugLogPath, debugData, { mode: 0o600 });

	appendReport(host, new Text(`${theme.fg("accent", text.written)}\n${theme.fg("muted", debugLogPath)}`, 1, 1));
}

export function handleArminSaysHi(host: ReportRenderHost & { readonly ui: TUI }): void {
	appendReport(host, new ArminComponent(host.ui));
}

export function handleDementedDelves(host: ReportRenderHost): void {
	appendReport(host, new EarendilAnnouncementComponent());
}

export function checkDaxnutsEasterEgg(
	host: ReportRenderHost & { readonly ui: TUI },
	model: { provider: string; id: string },
): void {
	if (model.provider === "opencode" && model.id.toLowerCase().includes("kimi-k2.5")) {
		appendReport(host, new DaxnutsComponent(host.ui));
	}
}
