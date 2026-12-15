import { expect, it, vi } from "vitest";
import { ReplyAuthorizationError } from "../src/core/delegation/worker-reply-authorization.ts";
import { WorkerReplyRouting } from "../src/core/delegation/worker-reply-routing.ts";

function fixture() {
	const source = { agentId: "source", status: "registered" };
	const agents = new Map([
		["source", source],
		["live", { agentId: "live", status: "registered" }],
		["old", { agentId: "old", status: "retired" }],
	]);
	const candidates = [
		{ messageId: "live", senderAgentId: "live", deliveredAt: 1, expectReply: true },
		{ messageId: "old", senderAgentId: "old", deliveredAt: 1, expectReply: true },
		{ messageId: "root", senderAgentId: "root", deliveredAt: 1, expectReply: true },
		{
			messageId: "other-goal",
			senderAgentId: "live",
			deliveredAt: 1,
			expectReply: true,
			delegationObjectiveId: "another",
		},
	];
	const mailbox = {
		replyCandidates: vi.fn(() => candidates),
		getMessage: vi.fn(() => candidates[0]),
		resolveCompletedReply: vi.fn(() => undefined),
		getReplyAcknowledgementId: vi.fn(() => undefined),
	};
	const senderTurn = vi.fn<() => { attemptId: string } | undefined>(() => ({ attemptId: "attempt" }));
	const routing = new WorkerReplyRouting({
		options: { parentSessionId: "parent", getLifecycle: () => ({ getAgent: (id: string) => agents.get(id) }) },
		sessionRootAddress: "root",
		requireControl: () => {},
		requireKnownAgent: () => source,
		getMailbox: () => mailbox,
		senderTurn,
	} as never);
	return { routing, mailbox, candidates, senderTurn };
}

it("reads one snapshot and filters denied, retired and other-delegation requests", () => {
	const { routing, mailbox } = fixture();
	const visible = routing.openWorkerReplyRequests("source", (request) => {
		if (request.senderAgentId !== "root") throw new ReplyAuthorizationError("outside session");
	});
	expect(visible.map((request) => request.messageId)).toEqual(["root"]);
	expect(mailbox.replyCandidates).toHaveBeenCalledOnce();
});

it("does not expose requests without a live turn or swallow state failures", () => {
	const { routing, senderTurn } = fixture();
	senderTurn.mockReturnValueOnce(undefined);
	expect(routing.openWorkerReplyRequests("source", () => {})).toEqual([]);
	expect(() =>
		routing.openWorkerReplyRequests("source", () => {
			throw new Error("store unavailable");
		}),
	).toThrow("store unavailable");
});

it("enforces the same live-turn check when making a fresh reply", () => {
	const { routing, senderTurn } = fixture();
	senderTurn.mockReturnValueOnce(undefined);
	expect(() => routing.replyToWorkerAgentMessage("source", "answer", "live", () => {})).toThrow(/live worker turn/);
});

it("keeps host protocol replies available without a live source turn", () => {
	const { routing, senderTurn } = fixture();
	senderTurn.mockReturnValueOnce(undefined);
	const route = vi
		.spyOn(routing, "routeWorkerReply")
		.mockReturnValue({ destination: "session_root", messageId: "reply" });
	expect(routing.replyToWorkerAgentMessage("source", "answer", "live")).toEqual({
		destination: "session_root",
		messageId: "reply",
	});
	expect(route).toHaveBeenCalledOnce();
});

it("preserves completed reply replay after the source turn ends", () => {
	const routing = new WorkerReplyRouting({
		options: { parentSessionId: "parent" },
		sessionRootAddress: "root",
		requireControl: () => {},
		requireKnownAgent: () => ({ agentId: "source", status: "registered" }),
		senderTurn: () => undefined,
		getMailbox: () => ({
			getMessage: () => undefined,
			resolveCompletedReply: () => ({ requestSenderId: "root", replyMessageId: "reply" }),
			getReplyAcknowledgementId: () => undefined,
		}),
	} as never);
	expect(routing.replyToWorkerAgentMessage("source", "answer", "request")).toEqual({
		destination: "session_root",
		messageId: "reply",
	});
});
