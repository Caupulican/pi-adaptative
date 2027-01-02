import "./setup-tool-catalog.ts";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { answerTurnKnowledge, requestTurnKnowledge } from "../src/core/collaboration/knowledge-delivery.ts";
import { createInMemoryArtifactStore } from "../src/core/context/context-artifacts.ts";
import { packSearchOutput } from "../src/core/context/tool-output-packer.ts";
import { appendWorkerClaimSnapshot, getWorkerClaimSnapshots } from "../src/core/delegation/session-worker-claim.ts";
import { normalizeWorkerClaimForHost, reviewManagedLaneChangedFiles } from "../src/core/delegation/worker-claim.ts";
import { aggregateOutcomes } from "../src/core/delegation/worker-outcome.ts";
import { bindExtensionContextProjection } from "../src/core/extensions/extension-context-projection.ts";
import {
	createExtension,
	createExtensionRuntime,
	runExtensionFactory,
} from "../src/core/extensions/factory-runtime.ts";
import { isExtensionGenerationInactive } from "../src/core/extensions/lifecycle.ts";
import type { ExtensionRunner } from "../src/core/extensions/runner.ts";
import { MAX_ORCHESTRATION_IDENTIFIER_LENGTH } from "../src/core/orchestration/contracts.ts";
import {
	storedOutcomeFromValue,
	taskEscalationRecordFromValue,
} from "../src/core/orchestration/worker-outcome-codec.ts";
import { decideCodeJoin, joinReadsAsReport, mergeResult, workerJoinResult } from "../src/core/plan/joins.ts";
import {
	PLAN_RECORD_VERSION,
	type PlanNodeSpec,
	type PlanRecord,
	type PlanRuntimeState,
} from "../src/core/plan/plan-graph.ts";
import { mergeLanes } from "../src/core/plan/plan-merge.ts";
import { reconcilePlans } from "../src/core/plan/plan-reconcile.ts";
import { unverifiedWriteSteps } from "../src/core/plan/plan-write-facts.ts";
import { buildPlanProofSheet } from "../src/core/proof/plan-proof-sheet.ts";
import { resolveModelRouterSettings } from "../src/core/settings/model-routing-settings.ts";
import {
	collectResourceProfileBlocks,
	parseResourceProfileBlocks,
} from "../src/core/settings/resource-profile-blocks.ts";
import { normalizeModelRouterSettings } from "../src/core/settings/settings-rules.ts";
import {
	FILE_CURRENT_TEXT_RECOVERY_TARGET_KIND,
	FILE_ENCODING_RECOVERY_TARGET_KIND,
	FILE_MISSING_CREATE_RECOVERY_TARGET_KIND,
	WORKSPACE_MUTATED_RECOVERY_TARGET_KIND,
} from "../src/core/tools/file-failure-recovery.ts";
import { bindFileMutation } from "../src/core/tools/file-mutation-intent.ts";
import {
	createAllToolDefinitions,
	createFileFailureRecoveryAuthority,
	createReadTool,
	FileMutationIntentController,
} from "../src/core/tools/index.ts";
import { appendShellBytes, emitShellPrefix } from "../src/core/tools/shell-output-decoder.ts";
import { BUILTIN_TOOL_NAMES } from "../src/core/tools/tool-definition-factory.ts";
import { stampChannelInput } from "../src/core/turn-origin.ts";
import { createEventBus } from "../src/kernel/event-bus.ts";
import { publishHumanInputActivity, subscribeHumanInputActivity } from "../src/kernel/human-input-activity.ts";
import { createCustomMessage } from "../src/kernel/messages.ts";
import type { CustomEntry } from "../src/kernel/session/session-entries.ts";
import { ToolFailureRecoveryGate } from "../src/kernel/tool-failure-recovery-gate.ts";
import { turnOriginStampOf } from "../src/kernel/turn-origin-stamp.ts";
import { createAgentToolFailureRecoveryAuthority } from "../src/kernel/types.ts";
import { domainSha256, sha256Base64Url, sha256Json, sha256Prefix } from "../src/kernel/utils/sha256.ts";
import { DEFAULT_MAX_BYTES } from "../src/kernel/utils/truncate.ts";
import type { Outcome } from "../src/kernel/worker-outcome-contract.ts";
import { SelectorListState } from "../src/modes/interactive/components/selector-list.ts";
import {
	MAX_STARTUP_DIAGNOSTIC_BYTES,
	POWERSHELL_SESSION_READY_MARKER,
	POWERSHELL_SESSION_STDERR_READY_MARKER,
	PowerShellReadiness,
} from "../src/utils/powershell-session-protocol.ts";

