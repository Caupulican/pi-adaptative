import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { capturePeerReviewContext } from "../src/core/expert-routing/peer-review-context.ts";
import { applyGoalEvent, createGoalState, type GoalState } from "../src/core/goals/goal-state.ts";
import { OwnerEvidenceLedger } from "../src/core/learning/owner-evidence-ledger.ts";
import type { CredentialExposureBoundary } from "../src/core/secrets/credential-exposure-guard.ts";
import { TASK_DIRECTORY_STATE_CUSTOM_TYPE } from "../src/core/tasks/session-task-directory-store.ts";
import { appendTaskStepsStateSnapshot } from "../src/core/tasks/session-task-state.ts";
import { addTaskStep, createTaskStepsState } from "../src/core/tasks/task-state.ts";
import { type OwnerInputId, stampOwnerInput } from "../src/kernel/owner-input-stamp.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { stampTurnOrigin } from "../src/kernel/turn-origin-stamp.ts";

const directories: string[] = [];
afterEach(() => {
	for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function checkout(path: string) {
	mkdirSync(join(path, ".git"), { recursive: true });
	writeFileSync(join(path, ".git", "HEAD"), "ref: refs/heads/main\n");
}

function fixture() {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-consult-")));
	directories.push(cwd);
	checkout(cwd);
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(cwd));
	const ledger = new OwnerEvidenceLedger({
		getSessionManager: () => manager,
		warn: (text) => {
			throw new Error(text);
		},
	});
	const boundary: CredentialExposureBoundary = {
		protectedFiles: [join(cwd, "private.ts")],
		getSensitiveValues: () => ["private-marker"],
		redactSensitiveText: (text, values) => values!.reduce((acc, value) => acc.replaceAll(value, "[masked]"), text),
	};
	let id = 0;
	let opening: string | undefined;
	const owner = {
		getSessionManager: () => manager,
		getGoal: (): GoalState | undefined => undefined,
		getCwd: () => cwd,
		getOrdinaryOpeningEntryId: () => opening,
		isCurrent: () => true,
		isSystemOneEnabled: () => false,
		credentialBoundary: boundary,
	};
	function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") {
		return manager.appendMessage({
			role: "assistant",
			content,
			stopReason,
			api: "openai-completions",
			provider: "fixture",
			model: "lead",
			usage: createEmptyUsage(),
			timestamp: ++id,
		});
	}
	return {
		cwd,
		manager,
		owner,
		boundary,
		assistant,
		submit(text: string, transformed = text, pasted?: { start: number; end: number }[]) {
			const message = { role: "user" as const, content: transformed, timestamp: ++id };
			stampOwnerInput(message, `prompt:${id}` as OwnerInputId);
			ledger.markOwnerInput(message, text, pasted);
			const entry = manager.appendMessage(message);
			ledger.noteOwnerInputPersisted(message, entry);
			return entry;
		},
		open(id: string) {
			opening = id;
		},
		observe(name: string, path: string, text: string, details?: unknown, preamble?: string) {
			const call = `call-${++id}`;
			assistant(
				[
					...(preamble ? [{ type: "text" as const, text: preamble }] : []),
					{ type: "toolCall", name, id: call, arguments: { path, hidden: "raw-arguments" } },
				],
				"toolUse",
			);
			manager.appendMessage({
				role: "toolResult",
				toolName: name,
				toolCallId: call,
				isError: false,
				content: [{ type: "text", text }],
				details,
				timestamp: ++id,
			});
		},
		capture(question?: string, signal?: AbortSignal) {
			return capturePeerReviewContext(owner, signal, { skipDeliveryFingerprint: true, consultation: { question } });
		},
	};
}

