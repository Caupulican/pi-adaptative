import type { ImageContent, TextContent } from "@caupulican/pi-ai";
import {
	Box,
	type Component,
	Container,
	getCapabilities,
	Image,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
} from "@caupulican/pi-tui";
import type { ToolDefinition, ToolRenderContext } from "../../../core/extensions/types.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { clampImageWidthCells, DEFAULT_IMAGE_WIDTH_CELLS } from "../../../core/settings/settings-rules.ts";
import { createAllToolDefinitions, type ToolName } from "../../../core/tools/index.ts";
import {
	formatCollapsedToolOutputHint,
	getTextOutput as getRenderedTextOutput,
} from "../../../core/tools/render-utils.ts";
import { isRecordObject } from "../../../core/util/value-guards.ts";
import {
	compactRetainedDetails,
	MAX_TUI_RETAINED_DETAILS_BYTES,
	type ToolCallRepairInfo,
} from "../../../kernel/index.ts";
import { truncateHead } from "../../../kernel/utils/truncate.ts";
import { type ThemeBg, theme } from "../../../presentation/theme-model.ts";
import { renderTitleBadge, titleBadge } from "../../../presentation/tool-title.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { convertToPng } from "../../../utils/image-convert.ts";
import { questionConversationText } from "./question-conversation.ts";
import { toolFailureText, toolReceiptOutcome } from "./tool-failure-text.ts";
import { createWorkbenchToolPreview, type PreviewAttribution } from "./workbench-tool-preview.ts";

export interface ToolExecutionOptions {
	executionState?: ToolExecutionState;
	showImages?: boolean;
	imageWidthCells?: number;
	repair?: ToolCallRepairInfo;
	/** Avoid reading retained history result payloads until the user expands tool output. */
	deferResultUntilExpanded?: boolean;
	/** Lazy display transform applied to the result only when materialized for display. */
	transformResult?: (result: ToolExecutionResult) => ToolExecutionResult;
}

/** Private presentation evidence. An extension or retained tool payload cannot supply this marker. */
const DISPLAY_NOTICE = Symbol("displayNotice");

export interface ToolExecutionResult {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	isError: boolean;
	details?: unknown;
	[DISPLAY_NOTICE]?: true;
}

type MonotonicClock = () => number;

function monotonicNow(): number {
	return performance.now();
}

function formatToolDuration(durationMs: number): string {
	if (durationMs < 1) return "<1ms";
	if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
	if (durationMs < 10_000) return `${(durationMs / 1_000).toFixed(2)}s`;
	if (durationMs < 60_000) return `${(durationMs / 1_000).toFixed(1)}s`;
	const totalSeconds = Math.round(durationMs / 1_000);
	if (totalSeconds < 3_600) return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
	return `${Math.floor(totalSeconds / 3_600)}h ${Math.floor((totalSeconds % 3_600) / 60)}m`;
}

/** One allocation per action detail; render reads the monotonic clock without scheduling per-tool timers. */
class ToolTimingComponent implements Component {
	private readonly clock: MonotonicClock;
	private startedAt: number | undefined;
	private endedAt: number | undefined;

	constructor(clock: MonotonicClock) {
		this.clock = clock;
	}

	start(): void {
		if (this.startedAt !== undefined) return;
		const now = this.clock();
		if (!Number.isFinite(now)) return;
		this.startedAt = now;
		this.endedAt = undefined;
	}

	finish(): void {
		if (this.startedAt === undefined || this.endedAt !== undefined) return;
		const now = this.clock();
		if (!Number.isFinite(now)) return;
		this.endedAt = Math.max(this.startedAt, now);
	}

	hasStarted(): boolean {
		return this.startedAt !== undefined;
	}

