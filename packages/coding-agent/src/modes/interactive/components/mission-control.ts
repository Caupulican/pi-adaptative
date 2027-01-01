/** Keyboard navigation of the live worker hierarchy inside the work inspector. */
import { isKeyRepeat, matchesKey, parseMouseSequence, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import { isActiveLaneStatus, type LaneRecord } from "../../../core/autonomy/lane-tracker.ts";
import type { CollaborationNavigation } from "../../../core/collaboration/navigation.ts";
import type {
	WorkerOperatorCommand,
	WorkerOperatorControlResult,
	WorkerOperatorInspection,
	WorkerOperatorTarget,
} from "../../../core/delegation/worker-operator.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { latestAgentAttemptsByDurableOrder } from "../../../core/orchestration/attempt-ordering.ts";
import type { TaskRuntimeProjection } from "../../../core/orchestration/task-runtime.ts";
import { renderOrchestrationPanelRows, workerTargetKey } from "../../../core/tools/orchestration-panel.ts";
import type { KeybindingsManager } from "../../../core/util/keybindings.ts";
import { primaryKeyText } from "../../../presentation/keybinding-hints.ts";
import { workerTitle } from "../../../presentation/plain-text.ts";
import { theme } from "../../../presentation/theme-model.ts";
import type { SpecialistLaneProjection } from "./agents-overlay.ts";
import { botDisplayText } from "./bot-state-mark.ts";
import { CardFrame } from "./card-frame.ts";
import { wheelScrollDelta } from "./viewport-selection.ts";
import { WorkerInspector } from "./worker-inspector.ts";

export interface MissionControlPort {
	readonly sessionId: string;
	subscribe?(listener: (records: readonly LaneRecord[]) => void): () => void;
	projection(): TaskRuntimeProjection | undefined;
	inspect(target: WorkerOperatorTarget, cursor?: number): WorkerOperatorInspection;
	command(target: WorkerOperatorTarget, command: WorkerOperatorCommand): WorkerOperatorControlResult;
	navigation(): Pick<CollaborationNavigation, "targets" | "focusLane" | "canReturn" | "returnToCaller"> | undefined;
}

interface Branch {
	lane: LaneRecord;
	key: string;
	prefix: string;
}

/** Display one current assignment per specialist. Parentage is independent of plan dependency order. */
function workerTree(groups: readonly SpecialistLaneProjection[], ledger?: TaskRuntimeProjection): Branch[] {
	const latest = ledger && latestAgentAttemptsByDurableOrder(ledger);
	const lanes: LaneRecord[] = [];
	for (const group of groups) {
		const id = group.records[0]?.type === "worker" && group.agentId && latest?.get(group.agentId)?.attemptId;
		const lane = group.current ?? (id ? group.records.find((r) => r.attemptId === id) : group.records.at(-1));
		if (lane) lanes.push(lane);
	}
	const owners = new Set(lanes.flatMap((lane) => (lane.type === "worker" && lane.agentId ? [lane.agentId] : [])));
	const children = new Map<string | undefined, LaneRecord[]>();
	for (const lane of lanes) {
		const parent = lane.type === "worker" && lane.agentId && ledger?.agents[lane.agentId]?.parentAgentId;
		const key = parent && owners.has(parent) ? parent : undefined;
		const members = children.get(key) ?? [];
		members.push(lane);
		children.set(key, members);
	}
	const rows: Branch[] = [];
	const visit = (parent: string | undefined, prefix: string) => {
		const members = children.get(parent);
		if (!members) return;
		children.delete(parent);
		members.sort((a, b) => Number(isActiveLaneStatus(b.status)) - Number(isActiveLaneStatus(a.status)));
		for (const [index, lane] of members.entries()) {
			const last = index === members.length - 1;
			rows.push({ lane, key: workerTargetKey(lane), prefix: prefix + (last ? "└─" : "├─") });
			if (lane.type === "worker" && lane.agentId) visit(lane.agentId, prefix + (last ? "  " : "│ "));
		}
	};
	visit(undefined, "");
	return rows;
}

export class MissionControl {
	private readonly frame = new CardFrame();
	private rows: Branch[] = [];
	private index = 0;
	private page = 1;
	private work?: boolean;
	private detail?: WorkerInspector;

	private readonly port: MissionControlPort;
	private readonly keys: KeybindingsManager;
	private readonly redraw: () => void;
	private readonly initial?: LaneRecord;
	private press?: { key: string; row: number; column: number };
	private offset = 0;
	constructor(port: MissionControlPort, keys: KeybindingsManager, redraw: () => void, initial?: LaneRecord) {
		this.port = port;
		this.keys = keys;
		this.redraw = redraw;
		this.initial = initial;
		if (initial) this.open(initial);
	}

	get hasWorkers(): boolean {
		return this.rows.length > 0;
	}

	get treeVisible(): boolean {
		return this.hasWorkers && !this.work && !this.detail;
	}
	cancelPointer(): void {
		this.press = undefined;
	}

	private open(lane: LaneRecord): void {
		this.detail = new WorkerInspector(this.port, lane, this.keys, this.redraw);
	}

	handleInput(data: string): boolean {
		const mouse = parseMouseSequence(data);
		const press = this.press;
		this.cancelPointer();
		if (mouse) {
			if (this.detail) return this.detail.handleInput(data);
			if (!this.treeVisible) return false;
			if (mouse.action === "scroll") this.index += wheelScrollDelta(mouse.button);
			else if (mouse.button === "left") {
				// The top-left anchored frame paints its title, root and separator before the first item.
				const line = mouse.row - 3;
				const index = this.offset + line;
				const branch = line >= 0 && line < this.page ? this.rows[index] : undefined;
				if (branch && mouse.action === "down")
					this.press = { key: branch.key, row: mouse.row, column: mouse.column };
				if (
					branch &&
					mouse.action === "up" &&
					press?.key === branch.key &&
					press.row === mouse.row &&
					press.column === mouse.column
				) {
					this.index = index;
					this.open(branch.lane);
				}
			}
		} else if (this.detail) {
			if (this.detail.handleInput(data)) return true;
			if (!this.keys.matches(data, "app.agents.close")) return false;
			this.dispose();
		} else if (matchesKey(data, "tab") && this.hasWorkers) {
			this.work = !this.work;
		} else if (this.work || !this.hasWorkers) return false;
		else if (this.keys.matches(data, "tui.select.confirm")) {
			if (!isKeyRepeat(data)) this.open(this.rows[this.index]!.lane);
		} else if (this.keys.matches(data, "tui.select.down")) this.index++;
		else if (this.keys.matches(data, "tui.select.up")) this.index--;
		else if (this.keys.matches(data, "tui.select.pageDown")) this.index += this.page;
		else if (this.keys.matches(data, "tui.select.pageUp")) this.index -= this.page;
		else if (this.keys.matches(data, "app.transcript.top")) this.index = 0;
		else if (this.keys.matches(data, "app.transcript.bottom")) this.index = this.rows.length - 1;
		else return false;
		this.index = Math.max(0, Math.min(this.index, this.rows.length - 1));
		this.redraw();
		return true;
	}

	render(
		width: number,
		height: number,
		groups: readonly SpecialistLaneProjection[],
		describe: (lane: LaneRecord) => string | undefined,
	): string[] | undefined {
		const selected = this.rows[this.index]?.key ?? (this.initial && workerTargetKey(this.initial));
		this.rows = workerTree(groups, this.port.projection());
		this.index = Math.max(
			0,
			this.rows.findIndex((row) => row.key === selected),
		);
		if (this.detail) {
			const key = workerTargetKey(this.detail.lane);
			const current = this.rows.find((row) => row.key === key);
			return this.detail.render(width, height, current?.lane);
		}
		this.work ??= !this.hasWorkers;
		if (this.work || !this.hasWorkers) return undefined;
		const text = interfaceText().agentsOverlay;
		const labels = text.control;
		this.page = Math.max(1, height - 5);
		const offset = Math.max(0, Math.min(this.rows.length - this.page, this.index - Math.floor(this.page / 2)));
		this.offset = offset;
		const rows = this.rows.slice(offset, offset + this.page).map(({ lane, prefix }, index) => {
			const selected = index + offset === this.index;
			const name = workerTitle(describe(lane));
			const suspended = lane.agentStatus === "suspended";
			const meta = [
				suspended ? lane.agentStatus : lane.status,
				lane.modelRef,
				lane.costUsd === undefined ? "" : `$${interfaceText().reports.formats.amount(lane.costUsd, 2)}`,
			]
				.filter(Boolean)
				.join(" · ");
			const head = theme.fg(selected ? "accent" : "dim", (selected ? "▸ " : "  ") + prefix);
			const available = Math.max(1, width - 4 - visibleWidth(head));
			const suffix = truncateToWidth(botDisplayText(meta), Math.max(0, Math.floor(available / 2)), "…");
			const [label] = renderOrchestrationPanelRows(
				theme,
				{ rows: [{ status: suspended ? "pending" : lane.status, label: name }] },
				Math.max(1, available - visibleWidth(suffix) - 1),
			);
			const title = selected ? theme.bold(label!) : label!;
			return (
				head +
				title +
				" ".repeat(Math.max(1, available - visibleWidth(title) - visibleWidth(suffix))) +
				theme.fg(selected ? "accent" : "muted", suffix)
			);
		});
		const key = (id: Parameters<KeybindingsManager["getKeys"]>[0]) =>
			primaryKeyText(id, this.keys, { capitalize: true });
		return this.frame.render(width, {
			title: ` ${theme.bold(labels.mission)} `,
			updated: `${this.index + 1}/${this.rows.length}`,
			pinned: [
				theme.fg("accent", `◆ ${interfaceText().inspector.root}`) +
					"  " +
					theme.fg(
						"muted",
						text.running(
							this.rows.filter(({ lane }) => lane.status === "running" && lane.agentStatus !== "suspended")
								.length,
						),
					),
			],
			rows,
			bodyRows: this.page,
			hints: `↑↓ · ${key("tui.select.confirm")} ${labels.inspect} · Tab ${text.work} · ${key("app.agents.switchChat")} ${text.switchChatHint} · ${key("app.agents.close")} ${text.closeHint}`,
		});
	}

	dispose(): void {
		this.detail?.dispose();
		this.detail = undefined;
	}
}
