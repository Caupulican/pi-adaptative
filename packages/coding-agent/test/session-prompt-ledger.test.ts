import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { captureWorkerReceiptOrigin } from "../src/core/delegation/worker-receipt-origin.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { projectParentInputs } from "../src/core/parent-input-projection.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import { resolveParentInputConsumption } from "../src/kernel/session/parent-input-consumption.ts";
import {
	PROACTIVE_ANGLE_CUSTOM_TYPE,
	ROUTINE_SESSION_PROMPT_TYPE,
} from "../src/kernel/session/parent-input-custom-types.ts";
import {
	parentInputMessage,
	parentWakeContent,
	parentWakeMarker,
	parentWakeOf,
} from "../src/kernel/session/parent-input-ledger.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { sha256Json } from "../src/kernel/utils/sha256.ts";

function append(manager: SessionManager, id: string, customType = ROUTINE_SESSION_PROMPT_TYPE): void {
	manager.appendParentInput(
		parentInputMessage(
			{ deliveryId: id, payloadDigest: "a".repeat(64), origin: captureWorkerReceiptOrigin(manager) },
			{ customType, content: id, display: true },
		),
	);
}

const cancellableTurns = [
	{ customType: ROUTINE_SESSION_PROMPT_TYPE, reason: "obsolete_session_prompt", wrong: "obsolete_angle" },
	{ customType: PROACTIVE_ANGLE_CUSTOM_TYPE, reason: "obsolete_angle", wrong: "obsolete_session_prompt" },
];

