import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	type Context,
	createEmptyUsage,
	type Model,
	type UserMessage,
} from "@caupulican/pi-ai";
import { observeHistoryWork, providerMessagePrefix, responsesInputPrefix } from "@caupulican/pi-ai/history-work";
import { describe, expect, it } from "vitest";
import { convertResponsesMessages } from "../../ai/src/providers/openai-responses-shared.ts";
import {
	type PathAliasLegendEntry,
	renderPathAliasLegend,
	renderPathAliasLegendFrame,
} from "../src/core/comms/host-injection-records.ts";
import { CacheCustody, type CustodyTarget } from "../src/core/context/cache-custody.ts";
import { cacheLaneKey } from "../src/core/context/cache-observation-recorder.ts";
import { applyContextGc } from "../src/core/context/context-gc.ts";
import { captureWorkerReceiptOrigin } from "../src/core/delegation/worker-receipt-origin.ts";
import {
	type ContinuousChatAppendInput,
	normalizeContinuousChatAppend,
} from "../src/core/memory/continuous-chat-contracts.ts";
import {
	CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
	ContinuousChatIngestor,
} from "../src/core/memory/continuous-chat-ingest.ts";
import { readLiveProactiveWake } from "../src/core/memory/continuous-chat-live-entry.ts";
import {
	ContinuousChatMessageDependencies,
	MAX_RETAINED_MESSAGES,
} from "../src/core/memory/continuous-chat-message-dependencies.ts";
import {
	continuousChatRequestHistory,
	createContinuousChatPlanWrapper,
} from "../src/core/memory/continuous-chat-projection.ts";
import type { ProviderHistoryContinuation } from "../src/core/memory/continuous-chat-provider-history.ts";
import { IcmTurnCoordinator } from "../src/core/memory/continuous-chat-turn-coordinator.ts";
import { buildRequestSnapshotInput } from "../src/core/orchestration/request-snapshot-fingerprints.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { projectParentInputs } from "../src/core/parent-input-projection.ts";
import { ProviderRequestContextController } from "../src/core/provider-request-context-controller.ts";
import type { SkillPromptSection } from "../src/core/skill-header-discovery.ts";
import {
	ACTIVE_SKILL_RECORD_KIND,
	ACTIVE_SKILL_RECORD_KIND_PREFIX,
	activeSkillClearedText,
	DISCOVERED_SKILL_RECORD_KIND_PREFIX,
	discoveredSkillDigest,
	replayableActiveSkill,
} from "../src/core/util/skill-header-record.ts";
import {
	liveWorkerHandoffOf,
	recordLiveWorkerHandoff,
	recordLiveWorkerReport,
} from "../src/core/util/worker-handoff-provenance.ts";
import { BACKGROUND_TOOL_COMPLETION_TYPE } from "../src/kernel/background-tool-handoff-text.ts";
import type { AgentContext, AgentLoopConfig } from "../src/kernel/loop-config.ts";
import { advanceMessageContentRevision, immutableHistoryMessage } from "../src/kernel/message-revision.ts";
import { convertToLlm, createCustomMessage } from "../src/kernel/messages.ts";
import { estimateProviderRequestTokens } from "../src/kernel/provider-request-estimator.ts";
import { startPlannedAgentProviderRequestWithId } from "../src/kernel/provider-request-planner.ts";
import { PROACTIVE_ANGLE_CUSTOM_TYPE, parentInputMessage } from "../src/kernel/session/parent-input-ledger.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { transientRecordDigest } from "../src/kernel/transient-record-decision.ts";
import {
	HOST_REQUEST_ONLY_DETAILS,
	TRANSIENT_RECORD_SUPERSEDING_NOTE,
	transientRecordPackedDetails,
} from "../src/kernel/transient-records.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