it("preserves durable field boundaries, byte views and JSON insertion order", () => {
	const bytes = Uint8Array.from([0, 255, 0]).subarray(1, 2);
	expect(domainSha256("v1", "π", bytes, "")).toBe(
		createHash("sha256")
			.update("v1\0π\0")
			.update(Buffer.from([255, 0]))
			.digest("hex"),
	);
	const digest = createHash("sha256").update("π").digest();
	expect(sha256Base64Url("π")).toBe(digest.toString("base64url"));
	expect(sha256Prefix("π", 4)).toBe(digest.readUInt32BE(0));
	expect(sha256Prefix("π", 6)).toBe(Number.parseInt(digest.toString("hex").slice(0, 12), 16));
	expect(sha256Json({ z: 2, a: 1 })).toBe(createHash("sha256").update('{"z":2,"a":1}').digest("hex"));
});

it("allows a false choice, keeps j searchable, and confines vi keys to fixed choices", () => {
	const list = new SelectorListState<boolean>();
	list.items = [true, false];
	const choose = vi.fn();
	const cancel = vi.fn();
	expect(list.handleNavigation("j", "clamp")).toBe(false);
	for (const key of ["j", "j", "\n"]) list.handleChoiceInput(key, choose, cancel);
	expect(choose).toHaveBeenCalledExactlyOnceWith(false);
	expect(cancel).not.toHaveBeenCalled();
});

it("requires both PowerShell markers across chunks and bounds even the first diagnostic", () => {
	const startup = new PowerShellReadiness();
	expect(
		startup.accept(
			"stderr",
			Buffer.from(POWERSHELL_SESSION_STDERR_READY_MARKER + "x".repeat(MAX_STARTUP_DIAGNOSTIC_BYTES)),
		),
	).toBe(false);
	expect(startup.diagnostic()).toBe(`: ${"x".repeat(MAX_STARTUP_DIAGNOSTIC_BYTES)}`);
	expect(startup.accept("stdout", Buffer.from(POWERSHELL_SESSION_READY_MARKER.slice(0, 4)))).toBe(false);
	expect(startup.accept("stdout", Buffer.from(POWERSHELL_SESSION_READY_MARKER.slice(4)))).toBe(true);
});

it("builds one matching definition per runtime tool and rejects split mutation ownership", () => {
	const definitions = createAllToolDefinitions(process.cwd());
	expect(Object.keys(definitions)).toEqual(BUILTIN_TOOL_NAMES);
	for (const name of BUILTIN_TOOL_NAMES) expect(definitions[name]?.name).toBe(name);
	const workspace = (name: "edit" | "write") =>
		definitions[name]?.failureRecovery?.actions?.find(
			(action) => action.targetKind === WORKSPACE_MUTATED_RECOVERY_TARGET_KIND,
		);
	expect(workspace("edit")?.authority).toBeDefined();
	expect(workspace("write")?.authority).toBe(workspace("edit")?.authority);
	expect(() =>
		createAllToolDefinitions(process.cwd(), {
			edit: { intentController: new FileMutationIntentController() },
			write: { intentController: new FileMutationIntentController() },
		}),
	).toThrow(/share one file mutation intent controller/);
});

it("uses only the checked instruction of a recovery action for the same backend and target kind", () => {
	const authority = createAgentToolFailureRecoveryAuthority();
	const action = { kind: "repair", targetKind: "file", authority } as const;
	let reads = 0;
	const tool = createReadTool(process.cwd());
	tool.failureRecovery = {
		getFailureTargets: () => [{ authority, kind: "file", scope: "a" }],
		actions: [
			{ ...action, authority: createAgentToolFailureRecoveryAuthority(), instruction: "wrong backend" },
			{ ...action, targetKind: "other", instruction: "wrong target" },
			{
				...action,
				get instruction() {
					return ++reads === 1 ? "read again" : "unchecked";
				},
			},
		],
	};
	const failure = { failureCode: "file_changed", message: "changed" };
	const plan = new ToolFailureRecoveryGate().planFailure(tool, {}, failure, [tool]);
	expect(reads).toBe(1);
	expect(plan.guidance).toContain("read repair: read again");
	expect(plan.guidance).not.toContain("wrong");
});