	getText(): string | undefined {
		if (this.startedAt === undefined) return undefined;
		const current = this.endedAt ?? this.clock();
		if (!Number.isFinite(current)) return undefined;
		const text = interfaceText().conversation;
		const label = this.endedAt === undefined ? text.elapsed : text.took;
		return `${label} ${formatToolDuration(Math.max(0, current - this.startedAt))}`;
	}

	render(width: number): string[] {
		const text = this.getText();
		return text ? [truncateToWidth(theme.fg("muted", text), Math.max(0, width), "...")] : [];
	}

	invalidate(): void {}
}

/** Let a tool suppress its collapsed result while preventing its result body from leaking. */
class CollapsedToolResultHintComponent implements Component {
	private readonly resultPreview: Component;
	private readonly hint: Text;

	constructor(resultPreview: Component) {
		this.resultPreview = resultPreview;
		this.hint = new Text(formatCollapsedToolOutputHint(theme), 0, 0);
	}

	render(width: number): string[] {
		const hasPreview = this.resultPreview.render(width).some((line) => stripAnsi(line).trim().length > 0);
		return hasPreview ? this.hint.render(width) : [];
	}

	invalidate(): void {
		this.resultPreview.invalidate();
		this.hint.invalidate();
	}
}

// Components only use built-in definitions for display (renderers, grouping), so one
// toolset per cwd is shared instead of allocating a full toolset per scrollback component.
const MAX_BUILT_IN_DEFINITION_CWDS = 32;
const builtInDefinitionsByCwd = new Map<string, ReturnType<typeof createAllToolDefinitions>>();

function getBuiltInToolDefinitions(cwd: string): ReturnType<typeof createAllToolDefinitions> {
	let definitions = builtInDefinitionsByCwd.get(cwd);
	if (definitions) {
		builtInDefinitionsByCwd.delete(cwd);
		builtInDefinitionsByCwd.set(cwd, definitions);
		return definitions;
	}
	definitions = createAllToolDefinitions(cwd);
	builtInDefinitionsByCwd.set(cwd, definitions);
	while (builtInDefinitionsByCwd.size > MAX_BUILT_IN_DEFINITION_CWDS) {
		const oldest = builtInDefinitionsByCwd.keys().next().value;
		if (oldest === undefined) break;
		builtInDefinitionsByCwd.delete(oldest);
	}
	return definitions;
}

/** Tools whose calls narrate the root's orchestration in the root chat. */
const ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set(["delegate", "create_goal", "goal"]);
const DELEGATE_PROGRESS_ACTIONS: ReadonlySet<string> = new Set(["start", "follow_up", "send", "race", "slices"]);

