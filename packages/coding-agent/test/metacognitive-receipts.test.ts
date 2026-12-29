/** Metacognitive witnesses stay with the direct invocation, outside every result and transcript. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { wrapToolWithCredentialExposureGuard } from "../src/core/secrets/credential-exposure-guard.ts";
import { CodeDuplicateReviewer, duplicateQuestionId } from "../src/core/system-one/code-duplicates.ts";
import {
	mutationPreimage,
	recordDuplicateReview,
	recordMutation,
	settledMutationReceipt,
} from "../src/core/system-one/mutation-receipts.ts";
import { createEditTool } from "../src/core/tools/edit.ts";
import { FileMutationIntentController } from "../src/core/tools/file-mutation-intent.ts";
import { createWriteTool } from "../src/core/tools/write.ts";
import { bindToolCallBatch } from "../src/kernel/tool-call-batch.ts";
import { toolResultBatchSignature } from "../src/kernel/tool-result-progress.ts";
import type { AgentToolCall } from "../src/kernel/types.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

it("captures exact pre/post bytes through credential guarding, without exposing digests or matching copied calls", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "mutation-receipts-"));
	const intentController = new FileMutationIntentController();
	try {
		const write = wrapToolWithCredentialExposureGuard(
			createWriteTool(cwd, { intentController }),
			cwd,
			undefined,
			"mock",
			true,
		);
		const edit = wrapToolWithCredentialExposureGuard(
			createEditTool(cwd, { intentController }),
			cwd,
			undefined,
			"mock",
			true,
		);
		const path = "file.ts";
		const initial = { path, content: "\uFEFFconst n = 1;\r\n" };
		const change = { path, edits: [{ oldText: "n = 1", newText: "n = 2" }] };
		const create: AgentToolCall = { type: "toolCall", id: "w", name: "write", arguments: initial };
		const modify: AgentToolCall = { type: "toolCall", id: "e", name: "edit", arguments: change };
		const batch = [create, modify];
		const created = await write.execute(create.id, initial, bindToolCallBatch(undefined, batch));
		const edited = await edit.execute(modify.id, change, bindToolCallBatch(undefined, batch));
		const original = sha256Hex(initial.content);
		const updated = sha256Hex(initial.content.replace("1", "2"));
		const resolved = join(cwd, path);
		const fileKey = sha256Hex(process.platform === "win32" ? resolved.toLowerCase() : resolved);
		expect(settledMutationReceipt(create)).toEqual({ fileKey, after: original });
		expect(settledMutationReceipt(modify)).toEqual({ fileKey, before: original, after: updated });
		expect(settledMutationReceipt({ ...modify })).toBeUndefined();
		expect(JSON.stringify([created, edited, batch])).not.toContain(original);
		expect(JSON.stringify(edited)).not.toContain(updated);
	} finally {
		await intentController.dispose();
		await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("reports only decisive production duplicates while preserving existing tool output and progress signatures", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "duplicate-receipts-"));
	const intentController = new FileMutationIntentController();
	try {
		const content = `export function summarize(records) {
			const counts = new Map();
			for (const record of records) {
				const key = record.name.toLowerCase().trim();
				if (key.length > 0) counts.set(key, (counts.get(key) ?? 0) + 1);
			}
			return Array.from(counts.entries()).sort((left, right) => right[1] - left[1]);
		}`;
		await writeFile(join(cwd, "existing.ts"), content);
		let band = "soft_pass";
		const reviewer = new CodeDuplicateReviewer({
			lister: async () => ["existing.ts"],
			warn: () => {},
			getController: () => ({
				evaluateCodeDuplicates: async (pairs) =>
					Object.fromEntries(
						pairs.flatMap((pair, unitIndex) =>
							pair.candidates.map((_, candidateIndex) => [
								duplicateQuestionId(unitIndex, candidateIndex),
								{ band },
							]),
						),
					),
			}),
		});
		const write = createWriteTool(cwd, { intentController });
		for (const path of ["other.ts", "other.test.ts"]) {
			const args = { path, content };
			const call: AgentToolCall = { type: "toolCall", id: "write", name: "write", arguments: args };
			const signal = bindToolCallBatch(undefined, [call]);
			const result: ToolResultMessage = {
				...(await write.execute(call.id, args, signal)),
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				isError: false,
				timestamp: 1,
			};
			const signature = toolResultBatchSignature([result]);
			const original = structuredClone(result);
			band = "soft_pass";
			expect(await reviewer.review(call.name, args, cwd, signal)).toBeUndefined();
			band = "hard_pass";
			const review = await reviewer.review(call.name, args, cwd, signal);
			expect(review?.note).toContain(path);
			expect(recordDuplicateReview(signal, call.id, review)).toBe(review?.note);
			expect(settledMutationReceipt(call)?.confirmedDuplicates).toBe(path === "other.ts" ? 1 : undefined);
			expect(result).toEqual(original);
			expect(toolResultBatchSignature([result])).toBe(signature);
		}
	} finally {
		await intentController.dispose();
		await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("abstains on ambiguous call identities and bytes beyond the bound and normalizes Windows path casing", () => {
	const call: AgentToolCall = { type: "toolCall", id: "edit", name: "edit", arguments: {} };
	const bytes = new Uint8Array(256 * 1024 + 1);
	const content = { digest: sha256Hex(bytes), byteLength: bytes.byteLength };
	recordMutation(bindToolCallBatch(undefined, [call, { ...call }]), "edit", call.id, "/file", content);
	expect(settledMutationReceipt(call)).toBeUndefined();
	expect(mutationPreimage(bytes)).toBeUndefined();
	recordMutation(bindToolCallBatch(undefined, [call]), "edit", call.id, "/file", content);
	expect(settledMutationReceipt(call)?.after).toBeUndefined();
	const upper: AgentToolCall = { type: "toolCall", id: "w1", name: "write", arguments: {} };
	const lower: AgentToolCall = { type: "toolCall", id: "w2", name: "write", arguments: {} };
	recordMutation(bindToolCallBatch(undefined, [upper]), "write", upper.id, "C:\\Repo\\Foo.ts", content);
	recordMutation(bindToolCallBatch(undefined, [lower]), "write", lower.id, "c:\\repo\\foo.ts", content);
	expect(settledMutationReceipt(upper)?.fileKey).toBe(settledMutationReceipt(lower)?.fileKey);
});
