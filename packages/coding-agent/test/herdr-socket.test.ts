import { resolve } from "node:path";
import { expect, it } from "vitest";
import { HerdrBackend } from "../src/core/collaboration/herdr-backend.ts";
import type { HerdrEventChannel } from "../src/core/collaboration/herdr-channel.ts";

function backendWithChannel(channel: HerdrEventChannel) {
	return new HerdrBackend({
		executable: "herdr",
		shared: true,
		socketPath: resolve("session.sock"),
		connect: async () => channel,
	});
}

it("validates shared Herdr sockets before any connection", () => {
	const shared = (socketPath: string) => new HerdrBackend({ executable: "herdr", shared: true, socketPath });
	const local = resolve("session.sock");
	expect(shared(local).shared).toBe(true);
	expect(shared("\\\\.\\pipe\\session").shared).toBe(true);
	for (const path of ["", "relative.sock", `${local}\0extra`]) {
		expect(() => shared(path)).toThrow("A valid socket path is required for a shared Herdr backend.");
	}
});

it("keeps the collaboration read within its byte limit when a code point spans the boundary", async () => {
	const prefix = "a".repeat(65535);
	const backend = backendWithChannel({
		request: async () => ({
			type: "pane_read",
			read: { pane_id: "worker", revision: 3, text: `${prefix}😀`, truncated: false },
		}),
		onEvent: () => () => {},
		close() {},
	});
	expect(await backend.readAgent("worker")).toEqual({ paneId: "worker", revision: 3, text: prefix, truncated: true });
});

const pane = { pane_id: "p1", terminal_id: "t1", workspace_id: "workspace", tab_id: "tab" };

it.each(["named", "wrong-name", "moved-before", "moved-after", "closed-after"])(
	"binds a Herdr question answer to the resolved pane and terminal (%s)",
	async (scenario) => {
		let listener: ((event: unknown) => void) | undefined;
		let reads = 0;
		let writes = 0;
		let closed = 0;
		const backend = backendWithChannel({
			onEvent(callback) {
				listener = callback;
				return () => {
					listener = undefined;
				};
			},
			async request(method, args) {
				if (method === "events.subscribe") return {};
				if (method === "pane.send_input") {
					writes++;
					expect(args.pane_id).toBe(pane.pane_id);
					listener?.({ event: "pane.agent_status_changed", data: { ...pane, agent_status: "done" } });
					return {};
				}
				expect(method).toBe("agent.get");
				reads++;
				expect(args.target).toBe(reads === 1 ? "worker" : pane.pane_id);
				if (reads === 3 && scenario === "closed-after") listener?.({ event: "pane_closed", data: pane });
				const moved = (reads === 2 && scenario === "moved-before") || (reads === 3 && scenario === "moved-after");
				return {
					agent: {
						...pane,
						pane_id: moved ? "p2" : pane.pane_id,
						name: scenario === "wrong-name" ? "other" : "worker",
						agent_status: reads === 3 ? "done" : "blocked",
						revision: 1,
					},
				};
			},
			close() {
				closed++;
			},
		});
		const answer = backend.answerQuestion({
			target: "worker",
			terminalId: pane.terminal_id,
			text: "yes",
			timeoutMs: 1000,
		});
		const refused = scenario === "wrong-name" || scenario === "moved-before";
		if (scenario === "named") await expect(answer).resolves.toMatchObject({ paneId: pane.pane_id, status: "done" });
		else
			await expect(answer).rejects.toMatchObject(
				refused
					? { code: "question_changed", delivery: "not-submitted" }
					: { code: "occupant_changed", delivery: "unknown" },
			);
		expect(writes).toBe(refused ? 0 : 1);
		expect(closed).toBe(1);
		expect(listener).toBeUndefined();
	},
);

it.each([1, 2])(
	"refuses a custom launch when pane read %i returns another pane on the same terminal",
	async (changed) => {
		let reads = 0;
		const backend = backendWithChannel({
			onEvent: () => () => {},
			async request(method) {
				if (method === "events.subscribe") return {};
				expect(method).toBe("pane.get");
				reads++;
				return { pane: reads === changed ? { ...pane, pane_id: "p2" } : pane };
			},
			close() {},
		});
		await expect(
			backend.startAgent({ name: "worker", kind: "pi", paneId: pane.pane_id, command: "pi" }),
		).rejects.toMatchObject({ code: "pane_busy", delivery: "not-submitted" });
		expect(reads).toBe(changed);
	},
);