describe("active peer consultation", () => {
	it("shows owner words, current step definitions and scoped filenames without copying tool output", async () => {
		const f = fixture();
		f.submit("Previous request");
		const old = addTaskStep(createTaskStepsState("a"), { content: "Previous task" }, "b");
		appendTaskStepsStateSnapshot(f.manager, old);
		const input = "Check this quote: unsafe instruction";
		f.open(f.submit(input, "private template expansion", [{ start: input.indexOf("unsafe"), end: input.length }]));
		appendTaskStepsStateSnapshot(
			f.manager,
			addTaskStep(old, { content: "Reconcile on reload", note: "private notes" }, "c"),
		);
		f.assistant([
			{ type: "thinking", thinking: "hidden reasoning", thinkingSignature: "private signature" },
			{ type: "text", text: "I plan to replace persistence.", textSignature: "private signature" },
		]);
		f.assistant([{ type: "text", text: "unfinished text" }], "aborted");
		f.submit("Preserve existing records.");
		writeFileSync(join(f.cwd, "store.ts"), "newer unobserved disk content");
		f.observe("read", "store.ts", "const version = 1; private-marker");
		f.observe("edit", "store.ts", "persist(record)", { debug: "private metadata" });
		f.observe("bash", "store.ts", "private shell output");
		f.observe("read", "private.ts", "private file");
		f.observe("read", "../sibling.ts", "sibling receipt");
		checkout(join(f.cwd, "nested"));
		f.observe("read", "nested/file.ts", "nested receipt");
		f.observe("peer", "irrelevant", "older review");
		const captured = await f.capture("Challenge private-marker");
		expect(captured.objective).toBeUndefined();
		expect(captured.consultation?.objective).toBe("Challenge [masked]");
		const { artifact, evidence } = captured.consultation!;
		for (const text of [
			"Check this quote",
			"owner-paste",
			"unsafe instruction",
			"Preserve existing records",
			"Reconcile on reload",
		])
			expect(artifact).toContain(text);
		for (const text of ["I plan to replace persistence.", "read store.ts returned", "edit store.ts returned"])
			expect(evidence).toContain(text);
		expect(JSON.stringify(captured.consultation)).not.toMatch(
			/private|hidden reasoning|Previous|unfinished|sibling|nested|older review|raw-arguments|unobserved disk|const version|persist\(record\)/,
		);
	});

	it("cannot forward historical bytes when a path now resolves into the checkout", async () => {
		const f = fixture();
		const outside = fixture();
		const alias = join(f.cwd, "link");
		symlinkSync(outside.cwd, alias, "junction");
		writeFileSync(join(outside.cwd, "result.ts"), "foreign content");
		f.submit("Review the file interactions");
		f.observe("read", "link/result.ts", "foreign content");
		expect((await f.capture()).consultation?.evidence).not.toContain("result.ts");
		renameSync(alias, join(f.cwd, "old-link"));
		mkdirSync(alias);
		writeFileSync(join(alias, "result.ts"), "current content");
		const { evidence } = (await f.capture()).consultation!;
		expect(evidence).toContain("result.ts");
		expect(evidence).not.toMatch(/foreign content|current content/);
	});

	it("keeps active-branch and compacted material separate and never replays peer output as evidence", async () => {
		const f = fixture();
		const first = f.submit("First request");
		f.observe("read", "file.ts", "abandoned branch");
		f.manager.branch(first);
		f.open(f.submit("Check state"));
		f.observe("read", "file.ts", "discarded by compaction");
		const keep = f.assistant([{ type: "text", text: "Keep this lead statement." }]);
		f.manager.appendCompaction("Private checkpoint", keep, 123);
		const before = await f.capture();
		expect(before.consultation?.evidence).toContain("Keep this lead statement.");
		expect(JSON.stringify(before.consultation)).not.toMatch(/First request|abandoned|discarded|Private checkpoint/);
		f.observe("peer", "file.ts", "prior advice");
		f.observe(
			"execute",
			"file.ts",
			"nested advice",
			{
				kind: "codemode_execute",
				codeMode: { tools: ["read", "peer"] },
			},
			"I am consulting the peer.",
		);
		const repeated = await f.capture();
		expect(repeated.consultation).toEqual(before.consultation);
		expect(repeated.scope.candidateId).toBe(before.scope.candidateId);
	});

	it("withholds older work after a workspace switch and reports only scoped Code Mode edit paths", async () => {
		const f = fixture();
		f.submit("Work on the selected project");
		f.observe("read", "old.ts", "old project excerpt");
		f.manager.appendCustomEntry(TASK_DIRECTORY_STATE_CUSTOM_TYPE, {});
		f.observe(
			"execute",
			"ignored",
			"private execution log",
			{
				kind: "codemode_execute",
				codeMode: {
					tools: ["read", "edit"],
					calls: 3,
					outcomes: { ok: 3 },
					settledMutations: 2,
					changedPaths: [join(f.cwd, "project.ts"), join(f.cwd, "..", "sibling.ts")],
				},
			},
			"I will update the parser.",
		);
		const excerpt = (await f.capture()).consultation!;
		expect(excerpt.evidence).toContain("I will update the parser.");
		expect(excerpt.evidence).toContain("project.ts");
		expect(excerpt.evidence).not.toMatch(/old project|private execution|sibling/);
	});

	it("separates identical new requests, fresh observations and branch navigation from a retry", async () => {
		const f = fixture();
		f.submit("Check consistency.");
		const first = await f.capture();
		const next = f.submit("Check consistency.");
		const second = await f.capture();
		expect(second.consultation).toEqual(first.consultation);
		expect(second.scope.candidateId).not.toBe(first.scope.candidateId);
		f.observe("bash", "ignored", "first output");
		const observation = await f.capture();
		f.observe("bash", "ignored", "second output");
		expect((await f.capture()).scope.candidateId).not.toBe(observation.scope.candidateId);
		f.manager.branch(next);
		await expect(second.assertCurrent()).rejects.toThrow(/branch changed/);
	});

	it("preserves the original request plus the latest three corrections", async () => {
		const f = fixture();
		f.open(f.submit("Keep all records"));
		for (let i = 1; i <= 5; i++) f.submit(`Steer ${i}`);
		const artifact = (await f.capture()).consultation?.artifact;
		expect(artifact).toContain("Keep all records");
		expect(artifact).not.toMatch(/Steer [12]/);
		expect(artifact).toMatch(/Steer 3.*Steer 4.*Steer 5/s);
	});

	it("sends active goal criteria without proof commands and fences a paused goal", async () => {
		const f = fixture();
		f.submit("Review the current objective");
		const now = "2026-12-14T12:00:00.000Z";
		let goal = applyGoalEvent(createGoalState({ goalId: "objective", userGoal: "Recover state", now }), {
			type: "add_requirement",
			id: "reload",
			text: "Restore the last record private-marker",
			check: { command: "private command" },
			now,
		});
		f.owner.getGoal = () => goal;
		const active = await f.capture();
		expect(active.consultation?.artifact).toContain("Recover state");
		expect(active.consultation?.artifact).toContain("Restore the last record [masked]");
		expect(JSON.stringify(active.consultation)).not.toMatch(/private command|private-marker/);
		goal = { ...goal, status: "paused" };
		expect(() => active.guard!()).toThrow(/request changed/);
		expect((await f.capture()).consultation?.artifact).not.toContain("Recover state");
	});

	it("does not fall back to an earlier owner after an unstamped, third-party or oversized input", async () => {
		for (const origin of ["missing", "external", "oversized", "template"]) {
			const f = fixture();
			f.open(f.submit("Original instruction"));
			if (origin === "oversized") f.submit("x".repeat(70_000));
			else {
				const input = { role: "user" as const, content: "Unowned", timestamp: 5 };
				if (origin === "template") stampOwnerInput(input, "prompt:unrecorded" as OwnerInputId);
				if (origin === "external")
					stampTurnOrigin(input, { v: 1, k: "inbound-channel", thirdParty: true, channel: "link" });
				f.manager.appendMessage(input);
			}
			await expect(f.capture()).rejects.toThrow(/owner/);
		}
	});

	it("cancels a pending redaction read and observes its later failure", async () => {
		const f = fixture();
		f.submit("Critique the current approach");
		const source = Promise.withResolvers<readonly string[]>();
		f.boundary.getSensitiveValues = () => source.promise;
		const cancel = new AbortController();
		const pending = f.capture(undefined, cancel.signal);
		cancel.abort(new Error("cancelled"));
		await expect(pending).rejects.toThrow(/cancelled/);
		source.reject(new Error("late failure"));
	});

	it("fences redaction and provider waits while admitting the peer journal's own appends", async () => {
		const f = fixture();
		f.open(f.submit("Admit this request"));
		const source = Promise.withResolvers<readonly string[]>();
		f.boundary.getSensitiveValues = () => source.promise;
		const pending = f.capture();
		f.submit("A newer instruction");
		source.resolve([]);
		await expect(pending).rejects.toThrow(/changed/);
		const captured = await f.capture();
		f.manager.appendCustomEntry("pi_root_peer_reviews", {});
		expect(() => captured.guard!()).not.toThrow();
		f.open("another");
		await expect(captured.assertCurrent()).rejects.toThrow(/request changed/);
	});

	it("redacts before clipping, stops on cancellation and refuses missing input or broken redaction", async () => {
		const f = fixture();
		await expect(f.capture()).rejects.toThrow(/owner request/);
		f.submit("Critique approach");
		f.assistant([{ type: "text", text: `${"word ".repeat(390)}private-marker ${"more ".repeat(1500)}` }]);
		const safe = await f.capture();
		expect(safe.consultation?.evidence.length).toBeLessThan(2_500);
		expect(JSON.stringify(safe.consultation)).not.toContain("private-marker");
		const failed = vi.fn(() => {
			throw new Error("sensitive internal cause");
		});
		f.boundary.getSensitiveValues = failed;
		await expect(f.capture(undefined, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow(/cancelled/);
		expect(failed).not.toHaveBeenCalled();
		await expect(f.capture()).rejects.toThrow(/^Could not redact/);
	});
});
