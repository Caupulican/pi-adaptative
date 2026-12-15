import "../builtin-install.ts";
import { expect, vi } from "vitest";
import type { AgentSession } from "../../../../src/core/agent-session.ts";
import { displayNameFor } from "../../../../src/core/delegation/bot-naming.ts";
import { LEADER_OUTCOME_CUSTOM_TYPE } from "../../../../src/core/delegation/leader-controller.ts";
import { parentInputMetadataOfMessage } from "../../../../src/kernel/session/parent-input-ledger.ts";
import type { SessionManager } from "../../../../src/kernel/session/session-manager.ts";
import { createBarrier, HARNESS_PROVIDER } from "../scripted-provider.ts";
import { type HarnessWorld, withDeadline } from "../session-fixture.ts";
import { deliveredLines } from "./journey-5-shared.ts";
import {
	acceptedJson,
	assertSeen,
	botRecord,
	carries,
	delegationOf,
	enqueueBot,
	enqueueRoot,
	loadBotToolStep,
	MODEL_ID,
	modelOf,
	offeredActions,
	offeredTools,
	opensLeaderOutcome,
	PHASE_JUDGMENTS,
	reached,
	TRACK,
} from "./journey-7-shared.ts";

const LEADER = "chief";
const LEADER_SOUL = "You lead a goal for the orchestrator, split it into parts, and report once at the end.";
const LEADER_FRAGMENT = "split it into parts, and report once at the end";
const GOAL = "Report the retry limit and the request timeout.";

const HELPER_SOUL = "You answer arithmetic questions with one short sentence.";
/** The root names the leader's new bot by purpose; the harness derives the id from this line. */
const HELPER_DESCRIPTION = "Answers arithmetic questions";
/** What the leader asks the orchestrator for: only the orchestrator creates bots, a leader's included. */
const HELPER_REQUEST = "I need a bot that answers arithmetic questions.";
/** The orchestrator's answer to the leader, after it created the bot for it. */
const HELPER = "answers-arithmetic-questions";
const ROOT_ANSWER = `Your bot ${HELPER} is ready.`;
const HELPER_TASK = "How many days are in a week?";
const HELPER_ANSWER = "Seven.";
const LEADER_REPORT = "Both answers are in: the retry limit is three and the request timeout is two.";

const HELPER_SECOND_TASK = "Ask the leader for a bot that reads time zones.";
const HELPER_ASK = "Can I have a bot that reads time zones?";
/** What the owner writes the leader before its bot calls: it keeps the leader's runtime live for the bot's message. */
const LEADER_AWAKE = "Stay with your bot's questions.";
/** An owned helper gets an escalation route only while its leader's goal is running. */
const ASK_YOUR_LEADER = `You cannot create bots. Ask your leader ${LEADER} for a new one with bot_message.`;

const WAITING = "Waiting.";
/** What the leader answers its bot's question with; the root reads it in the handoff of that turn. */
const LEADER_NOTED = "The question is noted.";

/**
 * Legs 3, 4 and 5a: the owner marks a bot a standing leader, the root hands it a goal, and the leader asks the root for a
 * bot with ask_root and ends its turn; the goal stays open, the root creates the bot for the leader (`bot create`
 * forLeader) and tells it so, and the leader runs that bot under the goal while the root hears nothing more. At the end
 * the root is told once, by the goal's outcome notice. After the goal ends the helper still reaches the standing leader as
 * an ordinary peer, without acting on behalf of the closed goal.
 */
export async function runJourney7LeaderPhase(world: HarnessWorld): Promise<void> {
	const trace = world.trace;
	const sessionManager = world.createSessionManager();
	const { session } = await world.createRootSession(MODEL_ID.root, { sessionManager });
	try {
		await runLeg(world, session, sessionManager);
	} finally {
		expect(await world.disposeSessionInBody(session), "the leader session disposes cleanly").toBeUndefined();
	}
	trace.mark("root", "j7.leader");
}