/** First non-empty line of a request, stripped of a section header and bounded. */
function oneLinePreview(value: unknown, max = 96): string | undefined {
	if (typeof value !== "string") return undefined;
	// A brief that opens with `TASK` / `Goal:` / `Context:` on its own line narrates nothing: the first
	// line that carries words is the only one worth previewing.
	const headerOnly = /^(?:#+\s*)?(?:task|goal|objective|instructions|context)\s*:?\s*$/i;
	const headerPrefix = /^(?:#+\s*)?(?:task|goal|objective|instructions|context)\s*:\s*/i;
	const line = value
		.split("\n")
		.map((text) => text.trim())
		.find((text) => text.length > 0 && !headerOnly.test(text));
	const cleaned = (line ?? "")
		.replace(headerPrefix, "")
		.replace(/^#+\s*/, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/** The root chat's one-line narration of a delegation, goal or goal-state change; undefined when silent. */
function orchestrationConversationText(
	toolName: string,
	args: unknown,
	result: ToolExecutionResult | undefined,
	isPartial: boolean,
): string | undefined {
	const text = interfaceText().conversation;
	const input: Record<string, unknown> = isRecordObject(args) ? args : {};
	const details: Record<string, unknown> = isRecordObject(result?.details) ? result.details : {};
	if (toolName === "delegate") {
		const action = typeof input.action === "string" ? input.action : "start";
		// A rejection that never started anything (bad arguments, an incompatible reuse request) is
		// transcript detail, not a chat line: the harness retries it or the model corrects it.
		if (result?.isError && details.started !== true) return undefined;
		if (result?.isError) return `${theme.fg("error", "✗")} ${theme.fg("muted", text.delegateFailed(action))}`;
		if (DELEGATE_PROGRESS_ACTIONS.has(action)) {
			const target =
				typeof details.agentId === "string"
					? details.agentId
					: typeof details.laneId === "string"
						? details.laneId
						: typeof input.agentId === "string"
							? input.agentId
							: text.delegatedTarget(action);
			const inputModel = isRecordObject(input.model) ? input.model : undefined;
			const model =
				typeof details.modelRef === "string"
					? details.modelRef
					: typeof inputModel?.modelId === "string"
						? `${String(inputModel.provider ?? "")}/${inputModel.modelId}`
						: undefined;
			const summary = oneLinePreview(input.task ?? input.instructions ?? input.message);
			const suffix = `${model ? theme.fg("dim", ` [${model}]`) : ""}${summary ? theme.fg("muted", ` — ${summary}`) : ""}`;
			if (isPartial || !result) {
				return `${theme.fg("accent", "◆")} ${theme.fg("accent", text.brain)} ${theme.fg("muted", text.delegating(action))} ${theme.fg("text", String(target))}${suffix}`;
			}
			return `${theme.fg("success", "◆")} ${theme.fg("accent", text.brain)} ${theme.fg("muted", text.delegated(action))} ${theme.fg("text", String(target))}${suffix}`;
		}
		if ((action === "wait" || action === "wait_many") && (isPartial || !result)) {
			return `${theme.fg("accent", "◌")} ${theme.fg("accent", text.brain)} ${theme.fg("muted", text.awaitingHandoff)}`;
		}
		return undefined;
	}
	if (toolName === "create_goal") {
		const objective = oneLinePreview(input.objective);
		if (!objective) return undefined;
		return `${theme.fg("accent", "◆")} ${theme.fg("accent", text.brain)} ${theme.fg("muted", text.goalStarted)} ${theme.fg("text", objective)}`;
	}
	if (toolName === "goal" && result && !result.isError) {
		if (input.action === "complete") {
			// The chip only: a goal's proof sheet is evidence for the model, not a TUI banner.
			return `${theme.fg("success", "✓")} ${theme.fg("accent", text.brain)} ${theme.fg("success", text.goalCompleted)}`;
		}
		if (input.action === "satisfy_requirement" || input.action === "increment") {
			const requirement = typeof input.requirementId === "string" ? ` (${input.requirementId})` : "";
			return `${theme.fg("success", "✓")} ${theme.fg("accent", text.brain)} ${theme.fg("muted", text.requirementSatisfied(requirement))}`;
		}
	}
	return undefined;
}

/** Canonical live call state. Presentation can be collected before the terminal result arrives. */
export class ToolExecutionState {
	private views: WeakRef<ToolExecutionComponent>[] = [];
	readonly timing = new ToolTimingComponent(monotonicNow);
	repair: ToolCallRepairInfo | undefined;
	isPartial = true;
	executionStarted = false;
	argsComplete = false;
	result?: ToolExecutionResult;
	receiptOutcome: ReturnType<typeof toolReceiptOutcome> = "unclassified";
	args: unknown;
	private readonly name: string;
	private readonly history: boolean;

	constructor(name: string, args: unknown, options: ToolExecutionOptions) {
		this.name = name;
		this.history = options.deferResultUntilExpanded ?? false;
		this.args = args;
		this.repair = options.repair;
	}

	attach(view: ToolExecutionComponent): void {
		this.views = this.views.filter((current) => current.deref());
		this.views.push(new WeakRef(view));
	}

	private refresh(options?: Parameters<ToolExecutionComponent["refreshExecutionView"]>[0]): void {
		let retained = 0;
		for (const reference of this.views) {
			const view = reference.deref();
			if (!view) continue;
			this.views[retained++] = reference;
			view.refreshExecutionView(options);
		}
		this.views.length = retained;
	}

	updateArgs(args: unknown, repair?: ToolCallRepairInfo): void {
		this.args = args;
		this.repair = repair;
		this.refresh();
	}

	markExecutionStarted(repair?: ToolCallRepairInfo): void {
		this.repair = repair;
		this.executionStarted = true;
		this.timing.start();
		this.refresh({ repaint: true, immediate: true });
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.refresh({ repaint: true, immediate: true });
	}

	/** Close a placeholder without turning a turn failure or an archive boundary into a tool receipt. */
	setDisplayNotice(text: string, isError: boolean, call?: { args: unknown; repair?: ToolCallRepairInfo }): void {
		if (!this.isPartial) return;
		this.updateResult({ content: [{ type: "text", text }], isError, [DISPLAY_NOTICE]: true }, false, call);
	}

	updateResult(
		result: ToolExecutionResult,
		isPartial = false,
		call?: { args: unknown; repair?: ToolCallRepairInfo },
	): void {
		if (call) {
			this.args = call.args;
			this.repair = call.repair;
		}
		if (!isPartial) {
			this.timing.finish();
			if (!this.mustDeferResultPayload(result)) compactRetainedDetails(result, MAX_TUI_RETAINED_DETAILS_BYTES);
		}
		this.result = result;
		// A collapsed archive must never hydrate a result just to color the action count.
		this.receiptOutcome = isPartial
			? "unclassified"
			: toolReceiptOutcome(Object.getOwnPropertyDescriptor(result, "details")?.value);
		this.isPartial = isPartial;
		this.refresh({ result: true });
	}

	mustDeferResultPayload(result: ToolExecutionResult): boolean {
		return (
			this.history &&
			(typeof Object.getOwnPropertyDescriptor(result, "content")?.get === "function" ||
				typeof Object.getOwnPropertyDescriptor(result, "details")?.get === "function")
		);
	}

	getWorkbenchPreview(by?: PreviewAttribution, cwd?: string): Component | undefined {
		if (!this.result || this.result[DISPLAY_NOTICE] || this.isPartial || this.history) return undefined;
		return createWorkbenchToolPreview("finished", this.name, this.args, this.result, { by, cwd });
	}
}

export class ToolExecutionComponent extends Container {
	readonly executionState: ToolExecutionState;
	readonly followsLiveExecution: boolean;
	private contentBox: Box;
	private contentText: Text;
	private selfRenderContainer: Container;
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private rendererState: any = {};
	private imageComponents: Image[] = [];
	private imageSpacers: Spacer[] = [];
	private toolName: string;
	private toolCallId: string;
	private deferResultUntilExpanded: boolean;
	private transformResult?: (result: ToolExecutionResult) => ToolExecutionResult;
	private displayDirty = false;
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private toolDefinition?: ToolDefinition<any, any>;
	private builtInToolDefinition?: ToolDefinition<any, any>;
	private ui: TUI;
	private cwd: string;
	private materializedResult?: ToolExecutionResult;
	/** Null reserves an index while conversion is pending; a value is ready for display. */
	private convertedImages: Map<number, { data: string; mimeType: string } | null> = new Map();
	private hideComponent = false;
	private questionView?: Component;
	private questionText?: Text;
	private questionRevision = 0;

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolDefinition<any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.followsLiveExecution = options.executionState !== undefined;
		this.executionState = options.executionState ?? new ToolExecutionState(toolName, args, options);
		this.executionState.attach(this);
		this.deferResultUntilExpanded = options.deferResultUntilExpanded ?? false;
		this.transformResult = options.transformResult;
		this.toolDefinition = toolDefinition;
		this.builtInToolDefinition = getBuiltInToolDefinitions(cwd)[toolName as ToolName];
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? DEFAULT_IMAGE_WIDTH_CELLS;
		this.ui = ui;
		this.cwd = cwd;

		this.addChild(new Spacer(1));

		// Always create all shell variants. contentBox is used for default renderer-based composition.
		// selfRenderContainer is used when the tool renders its own framing.
		// contentText is reserved for generic fallback rendering when no tool definition exists.
		this.contentBox = new Box(1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.contentText = new Text("", 1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.selfRenderContainer = new Container();

		if (this.hasRendererDefinition()) {
			this.addChild(this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox);
		} else {
			this.addChild(this.contentText);
		}

		this.updateDisplay();
	}

	private getCallRenderer(): ToolDefinition<any, any>["renderCall"] | undefined {
		if (!this.builtInToolDefinition) {
			return this.toolDefinition?.renderCall;
		}
		if (!this.toolDefinition) {
			return this.builtInToolDefinition.renderCall;
		}
		return this.toolDefinition.renderCall ?? this.builtInToolDefinition.renderCall;
	}

	private getResultRenderer(): ToolDefinition<any, any>["renderResult"] | undefined {
		if (!this.builtInToolDefinition) {
			return this.toolDefinition?.renderResult;
		}
		if (!this.toolDefinition) {
			return this.builtInToolDefinition.renderResult;
		}
		return this.toolDefinition.renderResult ?? this.builtInToolDefinition.renderResult;
	}

	private hasRendererDefinition(): boolean {
		return this.builtInToolDefinition !== undefined || this.toolDefinition !== undefined;
	}

	private getRenderShell(): "default" | "self" {
		if (!this.builtInToolDefinition) {
			return this.toolDefinition?.renderShell ?? "default";
		}
		if (!this.toolDefinition) {
			return this.builtInToolDefinition.renderShell ?? "default";
		}
		return this.toolDefinition.renderShell ?? this.builtInToolDefinition.renderShell ?? "default";
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.executionState.args,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionState.executionStarted,
			argsComplete: this.executionState.argsComplete,
			isPartial: this.executionState.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.executionState.result?.isError ?? false,
			repair: this.executionState.repair,
		};
	}

	private humanizeToolName(name: string): string {
		const words = name
			.replace(/[_-]+/g, " ")
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		if (words.length === 0) return name;
		return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
	}

	getDisplayLabel(): string {
		const label = (this.toolDefinition?.label ?? this.builtInToolDefinition?.label)?.trim();
		if (this.builtInToolDefinition) return label || this.humanizeToolName(this.toolName);
		if (!label || label === this.toolName) return this.humanizeToolName(this.toolName);
		return label;
	}

	private titleBadgeStatus(): "pending" | "running" | "success" | "error" | "muted" {
		if (this.isToolError()) return "error";
		if (this.executionState.isPartial) return this.executionState.executionStarted ? "running" : "pending";
		const outcome = this.executionState.receiptOutcome;
		return outcome === "running" || outcome === "success" ? outcome : "muted";
	}

	private createCallFallback(): Component {
		return titleBadge(theme, {
			label: this.getDisplayLabel(),
			status: this.titleBadgeStatus(),
		});
	}

	private createRepairMarker(): Component | undefined {
		return this.executionState.repair?.repaired
			? new Text(theme.fg("dim", interfaceText().conversation.repairedArguments), 0, 0)
			: undefined;
	}

	private createResultFallback(result: ToolExecutionResult): Component | undefined {
		const output = this.getTextOutput(result);
		if (!output) {
			return undefined;
		}
		// The fallback also serves results whose custom renderer threw; without a
		// display bound, a renderer bug degrades into dumping the full payload.
		const truncation = truncateHead(output);
		if (!truncation.truncated) {
			return new Text(theme.fg("toolOutput", output), 0, 0);
		}
		const note = theme.fg("dim", interfaceText().conversation.outputTruncatedForDisplay(truncation.outputLines));
		return new Text(`${theme.fg("toolOutput", truncation.content)}\n${note}`, 0, 0);
	}

	private createCollapsedResultHint(result: ToolExecutionResult): Component | undefined {
		if (this.executionState.mustDeferResultPayload(result)) {
			return new Text(formatCollapsedToolOutputHint(theme), 0, 0);
		}
		const resultPreview = this.createRenderedResult(result, false);
		return resultPreview ? new CollapsedToolResultHintComponent(resultPreview) : undefined;
	}

	private createRenderedResult(result: ToolExecutionResult, expanded: boolean): Component | undefined {
		const resultRenderer = this.getResultRenderer();
		if (!resultRenderer || this.executionState.result?.[DISPLAY_NOTICE]) return this.createResultFallback(result);

		try {
			const component = resultRenderer(
				{ content: result.content as (TextContent | ImageContent)[], details: result.details },
				{ expanded, isPartial: this.executionState.isPartial },
				theme,
				this.getRenderContext(this.resultRendererComponent),
			);
			this.resultRendererComponent = component;
			return component;
		} catch {
			this.resultRendererComponent = undefined;
			return this.createResultFallback(result);
		}
	}

	updateArgs(args: unknown, repair?: ToolCallRepairInfo): void {
		this.executionState.updateArgs(args, repair);
	}

	/**
	 * Collapsed historical calls skip formatting altogether, but the derived orchestration/question
	 * text still has to be dropped and its revision bumped: `ConversationWindow` and the transcript
	 * caches key on {@link actionRevision}, so a silent state change would serve stale rows.
	 */
	private deferDisplay(): void {
		this.displayDirty = true;
		this.questionText = undefined;
		this.questionRevision++;
	}

	/** Revision of the lazily derived presentation text; part of an `ActionTranscriptComponent`'s cache key. */
	get actionRevision(): number {
		return this.questionRevision;
	}

	markExecutionStarted(repair?: ToolCallRepairInfo): void {
		this.executionState.markExecutionStarted(repair);
	}

	setArgsComplete(): void {
		this.executionState.setArgsComplete();
	}

	updateResult(
		result: ToolExecutionResult,
		isPartial = false,
		call?: { args: unknown; repair?: ToolCallRepairInfo },
	): void {
		this.executionState.updateResult(result, isPartial, call);
	}

	refreshExecutionView(options?: { result?: boolean; repaint?: boolean; immediate?: boolean }): void {
		if (options?.result) {
			this.materializedResult = undefined;
			this.resetImageConversions();
		}
		if (!options?.immediate && !this.expanded && this.deferResultUntilExpanded) this.deferDisplay();
		else this.updateDisplay();
		if (options?.result && this.shouldMaterializeResult()) this.maybeConvertImagesForKitty();
		if (options?.repaint) this.ui.requestRender();
	}

	private shouldMaterializeResult(): boolean {
		return this.executionState.result !== undefined && this.expanded;
	}

	private getMaterializedResult(): ToolExecutionResult | undefined {
		if (!this.shouldMaterializeResult() || !this.executionState.result) return undefined;
		if (!this.materializedResult) {
			const base = this.deferResultUntilExpanded
				? {
						content: this.executionState.result.content,
						isError: this.executionState.result.isError,
						details: this.executionState.result.details,
					}
				: this.executionState.result;
			this.materializedResult = this.transformResult ? this.transformResult(base) : base;
		}
		return this.materializedResult;
	}

	private maybeConvertImagesForKitty(): void {
		const result = this.getMaterializedResult();
		if (!result) return;
		const caps = getCapabilities();
		if (caps.images !== "kitty") return;
		const conversions = this.convertedImages;

		const imageBlocks = result.content.filter((c) => c.type === "image");
		for (let i = 0; i < imageBlocks.length; i++) {
			const img = imageBlocks[i];
			if (!img.data || !img.mimeType) continue;
			if (img.mimeType === "image/png") continue;
			if (this.convertedImages.has(i)) continue;

			const index = i;
			conversions.set(index, null);
			convertToPng(img.data, img.mimeType).then((converted) => {
				if (this.convertedImages !== conversions || this.getMaterializedResult() !== result) return;
				if (!converted) {
					conversions.delete(index);
					return;
				}
				conversions.set(index, converted);
				this.updateDisplay();
				this.ui.requestRender();
			});
		}
	}

	private resetImageConversions(): void {
		// Release cached pixels and fence pending callbacks, even when a tool reuses its result object.
		this.convertedImages.clear();
		this.convertedImages = new Map();
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		if (!expanded) {
			this.resultRendererComponent = undefined;
			this.materializedResult = undefined;
			this.resetImageConversions();
		}
		this.displayDirty = false;
		this.updateDisplay();
		if (expanded) this.maybeConvertImagesForKitty();
	}

	setShowImages(show: boolean): void {
		if (this.showImages === show) return;
		this.showImages = show;
		this.refreshExecutionView();
	}

	setImageWidthCells(width: number): void {
		const next = clampImageWidthCells(width);
		if (this.imageWidthCells === next) return;
		this.imageWidthCells = next;
		this.refreshExecutionView();
	}

	getBackgroundColor(): ThemeBg {
		const status = this.titleBadgeStatus();
		if (status === "error") return "toolErrorBg";
		if (status === "success") return "toolSuccessBg";
		return status === "muted" ? "workbenchSurface" : "toolPendingBg";
	}

	isToolPartial(): boolean {
		return this.executionState.isPartial;
	}

	isToolError(): boolean {
		return this.executionState.result?.isError === true || this.executionState.receiptOutcome === "error";
	}

	/** Requested once at the live terminal event, never while replaying retained tool history. */
	getWorkbenchPreview(by?: PreviewAttribution, cwd?: string): Component | undefined {
		return this.executionState.getWorkbenchPreview(by, cwd);
	}

	getConversationComponent(): Component | undefined {
		if (this.toolName !== "ask_question" && !ORCHESTRATION_TOOLS.has(this.toolName)) return undefined;
		const action = this;
		this.questionView ??= {
			get renderRevision() {
				return action.questionRevision;
			},
			render(width) {
				if (!action.questionText) {
					const { args, result, isPartial } = action.executionState;
					if (result?.[DISPLAY_NOTICE]) return [];
					const text =
						action.toolName === "ask_question"
							? questionConversationText(args, result, isPartial)?.slice(0, 16_384)
							: orchestrationConversationText(action.toolName, args, result, isPartial);
					if (!text) return [];
					action.questionText = new Text(text, 1, 0);
				}
				return action.questionText.render(width);
			},
			invalidate() {
				action.questionText = undefined;
				action.questionRevision++;
			},
		};
		return this.questionView;
	}

	override invalidate(): void {
		super.invalidate();
		this.refreshExecutionView();
	}

	override render(width: number): string[] {
		if (this.displayDirty) {
			this.displayDirty = false;
			this.updateDisplay();
		}
		if (this.hideComponent) {
			return [];
		}
		const lines = super.render(width);
		return lines.every((line) => line.trim().length === 0) ? [] : lines;
	}

	private updateDisplay(): void {
		this.questionText = undefined;
		this.questionRevision++;
		const bgFn = (text: string) => theme.bg(this.getBackgroundColor(), text);
		const materializedResult = this.getMaterializedResult();

		let hasContent = false;
		this.hideComponent = false;
		if (this.hasRendererDefinition()) {
			const renderContainer = this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox;
			if (renderContainer instanceof Box) {
				renderContainer.setBgFn(bgFn);
			}
			renderContainer.clear();

			const callRenderer = this.getCallRenderer();
			if (!callRenderer) {
				renderContainer.addChild(this.createCallFallback());
				hasContent = true;
			} else {
				try {
					const component = callRenderer(
						this.executionState.args,
						theme,
						this.getRenderContext(this.callRendererComponent),
					);
					this.callRendererComponent = component;
					renderContainer.addChild(component);
					hasContent = true;
				} catch {
					this.callRendererComponent = undefined;
					renderContainer.addChild(this.createCallFallback());
					hasContent = true;
				}
			}

			const repairMarker = this.createRepairMarker();
			if (repairMarker) {
				renderContainer.addChild(repairMarker);
				hasContent = true;
			}

			if (this.executionState.result && !this.expanded) {
				const collapsedResultHint = this.createCollapsedResultHint(this.executionState.result);
				if (collapsedResultHint) {
					renderContainer.addChild(collapsedResultHint);
					hasContent = true;
				}
			}

			if (materializedResult) {
				const component = this.createRenderedResult(materializedResult, this.expanded);
				if (component) {
					renderContainer.addChild(component);
					hasContent = true;
				}
			}
			if (this.executionState.timing.hasStarted()) {
				renderContainer.addChild(this.executionState.timing);
				hasContent = true;
			}
		} else {
			this.contentText.setCustomBgFn(bgFn);
			this.contentText.setText(this.formatToolExecution(materializedResult));
			hasContent = true;
		}

		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		if (materializedResult) {
			const imageBlocks = materializedResult.content.filter((c) => c.type === "image");
			const caps = getCapabilities();
			for (let i = 0; i < imageBlocks.length; i++) {
				const img = imageBlocks[i];
				if (caps.images && this.showImages && img.data && img.mimeType) {
					const converted = this.convertedImages.get(i);
					const imageData = converted?.data ?? img.data;
					const imageMimeType = converted?.mimeType ?? img.mimeType;
					if (caps.images === "kitty" && imageMimeType !== "image/png") continue;

					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.imageSpacers.push(spacer);
					const imageComponent = new Image(
						imageData,
						imageMimeType,
						{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
						{ maxWidthCells: this.imageWidthCells },
					);
					this.imageComponents.push(imageComponent);
					this.addChild(imageComponent);
				}
			}
		}

		if (this.hasRendererDefinition() && !hasContent && this.imageComponents.length === 0) {
			this.hideComponent = true;
		}
	}

	private getTextOutput(result: ToolExecutionResult): string {
		return toolFailureText(result.details) ?? getRenderedTextOutput(result, this.showImages);
	}

	private formatToolExecution(result: ToolExecutionResult | undefined): string {
		const words = interfaceText().conversation;
		let text = renderTitleBadge(theme, {
			label: this.getDisplayLabel(),
			status: this.titleBadgeStatus(),
		});
		if (this.executionState.repair?.repaired) {
			text += `\n${theme.fg("dim", words.repairedArguments)}`;
		}
		const content = JSON.stringify(this.executionState.args, null, 2);
		if (content) {
			text += `\n\n${content}`;
		}
		if (
			this.executionState.result &&
			!this.expanded &&
			(this.executionState.mustDeferResultPayload(this.executionState.result) ||
				this.getTextOutput(this.executionState.result).trim().length > 0)
		) {
			text += formatCollapsedToolOutputHint(theme);
		}
		const output = result ? this.getTextOutput(result) : "";
		if (output) {
			// Same display bound as createResultFallback: unknown tools must not
			// dump arbitrarily large payloads into the scrollback.
			const truncation = truncateHead(output);
			if (truncation.truncated) {
				text += `\n${truncation.content}\n${theme.fg("dim", words.outputTruncatedForDisplay(truncation.outputLines))}`;
			} else {
				text += `\n${output}`;
			}
		}
		const timing = this.executionState.timing.getText();
		if (timing) text += `\n${theme.fg("muted", timing)}`;
		return text;
	}
}
