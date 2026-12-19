/** A local execution request lives only on the current task, on the branch that delivered the owner's typed words. */

import { type GoalStateRef as GoalState, isGoalExecutionActive } from "../../kernel/goal-policy-contracts.ts";
import type { OwnerEvidenceLedgerRef as OwnerEvidenceLedger } from "../../kernel/l2b-context-ports.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import type { WorkerReceiptOrigin } from "../../kernel/orchestration-contracts.ts";
import {
	isOwnerSpokenInputId,
	type OwnerInputDelivery,
	type OwnerInputId,
	type OwnerInputLedger,
} from "../../kernel/owner-input-ledger.ts";
import { isPathWithinScope, realPathIdentity } from "../../kernel/path-scope.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { sessionEntryDescendsFrom } from "../../kernel/session/session-tree.ts";
import { type LiveRunOrigin, turnOriginOf } from "../../kernel/turn-origin.ts";
import { isOwnerTurnOrigin, type TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { captureActiveSessionBranch, isSessionAppendAnchorCurrent } from "../storage/session-snapshot.ts";

export type LocalTestScope = "windows" | "local" | { readonly runner: string; readonly target?: string };
type Instruction = LocalTestScope | "revoke";

const NEGATED_REQUEST =
	/\b(?:do\s+not|don['’]?t|never|no|without|skip|stop|cancel|avoid|forbid|revoke|only\s+on\s+demand|on\s+demand\s+only)\b[^.\n]{0,80}\b(?:tests?|testing|probes?|benchmarks?|vitest|jest|pytest|tdd|windows|permission|(?:run|running|execute|executing)\s+(?:it|them))\b|\b(?:tests?|testing|probes?|benchmarks?)\b[^.\n]{0,30}\b(?:on\s+demand\s+only|forbidden|not\s+run|revoked)\b|\b(?:static\s+checks?|compilation|compile|build)\s+only\b/i;
const TEST_SUBJECT = /\b(?:tests?|testing|probes?|benchmarks?|vitest|jest|pytest)\b/i;
const CONDITIONAL =
	/\b(?:if|unless|when|after|before|once|until|later|should|would|ci|remote(?:ly)?|approval|approve)\b/i;
// A short follow-up can restrict a previous request without repeating its subject.
const ONLY_PLATFORM = /^(?:only\s+(?:(?:on|in)\s+)?(windows|ci)|(windows|ci)[\s-]+only)$/i;
const EXECUTION_HOLD =
	/^(?:not\s+yet|(?:wait\s+for|(?:only\s+)?(?:after|when|once|until)|wait\s+until)\s+(?:(?:my\s+)?approval|i\s+approve))$/i;
const LOCAL_RUN_DENIAL =
	/^(?:not\s+locally|no\s+local\s+(?:runs?|execution)|(?:do\s+not|don['’]?t|never)\s+(?:run|execute)(?:\s+(?:it|them|anything))?\s+locally)(?:\s+(?:yet|for\s+now))?$/i;
const WINDOWS_REQUEST =
	/^(?:you\s+(?:may|can)\s+|please\s+)?use\s+(?:the\s+)?windows(?:\s+side)?(?:\s+as\s+needed)?\s+for\s+(?:the\s+)?(?:tests?|testing)(?:\s+as\s+needed)?$/i;
const RUN_TESTS = /^(?:(?:all\s+)?(?:the\s+)?(?:local\s+)?tests?(?:\s+locally)?|the\s+test\s+suite)$/i;
const RUN_WINDOWS_TESTS =
	/^(?:the\s+)?(?:windows(?:[-\s]only)?\s+tests?|tests?\s+(?:only\s+)?on\s+windows)(?:\s+only)?$/i;
const RUN_COMMAND = /^(?:cargo|go|npm|pnpm|yarn|bun|deno|dotnet)\s+test$/i;
const RUN_NAMED = /^(vitest|jest|pytest)(?:\s+on\s+([a-z0-9_][\w./-]*))?$/i;

/** Discourse prefixes can qualify a restriction. They never make otherwise indirect words a request. */
function testClauseRestriction(clause: string): "revoke" | "windows-only" | "conditional" | undefined {
	const fragment = clause.replace(/^(?:(?:but|and|however|actually|please)[,\s]+)+/i, "");
	if (EXECUTION_HOLD.test(fragment) || LOCAL_RUN_DENIAL.test(fragment)) return "revoke";
	const platform = ONLY_PLATFORM.exec(fragment);
	if (platform) return (platform[1] ?? platform[2])?.toLowerCase() === "ci" ? "revoke" : "windows-only";
	if (!CONDITIONAL.test(fragment)) return;
	return TEST_SUBJECT.test(fragment) &&
		/\b(?:run|rerun|execute|use|only|limit|require|approve|approval)\b/i.test(fragment)
		? "revoke"
		: "conditional";
}

/** Whole requests only. Conditional, quoted, indirect and unsupported narrower scopes do not mint authority. */
export function localTestInstruction(typed: string): Instruction | undefined {
	if (NEGATED_REQUEST.test(typed)) return "revoke";
	const ambiguous = /[?`"“”<>]/.test(typed);
	let scope: LocalTestScope | undefined;
	let windowsOnly = false;
	for (const part of typed.split(/(?:[.!;?](?=\s|$)|\n)/)) {
		const clause = part.trim();
		const restriction = testClauseRestriction(clause);
		if (restriction === "revoke") return "revoke";
		if (restriction === "windows-only") windowsOnly = true;
		if (restriction || ambiguous) continue;
		const tests = TEST_SUBJECT.test(clause);
		const windows = clause.includes(",") ? clause.slice(clause.lastIndexOf(",") + 1).trim() : clause;
		if (WINDOWS_REQUEST.test(windows) && (windows === clause || /^you\s+(?:may|can)\b/i.test(windows))) {
			if (scope && scope !== "windows") return "revoke";
			scope = "windows";
			continue;
		}
		const run = /^(?:(?:please|you\s+may|you\s+can)\s+)?(?:run|rerun|re-run|execute)\s+(.+?)(?:\s+now)?$/i.exec(
			clause,
		);
		if (!run) {
			if (tests && /\b(?:only|limit|restrict|instead)\b/i.test(clause)) return "revoke";
			continue;
		}
		if (scope) return "revoke";
		const requested = run[1]!;
		const named = RUN_NAMED.exec(requested);
		if (RUN_TESTS.test(requested)) scope = "local";
		else if (RUN_WINDOWS_TESTS.test(requested)) scope = "windows";
		else if (RUN_COMMAND.test(requested)) scope = { runner: requested.toLowerCase().replace(/\s+/g, " ") };
		else if (named && !named[2]?.includes("..")) scope = { runner: named[1]!.toLowerCase(), target: named[2] };
		else if (tests) return "revoke";
	}
	// A platform fragment can narrow an explicit request in this input, never create or renew one.
	if (windowsOnly) return scope === "local" || scope === "windows" ? "windows" : "revoke";
	return scope;
}

interface PermissionHost {
	getSessionManager(): SessionManager;
	getCwd(): string;
	isDisposed(): boolean;
	getCurrentSubmissionEpoch(): number | undefined;
	getTestTask?(): string | undefined;
	getForegroundRun(): { readonly turnOrigin: { live(): LiveRunOrigin | undefined } };
	isProactiveAngleActive?(): boolean;
	readonly ownerChannel?: { isOwnerChannelFull?(origin: TurnOriginRecord): boolean };
}

export interface WorkerTestCaller {
	readonly origin: TurnOriginRecord | undefined;
	readonly receipt: WorkerReceiptOrigin | undefined;
}

type PendingInstruction = { readonly order: number } & (
	| { readonly instruction: "revoke" }
	| {
			readonly instruction: LocalTestScope;
			readonly task: string | undefined;
			readonly cwd: string;
			readonly assertCurrent: () => void;
	  }
);

interface TestGrant {
	readonly scope: LocalTestScope;
	readonly task: string | number;
	readonly cwd: string;
	readonly entryId: string;
	readonly epoch: number | undefined;
	readonly owner: TurnOriginRecord;
	readonly assertCurrent: () => void;
}

/** Only committed owner input grants permission. A pending restriction suspends execution until it settles. */
export class LocalTestPermission {
	private readonly pending = new Map<OwnerInputId, PendingInstruction>();
	private decided = 0;
	private grant?: TestGrant;

	private readonly host: PermissionHost;

	constructor(host: PermissionHost) {
		this.host = host;
	}

	stage(ledger: Pick<OwnerInputLedger, "whenUndelivered">, id: OwnerInputId, order: number, typed: string): void {
		if (!isOwnerSpokenInputId(id)) return;
		const instruction = localTestInstruction(typed);
		if (!instruction) return;
		if (instruction === "revoke") this.pending.set(id, { order, instruction });
		else
			this.pending.set(id, {
				order,
				instruction,
				task: this.host.getTestTask?.(),
				cwd: realPathIdentity(this.host.getCwd()),
				assertCurrent: captureActiveSessionBranch(
					this.host,
					this.host.getSessionManager(),
					"Local test permission expired.",
				),
			});
		ledger.whenUndelivered(id, () => this.pending.delete(id));
	}

	private task(): string | number | undefined {
		// Ephemeral sessions have no durable ordinary-work opening. Their submission can still own a live steer.
		return this.host.getTestTask?.() ?? this.host.getCurrentSubmissionEpoch();
	}

	/** A goal judged asynchronously may take over the same owner entry. Never transfer to another source. */
	noteGoal(
		state: Pick<GoalState, "goalId" | "ownerSourceId" | "status">,
		evidence: Pick<OwnerEvidenceLedger, "sourceOfEntry">,
	): void {
		const grant = this.grant;
		if (!grant) return;
		if (!isGoalExecutionActive(state.status)) {
			if (grant.task === state.goalId) this.grant = undefined;
			return;
		}
		if (grant.task === state.goalId) return;
		this.grant = undefined;
		try {
			grant.assertCurrent();
			if (state.ownerSourceId && state.ownerSourceId === evidence.sourceOfEntry(grant.entryId))
				this.grant = { ...grant, task: state.goalId };
		} catch {
			// Unreadable provenance expires the grant without interrupting the goal transition.
		}
	}

	/** The session calls this after goal activation and ordinary-work enrollment have selected the task. */
	readonly delivered = (delivery: OwnerInputDelivery): void => {
		const decision = this.pending.get(delivery.id);
		if (decision) this.pending.delete(delivery.id);
		if (!decision && !this.grant) return;
		const owner = turnOriginOf(delivery.message);
		if (!isOwnerTurnOrigin(owner)) return;
		if (owner.k === "owner-channel" && !this.host.ownerChannel?.isOwnerChannelFull?.(owner)) return;
		if (this.grant && this.grant.task !== this.task()) this.grant = undefined;
		if (!decision || decision.order <= this.decided) {
			if (this.grant && owner.k === this.grant.owner.k && owner.ref === this.grant.owner.ref)
				this.grant = { ...this.grant, epoch: this.host.getCurrentSubmissionEpoch() };
			return;
		}
		this.decided = decision.order;
		this.grant = undefined;
		if (decision.instruction === "revoke") return;
		try {
			decision.assertCurrent();
		} catch {
			return;
		}
		const manager = this.host.getSessionManager();
		const task = this.task();
		if (decision.task !== undefined && decision.task !== task) return;
		if (decision.cwd !== realPathIdentity(this.host.getCwd())) return;
		const entry = manager.getEntry(delivery.entryId);
		if (task === undefined || entry?.type !== "message" || entry.ownerInputId !== delivery.id) return;
		if (!isSessionAppendAnchorCurrent(manager, { sessionId: manager.getSessionId(), leafId: delivery.entryId }))
			return;
		this.grant = {
			scope: decision.instruction,
			task,
			cwd: decision.cwd,
			entryId: delivery.entryId,
			epoch: this.host.getCurrentSubmissionEpoch(),
			owner,
			assertCurrent: decision.assertCurrent,
		};
	};

	current(cwd: string, worker?: WorkerTestCaller): LocalTestScope | undefined {
		const grant = this.grant;
		if (!grant) return undefined;
		try {
			grant.assertCurrent();
			for (const { order, instruction } of this.pending.values()) {
				if (order > this.decided && instruction !== "local" && instruction !== grant.scope) return;
			}
			const live = worker ? undefined : this.host.getForegroundRun().turnOrigin.live();
			const origin = worker ? worker.origin : live?.origin;
			if (!isOwnerTurnOrigin(origin) || origin.k !== grant.owner.k || origin.channel !== grant.owner.channel) return;
			if (
				origin.k === "owner-channel" &&
				(origin.ref !== grant.owner.ref || !this.host.ownerChannel?.isOwnerChannelFull?.(origin))
			)
				return;
			if (!worker && this.host.isProactiveAngleActive?.()) return;
			if (
				live &&
				!live.decidedInRun &&
				!live.explicitlyInherited &&
				(grant.epoch === undefined || grant.epoch !== this.host.getCurrentSubmissionEpoch())
			)
				return;
			if (this.host.getSessionManager().isPersistenceStateUncertain()) return;
			if (grant.task !== this.task() || grant.cwd !== realPathIdentity(this.host.getCwd())) {
				this.grant = undefined;
				return;
			}
			if (!isPathWithinScope(realPathIdentity(cwd), grant.cwd)) return;
			if (worker) {
				const manager = this.host.getSessionManager();
				const receipt = worker.receipt;
				if (!receipt || !getL2bRuntimePort().isWorkerReceiptAnchorCurrent(manager, receipt)) return;
				if (!sessionEntryDescendsFrom(manager, receipt.leafId, grant.entryId)) return;
			}
			return grant.scope;
		} catch {
			// Missing task or lineage evidence never supplies execution authority.
			return undefined;
		}
	}
}
