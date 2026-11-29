import "../builtin-install.ts";
import type { AssistantMessage } from "@caupulican/pi-ai";
import { OAuthRefreshRejectedError, registerOAuthProvider, unregisterOAuthProvider } from "@caupulican/pi-ai/oauth";
import { expect } from "vitest";
import { AuthStorage } from "../../../../src/core/auth-storage.ts";
import { resolveSemanticUsageEntry } from "../../../../src/core/cost/usage-records.ts";
import type { ContinuousChatCacheTextContent } from "../../../../src/core/memory/continuous-chat-cache.ts";
import { CONTINUOUS_CHAT_MESSAGE_INDEX_ENTRY_BYTES } from "../../../../src/core/memory/continuous-chat-index.ts";
import { CONTINUOUS_CHAT_SYSTEM_PROMPT } from "../../../../src/core/memory/continuous-chat-prompt.ts";
import { type KnowledgeRecord, knowledgeId } from "../../../../src/core/memory/knowledge-record.ts";
import { KnowledgeStore } from "../../../../src/core/memory/knowledge-store.ts";
import { calls, createBarrier, fail, type ScriptedRequest, type ScriptStep, text } from "../scripted-provider.ts";
import { type HarnessWorld, projectPath, withDeadline } from "../session-fixture.ts";

/**
 * The real proper-lockfile runs its exclusion and lease logic; only its filesystem is redirected to the
 * active world's virtual fs through the library's own `fs` option, so no lock directory reaches disk.
 * The library's CJS export object is the one production's default import receives, so its functions
 * are rebound in place rather than through an ESM module mock.
 */
import { verifyRangeJourney } from "./journey-1-range-navigation.ts";
import {
	ICM_INTAKE_JUDGMENTS,
	icmContinuousSettings,
	icmContinuousStore,
	icmEndForegroundQuiet,
	icmLatestResult,
	icmReadContinuousNodes,
	icmReadContinuousRecords,
	icmReadScheduler,
	icmWaitForChatIdle,
	legendAliasFor,
} from "./shared.ts";

/**
 * The ICM chat view of a request: its first user message holding a text block with `icmCache`. A carried head (the skill
 * records and the path legend) precedes the view, so the view is not necessarily the first message.
 */
function chatBlocks(request: ScriptedRequest) {
	const view = request.context.messages.find(
		(message) =>
			message.role === "user" &&
			typeof message.content !== "string" &&
			message.content.some((block) => "icmCache" in block),
	);
	if (
		view?.role !== "user" ||
		typeof view.content === "string" ||
		!view.content.every((block) => block.type === "text")
	)
		throw new Error("The ICM provider request must carry its text-block view.");
	return view.content;
}

