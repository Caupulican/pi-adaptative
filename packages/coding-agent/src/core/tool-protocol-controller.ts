import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectTextToolProtocolMessage } from "@caupulican/pi-ai/stream";
import {
	formatVariantEnvelope,
	generateTextToolProtocolPrimer,
	TEXT_TOOL_PROTOCOL_VARIANTS,
	type TextToolProtocolVariant,
} from "@caupulican/pi-ai/text-tool-protocol";
import { formatToolRepairStandingRule, type ToolRepairModeName } from "@caupulican/pi-ai/tool-repair-registry";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	TextToolProtocolParseEvent,
	Tool,
	Usage,
} from "@caupulican/pi-ai/types";
import type { ToolArgumentValidationTelemetryEvent } from "@caupulican/pi-ai/validation";
import { Type } from "typebox";
import type { Agent, StreamFn } from "../kernel/index.ts";
import { resolveProviderRequestAuthOptions } from "../kernel/provider-request-planner.ts";
import { getProcessWorkRun } from "../utils/work-directory.ts";
import type {
	ModelAdaptationRule,
	ModelAdaptationStore,
	ModelToolProbe,
	ModelToolProbeVerdict,
	NativeToolProbeGrade,
} from "./models/adaptation-store.ts";
import { formatModelRef } from "./models/model-identity.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import {
	MODEL_TOOL_PROTOCOL_VERSION,
	type ModelToolProtocolResolution,
	resolveModelToolProtocol,
} from "./models/model-tool-protocol.ts";
import type { ModelPerfProfile } from "./models/perf-profile.ts";
import type { RequestAuth } from "./models/request-auth.ts";
import type { Settings } from "./settings/settings-schema.ts";
import type { ToolRecoveryLoggerStats } from "./tool-recovery-logger.ts";
import { formatToolRepairHealthReport } from "./tool-repair-health.ts";
import { resolveToolRepairSettings } from "./tool-repair-settings.ts";
import { isRecordObject } from "./util/value-guards.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ToolProtocolControllerSettingsSource {
	settings: Settings;
}

const MODEL_ADAPTATION_REPAIR_THRESHOLD = 3;
const TEXT_TOOL_PROTOCOL_TRIALS_PER_VARIANT = 2;
const TEXT_TOOL_PROTOCOL_PARSE_FAILURE_THRESHOLD = 3;
const TEXT_TOOL_PROTOCOL_STEER_INTERVAL = 5;
const MAX_PARSE_FAILURE_EPISODES = 128;
const AUTO_TOOL_PROBE_FRESHNESS_MS = 15 * 60 * 1000;
const NO_CERTIFIED_TOOL_ROUTE_SYSTEM_GUIDANCE =
	"TOOL ROUTE UNAVAILABLE: No tools are available for this turn. Do not emit provider-native tool calls or text tool envelopes. Complete only with available text evidence; if execution is required, state the bounded blocker and request a working tool route or model.";
const TEXT_TOOL_PROTOCOL_ECHO_TOOL = {
	name: "echo",
	description: "Echo calibration data",
	parameters: Type.Object({ data: Type.String() }),
} satisfies Tool;
const TEXT_TOOL_PROTOCOL_TASK_EDIT_TOOL = {
	name: "edit",
	description: "Apply exact text replacements",
	parameters: Type.Object({
		path: Type.String(),
		edits: Type.Array(
			Type.Object({
				oldText: Type.String(),
				newText: Type.String(),
			}),
		),
	}),
} satisfies Tool;
const TEXT_TOOL_PROTOCOL_TASK_EDIT_ARGUMENTS = {
	path: "src/calibration fixture.ts",
	edits: [
		{
			oldText: 'const value = "before";\n',
			newText: 'const value = "after";\nconsole.log("escaped \\"quote\\"");\n',
		},
	],
};
const NATIVE_TOOL_PROBE_READ_TOOL = {
	name: "read",
	description: "Read file contents",
	parameters: Type.Object({ path: Type.String() }),
} satisfies Tool;

