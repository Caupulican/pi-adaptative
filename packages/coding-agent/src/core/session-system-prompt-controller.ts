import type { SessionManager } from "../kernel/node.ts";
import { unsealSystemPrompt } from "../kernel/sealed-directives.ts";
import type { SentSystemPrompt } from "./context/cache-custody.ts";
import {
	appendSessionSystemPromptOverride,
	readSessionSystemPromptOverride,
} from "./session-system-prompt-override.ts";
import type { SystemPromptBuilder } from "./system-prompt-builder.ts";
import { isThirdPartyOrigin, latestBranchOrigin, type TurnOriginRecord } from "./turn-origin.ts";

export interface SessionSystemPromptControllerDeps {
	builder: SystemPromptBuilder;
	getSessionManager(): Pick<
		SessionManager,
		"getLatestCustomEntryOnBranch" | "appendCustomEntry" | "getLeafEntry" | "getEntryCount" | "getEntry"
	>;
	isStreaming(): boolean;
	getActiveToolNames(): string[];
	/** The session's base prompt and the prompt the next request will send. */
	getPrompts(): { base: string; live: string };
	/** Makes `prompt` both the base and the live prompt. */
	installPrompt(prompt: string): void;
	/** The decisive origin of the foreground run in progress (`RunTurnOrigin.origin`); undefined outside a run. */
	getRunOrigin(): TurnOriginRecord | undefined;
}

/**
 * Owner-authored replacement of the session's whole system prompt, scoped to the session branch.
 *
 * The override is recorded on the active branch and read by the prompt builder on every build. This
 * controller owns the transitions: an owner edit or reset, and a branch change that brings another
 * override (or none). Each is a sanctioned break of the cached system prefix, and each writes the live
 * prompt directly, because a conditional refresh would skip a prompt an extension has modified.
 *
 * It also owns the variant each request sends: the held prompt stays the owner's text, and a run that carries a third
 * party's words sends it with the owner's memory withheld (`forRequest`). Each switch between the two is sanctioned.
 */
export class SessionSystemPromptController {
	private readonly deps: SessionSystemPromptControllerDeps;
	/** The override the live prompt currently reflects; a branch change matters only when it moves this. */
	private applied: string | undefined;
	// Identity distinguishes repeated edits with the same reason without retaining any prompt text.
	private revision?: SentSystemPrompt["revision"];

	constructor(deps: SessionSystemPromptControllerDeps) {
		this.deps = deps;
		this.applied = this.get();
	}

	/** The active branch's override, or undefined when the generated prompt is in force. */
	get(): string | undefined {
		return readSessionSystemPromptOverride(this.deps.getSessionManager());
	}

	/** The generated prompt for the active tools, ignoring any override. */
	renderGenerated(): string {
		return this.deps.builder.renderGeneratedSystemPrompt(this.deps.getActiveToolNames());
	}

	/**
	 * Replaces the prompt with owner text, or resets to the generated prompt with `undefined`. The text is
	 * checked against the current model's prompt budget before anything is recorded, so a rejected edit
	 * leaves the session unchanged.
	 */
	set(text: string | undefined): void {
		if (this.deps.isStreaming()) throw new Error("The system prompt can only be edited while the session is idle.");
		if (text !== undefined) this.deps.builder.enforceSystemPromptBudget(text);
		appendSessionSystemPromptOverride(this.deps.getSessionManager(), text);
		this.apply(
			text,
			text === undefined ? "owner reset the session system prompt" : "owner edited the session system prompt",
		);
	}

	/**
	 * The system prompt a request sends for the held prompt `prompt` (installed as the agent's `projectSystemPrompt`):
	 * a request on a third party's words gets it with the owner's memory withheld, any other request the prompt itself.
	 * The words are the run's decisive origin, or, for a request outside a run (an idle compaction's summarizer), the
	 * branch's latest decisive entry, the origin the next run would begin with. They are read when the request is made,
	 * after the loop took in every message it carries, so a message that changes the run's authority (a queued third
	 * party's message a delivery run opens with, a steer, a follow-up) decides the variant of the request that carries it.
	 */
	forRequest(prompt: string): string {
		const origin = this.deps.getRunOrigin() ?? latestBranchOrigin(this.deps.getSessionManager());
		return isThirdPartyOrigin(origin) ? this.deps.builder.withholdMemory(prompt) : prompt;
	}

	/** The lineage of a sent system prompt, read from the text itself. */
	lineageOf(systemPrompt: string): SentSystemPrompt["lineage"] {
		// A request carries the sealed prompt; the builder recognizes the prompt it built, before it was sealed.
		return this.deps.builder.isMemoryWithheld(unsealSystemPrompt(systemPrompt)) ? "memory-withheld" : "owner";
	}

	surface(systemPrompt: string): SentSystemPrompt {
		return { lineage: this.lineageOf(systemPrompt), revision: this.revision };
	}

	/** The active branch changed: re-apply only when it carries a different override than the live prompt reflects. */
	branchChanged(): void {
		const text = this.get();
		if (text !== this.applied) this.apply(text, "session branch changed");
	}

	/** Makes the branch's override (or its absence) the live prompt. A rebuild equal to the live prompt does nothing. */
	private apply(text: string | undefined, reason: string): void {
		const rebuilt = this.deps.builder.rebuildSystemPrompt(this.deps.getActiveToolNames());
		const { base, live } = this.deps.getPrompts();
		this.applied = text;
		if (rebuilt === base && rebuilt === live) return;
		this.deps.installPrompt(rebuilt);
		this.revision = { reason };
	}
}
