/** Initiative evidence is derived from host tool results, never code output or assistant prose. */
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { isPassingTestVerification, retainedVerificationDetails } from "../../kernel/verification-obligations.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "run_process"]);

/** Only the original, executed, synchronous verification can promote. A successful result hook is insufficient. */
export function executedCheck(tool: string, details: unknown): boolean | undefined {
	if (!SHELL_TOOLS.has(tool)) return;
	const check = retainedVerificationDetails(details)?.piVerification;
	if (!check || check.originTaskId !== undefined || !check.evidence || check.outcome !== "executed") return;
	return check.evidence === "tests" ? isPassingTestVerification(check) : check.status === "passed";
}

/** A live request or worker attempt owns its edit history. No transcript, result hook or replay can mint it. */
export class InitiativeEdits {
	private readonly latest = new Map<string, { digest: string; anchors: string[] }>();
	restricted = false;

	get anchors(): readonly string[] {
		return [...this.latest.values()].flatMap((entry) => entry.anchors);
	}

	/** Only the native writer calls this, after read-back confirmed the mutation. */
	record(path: string, edits: readonly { newText: string }[], before: string, after: string): void {
		this.latest.delete(path);
		if (this.restricted || this.latest.size >= 64 || edits.length > 32) return;
		const introduced = edits.filter(({ newText }) => {
			const at = after.indexOf(newText);
			return newText.trim() && at >= 0 && at === after.lastIndexOf(newText) && !before.includes(newText);
		});
		const anchors = editAnchors({ path, edits: introduced }, "newText");
		if (anchors.length) this.latest.set(path, { digest: sha256Hex(after), anchors });
	}

	/** Inside the file queue, before any fuzzy matching or mutation, recheck the actual source revision. */
	assertCurrent(path: string, edits: readonly { oldText: string }[], source: string): void {
		const entry = this.latest.get(path);
		if (!entry || sha256Hex(source) !== entry.digest || !matchesIntroducedText({ path, edits }, entry.anchors))
			throw new Error("This optional edit no longer matches the revision and text introduced by this task.");
	}
}

/** Bind a repair to the text introduced by an actual edit, not arbitrary content in the same file. */
export function editAnchors(args: unknown, side: "oldText" | "newText"): string[] {
	if (!isPlainRecord(args) || typeof args.path !== "string") return [];
	const edits = Array.isArray(args.edits) ? args.edits : [args];
	if (!edits.length || edits.length > 32) return [];
	const anchors: string[] = [];
	for (const edit of edits) {
		if (!isPlainRecord(edit) || typeof edit[side] !== "string" || !edit[side].trim()) return [];
		anchors.push(sha256Hex(JSON.stringify([args.path, edit[side]])));
	}
	return anchors;
}

export function matchesIntroducedText(args: unknown, anchors: readonly string[]): boolean {
	const replacing = editAnchors(args, "oldText");
	return replacing.length > 0 && replacing.every((anchor) => anchors.includes(anchor));
}