/** Incomplete trials are reported, never persisted as capability evidence. */
export type ToolProbeVerdict = ModelToolProbeVerdict | "inconclusive";

export interface ToolProbeResult {
	model: string;
	verdict: ToolProbeVerdict;
	variant?: TextToolProtocolVariant;
	nativeGrade?: NativeToolProbeGrade;
	diagnostic?: string;
}

export interface ToolProbeReport {
	results: ToolProbeResult[];
	table: string;
}

export interface ToolProtocolControllerDeps {
	agent: Agent;
	agentDir: string;
	settingsManager: ToolProtocolControllerSettingsSource;
	getModelRegistry(): ModelRegistry;
	adaptationStore: ModelAdaptationStore;
	isRawStreamSimple(fn: StreamFn): boolean;
	getRequiredRequestAuth(model: Model<Api>): Promise<RequestAuth>;
	addSpawnedUsage(usage: Usage, opts: { label?: string; reportId: string }): string | undefined;
	emitWarning(message: string): void;
	sendCorrectiveSteer(message: string): Promise<void>;
	findLastAssistantMessage(): AssistantMessage | undefined;
	buildToolFreeSystemPrompt(suffix: string): string;
	isDisposed(): boolean;
}

interface ToolProbeRun {
	readonly model: Model<Api>;
	readonly modelKey: string;
	readonly id: string;
	sample: number;
}

/** Owns model tool-protocol selection, probing, circuit breaking, and repair teaching. */
export class ToolProtocolController {
	private readonly repairModeSessionCounts = new Map<string, number>();
	/** Bounded, independent evidence episodes keyed by model + protocol failure class. */
	private readonly parseFailures = new Map<string, { repeats: number }>();
	private parseObservedThisTurn = false;
	private parsedTextProtocolThisTurn = false;
	private readonly parseFailureKeysThisTurn = new Set<string>();
	private correctiveSteerCount = 0;
	private readonly autoProbedModels = new Set<string>();
	private readonly activeProbes = new Map<string, ToolProbeRun>();
	/** Restore only the temporary values this no-route run still owns at completion. */
	private withheldRouteState:
		| {
				tools: Agent["state"]["tools"];
				systemPrompt: string;
				withheldTools: Agent["state"]["tools"];
				withheldPrompt?: string;
		  }
		| undefined;
	private readonly deps: ToolProtocolControllerDeps;

	constructor(deps: ToolProtocolControllerDeps) {
		this.deps = deps;
	}

	applyRepairLayerSettings(): void {
		this.deps.agent.toolArgumentTeachEnabled = this.getRepairSettings().teach;
	}

	resetTurnState(): void {
		this.parseObservedThisTurn = false;
		this.parsedTextProtocolThisTurn = false;
		this.parseFailureKeysThisTurn.clear();
	}

	getAdaptationRulesForPrompt(): ModelAdaptationRule[] {
		if (!this.getRepairSettings().teach || this.withheldRouteState) return [];
		const modelKey = this.modelKey();
		return modelKey ? this.deps.adaptationStore.get(modelKey).rules : [];
	}

	resolveModelToolProtocol(model: Model<Api>): ModelToolProtocolResolution {
		return resolveModelToolProtocol({
			model,
			settingsOverride: this.getRepairSettings().textProtocol,
			adaptation: this.deps.adaptationStore.get(formatModelRef(model)),
		});
	}

