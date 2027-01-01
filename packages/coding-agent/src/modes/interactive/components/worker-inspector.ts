/** One bounded worker conversation page and commands pinned to the inspected assignment. */
import { Input, isKeyRepeat, matchesKey, parseMouseSequence, wrapTextWithAnsi } from "@caupulican/pi-tui";
import type { LaneRecord } from "../../../core/autonomy/lane-tracker.ts";
import {
	type WorkerOperatorCommand,
	type WorkerOperatorInspection,
	type WorkerOperatorTarget,
	workerOperatorActions,
} from "../../../core/delegation/worker-operator.ts";
import type { LiveWorkerLaneRecord } from "../../../core/delegation/worker-queue-view.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { workerTargetKey } from "../../../core/tools/orchestration-panel.ts";
import type { KeybindingsManager } from "../../../core/util/keybindings.ts";
import { primaryKeyText } from "../../../presentation/keybinding-hints.ts";
import { workerTitle } from "../../../presentation/plain-text.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { botDisplayText } from "./bot-state-mark.ts";
import { CardFrame } from "./card-frame.ts";
import type { MissionControlPort } from "./mission-control.ts";
import { workerHold } from "./worker-display.ts";

function inspectionRows(detail: WorkerOperatorInspection, width: number): string[] {
	const text = interfaceText().agentsOverlay.control;
	const rows: string[] = [];
	const add = (line?: string) => {
		if (line) rows.push(...wrapTextWithAnsi(botDisplayText(line), width));
	};
	const list = (name: string, entries: readonly string[]) => {
		if (entries.length) add(`${name} · ${entries.join(", ")}`);
	};
	add(detail.node.waitReason ?? detail.node.reason);
	add(detail.summary);
	add(detail.nextAction);
	add(detail.cwd);
	list(text.read, detail.readPaths);
	list(text.write, detail.writePaths);
	list(text.tools, detail.toolNames);
	list(text.changed, detail.changedFiles);
	list(text.artifacts, detail.artifacts);
	if (detail.verification)
		add(`${text.verification} · ${detail.verification.verdict} · ${detail.verification.reasonCode}`);
	rows.push("", theme.bold(text.transcript));
	const page = detail.transcript;
	if (page.omittedMessages) add(`${text.omitted} · ${page.omittedMessages}`);
	const start = rows.length;
	for (const message of page.messages) {
		const author =
			message.role === "assistant" ? text.agent : message.role === "user" ? text.owner : message.toolName;
		const body =
			typeof message.content === "string"
				? message.content
				: message.content
						.flatMap((part) =>
							part.type === "text" ? [part.text] : part.type === "toolCall" ? [`→ ${part.name}`] : [],
						)
						.join("\n");
		if (!body.trim()) continue;
		rows.push(theme.fg(message.role === "assistant" ? "accent" : "muted", botDisplayText(author)));
		for (const line of body.split("\n")) add(line);
	}
	if (rows.length === start) rows.push(theme.fg("muted", text.empty));
	return rows;
}

/** Changes in other workers must not cause reads of the selected conversation. */
function revision(lane: LiveWorkerLaneRecord): string {
	return JSON.stringify([
		lane.status,
		lane.agentStatus,
		lane.workerWait,
		lane.waitReason,
		lane.reasonCode,
		lane.outcomeText,
		lane.toolCalls,
		lane.costUsd,
		lane.isolation,
	]);
}

type Prompt = { kind: "compose"; input: Input } | { kind: "confirm"; command: WorkerOperatorCommand };
export class WorkerInspector {
	lane: LaneRecord;
	private readonly port: MissionControlPort;
	private readonly keys: KeybindingsManager;
	private readonly redraw: () => void;
	private target?: WorkerOperatorTarget;
	private bindingId?: string;
	private readonly lifetime = new AbortController();
	private frame = new CardFrame();
	private page?: WorkerOperatorInspection;
	private previous: number[] = [];
	private prompt?: Prompt;
	private note?: string;
	private busy = false;
	private stale = false;
	private cached?: { width: number; rows: string[]; text: object };
	private unsubscribe?: () => void;