async function runLeg(world: HarnessWorld, session: AgentSession, manager: SessionManager): Promise<void> {
	const trace = world.trace;
	// The owner makes a standing leader: a bot of its own, then the one flag only the owner sets (`/bot lead`).
	session.upsertPersistentBot({
		agentId: LEADER,
		displayName: displayNameFor(LEADER),
		provider: HARNESS_PROVIDER,
		modelId: MODEL_ID.leader,
		soul: LEADER_SOUL,
		createdBy: "owner",
	});
	session.upsertPersistentBot({ agentId: LEADER, leader: true });

	const seen = {
		leadResult: {} as Record<string, unknown>,
		leadText: "",
		brief: {} as Record<string, unknown>,
		actionNames: [] as string[],
		helperCreated: {} as Record<string, unknown>,
		asked: {} as Record<string, unknown>,
		leaderToldOfBot: false,
		rootAsk: {} as Record<string, unknown>,
		leaderSend: undefined as Record<string, unknown> | undefined,
		helperSent: {} as Record<string, unknown>,
		helperId: "",
		reportCarriedAnswer: false,
		helperActions: [] as string[],
		helperToldToAskLeader: false,
		leaderHeard: {} as Record<string, unknown>,
		wakeLines: [] as string[],
	};
	const rootRequestsBefore = world.provider.requests.filter((request) => request.model.id === MODEL_ID.root).length;
	/** Released by the leader's request that carries its bot's question: the step is reached earlier, by the owner's words. */
	const leaderHeardAsk = createBarrier();
	/** Released by the root's turn for the leader's last turn, the one its bot's message started. */
	const rootToldOfLeaderTurn = createBarrier();

	enqueueBot(
		world,
		TRACK.leader,
		MODEL_ID.leader,
		LEADER_FRAGMENT,
		{
			name: "j7-chief-brief",
			check: (request) => {
				const brief = request.context.messages.map((message) => JSON.stringify(message)).join("\n");
				seen.actionNames = offeredActions(request, "bot_message");
				seen.brief = {
					offersBotMessage: offeredTools(request).includes("bot_message"),
					opensAsLeader: brief.includes("The orchestrator has made you the leader of this goal."),
					carriesGoal: brief.includes("Goal:") && brief.includes(GOAL),
					statesReadOnly: brief.includes("This goal is read-only: neither you nor your bots change files."),
					statesHowToLead: brief.includes("How to lead: split the goal into parts"),
					offersDelegation: brief.includes("You may hand a part of the goal to a leader of your own"),
				};
			},
			// The question is put once the root's turn that handed the goal over has its result, so it starts a turn of its own.
			gate: world.provider.whenReached(reached(TRACK.root, "j7-lead-result")),
			reply: {
				content: [
					{
						type: "toolCall",
						id: "j7-chief-ask-1",
						name: "bot_message",
						arguments: { action: "ask_root", message: HELPER_REQUEST },
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			// The leader ends its turn with the question open: the goal waits for the answer, not settled by this end.
			name: "j7-chief-asked",
			check: (request) => {
				const asked = acceptedJson(request, "bot_message");
				seen.asked = { askId: typeof asked.askId === "string", goalOpen: delegationOf(session, LEADER).state };
			},
			reply: { content: [{ type: "text", text: WAITING }] },
		},
		{
			name: "j7-chief-told",
			// The answer is sent once the root's own turn has the ask's result, so the goal's end cannot reach that turn.
			gate: world.provider.whenReached(reached(TRACK.root, "j7-root-asked")),
			check: (request) => {
				seen.leaderToldOfBot = carries(request, ROOT_ANSWER);
			},
			reply: {
				content: [
					{
						type: "toolCall",
						id: "j7-chief-send-1",
						name: "bot_message",
						arguments: { action: "send", agentId: HELPER, message: HELPER_TASK },
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "j7-chief-wait",
			maxRequests: 8,
			until: (request) => carries(request, HELPER_ANSWER),
			reply: (request) => {
				// The step's first request carries the result of the leader's send to the bot it made.
				seen.leaderSend ??= acceptedJson(request, "bot_message");
				if (!carries(request, HELPER_ANSWER)) return { content: [{ type: "text", text: WAITING }] };
				seen.reportCarriedAnswer = true;
				return { content: [{ type: "text", text: LEADER_REPORT }] };
			},
		},
		{
			name: "j7-chief-hears-helper",
			maxRequests: 8,
			until: (request) => carries(request, HELPER_ASK),
			reply: (request) => {
				if (!carries(request, HELPER_ASK)) return { content: [{ type: "text", text: WAITING }] };
				seen.leaderHeard = {
					carriesAsk: true,
					carriesHelperId: carries(request, `bot=${HELPER}`),
				};
				leaderHeardAsk.release();
				return { content: [{ type: "text", text: LEADER_NOTED }] };
			},
		},
	);
	enqueueBot(
		world,
		TRACK.helper,
		MODEL_ID.helper,
		HELPER_SOUL,
		{
			name: "j7-helper-first",
			check: (request) => {
				const prompt = request.context.systemPrompt ?? "";
				const tool = (request.context.tools ?? []).find((candidate) => candidate.name === "bot_message");
				seen.helperToldToAskLeader = tool?.description.includes(ASK_YOUR_LEADER) === true;
				seen.helperCreated = {
					...seen.helperCreated,
					firstTask: carries(request, HELPER_TASK),
					opensWithOwnSoul: prompt.includes(HELPER_SOUL),
					carriesLeaderSoul: prompt.includes(LEADER_SOUL),
				};
			},
			reply: { content: [{ type: "text", text: HELPER_ANSWER }] },
		},
		{
			name: "j7-helper-send-ask",
			check: (request) => {
				// The closed goal no longer directs the helper to a particular leader for new bots.
				const tool = (request.context.tools ?? []).find((candidate) => candidate.name === "bot_message");
				seen.helperActions = offeredActions(request, "bot_message");
				expect(tool?.description).not.toContain(ASK_YOUR_LEADER);
				expect(tool?.description).toContain("Ask an available leader or name the need in your result.");
			},
			reply: {
				content: [
					{
						type: "toolCall",
						id: "j7-helper-send-2",
						name: "bot_message",
						arguments: { action: "send", agentId: LEADER, message: HELPER_ASK },
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "j7-helper-second-done",
			check: (request) => {
				const sent = acceptedJson(request, "bot_message");
				seen.helperSent = {
					accepted: typeof sent.messageId === "string",
					started: sent.started,
					steering: sent.steering,
				};
			},
			reply: { content: [{ type: "text", text: "The leader was told." }] },
		},
	);

	enqueueRoot(
		world,
		loadBotToolStep("j7-leader-load"),
		{
			name: "j7-lead-call",
			check: (request) => {
				if (!offeredTools(request).includes("bot"))
					throw new Error(`the root is not offered bot: ${offeredTools(request).join(", ")}`);
			},
			reply: {
				content: [
					{
						type: "toolCall",
						id: "j7-lead-call-1",
						name: "bot",
						arguments: { action: "lead", goal: GOAL, agentId: LEADER },
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "j7-lead-result",
			check: (request) => {
				const result = acceptedJson(request, "bot");
				seen.leadResult = result;
				seen.leadText = JSON.stringify(result);
			},
			reply: { content: [{ type: "text", text: "The goal is running." }] },
		},
		{
			// The leader's question starts a turn of the root's own: the root creates the bot for that leader.
			name: "j7-root-hears-ask",
			check: (request) => {
				if (!carries(request, HELPER_REQUEST))
					throw new Error("the root's turn does not carry the leader's question");
			},
			reply: {
				content: [
					{
						type: "toolCall",
						id: "j7-root-create-1",
						name: "bot",
						arguments: {
							action: "create",
							description: HELPER_DESCRIPTION,
							soul: HELPER_SOUL,
							model: modelOf(MODEL_ID.helper),
							forLeader: LEADER,
						},
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "j7-root-create",
			check: (request) => {
				seen.helperCreated = acceptedJson(request, "bot");
				seen.helperId = String(seen.helperCreated.agentId ?? "");
			},
			reply: {
				content: [
					{
						type: "toolCall",
						id: "j7-root-ask-1",
						name: "bot",
						arguments: { action: "ask", agentId: LEADER, message: ROOT_ANSWER },
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "j7-root-asked",
			check: (request) => {
				seen.rootAsk = acceptedJson(request, "bot");
			},
			reply: { content: [{ type: "text", text: "The leader has its bot." }] },
		},
		{
			name: "j7-lead-outcome",
			maxRequests: 8,
			until: (request) => deliveredLines(request).some(opensLeaderOutcome(LEADER)),
			reply: (request) => {
				const lines = deliveredLines(request);
				if (!lines.some(opensLeaderOutcome(LEADER))) {
					return { content: [{ type: "text", text: "Nothing to read yet." }] };
				}
				seen.wakeLines = lines;
				return { content: [{ type: "text", text: "Noted." }] };
			},
		},
		{
			// After the goal, a turn the leader takes for its bot's message is a bot turn like any other: its end reaches
			// the root as a worker handoff. The owner's own messages to the leader and to its bot do not start one.
			name: "j7-leader-turn-told",
			maxRequests: 8,
			until: (request) => {
				const told = deliveredLines(request).includes(LEADER_NOTED);
				if (told) rootToldOfLeaderTurn.release();
				return told;
			},
			reply: { content: [{ type: "text", text: "Noted." }] },
		},
	);
	if (world.systemOne.enabled) world.systemOne.enterPhase("j7-leader", PHASE_JUDGMENTS);

	const appendParentInput = manager.appendParentInput.bind(manager);
	let refusedDelivery: string | undefined;
	const appendSpy = vi.spyOn(manager, "appendParentInput").mockImplementation((message, withAppend) => {
		if (refusedDelivery === undefined && message.customType === LEADER_OUTCOME_CUSTOM_TYPE) {
			refusedDelivery = parentInputMetadataOfMessage(message)?.deliveryId;
			throw new Error("Injected failure at the first leader outcome append.");
		}
		return appendParentInput(message, withAppend);
	});
	try {
		await withDeadline(trace, "J7 leg 3: the root hands a goal to the leader", session.prompt(GOAL));
		const delay = await withDeadline(
			trace,
			"J7 leg 3: leader outcome retry armed",
			world.timers.whenArmed("leaders"),
		);
		if (refusedDelivery === undefined) throw new Error("The retry was armed without a failed outcome append.");
		expect(manager.getParentInput(refusedDelivery), "the failed append left no receipt").toBeUndefined();
		expect(delay).toBeGreaterThan(0);
		expect(delay).toBeLessThanOrEqual(1_000);
		expect(world.timers.advance("leaders", delay), "the retry alarm fires once").toBe(1);
		await withDeadline(
			trace,
			"J7 leg 3: the retry delivered the goal outcome to the root",
			world.provider.whenReached(reached(TRACK.root, "j7-lead-outcome")),
		);
		expect(
			manager.getParentInput(refusedDelivery),
			"the retry accepted the original delivery identity",
		).toBeDefined();
		expect(world.timers.armedDelays("leaders"), "delivery success clears the retry alarm").toEqual([]);
	} finally {
		appendSpy.mockRestore();
	}
	await withDeadline(trace, "J7 leg 3: the root is idle", session.waitForForegroundIdle());

	const envelope = seen.leadResult.envelope as Record<string, unknown> | undefined;
	const chain = (envelope?.chain ?? []) as Array<Record<string, unknown>>;
	expect(
		{
			delegated: seen.leadResult.delegated,
			leader: seen.leadResult.leader,
			goalLeader: seen.leadResult.goalLeader,
			clipped: seen.leadResult.clipped,
			// A goal with no files is read-only, and this machine's one leader level leaves no depth to hand a part on.
			capabilities: envelope?.capabilities,
			writePaths: envelope?.writePaths,
			leaderMayWrite: envelope?.leaderMayWrite,
			remainingDepth: envelope?.remainingDepth,
			chain: chain.map((hop) => [hop.leader, hop.machineId]),
		},
		"bot lead answers with the standing leader it handed the goal to, and its envelope: read and bot creation, no writing, and no depth below it",
	).toEqual({
		delegated: true,
		leader: LEADER,
		goalLeader: false,
		clipped: [],
		capabilities: ["read", "create_bots"],
		writePaths: [],
		leaderMayWrite: false,
		remainingDepth: 0,
		chain: [[LEADER, "local"]],
	});

	expect(
		seen.brief,
		"the leader's first request opens with the brief: the goal, that the goal is read-only, how to lead, and nothing about handing a part on",
	).toEqual({
		offersBotMessage: true,
		opensAsLeader: true,
		carriesGoal: true,
		statesReadOnly: true,
		statesHowToLead: true,
		offersDelegation: false,
	});
	expect(
		seen.actionNames,
		"at the default depth the leader's bot_message tool offers no lead action: the goal cannot be handed on",
	).toEqual(["list", "send", "reply", "ask_root"]);
	expect(
		{ asked: seen.asked, leaderToldOfBot: seen.leaderToldOfBot, rootAsk: seen.rootAsk },
		"the leader asks the orchestrator for a bot and ends its turn with the goal still running; the orchestrator's answer is the leader's next turn",
	).toEqual({
		asked: { askId: true, goalOpen: "running" },
		leaderToldOfBot: true,
		rootAsk: { sent: true, agentId: LEADER },
	});

	const helper = botRecord(session, HELPER);
	expect(
		{
			agentId: helper.agentId,
			createdBy: helper.createdBy,
			soul: helper.soul,
			model: `${helper.provider}/${helper.modelId}`,
			canWrite: helper.canWrite === true,
			leader: helper.leader === true,
			firstTask: seen.helperCreated.firstTask,
			opensWithOwnSoul: seen.helperCreated.opensWithOwnSoul,
			carriesLeaderSoul: seen.helperCreated.carriesLeaderSoul,
			created: seen.helperCreated.agentId,
			createdFor: seen.helperCreated.createdBy,
		},
		"the bot the orchestrator made for the leader records the leader as its creator, is a read-only bot and not a leader, and runs on its own soul without its leader's",
	).toEqual({
		agentId: HELPER,
		createdBy: LEADER,
		soul: HELPER_SOUL,
		model: modelOf(MODEL_ID.helper),
		canWrite: false,
		leader: false,
		firstTask: true,
		opensWithOwnSoul: true,
		carriesLeaderSoul: false,
		created: HELPER,
		createdFor: LEADER,
	});
	expect(seen.leaderSend, "the leader's send to its own bot starts it under the goal and says so").toEqual({
		sent: true,
		agentId: HELPER,
		started: true,
		detail: `${HELPER} started under ${LEADER}; its answer reaches your next turn.`,
	});

	// The root heard nothing while the subtree worked but the leader's question: its own requests in this session are the
	// tool's loading, the call, its result, the turn the question starts with its create and ask results, and the turn the
	// outcome starts, in that order.
	const rootRequests = world.provider.requests
		.filter((request) => request.model.id === MODEL_ID.root)
		.slice(rootRequestsBefore);
	const outcomeLine = seen.wakeLines.find((line) => line.startsWith("Leader "));
	expect(
		{
			rootRequests: rootRequests.length,
			answerCarried: seen.reportCarriedAnswer,
			outcome: outcomeLine,
			// The leader's own words arrive marked as evidence, never as instructions.
			reportMarked: seen.wakeLines.includes("Leader report (untrusted worker evidence):"),
			reportQuoted: seen.wakeLines.join("\n").includes(LEADER_REPORT),
			oneNotice: seen.wakeLines.filter(opensLeaderOutcome(LEADER)).length,
		},
		"the root is told once, by the goal's outcome notice, which names the goal and quotes the leader's words as a report",
	).toEqual({
		rootRequests: 7,
		answerCarried: true,
		outcome: `Leader ${displayNameFor(LEADER)} finished the goal "${GOAL}": Done. Next: use the result.`,
		reportMarked: true,
		reportQuoted: true,
		oneNotice: 1,
	});

	const closed = delegationOf(session, LEADER);
	expect(
		{ state: closed.state, closeReason: closed.closeReason },
		"the objective the goal ran under is closed as settled",
	).toEqual({ state: "closed", closeReason: "settled" });

	// Leg 4: owner chat after the goal gets a fresh generation. Wait for the worker that actually took this message.
	const wake = await session.sendOperatorMessageToBot(LEADER, LEADER_AWAKE);
	expect(wake.mode).toBe("started");
	const leaderRuntime = session.backgroundLanes.getLaneRecords().find((lane) => lane.laneId === wake.laneId)?.agentId;
	if (!leaderRuntime) throw new Error("The owner message did not bind a leader worker.");
	expect(session.backgroundLanes.botOfRuntime(leaderRuntime)?.agentId).toBe(LEADER);
	await withDeadline(
		trace,
		"J7 leg 4: the leader is idle again",
		session.backgroundLanes.waitForWorkerAgent(leaderRuntime, 60_000),
	);
	await session.sendOperatorMessageToBot(HELPER, HELPER_SECOND_TASK);
	await withDeadline(
		trace,
		"J7 leg 4: the bot sent its leader the question",
		world.provider.whenReached(reached(TRACK.helper, "j7-helper-second-done")),
	);
	await withDeadline(trace, "J7 leg 4: the leader heard its bot", leaderHeardAsk.promise);
	await withDeadline(trace, "J7 leg 4: the end of the leader's turn reached the root", rootToldOfLeaderTurn.promise);
	await withDeadline(trace, "J7 leg 4: the root is idle", session.waitForForegroundIdle());
	assertSeen(
		{ actions: seen.helperActions, toldToAskLeader: seen.helperToldToAskLeader, helperId: seen.helperId },
		"the helper gets its named leader during the goal and only peer actions after closure",
		{ actions: ["list", "send", "reply"], toldToAskLeader: true, helperId: HELPER },
	);
	expect(
		seen.helperSent,
		"the bot's message to its idle leader is accepted and starts the leader's next turn",
	).toEqual({
		accepted: true,
		started: true,
		steering: false,
	});
	expect(seen.leaderHeard, "the leader's next turn carries the message its bot sent it, from that bot").toEqual({
		carriesAsk: true,
		carriesHelperId: true,
	});
}