	async ensureActiveModelProtocol(): Promise<void> {
		const model = this.deps.agent.state.model;
		const resolution = this.resolveModelToolProtocol(model);
		this.deps.agent.textToolCallProtocol = resolution.protocol;
		if (resolution.reasonCode === "probe_no_working_path") {
			this.withholdToolsForNoRouteRun();
		} else {
			this.restoreWithheldTools();
		}
		if (
			resolution.reasonCode !== "probe_calibration_missing" &&
			resolution.reasonCode !== "probe_calibration_failed" &&
			resolution.reasonCode !== "probe_calibration_invalid" &&
			resolution.reasonCode !== "probe_no_working_path"
		) {
			return;
		}
		const modelKey = formatModelRef(model);
		this.deps.emitWarning(
			resolution.reasonCode === "probe_no_working_path"
				? `No certified tool-call route remains for ${modelKey}; the failed text protocol stays disabled and native support is not proven. This non-routed turn has no automatic escalation. Run /toolprobe ${modelKey} after changing provider conditions or select a model with a working tool route.`
				: resolution.reasonCode === "probe_calibration_failed"
					? `Text tool protocol calibration for ${modelKey} previously failed (variants tried: ${(resolution.variantsTried ?? []).join(", ")}); falling back to native tool calls this turn. Run /toolprobe ${modelKey} to recalibrate.`
					: `Text tool protocol for ${modelKey} has no valid calibration on record; falling back to native tool calls this turn. Run /toolprobe ${modelKey} to calibrate.`,
		);
	}

	/** Restore the normal active-tool surface after a bounded no-route run settles. */
	restoreWithheldTools(): void {
		if (!this.withheldRouteState) return;
		if (this.deps.agent.state.tools === this.withheldRouteState.withheldTools) {
			this.deps.agent.state.tools = this.withheldRouteState.tools;
		}
		if (this.deps.agent.state.systemPrompt === this.withheldRouteState.withheldPrompt) {
			this.deps.agent.state.systemPrompt = this.withheldRouteState.systemPrompt;
		}
		this.withheldRouteState = undefined;
	}

	/** Measured prefill/decode speed for a model on this host, when it has served requests here. */
	getPerfProfile(model: Model<Api>): ModelPerfProfile | undefined {
		return this.deps.adaptationStore.get(formatModelRef(model)).perf;
	}

	/** The full persisted `/toolprobe` record (status, grade, time), for calibration evidence views. */
	getToolProbe(model: Model<Api>): ModelToolProbe | undefined {
		return this.deps.adaptationStore.get(formatModelRef(model)).toolProbe;
	}

	async probeToolCalling(target?: string): Promise<ToolProbeReport> {
		const models = await this.resolveToolProbeModels(target);
		if (models.length === 0) throw new Error("No available models to probe.");
		const results: ToolProbeResult[] = [];
		for (const model of models) results.push(await this.probeToolCallingForModel(model));
		return { results, table: this.formatToolProbeReport(results) };
	}

	async probeToolCallingForModel(model: Model<Api>): Promise<ToolProbeResult> {
		const run: ToolProbeRun = { model, modelKey: formatModelRef(model), id: randomUUID(), sample: 0 };
		this.activeProbes.set(run.modelKey, run);
		try {
			return await this.runToolProbe(run);
		} finally {
			if (this.activeProbes.get(run.modelKey) === run) this.activeProbes.delete(run.modelKey);
		}
	}

	private assertCurrentProbe(run: ToolProbeRun): void {
		if (this.deps.isDisposed()) throw new Error("Tool probe session disposed.");
		if (this.activeProbes.get(run.modelKey) !== run) throw new Error("Tool probe superseded by a newer probe.");
	}