	constructor(port: MissionControlPort, lane: LaneRecord, keys: KeybindingsManager, redraw: () => void) {
		this.port = port;
		this.lane = lane;
		this.keys = keys;
		this.redraw = redraw;
		this.bindNavigation();
		if (lane.type === "worker" && lane.agentId && lane.attemptId) {
			this.target = {
				sessionId: port.sessionId,
				taskId: lane.laneId,
				agentId: lane.agentId,
				attemptId: lane.attemptId,
			};
			this.load(0);
			let seen = revision(lane);
			this.unsubscribe = port.subscribe?.((records) => {
				if (this.lifetime.signal.aborted || this.stale) return;
				const record = records.find(
					(r) => r.attemptId === this.target?.attemptId && workerTargetKey(r) === workerTargetKey(this.lane),
				);
				if (!record) return this.redraw();
				const next = revision(record);
				if (seen === next) return;
				seen = next;
				this.load(this.page?.transcript.cursor ?? 0);
				this.redraw();
			});
		}
	}

	private load(cursor: number): boolean {
		if (!this.target) return false;
		try {
			this.page = this.port.inspect(this.target, cursor);
			this.cached = undefined;
			return true;
		} catch (error) {
			this.page = undefined;
			this.note = String(error);
			return false;
		}
	}

	private send(command: WorkerOperatorCommand): void {
		if (!this.target || this.stale || this.lifetime.signal.aborted) return;
		this.prompt = undefined;
		const text = interfaceText().agentsOverlay.control;
		try {
			const result = this.port.command(this.target, command);
			const record = result.record;
			if (
				result.accepted &&
				command.action === "steer" &&
				record?.attemptId &&
				record.agentId === this.target.agentId &&
				record.attemptId !== this.target.attemptId
			) {
				const target = { ...this.target, taskId: record.laneId, attemptId: record.attemptId };
				const page = this.port.inspect(target, 0);
				this.target = target;
				this.lane = record;
				this.page = page;
				this.previous = [];
				this.cached = undefined;
				this.frame = new CardFrame();
			}
			this.note = result.accepted ? text.accepted : (result.reason ?? text.rejected);
		} catch (error) {
			this.note = String(error);
		}
	}

	private async focus(restore: boolean): Promise<void> {
		const nav = this.port.navigation();
		if (!nav || this.busy || (!restore && this.stale)) return;
		const text = interfaceText().agentsOverlay.control;
		this.busy = true;
		this.note = text.pending;
		try {
			if (restore) await nav.returnToCaller(this.lifetime.signal);
			else await nav.focusLane(this.lane.laneId, this.lifetime.signal, this.bindingId);
			this.note = restore ? undefined : text.focused;
		} catch (error) {
			this.note = String(error);
		} finally {
			this.busy = false;
			if (!this.lifetime.signal.aborted) this.redraw();
		}
	}

	private get action(): "interrupt" | "resume" | undefined {
		return this.actions.find((action) => action !== "steer");
	}

	private get actions(): readonly WorkerOperatorCommand["action"][] {
		return this.page ? workerOperatorActions(this.page.node) : [];
	}

	private bindNavigation(): void {
		if (!this.bindingId && !this.stale && !this.lifetime.signal.aborted && this.lane.type === "managed-worker")
			this.bindingId = this.port.navigation()?.targets.find((t) => t.laneId === this.lane.laneId)?.bindingId;
	}

	private canFocus(): boolean {
		return !!this.bindingId && !!this.port.navigation()?.targets.some((t) => t.bindingId === this.bindingId);
	}

	handleInput(data: string): boolean {
		if (parseMouseSequence(data)) {
			if (this.frame.scroll(data, true)) this.redraw();
			return true;
		}
		const cancel = this.keys.matches(data, "app.agents.close");
		if (this.prompt && cancel) this.prompt = undefined;
		else if (cancel || this.keys.matches(data, "app.agents.open")) return false;
		else if (this.prompt?.kind === "compose") this.prompt.input.handleInput(data);
		else if (this.prompt?.kind === "confirm") {
			if (this.keys.matches(data, "tui.select.confirm") && !isKeyRepeat(data)) this.send(this.prompt.command);
		} else if (this.frame.scroll(data, true)) {
			// The frame owns transcript movement and viewport bounds.
		} else if (this.busy || isKeyRepeat(data)) return true;
		else if (matchesKey(data, "b") && this.bindingId && this.port.navigation()?.canReturn) void this.focus(true);
		else if (this.stale) return true;
		else if (matchesKey(data, "f") && this.canFocus()) void this.focus(false);
		else if (matchesKey(data, "u") && this.target) {
			this.note = undefined;
			this.load(this.page?.transcript.cursor ?? 0);
		} else if (matchesKey(data, "right") && this.page?.transcript.nextCursor !== undefined) {
			const page = this.page.transcript;
			if (this.load(page.nextCursor!)) {
				this.previous.push(page.cursor);
				this.frame = new CardFrame();
			}
		} else if (matchesKey(data, "left") && this.previous.length) {
			if (this.load(this.previous.at(-1)!)) {
				this.previous.pop();
				this.frame = new CardFrame();
			}
		} else if (matchesKey(data, "m") && this.actions.includes("steer")) {
			const input = new Input();
			input.onSubmit = (message) => {
				if (message.trim()) this.send({ action: "steer", message });
			};
			this.prompt = { kind: "compose", input };
		} else if (this.action && matchesKey(data, this.action === "interrupt" ? "i" : "r")) {
			this.prompt = { kind: "confirm", command: { action: this.action } };
		} else return true;
		this.redraw();
		return true;
	}

