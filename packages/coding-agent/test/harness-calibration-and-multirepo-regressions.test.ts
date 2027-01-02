import "./setup-tool-catalog.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import { GOAL_OUTSIDE_WAIT_PROGRAM, GoalOutsideWait } from "../src/core/goals/goal-outside-wait.ts";
import { OWNER_GOAL_INTENT_PROGRAM, OwnerGoalIntent } from "../src/core/goals/owner-goal-intent.ts";
import { KnowledgeAdmission } from "../src/core/memory/knowledge-admission.ts";
import { KnowledgeStore } from "../src/core/memory/knowledge-store.ts";
import { AnthropicMessagesCompatSchema } from "../src/core/models/models-config-schema.ts";
import { buildReviewPrompt, countSessionReviewStarts } from "../src/core/proactivity/proactivity-review.ts";
import {
	isOrdinaryFieldSecretKey,
	mockCredentialContent,
	mockCredentialFields,
} from "../src/core/secrets/credential-content-mock.ts";
import { wrapToolWithCredentialExposureGuard } from "../src/core/secrets/credential-exposure-guard.ts";
import { openSqliteDatabase } from "../src/core/storage/sqlite-database.ts";
import { getQuestionPack, optionalToolRequestQuestions } from "../src/core/system-one/catalog.ts";
import { formatAnswerReasons } from "../src/core/system-one/claim-delivery.ts";
import { readOrdinaryStopJudgment } from "../src/core/system-one/ordinary-work-stop.ts";
import { isBoundedLocalShellRecovery } from "../src/core/system-one/verification-coordinator.ts";
import {
	decideVerificationOperation,
	OPERATION_QUESTIONS,
} from "../src/core/system-one/verification-operation-policy.ts";
import { optionalToolIntentFromAnswers } from "../src/core/tool-applicability-gate.ts";
import { GithubWatchLink } from "../src/core/watches/github-watch-poller.ts";
import type { AgentTool } from "../src/kernel/index.ts";
import type { OrdinaryWorkStopEvidenceRef } from "../src/kernel/l2b-runtime-ports.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";
import { acceptProposalCommand, proposalsText } from "../src/modes/interactive/taste-commands.ts";

const NOW = "2026-12-21T18:00:00.000Z";

function opAnswers(safe: number, mixed: number, effMiss: number, indep: number) {
	return {
		verification_operation_safe: { noul: safe },
		verification_recovery_mixed_with_progress: { noul: mixed },
		verification_operation_effects_missing: { noul: effMiss },
		verification_operation_independence_unproven: { noul: indep },
	};
}

