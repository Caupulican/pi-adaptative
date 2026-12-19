/** A single earned review of a completed local change. The ordinary lease, not message text, owns this pass. */
import { isAbsolute, relative, resolve } from "node:path";
import type { Api, Model } from "@caupulican/pi-ai";
import type { CapabilityEnvelope } from "../kernel/autonomy-contracts.ts";
import { harnessLog } from "../kernel/harness-log.ts";
import {
	type InitiativeDecision,
	type InitiativeKey,
	type InitiativeOpportunity,
	initiativeEnabled,
	initiativeScope,
	unavailableInitiative,
} from "./models/initiative.ts";
import { InitiativeEdits, matchesIntroducedText } from "./models/initiative-proof.ts";
import { formatModelRef } from "./models/model-identity.ts";
import { OutcomeLedgerStore, outcomeTaskClass, outcomeToolSurface } from "./models/outcome-ledger-store.ts";
import type { RunToolManifests } from "./operator-projection/tool-manifest.ts";
import { ORDINARY_INITIATIVE_RESERVATION } from "./orchestration/ordinary-work-policy.ts";
import type { OrdinaryWorkRecord } from "./orchestration/ordinary-work-store.ts";
import { isMeteredSpend } from "./orchestration/risk-budget.ts";
import type { OrdinaryWorkEvidence } from "./ordinary-work-controller.ts";
import { countProactiveAngles } from "./proactivity/active-work-proactivity.ts";
import type { SettingsManager } from "./settings/settings-manager.ts";
import { collectClaimReceipts, RevisionEvidence } from "./system-one/claim-delivery.ts";
import { turnOriginOf } from "./turn-origin.ts";
import { isPlainRecord } from "./util/value-guards.ts";

interface Host {
	getAgentDir(): string;
	getSettingsManager(): Pick<SettingsManager, "getWorkerOutcomeSettings" | "getProactivitySettings">;
	getModel(): Model<Api> | undefined;
	getModelRegistry(): Parameters<typeof isMeteredSpend>[1];
	getActiveToolNames(): string[];
	getCwd(): string;
	getEnvelope(): CapabilityEnvelope | undefined;
	busy(): boolean;
	manifests(): RunToolManifests;
}

interface Pass {
	record: OrdinaryWorkRecord;
	key: InitiativeKey;
	decision: InitiativeDecision;
	files: readonly string[];
	edits: InitiativeEdits;
	changes: number;
	requests: number;
}

function localFile(cwd: string, path: string): string | undefined {
	const absolute = resolve(cwd, path);
	const fromRoot = relative(cwd, absolute);
	return fromRoot && !fromRoot.startsWith("..") && !isAbsolute(fromRoot) ? absolute : undefined;
}

/** Model, working directory, actual tool set and authority, not a free-text classification by the agent. */
function scopeOf(host: Host, sessionId: string) {
	const tools = host.getActiveToolNames().sort();
	const envelope = host.getEnvelope();
	return initiativeScope([
		sessionId,
		host.getCwd(),
		tools,
		envelope?.profileId,
		envelope?.capabilities,
		envelope?.allowedTools,
		envelope?.deniedTools,
		envelope?.allowedPaths,
		envelope?.deniedPaths,
		envelope?.exemptPaths,
		envelope?.exemptReadPaths,
	]);
}

export class OrdinaryInitiative {
	private active?: Pass;
	private history?: { opening: string; edits: InitiativeEdits };

	/** One live opening only. Resumed work never inherits edit rights from a transcript. */
	editsFor(record: OrdinaryWorkRecord | undefined): InitiativeEdits | undefined {
		if (this.active) return this.active.edits;
		if (record?.status !== "active") return;
		const opening = JSON.stringify([record.sessionId, record.openingEntryId, record.leaseId]);
		if (this.history?.opening !== opening) this.history = { opening, edits: new InitiativeEdits() };
		return this.history.edits;
	}
	private ledger?: OutcomeLedgerStore;
	private readonly host: Host;
	constructor(host: Host) {
		this.host = host;
	}

	private eligible(model: Model<Api> | undefined): InitiativeOpportunity {
		const settings = this.host.getSettingsManager();
		const outcomes = settings.getWorkerOutcomeSettings();
		if (
			!initiativeEnabled(settings.getProactivitySettings()) ||
			!outcomes.learning.enabled ||
			!outcomes.escalation.enabled
		)
			return "disabled";
		if (!model || isMeteredSpend(model, this.host.getModelRegistry())) return "limited";
		return this.host.busy() ? "busy" : "optional";
	}

