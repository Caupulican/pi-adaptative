/** Read-only report and easter-egg commands extracted from interactive-mode behind narrow `host` seams. */

import type { Component, Container, Keybinding, MarkdownTheme, TUI } from "@caupulican/pi-tui";
import { Markdown, Spacer, Text, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import type { AgentSession, SessionStats } from "../../core/agent-session.ts";
import {
	backgroundCostBreakdown,
	formatCompactTaskDuration,
	type SessionCostSummary,
} from "../../core/cost/cost-summary.ts";
import { retainedWorkerTaskSpend } from "../../core/cost/worker-task-spend.ts";
import type { ExtensionRunner } from "../../core/extensions/index.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { type AutoLearnSettingsSource, readAutoLearnPolicy } from "../../core/learning/auto-learn-settings.ts";
import type { ModelRegistry } from "../../core/models/model-registry.ts";
import type { SettingsManager } from "../../core/settings/settings-manager.ts";
import { getDebugLogPath } from "../../core/storage/runtime-config.ts";
import { writeFileAtomicSync } from "../../core/util/atomic-file.ts";
import type { KeybindingsManager } from "../../core/util/keybindings.ts";
import type { ForegroundTurnSessionLike } from "../../kernel/slash-commands.ts";
import { formatKeyText, keyDisplayText } from "../../presentation/keybinding-hints.ts";
import { plainLabel } from "../../presentation/plain-text.ts";
import { theme } from "../../presentation/theme-model.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { getChangelogPath, parseChangelog } from "../../utils/changelog.ts";
import { getProcessMemoryMb } from "../../utils/process-memory.ts";
import { ArminComponent } from "./components/armin.ts";
import { DaxnutsComponent } from "./components/daxnuts.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { EarendilAnnouncementComponent } from "./components/earendil-announcement.ts";
import { presentInspectionReport } from "./components/inspection-overlay.ts";
import { selfCompactionGauge } from "./components/self-compaction-gauge.ts";
import type { ShortcutRow, ShortcutSection } from "./components/shortcuts-window.ts";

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
	readonly session?: ForegroundTurnSessionLike;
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

export function formatCacheBreaks(counts: SessionStats["cacheBreaks"]): string | undefined {
	if (!counts || counts.expected + counts.unexpected === 0) return undefined;
	return interfaceText().sessions.info.cacheBreaks(localeNumber(counts.expected), localeNumber(counts.unexpected));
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
	presentInspectionReport(
		host.session,
		host.ui,
		"/self-compact-info",
		formatSelfCompactionInfo(host.session),
		(body) => appendReport(host, body),
	);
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
	const dim = (label: string) => theme.fg("dim", label);
	const cacheBreaks = formatCacheBreaks(stats.cacheBreaks);
	const parts = [
		theme.bold(text.title),
		"",
		theme.bold(text.sessionTokens),
		`${dim(text.input)} ${localeNumber(stats.tokens.input)}`,
		`${dim(text.output)} ${localeNumber(stats.tokens.output)}`,
		`${dim(text.cacheRead)} ${localeNumber(stats.tokens.cacheRead)}`,
		`${dim(text.cacheWrite)} ${localeNumber(stats.tokens.cacheWrite)}`,
		`${dim(text.total)} ${localeNumber(stats.tokens.total)}`,
		...(cacheBreaks ? [cacheBreaks] : []),
		"",
		theme.bold(text.costTitle),
		formatCostReport(costs, usingSubscription),
		"",
	];

	const ledger = host.session.backgroundLanes.getTaskRuntimeSnapshot();
	const workers = ledger ? retainedWorkerTaskSpend(ledger) : undefined;
	if (workers && workers.settledTasks > 0) {
		parts.push(
			text.workerTaskSpend(
				usd(workers.recordedUsd, 4),
				workers.attempts,
				workers.settledTasks,
				workers.acceptedTasks,
			),
			workers.missingCosts || workers.missingOutcomes
				? text.workerTaskEvidenceMissing(workers.missingCosts, workers.missingOutcomes)
				: workers.perAcceptedUsd !== undefined
					? text.workerTaskUnitCost(usd(workers.perAcceptedUsd, 4))
					: text.workerTaskNoAcceptances,
			"",
		);
	}

	const taskMetrics = host.session.getTaskAndModelMetrics();
	if (taskMetrics && (taskMetrics.tasks.length > 0 || taskMetrics.models.length > 0)) {
		if (taskMetrics.unassignedCostUsd > 0)
			parts.push(`${dim(text.unassignedReceipts)} $${usd(taskMetrics.unassignedCostUsd, 4)}${text.noTaskIdentity}`);
		if (taskMetrics.currentTask) {
			const ct = taskMetrics.currentTask;
			const stepsPart =
				ct.stepsTotal !== undefined && ct.stepsCompleted !== undefined
					? text.steps(ct.stepsCompleted, ct.stepsTotal)
					: "";
			parts.push(
				theme.bold(text.taskMetricsTitle),
				`${dim(text.currentTask)} ${ct.title}${text.taskStatus(ct.status)}`,
				`${dim(text.durationRounds)} ${ct.timingEstimated ? "~" : ""}${text.durationDetail(formatCompactTaskDuration(ct.activeMs), formatCompactTaskDuration(ct.wallMs), ct.rounds, ct.toolCalls)}${stepsPart}`,
				...(ct.goalActiveMs !== undefined
					? [`${dim(text.goalClock)} ${formatCompactTaskDuration(ct.goalActiveMs)}`]
					: []),
				...(ct.workerActiveMs !== undefined
					? [`${dim(text.workerActive)} ${formatCompactTaskDuration(ct.workerActiveMs)}`]
					: []),
				`${dim(text.taskCost)} ${text.taskCostDetail(`$${usd(ct.totalCostUsd, 4)}`, `$${usd(ct.rootCostUsd, 4)}`, `$${usd(ct.subagentCostUsd, 4)}`, ct.icmCostUsd > 0 ? text.icmPart(`$${usd(ct.icmCostUsd, 4)}`) : "")}`,
				"",
			);
		}
		if (taskMetrics.models.length > 0) {
			parts.push(
				theme.bold(text.modelBreakdownTitle),
				...taskMetrics.models
					.slice(0, 8)
					.map(
						(row) =>
							`${dim(text.modelLabel(row.model, plainLabel(row.role)))} $${usd(row.costUsd, 4)}${text.modelUsage(row.calls, row.role === "subagent", localeNumber(row.tokens))}`,
					),
				"",
			);
		}
	}

	const mem = getProcessMemoryMb();
	const gates = stats.compactionGates ?? {
		gateFailures: 0,
		deterministicGapFills: 0,
		compactionsWithGateFailures: 0,
		checks: {},
	};
	const failingChecks = Object.entries(gates.checks).sort(
		([ln, l], [rn, r]) => r.failures - l.failures || ln.localeCompare(rn),
	);
	parts.push(
		theme.bold(text.processTitle),
		`${dim(text.memory)} ${text.memoryDetail(String(mem.rssMb), String(mem.heapUsedMb), String(mem.externalMb))}`,
		"",
		theme.bold(text.optimizationTitle),
		`${dim(text.context)} ${context?.percent != null && context.tokens != null ? text.contextDetail(context.percent.toFixed(1), localeNumber(context.tokens), localeNumber(context.contextWindow)) : text.contextUnknown}`,
		`${dim(text.autoCompaction)} ${host.session.autoCompactionEnabled ? text.enabled : text.disabled}`,
		`${dim(text.gateFailures)} ${text.gateFailuresDetail(gates.gateFailures, gates.deterministicGapFills)}`,
	);
	if (failingChecks.length > 0) {
		const visible = failingChecks.slice(0, 3).map(([check, cs]) => {
			if (cs.minScore === undefined || cs.maxScore === undefined) return `${plainLabel(check)} x${cs.failures}`;
			const range =
				cs.minScore === cs.maxScore
					? cs.minScore.toFixed(2)
					: `${cs.minScore.toFixed(2)}-${cs.maxScore.toFixed(2)}`;
			const thresh =
				cs.threshold === undefined ? "" : ` ${cs.comparator === "maximum" ? ">" : "<"} ${cs.threshold.toFixed(2)}`;
			return `${plainLabel(check)} x${cs.failures} (${range}${thresh})`;
		});
		if (failingChecks.length > visible.length) visible.push(text.moreChecks(failingChecks.length - visible.length));
		parts.push(`${dim(text.failingChecks)} ${visible.join("; ")}`);
	}
	parts.push(
		`${dim(text.costGuard)} ${
			!costGuardSettings.enabled
				? text.disabled
				: usingSubscription && activeModel?.provider === "openai-codex"
					? text.costGuardNotApplicable
					: costGuard
						? text.costGuardMeasured(
								costGuard.over ? text.costGuardOver : text.costGuardOk,
								usd(costGuard.estUsd, 4),
								usd(costGuard.thresholdUsd, 4),
								costGuard.action,
							)
						: text.costGuardPending
		}`,
	);
	const hostTurn = host.session.hostTurnReasoning.getLastDecision();
	const hostTurnLine = hostTurn
		? `${hostTurn.held ? text.hostTurnHeld(hostTurn.sessionLevel, hostTurn.resolvedLevel) : hostTurn.lowered ? text.hostTurnLowered(hostTurn.sessionLevel, hostTurn.resolvedLevel) : text.hostTurnInherited}${text.hostTurnDetail(host.session.hostTurnReasoning.getLoweredRequestCount(), hostTurn.customType ? plainLabel(hostTurn.customType) : text.hostTurnLastNone)}`
		: text.hostTurnNone;
	parts.push(
		`${dim(text.hostTurn)} ${hostTurnLine}`,
		`${dim(text.autoLearn)} ${autoLearn.enabled ? text.enabled : text.disabled}`,
		`${dim(text.scavengerModel)} ${autoLearn.model || text.activeModel}`,
		interfaceText().autoLearn.reflection(host.session.automaticReflectionEnabled, autoLearn.complexTaskToolCalls),
		`${dim(text.concurrency)} ${text.concurrencyDetail(autoLearn.maxConcurrentLearners)}`,
		"",
		theme.bold(text.modelRouter),
		host.session.getModelRouterStatus(dim),
		"",
		theme.bold(text.manualControls),
		`${dim("/compact")}: ${text.manualCompact}`,
		`${dim("/settings")}: ${text.manualSettings}`,
		`${dim("/auto-learn status|run")}: ${text.manualAutoLearn}`,
		`${dim("/context")}: ${text.manualContext}`,
	);
	presentInspectionReport(host.session, host.ui, "/cost", parts.join("\n"), (body) => appendReport(host, body));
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

	presentInspectionReport(host.session, host.ui, "/changelog", changelogMarkdown, (body) =>
		appendReport(
			host,
			new DynamicBorder(),
			new Text(theme.bold(theme.fg("accent", text.title)), 1, 0),
			new Spacer(1),
			new Markdown(body, 1, 1, host.getMarkdownThemeWithSettings()),
			new DynamicBorder(),
		),
	);
}

export function handleHotkeysCommand(host: HotkeysReportHost): void {
	const { window, bindings } = interfaceText().keys;
	const { sections: names, rows } = window;
	const config = host.keybindings.getEffectiveConfig();
	const actions = Object.keys(config) as Keybinding[];
	const group = (prefix: string) => actions.filter((id) => id.startsWith(prefix));
	const section = (title: string, ...items: (Keybinding | ShortcutRow)[]): ShortcutSection => ({
		title,
		rows: items
			.map((item) =>
				typeof item === "string" ? { keys: keyDisplayText(item, host.keybindings), action: bindings[item] } : item,
			)
			.filter((row) => row.keys),
	});

	// Put recovery and everyday commands on the first screen. Give context-specific keys their own section.
	const sections = [
		section(
			names.reading,
			"app.conversation.latest",
			"app.conversation.pageUp",
			"app.conversation.pageDown",
			"app.transcript.open",
			"app.history.load",
			"app.execution.pageUp",
			"app.execution.pageDown",
			"app.mouse.toggle",
		),
		section(
			names.messages,
			"tui.input.submit",
			"tui.input.newLine",
			"app.interrupt",
			"app.message.followUp",
			{ keys: ">>", action: rows.followUpPrefix },
			"app.message.dequeue",
			"app.tools.background",
			"app.chat.switch",
			"app.message.copy",
			"app.conversation.copy",
			"app.clipboard.pasteImage",
			"tui.input.tab",
			{ keys: "/", action: rows.slashCommands },
			{ keys: "@", action: rows.files },
			{ keys: "!", action: rows.runBash },
			{ keys: "!!", action: rows.runBashExcluded },
		),
		section(
			names.workbench,
			"app.execution.toggle",
			"app.execution.maximize",
			"app.inspector.toggle",
			"app.workbench.layout",
			"app.workbench.grow",
			"app.workbench.shrink",
			...group("app.graph."),
			"app.tools.expand",
			"app.thinking.toggle",
			"app.agents.open",
		),
		section(names.transcript, ...group("app.transcript.").filter((id) => id !== "app.transcript.open")),
		section(names.editing, "app.editor.external", ...group("tui.editor."), "tui.input.copy"),
		section(
			names.session,
			"app.shortcuts.show",
			"app.clear",
			"app.exit",
			"app.suspend",
			"app.thinking.cycle",
			...group("app.model."),
			...group("app.session."),
		),
		section(names.selection, ...group("tui.select.")),
		section(names.agents, "app.agents.switchChat", "app.agents.close"),
		section(names.questions, ...group("app.question.")),
		section(names.tree, ...group("app.tree.")),
		section(names.models, ...group("app.models.")),
		section(names.profiles, ...group("app.profiles.")),
	].filter((entry) => entry.rows.length);

	const shortcuts = host.extensionRunner.getShortcuts(config);
	if (shortcuts.size > 0) {
		sections.push({
			title: window.sections.extensions,
			rows: [...shortcuts].map(([key, shortcut]) => ({
				keys: formatKeyText(key, { capitalize: true }),
				action: truncateToWidth(stripAnsi(shortcut.description ?? shortcut.extensionPath), 256, "…"),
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

	const message = `${theme.fg("accent", text.written)}\n${theme.fg("muted", debugLogPath)}`;
	presentInspectionReport(host.session, host.ui, "/debug", message, (body) =>
		appendReport(host, new Text(body, 1, 1)),
	);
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