it("keeps mutation retargeting private and shares only explicit custom backend repairs", () => {
	const cwd = process.cwd();
	const operations = {};
	const intentController = new FileMutationIntentController();
	const failureRecoveryAuthority = createFileFailureRecoveryAuthority((path) => `backend:${path}`);
	const options = { operations, intentController, failureRecoveryAuthority };
	const path = "target.txt";
	const absolute = intentController.resolvePath(path, cwd);
	for (const kind of ["edit", "write"] as const) {
		expect(() => bindFileMutation(kind, cwd, { operations })).toThrow(/matching file mutation intent controller/);
		const isolated = bindFileMutation(kind, cwd, { operations, intentController }).failureRecovery;
		expect(isolated.actions).toHaveLength(1);
		expect(isolated.getFailureTargets({ path }, { failureCode: "encoding_corruption" })).toEqual([]);
	}
	const edit = bindFileMutation("edit", cwd, options).failureRecovery;
	const write = bindFileMutation("write", cwd, options).failureRecovery;
	const retarget = { failureCode: "mutation_retarget_required" };
	const [replace] = edit.getFailureTargets({ path }, retarget);
	const [create] = write.getFailureTargets({ path }, retarget);
	expect(replace.scope).toBe(absolute);
	expect(create.scope).toBe(absolute);
	expect(replace.authority).not.toBe(create.authority);
	expect(replace.kind).not.toBe(create.kind);
	const [read] = edit.getFailureTargets({ path }, { failureCode: "edit_old_text_not_found" });
	expect(read).toMatchObject({ kind: FILE_CURRENT_TEXT_RECOVERY_TARGET_KIND, scope: `backend:${absolute}` });
	expect(read.authority).toBe(failureRecoveryAuthority.contractAuthority);
	expect(write.getFailureTargets({ path }, { failureCode: "edit_old_text_not_found" })).toEqual([]);
	const shared = (tool: typeof edit) =>
		tool.actions
			.filter(
				(action) =>
					action.authority === read.authority && action.targetKind !== WORKSPACE_MUTATED_RECOVERY_TARGET_KIND,
			)
			.map(({ kind, targetKind }) => [kind, targetKind]);
	expect(shared(edit)).toEqual([["correct", FILE_ENCODING_RECOVERY_TARGET_KIND]]);
	expect(shared(write)).toEqual([["repair", FILE_MISSING_CREATE_RECOVERY_TARGET_KIND]]);
});

it("keeps profile tier overrides sparse, rejects invalid effort and preserves explicit false", () => {
	const profile = normalizeModelRouterSettings(
		{
			enabled: false,
			cheapModel: "  fixture/cheap ",
			mediumModel: " ",
			selectionMode: "hybrid",
			cheapThinking: " high ",
		},
		"resourceProfile",
	);
	expect(profile).toEqual({ enabled: false, cheapModel: "fixture/cheap", cheapThinking: "high" });
	expect(
		resolveModelRouterSettings({ mediumModel: " fixture/mid ", selectionMode: "auto" }, true, profile),
	).toMatchObject({ ...profile, mediumModel: "fixture/mid", selectionMode: "auto" });
	expect(() => normalizeModelRouterSettings({ cheapThinking: "invalid" }, "resourceProfile")).toThrow(/cheapThinking/);
});

it.each([true, false])(
	"rolls back a failed factory and preserves retry only for lazy loads (lazy=%s)",
	async (lazy) => {
		const runtime = createExtensionRuntime();
		const extension = createExtension("<fixture>", "<fixture>");
		const bus = createEventBus();
		const onEvent = vi.fn();
		if (lazy) extension.lazy = { loaded: false, load: async () => {} };
		runtime.flagValues.set("other", true);
		await expect(
			runExtensionFactory(
				(api) => {
					api.registerFlag("fixture", { type: "boolean", default: true });
					api.events.on("fixture", onEvent);
					throw new Error("registration failed");
				},
				extension,
				runtime,
				process.cwd(),
				bus,
				process.cwd(),
			),
		).rejects.toThrow("registration failed");
		bus.emit("fixture", {});
		expect(onEvent).not.toHaveBeenCalled();
		expect([...runtime.flagValues]).toEqual([["other", true]]);
		expect(extension.flags.size).toBe(0);
		expect(isExtensionGenerationInactive(extension)).toBe(!lazy);
	},
);