	private async runToolProbe(run: ToolProbeRun): Promise<ToolProbeResult> {
		const model = run.modelKey;
		let probedAt = new Date().toISOString();
		let nativeGrade: NativeToolProbeGrade = "absent";
		try {
			this.assertCurrentProbe(run);
			nativeGrade = await this.gradeNativeToolCallingForModel(run, "pi-native-probe");
			let diagnostic: string | undefined;
			let variant: TextToolProtocolVariant | undefined;
			if (nativeGrade !== "task") {
				diagnostic =
					nativeGrade === "echo-only"
						? "Native echo probe passed but task-scale read probe failed."
						: "Native task-scale read and echo probes did not produce provider-native tool calls.";
				variant = await this.calibrateTextToolProtocolForModel(run);
				if (variant) probedAt = new Date().toISOString();
				else diagnostic += ` Text protocol variants failed: ${TEXT_TOOL_PROTOCOL_VARIANTS.join(", ")}`;
			}
			this.assertCurrentProbe(run);
			const status = nativeGrade === "task" ? "native" : variant ? "text-protocol" : "none";
			const version = MODEL_TOOL_PROTOCOL_VERSION;
			const evidence = { nativeGrade, ...(variant && { variant }), ...(diagnostic && { diagnostic }) };
			this.deps.adaptationStore.setToolProbe(
				model,
				{ version, status, probedAt, ...evidence },
				probedAt,
				variant ? { version, status: "calibrated", variant, calibratedAt: probedAt } : undefined,
			);
			return { model, verdict: status, ...evidence };
		} catch (error) {
			return {
				model,
				verdict: "inconclusive",
				nativeGrade,
				diagnostic: error instanceof Error ? error.message : String(error),
			};
		}
	}

	handleTextProtocolParse(event: TextToolProtocolParseEvent & { failureClass?: string }): void {
		this.parseObservedThisTurn = true;
		const modelKey = formatModelRef({ provider: event.provider, id: event.model });
		if (event.status === "parsed") {
			this.parsedTextProtocolThisTurn = true;
			return;
		}
		this.maybeInjectCorrectiveSteer(event.variant);
		const signature = `${event.variant}:${event.failureClass ?? event.reason ?? "failed"}`;
		const failureKey = `${modelKey}\0${signature}`;
		this.parseFailureKeysThisTurn.add(failureKey);
		const repeats = (this.parseFailures.get(failureKey)?.repeats ?? 0) + 1;
		this.parseFailures.set(failureKey, { repeats });
		this.trimParseFailureEpisodes();
		if (repeats < TEXT_TOOL_PROTOCOL_PARSE_FAILURE_THRESHOLD) return;

		const profile = this.deps.adaptationStore.get(modelKey);
		if (profile.protocol?.version === MODEL_TOOL_PROTOCOL_VERSION && profile.protocol.status !== "failed") {
			this.deps.adaptationStore.removeProtocol(modelKey);
			this.deps.agent.textToolCallProtocol = undefined;
		}
		this.clearParseFailuresForModel(modelKey);
		const probedAt = new Date().toISOString();
		this.deps.adaptationStore.setToolProbe(
			modelKey,
			{
				version: MODEL_TOOL_PROTOCOL_VERSION,
				status: "none",
				probedAt,
				nativeGrade: profile.toolProbe?.nativeGrade,
				diagnostic: `Text protocol parsing failed ${TEXT_TOOL_PROTOCOL_PARSE_FAILURE_THRESHOLD}x within the current failure episode with signature "${signature}".`,
			},
			probedAt,
		);
		this.deps.emitWarning(
			`Text tool protocol for ${modelKey} stopped parsing after ${TEXT_TOOL_PROTOCOL_PARSE_FAILURE_THRESHOLD} failures within the current failure episode; demoted to the no-route fallback. Run /toolprobe ${modelKey} to recalibrate.`,
		);
	}

	handleValidationOutcome(event: ToolArgumentValidationTelemetryEvent): void {
		if (event.source !== "text-protocol" || event.outcome !== "bounced") return;
		const protocol = this.deps.agent.textToolCallProtocol;
		const variant = protocol === true ? "tool-tag" : protocol ? protocol.variant : undefined;
		if (!variant) return;
		const failureClass =
			[...new Set([...event.failureModes, ...(event.errorKeywords ?? [])])].sort().join("+") || "validation-failed";
		// Validation events arrive once per finalized call, after the parser reported the assistant
		// batch as parsed. Record each bounce immediately: a valid sibling must neither replace this
		// evidence nor cause outer-turn finalization to count it a second time.
		this.handleTextProtocolParse({
			provider: event.provider ?? this.deps.agent.state.model.provider,
			model: event.model ?? this.deps.agent.state.model.id,
			variant,
			status: "failed",
			callCount: 1,
			textLength: 0,
			reason: event.errorKeywords?.includes("unknown_tool") ? "unknown-tool" : "validation-failed",
			failureClass,
		});
	}