export async function runJourney1ContinuousChatPhase(world: HarnessWorld): Promise<void> {
	const trace = world.trace;
	// ICM continuous chat (Pi-adaptative-memory): summaryModel refusal that warns without stopping the chat, append-only daily logs + 16-byte index,
	// exact <=528 B leaf vs >528 B model compaction + size-retry loop, 30,000-char tool clipping vs assistant splitting,
	// stable system prompt + <chat> view + Current time injection, and root zoom / date navigation.
	const icmAgentDir = `${world.agentDir}-icm`;
	const icmStore = icmContinuousStore(icmAgentDir);
	world.setModelReasoning("worker-c", true, { xhigh: "xhigh" });

	// I1 (summary-model refusal): a missing summaryModel, a disallowed external summary egress, and a non-xhigh summaryModel each warn
	// once and never stop the chat: the root turn is served, the message is logged, and the model-generated node it needs stays
	// pending without one summary request, because every summary attempt rechecks the settings before it sends anything.
	{
		const refusedSummaryCase = async (
			label: string,
			caseAgentDir: string,
			settings: NonNullable<Parameters<typeof world.createRootSession>[1]>["settings"],
			warning: string,
		): Promise<void> => {
			const warningMark = world.warnings.length;
			const requestMark = world.provider.requests.length;
			const caseStore = icmContinuousStore(caseAgentDir);
			// A persisting session: the chat logs only entries the session has persisted.
			const created = await world.createRootSession("root", {
				agentDir: caseAgentDir,
				sessionManager: world.createSessionManager(caseAgentDir),
				settings,
			});
			world.provider.enqueue("root", text(`${label}-reply`, "Acknowledged."));
			// Turn without a tool: its owner words are settled by a later submission, so this phase scripts no judgment.
			world.systemOne.enterPhase(label, {});
			// A message over 528 B cannot be an exact leaf: it needs a model-generated node.
			await withDeadline(
				trace,
				`${label} turn`,
				created.session.prompt(`Summarize this request. ${"z".repeat(600)}`),
			);
			const last = created.session.messages.at(-1);
			expect(
				last?.role === "assistant"
					? { stopReason: last.stopReason, text: JSON.stringify(last.content) }
					: undefined,
				`${label}: the refused summary settings do not stop the root turn`,
			).toEqual({ stopReason: "stop", text: JSON.stringify([{ type: "text", text: "Acknowledged." }]) });
			// Summaries start once the foreground has been quiet for its window, which the journey lets pass.
			await icmEndForegroundQuiet(world);
			// Settled: both messages are logged and the scheduler has seen them, and the one model-generated leaf (the user message,
			// id 0) remains deferred without consuming an attempt. The other message is an exact leaf and needs no model.
			const settled = (): boolean => {
				const rootRaw = world.io.peekFile(caseStore.rootFile);
				const meta = world.guard.peekSqlite(caseStore.queueDatabase, "SELECT body FROM meta WHERE id = 1");
				const work = world.guard.peekSqlite(
					caseStore.queueDatabase,
					"SELECT level, ordinal, status, lane, attempts, reason FROM work",
				);
				if (rootRaw === undefined || meta?.length !== 1 || work === undefined) return false;
				const state = JSON.parse(String(meta[0]!.body)) as {
					totalMessages: number;
					nextLeaf: number;
					generation: number;
				};
				const row = work[0];
				return (
					(JSON.parse(rootRaw) as { readonly nextId: number }).nextId === 2 &&
					state.totalMessages === 2 &&
					state.nextLeaf === 2 &&
					work.length === 1 &&
					row?.level === 0 &&
					row.ordinal === 0 &&
					row.status === "ready" &&
					row.lane === 1 &&
					row.attempts === 0 &&
					row.reason === null
				);
			};
			await withDeadline(trace, `${label} refused node settled`, world.io.waitForMutation(settled), 60_000);
			const records = icmReadContinuousRecords(world, caseStore);
			expect(
				records.map((record) => ({ id: record.id, kind: record.kind })),
				`${label}: the turn's two messages are logged`,
			).toEqual([
				{ id: 0, kind: "user" },
				{ id: 1, kind: "pi" },
			]);
			expect(records[0]?.text, `${label}: the over-512-byte request is logged whole`).toContain("z".repeat(600));
			expect(
				icmReadContinuousNodes(world, caseStore).map((node) => [node.level, node.ordinal]),
				`${label}: the exact leaf is published; the model-generated one stays pending`,
			).toEqual([[0, 1]]);
			expect(
				world.provider.requests.slice(requestMark).filter((request) => request.model.id !== "root"),
				`${label}: no summary request is sent while the settings are refused`,
			).toEqual([]);
			expect(
				world.warnings.slice(warningMark).filter((message) => message === warning),
				`${label}: the refusal is reported once`,
			).toEqual([warning]);
			if (label === "icm-missing-summary-model") await verifyRangeJourney(world, created, caseAgentDir);
			expect(await world.disposeSessionInBody(created.session)).toBeUndefined();
		};
		await refusedSummaryCase(
			"icm-missing-summary-model",
			`${icmAgentDir}-fail-missing`,
			{ memorySystem: "icm" },
			'The ICM chat needs a cheap model for its compactions, and contextPolicy.memory.history.summaryModel is not set: set it to a configured model, for example "<provider>/<model>". If that model is not local, also set contextPolicy.memory.history.allowExternalSummaryEgress to true.',
		);
		await refusedSummaryCase(
			"icm-summary-egress-denied",
			`${icmAgentDir}-fail-egress`,
			{
				memorySystem: "icm",
				contextPolicy: {
					memory: { history: { summaryModel: "harness-script/worker-c", allowExternalSummaryEgress: false } },
				},
			},
			"The ICM chat's summary model harness-script/worker-c is not local, and external summary egress is not allowed: set contextPolicy.memory.history.allowExternalSummaryEgress to true to allow it.",
		);
		await refusedSummaryCase(
			"icm-summary-model-not-xhigh",
			`${icmAgentDir}-fail-xhigh`,
			{
				memorySystem: "icm",
				contextPolicy: {
					memory: { history: { summaryModel: "harness-script/worker-b", allowExternalSummaryEgress: true } },
				},
			},
			'The ICM chat\'s summary model harness-script/worker-b does not support medium thinking, which its compactions request: set contextPolicy.memory.history.compactionThinkingLevel to a level it supports, or contextPolicy.memory.history.summaryModel to another model, for example "<provider>/<model>".',
		);
		trace.mark("root", "icm.summary-refusal");
	}

	// I2 (continuous chat storage, leaf threshold, model compaction + size retry, and 30,000-char bounds):
	// - Turn 1: user message <= 512 B (id 0, exact leaf), read tool call (id 1, exact leaf; 0+2 merges with 0 worker-c calls),
	//   read result > 30,000 chars (id 2, clipped to <= 30,000 chars with toolClipping metadata; a tool result, so its leaf is
	//   built from code facts to about the node target with no worker-c call), and a 30,050-char assistant reply that splits
	//   into id 3 (30,000 chars -> worker-c compacts leaf 3 after a first >512 B reply triggers the "Too long: your line is ..."
	//   retry) and id 4 (50 chars, exact leaf). Leaf 2's code line no longer joins with leaf 3's line under the target, so
	//   worker-c merges 2+1 and 3+1 once; 0+4 joins without a call.
	const icmLongPath = projectPath("src", "icm-long-echo.txt");
	const icmLongEcho = `HEAD-MARKER-${"x".repeat(31_000)}-TAIL-MARKER\n`;
	world.io.writeFileSync(icmLongPath, icmLongEcho);
	const knowledge = KnowledgeStore.open(icmAgentDir);
	const seed = (key: string, changes: Partial<KnowledgeRecord> = {}): KnowledgeRecord => {
		const record: KnowledgeRecord = {
			id: "",
			revision: 1,
			kind: "profile",
			scope: { project: "", role: "", audience: "owner" },
			subject: "owner",
			key,
			text: key,
			basis: "explicit",
			firstEvidencedAt: "2020-01-01T00:00:00.000Z",
			lastEvidencedAt: "2020-01-01T00:00:00.000Z",
			validFrom: "2020-01-01T00:00:00.000Z",
			citations: [
				{ sessionId: "prior-owner", sourceId: `prior-owner/${key}`, quote: key, at: "2020-01-01T00:00:00.000Z" },
			],
			...changes,
		};
		record.id = knowledgeId(record);
		knowledge.put(record, record.revision - 1, () => {});
		return record;
	};
	const fact = seed("K-CURRENT", { text: "K-ORIGINAL-PREFERENCE" });
	seed("K-FUTURE", { validFrom: "2099-01-01T00:00:00.000Z" });
	seed("K-EXPIRED", { validUntil: "2021-01-01T00:00:00.000Z" });
	seed("K-OTHER-AUDIENCE", { scope: { project: "", role: "", audience: "another-owner" } });
	const currentKnowledge = (request: ScriptedRequest): string =>
		request.context.messages
			.map((message) => JSON.stringify(message))
			.filter((message) => message.includes("Current accepted knowledge"))
			.at(-1) ?? "";
	try {
		const icmRoot = await world.createRootSession("root", {
			agentDir: icmAgentDir,
			sessionManager: world.createSessionManager(icmAgentDir),
			settings: icmContinuousSettings(),
		});
		const icmHoldLine = "Memory summaries wait for response usage accounting to recover.";
		const icmWarningMark = world.warnings.length;
		const icmSummaryReplies: AssistantMessage[] = [];
		let icmOverlapHolds = 0;
		const observeIcmHold = icmRoot.session.subscribe((event) => {
			if (event.type === "warning" && event.message === icmHoldLine) icmOverlapHolds++;
		});
		try {
			const splitPiReply = `SPLIT-START-Retry limit is seven per hour-${"p".repeat(29_998)}-SPLIT-END`;
			world.provider.enqueue(
				"worker-c",
				{
					name: "icm-leaf-3-oversized",
					check: (request) => {
						const text = JSON.stringify(request.context.messages);
						expect(text, "derived knowledge never becomes a chat compaction source").not.toContain(
							"K-ORIGINAL-PREFERENCE",
						);
						if (!text.includes("SPLIT-START-Retry limit is seven per hour")) {
							throw new Error(
								"worker-c did not receive the 30,000-char first chunk of the split assistant reply",
							);
						}
					},
					onTerminal: (_request, reply) => {
						icmSummaryReplies.push(reply);
					},
					reply: { content: [{ type: "text", text: `pi: ${"oversized-summary-".repeat(35)}` }] },
				},
				{
					name: "icm-leaf-3-retry-accepted",
					check: (request) => {
						const text = JSON.stringify(request.context.messages);
						if (!text.includes("Too long: your line is")) {
							throw new Error("worker-c did not receive the >512 B size-retry prompt");
						}
						world.faultMatrix.witness("R10", { control: true });
					},
					onTerminal: (_request, reply) => {
						icmSummaryReplies.push(reply);
					},
					reply: { content: [{ type: "text", text: "pi: Retry limit is seven per hour (part 1)." }] },
				},
				{
					name: "icm-merge-2-3",
					check: (request) => {
						if (!JSON.stringify(request.context.messages).includes("Compaction: merge lines 2+1 and 3+1")) {
							throw new Error("worker-c did not receive the merge task for the read result and the split reply");
						}
					},
					onTerminal: (_request, reply) => {
						icmSummaryReplies.push(reply);
					},
					reply: {
						content: [
							{
								type: "text",
								text: "echo: HEAD-MARKER..TAIL-MARKER. pi: Retry limit is seven per hour (part 1).",
							},
						],
					},
				},
			);
			let turn1SystemPrompt = "";
			let turn1ToolNames: string[] = [];
			world.provider.enqueue(
				"root",
				{
					name: "icm-turn-1-call",
					check: (request) => {
						const blocks = chatBlocks(request);
						expect(blocks[0], "an empty chat declares zero stable rows explicitly").toMatchObject({
							icmCache: { stablePrefixLineCount: 0, lines: [] },
						});
						expect(
							blocks.some((block) => block.cacheBoundary),
							"an empty chat has no cache marker",
						).toBe(false);
						turn1SystemPrompt = request.context.systemPrompt ?? "";
						turn1ToolNames = (request.context.tools ?? []).map((tool) => tool.name);
						const projected = currentKnowledge(request);
						expect(projected, "the real ICM request receives canonical owner knowledge").toContain(
							"K-ORIGINAL-PREFERENCE",
						);
						for (const excluded of ["K-FUTURE", "K-EXPIRED", "K-OTHER-AUDIENCE"])
							expect(projected).not.toContain(excluded);
						expect(turn1SystemPrompt, "mutable knowledge stays outside the cached system prompt").not.toContain(
							"K-ORIGINAL-PREFERENCE",
						);
						seed(fact.key, {
							...fact,
							revision: 2,
							text: "K-CORRECTED-PREFERENCE",
							lastEvidencedAt: "2022-01-01T00:00:00.000Z",
							citations: [
								{
									sessionId: "prior-owner",
									sourceId: "prior-owner/correction",
									quote: "K-CORRECTED-PREFERENCE",
									at: "2022-01-01T00:00:00.000Z",
								},
							],
						});
					},
					reply: {
						content: [
							{ type: "thinking", thinking: "Read the long echo fixture." },
							{ type: "toolCall", id: "icm-turn-1-read", name: "read", arguments: { path: icmLongPath } },
						],
						stopReason: "toolUse",
					},
				},
				{
					name: "icm-turn-1-reply",
					check: (request) => {
						const projected = currentKnowledge(request);
						expect(projected, "a committed correction is visible within the same tool loop").toContain(
							"K-CORRECTED-PREFERENCE",
						);
						expect(projected).not.toContain("K-ORIGINAL-PREFERENCE");
						expect(
							JSON.stringify(request.context.messages),
							"the old projection is absent from the entire request",
						).not.toContain("K-ORIGINAL-PREFERENCE");
					},
					reply: {
						content: [{ type: "text", text: splitPiReply }],
					},
				},
			);
			world.systemOne.enterPhase("icm-turn-1", ICM_INTAKE_JUDGMENTS);
			await withDeadline(
				trace,
				"ICM turn 1",
				icmRoot.session.prompt("Record the retry limit decision and read the long echo file."),
			);
			await icmWaitForChatIdle(world, icmAgentDir, 5, (_records, nodes) =>
				nodes.some((node) => node.level === 2 && node.ordinal === 0),
			);
			const echoLeaf = icmReadContinuousNodes(world, icmStore).find(
				(node) => node.level === 0 && node.ordinal === 2,
			);
			expect(
				{
					text: echoLeaf?.text.slice(0, 40),
					clippedNote: echoLeaf?.text.includes("(clipped from "),
					retentionNote: echoLeaf?.text.includes(
						"auto-summary: zoom for clipped record; no original artifact recorded",
					),
					withinTarget: (echoLeaf?.size ?? Number.POSITIVE_INFINITY) <= 512,
				},
				"the over-512-byte read result becomes a code-built leaf: no summary request was scripted for it",
			).toEqual({
				text: expect.stringMatching(/^echo: \d+ bytes \(clipped from /),
				clippedNote: true,
				retentionNote: true,
				withinTarget: true,
			});
			expect(
				{
					hasPromptBlock: turn1SystemPrompt.includes(CONTINUOUS_CHAT_SYSTEM_PROMPT),
					hasPiReplyLine: turn1SystemPrompt.includes("- pi: Pi's replies"),
					hasCurrentDateInSystemPrompt: turn1SystemPrompt.includes("Current date:"),
					hasZoom: turn1ToolNames.includes("zoom"),
					hasDate: turn1ToolNames.includes("date"),
					hasLegacyMemory: turn1ToolNames.includes("memory"),
					hasLegacyMemorySearch: turn1ToolNames.includes("memory_search"),
				},
				"ICM root exposes the Pi-adaptative-memory system prompt (without Current date:) and only zoom + date tools",
			).toEqual({
				hasPromptBlock: true,
				hasPiReplyLine: true,
				hasCurrentDateInSystemPrompt: false,
				hasZoom: true,
				hasDate: true,
				hasLegacyMemory: false,
				hasLegacyMemorySearch: false,
			});
			expect(turn1ToolNames, "ICM exposes the canonical knowledge reader").toContain("knowledge");

			// I3 (<chat> view projection + root zoom & date navigation):
			// - Root calls zoom(0, 2) (tree children 0 and 1, <=512 B echo), zoom(2, 1, 0) (raw source of clipped record 2;
			//   30,000 B fits on 1 root page of 32,768 B; its echo is message 9, a code-built leaf near the node target, so worker-c
			//   merges 8+1 and 9+1 and meets one transient 503 on the way), and date(3) (timestamp of Pi's reply).
			let merge89RetriedOnWorkerC = false;
			const merge89RequestMark = world.provider.reached.length;
			world.provider.enqueue(
				"worker-c",
				{
					name: "icm-merge-8-9-transient-503",
					reply: {
						stopReason: "error",
						errorMessage: "HTTP 503 Service Unavailable: upstream overloaded",
						content: [],
					},
				},
				{
					name: "icm-merge-8-9-accepted",
					check: (request) => {
						if (!JSON.stringify(request.context.messages).includes("Compaction: merge lines 8+1 and 9+1")) {
							throw new Error("worker-c did not receive the merge task for the raw zoom call and its echo");
						}
						merge89RetriedOnWorkerC = true;
					},
					onTerminal: (_request, reply) => {
						icmSummaryReplies.push(reply);
					},
					reply: {
						content: [{ type: "text", text: "tool: zoom(2, 1) page 0; echo: zoom(2, 1) raw clipped source." }],
					},
				},
				{
					name: "icm-merge-0-8",
					check: (request) => {
						if (!JSON.stringify(request.context.messages).includes("Compaction: merge lines 0+4 and 4+4"))
							throw new Error("worker-c did not receive the expanded root zoom frontier for messages 0 to 7");
					},
					onTerminal: (_request, reply) => {
						icmSummaryReplies.push(reply);
					},
					reply: {
						content: [
							{ type: "text", text: "The owner recorded the retry limit and inspected the summary tree." },
						],
					},
				},
			);
			const icmNavOutputs: Record<string, string> = {};
			let turn2ChatView = "";
			let turn2StateText = "";
			// The revised live projection forces a fresh view at this turn boundary.
			seed(fact.key, {
				...fact,
				revision: 3,
				text: "K-CORRECTED-PREFERENCE, confirmed before navigation.",
				lastEvidencedAt: "2022-06-01T00:00:00.000Z",
				citations: [
					{
						sessionId: "prior-owner",
						sourceId: "prior-owner/confirmation",
						quote: "K-CORRECTED-PREFERENCE, confirmed before navigation.",
						at: "2022-06-01T00:00:00.000Z",
					},
				],
			});
			world.provider.enqueue(
				"root",
				{
					name: "icm-turn-2-zoom-tree",
					check: (request) => {
						const blocks = chatBlocks(request);
						expect(blocks[0], "normal-order summaries expose five stable rows").toMatchObject({
							icmCache: { stablePrefixLineCount: 5 },
						});
						expect(
							blocks.map((block) => block.text).join(""),
							"text-block boundaries preserve the fifth row's newline",
						).toContain("\n4+1|");
						expect(
							blocks.map((block) => block.cacheBoundary ?? false),
							"only the complete four-row prefix is marked",
						).toEqual([true, false]);
						const raw = JSON.stringify(request.context.messages);
						expect(currentKnowledge(request), "the corrected fact survives the turn boundary").toContain(
							"K-CORRECTED-PREFERENCE",
						);
						knowledge.forget(
							fact.id,
							3,
							[
								{
									sessionId: "prior-owner",
									sourceId: "prior-owner/forget",
									quote: "Forget that preference",
									at: "2023-01-01T00:00:00.000Z",
								},
							],
							() => {},
						);
						if (raw.includes("<chat>")) turn2ChatView = raw;
						if (raw.includes("Current time: ")) turn2StateText = raw;
					},
					reply: {
						content: [
							{ type: "thinking", thinking: "Expand 0+2 in the summary tree." },
							{ type: "toolCall", id: "icm-zoom-tree", name: "zoom", arguments: { id: 0, n: 2 } },
						],
						stopReason: "toolUse",
					},
				},
				{
					name: "icm-turn-2-zoom-raw",
					check: (request) => {
						icmNavOutputs.tree = icmLatestResult(request, "zoom").text;
						expect(currentKnowledge(request), "forgetting publishes an explicit empty current view").toContain(
							"No applicable accepted facts.",
						);
						expect(currentKnowledge(request), "forgotten facts leave the next current projection").not.toContain(
							"K-CORRECTED-PREFERENCE",
						);
						expect(
							JSON.stringify(request.context.messages),
							"the forgotten projection is absent from the entire request",
						).not.toContain("K-CORRECTED-PREFERENCE");
					},
					reply: {
						content: [
							{ type: "thinking", thinking: "Read raw page 0 of message 2." },
							{ type: "toolCall", id: "icm-zoom-raw", name: "zoom", arguments: { id: 2, page: 0 } },
						],
						stopReason: "toolUse",
					},
				},
				{
					name: "icm-turn-2-date",
					check: (request) => {
						icmNavOutputs.raw2 = icmLatestResult(request, "zoom").text;
					},
					reply: {
						content: [
							{ type: "thinking", thinking: "Read timestamp of message 3." },
							{ type: "toolCall", id: "icm-date-3", name: "date", arguments: { id: 3 } },
						],
						stopReason: "toolUse",
					},
				},
				{
					name: "icm-turn-2-reply",
					check: (request) => {
						icmNavOutputs.date3 = icmLatestResult(request, "date").text;
					},
					reply: {
						content: [{ type: "text", text: "Observed the summary tree, raw echo, and date." }],
					},
				},
			);
			world.systemOne.enterPhase("icm-turn-2", ICM_INTAKE_JUDGMENTS);
			await withDeadline(
				trace,
				"ICM turn 2",
				icmRoot.session.prompt("Inspect the summary tree, raw echo, and date."),
			);
			await icmEndForegroundQuiet(world);
			await advanceIcmTransportBackoff(
				world,
				"ICM merge 8+9",
				2000,
				merge89RequestMark,
				["worker-c:icm-merge-8-9-transient-503"],
				"worker-c:icm-merge-8-9-accepted",
			);
			await icmWaitForChatIdle(world, icmAgentDir, 13);
			expect(world.provider.reached.slice(merge89RequestMark)).toContain("worker-c:icm-merge-0-8");

			const icmRecords = icmReadContinuousRecords(world, icmStore);
			const snapshots = icmRoot.sessionManager.getEntries().filter((entry) => entry.type === "request_snapshot");
			expect(
				snapshots.some((entry) => entry.requestOnlyProjectionReplacement === true),
				"a knowledge-only replacement keeps its exact request-only prefix custody evidence",
			).toBe(true);
			expect(
				JSON.stringify(icmRecords),
				"knowledge projections are never re-ingested into chat history",
			).not.toContain("K-CORRECTED-PREFERENCE");
			const icmIdxBytes = Buffer.byteLength(world.io.readFileSync(icmStore.messagesIdx));
			expect(
				{
					recordCount: icmRecords.length,
					indexBytes: icmIdxBytes,
					kindsFirstFive: icmRecords.slice(0, 5).map((record) => record.kind),
					echo2Clipped:
						icmRecords[2]!.text.length <= 30_000 &&
						icmRecords[2]!.toolClipping !== undefined &&
						icmRecords[2]!.text.includes("HEAD-MARKER-") &&
						icmRecords[2]!.text.includes("-TAIL-MARKER"),
					piSplitLengths: [icmRecords[3]!.text.length, icmRecords[4]!.text.length],
					piSplitTail: icmRecords[4]!.text.endsWith("-SPLIT-END"),
					hasChatView:
						turn2ChatView.includes("0+1|user: Record the retry limit decision") &&
						turn2ChatView.includes("3+1|pi: Retry limit is seven per hour (part 1)."),
					hasCurrentTimeState: turn2StateText.includes("Current time: "),
					zoomTreeHasChildren:
						icmNavOutputs.tree?.includes("0+1|user: Record the retry limit decision") &&
						icmNavOutputs.tree?.includes("1+1|tool: read"),
					zoomRawHeader: icmNavOutputs.raw2?.startsWith("message 2 (echo, "),
					zoomRawHasClipBanner: icmNavOutputs.raw2?.includes("tool output clipped:"),
					zoomRawHasMarkers:
						icmNavOutputs.raw2?.includes("HEAD-MARKER-") && icmNavOutputs.raw2?.includes("-TAIL-MARKER"),
					date3MatchesRecord: icmNavOutputs.date3 === icmRecords[3]!.date,
					merge89RetriedOnWorkerC,
				},
				`Pi-adaptative-memory persists daily JSONL + index, clips tool output at 30k chars, splits assistant output at 30k chars, retries transient compaction errors without blacklisting the model, and serves zoom/date; raw zoom evidence: ${JSON.stringify({ length: icmNavOutputs.raw2?.length, head: icmNavOutputs.raw2?.slice(0, 1_024), recordHead: icmRecords[9]?.text.slice(0, 1_024) })}`,
			).toEqual({
				recordCount: 13,
				indexBytes: 13 * CONTINUOUS_CHAT_MESSAGE_INDEX_ENTRY_BYTES,
				kindsFirstFive: ["user", "tool", "echo", "pi", "pi"],
				echo2Clipped: true,
				piSplitLengths: [30_000, splitPiReply.length - 30_000],
				piSplitTail: true,
				hasChatView: true,
				hasCurrentTimeState: true,
				zoomTreeHasChildren: true,
				zoomRawHeader: true,
				zoomRawHasClipBanner: true,
				zoomRawHasMarkers: true,
				date3MatchesRecord: true,
				merge89RetriedOnWorkerC: true,
			});
			// Hold only after the real owner has recorded the accepted snapshot, before its physical provider handoff.
			const dispatchFact = seed("K-DISPATCH", { text: "K-DISPATCH-PRIVATE" });
			const snapshotSeen = createBarrier();
			const releaseSnapshot = createBarrier();
			const originalSnapshot = icmRoot.session.agent.onProviderRequestSnapshot;
			let snapshotText = "";
			let snapshotId = "";
			const requestMark = world.provider.requests.length;
			icmRoot.session.agent.onProviderRequestSnapshot = async (snapshot, signal) => {
				await originalSnapshot?.(snapshot, signal);
				snapshotId = snapshot.requestId;
				snapshotText = JSON.stringify(snapshot.context.messages);
				snapshotSeen.release();
				await releaseSnapshot.promise;
			};
			try {
				// This turn fails before provider dispatch; its owner-input intake is deferred to the next turn.
				world.systemOne.enterPhase("icm-dispatch-withdrawal", {});
				const held = icmRoot.session.prompt("Use the current dispatch preference.");
				await withDeadline(trace, "ICM dispatch snapshot", snapshotSeen.promise);
				expect(snapshotText).toContain("K-DISPATCH-PRIVATE");
				knowledge.forget(
					dispatchFact.id,
					1,
					[
						{
							sessionId: "prior-owner",
							sourceId: "dispatch/forget",
							quote: "Forget this preference",
							at: "2023-01-01T00:00:00.000Z",
						},
					],
					() => {},
				);
				releaseSnapshot.release();
				await withDeadline(trace, "ICM withdrawn dispatch settles", held);
				expect(
					world.provider.requests.slice(requestMark).filter((request) => request.model.id === "root"),
				).toHaveLength(0);
				const last = icmRoot.session.messages.at(-1);
				expect(last?.role === "assistant" ? last.stopReason : undefined).toBe("error");
				const entries = icmRoot.sessionManager.getEntries();
				expect(
					entries.filter((entry) => entry.type === "request_snapshot" && entry.requestId === snapshotId),
				).toHaveLength(1);
				expect(
					entries.filter((entry) => entry.type === "provider_request_terminal" && entry.requestId === snapshotId),
				).toMatchObject([{ outcome: "error" }]);
			} finally {
				releaseSnapshot.release();
				icmRoot.session.agent.onProviderRequestSnapshot = originalSnapshot;
			}
			world.provider.enqueue("root", {
				name: "icm-dispatch-withdrawal-control",
				check: (request) => expect(JSON.stringify(request.context.messages)).not.toContain("K-DISPATCH-PRIVATE"),
				reply: { content: [{ type: "text", text: "The withdrawn preference is absent." }] },
			});
			world.systemOne.enterPhase(
				"icm-dispatch-withdrawal-control",
				{ ...ICM_INTAKE_JUDGMENTS, carries_0: { kind: "noul", probability: 0.02 } },
				{
					expect: (request) => {
						const state = request.state as Record<string, unknown>;
						if ("owner_messages" in state)
							expect(state.owner_messages).toEqual(["Use the current dispatch preference."]);
					},
				},
			);
			await withDeadline(
				trace,
				"ICM dispatch withdrawal control",
				icmRoot.session.prompt("Continue with current knowledge."),
			);
			world.faultMatrix.witness("R10", { control: false });
			observeIcmHold();
			if (icmOverlapHolds > 0) {
				expect(
					icmOverlapHolds,
					"same-session overlap holds stay bounded by completed summary calls",
				).toBeLessThanOrEqual(icmSummaryReplies.length);
				expect(
					icmSummaryReplies.length,
					"observed overlap holds require completed physical summaries",
				).toBeGreaterThan(0);
				for (const reply of icmSummaryReplies) {
					expect(reply.stopReason, "each ICM summary reached its physical terminal").toBe("stop");
					const timestamp = new Date(reply.timestamp).toISOString();
					const receipts = icmRoot.sessionManager.getEntries().flatMap((entry) => {
						const report = resolveSemanticUsageEntry(entry)?.report;
						return report?.route === "history_summary" &&
							report.responseTimestamp === timestamp &&
							icmRoot.sessionManager.isEntryPersisted(entry.id)
							? [report]
							: [];
					});
					expect(receipts, "the observed physical response has exactly one persisted receipt").toEqual([
						expect.objectContaining({
							provider: reply.provider,
							model: reply.model,
							usage: expect.objectContaining({
								input: reply.usage.input,
								output: reply.usage.output,
								totalTokens: reply.usage.totalTokens,
							}),
						}),
					]);
				}
				for (let i = 0; i < icmOverlapHolds; i++) {
					const index = world.warnings.indexOf(icmHoldLine, icmWarningMark);
					expect(index).toBeGreaterThanOrEqual(icmWarningMark);
					world.warnings.splice(index, 1);
				}
			}
		} finally {
			observeIcmHold();
		}
		expect(await world.disposeSessionInBody(icmRoot.session), "the ICM root disposes cleanly").toBeUndefined();
		await verifyTurnRetrySpacing(world, `${icmAgentDir}-r10s`);
		await verifyFrameCacheLayout(world);
		await verifyRetainedProviderPrefix(world, `${icmAgentDir}-retained-prefix`);

		const r5ProviderId = "r5-oauth-401";
		const r5AuthPath = `${icmAgentDir}-r5-auth.json`;
		let r5RefreshAttempts = 0;
		registerOAuthProvider({
			id: r5ProviderId,
			name: "R5 OAuth 401 Recovery",
			login: async () => {
				throw new Error("unused");
			},
			refreshToken: async () => {
				r5RefreshAttempts += 1;
				throw new OAuthRefreshRejectedError(r5ProviderId, "revoked", "invalid_grant");
			},
			getApiKey: (cred) => cred.access,
		});
		try {
			const r5AuthFirst = AuthStorage.create(r5AuthPath);
			r5AuthFirst.set(r5ProviderId, {
				type: "oauth",
				access: "r5-rejected-access",
				refresh: "r5-refused-refresh",
				expires: Date.now() + 60_000,
			});
			const r5FirstRecovery = await r5AuthFirst.recoverRejectedOAuthApiKey(r5ProviderId, "r5-rejected-access");
			const r5AuthReloaded = AuthStorage.create(r5AuthPath);
			const r5PersistedCred = r5AuthReloaded.get(r5ProviderId);
			const r5SecondRecovery = await r5AuthReloaded.recoverRejectedOAuthApiKey(r5ProviderId, "r5-rejected-access");
			expect(
				{
					r5FirstRecovery,
					r5SecondRecovery,
					r5RefreshAttempts,
					persistedRefreshRefused: r5PersistedCred?.type === "oauth" ? r5PersistedCred.refreshRefused : undefined,
				},
				"401 OAuth access-token recovery persists refreshRefused to disk so a restarted AuthStorage never retries the refused refresh token",
			).toEqual({
				r5FirstRecovery: undefined,
				r5SecondRecovery: undefined,
				r5RefreshAttempts: 1,
				persistedRefreshRefused: true,
			});
		} finally {
			unregisterOAuthProvider(r5ProviderId);
			world.io.rmSync(r5AuthPath, { force: true });
		}

		trace.mark("root", "icm.continuous-chat-core");
	} finally {
		knowledge.close();
		world.io.rmSync(icmLongPath, { force: true });
	}
}

/** The scripted outage every failed attempt of the R10s leaf meets. */
const R10S_UNAVAILABLE = "HTTP 503 Service Unavailable: upstream overloaded";
/** How the adapter fails the leaf once all three of an attempt's requests met the outage. */
const R10S_STOPPED = `Continuous-chat compaction stopped (error): ${R10S_UNAVAILABLE}`;

/** Observe the real request boundary, prove no early retry, then release exactly one transport alarm. */
async function advanceIcmTransportBackoff(
	world: HarnessWorld,
	label: string,
	delayMs: number,
	requestMark: number,
	expectedSteps: readonly string[],
	nextStep: string,
	priorHandles: readonly number[] = [],
): Promise<void> {
	const steps = () => world.provider.reached.slice(requestMark).filter((step) => step.startsWith("worker-c:"));
	// Retry sleeps keep the process alive; the same-key accounting poll does not. Wait for a newly armed
	// retry handle without mistaking the older poll for the transport boundary.
	const stopWaiting = new AbortController();
	try {
		await withDeadline(
			world.trace,
			`${label} transport backoff armed`,
			(async () => {
				while (
					!world.timers
						.armedSnapshot("continuous-chat")
						.some((entry) => entry.keepAlive && entry.delayMs === delayMs && !priorHandles.includes(entry.handle))
				)
					await world.timers.nextArmed("continuous-chat", stopWaiting.signal);
			})(),
		);
	} finally {
		stopWaiting.abort();
	}
	expect(steps(), `${label}: only the requests before this backoff have run`).toEqual(expectedSteps);
	const transport = world.timers
		.armedSnapshot("continuous-chat")
		.find((entry) => entry.keepAlive && entry.delayMs === delayMs && !priorHandles.includes(entry.handle));
	expect(transport?.remainingMs, `${label}: the new transport delay has its full interval remaining`).toBe(delayMs);
	// Same-key accounting polls may share this timer owner with transport retry backoffs. They are allowed to fire,
	// but must not dispatch a provider request before the transport's own boundary.
	world.timers.advance("continuous-chat", delayMs - 1);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(steps(), `${label}: no provider request escapes the delay`).toEqual(expectedSteps);
	expect(
		world.timers.advance("continuous-chat", 1),
		`${label}: a retry or accounting poll is due at the boundary`,
	).toBeGreaterThan(0);
	await withDeadline(world.trace, `${label} retry reached`, world.provider.whenReached(nextStep, requestMark));
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(steps(), `${label}: the transport retry dispatches exactly one next request`).toEqual([
		...expectedSteps,
		nextStep,
	]);
}

type FrameMessage = ScriptedRequest["context"]["messages"][number];

/** The text blocks a request message carries, with the cache boundary each one is marked with. */
function frameTextBlocks(message: FrameMessage): Array<{ text: string; cacheBoundary?: boolean }> {
	if (typeof message.content === "string") return [{ text: message.content }];
	return message.content.flatMap((block) => (block.type === "text" ? [block] : []));
}

/** The index of the ICM chat view among a request's messages: the first user message holding a block with `icmCache`. */
function frameViewIndex(messages: readonly FrameMessage[]): number {
	return messages.findIndex(
		(message) =>
			message.role === "user" &&
			typeof message.content !== "string" &&
			message.content.some((block) => "icmCache" in block),
	);
}

/** The path legend a request's head carries: the message before the view whose first block opens with the frame header. */
function frameLegend(messages: readonly FrameMessage[]): FrameMessage | undefined {
	return messages
		.slice(0, frameViewIndex(messages))
		.find((message) => frameTextBlocks(message)[0]?.text.startsWith("PATH ALIASES (cumulative") === true);
}

/** The text blocks of a request's head, in wire order: everything before the view. */
function frameHeadTexts(messages: readonly FrameMessage[]): string[] {
	return messages
		.slice(0, frameViewIndex(messages))
		.flatMap((message) => frameTextBlocks(message).map((block) => block.text));
}

/**
 * The frame's cache layout (ICM stage 3). The carried head (the active skill record, then the path legend) leads the <chat>
 * view; every request of a turn carries the head its first request noted; the head and the view each end on a cache boundary;
 * and a legend that grows adds one text block for its new lines, so the blocks sent before stay byte-identical and the previous
 * turn's head breakpoint still prefix-matches. No live call: the scripted provider records each request's context.
 */
async function verifyFrameCacheLayout(world: HarnessWorld): Promise<void> {
	const trace = world.trace;
	const legMark = world.provider.reached.length;
	const agentDir = `${world.agentDir}-icm-frame`;
	const skillBody = "FRAME-PROBE-BODY";
	world.io.seed(
		`${agentDir}/skills/frame-probe/SKILL.md`,
		`---\nname: frame-probe\ndescription: "Use when probing the frame cache layout."\n---\n\n# Frame Probe\n\n${skillBody}\n`,
	);
	const pathX = projectPath("src", "features", "frame-probe", "configuration", "retry-x.ts");
	const pathY = projectPath("src", "features", "frame-probe", "configuration", "retry-y.ts");
	world.io.seed(pathX, "export const X = 1;\n");
	world.io.seed(pathY, "export const Y = 2;\n");
	const aliasOf = (request: ScriptedRequest, path: string): string => {
		const alias = legendAliasFor(request, path);
		if (alias === undefined) throw new Error(`${path} is not in the request-visible PATH ALIASES legend`);
		return alias;
	};
	const root = await world.createRootSession("root", {
		agentDir,
		sessionManager: world.createSessionManager(agentDir),
		settings: icmContinuousSettings(),
	});
	const captured: Record<"a1" | "a2" | "b1" | "b2", FrameMessage[]> = { a1: [], a2: [], b1: [], b2: [] };
	const capture = (slot: keyof typeof captured) => (request: ScriptedRequest) => {
		captured[slot] = structuredClone(request.context.messages);
	};
	let aliasX = "";
	let aliasY = "";

	// Turn 0 loads the skill (the carried head) and quotes the alias of X, which the view then carries.
	world.systemOne.enterPhase("frame-0", ICM_INTAKE_JUDGMENTS);
	world.provider.enqueue(
		"root",
		calls("frame-0-load", [
			{ id: "frame-load", name: "skill", arguments: { action: "load", names: ["frame-probe"] } },
		]),
		{
			name: "frame-0-reply",
			reply: (request) => {
				aliasX = aliasOf(request, pathX);
				return { content: [{ type: "text", text: `Noted ${aliasX}.` }] };
			},
		},
	);
	await withDeadline(trace, "frame turn 0", root.session.prompt(`Load the probe skill and note ${pathX}.`));
	await icmEndForegroundQuiet(world);
	await icmWaitForChatIdle(world, agentDir, 4);

	// Message 7 completes the 8-message chat. Nodes 0+4 and 4+4 are built without a call, but the joined text of messages 0-7
	// is over the 512-byte target, so node 0+8 needs one merge call. The reply is plain: the turn view keeps its leaf lines
	// (it collapses only past its high-water mark), so the merged node leaves every turn request of this leg unchanged.
	world.provider.enqueue("worker-c", {
		name: "frame-merge-0-4-4",
		check: (request) => {
			if (!JSON.stringify(request.context.messages).includes("Compaction: merge lines 0+4 and 4+4")) {
				throw new Error("worker-c did not receive the merge task for messages 0 to 7 of the frame chat");
			}
		},
		reply: {
			content: [{ type: "text", text: "pi: The frame chat loaded a probe skill and noted two path aliases." }],
		},
	});

	// Turn A mints Y and quotes its alias: the view of turn B carries that reply, so B's legend grows by Y.
	world.systemOne.enterPhase("frame-a", ICM_INTAKE_JUDGMENTS);
	world.provider.enqueue(
		"root",
		{
			...calls("frame-a-read", [{ id: "frame-read-y", name: "read", arguments: { path: pathY } }]),
			check: capture("a1"),
		},
		{
			name: "frame-a-reply",
			check: capture("a2"),
			reply: (request) => {
				aliasY = aliasOf(request, pathY);
				return { content: [{ type: "text", text: `Noted ${aliasY}.` }] };
			},
		},
	);
	await withDeadline(trace, "frame turn A", root.session.prompt(`Note ${pathY} for the record.`));
	await icmEndForegroundQuiet(world);
	await icmWaitForChatIdle(world, agentDir, 8);

	// Switch native models so turn B opens a fresh window over the same durable chat and alias table.
	await root.session.setModel(world.provider.model("worker-a"), { persistSettings: false });
	world.systemOne.enterPhase("frame-b", ICM_INTAKE_JUDGMENTS);
	world.provider.enqueue(
		"worker-a",
		{
			...calls("frame-b-read", [{ id: "frame-read-x", name: "read", arguments: { path: pathX } }]),
			check: capture("b1"),
		},
		{ name: "frame-b-reply", check: capture("b2"), reply: { content: [{ type: "text", text: "Done." }] } },
	);
	await withDeadline(trace, "frame turn B", root.session.prompt(`Read ${pathX} again.`));
	await icmEndForegroundQuiet(world);
	await icmWaitForChatIdle(world, agentDir, 12);

	const { a1, a2, b1, b2 } = captured;
	const viewA = frameViewIndex(a1);
	const viewB = frameViewIndex(b1);
	const legendA = frameLegend(a1);
	const legendB = frameLegend(b1);
	expect(
		{ viewA: viewA >= 0, viewB: viewB >= 0, legendA: legendA !== undefined, legendB: legendB !== undefined },
		"the requests carry the view, and turns A and B each carry a path legend",
	).toEqual({ viewA: true, viewB: true, legendA: true, legendB: true });
	const legendTextOf = (message: FrameMessage): string =>
		frameTextBlocks(message)
			.map((block) => block.text)
			.join("");
	const legendLinesB = legendTextOf(legendB!).split("\n");
	expect(
		a2.slice(0, viewA + 2),
		"C1: turn A's second request carries the head, view and state of its first request",
	).toEqual(a1.slice(0, viewA + 2));
	expect(
		b2.slice(0, viewB + 2),
		"C1: turn B's second request carries the head, view and state of its first request",
	).toEqual(b1.slice(0, viewB + 2));
	expect(
		frameHeadTexts(b1).slice(0, frameHeadTexts(a1).length),
		"C2: the head blocks turn A sent are a prefix of turn B's head, byte for byte",
	).toEqual(frameHeadTexts(a1));
	expect(
		{
			legendAppendOnly: legendTextOf(legendB!).startsWith(legendTextOf(legendA!)),
			listsAliasOfA: legendLinesB.some((line) => line.startsWith(`${aliasY}=`)),
			listsAliasOfX: legendLinesB.some((line) => line.startsWith(`${aliasX}=`)),
		},
		"C3: turn B's legend starts with turn A's legend and lists the alias turn A minted",
	).toEqual({ legendAppendOnly: true, listsAliasOfA: true, listsAliasOfX: true });
	const aViewBlocks = frameTextBlocks(a1[viewA]!);
	const bViewBlocks = frameTextBlocks(b1[viewB]!);
	const aBoundary = aViewBlocks.findLastIndex((block) => block.cacheBoundary === true);
	expect(aBoundary, "turn A's view has a stable block to compare").toBeGreaterThanOrEqual(0);
	expect(
		bViewBlocks.slice(0, aBoundary + 1).map((block) => block.text),
		"C4: turn A's stable view blocks are a prefix of turn B's",
	).toEqual(aViewBlocks.slice(0, aBoundary + 1).map((block) => block.text));
	expect(
		{
			headHasSkill: JSON.stringify(b1.slice(0, viewB)).includes(skillBody),
			turnHasSkill: JSON.stringify(b1.slice(viewB + 2)).includes(skillBody),
		},
		"C5: the skill record rides turn B's head, not its own messages",
	).toEqual({ headHasSkill: true, turnHasSkill: false });
	const boundariesOf = (message: FrameMessage): boolean[] =>
		frameTextBlocks(message).map((block) => block.cacheBoundary === true);
	expect(
		{
			legend: boundariesOf(legendB!),
			view: bViewBlocks.map((block) => block.cacheBoundary === true),
			all: b1.reduce(
				(count, message) => count + frameTextBlocks(message).filter((block) => block.cacheBoundary === true).length,
				0,
			),
		},
		"C7: turn B's request marks exactly two boundaries: the legend's last block and the view's last stable block",
	).toEqual({ legend: [false, true], view: [false, true, false], all: 2 });
	expect(boundariesOf(legendA!), "C7: turn A's legend is one block, marked by its boundary").toEqual([true]);
	expect(
		world.provider.reached.slice(legMark).filter((step) => step.startsWith("worker-c:")),
		"the frame leg's only summary request is the merge of messages 0 to 7: turns 0, A and B make no other compaction call",
	).toEqual(["worker-c:frame-merge-0-4-4"]);
	expect(await world.disposeSessionInBody(root.session), "the frame-layout root disposes cleanly").toBeUndefined();
}

/** The scripted provider witnesses the actual native context after session and kernel admission. */
async function verifyRetainedProviderPrefix(world: HarnessWorld, agentDir: string): Promise<void> {
	const root = await world.createRootSession("root", {
		agentDir,
		sessionManager: world.createSessionManager(agentDir),
		settings: icmContinuousSettings(),
	});
	const firstPath = projectPath("src", "features", "provider-prefix", "configuration", "original.ts");
	const nextPath = projectPath("src", "features", "provider-prefix", "configuration", "follow-up.ts");
	world.io.seed(firstPath, "export const original = 1;\n");
	world.io.seed(nextPath, "export const next = 2;\n");
	let firstRequest: ScriptedRequest["context"] | undefined;
	let firstResponse: FrameMessage | undefined;
	let firstAlias: string | undefined;
	world.provider.enqueue("root", {
		name: "retained-prefix-first",
		reply: (request) => {
			firstRequest = request.context;
			firstAlias = legendAliasFor(request, firstPath);
			if (firstAlias === undefined) throw new Error("The first request must explain the alias it uses.");
			return { content: [{ type: "text", text: `Original file: ${firstAlias}.` }] };
		},
		onTerminal: (_request, response) => {
			firstResponse = response;
		},
	});
	world.systemOne.enterPhase("retained-prefix-first", {});
	await withDeadline(
		world.trace,
		"retained prefix first turn",
		root.session.prompt(`Note file ${firstPath} for later.`),
	);
	await icmEndForegroundQuiet(world);
	await icmWaitForChatIdle(world, agentDir, 2);

	world.provider.enqueue("root", {
		name: "retained-prefix-follow-up",
		check: (request) => {
			if (!firstRequest || !firstResponse || firstAlias === undefined)
				throw new Error("The first native request and response were not captured.");
			const previous = firstRequest.messages;
			const messages = request.context.messages;
			expect(request.context.systemPrompt).toBe(firstRequest.systemPrompt);
			expect(request.context.tools).toEqual(firstRequest.tools);
			expect(messages.slice(0, previous.length), "the accepted native request is the exact wire prefix").toEqual(
				previous,
			);
			expect(messages[previous.length], "the prior native response is the next message").toEqual(firstResponse);
			expect(
				frameTextBlocks(messages[previous.length + 1]!),
				"the follow-up's live state immediately follows the prior response",
			).toEqual([
				{ type: "text", text: expect.stringMatching(/^Current time: /) },
				{ type: "text", text: "Previous turn: chat IDs 0 through 1." },
			]);
			expect(legendAliasFor(request, firstPath)).toBe(firstAlias);
			const nextAlias = legendAliasFor(request, nextPath);
			expect(nextAlias).toMatch(/^p\//);
			expect(nextAlias).not.toBe(firstAlias);
			expect(
				messages
					.slice(previous.length + 2)
					.flatMap((message) => frameTextBlocks(message).map((block) => block.text)),
			).toContain(`Note file ${nextAlias} as well.`);
		},
		reply: { content: [{ type: "text", text: "Both files are noted." }] },
	});
	world.systemOne.enterPhase("retained-prefix-follow-up", {
		...ICM_INTAKE_JUDGMENTS,
		carries_0: { kind: "noul", probability: 0.02 },
	});
	await withDeadline(
		world.trace,
		"retained prefix follow-up turn",
		root.session.prompt(`Note file ${nextPath} as well.`),
	);
	await icmEndForegroundQuiet(world);
	await icmWaitForChatIdle(world, agentDir, 4);
	expect(await world.disposeSessionInBody(root.session)).toBeUndefined();
}

/**
 * R10s: after transport recovery is exhausted, a failed leaf is retried by later arrivals, never by an alarm and never by making
 * a root turn wait, on a fresh chat whose only model-generated leaf is message 1. Each scheduler attempt permits three worker-c
 * requests with 2s/4s transport backoffs. The control: after exhaustion, no later arrival means the leaf stays blocked and arms nothing.
 * A failed leaf is eligible again only after several arrivals (messages and turn starts), and twice as many after each further
 * failure, so one follow-up turn does not retry it. Once enough turns have passed, the retry runs in the background after the
 * foreground quiet window while the root turns proceed on the pending reference; it fails again and stays blocked for longer.
 * The following turns retry it once more and publish it.
 */
async function verifyTurnRetrySpacing(world: HarnessWorld, agentDir: string): Promise<void> {
	const trace = world.trace;
	const label = "r10s";
	const failedLine = `Continuous-chat compaction 1+1 failed: ${R10S_STOPPED}`;
	const accountingHoldLine = "Memory summaries wait for response usage accounting to recover.";
	const longReply = `R10S-SPACING-${"s".repeat(600)}`;
	const leafTask = (request: ScriptedRequest): void => {
		if (!JSON.stringify(request.context.messages).includes("R10S-SPACING-")) {
			throw new Error("worker-c did not receive the R10s leaf task");
		}
	};
	const unavailable = (name: string): ScriptStep => ({
		...fail(`${label}-${name}`, R10S_UNAVAILABLE),
		check: leafTask,
	});
	const workerSteps = (mark: number): string[] =>
		world.provider.reached.slice(mark).filter((step) => step.startsWith("worker-c:"));
	const root = await world.createRootSession("root", {
		agentDir,
		sessionManager: world.createSessionManager(agentDir),
		settings: icmContinuousSettings(),
	});
	const store = icmContinuousStore(agentDir);

	// Turn A logs message 0 (an exact leaf) and message 1, whose leaf fails with no turn waiting on it.
	const warningMark = world.warnings.length;
	// The failure is disclosed on a later turn than the scheduler's blocked state is saved: each count is waited on by itself.
	const failuresDisclosed = (count: number): Promise<void> =>
		withDeadline(
			trace,
			`R10s failure ${count} disclosed`,
			world.whenWarnings(warningMark, (seen) => seen.filter((line) => line === failedLine).length >= count),
		);
	const reachedMark = world.provider.reached.length;
	world.provider.enqueue("worker-c", unavailable("idle-a"), unavailable("idle-b"), unavailable("idle-c"));
	world.provider.enqueue("root", {
		name: `${label}-turn-a`,
		reply: { content: [{ type: "text", text: longReply }] },
	});
	// Turn A uses no tool, so its owner words are settled by the next submission: the carries_0 screen and the owner-policy classification are scripted on turn B.
	world.systemOne.enterPhase(`${label}-turn-a`, {});
	await withDeadline(trace, "R10s turn A", root.session.prompt("Record the R10s spacing reply."));
	await icmEndForegroundQuiet(world);
	await advanceIcmTransportBackoff(
		world,
		"R10s idle first retry",
		2000,
		reachedMark,
		["worker-c:r10s-idle-a"],
		"worker-c:r10s-idle-b",
	);
	await advanceIcmTransportBackoff(
		world,
		"R10s idle second retry",
		4000,
		reachedMark,
		["worker-c:r10s-idle-a", "worker-c:r10s-idle-b"],
		"worker-c:r10s-idle-c",
	);
	await withDeadline(
		trace,
		"R10s leaf 1 blocked",
		world.io.waitForMutation(() => {
			const queue = icmReadScheduler(world, store);
			return queue !== undefined && queue.running === 0 && queue.readyLeaves === 0 && queue.blocked === 1;
		}),
		60_000,
	);
	await failuresDisclosed(1);
	const assertOrdinaryRetry = (attempts: number): void => {
		const row = world.guard.peekSqlite(
			store.queueDatabase,
			"SELECT status, attempts, retry_after FROM work WHERE level = 0 AND ordinal = 1",
		)?.[0];
		expect(row).toMatchObject({ status: "blocked", attempts });
		expect(Number(row?.retry_after), "ordinary transport failure has a finite retry generation").toBeLessThan(
			Number.MAX_SAFE_INTEGER,
		);
		expect(
			world.guard.peekSqlite(
				store.queueDatabase,
				"SELECT level, ordinal FROM recovery_only WHERE level = 0 AND ordinal = 1",
			),
			"an ordinary transport failure does not create a recovery-only hold",
		).toEqual([]);
	};
	assertOrdinaryRetry(1);
	expect(
		{
			armed: world.timers.armedDelays("continuous-chat"),
			steps: workerSteps(reachedMark),
			warnings: world.warnings.slice(warningMark),
		},
		"a leaf that fails with no turn waiting arms no retry alarm",
	).toEqual({
		armed: [],
		steps: [`worker-c:${label}-idle-a`, `worker-c:${label}-idle-b`, `worker-c:${label}-idle-c`],
		warnings: [failedLine],
	});
	world.faultMatrix.witness("R10s", { control: true });

	// A failed leaf stays blocked until enough arrivals have passed (the backoff), then its retry runs in the background after the
	// foreground quiet window, never inside a turn and never making one wait. The retry is held at its first request until every
	// arrival is in, so the order is the same on every run.
	const leafRow = (): Record<string, unknown> | undefined =>
		world.guard.peekSqlite(
			store.queueDatabase,
			"SELECT status, attempts, retry_after, reason, last_action FROM work WHERE level = 0 AND ordinal = 1",
		)?.[0];
	const generation = (): number | undefined => {
		const meta = world.guard.peekSqlite(store.queueDatabase, "SELECT body FROM meta WHERE id = 1")?.[0];
		return meta === undefined ? undefined : (JSON.parse(String(meta.body)) as { generation: number }).generation;
	};
	const dueForRetry = (): boolean => {
		const retryAfter = leafRow()?.retry_after;
		const now = generation();
		return retryAfter !== undefined && now !== undefined && Number(retryAfter) < now;
	};
	const turnJudgments = { ...ICM_INTAKE_JUDGMENTS, carries_0: { kind: "noul", probability: 0.02 } } as const;
	let messages = 2;
	/** One short follow-up turn: its two messages and its start are the only arrivals, and it asks for no summary of its own. */
	const followUp = async (name: string, check?: (request: ScriptedRequest) => void, track = "root"): Promise<void> => {
		world.provider.enqueue(track, {
			name: `${label}-${name}`,
			...(check === undefined ? {} : { check }),
			reply: { content: [{ type: "text", text: "Done." }] },
		});
		// The previous turn used no tool: its owner words are settled by this submission.
		world.systemOne.enterPhase(`${label}-${name}`, turnJudgments);
		await withDeadline(trace, `R10s ${name}`, root.session.prompt(`Answer after the R10s ${name}.`));
		expect(
			root.session.messages.findLast((message) => message.role === "assistant"),
			`R10s ${name} answered`,
		).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "Done." }],
		});
		await icmEndForegroundQuiet(world);
		messages += 2;
		await withDeadline(
			trace,
			`R10s ${name} messages logged`,
			world.io.waitForMutation(() => icmReadScheduler(world, store)?.totalMessages === messages),
			60_000,
		);
	};
	const retryHeld = createBarrier();
	const turnMark = world.provider.reached.length;
	world.provider.enqueue(
		"worker-c",
		{ ...unavailable("arrival-a"), gate: retryHeld.promise },
		unavailable("arrival-b"),
		unavailable("arrival-c"),
	);
	let turnsToFirstRetry = 0;
	const waits: string[] = [];
	const unsubscribe = root.session.subscribe((event) => {
		if (event.type === "continuous_chat_prefix_wait") {
			waits.push(`${event.phase} ${event.built}/${event.needed}/${event.failed}`);
		}
	});
	try {
		await followUp("turn-b1");
		turnsToFirstRetry = 1;
		expect(
			dueForRetry(),
			"one turn's arrivals do not make the failed leaf eligible again: its retry waits for more",
		).toBe(false);
		while (!dueForRetry() && turnsToFirstRetry < 10) await followUp(`turn-b${++turnsToFirstRetry}`);
		unsubscribe();
		expect(dueForRetry(), "enough arrivals make the failed leaf eligible again").toBe(true);
		await withDeadline(
			trace,
			"R10s retry running with every follow-up arrival absorbed",
			world.io.waitForMutation(() => {
				const queue = icmReadScheduler(world, store);
				return queue !== undefined && queue.totalMessages === messages && queue.running === 1;
			}),
			60_000,
		);
		// The claim is saved before the request is made: the request held at its gate is waited on by itself.
		await withDeadline(
			trace,
			"R10s retry request reached and held",
			world.provider.whenReached(`worker-c:${label}-arrival-a`, turnMark),
		);
		// The request is deliberately held after dispatch. Its per-key accounting slot makes concurrent summary
		// admission wait once; that 2s poll is separate from the transport backoff after this request is released.
		await withDeadline(
			trace,
			"R10s in-flight summary accounting hold",
			world.whenWarnings(warningMark, (seen) => seen.includes(accountingHoldLine)),
		);
		expect(
			await withDeadline(trace, "R10s in-flight accounting poll armed", world.timers.whenArmed("continuous-chat")),
			"the same-key in-flight accounting poll has its bounded 2s delay",
		).toBe(2000);
		expect(
			world.timers.advance("continuous-chat", 2000),
			"the same-key accounting poll fires while arrival-a remains held",
		).toBe(1);
		// The pump may still be awaiting local work lookup when this timer fires.
		await withDeadline(trace, "R10s held accounting poll rearmed", world.timers.whenArmed("continuous-chat"));
		expect(
			world.timers.armedDelays("continuous-chat"),
			"the held request keeps one bounded accounting poll armed",
		).toEqual([2000]);
		expect(
			workerSteps(turnMark),
			"an accounting poll cannot dispatch a second provider request while arrival-a owns the slot",
		).toEqual([`worker-c:${label}-arrival-a`]);
		expect(
			{
				waits,
				armed: world.timers.armedDelays("continuous-chat"),
				steps: workerSteps(turnMark),
				warnings: world.warnings.slice(warningMark),
			},
			"the root turns were answered while the leaf waited: one same-key accounting poll, no overlapping provider request, and no new failure yet",
		).toEqual({
			waits: [],
			armed: [2000],
			steps: [`worker-c:${label}-arrival-a`],
			warnings: [failedLine, accountingHoldLine],
		});
		const generationBeforeFailure = generation();
		const priorHandles = world.timers.armedSnapshot("continuous-chat").map((entry) => entry.handle);
		retryHeld.release();
		await advanceIcmTransportBackoff(
			world,
			"R10s arrival first retry",
			2000,
			turnMark,
			["worker-c:r10s-arrival-a"],
			"worker-c:r10s-arrival-b",
			priorHandles,
		);
		await advanceIcmTransportBackoff(
			world,
			"R10s arrival second retry",
			4000,
			turnMark,
			["worker-c:r10s-arrival-a", "worker-c:r10s-arrival-b"],
			"worker-c:r10s-arrival-c",
		);
		await withDeadline(
			trace,
			"R10s retry failed",
			world.io.waitForMutation(() => {
				const queue = icmReadScheduler(world, store);
				return queue !== undefined && queue.running === 0 && queue.blocked === 1;
			}),
			60_000,
		);
		await failuresDisclosed(2);
		assertOrdinaryRetry(2);
		expect(
			{
				armed: world.timers.armedDelays("continuous-chat"),
				steps: workerSteps(turnMark),
				warnings: world.warnings.slice(warningMark),
				row: leafRow(),
				dueForRetry: dueForRetry(),
				generationUnchanged: generation() === generationBeforeFailure,
			},
			"the retried leaf fails again, stays blocked until enough later arrivals, and arms no alarm",
		).toEqual({
			armed: [],
			steps: [`worker-c:${label}-arrival-a`, `worker-c:${label}-arrival-b`, `worker-c:${label}-arrival-c`],
			warnings: [failedLine, accountingHoldLine, failedLine],
			row: expect.objectContaining({ status: "blocked", attempts: 2, reason: R10S_STOPPED, last_action: "fail" }),
			dueForRetry: false,
			generationUnchanged: true,
		});
	} finally {
		unsubscribe();
		// The held request must never outlive a failed assertion: teardown joins it.
		retryHeld.release();
	}

	// The following turns are the arrivals that make the blocked leaf eligible once more (twice as many as before), and the retry
	// that follows publishes the summary.
	const recoveryMark = world.provider.reached.length;
	const recoveryHeld = createBarrier();
	world.provider.enqueue("worker-c", {
		name: `${label}-recovered`,
		check: leafTask,
		gate: recoveryHeld.promise,
		reply: { content: [{ type: "text", text: "pi: R10s spacing reply." }] },
	});
	const prefixInterrupted = (request: ScriptedRequest): void => {
		const blocks = chatBlocks(request);
		const first = blocks[0] as ContinuousChatCacheTextContent;
		expect(first, "a held summary interrupts the stable prefix inside a complete block").toMatchObject({
			icmCache: { stablePrefixLineCount: 1 },
		});
		const lines = first.icmCache.lines;
		const rows = blocks
			.map(({ text }) => text)
			.join("")
			.split("\n")
			.slice(1, -1);
		expect(lines.slice(0, 2)).toMatchObject([
			{ level: 0, ordinal: 0 },
			{ level: 0, ordinal: 1 },
		]);
		expect(rows[0]).toBe("0+1|user: Record the R10s spacing reply.");
		expect(rows[1]).toContain("not summarized yet");
		expect(lines.length).toBeGreaterThanOrEqual(4);
		expect(rows).toHaveLength(lines.length);
		// Newly pending siblings can occupy one aligned row instead of two leaves; the rendered rows
		// and their provenance must still cover every past message in order.
		let nextMessage = 0;
		for (const [index, row] of lines.entries()) {
			const count = 2 ** row.level;
			expect(row.ordinal * count, "rendered ranges have no gaps or overlaps").toBe(nextMessage);
			expect(rows[index]?.startsWith(`${nextMessage}+${count}|`), "each row names its metadata range").toBe(true);
			nextMessage += count;
		}
		expect(nextMessage, "the pending view covers the whole pinned chat").toBe(messages);
		expect(
			blocks.some((block) => block.cacheBoundary),
			"no marked block may include the pending summary",
		).toBe(false);
	};
	let turnsToSecondRetry = 0;
	try {
		while (turnsToSecondRetry === 0 || (!dueForRetry() && turnsToSecondRetry < 16)) {
			// Each check exercises the newly built view while the leaf is pending, across native model boundaries.
			const track = ++turnsToSecondRetry % 2 === 1 ? "worker-a" : "root";
			await root.session.setModel(world.provider.model(track), { persistSettings: false });
			await followUp(`turn-c${turnsToSecondRetry}`, prefixInterrupted, track);
		}
		expect(dueForRetry(), "enough arrivals make the leaf eligible once more").toBe(true);
		expect(turnsToSecondRetry, "each further failure doubles the arrivals the retry waits for").toBeGreaterThan(
			turnsToFirstRetry,
		);
	} finally {
		recoveryHeld.release();
	}
	await icmWaitForChatIdle(world, agentDir, messages, (_records, nodes) =>
		nodes.some((node) => node.level === 0 && node.ordinal === 1),
	);
	expect(
		{
			armed: world.timers.armedDelays("continuous-chat"),
			steps: workerSteps(recoveryMark),
			warnings: world.warnings.slice(warningMark),
			row: leafRow(),
		},
		"the later arrivals retry the blocked leaf once and publish it, with no alarm and no further failure",
	).toEqual({
		armed: [],
		steps: [`worker-c:${label}-recovered`],
		warnings: [failedLine, accountingHoldLine, failedLine],
		row: undefined,
	});
	// This exact warning was asserted in this scenario; leave unrelated warnings for the world-level gate.
	const holdWarningIndex = world.warnings.indexOf(accountingHoldLine, warningMark);
	expect(holdWarningIndex).toBeGreaterThanOrEqual(warningMark);
	world.warnings.splice(holdWarningIndex, 1);
	world.faultMatrix.witness("R10s", { control: false });
	expect(await world.disposeSessionInBody(root.session), "the R10s root disposes cleanly").toBeUndefined();
	trace.mark("root", "icm.r10s-turn-retry-spacing");
}