const at = "2026-12-11T00:00:00.000Z";
const identity = { outcomeId: "outcome-combined", generation: 1, recordedAt: at, artifact: "plan/p/combine-j1.json" };
const projection = { plans: {}, tasks: {}, attempts: {} };

function result(id: string): Outcome {
	return {
		v: 1,
		outcomeId: `outcome-${id}`,
		nodeId: id,
		objectiveId: "objective",
		generation: 1,
		scope: "lane",
		status: "succeeded",
		blocker: "none",
		attribution: "none",
		sourceCodes: [],
		coverage: { required: [id], covered: [{ id, by: "verification" }], uncovered: [] },
		assurance: "independently_verified",
		artifacts: [],
		changedFiles: [`${id}.ts`],
		cost: { usd: 0, metered: false, inputTokens: 0, outputTokens: 0 },
		durationMs: 0,
		attempts: [],
		nextAction: { kind: "accept" },
		ladder: { rung: 0, exit: "accept" },
		recordedAt: at,
	};
}

const ids = ["producer", "consumer"];
const writers: PlanNodeSpec[] = ids.map((id) => ({
	id,
	kind: "work",
	intent: id,
	inputs: [],
	after: [],
	writeScope: [`${id}.ts`],
	requirementIds: [id],
	effort: "normal",
	since: 1,
}));
function fixture(kind: "merge" | "collect" | "race" | "verify" | "reduce") {
	const node: PlanNodeSpec = {
		...writers[0]!,
		id: "combine",
		kind,
		inputs: ids,
		writeScope: [],
		requirementIds: [],
		join: { members: ids },
	};
	const record: PlanRecord = {
		v: PLAN_RECORD_VERSION,
		planId: "p",
		objectiveId: "objective",
		version: 1,
		title: "Handoff",
		nodes: [...writers, node],
		final: node.id,
		rootOwned: [],
		status: "active",
		unjudged: true,
		judgments: [],
		createdAt: at,
		revisedAt: at,
	};
	const plan: PlanRuntimeState = {
		record,
		retired: [],
		nodes: Object.fromEntries(
			ids.map((id) => [id, { since: 1, join: { outcome: result(id), artifact: id, n: 1, settledAt: at } }]),
		),
	};
	return { plan, record, node };
}

it("keeps individual coverage without certifying a leader's combined result", () => {
	const outcome = aggregateOutcomes(ids.map(result), "all", "leader", {
		...identity,
		nodeId: "leader",
		objectiveId: "objective",
	});
	expect(outcome).toMatchObject({
		status: "succeeded",
		assurance: "unverified",
		coverage: { required: ids, uncovered: [] },
	});
});

it.each(["merge", "collect"] as const)("surfaces a %s of separate changes in both root and owner evidence", (kind) => {
	const { plan, record, node } = fixture(kind);
	const decision = decideCodeJoin(projection, plan, record, node, identity);
	if (decision.kind !== "merge" && decision.kind !== "settle") throw new Error("Expected a settled combination");
	const combined = decision.kind === "merge" ? mergeResult(projection, plan, record, node, identity) : decision.result;
	expect(combined.outcome).toMatchObject({ status: "succeeded", assurance: "unverified" });
	expect(combined.coverage).toEqual({ producer: true, consumer: true });
	expect(joinReadsAsReport(combined)).toBe(false);
	expect(buildPlanProofSheet({ planId: record.planId, title: record.title, result: combined }).text).toContain(
		"combined behavior",
	);
});