	recordParseOutcomeFromLastAssistant(): void {
		if (this.parseObservedThisTurn) {
			this.completeParseFailureEpisode();
			return;
		}
		const protocol = this.deps.agent.textToolCallProtocol;
		if (protocol === false || protocol === true || !protocol?.variant) return;
		const response = this.deps.findLastAssistantMessage();
		if (!response) return;
		const model = this.deps.agent.state.model;
		const { callCount, failure, protocolAttempted, textLength } = projectTextToolProtocolMessage(
			response,
			model,
			this.deps.agent.state.tools,
			"observation",
		);
		if (
			!protocolAttempted &&
			!response.content.some((block) => block.type === "text" && this.looksLikeTextProtocolAttempt(block.text))
		)
			return;
		this.handleTextProtocolParse({
			provider: model.provider,
			model: model.id,
			variant: protocol.variant,
			status: callCount > 0 ? "parsed" : "failed",
			reason: failure,
			callCount,
			textLength,
		});
		this.completeParseFailureEpisode();
	}

	tagAdaptationRuleTeaching(event: ToolArgumentValidationTelemetryEvent): ToolArgumentValidationTelemetryEvent {
		if (!this.getRepairSettings().teach || event.taught !== "none") return event;
		const modelKey = this.modelKey(event);
		if (!modelKey) return event;
		try {
			const rules = this.deps.adaptationStore.get(modelKey).rules;
			const modes = new Set([...event.failureModes, ...event.repairsApplied]);
			if (rules.some((rule) => modes.has(rule.mode as ToolRepairModeName))) return { ...event, taught: "rule" };
		} catch {
			// Best-effort telemetry tagging.
		}
		return event;
	}

	handleAdaptationTelemetry(event: ToolArgumentValidationTelemetryEvent): void {
		if (!this.getRepairSettings().teach || (event.outcome !== "repaired" && event.outcome !== "bounced")) return;
		const modelKey = this.modelKey(event);
		if (!modelKey) return;
		try {
			const modes =
				event.outcome === "repaired" ? event.repairsApplied : event.failureModes.filter((mode) => mode !== "other");
			for (const mode of [...new Set(modes)]) {
				const profile = this.deps.adaptationStore.get(modelKey);
				const stats = profile.teachStats[mode] ?? { taught: 0, recurrenceBefore: 0, recurrenceAfter: 0 };
				if (profile.rules.some((rule) => rule.mode === mode)) {
					this.deps.adaptationStore.markRuleFired(modelKey, mode);
					this.deps.adaptationStore.setTeachStats(modelKey, mode, {
						...stats,
						recurrenceAfter: stats.recurrenceAfter + 1,
					});
					continue;
				}

				const recurrenceBefore = stats.recurrenceBefore + 1;
				this.deps.adaptationStore.setTeachStats(modelKey, mode, { ...stats, recurrenceBefore });
				const sessionCount = this.repairSessionCount(modelKey, mode);
				if (
					sessionCount >= MODEL_ADAPTATION_REPAIR_THRESHOLD ||
					recurrenceBefore >= MODEL_ADAPTATION_REPAIR_THRESHOLD
				) {
					this.deps.adaptationStore.addRule(modelKey, { mode, text: formatToolRepairStandingRule(mode) });
					this.deps.adaptationStore.setTeachStats(modelKey, mode, {
						...stats,
						taught: stats.taught + 1,
						recurrenceBefore,
					});
				}
			}
		} catch {
			// Best-effort adaptation persistence.
		}
	}