const model: Model<Api> = {
	id: "native",
	name: "Native",
	api: "openai-responses",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function aliasLegend(entries: readonly PathAliasLegendEntry[], frame: boolean) {
	const record = {
		v: 1 as const,
		k: "path_alias_legend" as const,
		excludesLocalShell: true as const,
		entries,
		...(frame ? {} : { paused: false }),
	};
	return createCustomMessage(
		record.k,
		frame ? renderPathAliasLegendFrame(entries) : renderPathAliasLegend(record),
		false,
		{ cumulative: true, record },
		new Date(0).toISOString(),
	);
}

function fixture(certified = false) {
	const frameRecords: AgentMessage[] = [];
	const transient: AgentMessage[] = [];
	const aliases = new Map<string, string>();
	const knowledgeRanges: Array<{ start: number; count: number } | undefined> = [];
	const cache = { authority: "project", stablePrefixLineCount: 0, lines: [] };
	const view = "<chat>\n</chat>";
	const controls = {
		covered: true,
		headers: undefined as readonly SkillPromptSection[] | undefined,
		continuation: {} as ProviderHistoryContinuation,
		handoff: undefined as AgentMessage | undefined,
		handoffValid: true,
		handoffRead: undefined as ((message: AgentMessage) => boolean) | undefined,
		terminalReceipt: undefined as ((message: AgentMessage) => readonly string[] | undefined) | undefined,
		wake: undefined as ((opening: AgentMessage, manifest: AgentMessage) => string | undefined) | undefined,
		beforeObserve: () => {},
		budget: 48_000,
		knowledge: "current fact",
		totalMessages: 0,
		transform: async (messages: AgentMessage[]) =>
			certified ? messages.map((message) => immutableHistoryMessage(message)!) : messages,
		onTurnFrameRebuilt: undefined as ((reason: string, target?: CustodyTarget) => void) | undefined,
	};
	const turns = new IcmTurnCoordinator({
		started: Promise.resolve(),
		ingestor: { flush: async () => {}, settled: async () => {} },
		runtime: {
			reserveTurnBoundary: async () => ({
				view,
				viewCache: cache,
				birthView: view,
				birthViewCache: cache,
				boundaryId: 0,
				totalMessages: controls.totalMessages,
				viewRevision: 0,
				visibility: { key: "project", isCurrent: () => true },
				release() {},
			}),
		},
	});
	const source: AgentContext = { systemPrompt: "Help the owner.", messages: [], tools: [] };
	const project = createContinuousChatPlanWrapper({
		current: () => {
			const handle = turns.current();
			return handle && { handle, stateText: `time of turn ${handle.turnId}` };
		},
		proveContinuation: () => (controls.covered ? controls.continuation : undefined),
		readLiveHandoffAttempts: (message) =>
			controls.handoffValid && (controls.handoffRead?.(message) ?? controls.handoff === message)
				? ["attempt"]
				: undefined,
		readLiveTerminalReceipt: (message) => controls.terminalReceipt?.(message),
		readLiveProactiveWakeId: (opening, manifest) => controls.wake?.(opening, manifest),
		allowsHistoryTokens: (_model, tokens) => tokens <= controls.budget,
		onTurnFrameRebuilt: (reason, target) => controls.onTurnFrameRebuilt?.(reason, target),
	});
	const headerPlanner = new ProviderRequestContextController({
		skillDiscovery: { previewSkillHeaders: () => controls.headers ?? [], restoreSkillHeaders() {} },
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	const config: AgentLoopConfig = {
		model,
		convertToLlm,
		providerAccountKey: "first",
		providerMessageProjectionOwner: certified ? {} : undefined,
		onProviderRequestSnapshot: (snapshot) => {
			knowledgeRanges.push(snapshot.requestOnlyMessageRange);
		},
		planContext: project(async ({ messages, sentPrefixCount, wire }, signal) => {
			const planned = controls.headers && (await headerPlanner.plan(messages, sentPrefixCount, signal, wire));
			return {
				...planned,
				messages: await controls.transform(planned?.messages ?? messages),
				carriedRecords: frameRecords.slice(),
				verifyPathAliases: (entries) => entries.every(({ id, path }) => aliases.get(id) === path),
				transientMessages: [
					...(planned?.transientMessages ?? []),
					...transient,
					createCustomMessage(
						"knowledge_context",
						controls.knowledge,
						false,
						HOST_REQUEST_ONLY_DETAILS,
						new Date(0).toISOString(),
					),
				],
			};
		}),
	};
	const wires: Context[] = [];
	const inputs: ReturnType<typeof convertResponsesMessages>[] = [];
	async function begin(text: string | AgentMessage) {
		const previous = turns.current();
		if (previous) turns.end(previous);
		const handle = await turns.begin();
		const user: AgentMessage =
			typeof text === "string" ? { role: "user", content: text, timestamp: handle.turnId } : text;
		source.messages.push(user);
		handle.markStart(user);
		return handle;
	}
	async function send(
		content: AssistantMessage["content"] = [{ type: "text", text: "Done." }],
		failure?: { reason: "error" | "aborted"; persist: boolean },
	) {
		const started = await startPlannedAgentProviderRequestWithId(source, config, undefined, (_model, context) => {
			wires.push(context);
			if (certified) {
				inputs.push(
					convertResponsesMessages(model, context, new Set([model.provider]), { reuseAcceptedPrefix: true }),
				);
			}
			const stream = new AssistantMessageEventStream();
			const stopReason = content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				responseId: `response-${wires.length}`,
				content,
				stopReason: failure?.reason ?? stopReason,
				timestamp: wires.length,
				usage: createEmptyUsage(),
			};
			if (failure) stream.push({ type: "error", reason: failure.reason, error: message });
			else stream.push({ type: "done", reason: stopReason, message });
			return stream;
		});
		const provider = await started.stream.result();
		const final = { ...provider, streamEndAt: 42 };
		controls.beforeObserve();
		started.observeAssistant?.(provider, final);
		if (!failure || failure.persist) source.messages.push(final);
		return provider;
	}
	return {
		begin,
		send,
		config,
		controls,
		turns,
		source,
		wires,
		inputs,
		frameRecords,
		transient,
		aliases,
		knowledgeRanges,
	};
}

describe("continuous chat at the native provider boundary", () => {
	it.each(["read", "revoked", "settlement lost", "narrowed", "wrong manifest", "other input"] as const)(
		"reuses the accepted prefix only for the live, append-only proactive turn (%s)",
		async (variant) => {
			const f = fixture(true);
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
			f.config.planContext = projectParentInputs(f.config.planContext!, manager, () => 1);
			await f.begin("Inspect the caller.");
			await f.send();
			const prefix = f.wires[0]!.messages;
			manager.appendParentInput(
				parentInputMessage(
					{ deliveryId: "nudge", payloadDigest: "a".repeat(64), origin: captureWorkerReceiptOrigin(manager) },
					{
						customType: variant === "other input" ? "background-note" : PROACTIVE_ANGLE_CUSTOM_TYPE,
						content: "Inspect the adjacent interface.",
						display: false,
					},
				),
			);
			if (variant === "narrowed")
				manager.appendMessage({ role: "user", content: "Not part of the batch.", timestamp: 4 });
			const wake = manager.beginParentInputWake()!;
			const deactivate = manager.activateParentInputWake(wake.wakeId);
			const [opening, ...tail] = manager.buildSessionContext().messages;
			const liveEntry = (message: AgentMessage) => {
				const id = manager.getMessageEntryId(message);
				return id && manager.isEntryOnDurableBranch(id) ? manager.getEntry(id) : undefined;
			};
			f.controls.wake = (first, manifest) =>
				readLiveProactiveWake(first, manifest, manager.getSessionId(), liveEntry)?.wakeId;
			if (variant === "wrong manifest") f.controls.wake = () => "b".repeat(64);
			let requestId = "";
			f.config.onProviderRequestSnapshot = (context) => {
				requestId = context.requestId;
				manager.appendRequestSnapshot(buildRequestSnapshotInput(context, manager));
				manager.recordParentInputWakeRequest(requestId, context.context.messages);
			};
			const finish = () => {
				const answer = f.source.messages.at(-1);
				if (answer?.role !== "assistant") throw new Error("Missing nudge response");
				const id = manager.appendMessage(answer);
				manager.appendProviderRequestTerminal(requestId, "completed", id);
				return id;
			};
			await f.begin(opening!);
			f.source.messages.push(...tail);
			if (variant === "read") {
				await f.send([{ type: "toolCall", id: "inspect", name: "read", arguments: {} }]);
				const answer = finish();
				manager.appendForegroundToolStart(requestId, answer, "inspect", "read");
				const result: AgentMessage = {
					role: "toolResult",
					toolName: "read",
					toolCallId: "inspect",
					isError: false,
					content: [{ type: "text", text: "A sibling calls this interface." }],
					timestamp: 5,
				};
				f.source.messages.push(result);
				manager.appendForegroundToolTerminal(requestId, answer, "inspect", "read", "success", {
					resultMessageEntryId: manager.appendMessage(result),
				});
			}
			await f.send();
			const terminalId = finish();
			deactivate();
			manager.settleParentInputWake(wake.wakeId);
			const retained = variant === "read" || variant === "revoked" || variant === "settlement lost";
			for (const { messages } of f.wires.slice(1)) {
				const text = JSON.stringify(messages);
				expect(text.split("Inspect the adjacent interface.")).toHaveLength(2);
				expect(text.split(wake.wakeId)).toHaveLength(2);
				expect(text).not.toContain("Not part of the batch.");
				if (retained) expect(messages.slice(0, prefix.length)).toEqual(prefix);
				else expect(text).not.toContain("Inspect the caller.");
			}
			if (!retained) return;
			const delivered = f.wires.at(-1)!.messages;
			f.config.onProviderRequestSnapshot = undefined;
			if (variant === "revoked") manager.branch(wake.inputs[0]!.entryId);
			if (variant === "settlement lost") {
				const settledId = manager.getLeafId()!;
				f.controls.continuation = {
					settledWake: { wakeId: wake.wakeId, isCurrent: () => manager.isEntryOnDurableBranch(settledId) },
				};
			}
			const result = createCustomMessage(
				"background-worker-completion",
				"Worker returned.",
				true,
				{},
				new Date(6).toISOString(),
			);
			f.controls.handoff = result;
			await f.begin(result);
			await f.send();
			const next = f.wires.at(-1)!.messages;
			if (variant === "revoked") expect(JSON.stringify(next)).not.toContain("Inspect the caller.");
			else expect(next.slice(0, delivered.length)).toEqual(delivered);
			if (variant === "settlement lost") {
				// The opening, manifest and answer survive, but their settlement no longer does.
				manager.branch(terminalId);
				f.controls.continuation = {};
				await f.begin("Continue the review.");
				await f.send();
				expect(JSON.stringify(f.wires.at(-1)!.messages)).not.toContain("Inspect the caller.");
			}
		},
	);

	it("keeps an owner prefix beyond the former token and row ceilings when it fits the active budget", async () => {
		const f = fixture(true);
		f.controls.budget = 90_000;
		await f.begin(`Inspect this evidence:\n${"data ".repeat(42_000)}`);
		const calls = Array.from({ length: 130 }, (_, index) => ({
			type: "toolCall" as const,
			name: "bash",
			id: `tool-${index}`,
			// The sanitizer removes redundant unsent successes by command, independent of call IDs.
			arguments: { command: `printf '%s' check-${index}` },
		}));
		await f.send(calls);
		for (const call of calls)
			f.source.messages.push({
				role: "toolResult",
				toolName: call.name,
				toolCallId: call.id,
				isError: false,
				content: [{ type: "text", text: "checked" }],
				timestamp: 10,
			});
		await f.send();
		const priorRequest = f.wires.at(-1)!;
		const previous = priorRequest.messages;
		expect(previous.length).toBeGreaterThan(128);
		expect(estimateProviderRequestTokens(priorRequest, model)).toBeGreaterThan(48_000);
		await f.begin("Continue using that evidence.");
		await f.send();
		expect(f.wires.at(-1)!.messages.slice(0, previous.length)).toEqual(previous);
	});

	it.each(["current", "edited", "replayed", "revoked"] as const)(
		"checks exact background terminal custody before reusing a prefix (%s)",
		async (scenario) => {
			const f = fixture();
			await f.begin("Start a background check.");
			await f.send();
			const previous = f.wires[0]!.messages;
			const receipt = (time: number) =>
				createCustomMessage(
					BACKGROUND_TOOL_COMPLETION_TYPE,
					"The background check finished.",
					true,
					{},
					new Date(time).toISOString(),
				);
			const first = receipt(3);
			const replay = receipt(4);
			let valid = true;
			f.controls.terminalReceipt = (message) =>
				valid && (message === first || message === replay) ? ["call"] : undefined;
			if (scenario === "edited")
				f.controls.transform = async (messages) => [{ ...first, content: "Changed result." }, ...messages.slice(1)];
			await f.begin(first);
			await f.send();
			const accepted = f.wires[1]!.messages;
			if (scenario === "edited") {
				expect(JSON.stringify(accepted)).not.toContain("Start a background check.");
				return;
			}
			expect(accepted.slice(0, previous.length)).toEqual(previous);
			valid = scenario !== "revoked";
			await f.begin(scenario === "replayed" ? replay : "Summarize the check.");
			await f.send();
			const next = f.wires[2]!.messages;
			if (scenario === "current") expect(next.slice(0, accepted.length)).toEqual(accepted);
			else expect(JSON.stringify(next)).not.toContain("Start a background check.");
		},
	);

	it.each([
		{ reason: "error", persist: false, content: [], retained: true },
		{ reason: "aborted", persist: true, content: [], retained: true },
		{ reason: "error", persist: true, content: [{ type: "text", text: "Partial." }], retained: false },
	] as const)("keeps only empty, attributable failure windows ($reason, persisted=$persist)", async (scenario) => {
		const f = fixture(true);
		await f.begin("Make the first request.");
		await f.send([...scenario.content], scenario);
		const previous = f.wires.at(-1)!.messages;
		await f.begin("Continue.");
		await f.send();
		const next = f.wires.at(-1)!.messages;
		expect(providerMessagePrefix(next)?.previous === previous).toBe(scenario.retained);
		expect(next.some((row) => row.role === "assistant" && row.stopReason !== "stop")).toBe(false);
	});

	it.each([false, true])(
		"never recovers an empty terminal with an expired request suffix (persisted=%s)",
		async (persist) => {
			const f = fixture(true);
			const base = f.config.planContext!;
			let active = true;
			f.config.planContext = async (request, signal) => {
				const plan = await base(request, signal);
				if (!active) return plan;
				return {
					...plan,
					hasRequestOnlySuffix: true,
					messages: [...plan.messages, { role: "user", content: "Request-only wake.", timestamp: 21 }],
				};
			};
			await f.begin("Make the first request.");
			await f.send([], { reason: "error", persist });
			expect(JSON.stringify(f.wires[0]!.messages)).toContain("Request-only wake.");
			active = false;
			await f.begin("Continue.");
			await f.send();
			expect(providerMessagePrefix(f.wires[1]!.messages)?.count).toBe(0);
			expect(JSON.stringify(f.wires[1]!.messages)).not.toContain("Request-only wake.");
		},
	);

	it.each(["unchanged", "header changed", "cleared on wire", "revoked between turns", "authority changed"] as const)(
		"retains a learned skill header without moving its accepted wire record when %s",
		async (variant) => {
			const f = fixture(true);
			const name = "plot-review";
			const kind = `${DISCOVERED_SKILL_RECORD_KIND_PREFIX}1`;
			const text = `DISCOVERED SKILL [1] "${name}"\nGuidance for reviewing plots.`;
			const sourceId = "chart-header-source";
			const authority = (scope: string) =>
				createCustomMessage(
					"authority_context",
					`Current scope ${scope}`,
					false,
					undefined,
					new Date(0).toISOString(),
				);
			if (variant === "authority changed") f.frameRecords.push(authority("original"));
			const discovered = (section: string, order: number): SkillPromptSection => ({
				name,
				recordId: "1",
				section,
				discovery: { sourceId, order, digest: discoveredSkillDigest(section, sourceId, order) },
			});
			const countRecords = () =>
				f.source.messages.filter((row) => row.role === "custom" && row.customType === kind).length;
			f.controls.headers = [];

			await f.begin("Assess this plot.");
			await f.send([
				{ type: "toolCall", name: "skill", id: "search", arguments: { action: "search", query: "review plots" } },
			]);
			f.source.messages.push({
				role: "toolResult",
				toolName: "skill",
				toolCallId: "search",
				isError: false,
				content: [{ type: "text", text: `skill search: ${name}` }],
				timestamp: 9,
			});
			f.controls.headers = [discovered(text, 1)];
			await f.send(
				variant === "cleared on wire"
					? [
							{
								type: "toolCall",
								name: "skill",
								id: "exclude",
								arguments: { action: "exclude", name, reason: "Owner excluded it" },
							},
						]
					: undefined,
			);
			if (variant === "cleared on wire") {
				f.source.messages.push({
					role: "toolResult",
					toolName: "skill",
					toolCallId: "exclude",
					isError: false,
					content: [{ type: "text", text: "skill excluded" }],
					timestamp: 10,
				});
				f.controls.headers = [];
				await f.send();
			}
			const previous = f.wires.at(-1)!.messages;
			const previousInput = f.inputs.at(-1)!;
			if (variant === "authority changed") f.frameRecords[0] = authority("changed");
			if (variant === "revoked between turns") f.controls.headers = undefined;
			if (variant === "header changed") {
				f.controls.headers = [discovered(text.replace("reviewing plots", "checking axes"), 2)];
			}
			const recordsBefore = countRecords();
			await f.begin("Follow up on that review.");
			await f.send();
			const next = f.wires.at(-1)!.messages;
			expect(countRecords()).toBe(recordsBefore + Number(variant === "header changed"));
			if (variant === "revoked between turns" || variant === "authority changed") {
				expect(providerMessagePrefix(next)?.count).toBe(0);
				const wire = JSON.stringify(next);
				expect(wire).not.toContain("Done.");
				if (variant === "revoked between turns") expect(wire).not.toContain("Guidance for reviewing plots.");
				else {
					expect(wire).toContain("Current scope changed");
					expect(wire).not.toContain("Current scope original");
					expect(wire.indexOf("Guidance for reviewing plots.")).toBeGreaterThan(wire.indexOf("</chat>"));
				}
				return;
			}
			expect(providerMessagePrefix(next)?.previous).toBe(previous);
			expect(providerMessagePrefix(next)?.count).toBe(previous.length);
			expect(responsesInputPrefix(f.inputs.at(-1)!)?.previous).toBe(previousInput);
			expect(JSON.stringify(next).match(/Guidance for reviewing plots\./g)).toHaveLength(1);
			if (variant === "header changed") {
				expect(JSON.stringify(next).match(/Guidance for checking axes\./g)).toHaveLength(1);
			}
			if (variant === "unchanged") {
				await f.begin("Check the conclusion.");
				await f.send();
				expect(countRecords()).toBe(recordsBefore);
				expect(providerMessagePrefix(f.wires.at(-1)!.messages)?.previous).toBe(next);
			}
		},
	);

	it("bridges the exact dispatched tool history into the next Responses conversion", async () => {
		const f = fixture(true);
		await f.begin("Inspect the build.");
		await f.send([{ type: "toolCall", name: "bash", id: "build", arguments: {} }]);
		f.source.messages.push({
			role: "toolResult",
			toolName: "bash",
			toolCallId: "build",
			isError: false,
			content: [{ type: "text", text: "First failing check" }],
			timestamp: 9,
		});
		await f.send();
		const previous = f.wires[1]!.messages;
		const previousInput = f.inputs[1]!;
		expect(providerMessagePrefix(previous)).toBeDefined();

		await f.begin("Explain the failure.");
		const work = observeHistoryWork(f.source.messages);
		await f.send();
		const continued = f.wires[2]!.messages;
		const input = f.inputs[2]!;
		expect(providerMessagePrefix(continued)?.previous).toBe(previous);
		expect(providerMessagePrefix(continued)?.count).toBe(previous.length);
		expect(responsesInputPrefix(input)?.previous).toBe(previousInput);
		expect(responsesInputPrefix(input)?.count).toBe(previousInput.length);
		expect(input[0]).toBe(previousInput[0]);
		expect(work.providerRowsConverted).toBeLessThan(continued.length);
	});

	it("extends the previously dispatched tool request through two owner turns and preserves live fact placement", async () => {
		const f = fixture();
		await f.begin("Inspect the build.");
		await f.send([{ type: "toolCall", name: "bash", id: "build", arguments: {} }]);
		const tool = {
			role: "toolResult" as const,
			toolName: "bash",
			toolCallId: "build",
			isError: false,
			content: [{ type: "text" as const, text: "3 failures in 900 lines" }],
			timestamp: 8,
		};
		f.source.messages.push(tool);
		const reply = await f.send();
		const visited = JSON.stringify(f.wires[1]!.messages);
		f.controls.totalMessages = 4;
		await f.begin("Explain the first failure.");
		const second = await f.send();
		const next = f.wires[2]!.messages;
		expect(JSON.stringify(next.slice(0, f.wires[1]!.messages.length))).toBe(visited);
		expect(next.slice(-3)).toEqual([
			reply,
			expect.objectContaining({
				content: [
					{ type: "text", text: "time of turn 2" },
					{ type: "text", text: "Previous turn: chat IDs 0 through 3." },
				],
			}),
			expect.objectContaining({ content: "Explain the first failure." }),
		]);
		expect(next.filter((m) => JSON.stringify(m).includes("current fact"))).toHaveLength(1);
		expect(
			continuousChatRequestHistory({ wire: { kind: "chat" }, host: { turns: f.turns } }, f.source.messages),
		).toContainEqual(tool);
		await f.begin("Continue.");
		await f.send();
		expect(f.wires[3]!.messages.slice(0, next.length + 1)).toEqual([...next, second]);
	});

	it.each(["unchanged", "edited body", "replaced message"] as const)(
		"carries one worker handoff and its report rows only when its exact opening stays on the wire (%s)",
		async (variant) => {
			const f = fixture();
			await f.begin("Start the worker.");
			const previous = await f.send();
			const work = "Background work [Builder], chat ID 2: zoom({id:2,n:1,page:0})";
			const handoff = createCustomMessage(
				"background-worker-completion",
				"Worker finished.",
				true,
				{},
				new Date(3).toISOString(),
			);
			f.controls.continuation = { work: { text: work, isCurrent: () => true } };
			f.controls.handoff = handoff;
			f.controls.totalMessages = 3;
			if (variant !== "unchanged")
				f.controls.transform = async (messages) => [
					variant === "edited body" ? { ...handoff, content: "Edited body." } : { ...handoff, details: {} },
					...messages.slice(1),
				];
			await f.begin(handoff);
			await f.send([{ type: "toolCall", name: "bash", id: "inspect", arguments: {} }]);
			f.source.messages.push({
				role: "toolResult",
				toolName: "bash",
				toolCallId: "inspect",
				isError: false,
				content: [{ type: "text", text: "Worker evidence." }],
				timestamp: 4,
			});
			await f.send();
			for (const request of f.wires.slice(1)) {
				const text = JSON.stringify(request.messages);
				if (variant !== "unchanged") {
					expect(text).not.toContain("Start the worker.");
					expect(text).not.toContain(work);
				} else {
					expect(request.messages.slice(0, f.wires[0]!.messages.length + 1)).toEqual([
						...f.wires[0]!.messages,
						previous,
					]);
					expect(text.split(work)).toHaveLength(2);
					expect(text.split("Worker finished.")).toHaveLength(2);
				}
			}
		},
	);

	it.each(["handoff", "report", "report before assistant"] as const)(
		"opens a fresh window when retained %s evidence expires",
		async (revoked) => {
			const f = fixture();
			await f.begin("Start the worker.");
			await f.send();
			const work = "Pinned worker report.";
			let reportCurrent = true;
			const handoff = createCustomMessage(
				"background-worker-completion",
				"Worker finished.",
				true,
				{},
				new Date(3).toISOString(),
			);
			f.controls.continuation = { work: { text: work, isCurrent: () => reportCurrent } };
			f.controls.handoff = handoff;
			f.controls.totalMessages = 3;
			if (revoked === "report before assistant")
				f.controls.beforeObserve = () => {
					reportCurrent = false;
				};
			await f.begin(handoff);
			await f.send();
			expect(JSON.stringify(f.wires[1]?.messages)).toContain(work);
			f.controls.continuation = {};
			if (revoked === "report before assistant") {
				reportCurrent = true;
			} else {
				await f.begin("First follow-up.");
				await f.send();
				expect(JSON.stringify(f.wires[2]?.messages)).toContain(work);
				if (revoked === "handoff") f.controls.handoffValid = false;
				else reportCurrent = false;
			}
			await f.begin("Fresh follow-up.");
			await f.send();
			const wire = JSON.stringify(f.wires.at(-1)?.messages);
			expect(wire).toContain("Fresh follow-up.");
			expect(wire).not.toContain(work);
			expect(wire).not.toContain("Worker finished.");
		},
	);

	it.each([false, true])(
		"starts fresh on another handoff for the same attempt (previous prefix retained: %s)",
		async (retained) => {
			const f = fixture();
			if (retained) {
				await f.begin("Start the worker.");
				await f.send();
			}
			const first = createCustomMessage(
				"background-worker-completion",
				"Initial handoff.",
				true,
				{},
				new Date(2).toISOString(),
			);
			const replay = createCustomMessage(
				"background-worker-completion",
				"Replayed handoff.",
				true,
				{},
				new Date(3).toISOString(),
			);
			// Keep both inputs provable; a replay has fresh object identity but the same exact attempt.
			f.controls.handoff = first;
			f.controls.handoffRead = (message) => message === first || message === replay;
			await f.begin(first);
			await f.send();
			if (retained) expect(JSON.stringify(f.wires[1]?.messages)).toContain("Start the worker.");
			await f.begin(replay);
			await f.send();
			const wire = JSON.stringify(f.wires.at(-1)?.messages);
			expect(wire).toContain("Replayed handoff.");
			expect(wire).not.toContain("Initial handoff.");
			expect(wire).not.toContain("Start the worker.");
		},
	);

	it("ignores revisions outside the window and drops the window after an older dependency changes", async () => {
		const f = fixture();
		await f.begin("First original");
		await f.send();
		const first = f.source.messages[0] as UserMessage;
		const elsewhere: UserMessage = { role: "user", content: "Unrelated session", timestamp: 0 };
		advanceMessageContentRevision(elsewhere);
		await f.begin("Second input");
		await f.send();
		expect(JSON.stringify(f.wires[1]!.messages)).toContain("First original");

		first.content = "First corrected";
		advanceMessageContentRevision(first);
		await f.begin("Third input");
		await f.send();
		const third = JSON.stringify(f.wires[2]!.messages);
		expect(third).toContain("Third input");
		expect(third).not.toContain("First corrected");
		expect(third).not.toContain("Second input");
	});

	it("replans a derived message after its durable source changes across asynchronous planning", async () => {
		const f = fixture();
		await f.begin("Original text");
		let mutate = true;
		f.controls.transform = async (messages) => {
			const source = messages[0] as UserMessage;
			const clone = { ...source, content: `derived: ${source.content}` };
			if (mutate) {
				mutate = false;
				await Promise.resolve();
				source.content = "Corrected text";
				advanceMessageContentRevision(source);
			}
			return [clone];
		};
		await f.send();
		expect(f.wires).toHaveLength(1);
		expect(JSON.stringify(f.wires[0]!.messages)).toContain("derived: Corrected text");
		expect(JSON.stringify(f.wires[0]!.messages)).not.toContain("Original text");
	});

	it.each(["fresh wire", "retained terminal", "unrelated edit"] as const)(
		"checks %s at dispatch, after the accepted request snapshot",
		async (risk) => {
			const f = fixture();
			await f.begin("First input");
			const prior = risk === "retained terminal" ? await f.send() : undefined;
			if (prior) await f.begin("Second input");
			f.config.onProviderRequestSnapshot = ({ context }) => {
				if (risk === "unrelated edit") {
					advanceMessageContentRevision({ role: "user", content: "Not visible", timestamp: 0 });
				} else {
					// The earlier provider assistant and today's wire can have different objects than their durable anchors.
					advanceMessageContentRevision(prior ?? context.messages.at(-1)!);
				}
			};
			const response = await f.send();
			expect(response.stopReason).toBe(risk === "unrelated edit" ? "stop" : "error");
			expect(f.wires).toHaveLength(risk === "fresh wire" ? 0 : 1);
		},
	);

	it("keeps accepted alias deltas in place when the next frame introduces more mappings", async () => {
		const f = fixture();
		const first = { id: "p/old", path: "/workspace/old/file.ts" };
		const next = { id: "p/new", path: "/workspace/new/file.ts" };
		f.aliases.set(first.id, first.path);
		f.transient.push(aliasLegend([first], false));
		await f.begin("Explain p/old");
		await f.send();
		const initial = f.wires[0]!.messages;
		f.transient.length = 0;
		f.aliases.set(next.id, next.path);
		f.frameRecords.push(aliasLegend([first, next], true));
		await f.begin("Inspect p/new");
		await f.send();
		const extended = f.wires[1]!.messages;
		expect(extended.slice(0, initial.length)).toEqual(initial);
		const suffix = JSON.stringify(extended.slice(initial.length));
		expect(suffix).toContain(next.path);
		expect(suffix).not.toContain(first.path);
		expect(f.knowledgeRanges[1]).toEqual(f.knowledgeRanges[0]);
		const range = f.knowledgeRanges[1]!;
		expect(JSON.stringify(extended.slice(range.start, range.start + range.count))).toContain("current fact");

		f.aliases.set(first.id, "/elsewhere");
		f.frameRecords.length = 0;
		await f.begin("Use current mappings");
		await f.send();
		expect(JSON.stringify(f.wires[2]!.messages)).not.toContain(first.path);
	});

	it("drops optional history when admission asks for a replan and commits only the fresh request", async () => {
		const f = fixture();
		await f.begin("Old input");
		await f.send();
		await f.begin("Current input");
		const proposals: Context[] = [];
		f.config.admitProviderRequest = async ({ context, sourceContext, attempt }) => {
			proposals.push(context);
			return attempt === 0 ? { action: "replan", context: sourceContext } : { action: "send" };
		};
		await f.send();
		expect(proposals).toHaveLength(2);
		expect(JSON.stringify(proposals[0])).toContain("Old input");
		expect(JSON.stringify(proposals[1])).not.toContain("Old input");
		expect(f.wires.at(-1)).toBe(proposals[1]);
	});

	it.each(["knowledge", "account", "external arrival", "budget", "edited message", "branch"] as const)(
		"rebuilds the current view after a change to %s",
		async (change) => {
			const f = fixture();
			await f.begin("Old input");
			await f.send();
			switch (change) {
				case "knowledge":
					f.controls.knowledge = "replacement";
					break;
				case "account":
					f.config.providerAccountKey = "second";
					break;
				case "external arrival":
					f.controls.covered = false;
					break;
				case "budget":
					f.controls.budget = 6;
					break;
				case "edited message":
					advanceMessageContentRevision(f.source.messages[0]!);
					break;
				case "branch":
					f.source.messages = [];
					break;
			}
			await f.begin("New input");
			await f.send();
			const wire = JSON.stringify(f.wires[1]!.messages);
			expect(wire).not.toContain("Old input");
			expect(wire).toContain("New input");
			expect(wire).toContain(f.controls.knowledge);
		},
	);
});

it("rechecks cached message revisions after an edit or importing earlier custody", () => {
	const amended = {};
	const retained = new ContinuousChatMessageDependencies();
	retained.add([amended]);
	expect(retained.isCurrent()).toBe(true);
	advanceMessageContentRevision(amended);
	expect(retained.isCurrent()).toBe(false);

	const next = new ContinuousChatMessageDependencies();
	next.add([{}]);
	expect(next.isCurrent()).toBe(true);
	next.include(retained);
	expect(next.isCurrent()).toBe(false);
});

it("binds a complete live handoff to its exact details and body", () => {
	const details = { records: [{ attemptId: "attempt" }, { attemptId: "second" }] };
	const content = "Two workers finished.";
	recordLiveWorkerHandoff(details, content, details.records, 3);
	expect(liveWorkerHandoffOf(details, content)).toBeUndefined();
	recordLiveWorkerHandoff(details, content, [details.records[0]!, details.records[0]!], 2);
	expect(liveWorkerHandoffOf(details, content)).toBeUndefined();
	recordLiveWorkerHandoff(details, content, details.records, 2);
	expect(liveWorkerHandoffOf(details, content)?.attemptIds).toEqual(["attempt", "second"]);
	expect(liveWorkerHandoffOf({ ...details }, content)).toBeUndefined();
	expect(liveWorkerHandoffOf(details, "Modified.")).toBeUndefined();
});

it("requires a live session message for every intervening project record", async () => {
	const message: UserMessage = { role: "user", content: "Read this.", timestamp: 1 };
	const entry: SessionEntry = {
		type: "message",
		id: "entry",
		parentId: null,
		timestamp: new Date(1).toISOString(),
		message,
	};
	const reportData = { version: 1, name: "Builder", claimId: "attempt", text: "Finished.", timestamp: 2 };
	const report: SessionEntry = {
		type: "custom",
		customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
		id: "report",
		parentId: entry.id,
		timestamp: new Date(2).toISOString(),
		data: reportData,
	};
	const fabricated: SessionEntry = {
		...report,
		id: "fabricated",
		parentId: report.id,
		data: { ...reportData, claimId: "fabricated-attempt" },
	};
	recordLiveWorkerReport(reportData);
	const entries = new Map([entry, report, fabricated].map((record) => [record.id, record]));
	let nextId = 0;
	const ingestor = new ContinuousChatIngestor({
		readEntry: (id) => entries.get(id),
		getParentInputConsumptionSource: () => ({
			sessionId: "owner",
			readEntries: async () => new Map(),
			findAncestors: async () => [],
			isAncestor: async () => false,
		}),
		appender: (() => {
			const append = async (input: ContinuousChatAppendInput) => ({
				revision: 1,
				deduplicated: false,
				records: normalizeContinuousChatAppend(input).map((unit) => ({
					id: nextId++,
					schemaVersion: 1 as const,
					kind: unit.kind,
					date: unit.date,
					text: unit.text,
					textBytes: unit.textBytes,
					sourceKey: unit.sourceKey,
					source: unit.source,
				})),
			});
			return {
				append,
				appendMany: async (inputs: readonly ContinuousChatAppendInput[]) => Promise.all(inputs.map(append)),
			};
		})(),
		warn: () => {},
	});
	ingestor.ingestEntries("owner", [entry.id, report.id, fabricated.id]);
	await ingestor.flush();
	expect(ingestor.proveLiveArrivals("owner", 0, 1, [message])?.reports).toEqual([]);
	expect(ingestor.proveLiveArrivals("owner", 0, 1, [{ ...message }])).toBeUndefined();
	expect(ingestor.proveLiveArrivals("different-session", 0, 1, [message])).toBeUndefined();
	expect(ingestor.proveLiveArrivals("owner", 0, 2, [message])).toBeUndefined();
	const authority = { attemptIds: ["attempt"], isReportOnBranch: (id: string) => id === report.id };
	expect(ingestor.proveLiveArrivals("owner", 0, 2, [message], authority)?.reports).toEqual([
		{ id: 1, attemptId: "attempt", name: "Builder" },
	]);
	expect(
		ingestor.proveLiveArrivals("owner", 0, 2, [message], { ...authority, isReportOnBranch: () => false }),
	).toBeUndefined();
	expect(
		ingestor.proveLiveArrivals("owner", 0, 2, [message], { ...authority, attemptIds: ["other"] }),
	).toBeUndefined();
	expect(
		ingestor.proveLiveArrivals("owner", 0, 2, [message], { ...authority, attemptIds: ["attempt", "other"] }),
	).toBeUndefined();
	expect(
		ingestor.proveLiveArrivals("owner", 0, 3, [message], {
			attemptIds: ["attempt", "fabricated-attempt"],
			isReportOnBranch: () => true,
		}),
	).toBeUndefined();
});

function trackFrameChanges(f: ReturnType<typeof fixture>) {
	const custody = new CacheCustody();
	const rebuilds: Array<{ reason: string; target?: CustodyTarget }> = [];
	f.controls.onTurnFrameRebuilt = (reason, target) => {
		rebuilds.push({ reason, target });
		custody.sanction("icm_turn_frame", reason, target);
	};
	return { custody, rebuilds, lane: cacheLaneKey(model.api, model.provider, model.id) };
}

it("sanctions a new-turn ICM frame rebuild only once", async () => {
	const f = fixture();
	const { custody, rebuilds, lane } = trackFrameChanges(f);
	await f.begin("Turn 1");
	await f.send();
	expect(rebuilds).toEqual([]);
	expect(custody.classify({ lane, prefixIntact: "unknown" }).classification).toBe("first");

	// Turn 2 intentionally declines prefix reuse because coverage changed: sanctioned as icm_turn_frame.
	f.controls.covered = false;
	await f.begin("Turn 2");
	await f.send();
	expect(rebuilds).toHaveLength(1);
	const verdict = custody.classify({
		lane,
		prefixIntact: false,
		firstDivergentKind: "user",
		firstDivergentIndex: 0,
	});
	expect(verdict).toMatchObject({ classification: "sanctioned", kind: "icm_turn_frame" });

	// Once the prior turn has left the wire, later requests cannot claim the same break again.
	await f.send();
	expect(rebuilds).toHaveLength(1);
});

it("drops an extended prefix only when the accepted request still exceeds the optional history budget", async () => {
	const f = fixture(true);
	const { custody, rebuilds, lane } = trackFrameChanges(f);
	await f.begin("Previous evidence. ".repeat(100));
	await f.send();
	const turn = await f.begin("Keep this task.");
	await f.send();
	const initial = f.wires[0]!.messages;
	expect(f.wires[1]!.messages.slice(0, initial.length)).toEqual(initial);
	custody.classify({ lane, prefixIntact: "unknown" });

	f.controls.budget = estimateProviderRequestTokens(f.wires[1]!, model);
	f.config.admitProviderRequest = async () => {
		throw new Error("Cancelled before commit");
	};
	await expect(f.send()).rejects.toThrow("Cancelled before commit");
	const proposals: Context[] = [];
	f.config.admitProviderRequest = async ({ context }) => {
		proposals.push(context);
		f.controls.budget = 48_000;
		return { action: "send" };
	};
	await f.send();
	expect(proposals).toHaveLength(2);
	expect(JSON.stringify(proposals[0])).not.toContain("Previous evidence.");
	expect(f.wires[2]!.messages.slice(0, initial.length)).toEqual(initial);
	expect(rebuilds).toEqual([]);

	f.config.admitProviderRequest = undefined;
	f.controls.budget = estimateProviderRequestTokens(f.wires[2]!, model);
	await f.send();
	expect(JSON.stringify(f.wires[3])).not.toContain("Previous evidence.");
	expect(JSON.stringify(f.wires[3])).toContain("Keep this task.");
	expect(turn.lineageStartedAt).toBe(turn.startedAt);
	expect(rebuilds).toEqual([
		{ reason: expect.stringMatching(/optional_history_budget=\d+/), target: { lane, userFrameLength: 2 } },
	]);
	const change = { lane, prefixIntact: false, firstDivergentKind: "user", firstDivergentIndex: 1 } as const;
	expect(custody.classify(change)).toMatchObject({ classification: "sanctioned", kind: "icm_turn_frame" });
	f.controls.budget = 48_000;
	await f.send();
	expect(JSON.stringify(f.wires[4])).not.toContain("Previous evidence.");
	expect(custody.classify(change).classification).toBe("unsanctioned");
});

it("records the row bound and prevents an older in-flight plan from restoring the discarded window", async () => {
	const f = fixture();
	const { rebuilds } = trackFrameChanges(f);
	await f.begin("Old window");
	await f.send();
	await f.begin("Current request");
	await f.send();
	const stale = await f.config.planContext!({
		model,
		messages: f.source.messages,
		sourceMessage: (message) => message,
		attempt: 0,
		sentPrefixCount: 0,
	});
	expect(stale.isCurrent?.()).toBe(true);
	for (let index = f.wires[1]!.messages.length; index < MAX_RETAINED_MESSAGES; index++)
		f.source.messages.push({ role: "user", content: `Evidence ${index}`, timestamp: index + 10 });
	await f.send();
	expect(rebuilds[0]?.reason).toContain("history_message_limit=");
	expect(stale.isCurrent?.()).toBe(false);
	expect(JSON.stringify(f.wires[2])).not.toContain("Old window");
});

it.each(["lost coverage", "rewritten turn", "late edit"])(
	"does not excuse %s when capacity is also tight",
	async (cause) => {
		const f = fixture();
		const { rebuilds } = trackFrameChanges(f);
		await f.begin("Old window");
		await f.send();
		await f.begin("Current request");
		await f.send();
		expect(JSON.stringify(f.wires[1])).toContain("Old window");
		if (cause === "lost coverage") f.controls.covered = false;
		if (cause === "rewritten turn")
			f.controls.transform = async (messages) =>
				messages.map((message) => (message.role === "user" ? { ...message, content: "Changed request" } : message));
		if (cause === "late edit") {
			const current = f.source.messages.find(
				(message) => message.role === "user" && message.content === "Current request",
			)!;
			f.config.admitProviderRequest = async () => {
				f.config.admitProviderRequest = undefined;
				advanceMessageContentRevision(current);
				return { action: "send" };
			};
		}
		f.controls.budget = 1;
		await f.send();
		expect(JSON.stringify(f.wires[2])).not.toContain("Old window");
		expect(rebuilds).toEqual([]);
	},
);

it("a frame limit cannot authorize a different request surface or a changed message in the body", () => {
	const custody = new CacheCustody();
	const lane = "primary";
	const change = { lane, prefixIntact: false, firstDivergentKind: "user", firstDivergentIndex: 1 } as const;
	custody.classify({ lane, prefixIntact: "unknown" });
	for (const other of [
		{ firstDivergentKind: "system", firstDivergentIndex: -1 },
		{ firstDivergentKind: "tools", firstDivergentIndex: -1 },
		{ firstDivergentIndex: 2 },
		{ reasoning: "high" },
	]) {
		custody.sanction("icm_turn_frame", "history cap", { lane, userFrameLength: 2 });
		expect(custody.classify({ ...change, ...other }).classification).toBe("unsanctioned");
		expect(custody.classify(change).classification).toBe("unsanctioned");
	}
});

describe("active_skill_context:* prefix retention and refusal codes", () => {
	function activeSkillRecord(name: string, section: string, recordId = name, raw = false) {
		const content = raw ? section : `${section}${TRANSIENT_RECORD_SUPERSEDING_NOTE}`;
		return createCustomMessage(
			`${ACTIVE_SKILL_RECORD_KIND_PREFIX}${recordId}`,
			content,
			false,
			{
				superseding: true,
				digest: transientRecordDigest(section),
				record: { v: 1, k: ACTIVE_SKILL_RECORD_KIND, name },
			},
			new Date(100 + section.length).toISOString(),
		);
	}

	function activeSkillClear(name: string, recordId = name, raw = false) {
		const section = activeSkillClearedText(recordId);
		return createCustomMessage(
			`${ACTIVE_SKILL_RECORD_KIND_PREFIX}${recordId}`,
			raw ? section : `${section}${TRANSIENT_RECORD_SUPERSEDING_NOTE}`,
			false,
			{ superseding: true, digest: transientRecordDigest(section) },
			new Date(200 + name.length).toISOString(),
		);
	}

	it("validates replayable active skill records and rejects tampered envelopes", () => {
		const valid = activeSkillRecord("deploy", "ACTIVE SKILL deploy\nUse blue/green.");
		expect(replayableActiveSkill(valid)).toBe(transientRecordDigest("ACTIVE SKILL deploy\nUse blue/green."));
		const cleared = activeSkillClear("deploy");
		expect(replayableActiveSkill(cleared)).toBeNull();
		expect(
			replayableActiveSkill({
				...valid,
				details: { ...(valid.details as Record<string, unknown>), digest: "bad-digest" },
			}),
		).toBeUndefined();
		expect(
			replayableActiveSkill({
				...valid,
				details: transientRecordPackedDetails(valid.details, "context_gc"),
			}),
		).toBeUndefined();
		expect(
			replayableActiveSkill({
				...valid,
				details: { ...(valid.details as Record<string, unknown>), superseding: false },
			}),
		).toBeUndefined();
	});

	it("retains active_skill_context across mid-turn load, cross-turn carry, and unload clear", async () => {
		const f = fixture(true);
		const rebuilds: string[] = [];
		f.controls.onTurnFrameRebuilt = (reason) => rebuilds.push(reason);
		const skill = activeSkillRecord("deploy", "ACTIVE SKILL deploy\nUse blue/green.", "deploy", true);

		await f.begin("Start deploy planning.");
		await f.send([{ type: "toolCall", name: "skill", id: "load", arguments: { name: "deploy" } }]);
		f.transient.push(skill);
		await f.send();
		const midTurnWire = f.wires.at(-1)!.messages;
		expect(midTurnWire.slice(0, f.wires[0]!.messages.length)).toEqual(f.wires[0]!.messages);
		expect(JSON.stringify(midTurnWire)).toContain("Use blue/green.");

		// Unchanged carry across turns appends no duplicate skill record.
		await f.begin("Continue deploy.");
		await f.send();
		const carryWire = f.wires.at(-1)!.messages;
		expect(providerMessagePrefix(carryWire)?.count).toBe(midTurnWire.length);
		const occurrences = JSON.stringify(carryWire).match(/Use blue\/green\./g) ?? [];
		expect(occurrences).toHaveLength(1);

		// Unload with valid clear record keeps prefix intact and appends the clear.
		f.transient[0] = activeSkillClear("deploy", "deploy", true);
		await f.begin("Wrap up.");
		await f.send();
		const clearWire = f.wires.at(-1)!.messages;
		expect(providerMessagePrefix(clearWire)?.count).toBe(carryWire.length);
		expect(JSON.stringify(clearWire)).toContain("no longer active");
		expect(rebuilds).toEqual([]);
	});

	it("rebuilds with missing_skill_clear on out-of-band removal and with fixed_head_changed on authority_context edit", async () => {
		const f = fixture(true);
		const rebuilds: string[] = [];
		f.controls.onTurnFrameRebuilt = (reason) => rebuilds.push(reason);
		f.frameRecords.push(activeSkillRecord("deploy", "ACTIVE SKILL deploy\nRules."));
		await f.begin("Turn 1.");
		await f.send();
		f.frameRecords.length = 0;
		await f.begin("Turn 2.");
		await f.send();
		expect(rebuilds.at(-1)).toContain("missing_skill_clear");

		const f2 = fixture(true);
		const authRebuilds: string[] = [];
		f2.controls.onTurnFrameRebuilt = (reason) => authRebuilds.push(reason);
		f2.frameRecords.push(
			createCustomMessage("authority_context", "scope-a", false, undefined, new Date(0).toISOString()),
		);
		await f2.begin("Turn 1.");
		await f2.send();
		f2.frameRecords[0] = createCustomMessage(
			"authority_context",
			"scope-b",
			false,
			undefined,
			new Date(0).toISOString(),
		);
		await f2.begin("Turn 2.");
		await f2.send();
		expect(authRebuilds.at(-1)).toContain("fixed_head_changed");
	});
});

describe("B1–B5 regressions", () => {
	it("retains GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE and distinguishes no_previous_accepted from continuation_unproven", async () => {
		const { replayableBodyAliases } = await import("../src/core/memory/continuous-chat-history-aliases.ts");
		const { GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE } = await import(
			"../src/kernel/session/parent-input-custom-types.ts"
		);
		const goalMsg = createCustomMessage(
			GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
			"Continue goal.",
			false,
			undefined,
			new Date(0).toISOString(),
		);
		expect(replayableBodyAliases([goalMsg], false)).toEqual([]);

		const f = fixture(true);
		const rebuilds: string[] = [];
		f.controls.onTurnFrameRebuilt = (reason) => rebuilds.push(reason);
		await f.begin("Turn 1.");
		await f.send();
		f.controls.covered = false;
		await f.begin("Turn 2.");
		await f.send();
		expect(rebuilds.at(-1)).toContain("continuation_unproven");

		const f2 = fixture(true);
		f2.controls.budget = 1_000_000;
		const rebuilds2: string[] = [];
		f2.controls.onTurnFrameRebuilt = (reason) => rebuilds2.push(reason);
		await f2.begin("y".repeat(800_000));
		await f2.send();
		await f2.begin("Fresh turn.");
		await f2.send();
		expect(rebuilds2.at(-1)).toContain("no_previous_accepted");
	});

	it("retains active and pointer tool failure ledger mid-turn and refuses missing_control_clear cross-turn", async () => {
		const { TOOL_FAILURE_LEDGER_TRANSIENT_KIND, TOOL_FAILURE_LEDGER_CLEARED_TEXT } = await import(
			"../src/kernel/tool-failure-memory.ts"
		);
		const { classifyReplayableControl } = await import("../src/core/memory/continuous-chat-history-aliases.ts");
		const activeLedger = createCustomMessage(
			TOOL_FAILURE_LEDGER_TRANSIENT_KIND,
			`ACTIVE FAILURE${TRANSIENT_RECORD_SUPERSEDING_NOTE}`,
			false,
			{ superseding: true },
			new Date(10).toISOString(),
		);
		const pointerLedger = createCustomMessage(
			TOOL_FAILURE_LEDGER_TRANSIENT_KIND,
			"failure ledger unchanged",
			false,
			{ pointer: true },
			new Date(11).toISOString(),
		);
		const clearedLedger = createCustomMessage(
			TOOL_FAILURE_LEDGER_TRANSIENT_KIND,
			`${TOOL_FAILURE_LEDGER_CLEARED_TEXT}${TRANSIENT_RECORD_SUPERSEDING_NOTE}`,
			false,
			{ superseding: true },
			new Date(12).toISOString(),
		);
		expect(classifyReplayableControl(activeLedger as Extract<AgentMessage, { role: "custom" }>)).toBe("active");
		expect(classifyReplayableControl(pointerLedger as Extract<AgentMessage, { role: "custom" }>)).toBe("active");
		expect(classifyReplayableControl(clearedLedger as Extract<AgentMessage, { role: "custom" }>)).toBe("cleared");
		expect(
			classifyReplayableControl(
				createCustomMessage(
					TOOL_FAILURE_LEDGER_TRANSIENT_KIND,
					`ACTIVE FAILURE${TRANSIENT_RECORD_SUPERSEDING_NOTE}`,
					false,
					{ superseding: true, ...transientRecordPackedDetails({}, "context_gc") },
					new Date(13).toISOString(),
				) as Extract<AgentMessage, { role: "custom" }>,
			),
		).toBeUndefined();

		const f = fixture(true);
		const rebuilds: string[] = [];
		f.controls.onTurnFrameRebuilt = (reason) => rebuilds.push(reason);
		f.transient.push(activeLedger);
		await f.begin("Turn 1.");
		await f.send();
		f.transient.length = 0;
		await f.begin("Turn 2 without clear.");
		await f.send();
		expect(rebuilds.at(-1)).toContain("missing_control_clear");
	});

	it("keeps cached prefix when total tokens pass 192k with small optional history, but drops cross-turn optional history >192k", async () => {
		const f = fixture(true);
		f.controls.budget = 1_000_000;
		const rebuilds: string[] = [];
		f.controls.onTurnFrameRebuilt = (reason) => rebuilds.push(reason);
		await f.begin("Old window.");
		await f.send();
		await f.begin("x".repeat(800_000));
		await f.send();
		expect(JSON.stringify(f.wires.at(-1))).toContain("Old window.");
		await f.send();
		expect(JSON.stringify(f.wires.at(-1))).toContain("Old window.");
		expect(rebuilds).toEqual([]);

		const f2 = fixture(true);
		f2.controls.budget = 1_000_000;
		const rebuilds2: string[] = [];
		f2.controls.onTurnFrameRebuilt = (reason) => rebuilds2.push(reason);
		await f2.begin("y".repeat(400_000));
		await f2.send();
		await f2.begin("z".repeat(400_000));
		await f2.send();
		await f2.begin("Next turn.");
		await f2.send();
		expect(JSON.stringify(f2.wires.at(-1))).not.toContain("y".repeat(100));
		expect(rebuilds2.at(-1)).toContain("history_token_limit=");
	});

	it("separates foreground handoffs from standalone compaction tasks and preserves the shared view format", async () => {
		const {
			CONTINUOUS_CHAT_COMPACTION_INSTRUCTIONS,
			CONTINUOUS_CHAT_COMPACTION_SYSTEM_PROMPT,
			CONTINUOUS_CHAT_SYSTEM_PROMPT,
		} = await import("../src/core/memory/continuous-chat-prompt.ts");
		expect(CONTINUOUS_CHAT_SYSTEM_PROMPT).not.toContain("\n# Compactions");
		expect(CONTINUOUS_CHAT_SYSTEM_PROMPT).toContain("Unless a user message begins with '# Compactions'");
		expect(CONTINUOUS_CHAT_SYSTEM_PROMPT).toContain("On a worker handoff, assess the result");
		expect(CONTINUOUS_CHAT_SYSTEM_PROMPT).not.toContain("You write Pi's memory");
		expect(CONTINUOUS_CHAT_COMPACTION_SYSTEM_PROMPT).toContain("# The view");
		expect(CONTINUOUS_CHAT_COMPACTION_SYSTEM_PROMPT).toContain(CONTINUOUS_CHAT_COMPACTION_INSTRUCTIONS);
		expect(CONTINUOUS_CHAT_COMPACTION_SYSTEM_PROMPT).not.toContain("never output a tree compaction line");
		expect(CONTINUOUS_CHAT_COMPACTION_SYSTEM_PROMPT).not.toContain("# Turns");
	});

	it("keeps contiguous ranges live within a turn, resets across beginTurn, and supports bounded backlog catch-up", async () => {
		const { ContinuousChatSummaryDemand, MAX_SUMMARY_REQUESTS_PER_WAVE } = await import(
			"../src/core/memory/continuous-chat-summary-demand.ts"
		);
		const demand = new ContinuousChatSummaryDemand();
		demand.observe({ firstMessage: 10, end: 15 });
		demand.observe({ firstMessage: 15, end: 20 });
		expect(demand.admission({ level: 0, ordinal: 12 }, () => false).reserve()).toBeDefined();
		expect(demand.admission({ level: 0, ordinal: 16 }, () => false).reserve()).toBeDefined();

		// beginTurn demotes prior-turn items into backlog capped at 1 per wave for metered models.
		demand.beginTurn(20);
		demand.observe({ firstMessage: 20, end: 28 });
		const oldItem = { level: 0, ordinal: 2 };
		const prevTurnItem = { level: 0, ordinal: 15 };
		expect(demand.admission(prevTurnItem, () => false).reserve()).toBeDefined();
		expect(demand.admission({ level: 0, ordinal: 16 }, () => false).reserve()).toBeUndefined();
		expect(demand.admission(oldItem, () => false).reserve()).toBeUndefined();

		// Unmetered/overflow catch-up allows up to MAX_SUMMARY_REQUESTS_PER_WAVE old items per wave.
		demand.beginTurn(28, MAX_SUMMARY_REQUESTS_PER_WAVE);
		for (let i = 0; i < MAX_SUMMARY_REQUESTS_PER_WAVE; i++) {
			expect(demand.admission(oldItem, () => false).reserve()).toBeDefined();
		}
		expect(demand.admission(oldItem, () => false).reserve()).toBeUndefined();
	});
});