it("counts a failed step once in both current and historical plan sheets", () => {
	const { plan, record, node } = fixture("collect");
	const outcome: Outcome = {
		...result("producer"),
		status: "failed",
		blocker: "unverified_result",
		assurance: "unverified",
	};
	const producer = { since: 1, join: { outcome, artifact: "producer", n: 1, settledAt: at } };
	const decision = decideCodeJoin(projection, { ...plan, nodes: { ...plan.nodes, producer } }, record, node, identity);
	if (decision.kind !== "settle") throw new Error("Expected a settled collection");
	const { result: combined } = decision;
	expect(combined.gaps).toContain("step producer ended failed");
	for (const gaps of [combined.gaps, []]) {
		const sheet = buildPlanProofSheet({ planId: record.planId, title: record.title, result: { ...combined, gaps } });
		expect(sheet.text.match(/step producer ended failed/g)).toHaveLength(1);
	}
});

it("uses the same independent verdict before landing and after an asynchronous merge", () => {
	const base = fixture("merge");
	const check = { ...fixture("verify").node, id: "check", inputs: ["producer"], join: { members: ["producer"] } };
	const merge = { ...base.node, after: [check.id] };
	const record = { ...base.record, nodes: [...writers, check, merge] };
	const review = (member: Outcome, verdict: Outcome, held = false): PlanRuntimeState => ({
		...base.plan,
		record,
		nodes: {
			...base.plan.nodes,
			producer: { since: 1, join: { outcome: member, artifact: "producer", n: 1, settledAt: at } },
			check: {
				since: 1,
				join: { outcome: verdict, artifact: "check", n: 1, settledAt: at },
				...(held ? { held: { reason: "replan" as const, detail: "expired", generation: 1, heldAt: at } } : {}),
			},
		},
	});
	const ready = result("producer");
	const pending: Outcome = {
		...ready,
		status: "failed",
		blocker: "unverified_result",
		assurance: "unverified",
		nextAction: { kind: "verify_independently", requirementIds: ["producer"] },
	};
	const accepted = result("check");
	const verified = review(pending, accepted);
	expect(mergeLanes(projection, verified, record, merge).members.map((lane) => lane.member)).toEqual(ids);
	expect(mergeResult(projection, verified, record, merge, identity).outcome.status).toBe("succeeded");
	const inconclusive = { ...accepted, assurance: "host_verified" as const };
	const held = review(ready, accepted, true);
	for (const plan of [review(ready, inconclusive), review(pending, inconclusive), held]) {
		expect(mergeLanes(projection, plan, record, merge).blocked).toContain("did not accept");
		expect(() => mergeResult(projection, plan, record, merge, identity)).toThrow("did not accept");
	}
	const replay = reconcilePlans(
		{ ...projection, plans: { p: held }, objectives: {}, notifications: {}, agents: {} },
		undefined,
	);
	expect(
		replay.updates
			.filter(({ input }) => input.nodeId === "check" || input.kind === "failed")
			.map(({ input }) => input.kind),
	).toEqual(["replan"]);
});

it("keeps a race winner's own evidence", () => {
	const { plan, record, node } = fixture("race");
	expect(decideCodeJoin(projection, plan, record, node, identity)).toMatchObject({
		kind: "settle",
		result: { winner: "producer", gaps: [], outcome: { assurance: "independently_verified" } },
	});
});

it("keeps members in a reducer's report while counting only the reducer's own outcome", () => {
	const { plan, record, node } = fixture("reduce");
	const worker = result("reducer");
	const combined = workerJoinResult(projection, plan, record, node, worker, identity, "high");
	expect(combined.members.map((member) => member.nodeId)).toEqual(ids);
	expect(combined.outcome.children).toEqual([worker.outcomeId]);
	expect(combined.coverage).toEqual({ reducer: true });
	expect(combined.stakes).toBe("high");
});

it("only an accepted review of the complete set can certify the combination", () => {
	const { plan, record, node } = fixture("verify");
	const verdict = { ...result("review"), changedFiles: [] };
	const review = (runtime: PlanRuntimeState, worker: Outcome) =>
		workerJoinResult(projection, runtime, record, node, worker, identity).outcome;
	expect(review(plan, verdict)).toMatchObject({ status: "succeeded", assurance: "independently_verified" });
	expect(review(plan, { ...verdict, assurance: "host_verified" })).toMatchObject({
		status: "failed",
		assurance: "unverified",
	});
	expect(review({ ...plan, nodes: { producer: plan.nodes.producer! } }, verdict)).toMatchObject({
		status: "failed",
		blocker: "unverified_result",
		assurance: "unverified",
	});
});