	/** Compute from prior work. Only the winning terminal checkpoint may record this request. */
	assess(
		evidence: OrdinaryWorkEvidence,
		opportunity: InitiativeOpportunity,
		now: number,
		sessionEntries: () => readonly import("../kernel/session/session-entries.ts").SessionEntry[],
	) {
		const { record, messages } = evidence;
		try {
			const model = this.host.getModel();
			const origin = turnOriginOf(evidence.opening);
			const settings = this.host.getSettingsManager();
			const learning = settings.getWorkerOutcomeSettings().learning;
			if (
				!learning.enabled ||
				!model ||
				origin?.k !== "owner-typed" ||
				origin.thirdParty ||
				evidence.ownerInputs.length !== 1
			)
				return;
			if (messages.some((m) => m.role === "assistant" && (m.provider !== model.provider || m.model !== model.id)))
				return;
			const revision = new RevisionEvidence();
			const receipts = collectClaimReceipts(messages, [], revision);
			const files = revision.files;
			if (!files.length) return;
			const key: InitiativeKey = {
				modelRef: formatModelRef(model),
				taskClass: outcomeTaskClass("root", true, files.length),
				toolSurface: outcomeToolSurface(
					this.host.getEnvelope()?.capabilities ?? ["filesystem.read", "filesystem.write"],
				),
				scope: scopeOf(this.host, record.sessionId),
			};
			this.ledger ??= OutcomeLedgerStore.forAgentDir(this.host.getAgentDir());
			const ledger = this.ledger;
			let gate = opportunity;
			if (gate === "optional") {
				gate = this.eligible(model);
				if (gate === "optional") {
					const limits = settings.getProactivitySettings().activeWork!;
					if (
						record.continuationCount ||
						this.active ||
						countProactiveAngles(evidence.entries, record.openingEntryId, sessionEntries()).sessionCount >=
							limits.maxAnglesPerSession
					)
						gate = "limited";
					else if (
						files.length < 2 ||
						!revision.verified ||
						receipts.toolCalls !== receipts.succeededToolCalls ||
						receipts.commits.succeeded ||
						receipts.pushes.succeeded ||
						receipts.publishes.succeeded ||
						files.some((path) => !localFile(this.host.getCwd(), path))
					)
						gate = "no_candidate";
				}
			}
			const voluntaryChange =
				this.active !== undefined &&
				this.active.record.openingEntryId === record.openingEntryId &&
				this.active.record.sessionId === record.sessionId &&
				revision.changes > this.active.changes;
			const decision = ledger.initiative(key, gate, learning, now);
			if (record.reason !== ORDINARY_INITIATIVE_RESERVATION) this.host.manifests().noteRootInitiative(decision);
			return {
				decision,
				key,
				files,
				edits: this.editsFor(record) ?? new InitiativeEdits(),
				changes: revision.changes,
				learn: (settled: OrdinaryWorkRecord) => {
					const result = revision.failedCheck
						? "corrected"
						: revision.verified && settled.status === "fulfilled"
							? "verified"
							: undefined;
					if (!result || !this.host.getSettingsManager().getWorkerOutcomeSettings().learning.enabled) return;
					try {
						ledger.observe(
							{
								...key,
								sessionId: record.sessionId,
								attemptId: record.openingEntryId,
								coverage: result === "verified" ? 1 : 0,
								prior: { alpha: 1, beta: 1 },
								initiative: {
									scope: key.scope,
									at: settled.updatedAt,
									result,
									voluntary: record.reason === ORDINARY_INITIATIVE_RESERVATION && voluntaryChange,
								},
							},
							learning,
							settled.updatedAt,
						);
					} catch (error) {
						harnessLog.warn("router", "ordinary learning unavailable", { error: String(error) });
					}
				},
			};
		} catch (error) {
			harnessLog.warn("router", "ordinary initiative unavailable", { error: String(error) });
			this.host.manifests().noteRootInitiative(unavailableInitiative("unavailable"));
			return;
		}
	}

	start(
		record: OrdinaryWorkRecord,
		{ key, decision, files, edits, changes }: Omit<Pass, "record" | "requests">,
	): void {
		edits.restricted = true;
		this.active = { record, key, decision, files, edits, changes, requests: 0 };
	}
	end(): void {
		if (this.active) this.history = undefined;
		this.active = undefined;
	}
	get running(): boolean {
		return !!this.active;
	}

	/** Request admission and the pre/post hook tool gate both recheck this exact reservation. */
	current(record: OrdinaryWorkRecord | undefined, model = this.host.getModel()): boolean {
		const pass = this.active;
		return (
			!!pass &&
			!!model &&
			!!record &&
			record.reason === ORDINARY_INITIATIVE_RESERVATION &&
			record.status === "active" &&
			record.leaseId === pass.record.leaseId &&
			record.generation === pass.record.generation &&
			record.revision === pass.record.revision &&
			record.openingEntryId === pass.record.openingEntryId &&
			record.sessionId === pass.record.sessionId &&
			formatModelRef(model) === pass.key.modelRef &&
			scopeOf(this.host, record.sessionId) === pass.key.scope &&
			this.eligible(model) === "optional"
		);
	}
	get answerOnly(): boolean {
		return (this.active?.requests ?? 0) >= 2;
	}
	admit(record: OrdinaryWorkRecord | undefined, model: Model<Api>): void {
		if (!this.active && record?.reason !== ORDINARY_INITIATIVE_RESERVATION) return;
		if (!this.active || !this.current(record, model) || this.active.requests >= 3)
			throw new Error("Optional review no longer owns this request.");
		this.active.requests++;
	}
	checkTool(record: OrdinaryWorkRecord | undefined, name: string, args: unknown, builtin: boolean) {
		const pass = this.active;
		if (!pass && record?.reason !== ORDINARY_INITIATIVE_RESERVATION) return;
		if (pass && this.current(record) && builtin && pass.requests > 0 && pass.requests <= 2) {
			if (
				name === "edit" &&
				pass.decision.action === "own" &&
				isPlainRecord(args) &&
				typeof args.path === "string" &&
				pass.files.includes(args.path) &&
				localFile(this.host.getCwd(), args.path) &&
				matchesIntroducedText(args, pass.edits.anchors)
			)
				return;
			// The confined execute VM has no host effects except through admitNested, which re-enters this gate for each child.
			if (["read", "grep", "find", "ls", "execute", "search"].includes(name)) return;
		}
		return {
			block: true as const,
			reason:
				"This optional review is limited to local inspection and, when earned, replacing the exact text introduced by an earlier edit.",
		};
	}
}
