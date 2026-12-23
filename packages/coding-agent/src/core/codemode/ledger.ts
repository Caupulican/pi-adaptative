/**
 * Single-owner execution ledger tracking CodeMode call counts, outcomes, trace lines, mutations, and retained images.
 */

import type { ImageContent } from "@caupulican/pi-ai";
import { singleLinePreview } from "@caupulican/pi-ai";
import type { ToolOutputFidelity } from "../../kernel/tool-contracts/output-fidelity-contracts.ts";
import {
	MAX_CODEMODE_IMAGE_BYTES,
	MAX_CODEMODE_IMAGES,
	MAX_CODEMODE_TRACE_LINES,
	MAX_CODEMODE_TRACE_REASON_CHARS,
} from "./limits.ts";
import type { CodeModeOutcome, CodeModeReport, CodeModeTraceEntry } from "./receipt.ts";

const MAX_CODEMODE_TRACE_COMMAND_CHARS = 1024;
const MAX_CODEMODE_TRACE_EXCERPT_CHARS = 512;
const MAX_CODEMODE_TOTAL_EXCERPT_CHARS = 2048;

export type CodeModeTraceEvidence = Pick<
	CodeModeTraceEntry,
	"command" | "pythonLang" | "piVerification" | "outputExcerpt"
>;

/**
 * Owns mutable CodeMode execution accounting and enforces report immutability once frozen.
 */
export class CodeModeLedger {
	private calls = 0;
	private closed = false;
	private reportFrozen = false;
	private unsettledAfterAbort = 0;
	private readonly toolsUsed: string[] = [];
	private readonly byTool: Record<string, number> = Object.create(null);
	private readonly outcomes: Record<CodeModeOutcome, number> = {
		ok: 0,
		refused: 0,
		error: 0,
		limit: 0,
		cancelled: 0,
	};
	private readonly trace: CodeModeTraceEntry[] = [];
	private readonly changedPaths: string[] = [];
	private readonly changedPathSet = new Set<string>();
	private readonly attachedImages: ImageContent[] = [];
	private attachedImageBytes = 0;
	private settledMutations = 0;
	private passedChecks = 0;
	private failedCheck = false;
	private nonReadOnlyInvoked = false;
	private totalExcerptChars = 0;
	private readonly startedAt = Date.now();
	private readonly onProgress?: (snapshot: () => CodeModeReport) => void;

	constructor(onProgress?: (snapshot: () => CodeModeReport) => void) {
		this.onProgress = onProgress;
	}

	nextCallNumber(): number {
		if (this.reportFrozen) return this.calls;
		return ++this.calls;
	}

	isClosed(): boolean {
		return this.closed;
	}

	markClosed(): boolean {
		if (this.closed) return false;
		this.closed = true;
		return true;
	}

	isFrozen(): boolean {
		return this.reportFrozen;
	}

	markNonReadOnly(): void {
		if (this.reportFrozen) return;
		this.nonReadOnlyInvoked = true;
	}

	recordToolUse(toolName: string): void {
		if (this.reportFrozen) return;
		if (!(toolName in this.byTool)) this.toolsUsed.push(toolName);
		this.byTool[toolName] = (this.byTool[toolName] ?? 0) + 1;
	}

	recordCheck(passed: boolean): void {
		if (this.reportFrozen) return;
		if (passed) this.passedChecks++;
		else this.failedCheck = true;
	}

	recordSettledMutation(path?: string): void {
		if (this.reportFrozen) return;
		this.settledMutations++;
		if (typeof path === "string" && path.length > 0 && !this.changedPathSet.has(path)) {
			this.changedPathSet.add(path);
			this.changedPaths.push(path);
		}
	}

	recordSettlement(
		n: number,
		toolName: string,
		outcome: CodeModeOutcome,
		startedCallMs: number,
		reason?: string,
		producer?: ToolOutputFidelity,
		evidence?: CodeModeTraceEvidence,
	): void {
		if (this.reportFrozen) return;
		this.outcomes[outcome]++;
		if (this.trace.length < MAX_CODEMODE_TRACE_LINES) {
			const command =
				typeof evidence?.command === "string" && evidence.command.length > 0
					? evidence.command.slice(0, MAX_CODEMODE_TRACE_COMMAND_CHARS)
					: undefined;
			const remainingExcerpt = Math.max(0, MAX_CODEMODE_TOTAL_EXCERPT_CHARS - this.totalExcerptChars);
			const excerptLimit = Math.min(MAX_CODEMODE_TRACE_EXCERPT_CHARS, remainingExcerpt);
			const outputExcerpt =
				excerptLimit > 0 && typeof evidence?.outputExcerpt === "string" && evidence.outputExcerpt.length > 0
					? evidence.outputExcerpt.slice(0, excerptLimit)
					: undefined;
			if (outputExcerpt !== undefined) this.totalExcerptChars += outputExcerpt.length;
			this.trace.push({
				n,
				tool: toolName,
				outcome,
				ms: Date.now() - startedCallMs,
				...(reason ? { reason: singleLinePreview(reason, MAX_CODEMODE_TRACE_REASON_CHARS) } : {}),
				...(producer?.artifactId ? { producer } : {}),
				...(command !== undefined ? { command } : {}),
				...(evidence?.pythonLang !== undefined ? { pythonLang: evidence.pythonLang } : {}),
				...(evidence?.piVerification !== undefined
					? { piVerification: structuredClone(evidence.piVerification) }
					: {}),
				...(outputExcerpt !== undefined ? { outputExcerpt } : {}),
			});
		}
		this.onProgress?.(() => this.snapshot());
	}

	retainImages(images: readonly ImageContent[] | undefined): void {
		if (this.reportFrozen || !images?.length) return;
		for (const image of images) {
			if (this.attachedImages.length >= MAX_CODEMODE_IMAGES) break;
			const bytes = Buffer.byteLength(image.data, "utf8");
			if (this.attachedImageBytes + bytes > MAX_CODEMODE_IMAGE_BYTES) continue;
			this.attachedImages.push(image);
			this.attachedImageBytes += bytes;
		}
	}

	freeze(unsettledCount: number): void {
		if (this.reportFrozen) return;
		this.unsettledAfterAbort = unsettledCount;
		this.reportFrozen = true;
	}

	snapshot(): CodeModeReport {
		return {
			tools: [...this.toolsUsed],
			calls: this.calls,
			byTool: { ...this.byTool },
			outcomes: { ...this.outcomes },
			ms: Date.now() - this.startedAt,
			trace: this.trace.map((entry) => ({
				...entry,
				...(entry.producer ? { producer: structuredClone(entry.producer) } : {}),
				...(entry.piVerification ? { piVerification: structuredClone(entry.piVerification) } : {}),
			})),
			readOnly: !this.nonReadOnlyInvoked && this.settledMutations === 0,
			...(this.failedCheck
				? { verifiedChecks: false }
				: this.calls > 0 &&
						this.passedChecks === this.calls &&
						this.outcomes.ok === this.calls &&
						!this.settledMutations &&
						!this.unsettledAfterAbort
					? { verifiedChecks: true }
					: {}),
			...(this.settledMutations > 0
				? { settledMutations: this.settledMutations, changedPaths: [...this.changedPaths] }
				: {}),
			...(this.unsettledAfterAbort > 0 ? { unsettledAfterAbort: this.unsettledAfterAbort } : {}),
		};
	}

	getImages(): readonly ImageContent[] {
		return [...this.attachedImages];
	}
}