it("distinguishes ordering and reducer input from review of a merged change", () => {
	const { node: merge } = fixture("merge");
	const verify = { ...fixture("verify").node, id: "review", inputs: ["combine"], join: { members: ["combine"] } };
	expect(unverifiedWriteSteps([...writers, merge, verify])).toEqual([]);
	expect(unverifiedWriteSteps([...writers, { ...merge, kind: "reduce" }, verify])).toEqual(ids);
	expect(
		unverifiedWriteSteps([
			...writers,
			{ ...verify, inputs: ["consumer"], after: ["producer"], join: { members: ["consumer"] } },
		]),
	).toEqual(["producer"]);
});

it("reads worker receipts and evidence through the same bounded data boundary", () => {
	const claim = { requestId: "job", status: "completed", summary: "Ready", changedFiles: ["a", "a"] };
	const records = Object.defineProperty([], "0", {
		get() {
			throw new Error("unexpected getter");
		},
	});
	expect(() => normalizeWorkerClaimForHost({ ...claim, commandReceipts: records })).toThrow(
		"Invalid worker claim: claim.commandReceipts[0] must be a data value.",
	);
	expect(() =>
		normalizeWorkerClaimForHost({ ...claim, evidence: { query: "review", sources: records, findings: [] } }),
	).toThrow("Invalid evidence bundle: bundle.sources[0] must be a data value.");
	const evidence = (evidenceIds: unknown) => ({
		query: "review",
		sources: [],
		findings: [{ id: "finding", summary: "reviewed", evidenceIds }],
	});
	expect(() => normalizeWorkerClaimForHost({ ...claim, changedFiles: records })).toThrow(
		"claim.changedFiles[0] must be a data value.",
	);
	expect(() => normalizeWorkerClaimForHost({ ...claim, evidence: evidence(records) })).toThrow(
		"bundle.findings[0].evidenceIds[0] must be a data value.",
	);
	const normalized = normalizeWorkerClaimForHost({ ...claim, evidence: evidence(["a", "a"]) });
	expect(normalized.changedFiles).toEqual(["a"]);
	expect(normalized.evidence?.findings[0]?.evidenceIds).toEqual(["a", "a"]);
});

it("keeps managed writes reviewable even when the shared path gate would block them", () => {
	const changedFiles = ["package.json"];
	const allowedPaths = ["."];
	expect(reviewManagedLaneChangedFiles({ changedFiles: [], envelope: {} })).toEqual({
		reviewRequired: false,
		reasonCode: "no_changed_files",
	});
	for (const [envelope, reasonCode] of [
		[{}, "missing_path_scope"],
		[{ allowedPaths }, "parent_review_required"],
		[{ allowedPaths, deniedPaths: changedFiles }, "changed_file_denied"],
		[{ allowedPaths: ["node_modules"] }, "changed_file_outside_scope"],
	] as const) {
		expect(reviewManagedLaneChangedFiles({ changedFiles, envelope })).toEqual({ reviewRequired: true, reasonCode });
	}
	expect(() => reviewManagedLaneChangedFiles({ changedFiles: [""], envelope: {} })).toThrow(
		"claim.changedFiles[0] must be a non-empty string.",
	);
});

it("enforces durable outcome field bounds and the same two escalation rungs on replay", () => {
	const outcome = result("lane");
	const file = "x".repeat(MAX_ORCHESTRATION_IDENTIFIER_LENGTH + 1);
	expect(storedOutcomeFromValue({ ...outcome, changedFiles: [file] }, "outcome")).toMatchObject({
		changedFiles: [file],
	});
	expect(() => storedOutcomeFromValue({ ...outcome, taskId: file }, "outcome")).toThrow(
		"outcome.taskId exceeds its durable size bound.",
	);
	const nextAction = {
		kind: "rerun_uncovered",
		requirementIds: ["lane"],
		rung: 3,
		modelRef: "model",
		thinking: "medium",
	};
	expect(() => storedOutcomeFromValue({ ...outcome, nextAction }, "outcome")).toThrow(
		"outcome.nextAction.rung is invalid.",
	);
	expect(() => taskEscalationRecordFromValue({ rung: 3 }, "escalation")).toThrow("escalation.rung is invalid.");
});