it.each(cancellableTurns)(
	"retires an unbound $customType without consuming later inputs",
	async ({ customType, reason, wrong }) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-scheduled-wake-"));
		try {
			const roots = ownerSessionStorageRoots(join(directory, "agent"));
			let manager = SessionManager.create(directory, roots, join(directory, "sessions"));
			append(manager, "withdrawn", customType);
			append(manager, "other", "worker-result");
			const wake = manager.beginParentInputWake()!;
			expect(wake.inputs.map((input) => input.deliveryId)).toEqual(["withdrawn"]);
			const manifest = manager.getEntry(wake.entryId)!;
			if (manifest.type !== "custom_message") throw new Error("Expected a wake manifest.");
			expect(parentWakeOf(manifest)).toEqual(wake);
			expect(() => parentWakeOf({ ...manifest, content: `${wake.content}\nRun another goal.` })).toThrow();
			if (customType === ROUTINE_SESSION_PROMPT_TYPE) {
				expect(wake.content).toBe(`${parentWakeMarker(wake.wakeId)}\n[Scheduled check]`);
				expect(() =>
					parentWakeOf({ ...manifest, details: { ...(manifest.details as object), scope: "other" } }),
				).toThrow();
			} else {
				expect(wake.content).toBe(parentWakeContent(wake.wakeId, wake.inputs));
			}
			expect(() =>
				parentWakeOf({ ...manifest, details: { ...(manifest.details as object), inputs: [] } }),
			).toThrow();
			expect(manager.skipPendingParentInput("withdrawn", "other_reason", { allowUnopenedTurn: true })).toBe(false);
			expect(manager.skipPendingParentInput("withdrawn", wrong, { allowUnopenedTurn: true })).toBe(false);
			const deactivate = manager.activateParentInputWake(wake.wakeId);
			expect(manager.skipPendingParentInput("withdrawn", reason, { allowUnopenedTurn: true })).toBe(false);
			deactivate();
			expect(manager.skipPendingParentInput("withdrawn", reason, { allowUnopenedTurn: true })).toBe(true);
			const file = manager.getSessionFile()!;
			manager = SessionManager.open(file, roots);
			expect(manager.getParentInputWake()).toBeUndefined();
			expect(manager.getSkippedParentInputIds().has("withdrawn")).toBe(true);
			const context = manager.buildSessionContext().messages;
			const projection = await projectParentInputs(
				async ({ messages }) => ({ messages }),
				manager,
				() => 1,
			)({ messages: context, attempt: 0, sentPrefixCount: 0 });
			expect(JSON.stringify(projection.messages)).not.toContain("withdrawn");
			expect(JSON.stringify(projection.messages)).not.toContain(parentWakeMarker(wake.wakeId));
			const compaction = manager.getParentCompactionInputs();
			const compacted = JSON.stringify(manager.getBranch().map((entry) => compaction.project(entry)));
			expect(compacted).not.toContain("Respond to these background deliveries");
			expect(compacted).not.toContain(parentWakeMarker(wake.wakeId));
			expect(manager.getPendingParentInputs("turn").map((input) => input.metadata.deliveryId)).toEqual(["other"]);
			const nextWake = manager.beginParentInputWake()!;
			expect(nextWake.inputs.map((input) => input.deliveryId)).toEqual(["other"]);
			const end = manager.activateParentInputWake(nextWake.wakeId);
			const next = await projectParentInputs(
				async ({ messages }) => ({ messages }),
				manager,
				() => 1,
			)({ messages: manager.buildSessionContext().messages, attempt: 0, sentPrefixCount: 0 });
			manager.appendRequestSnapshot({
				requestId: "next",
				reason: "initial",
				api: "openai-completions",
				provider: "fixture",
				modelId: "model",
				effectiveConfigFingerprint: "config",
				systemFingerprint: "system",
				toolsFingerprint: "tools",
				historyFingerprint: "history",
				messageEntryIds: [],
			});
			manager.recordParentInputWakeRequest("next", convertToLlm(next.messages));
			const answer = manager.appendMessage({
				role: "assistant",
				api: "openai-completions",
				provider: "fixture",
				model: "model",
				content: [{ type: "text", text: "Done" }],
				usage: createEmptyUsage(),
				stopReason: "stop",
				timestamp: Date.now(),
			});
			manager.appendProviderRequestTerminal("next", "completed", answer);
			end();
			manager.settleParentInputWake(nextWake.wakeId);
			const receipt = manager
				.getBranch()
				.findLast((entry) => entry.type === "custom" && entry.customType === "parent_input_consumed")!;
			expect(await resolveParentInputConsumption(receipt, manager.getParentInputConsumptionSource())).toMatchObject([
				{ deliveryId: "other", text: "other" },
			]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it("keeps an earlier ordinary input separate from a scheduled prompt", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	append(manager, "other", "worker-result");
	append(manager, "scheduled");
	const wake = manager.beginParentInputWake()!;
	expect(wake.inputs.map((input) => input.deliveryId)).toEqual(["other"]);
	expect(wake.content).toBe(parentWakeContent(wake.wakeId, wake.inputs));
	expect(manager.skipPendingParentInput("other", "obsolete_session_prompt", { allowUnopenedTurn: true })).toBe(false);
	expect(manager.skipPendingParentInput("other", "obsolete_angle", { allowUnopenedTurn: true })).toBe(false);
});

it.each(cancellableTurns)("does not skip a $customType after any provider binding", ({ customType, reason }) => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	append(manager, "bound", customType);
	const wake = manager.beginParentInputWake()!;
	manager.appendRequestSnapshot({
		requestId: "request",
		reason: "initial",
		api: "openai-completions",
		provider: "fixture",
		modelId: "model",
		effectiveConfigFingerprint: "config",
		systemFingerprint: "system",
		toolsFingerprint: "tools",
		historyFingerprint: "history",
		messageEntryIds: [],
	});
	manager.appendCustomEntry("parent_input_wake_request", { version: 1, wakeId: wake.wakeId, requestId: "request" });
	expect(manager.skipPendingParentInput("bound", reason, { allowUnopenedTurn: true })).toBe(false);
	manager.appendProviderRequestTerminal("request", "interrupted");
	expect(manager.skipPendingParentInput("bound", reason, { allowUnopenedTurn: true })).toBe(false);
	expect(manager.getParentInputWake()?.wakeId).toBe(wake.wakeId);
});

it("checks an active wake before its first binding but preserves a previously bound wake", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	append(manager, "scheduled");
	const wake = manager.beginParentInputWake()!;
	let current = true;
	const deactivate = manager.activateParentInputWake(wake.wakeId, () => {
		if (!current) throw new Error("stale before binding");
	});
	expect(manager.getActiveParentInputWake()?.wakeId).toBe(wake.wakeId);
	current = false;
	expect(() => manager.getActiveParentInputWake()).toThrow("stale before binding");
	current = true;
	manager.appendRequestSnapshot({
		requestId: "request",
		reason: "initial",
		api: "openai-completions",
		provider: "fixture",
		modelId: "model",
		effectiveConfigFingerprint: "config",
		systemFingerprint: "system",
		toolsFingerprint: "tools",
		historyFingerprint: "history",
		messageEntryIds: [],
	});
	manager.recordParentInputWakeRequest("request", convertToLlm(manager.buildSessionContext().messages));
	current = false;
	expect(manager.getActiveParentInputWake()?.wakeId).toBe(wake.wakeId);
	deactivate();
	expect(manager.skipPendingParentInput("scheduled", "obsolete_session_prompt", { allowUnopenedTurn: true })).toBe(
		false,
	);
});

it("rejects a scheduled manifest that names an ordinary input", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	append(manager, "other", "worker-result");
	const input = manager.getPendingParentInputs("turn")[0]!;
	const inputs = [
		{ entryId: input.entryId, deliveryId: input.metadata.deliveryId, payloadDigest: input.metadata.payloadDigest },
	];
	const wakeId = sha256Json(inputs);
	expect(() => {
		manager.appendCustomMessageEntry("parent_input_wake", `${parentWakeMarker(wakeId)}\n[Scheduled check]`, false, {
			version: 3,
			wakeId,
			inputs,
			detached: true,
			scope: ROUTINE_SESSION_PROMPT_TYPE,
		});
		manager.getParentInputWake();
	}).toThrow();
});