	maybeAutoProbe(model: Model<Api>): void {
		const modelKey = formatModelRef(model);
		if (this.autoProbedModels.has(modelKey) || this.hasFreshToolProbeVerdict(modelKey)) return;
		this.autoProbedModels.add(modelKey);
		void this.probeToolCallingForModel(model)
			.then((result) => {
				if (this.deps.isDisposed()) return;
				const detail =
					result.verdict === "text-protocol"
						? ` (variant ${result.variant}); it will use the text tool protocol starting next turn`
						: result.verdict === "none"
							? " — no working tool-call path was found; run /toolprobe for details"
							: result.verdict === "inconclusive"
								? ` — probe incomplete; prior routing evidence retained (${result.diagnostic ?? "no complete result"})`
								: "; native tool calls stay in use";
				this.deps.emitWarning(
					`Auto-probed ${modelKey} after repeated native tool-call validation failures: verdict "${result.verdict}"${detail}.`,
				);
			})
			.catch((error) => {
				if (this.deps.isDisposed()) return;
				this.deps.emitWarning(
					`Auto-probe for ${modelKey} (triggered by repeated tool-call validation failures) did not complete: ${error instanceof Error ? error.message : String(error)}.`,
				);
			});
	}

	formatRepairHealth(stats?: ToolRecoveryLoggerStats): string {
		return formatToolRepairHealthReport(this.deps.adaptationStore, new Date(), stats);
	}

	removeRepairRule(model: string, mode: string): boolean {
		return this.deps.adaptationStore.removeRule(model, mode);
	}

	resetProtocolCalibration(model: string): boolean {
		const removed = this.deps.adaptationStore.removeProtocol(model);
		this.clearParseFailuresForModel(model);
		return removed;
	}

	getRepairSettings() {
		return resolveToolRepairSettings(this.deps.settingsManager.settings);
	}

	private modelKey(event?: ToolArgumentValidationTelemetryEvent): string | undefined {
		if (event?.provider && event.model) return formatModelRef({ provider: event.provider, id: event.model });
		const model = this.deps.agent.state.model;
		return model ? formatModelRef(model) : undefined;
	}

	/** All samples use the same provider request, usage accounting and completion fence. */
	private async probeCall(
		run: ToolProbeRun,
		tool: Tool,
		instruction: string,
		kind: string,
		variant?: TextToolProtocolVariant,
	) {
		this.assertCurrentProbe(run);
		const base = variant
			? generateTextToolProtocolPrimer([tool], { variant })
			: (this.deps.agent.state.systemPrompt ?? "").trim();
		const context: Context = {
			systemPrompt: base ? `${base}\n\n${instruction}` : instruction,
			messages: [{ role: "user", content: [{ type: "text", text: instruction }], timestamp: Date.now() }],
			...(!variant && { tools: [tool] }),
		};
		const auth = await resolveProviderRequestAuthOptions({
			model: run.model,
			getApiKey: this.deps.agent.getApiKey,
			resolveProviderRequestAuth:
				this.deps.agent.resolveProviderRequestAuth ??
				(this.deps.isRawStreamSimple(this.deps.agent.streamFn)
					? (model) => this.deps.getRequiredRequestAuth(model)
					: undefined),
		});
		this.assertCurrentProbe(run);
		auth.requestGuard?.(auth.model, undefined);
		const stream = await this.deps.agent.streamFn(auth.model, context, {
			textToolCallProtocol: false,
			maxRetries: 0,
			temperature: 0,
			maxTokens: tool === TEXT_TOOL_PROTOCOL_ECHO_TOOL ? 256 : 768,
			...auth,
		});
		const reportId = `tool-probe:${run.modelKey}:${kind}:${run.id}:${run.sample++}`;
		const message = await stream.result();
		const usage = message.usage;
		if (usage && (usage.cost.total > 0 || usage.totalTokens > 0)) {
			this.deps.addSpawnedUsage(usage, { label: variant ? "text-protocol-calibration" : "tool-probe", reportId });
		}
		this.assertCurrentProbe(run);
		// A transport failure, cancellation, or truncated response proves neither tool support nor
		// its absence. Charge reported usage, then stop this probe before inspecting partial content.
		if (message.stopReason !== "stop" && message.stopReason !== "toolUse") {
			throw new Error(
				`Tool probe incomplete (${message.stopReason})${message.errorMessage ? `: ${message.errorMessage}` : ""}`,
			);
		}
		const projection = variant ? projectTextToolProtocolMessage(message, run.model, [tool], reportId) : undefined;
		if (projection && projection.callCount === 0) return [];
		return (projection?.message ?? message).content
			.filter((block) => block.type === "toolCall")
			.filter(
				(call) =>
					call.name === tool.name &&
					isRecordObject(call.arguments) &&
					(call.source === "text-protocol") === Boolean(variant),
			);
	}