it("preserves dropped host records before and between duplicate pairing keys", async () => {
	const at = "2026-10-01T00:00:00Z";
	const first = createCustomMessage("entry", "first", false, undefined, at);
	const second = { ...first, content: "second" };
	const head = createCustomMessage("note", "head", false, { cumulative: true }, at);
	const middle = { ...head, content: "middle" };
	const tail = { ...head, content: "tail" };
	const runner = {
		hasHandlers: () => true,
		emitContext: async () => ({ messages: [first, second], transientMessages: [] }),
	} as unknown as ExtensionRunner;
	const project = bindExtensionContextProjection(() => runner, {
		generation: () => 1,
		filter: (messages) => messages,
	});
	const messages = [head, first, middle, second, tail];
	expect((await project(messages)).messages).toEqual(messages);
});

it("holds a partial shell frame without re-emitting its payload", () => {
	const chunks: Buffer[] = [];
	const emit = (data: Buffer) => chunks.push(data);
	const first = Buffer.from("body|en");
	expect(emitShellPrefix(first, emit, -1)).toBe(first);
	const held = emitShellPrefix(first, emit, 4);
	const next = appendShellBytes(held, Buffer.from("d|"));
	expect(next.toString()).toBe("|end|");
	expect(Buffer.concat(chunks).toString()).toBe("body");
});

it("retires both knowledge listeners once and rejects a cancellation before the grant leaves the parent", async () => {
	const abort = new AbortController();
	const send = vi.fn();
	const peer = Object.assign(new EventEmitter(), { connected: true, send });
	const answer = answerTurnKnowledge(
		peer,
		"turn",
		() => {
			abort.abort();
			return "withdrawn during recheck";
		},
		abort.signal,
	);
	peer.emit("message", { type: "need-knowledge", turnId: "turn" });
	expect(send).not.toHaveBeenCalled();
	await expect(answer).resolves.toBe("ended");
	expect(peer.eventNames()).toEqual([]);

	const request = requestTurnKnowledge(peer, "next");
	peer.emit("message", { type: "knowledge", turnId: "turn", text: "stale" });
	peer.emit("disconnect");
	await expect(request).resolves.toEqual({ kind: "undelivered" });
	expect(peer.eventNames()).toEqual([]);
});

it("does not revoke a reply already handed to IPC or send it twice", async () => {
	const abort = new AbortController();
	let sent!: (error: Error | null) => void;
	const send = vi.fn((_message: object, done: typeof sent) => {
		sent = done;
	});
	const peer = Object.assign(new EventEmitter(), { connected: true, send });
	const answer = answerTurnKnowledge(peer, "turn", () => "granted", abort.signal);
	for (let i = 0; i < 2; i++) peer.emit("message", { type: "need-knowledge", turnId: "turn" });
	abort.abort();
	expect(send).toHaveBeenCalledTimes(1);
	sent(null);
	await expect(answer).resolves.toBe("answered");
	expect(peer.eventNames()).toEqual([]);
});

it("keeps the raw search artifact, a single preview and distinct broad-query identities", () => {
	const artifactStore = createInMemoryArtifactStore();
	const calls = new Map<string, number>();
	const broadQueryTracker = {
		recordBroadQuery(key: string) {
			const count = (calls.get(key) ?? 0) + 1;
			calls.set(key, count);
			return count;
		},
	};
	const rawOutput = "a\n".repeat(DEFAULT_MAX_BYTES);
	const common = { rawOutput, limit: 10, pattern: "test", artifactStore, broadQueryTracker };
	const find = packSearchOutput({ ...common, toolCallId: "f", toolName: "find", summary: "Extensions: ts: 10" });
	const grep = { ...common, toolName: "grep" as const, glob: "*.ts", linesTruncated: true };
	const first = packSearchOutput({ ...grep, toolCallId: "g" });
	const second = packSearchOutput({ ...grep, toolCallId: "g2" });
	expect(find.text).toMatch(
		/Summary - Extensions: ts: 10\]\n\n\[Full output: artifact tool-output:.*10 results limit reached/,
	);
	expect(find.details.resultLimitReached).toBe(10);
	expect(first.details.invalidationCandidate).toBeUndefined();
	expect(first.details).toMatchObject({ matchLimitReached: 10, linesTruncated: true });
	expect(second.details.invalidationCandidate).toBe(true);
	expect(second.text).toMatch(/10 matches limit reached.*Some lines truncated.*Do not repeat unchanged/);
	for (const { details } of [find, first, second]) {
		expect(details.truncation?.content).toBe("");
		expect(artifactStore.read(details.artifactId!)).toMatchObject({ content: rawOutput });
	}
	expect(artifactStore.referenceCount(first.details.artifactId!)).toBe(2);
});