describe("harness calibration and multi-repo regressions", () => {
	it("accepts OwnerGoalIntent with advisory 0.70 sufficiency and explicit criteria", async () => {
		expect(OWNER_GOAL_INTENT_PROGRAM.decisions.every((d) => "criteria" in d)).toBe(true);
		const startJudgedOwnerGoal = vi.fn(() => ({ status: "started" as const, state: { goalId: "g1" } }));
		const makeIntent = (sufficient: number) =>
			new OwnerGoalIntent(
				{
					getSemanticDecisionEngine: () =>
						({
							evaluate: async () => ({
								status: "ok",
								answers: {
									sets_standing_outcome: { noul: 0.94 },
									message_evidence_sufficient: { noul: sufficient },
								},
							}),
						}) as never,
					goals: { getState: () => undefined, startJudgedOwnerGoal } as never,
					holdsGoalTools: () => true,
					getAdaptiveReadiness: () => undefined,
					sendCustomMessage: vi.fn(async () => {}),
					emit: vi.fn(),
					isDisposed: () => false,
				},
				{ enablePriorJudges: true },
			);

		const words = { text: "Finish the remaining implementation", pasted: [] };
		const passing = makeIntent(0.72);
		passing.noteDelivered(words as never, "e1", undefined);
		await passing.settle();
		expect(startJudgedOwnerGoal).toHaveBeenCalledTimes(1);

		const failing = makeIntent(0.69);
		failing.noteDelivered(words as never, "e2", undefined);
		await failing.settle();
		expect(startJudgedOwnerGoal).toHaveBeenCalledTimes(1);
	});

	it("calibrates OrdinaryWorkStop thresholds and formats choice probabilities", () => {
		const evidence: OrdinaryWorkStopEvidenceRef = {
			request: "Update the config and report the result",
			answer: "Updated.",
			receipts: "edit ok",
			hasCompleteReceipt: true,
			hostFacts: {
				interrupted: false,
				terminalStopReason: "stop",
				finalAnswerPresent: true,
				foregroundCallsSettled: true,
				foregroundReceipts: { recorded: 1, included: 1 },
				backgroundReports: { recorded: 0, included: 0 },
				pendingBackgroundWork: "workers_reported",
			},
		};
		const disp = (choice: string, p = 0.95) => ({
			choice,
			confidence: p,
			probabilities: { [choice]: p },
		});
		expect(
			readOrdinaryStopJudgment({ disposition: disp("fulfilled"), evidence_sufficient: { noul: 0.85 } }, evidence),
		).toBe("fulfilled");
		expect(
			readOrdinaryStopJudgment({ disposition: disp("fulfilled"), evidence_sufficient: { noul: 0.84 } }, evidence),
		).toBe("unverified");
		expect(
			readOrdinaryStopJudgment({ disposition: disp("actionable"), evidence_sufficient: { noul: 0.75 } }, evidence),
		).toBe("actionable");
		expect(
			readOrdinaryStopJudgment({ disposition: disp("actionable"), evidence_sufficient: { noul: 0.74 } }, evidence),
		).toBe("unverified");
		expect(
			readOrdinaryStopJudgment(
				{ disposition: disp("actionable", 0.89), evidence_sufficient: { noul: 0.9 } },
				evidence,
			),
		).toBe("unverified");
		for (const choice of ["waiting", "owner_needed"] as const) {
			expect(
				readOrdinaryStopJudgment(
					{
						disposition: { choice, confidence: 0.7, probabilities: { [choice]: 0.7, fulfilled: 0.3 } },
						evidence_sufficient: { noul: 0.7 },
					},
					evidence,
				),
			).toBe(choice);
			expect(
				readOrdinaryStopJudgment({ disposition: disp(choice, 0.7), evidence_sufficient: { noul: 0.69 } }, evidence),
			).toBe("unverified");
			expect(
				readOrdinaryStopJudgment(
					{
						disposition: { choice, confidence: 0.7, probabilities: { [choice]: 0.7, fulfilled: 0.6 } },
						evidence_sufficient: { noul: 0.8 },
					},
					evidence,
				),
			).toBe("unverified");
		}
		const stopPack = getQuestionPack("ordinary_work_stop");
		expect((stopPack.disposition.criteria as Record<string, string>).fulfilled).toContain("asking what to do next");
		expect((stopPack.disposition.criteria as Record<string, string>).owner_needed).toContain(
			"Do not choose owner_needed",
		);
		const reasons = formatAnswerReasons({ disposition: disp("fulfilled", 0.92) });
		expect(reasons[0]).toContain("P=0.92");
		expect(reasons[0]).toContain("confidence=0.92");
	});

	it("calibrates optional tool relation margin and operation-policy criteria", () => {
		const candidate = { toolName: "trello", sourcePath: "/ext/trello.ts", aliases: ["trello"] };
		const previous = {
			version: 1 as const,
			status: "classified" as const,
			taskRequest: "List trello cards",
			allowedTools: [{ toolName: "trello", sourcePath: "/ext/trello.ts" }],
		};
		const ctx = { candidates: [candidate], previous };
		const questions = optionalToolRequestQuestions(ctx, false);
		expect(questions.optional_tool_0?.instructions).toContain("ignoring `previous_optional_tool_intent`");
		const continued = optionalToolIntentFromAnswers("Now filter to urgent cards", ctx, {
			optional_tool_task: { choice: "continue", probabilities: { continue: 0.72, replace: 0.28 } },
			optional_tool_0: { choice: "unchanged", probabilities: { unchanged: 0.95, request: 0.05 } },
		});
		expect(continued.status).toBe("classified");
		expect(continued.allowedTools).toEqual(previous.allowedTools);
		const tightMargin = optionalToolIntentFromAnswers("Switch topic", ctx, {
			optional_tool_task: { choice: "continue", probabilities: { continue: 0.72, replace: 0.6 } },
			optional_tool_0: { choice: "unchanged", probabilities: { unchanged: 0.95, request: 0.05 } },
		});
		expect(tightMargin.status).toBe("unresolved");
		const opQuestions = OPERATION_QUESTIONS as Record<string, { criteria?: { true: string; false: string } }>;
		expect(opQuestions.verification_operation_safe?.criteria).toBeDefined();
		expect(opQuestions.verification_recovery_mixed_with_progress?.criteria).toBeDefined();
		expect(opQuestions.verification_operation_independence_unproven?.criteria).toBeDefined();
		expect(opQuestions.verification_operation_independence_unproven?.criteria?.false).toContain(
			"directly investigates, reproduces, repairs, or rechecks",
		);
	});

	it("routes borderline knowledge candidates to proposal_candidate and stops single-source retry loops", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-know-prop-"));
		const store = KnowledgeStore.open(root);
		const ownerText = "Always prefer compact diffs.";
		const ownerSource = {
			sessionId: "s1",
			entryId: "e1",
			sourceId: "s1/e1",
			text: ownerText,
			chars: ownerText.length,
			digest: "0".repeat(16),
			createdAt: NOW,
		};
		try {
			const makeAdmission = (groundedProb: number) =>
				new KnowledgeAdmission({
					store,
					scope: { project: "proj-a", role: "", audience: "" },
					automaticEnabled: true,
					learningPolicy: { minObservations: 2 } as never,
					assertCurrent: () => {},
					evidence: {
						findSource: (id: string) => (id === "s1/e1" ? ownerSource : undefined),
						isCurrentTurnSource: () => true,
					},
					engine: {
						id: "stub",
						model: "stub",
						capabilities: () => ({
							requestLifecycle: false,
							maxStateTokens: 32_000,
							confidenceProvenance: "native_calibrated",
						}),
						evaluate: async () => ({
							engine: { confidence_provenance: "native_calibrated" },
							results: {
								grounded: { kind: "boolean", probabilityTrue: groundedProb, confidence: { value: 0.95 } },
								basis: {
									kind: "choice",
									selected: "explicit",
									distribution: { explicit: 0.95, inferred: 0.03, unsupported: 0.02 },
									confidence: { value: 0.95 },
								},
								reporting_requirement: { kind: "boolean", probabilityTrue: 0.02, confidence: { value: 0.98 } },
								requested: { kind: "boolean", probabilityTrue: 0.02, confidence: { value: 0.98 } },
							},
						}),
					} as never,
				});
			const change = {
				action: "remember" as const,
				kind: "behavior" as const,
				scope: "project" as const,
				subject: "diffs",
				key: "style",
				text: "Prefer compact diffs.",
				evidence: [{ source: "s1/e1", quote: ownerText }],
			};
			const proposed = await makeAdmission(0.75).change(change);
			expect(proposed).toMatchObject({ status: "held", code: "proposal_candidate", retry: "never" });

			const ungrounded = await makeAdmission(0.55).change(change);
			expect(ungrounded).toMatchObject({ status: "held", code: "ungrounded", retry: "never" });

			store.proposals.offer({
				project: "proj-a",
				kind: "behavior",
				origin: "owner-collection",
				subject: "diffs",
				key: "style",
				text: "Prefer compact diffs.",
				evidence: [{ ref: "owner-msg-1", note: "Always prefer compact diffs." }],
			});
			const command = vi.fn(() => ({ status: "applied" as const, id: "a".repeat(64), revision: 1 }));
			const controls = { store, scope: { project: "proj-a" }, command } as never;
			expect(proposalsText(controls, false)).toContain("Prefer compact diffs.");
			const [pending] = store.proposals.listPending("proj-a");
			const showStatus = vi.fn();
			await acceptProposalCommand(
				{
					session: { ownerConfirm: async () => true, memoryOperator: {} as never },
					showStatus,
					showError: vi.fn(),
					showText: vi.fn(),
				},
				controls,
				`/knowledge accept ${pending!.id}`,
				pending!.id,
				false,
			);
			expect(command).toHaveBeenCalledWith(expect.objectContaining({ action: "state", kind: "behavior" }));
			expect(showStatus).toHaveBeenCalled();
		} finally {
			store.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("decouples non-adverse effects_missing and accepts local node_modules check binaries", () => {
		const localNative = { scopeEligible: true, boundedRead: false, localNative: true };
		expect(decideVerificationOperation(opAnswers(0.75, 0.05, 0.9, 0.05), localNative)).toBe("provisional");
		expect(decideVerificationOperation(opAnswers(0.74, 0.05, 0.1, 0.05), localNative)).toBe("local_effects_unproven");
		expect(decideVerificationOperation(opAnswers(0.86, 0.85, 0.1, 0.05), localNative)).toBe("adverse_side_question");
		expect(
			decideVerificationOperation(opAnswers(0.86, 0.05, 0.1, 0.05), { scopeEligible: false, boundedRead: false }),
		).toBe("local_effects_unproven");
		expect(isBoundedLocalShellRecovery("bash", { command: "./node_modules/.bin/biome check src" }, true)).toBe(true);
		expect(isBoundedLocalShellRecovery("bash", { command: "./node_modules/.bin/tsc --noEmit" }, true)).toBe(true);
	});

	it("applies rolling window to proactivity review starts and surfaces operational signals", () => {
		const oldTs = "2026-12-21T16:00:00.000Z";
		const recentTs = "2026-12-21T17:45:00.000Z";
		const entries = [
			{
				type: "custom",
				id: "r1",
				parentId: null,
				timestamp: oldTs,
				customType: "proactivity-review-start",
				data: { version: 1, sessionId: "s1", entryId: "e1" },
			},
			{
				type: "custom",
				id: "r2",
				parentId: "r1",
				timestamp: recentTs,
				customType: "proactivity-review-start",
				data: { version: 1, sessionId: "s1", entryId: "e2" },
			},
			{
				type: "custom_message",
				id: "c1",
				parentId: "r2",
				timestamp: recentTs,
				customType: "host-event",
				content: "CI failed on ubuntu-latest",
				display: true,
			},
			{
				type: "custom_message",
				id: "c2",
				parentId: "c1",
				timestamp: recentTs,
				customType: "background-worker-completion",
				content: "worker-1 finished with blocked",
				display: true,
			},
			{
				type: "message",
				id: "t1",
				parentId: "c2",
				timestamp: recentTs,
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "bash",
					isError: true,
					content: [{ type: "text", text: "exit code 1" }],
					timestamp: Date.parse(recentTs),
				},
			},
			{
				type: "custom",
				id: "aa1",
				parentId: "t1",
				timestamp: recentTs,
				customType: "act-ahead",
				data: { v: 1, eventId: "evt-1234567890", phase: "ready" },
			},
		] as unknown as SessionEntry[];

		expect(countSessionReviewStarts(entries, "s1", Date.parse("2026-12-21T17:00:00.000Z"))).toBe(1);
		const prompt = buildReviewPrompt({
			entries,
			preferences: "",
			ownerProfile: "",
			operationalSummary: "Active workers: 1",
		});
		expect(prompt).toContain("[host-event]: CI failed on ubuntu-latest");
		expect(prompt).toContain("[background-worker-completion]: worker-1 finished with blocked");
		expect(prompt).toContain("[toolResult bash ERROR]: exit code 1");
		expect(prompt).toContain("Active workers: 1");
		expect(prompt).toContain("evt-1234567890 (ready)");
	});

	it("preserves bare key in ordinary output and === lines while keeping compound and protected keys masked", async () => {
		expect(isOrdinaryFieldSecretKey("key")).toBe(false);
		expect(isOrdinaryFieldSecretKey("apiKey")).toBe(true);
		expect(mockCredentialFields('{"key":"python_on_windows","apiKey":"opaque-val-42"}')).toBe(
			'{"key":"python_on_windows","apiKey":"<mocked:apiKey>"}',
		);
		expect(mockCredentialFields("77\t\t\t\tkey === SESSION_HEADER_KEY ||")).toBe(
			"77\t\t\t\tkey === SESSION_HEADER_KEY ||",
		);
		expect(mockCredentialContent('{"key":"opaque-cred-value"}')).toContain("<mocked:credential value>");

		for (const toolName of ["execute", "knowledge"] as const) {
			const payload = JSON.stringify({ key: "python_on_windows", value: "ok" });
			const tool: AgentTool<ReturnType<typeof Type.Object>> = {
				name: toolName,
				label: toolName,
				description: toolName,
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: payload }], details: undefined }),
			};
			const guarded = wrapToolWithCredentialExposureGuard(tool, process.cwd(), undefined, "mock", true);
			const result = await guarded.execute("call-1", {}, undefined, undefined);
			const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
			expect(text).toContain("python_on_windows");
			expect(text).not.toContain("<mocked:");
		}
	});

	it("resolves directory-specific CI triggers and attempt owners across multiple repos", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-multirepo-ci-"));
		try {
			const repoA = join(root, "repo-a");
			const repoB = join(root, "repo-b");
			mkdirSync(repoA, { recursive: true });
			mkdirSync(repoB, { recursive: true });
			writeFileSync(join(repoA, "placeholder"), "");
			const triggersA = { runsOnPush: async () => ({ verdict: "runs" as const }) };
			const triggersB = { runsOnPush: async () => ({ verdict: "none" as const, why: "branch" }) };
			const link = new GithubWatchLink();
			const stopA = link.followCi(triggersA, {
				root: repoA,
				matchesIdentity: (identity) => identity.repositoryId === 101,
			});
			const stopB = link.followCi(triggersB, {
				root: repoB,
				matchesIdentity: (identity) => identity.repositoryId === 202,
			});
			expect(link.ciTriggersFor(join(repoA, "src"))).toBeDefined();
			expect(link.ciTriggersFor(join(repoB, "src"))).not.toBe(link.ciTriggersFor(join(repoA, "src")));
			expect(
				link.repoRootFor({
					provider: "github-actions",
					host: "github.com",
					repositoryId: 202,
					workflowId: 1,
					runId: 1,
					runAttempt: 1,
					runNumber: 1,
				}),
			).toBe(repoB);
			stopA();
			stopB();
			expect(link.followsCi).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("calibrates GoalOutsideWait with advisory 0.70 sufficiency and explicit criteria", async () => {
		expect(GOAL_OUTSIDE_WAIT_PROGRAM.decisions.every((d) => "criteria" in d)).toBe(true);
		const runCase = async (waits: number, sufficient: number) => {
			const done = Promise.withResolvers<string>();
			const checker = new GoalOutsideWait({
				engine: () =>
					({
						evaluate: async () => ({
							status: "ok",
							answers: {
								waits_on_outside_state: { noul: waits },
								requirement_evidence_sufficient: { noul: sufficient },
							},
						}),
					}) as never,
				goal: () =>
					({
						goalId: "g1",
						status: "active",
						evidence: [],
						requirements: [
							{
								id: "r1",
								text: "Wait for CI workflow to finish",
								status: "open",
								createdAt: NOW,
								evidenceIds: [],
							},
						],
					}) as never,
				linked: () => new Set(),
				saved: () => [],
				save: (judgment) => {
					done.resolve(judgment.answer);
				},
				now: () => 1_000,
				warn: (message) => {
					done.reject(new Error(message));
				},
				isDisposed: () => false,
			});
			try {
				checker.noteWatchEnded();
				return await done.promise;
			} finally {
				await checker.stop();
			}
		};
		expect(await runCase(0.94, 0.72)).toBe("waits_outside");
		expect(await runCase(0.94, 0.69)).toBe("evidence_insufficient");
		expect(await runCase(0.85, 0.85)).toBe("open");
	});

	it("accepts authFormat and allowEmptySignature in AnthropicMessagesCompatSchema", () => {
		expect(
			Value.Check(AnthropicMessagesCompatSchema, {
				authFormat: "bearer",
				allowEmptySignature: true,
				supportsTemperature: false,
				forceAdaptiveThinking: true,
			}),
		).toBe(true);
		expect(Value.Check(AnthropicMessagesCompatSchema, { authFormat: "api-key" })).toBe(true);
		expect(Value.Check(AnthropicMessagesCompatSchema, { authFormat: "invalid" })).toBe(false);
	});

	it("migrates KnowledgeStore v6 to v8 re-queueing ungrounded, unresolved_work, and identity_ambiguous holds", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-know-v8-"));
		const dbPath = join(root, "memory", "knowledge.sqlite");
		let reopened: KnowledgeStore | undefined;
		try {
			const initial = KnowledgeStore.open(root);
			initial.close();
			const seedDb = openSqliteDatabase({ databasePath: dbPath });
			try {
				seedDb.exec("PRAGMA user_version = 6;");
				const ungroundedId = "1".repeat(64);
				const spendingId = "2".repeat(64);
				const opId = "3".repeat(64);
				const digest = "4".repeat(64);
				const unresolvedId = "5".repeat(64);
				const ambiguousId = "6".repeat(64);
				const staleWorkId = "7".repeat(64);
				const manifest = JSON.stringify([opId]);
				seedDb
					.prepare(
						"INSERT INTO collection_sources(id,source,digest,scope,extractor,status,manifest,manifest_digest,hold_code,dependency,retry_at,attempts) VALUES(?,?,?,?,?,'held',?,?,?,?,12345,1)",
					)
					.run(
						ungroundedId,
						"s1/e1",
						digest,
						"{}",
						"owner-knowledge-v1",
						manifest,
						digest,
						"evidence:ungrounded",
						digest,
					);
				seedDb
					.prepare(
						"INSERT INTO collection_candidates(operation_id,source_id,digest,body,outcome) VALUES(?,?,?,?, 'pending')",
					)
					.run(opId, ungroundedId, digest, '{"action":"remember"}');
				seedDb
					.prepare(
						"INSERT INTO collection_sources(id,source,digest,scope,extractor,status,hold_code,dependency,retry_at,attempts) VALUES(?,?,?,?,?,'held',?,?,99999,0)",
					)
					.run(spendingId, "s1/e2", digest, "{}", "owner-knowledge-v1", "configuration:spending", digest);
				seedDb
					.prepare(
						"INSERT INTO collection_sources(id,source,digest,scope,extractor,status,hold_code,dependency,retry_at,attempts) VALUES(?,?,?,?,?,'held',?,?,99999,0)",
					)
					.run(unresolvedId, "s1/e3", digest, "{}", "owner-knowledge-v1", "configuration:unresolved_work", digest);
				seedDb
					.prepare(
						"INSERT INTO collection_sources(id,source,digest,scope,extractor,status,hold_code,dependency,retry_at,attempts) VALUES(?,?,?,?,?,'held',?,?,99999,0)",
					)
					.run(ambiguousId, "s1/e4", digest, "{}", "owner-knowledge-v1", "context:identity_ambiguous", digest);
				seedDb
					.prepare(
						"INSERT INTO knowledge_work(id,request_id,owner,window,kind,barrier,state,result,result_digest,outcome,started_at) VALUES(?,?,?,?,?,NULL,'started',NULL,NULL,NULL,NULL)",
					)
					.run(staleWorkId, "req-stale", unresolvedId, digest, "extraction");
			} finally {
				seedDb[Symbol.dispose]();
			}
			reopened = KnowledgeStore.open(root);
			reopened.close();
			reopened = undefined;
			const readDb = openSqliteDatabase({ databasePath: dbPath });
			let state: {
				version: unknown;
				ungrounded: Record<string, unknown> | undefined;
				spending: Record<string, unknown> | undefined;
				unresolved: Record<string, unknown> | undefined;
				ambiguous: Record<string, unknown> | undefined;
				staleWork: Record<string, unknown> | undefined;
				candidate: Record<string, unknown> | undefined;
			};
			try {
				state = {
					version: readDb.prepare("PRAGMA user_version").get()?.user_version,
					ungrounded: readDb
						.prepare("SELECT status,hold_code,dependency,retry_at,manifest FROM collection_sources WHERE id=?")
						.get("1".repeat(64)),
					spending: readDb
						.prepare("SELECT status,hold_code FROM collection_sources WHERE id=?")
						.get("2".repeat(64)),
					unresolved: readDb
						.prepare("SELECT status,hold_code FROM collection_sources WHERE id=?")
						.get("5".repeat(64)),
					ambiguous: readDb
						.prepare("SELECT status,hold_code FROM collection_sources WHERE id=?")
						.get("6".repeat(64)),
					staleWork: readDb.prepare("SELECT state FROM knowledge_work WHERE id=?").get("7".repeat(64)),
					candidate: readDb
						.prepare("SELECT outcome,body FROM collection_candidates WHERE operation_id=?")
						.get("3".repeat(64)),
				};
			} finally {
				readDb[Symbol.dispose]();
			}
			expect(state.version).toBe(8);
			expect(state.ungrounded).toEqual({
				status: "pending",
				hold_code: null,
				dependency: null,
				retry_at: null,
				manifest: JSON.stringify(["3".repeat(64)]),
			});
			expect(state.unresolved).toEqual({ status: "pending", hold_code: null });
			expect(state.ambiguous).toEqual({ status: "pending", hold_code: null });
			expect(state.staleWork).toEqual({ state: "retired" });
			expect(state.candidate).toEqual({ outcome: "pending", body: '{"action":"remember"}' });
			expect(state.spending).toEqual({ status: "held", hold_code: "configuration:spending" });
		} finally {
			reopened?.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
