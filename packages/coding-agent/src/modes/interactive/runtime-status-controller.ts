import type { AssistantMessage } from "@caupulican/pi-ai";
import { type Container, Loader, type LoaderIndicatorOptions, type TUI } from "@caupulican/pi-tui";
import { interfaceText } from "../../core/language/interface-text.ts";
import { latestAssistantCommentaryLabel } from "../../kernel/message-phase.ts";
import type { SessionWorkState } from "../../kernel/session-work-state.ts";
import { theme } from "../../presentation/theme-model.ts";
import type { ActivityLaneComponent } from "./components/activity-lane.ts";
import { applyRuntimeStatusLabel, resolveHiddenThinkingStatus } from "./runtime-status.ts";

export interface RuntimeStatusControllerHost {
	readonly ui: TUI;
	readonly statusContainer: Container;
	readonly activityLane: ActivityLaneComponent | undefined;
	readonly hasHumanAudience: boolean;
	isStreaming(): boolean;
	isThinkingHidden(): boolean;
}

/** Owns the human-facing turn indicator and its loader/activity-lane lifecycle. */
export class RuntimeStatusController {
	private readonly host: RuntimeStatusControllerHost;
	private activeLoader: Loader | undefined;
	private workingMessage: string | undefined;
	private workingVisible: boolean;
	private workingIndicatorOptions: LoaderIndicatorOptions | undefined;
	private hiddenThinkingLabelOverride: string | undefined;
	private runtimeStatusLabel: string | undefined;
	private nudging = false;

	/** What the turn indicator says while the harness works and says nothing more precise. */
	private get defaultWorkingMessage(): string {
		return interfaceText().frame.working.workingMessage;
	}

	/** What the turn indicator says while the model thinks with its thinking block hidden. */
	private get defaultHiddenThinkingLabel(): string {
		return interfaceText().frame.working.thinkingMessage;
	}

	/** The label in force: the caller's own, or the one this language writes for a hidden thinking block. */
	private get hiddenThinkingLabel(): string {
		return this.hiddenThinkingLabelOverride ?? this.defaultHiddenThinkingLabel;
	}

	constructor(host: RuntimeStatusControllerHost) {
		this.host = host;
		this.workingVisible = host.hasHumanAudience;
	}

	get loadingAnimation(): Loader | undefined {
		return this.activeLoader;
	}

	set loadingAnimation(value: Loader | undefined) {
		this.activeLoader = value;
	}

	get isWorkingVisible(): boolean {
		return this.workingVisible;
	}

	set isWorkingVisible(value: boolean) {
		this.workingVisible = value;
	}

	get indicatorOptions(): LoaderIndicatorOptions | undefined {
		return this.workingIndicatorOptions;
	}

	set indicatorOptions(value: LoaderIndicatorOptions | undefined) {
		this.workingIndicatorOptions = value;
	}

	getWorkingLoaderMessage(): string {
		if (this.nudging) return interfaceText().frame.activity.nudging;
		return this.workingMessage ?? this.defaultWorkingMessage;
	}

	/** Sample the execution phase at foreground boundaries, never on a provider delta. */
	syncForegroundActivity(activity: SessionWorkState, atAgentStart = false): void {
		const wasNudging = this.nudging;
		this.nudging = activity.phase === "proactive_nudge";
		const lane = this.host.activityLane;
		lane?.setParentVisible(this.workingVisible && !this.workingIndicatorOptions);
		lane?.syncForegroundActivity(
			{ ...activity, sessionId: activity.sessionId ?? "unknown" },
			this.nudging ? this.getWorkingLoaderMessage() : undefined,
		);
		if (!activity.foregroundBusy) {
			this.runtimeStatusLabel = undefined;
			if (this.activeLoader) this.stopWorkingLoader();
			return;
		}
		if (atAgentStart || wasNudging !== this.nudging) {
			this.runtimeStatusLabel = undefined;
			if (activity.phase !== "retrying" && activity.phase !== "compacting") this.updateRuntimeStatus();
		}
		this.mountWorkingLoader();
	}

	restoreWorkingLoaderMessage(): void {
		this.activeLoader?.setMessage(this.getWorkingLoaderMessage());
	}