it("keeps a new question observer attached when a previous subscriber retires twice", () => {
	const owner = {};
	const retire = subscribeHumanInputActivity(owner, vi.fn());
	retire();
	const seen: string[] = [];
	const request = {
		requestId: "first",
		source: "tool" as const,
		questions: [],
		acceptsImages: false,
		createdAt: "2026-01-01T00:00:00Z",
	};
	const stop = subscribeHumanInputActivity(owner, ({ request }) => seen.push(request.requestId));
	retire();
	publishHumanInputActivity(owner, { phase: "waiting", request });
	expect(seen).toEqual(["first"]);
	stop();
	const replayed: string[] = [];
	const off = subscribeHumanInputActivity(owner, (activity) => {
		replayed.push(activity.request.requestId);
		if (activity.request.requestId === "first")
			publishHumanInputActivity(owner, { phase: "waiting", request: { ...request, requestId: "second" } });
	});
	expect(replayed).toEqual(["first", "second"]);
	off();
});

it("round-trips evidence metadata with reserved JSON field names as detached data", () => {
	const metadata = Object.fromEntries([
		["__proto__", { label: "data" }],
		["constructor", "example"],
	]);
	const claim = normalizeWorkerClaimForHost({
		requestId: "job",
		status: "completed",
		summary: "Ready",
		changedFiles: [],
		evidence: { query: "review", sources: [{ id: "a", kind: "tool", trusted: false, metadata }], findings: [] },
	});
	expect(normalizeWorkerClaimForHost(claim)).toStrictEqual(claim);
	const entries: CustomEntry[] = [];
	appendWorkerClaimSnapshot(
		{
			appendCustomEntry(customType, data) {
				entries.push({
					type: "custom",
					id: "entry",
					parentId: null,
					timestamp: "2026-11-19T00:00:00Z",
					customType,
					data,
				});
				return "entry";
			},
		},
		claim,
	);
	const read = getWorkerClaimSnapshots(entries);
	expect(read[0]?.evidence?.sources[0]?.metadata).toStrictEqual(metadata);
	expect(Object.keys(read[0]!.evidence!.sources[0]!.metadata!)).toContain("__proto__");
	read[0]!.summary = "local";
	expect(getWorkerClaimSnapshots(entries)).toStrictEqual([claim]);
});

it("does not let a second channel stamp replace third-party origin", () => {
	const message = { role: "user" as const, content: "words", timestamp: 1 };
	const origin = { channel: "chat", text: "words", sender: "someone", verified: true };
	const owner = { channel: "chat", ref: "delivery", senderDigest: "sender" };
	expect(() => stampChannelInput(message, origin, owner)).toThrow(/already carries turn origin/);
	expect(turnOriginStampOf(message)).toMatchObject({ k: "inbound-channel", thirdParty: true });
});

it("merges active profile blocks in file order and leaves earlier filters intact after a bad block", () => {
	const active = ["focus"];
	const first = '<resource-profile name="focus">{"skills":{"allow":["a"]}}</resource-profile>';
	const second = [
		'<resource-profile name="other">{"skills":{"allow":["hidden"]}}</resource-profile>',
		'<resource-profile name="focus">{</resource-profile>',
		'<resource-profile name="focus">{"skills":{"allow":["b","a"],"block":["c"]}}</resource-profile>',
	].join("\n");
	const { profiles } = parseResourceProfileBlocks(first, { profileNames: active });
	const result = collectResourceProfileBlocks(second, active, profiles);
	expect(result.errors).toHaveLength(1);
	expect(profiles).toEqual({ focus: { skills: { allow: ["a", "b"], block: ["c"] } } });
	expect(profiles).toEqual(parseResourceProfileBlocks(first + second, { profileNames: active }).profiles);
});