	render(width: number, height: number, live?: LaneRecord): string[] {
		const text = interfaceText().agentsOverlay.control;
		if (live) this.bindNavigation();
		if (!live || (this.bindingId && !this.canFocus())) {
			this.stale = true;
			if (this.prompt?.kind === "compose") this.prompt.input.clear();
			this.prompt = undefined;
		}
		const current = live ?? this.lane;
		const back = primaryKeyText("app.agents.close", this.keys, { capitalize: true });
		const confirm = primaryKeyText("tui.select.confirm", this.keys, { capitalize: true });
		const hints = [`${back} ${text.back}`];
		const hold = workerHold(current);
		const meta = [
			hold ? interfaceText().agentsOverlay.hold[hold] : (this.page?.node.status ?? current.status),
			current.modelRef ?? this.page?.node.modelRef,
			current.costUsd === undefined ? "" : `$${interfaceText().reports.formats.amount(current.costUsd, 2)}`,
		];
		const pinned = [theme.fg("muted", botDisplayText(meta.filter(Boolean).join(" · ")))];
		let rows: string[];
		if (this.page) {
			const isolation = this.page.isolation;
			pinned.unshift(theme.fg(isolation === "worktree" ? "success" : "warning", text[isolation]));
			if (this.cached?.width !== width || this.cached.text !== text)
				this.cached = { width, text, rows: inspectionRows(this.page, Math.max(1, width - 4)) };
			rows = this.cached.rows;
		} else {
			rows = [
				botDisplayText(current.waitReason ?? current.outcomeText ?? current.reasonDetail ?? current.reasonCode) ||
					(this.canFocus() ? text.managedPane : text.unavailable),
			];
		}
		if (this.bindingId && this.port.navigation()?.canReturn) hints.push(`B ${text.returnPane}`);
		if (this.stale) pinned.unshift(theme.fg("warning", text.stale));
		else if (this.prompt?.kind === "compose") {
			pinned.unshift(...this.prompt.input.render(Math.max(1, width - 4)));
			hints.unshift(`${confirm} ${text.send}`);
		} else if (this.prompt?.kind === "confirm") {
			pinned.unshift(theme.fg("warning", `${text[this.prompt.command.action]} · ${workerTitle(current.label)}?`));
			hints.unshift(`${confirm} ${text.confirm}`);
		} else {
			if (this.note) pinned.unshift(theme.fg("accent", botDisplayText(this.note)));
			if (this.canFocus()) hints.unshift(`F ${text.focus}`);
			if (this.actions.includes("steer")) hints.push(`M ${text.steer}`);
			if (this.action) hints.push(`${this.action === "interrupt" ? "I" : "R"} ${text[this.action]}`);
			if (this.target) hints.push(`U ${text.refresh}`);
			if (this.previous.length) hints.push(`← ${text.previous}`);
			if (this.page?.transcript.nextCursor !== undefined) hints.push(`→ ${text.next}`);
		}
		return this.frame.render(width, {
			title: ` ${theme.bold(workerTitle(current.label))} `,
			pinned,
			rows,
			bodyRows: Math.max(1, height - pinned.length - 3),
			hints: hints.join(" · "),
		});
	}

	dispose(): void {
		this.lifetime.abort();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		if (this.prompt?.kind === "compose") this.prompt.input.clear();
		this.prompt = undefined;
	}
}