	private async gradeNativeToolCallingForModel(run: ToolProbeRun, token: string): Promise<NativeToolProbeGrade> {
		const path = join(
			getProcessWorkRun(this.deps.agentDir, "probes", "native-tools").path,
			`pi-native-probe-${run.id}.txt`,
		);
		writeFileSync(path, token, "utf-8");
		try {
			const reads = await this.probeCall(
				run,
				NATIVE_TOOL_PROBE_READ_TOOL,
				`Native tool-call capability probe: task-scale read. Provider-native call only: read once, path exactly "${path}".`,
				"read-task",
			);
			if (reads.some((call) => call.arguments.path === path)) return "task";
			const echoes = await this.probeCall(
				run,
				TEXT_TOOL_PROTOCOL_ECHO_TOOL,
				`Native tool-call capability probe: echo-only. Provider-native call only: echo, data exactly "${token}".`,
				"echo",
			);
			return echoes.some((call) => call.arguments.data === token) ? "echo-only" : "absent";
		} finally {
			rmSync(path, { force: true });
		}
	}

	private async calibrateTextToolProtocolForModel(run: ToolProbeRun): Promise<TextToolProtocolVariant | undefined> {
		const edit = TEXT_TOOL_PROTOCOL_TASK_EDIT_TOOL;
		const echo = TEXT_TOOL_PROTOCOL_ECHO_TOOL;
		const editJson = JSON.stringify(TEXT_TOOL_PROTOCOL_TASK_EDIT_ARGUMENTS);
		variants: for (const variant of TEXT_TOOL_PROTOCOL_VARIANTS) {
			const editEnvelope = formatVariantEnvelope(variant, edit.name, editJson);
			for (let trial = 0; trial < TEXT_TOOL_PROTOCOL_TRIALS_PER_VARIANT; trial++) {
				const token = `pi-calibration-${trial + 1}`;
				const echoEnvelope = formatVariantEnvelope(variant, echo.name, JSON.stringify({ data: token }));
				const echoes = await this.probeCall(
					run,
					echo,
					`Text tool protocol calibration trial. Call echo, data exactly "${token}". Output only:\n${echoEnvelope}`,
					`text-protocol:${variant}`,
					variant,
				);
				if (!echoes.some((call) => call.arguments.data === token)) continue variants;
				const edits = await this.probeCall(
					run,
					edit,
					`Text tool protocol calibration trial: task-scale nested edit. Call edit with this exact multiline escaped payload. Output only:\n${editEnvelope}`,
					`text-protocol-task:${variant}`,
					variant,
				);
				if (!edits.some((call) => JSON.stringify(call.arguments) === editJson)) continue variants;
			}
			return variant;
		}
		return undefined;
	}

	private formatToolProbeReport(results: readonly ToolProbeResult[]): string {
		const lines = [
			"Tool probe results:",
			"Model | Verdict | Variant | Native grade | Diagnostic",
			"--- | --- | --- | --- | ---",
		];
		for (const result of results) {
			lines.push(
				[
					result.model,
					result.verdict,
					result.variant ?? "-",
					result.nativeGrade ?? "-",
					result.diagnostic ? result.diagnostic.replace(/\s+/g, " ").slice(0, 160) : "-",
				].join(" | "),
			);
		}
		return lines.join("\n");
	}