	mountWorkingLoader(): void {
		if (this.activeLoader || !this.workingVisible || !this.workingIndicatorOptions) return;
		this.activeLoader = new Loader(
			this.host.ui,
			(spinner) => theme.fg("accent", spinner),
			(text) => theme.fg("muted", text),
			this.runtimeStatusLabel ?? this.getWorkingLoaderMessage(),
			this.workingIndicatorOptions,
		);
		this.host.statusContainer.addChild(this.activeLoader);
	}

	clearWorkingLoader(): void {
		this.activeLoader?.stop();
		this.activeLoader = undefined;
		this.host.statusContainer.clear();
	}

	stopWorkingLoader(): void {
		this.clearWorkingLoader();
		this.runtimeStatusLabel = undefined;
		this.host.activityLane?.remove("runtime:routing");
	}

	private showTurnInLane(): void {
		this.host.activityLane?.update("runtime:turn", this.runtimeStatusLabel ?? this.getWorkingLoaderMessage());
	}

	setWorkingVisible(visible: boolean): void {
		this.host.activityLane?.setParentVisible(visible && this.host.hasHumanAudience && !this.workingIndicatorOptions);
		if (!this.host.hasHumanAudience) {
			this.workingVisible = false;
			this.stopWorkingLoader();
			return;
		}
		this.workingVisible = visible;
		if (!visible) {
			const currentRuntimeStatus = this.runtimeStatusLabel;
			this.stopWorkingLoader();
			if (this.host.isStreaming()) this.runtimeStatusLabel = currentRuntimeStatus;
			this.host.ui.requestRender();
			return;
		}
		if (this.host.isStreaming() && !this.activeLoader) {
			if (this.workingIndicatorOptions) {
				this.host.statusContainer.clear();
				this.mountWorkingLoader();
			} else this.showTurnInLane();
		}
		this.host.ui.requestRender();
	}

	setWorkingIndicator(options?: LoaderIndicatorOptions): void {
		this.workingIndicatorOptions = options;
		this.host.activityLane?.setParentVisible(this.workingVisible && this.host.hasHumanAudience && !options);
		if (!this.host.hasHumanAudience) {
			this.stopWorkingLoader();
			return;
		}
		if (options) {
			if (this.host.isStreaming() && this.workingVisible) {
				const currentRuntimeStatus = this.runtimeStatusLabel;
				this.stopWorkingLoader();
				this.runtimeStatusLabel = currentRuntimeStatus;
				this.mountWorkingLoader();
			}
		} else {
			this.clearWorkingLoader();
			if (this.host.isStreaming() && this.workingVisible) this.showTurnInLane();
		}
		this.host.ui.requestRender();
	}

	setHiddenThinkingLabel(label?: string): void {
		this.hiddenThinkingLabelOverride = label;
	}

	updateRuntimeStatus(message?: AssistantMessage): void {
		if (!this.host.hasHumanAudience) return;
		const label =
			message && !this.nudging
				? resolveHiddenThinkingStatus(
						message,
						this.host.isThinkingHidden(),
						this.hiddenThinkingLabel,
						(!this.activeLoader && latestAssistantCommentaryLabel(message)) || this.getWorkingLoaderMessage(),
					)
				: this.getWorkingLoaderMessage();
		this.runtimeStatusLabel = applyRuntimeStatusLabel(
			{
				hasHumanAudience: this.host.hasHumanAudience,
				currentLabel: this.runtimeStatusLabel,
				loadingAnimation: this.activeLoader,
				activityLane: this.host.activityLane,
				requestRender: () => this.host.ui.requestRender(),
			},
			label,
		);
	}

	setWorkingMessage(message: string | undefined, messageInFlight: AssistantMessage | undefined): void {
		this.workingMessage = message;
		if (messageInFlight) {
			this.updateRuntimeStatus(messageInFlight);
			return;
		}
		this.restoreWorkingLoaderMessage();
		this.host.activityLane?.update("runtime:turn", this.getWorkingLoaderMessage());
	}

	resetWorkingIndicators(): void {
		this.workingMessage = undefined;
		this.workingVisible = this.host.hasHumanAudience;
		this.setWorkingIndicator();
		this.setHiddenThinkingLabel();
	}
}