	private async resolveToolProbeModels(target?: string): Promise<Model<Api>[]> {
		const trimmed = target?.trim();
		if (!trimmed) return this.deps.getModelRegistry().getAvailable();
		const [provider, ...modelParts] = trimmed.split("/");
		const modelId = modelParts.join("/");
		if (!provider || !modelId) throw new Error("Usage: /toolprobe [provider/model]");
		const exact = this.deps.getModelRegistry().find(provider, modelId);
		if (exact) return [exact];
		const current = this.deps.agent.state.model;
		if (current?.provider === provider && current.id === modelId) return [current];
		throw new Error(`Model not found: ${trimmed}`);
	}

	private maybeInjectCorrectiveSteer(variant: TextToolProtocolVariant): void {
		this.correctiveSteerCount++;
		if (this.correctiveSteerCount !== 1 && this.correctiveSteerCount % TEXT_TOOL_PROTOCOL_STEER_INTERVAL !== 0) {
			return;
		}
		const reminder = `MANDATORY, NON-NEGOTIABLE: to call a tool, emit exactly this envelope shape: ${formatVariantEnvelope(variant, "TOOL", '{"arg":"value"}')} Only this parses. Reasoning before envelope only.`;
		this.deps.sendCorrectiveSteer(reminder).catch(() => {
			// Best-effort steer.
		});
	}

	private withholdToolsForNoRouteRun(): void {
		if (this.withheldRouteState) return;
		this.withheldRouteState = {
			tools: this.deps.agent.state.tools,
			systemPrompt: this.deps.agent.state.systemPrompt,
			withheldTools: [],
		};
		this.deps.agent.state.tools = this.withheldRouteState.withheldTools;
		// AgentState clones tool assignments; retain the installed surface, not its input array.
		this.withheldRouteState.withheldTools = this.deps.agent.state.tools;
		// prepareRun built the normal prompt before protocol resolution. Rebuild against the empty
		// surface so no tool primer, snippet, or guideline can advertise a call the provider cannot make.
		this.withheldRouteState.withheldPrompt = this.deps.buildToolFreeSystemPrompt(
			NO_CERTIFIED_TOOL_ROUTE_SYSTEM_GUIDANCE,
		);
		this.deps.agent.state.systemPrompt = this.withheldRouteState.withheldPrompt;
	}

	private completeParseFailureEpisode(): void {
		// A fully parsed turn with no bounced calls is the explicit clean boundary for every
		// in-memory episode. A parsed sibling alongside any bounce deliberately does not reset it.
		if (!this.parsedTextProtocolThisTurn || this.parseFailureKeysThisTurn.size > 0) return;
		const modelKey = this.modelKey();
		if (modelKey) this.clearParseFailuresForModel(modelKey);
	}

	private clearParseFailuresForModel(modelKey: string): void {
		const prefix = `${modelKey}\0`;
		for (const key of this.parseFailures.keys()) {
			if (key.startsWith(prefix)) this.parseFailures.delete(key);
		}
	}

	private trimParseFailureEpisodes(): void {
		while (this.parseFailures.size > MAX_PARSE_FAILURE_EPISODES) {
			const oldest = this.parseFailures.keys().next().value;
			if (!oldest) return;
			this.parseFailures.delete(oldest);
		}
	}

	private looksLikeTextProtocolAttempt(text: string): boolean {
		return /<pi:call\b|<tool_call\b|```(?:tool|tool_call)[\s\S]*"name"\s*:/i.test(text);
	}

	private repairSessionCount(modelKey: string, mode: ToolRepairModeName): number {
		const key = `${modelKey}\0${mode}`;
		const count = (this.repairModeSessionCounts.get(key) ?? 0) + 1;
		this.repairModeSessionCounts.set(key, count);
		return count;
	}

	private hasFreshToolProbeVerdict(modelKey: string): boolean {
		const probedAt = this.deps.adaptationStore.get(modelKey).toolProbe?.probedAt;
		if (!probedAt) return false;
		const age = Date.now() - new Date(probedAt).getTime();
		return Number.isFinite(age) && age >= 0 && age < AUTO_TOOL_PROBE_FRESHNESS_MS;
	}
}
