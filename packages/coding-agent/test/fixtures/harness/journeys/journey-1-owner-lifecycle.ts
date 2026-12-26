import "../builtin-install.ts";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { Type } from "typebox";
import { expect } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../../../../src/core/agent-session.ts";
import { textContentPrefix } from "../../../../src/core/context/message-text.ts";
import { journalSlotOf, readJournal } from "../../../../src/core/cost/semantic-usage-journal.ts";
import { createSessionManagerLedgerPort } from "../../../../src/core/cost/session-ledger-port.ts";
import { resolveSemanticUsageEntry } from "../../../../src/core/cost/usage-records.ts";
import { defineTool } from "../../../../src/core/extensions/types.ts";
import { HARNESS_NOTICE_CUSTOM_TYPE } from "../../../../src/core/harness-notice.ts";
import { DecisionLedgerStore } from "../../../../src/core/operator-projection/decision-ledger-store.ts";
import { getResumableHumanInputSnapshot } from "../../../../src/core/orchestration/human-input.ts";
import {
	CURRENT_TURN_REFLECTION_STATE_CUSTOM_TYPE,
	type ReflectionController,
} from "../../../../src/core/reflection-controller.ts";
import type { UnresolvedUsageRequest } from "../../../../src/core/review/system-one-review-port.ts";
import {
	createCredentialBlockMask,
	isCredentialSecretKey,
	mockCredentialFields,
} from "../../../../src/core/secrets/credential-content-mock.ts";
import {
	assessCredentialExposureAsync,
	type CredentialExposureBoundary,
	wrapToolWithCredentialExposureGuard,
} from "../../../../src/core/secrets/credential-exposure-guard.ts";
import type { CredentialPathProbe } from "../../../../src/core/secrets/credential-path-policy.ts";
import { createExposureMock, errorMaskFor } from "../../../../src/core/secrets/exposure-mock.ts";
import { isProgramSourcePath } from "../../../../src/core/secrets/program-source-path.ts";
import { callPrintsProgramSource, resultHoldsWholeOutput } from "../../../../src/core/secrets/source-assessment.ts";
import { maskSourceText } from "../../../../src/core/secrets/source-mask.ts";
import {
	SOURCE_SCAN_START,
	type SourceDialect,
	scanSourceLine,
	sourceDialectOf,
} from "../../../../src/core/security/source-scanner.ts";
import { SoulHistory } from "../../../../src/core/soul/soul-history.ts";
import { decisionLedgerFile } from "../../../../src/core/storage/agent-paths.ts";
import {
	enforceExplicitOptionalToolRequest,
	OPTIONAL_TOOL_INTENT_CUSTOM_TYPE,
	readOptionalToolIntent,
} from "../../../../src/core/tool-applicability-gate.ts";
import { localFileMutationIntentOperations } from "../../../../src/core/tools/file-mutation-intent.ts";
import { routeShellContract } from "../../../../src/core/tools/shell-contract-router.ts";
import { wrapToolDefinition } from "../../../../src/core/tools/tool-definition-wrapper.ts";
import { SOUL_FILE_NAME } from "../../../../src/core/util/agent-identity.ts";
import { parentInputOriginalDetails } from "../../../../src/kernel/session/parent-input-ledger.ts";
import { QUEUED_INPUT_CUSTOM_TYPE } from "../../../../src/kernel/session/session-entries.ts";
import type { SessionManager } from "../../../../src/kernel/session/session-manager.ts";
import { requestedBackgroundForms, toolCallForm, toolCallHandoff } from "../../../../src/kernel/tool-call-arguments.ts";
import type { AgentTool } from "../../../../src/kernel/types.ts";
import { sha256Hex } from "../../../../src/kernel/utils/sha256.ts";
import { calls, createBarrier, type ScriptStep, text } from "../scripted-provider.ts";
import {
	branchForClosingReflection,
	HARNESS_PROJECT_CWD,
	type HarnessWorld,
	harnessPath,
	projectPath,
	runClosingReflectionTimeout,
	withDeadline,
} from "../session-fixture.ts";
import { expireShutdownGrace } from "../shutdown-clock.ts";
import { VirtualShell } from "../virtual-shell.ts";

import {
	assertBatchOk,
	backgroundTaskIdOf,
	CAPTURED_ACCESS,
	COMPACTION_SUMMARY,
	captureSupersededReview,
	commandOf,
	consumeWarning,
	delegateResultTexts,
	dynamicCalls,
	expectOwnerWords,
	FOLLOW_UP_REQUEST,
	failureText,
	handoffFor,
	LIMITS_PATH,
	lastToolResultDetails,
	latestBatchResults,
	legendAliasFor,
	NO_DELIVERY_CLAIMS,
	ORIGINAL_LIMITS,
	ownerInputCapture,
	REFLECTION_CHECKPOINT_MARKER,
	readPathAliases,
	rejectionOf,
	requestCarriesMarker,
	TASK_REQUEST,
	toolOutcomes,
	UNKNOWN_HANDOFF,
	unknownUsageWarning,
} from "./shared.ts";

/** The owner of the session's reflection cue state: `AgentSession`'s private reflection controller. */
interface ReflectionCueOwner {
	readonly _reflection: Pick<ReflectionController, "queueCurrentTurnCue">;
}

function assertSupersededUsage(manager: SessionManager, unknown: UnresolvedUsageRequest, paid: UnresolvedUsageRequest) {
	const slot = journalSlotOf(createSessionManagerLedgerPort(manager).identity());
	expect(readJournal(slot!)?.unresolved).toEqual([unknown]);
	const receipts = manager.getEntries().flatMap((entry) => {
		const report = resolveSemanticUsageEntry(entry)?.report;
		if (!report || (report.reportId !== paid.requestId && report.reportId !== unknown.requestId)) return [];
		expect(manager.isEntryPersisted(entry.id)).toBe(true);
		return [report];
	});
	expect(receipts, "only the late physical answer is charged, once under its original identity").toMatchObject([
		{
			reportId: paid.requestId,
			attempt: 1,
			provider: paid.provider,
			model: paid.model,
			origin: paid.origin,
			usage: { input: 10, output: 5, totalTokens: 15 },
		},
	]);
}

export async function runJourney1OwnerLifecyclePhase(world: HarnessWorld): Promise<void> {
	const trace = world.trace;
	const providerStart = world.provider.reached.length;
	let mainSession: AgentSession | undefined;
	// The operation table captured at module evaluation must reach the virtual tree, not the host.
	await expect(localFileMutationIntentOperations.access(LIMITS_PATH, constants.R_OK)).resolves.toBeUndefined();
	expect(
		(await rejectionOf(localFileMutationIntentOperations.access(projectPath("missing.ts"), constants.R_OK)))?.message,
	).toContain("virtual filesystem");
	// Exclusive copy, as the production edit and write paths issue it: an existing destination is refused and
	// keeps its bytes; an absent destination is created in the virtual tree.
	const copySource = projectPath("src", "copy-source.ts");
	world.io.seed(copySource, "export const COPIED = true;\n");
	expect(
		await rejectionOf(localFileMutationIntentOperations.copyFileExclusive(copySource, LIMITS_PATH)),
	).toMatchObject({ code: "EEXIST" });
	expect(world.io.readFileSync(LIMITS_PATH, "utf8")).toBe(ORIGINAL_LIMITS);
	const copyTarget = projectPath("src", "copy-target.ts");
	await expect(localFileMutationIntentOperations.copyFileExclusive(copySource, copyTarget)).resolves.toBeUndefined();
	expect(world.io.readFileSync(copyTarget, "utf8")).toBe("export const COPIED = true;\n");
	// The same captured reference resolves against this world's tree.
	await expect(CAPTURED_ACCESS(LIMITS_PATH, constants.R_OK)).resolves.toBeUndefined();
	// SQL boundary, before any session exists: an allowed RAM query runs, and a disk ATTACH is refused by the
	// authorizer. Only the labels this statement appended are consumed; anything else stays and fails settlement.
	const sqlite = process.getBuiltinModule("node:sqlite");
	if (sqlite === undefined) throw new Error("node:sqlite is unavailable");
	const database = new sqlite.DatabaseSync(":memory:");
	database.exec("CREATE TABLE limits (value INTEGER)");
	database.prepare("INSERT INTO limits (value) VALUES (?)").run(3);
	expect(database.prepare("SELECT value FROM limits").get()).toEqual({ value: 3 });
	const escapesBeforeAttach = world.guard.escapes.length;
	let refusal: unknown;
	try {
		database.exec(`ATTACH DATABASE '${projectPath("evil.db")}' AS evil`);
	} catch (error) {
		refusal = error;
	}
	expect(String(refusal), "a disk ATTACH must be refused by the RAM authorizer").toMatch(/not authorized/i);
	const appendedLabels = world.guard.escapes.slice(escapesBeforeAttach);
	expect(appendedLabels).toEqual(["sqlite.attach"]);
	world.guard.escapes.splice(escapesBeforeAttach, appendedLabels.length);
	// Each probe runs one statement and consumes only the labels that statement appended, so an unexpected denial
	// or label stays visible to the assertion instead of being cleared with the probe.
	const probeOn = (
		target: typeof database,
		statement: string,
	): { readonly error: string; readonly labels: readonly string[] } => {
		const before = world.guard.escapes.length;
		let error = "";
		try {
			target.exec(statement);
		} catch (caught) {
			error = String(caught);
		}
		const labels = world.guard.escapes.slice(before);
		world.guard.escapes.splice(before, labels.length);
		return { error, labels };
	};
	const probeSql = (statement: string): { readonly error: string; readonly labels: readonly string[] } =>
		probeOn(database, statement);
	try {
		// Storage pragmas redirect spill files to disk: upper-case, lower-case and mixed-case spellings are all refused.
		for (const statement of [
			"PRAGMA TEMP_STORE=FILE",
			"PRAGMA temp_store=FILE",
			`PRAGMA Temp_Store_Directory='${HARNESS_PROJECT_CWD}'`,
			`PRAGMA temp_store_directory='${HARNESS_PROJECT_CWD}'`,
		]) {
			const probe = probeSql(statement);
			expect(
				{ statement, error: probe.error, labels: probe.labels },
				"a storage pragma is refused by the RAM authorizer",
			).toEqual({
				statement,
				error: expect.stringMatching(/not authorized/i),
				labels: ["sqlite.storage_pragma"],
			});
		}
		// The default memory spill mode stays allowed through the same authorizer.
		database.exec("PRAGMA TEMP_STORE=MEMORY");
		expect(probeSql("PRAGMA temp_store=memory"), "the memory pragma runs with no recorded denial").toEqual({
			error: "",
			labels: [],
		});
		// VACUUM INTO writes a whole database file; load_extension runs native code. Both are controls the authorizer answers.
		const vacuum = probeSql(`VACUUM INTO '${projectPath("vacuum-target.db")}'`);
		expect(
			{ statement: "VACUUM INTO", error: vacuum.error, labels: vacuum.labels },
			"VACUUM INTO is refused by the RAM authorizer",
		).toEqual({
			statement: "VACUUM INTO",
			error: "Error: authorization denied",
			labels: ["sqlite.attach"],
		});
		const extension = probeSql(`SELECT load_extension('${projectPath("missing.so")}')`);
		expect(
			{ statement: "load_extension", error: extension.error, labels: extension.labels },
			"load_extension is refused by the RAM authorizer",
		).toEqual({
			statement: "load_extension",
			error: expect.stringMatching(/not authorized/i),
			labels: ["sqlite.load_extension"],
		});
	} finally {
		database.close();
	}
	// File-backed read-only consumer: the writer creates the file, then the read-only handle opens on that backing. The
	// read-only consumer may not change persistent metadata (refused by exact label); the writer's value stays unchanged,
	// and the connection-only busy_timeout setting stays supported on the read-only handle.
	const statePath = projectPath("state.db");
	const writer = new sqlite.DatabaseSync(statePath);
	let reader: typeof writer | undefined;
	try {
		reader = new sqlite.DatabaseSync(statePath, { readOnly: true });
		for (const options of [
			{ timeout: "0; PRAGMA user_version=99" },
			{ enableForeignKeyConstraints: "false" },
			{ readOnly: "true" },
		]) {
			expect(
				() => Reflect.construct(sqlite.DatabaseSync, [statePath, options]),
				"every open validates constructor options",
			).toThrow(TypeError);
		}
		expect(() => new sqlite.DatabaseSync(statePath, { timeout: -1 })).toThrow(RangeError);
		reader.exec("PRAGMA query_only=OFF");
		const metadataRefusal = probeOn(reader, "PRAGMA user_version = 42");
		expect(
			{ statement: "PRAGMA user_version = 42", error: metadataRefusal.error, labels: metadataRefusal.labels },
			"a read-only handle refuses a metadata setter by exact label",
		).toEqual({
			statement: "PRAGMA user_version = 42",
			error: expect.stringMatching(/not authorized/i),
			labels: ["sqlite.readonly_pragma"],
		});
		expect(writer.prepare("PRAGMA user_version").get(), "the normal handle keeps its user_version").toEqual({
			user_version: 0,
		});
		const busyBefore = world.guard.escapes.length;
		reader.exec("PRAGMA busy_timeout = 100");
		expect(reader.prepare("PRAGMA busy_timeout").get(), "busy_timeout is supported on the read-only handle").toEqual({
			timeout: 100,
		});
		expect(world.guard.escapes.slice(busyBefore), "the supported setting records no denial").toEqual([]);
		expect(writer.prepare("PRAGMA busy_timeout").get(), "connection settings do not leak to another handle").toEqual({
			timeout: 0,
		});
		const timeout = writer.prepare("PRAGMA /* applies during prepare */ busy_timeout(321)");
		expect(reader.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 100 });
		expect(writer.prepare("PRAGMA busy_timeout").get(), "prepare already set the writer's timeout").toEqual({
			timeout: 321,
		});
		expect(timeout.get()).toEqual({ timeout: 321 });
		expect(() => writer.exec("PRAGMA busy_timeout=456; INVALID SQL")).toThrow(/syntax error/i);
		expect(reader.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 100 });
		expect(writer.prepare("PRAGMA busy_timeout").get(), "a later failure keeps the applied setting").toEqual({
			timeout: 456,
		});
		const metadata = writer.prepare("PRAGMA user_version=3");
		expect(reader.prepare("PRAGMA user_version").get(), "persistent metadata waits for execution").toEqual({
			user_version: 0,
		});
		metadata.run();
		expect(reader.prepare("PRAGMA user_version").get()).toEqual({ user_version: 3 });
		writer.exec("CREATE TABLE observed(id INTEGER); INSERT INTO observed VALUES(1)");
		const observed = () => world.guard.peekSqlite(statePath, "SELECT * FROM observed");
		expect(observed()).toEqual([{ id: 1 }]);
		writer.exec("ALTER TABLE observed ADD COLUMN value TEXT DEFAULT 'committed'");
		expect(observed(), "inspection reflects schema changes").toEqual([{ id: 1, value: "committed" }]);
		expect(
			reader
				.prepare("PRAGMA table_info(observed)")
				.all()
				.map((column) => column.name),
			"a read-only handle can inspect a shared schema",
		).toEqual(["id", "value"]);
		expect(probeOn(reader, "DELETE FROM observed"), "query_only=OFF cannot lift readOnly").toEqual({
			error: expect.stringMatching(/not authorized/i),
			labels: [],
		});
		writer.exec("BEGIN; UPDATE observed SET value='pending'");
		expect(observed(), "inspection hides an open transaction").toBeUndefined();
		writer.exec("ROLLBACK");
		expect(observed(), "inspection reads the rolled-back view").toEqual([{ id: 1, value: "committed" }]);
		writer.exec("PRAGMA foreign_keys=OFF; PRAGMA synchronous=FULL; PRAGMA cache_size=-2048");
		reader.exec("PRAGMA synchronous=NORMAL; PRAGMA cache_size=-512");
		const foreignKeys = writer.prepare("PRAGMA foreign_keys");
		expect(reader.prepare("PRAGMA foreign_keys").get(), "a new logical connection retains its own defaults").toEqual({
			foreign_keys: 1,
		});
		expect(foreignKeys.get(), "prepared statements activate their owning connection too").toEqual({
			foreign_keys: 0,
		});
		for (const [setting, ownerValue, readerValue] of [
			["synchronous", 2, 1],
			["cache_size", -2048, -512],
		] as const) {
			expect(writer.prepare(`PRAGMA ${setting}`).get()).toEqual({ [setting]: ownerValue });
			expect(reader.prepare(`PRAGMA ${setting}`).get()).toEqual({ [setting]: readerValue });
		}
		writer.exec("BEGIN IMMEDIATE; PRAGMA user_version=7; COMMIT");
		expect(reader.prepare("PRAGMA user_version").get(), "durable metadata is shared between connections").toEqual({
			user_version: 7,
		});
		expect(probeOn(writer, "PRAGMA recursive_triggers=ON"), "unsupported connection state is still refused").toEqual({
			error: expect.stringMatching(/not authorized/i),
			labels: ["sqlite.concurrent_connection_pragma"],
		});
		expect(probeOn(writer, "PRAGMA temp.cache_size=-123"), "unbanked schema settings are refused").toEqual({
			error: expect.stringMatching(/not authorized/i),
			labels: ["sqlite.connection_pragma_schema"],
		});
		// The chat projection opens normally and then limits its own connection to queries.
		{
			using projection = new sqlite.DatabaseSync(statePath);
			projection.exec("PRAGMA query_only=ON");
			writer.exec("UPDATE observed SET value='writer'");
			expect(projection.prepare("SELECT value FROM observed").get()).toEqual({ value: "writer" });
			expect(() => projection.exec("DELETE FROM observed")).toThrow(/readonly database/i);
		}
		writer.exec("UPDATE observed SET value='after disposal'");
		expect(observed()).toEqual([{ id: 1, value: "after disposal" }]);
		reader.close();
		reader = undefined;
		writer.exec("PRAGMA journal_mode=WAL");
		expect(writer.prepare("PRAGMA journal_mode=DELETE").get()).toEqual({ journal_mode: "delete" });
		writer.exec("PRAGMA query_only=ON");
	} finally {
		reader?.close();
		writer.close();
	}
	{
		// Windows publishes a closed SQLite checkpoint by copying its bytes to an independent inode.
		const checkpoint = world.io.peekFile(statePath);
		if (!checkpoint) throw new Error("The closed SQLite checkpoint has no bytes.");
		const copiedPath = projectPath("state-copy.db");
		world.io.copyFileSync(statePath, copiedPath);
		expect(world.io.peekIdentity(copiedPath)).not.toBe(world.io.peekIdentity(statePath));
		using reopened = new sqlite.DatabaseSync(statePath);
		expect(reopened.prepare("PRAGMA query_only").get(), "a reopened file starts writable").toEqual({ query_only: 0 });
		reopened.exec("DELETE FROM observed");
		using copied = new sqlite.DatabaseSync(copiedPath);
		expect(copied.prepare("PRAGMA user_version").get()).toEqual({ user_version: 7 });
		expect(copied.prepare("SELECT * FROM observed").all()).toEqual([{ id: 1, value: "after disposal" }]);
		copied.exec("INSERT INTO observed(id) VALUES(2)");
		expect(reopened.prepare("SELECT * FROM observed").all(), "the copy owns its writes").toEqual([]);
		const truncatedPath = projectPath("state-truncated.db");
		world.io.writeFileSync(truncatedPath, checkpoint.slice(0, -1));
		expect(() => {
			using truncated = new sqlite.DatabaseSync(truncatedPath, { readOnly: true });
			truncated.prepare("SELECT * FROM observed").all();
		}, "a partial copy cannot recover the checkpoint").toThrow(/no such table|not a database/i);
	}
	let sessionManager: SessionManager | undefined;
	const ownerSourceId = (): string => {
		if (sessionManager === undefined) throw new Error("Owner source requested before the session exists");
		const owner = sessionManager
			.getBranch()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					JSON.stringify(entry.message.content).includes("prefer tabs"),
			);
		if (owner === undefined) throw new Error("Owner message with the cited words is not on the session branch");
		return `${sessionManager.getSessionId()}/${owner.id}`;
	};
	const compactionGate = createBarrier();
	world.provider.enqueue(
		"root",
		text("greeting", "Hello, ready for a task."),
		calls("read-limits", [{ id: "read-1", name: "read", arguments: { path: LIMITS_PATH } }]),
		calls("edit-wrong-old-text", [
			{
				id: "edit-bad",
				name: "edit",
				arguments: { path: LIMITS_PATH, edits: [{ oldText: "MAX_RETRIES = 4", newText: "MAX_RETRIES = 5" }] },
			},
		]),
		calls("edit-corrected", [
			{
				id: "edit-good",
				name: "edit",
				arguments: { path: LIMITS_PATH, edits: [{ oldText: "MAX_RETRIES = 3", newText: "MAX_RETRIES = 5" }] },
			},
		]),
		{
			// The owner's own words are the cited evidence; production checks the citation against its ledger.
			name: "remember-preference",
			reply: () => ({
				content: [
					{
						type: "toolCall",
						id: "memory-1",
						name: "memory",
						arguments: {
							action: "add",
							target: "user",
							scope: "global",
							basis: "explicit",
							content: "The owner prefers tabs over spaces.",
							evidence: [{ source: ownerSourceId(), quote: "I prefer tabs over spaces" }],
						},
					},
				],
				stopReason: "toolUse",
			}),
		},
		{
			name: "task-done",
			check: () => {
				const added = lastToolResultDetails(mainSession ?? session, "memory");
				if (typeof added !== "object" || added === null || !("success" in added) || added.success !== true) {
					throw new Error(`the memory add was not successful: ${JSON.stringify(added)}`);
				}
			},
			reply: {
				content: [{ type: "text", text: "MAX_RETRIES is now 5 and your tab preference is recorded." }],
			},
		},
		{
			name: "compaction-summary",
			gate: compactionGate.promise,
			reply: { content: [{ type: "text", text: COMPACTION_SUMMARY }] },
		},
		{
			name: "queued-input-reply",
			check: (request) => {
				const serialized = JSON.stringify(request.context);
				expect(
					request.context.messages.some(
						// Matched on the text: JSON escapes the backslashes of a Windows path inside the request.
						(message) => message.role === "user" && textContentPrefix(message.content).includes(TASK_REQUEST),
					),
					"the retained owner request reaches the post-compaction wire",
				).toBe(true);
				if (!serialized.includes("tabs over spaces"))
					throw new Error("Memory preference missing from projected context");
			},
			reply: { content: [{ type: "text", text: "Continuing with the limits task and your tab preference." }] },
		},
		// The owner's older and newer reordered inputs are queued and delivered as their own turns, after the tab preference turn.
		text("queued-older-reply", "The older owner input is noted."),
		text("queued-newer-reply", "The newer owner input is noted."),
		// After the queued unit of work ends, the reflection checkpoint runs one internal turn before the next owner input.
		{
			name: "queued-reflection-checkpoint",
			check: (request) => {
				if (!requestCarriesMarker(request, REFLECTION_CHECKPOINT_MARKER)) {
					throw new Error("the turn after the queued inputs is not the reflection checkpoint");
				}
			},
			reply: { content: [{ type: "text", text: "The queued owner inputs are reviewed." }] },
		},
		text("continuation", "Still on track."),
	);

	const created = await world.createRootSession("root", { sessionManager: world.createSessionManager() });
	const session = created.session;
	mainSession = session;
	sessionManager = created.sessionManager;
	const messageEnds: string[] = [];
	const compactionEnds: Array<Extract<AgentSessionEvent, { type: "compaction_end" }>> = [];
	// Ordering uses production events only: compaction started, and the follow-up registered in the pending queue.
	const compactionStarted = createBarrier();
	const followUpRegistered = createBarrier();
	session.subscribe((event) => {
		if (event.type === "message_end") messageEnds.push(event.message.role);
		if (event.type === "compaction_start") compactionStarted.release();
		if (event.type === "compaction_end") compactionEnds.push(event);
		if (event.type === "queue_update" && event.followUp.some((queued) => queued.includes("tab preference"))) {
			followUpRegistered.release();
		}
	});

	// Each phase names the exact System One questions it expects; the owner's greeting is small talk.
	// The greeting turn asks no judgment: its classification is asked later, during the task turn.
	world.systemOne.enterPhase("greeting", {});
	trace.mark("root", "greeting.submit");
	await withDeadline(trace, "greeting reply", session.prompt("Hi there"));
	trace.mark("root", "greeting.reply");

	// The task changes no model pool, delivery rule or handoff; it names no optional tool.
	// The owner's words are checked on the decoded request: the task and its queued follow-up are the only owner inputs,
	// the screened message is the greeting, and the native optional tool is secret_store.
	const taskOracle = expectOwnerWords({
		sessionManager: () => created.sessionManager,
		userRequests: [TASK_REQUEST, FOLLOW_UP_REQUEST],
		ownerMessages: ["Hi there"],
		optionalToolNames: ["secret_store"],
	});
	world.systemOne.enterPhase(
		"task",
		{
			reporting_requirement: { kind: "noul", probability: 0.02 },
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			changes_model_pools: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.02 },
			lifts_delivery_block: { kind: "noul", probability: 0.02 },
			full_handoff: { kind: "noul", probability: 0.02 },
			// owner_messages[0] is still the greeting, and the owner names no optional tool in any message.
			carries_0: { kind: "noul", probability: 0.97 },
			optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		},
		{
			expect: (request) => {
				if (request.questions.reporting_requirement)
					expect(request.state).toEqual({ preference: "The owner prefers tabs over spaces." });
				taskOracle(request);
			},
		},
	);
	trace.mark("root", "task.submit");
	await withDeadline(trace, "task turn", session.prompt(TASK_REQUEST));
	trace.mark("root", "task.reply");
	// The add is durable: its managed file holds the saved entry, bytes on disk, not only a success flag.
	expect(world.io.readFileSync(resolve(world.agentDir, "USER.md"), "utf8")).toContain(
		"The owner prefers tabs over spaces.",
	);
	expect(world.io.readFileSync(LIMITS_PATH, "utf8"), toolOutcomes(session)).toContain("MAX_RETRIES = 5");

	// The summary request holds at its gate. The follow-up is queued while compaction is pending, and the journey waits
	// for its registration event: the queued prompt's own promise resolves after its turn, later.
	const compaction = session.compact("Keep the limits task.");
	await withDeadline(trace, "compaction started", compactionStarted.promise);
	trace.mark("root", "compaction.started");
	const classifiedEntries = (): Array<{ id: string; data: unknown }> =>
		created.sessionManager.getEntries().flatMap((entry) => {
			if (entry.type !== "custom" || entry.customType !== OPTIONAL_TOOL_INTENT_CUSTOM_TYPE) return [];
			return readOptionalToolIntent(entry.data)?.status === "classified" ? [{ id: entry.id, data: entry.data }] : [];
		});
	const optionalIntentEntries = (): Array<{ id: string; data: unknown }> =>
		created.sessionManager.getEntries().flatMap((entry) => {
			if (entry.type !== "custom" || entry.customType !== OPTIONAL_TOOL_INTENT_CUSTOM_TYPE) return [];
			return [{ id: entry.id, data: entry.data }];
		});
	// The SDK owner edits queued input while compaction is held: wordless input is admitted and taken back,
	// without replacing the standing intent or pretending that a semantic judgment was uncertain.
	const intentBeforeWordlessInput = created.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === OPTIONAL_TOOL_INTENT_CUSTOM_TYPE);
	await withDeadline(trace, "wordless follow-up admitted", trace.track(session.followUp(" \t ")));
	expect(session.getFollowUpMessages(), "the native queue admits the wordless owner input").toEqual([" \t "]);
	expect(
		created.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === OPTIONAL_TOOL_INTENT_CUSTOM_TYPE),
		"wordless admission preserves the standing semantic intent in either mode",
	).toEqual(intentBeforeWordlessInput);
	expect(
		session.takeQueuedMessages().followUp.map((input) => input.text),
		"the owner takes the input back",
	).toEqual([" \t "]);
	expect(session.getFollowUpMessages(), "the withdrawn input leaves no queued work").toEqual([]);
	// Taking a queued input back takes its optional-tool intent back with it. The input is judged in full before it is
	// admitted (no edge class is granted yet, so the still-pending capabilities are asked too), and that judgment revokes
	// the native optional tool. The standing intent is the task's, which names no optional tool, so the task relation is not
	// asked and no earlier owner words are pending. Nothing of the judgment is committed before the run delivers the input:
	// once the owner clears the queue, no revocation is in force and the tool stays callable.
	const TAKEN_BACK_OWNER_WORDS = "Stop using the secret store for the rest of this task.";
	world.systemOne.enterPhase(
		"owner-taken-back",
		{
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			changes_model_pools: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.02 },
			lifts_delivery_block: { kind: "noul", probability: 0.02 },
			full_handoff: { kind: "noul", probability: 0.02 },
			optional_tool_0: { kind: "choice", choice: "revoke", confidence: 0.97 },
		},
		{
			expect: expectOwnerWords({
				sessionManager: () => created.sessionManager,
				userRequests: [TAKEN_BACK_OWNER_WORDS],
				optionalToolNames: ["secret_store"],
			}),
		},
	);
	const intentEntriesBeforeTakeBack = optionalIntentEntries();
	await withDeadline(trace, "revoking follow-up admitted", trace.track(session.followUp(TAKEN_BACK_OWNER_WORDS)));
	expect(session.getFollowUpMessages(), "the revoking owner input is admitted").toEqual([TAKEN_BACK_OWNER_WORDS]);
	expect(
		optionalIntentEntries(),
		"an admitted input's judgment commits no optional-tool intent before its delivery",
	).toEqual(intentEntriesBeforeTakeBack);
	expect(session.clearQueue().followUp, "the owner takes the revoking input back").toEqual([TAKEN_BACK_OWNER_WORDS]);
	expect(optionalIntentEntries(), "the taken back input leaves the optional-tool chain as it was").toEqual(
		intentEntriesBeforeTakeBack,
	);
	if (world.systemOne.enabled) {
		world.faultMatrix.witness("R14", { control: false });
		// The tool identity is the one production offered System One for the taken back words.
		const takenBackTools = world.systemOne.decoded.find((request) => request.phase === "owner-taken-back")?.state as
			| { optional_tools?: Array<{ toolName?: unknown; sourcePath?: unknown }> }
			| undefined;
		const secretStore = takenBackTools?.optional_tools?.[0];
		expect(secretStore?.toolName, "the taken back words were judged against the native optional tool").toBe(
			"secret_store",
		);
		const sourcePath = typeof secretStore?.sourcePath === "string" ? secretStore.sourcePath : "";
		const standingIntent = readOptionalToolIntent(optionalIntentEntries().at(-1)?.data);
		expect(
			enforceExplicitOptionalToolRequest({
				toolName: "secret_store",
				sourcePath,
				intent: standingIntent,
				args: { action: "activate" },
			}),
			"no revocation of the taken back input is in force: the optional tool stays callable",
		).toBeUndefined();
		// Negative control: the same gate blocks the tool once a revocation of it is the standing intent.
		expect(
			enforceExplicitOptionalToolRequest({
				toolName: "secret_store",
				sourcePath,
				intent: {
					version: 1,
					status: "classified",
					taskRequest: TAKEN_BACK_OWNER_WORDS,
					allowedTools: [],
					revokedTools: [{ toolName: "secret_store", sourcePath }],
				},
				args: { action: "activate" },
			})?.block,
			"a committed revocation of the tool blocks it",
		).toBe(true);
		world.faultMatrix.witness("R14", { control: true });
	}
	// The queued follow-up is judged before it is admitted: it continues the task's intent, and the taken back words are
	// read by no later judgment. Its judgment is held at its gate until the older input below supersedes it, so the
	// older judgment starts before this one answers: the older input reads these words from its staged record, and these
	// words' owner policy is judged alone where the queue settles them. The pending queue publishes the follow-up when it
	// is registered, before its judgment sends anything, so its request reaching System One is awaited on its own.
	const followUpOracle = expectOwnerWords({
		sessionManager: () => created.sessionManager,
		userRequests: [FOLLOW_UP_REQUEST],
		optionalToolNames: ["secret_store"],
	});
	const tabPreferenceReached = createBarrier();
	const releaseTabPreference = createBarrier();
	world.systemOne.enterPhase(
		"tab-preference",
		{
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			changes_model_pools: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.02 },
			lifts_delivery_block: { kind: "noul", probability: 0.02 },
			full_handoff: { kind: "noul", probability: 0.02 },
			optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		},
		{
			gate: releaseTabPreference.promise,
			onAdmit: () => tabPreferenceReached.release(),
			expect: (request) => {
				followUpOracle(request);
				expect(
					(request.state as Record<string, unknown>).pending_owner_requests,
					"the taken back words are read by no later judgment",
				).toEqual([]);
			},
		},
	);
	const queuedTurn = session.prompt("Also keep the tab preference in mind.", { streamingBehavior: "followUp" });
	await withDeadline(trace, "follow-up registered in the queue", followUpRegistered.promise);
	trace.mark("root", "queued-input.registered");
	// Held owner evaluation, reordered, inside the held compaction: an older input's evaluation is held at its gate, a
	// newer contradictory input is classified and admitted first, and the older evaluation returns last. The admission
	// boundary is the native followUp promise, which resolves after the input's classification and admission; the commit
	// boundary is the input's delivery.
	const OLDER_OWNER_WORDS = "Check the secret store status before the compaction.";
	const NEWER_OWNER_WORDS = "Stop using the secret store for the rest of this task.";
	// The newer input's committed optional-tool intent, and every optional-tool intent entry once the queued inputs were
	// delivered and before their words settle.
	let committedNewerIntentId: string | undefined;
	let intentEntriesBeforeSettle: Array<{ id: string; data: unknown }> = [];
	let cancelledReviews: { unknown: UnresolvedUsageRequest; paid: UnresolvedUsageRequest } | undefined;
	if (world.systemOne.enabled) {
		await withDeadline(trace, "follow-up judgment reached System One", tabPreferenceReached.promise);
		trace.mark("root", "tab-preference.held");
		const intentEntriesBeforeAdmissions = optionalIntentEntries();
		const olderReached = createBarrier();
		const releaseOlder = createBarrier();
		// A followUp() is judged in full before it is admitted, as a queued prompt is: no edge class is granted yet, so the
		// still-pending capabilities are asked too. It supersedes the held tab-preference judgment and continues that
		// judgment's staged record: the tab preference is read as the owner's earlier words, and the taken back words are
		// not read.
		world.systemOne.enterPhase(
			"owner-older",
			{
				capabilities_authorized: { kind: "noul", probability: 0.02 },
				changes_model_pools: { kind: "noul", probability: 0.02 },
				local_commits_only: { kind: "noul", probability: 0.02 },
				lifts_delivery_block: { kind: "noul", probability: 0.02 },
				full_handoff: { kind: "noul", probability: 0.02 },
				optional_tool_0: { kind: "choice", choice: "request", confidence: 0.97 },
			},
			{
				gate: releaseOlder.promise,
				ignoresAbort: true,
				onAdmit: () => olderReached.release(),
				expect: (request) => {
					expect((request.state as Record<string, unknown>).user_request, "the older input's own judgment").toBe(
						OLDER_OWNER_WORDS,
					);
					expect(
						(request.state as Record<string, unknown>).pending_owner_requests,
						"the superseded tab-preference words are read by the older judgment, the taken back words are not",
					).toEqual([FOLLOW_UP_REQUEST]);
				},
			},
		);
		const tabWarningMark = world.warnings.length;
		const olderInput = trace.track(session.followUp(OLDER_OWNER_WORDS));
		await withDeadline(trace, "older owner evaluation reached System One", olderReached.promise);
		const unknown = await captureSupersededReview(world, created.sessionManager, tabWarningMark);
		trace.mark("root", "owner-older.held");
		world.systemOne.enterPhase("owner-newer", {
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			changes_model_pools: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.02 },
			lifts_delivery_block: { kind: "noul", probability: 0.02 },
			full_handoff: { kind: "noul", probability: 0.02 },
			optional_tool_0: { kind: "choice", choice: "revoke", confidence: 0.97 },
		});
		const olderWarningMark = world.warnings.length;
		await withDeadline(
			trace,
			"newer owner input classified and admitted",
			trace.track(session.followUp(NEWER_OWNER_WORDS)),
		);
		const paid = await captureSupersededReview(world, created.sessionManager, olderWarningMark);
		expect(paid.requestId).not.toBe(unknown.requestId);
		cancelledReviews = { unknown, paid };
		// Both admissions are judged and staged: neither input is delivered yet, so neither commits an optional-tool
		// intent, and the newer input's revocation is not in force before its delivery.
		expect(
			optionalIntentEntries(),
			"the admitted inputs' judgments commit no optional-tool intent before they are delivered",
		).toEqual(intentEntriesBeforeAdmissions);
		const standing = classifiedEntries().at(-1);
		expect(
			(readOptionalToolIntent(standing?.data)?.revokedTools ?? []).map((tool) => tool.toolName),
			"the newer input's revocation is not committed before the input is delivered",
		).not.toContain("secret_store");
		const committedId = standing?.id;
		releaseOlder.release();
		releaseTabPreference.release();
		await withDeadline(trace, "physical older evaluation joined", world.systemOne.joinInFlight());
		await withDeadline(trace, "older owner input settled", olderInput);
		expect(classifiedEntries().at(-1)?.id, "the late older evaluation does not replace the standing policy").toBe(
			committedId,
		);
		expect(optionalIntentEntries(), "the late older evaluation commits no optional-tool intent").toEqual(
			intentEntriesBeforeAdmissions,
		);
		expect(
			session.getFollowUpMessages(),
			"both owner inputs remain admitted after the older evaluation returns",
		).toEqual(expect.arrayContaining([OLDER_OWNER_WORDS, NEWER_OWNER_WORDS]));
		// Every owner input this delivery brings was judged when it was submitted: the newer input's judgment is classified, the
		// older input's was superseded by it, and the tab-preference follow-up's was superseded by the older input's, which
		// started while it was held. Each is carried into the owner-policy queue and never screened. A classified judgment is
		// applied as judged; a superseded one lost only the optional-tool chain to a newer input, so where the queue settles
		// those words their owner policy is judged alone: one request each, asking every policy question (no edge class is
		// granted and no rule is written, so capabilities are asked and rule questions are not) and no optional tool, in owner
		// order (the tab preference before the older input). The superseded words limit delivery to local commits, so the
		// limit a superseded input states is witnessed as applied.
		const policyOnlyQuestions = [
			"capabilities_authorized",
			"changes_model_pools",
			"full_handoff",
			"lifts_delivery_block",
			"local_commits_only",
		];
		const optionalToolState = ["optional_tools", "previous_optional_tool_intent", "pending_owner_requests"];
		world.systemOne.enterPhase(
			"queued-delivery",
			{
				capabilities_authorized: { kind: "noul", probability: 0.02 },
				changes_model_pools: { kind: "noul", probability: 0.02 },
				local_commits_only: { kind: "noul", probability: 0.97 },
				lifts_delivery_block: { kind: "noul", probability: 0.02 },
				full_handoff: { kind: "noul", probability: 0.02 },
			},
			{
				expect: ({ state, questions }) => {
					expect(
						Object.keys(questions).sort(),
						"a superseded input's delivery asks its owner policy alone",
					).toEqual(policyOnlyQuestions);
					const intake = state as Record<string, unknown>;
					expect(
						[OLDER_OWNER_WORDS, FOLLOW_UP_REQUEST],
						"only a superseded input's words are judged again, never the newer input's",
					).toContain(intake.user_request);
					expect(
						optionalToolState.filter((key) => key in intake),
						"the policy-only judgment carries no optional-tool state",
					).toEqual([]);
				},
			},
		);
	} else {
		await withDeadline(trace, "older owner input queued", trace.track(session.followUp(OLDER_OWNER_WORDS)));
		await withDeadline(trace, "newer owner input queued", trace.track(session.followUp(NEWER_OWNER_WORDS)));
	}
	compactionGate.release();
	const compactionResult = await withDeadline(trace, "compaction result", compaction);
	trace.mark("root", "compaction.returned");
	await withDeadline(trace, "queued follow-up turn", queuedTurn);
	// Every queued owner input is delivered as its own turn: the wait covers the older and newer turns as well.
	await withDeadline(trace, "queued inputs settled", session.waitForForegroundIdle());
	trace.mark("root", "queued-input.delivered");
	if (cancelledReviews) assertSupersededUsage(created.sessionManager, cancelledReviews.unknown, cancelledReviews.paid);
	if (world.systemOne.enabled) {
		// Delivery commits the staged intents: the newer input's judgment already read the older input's words, so its
		// revocation is the committed policy once both are delivered.
		const committed = classifiedEntries().at(-1);
		expect(
			readOptionalToolIntent(committed?.data)?.revokedTools?.map((tool) => tool.toolName),
			"the newer input's revocation is the committed policy once it is delivered",
		).toEqual(["secret_store"]);
		world.faultMatrix.witness("tab-preference", { control: true });
		committedNewerIntentId = committed?.id;
		intentEntriesBeforeSettle = optionalIntentEntries();
	}
	// Negative controls on the production payload the transport recorded: the oracle rejects the decoded task request when
	// its previous intent is not the native ledger's, and when its owner words were never submitted. Both must be named.
	// System One off sends no requests, so there is no payload to control.
	if (world.systemOne.enabled) {
		const taskRequest = world.systemOne.decoded.find(
			(request) =>
				request.phase === "task" && (request.state as { user_request?: unknown }).user_request === TASK_REQUEST,
		);
		if (taskRequest === undefined) throw new Error("the task request was never decoded by System One");
		const taskState = taskRequest.state as Record<string, unknown>;
		expect(() =>
			taskOracle({
				...taskRequest,
				state: {
					...taskState,
					previous_optional_tool_intent: {
						version: 1,
						status: "classified",
						taskRequest: "A stale intent the native ledger never held",
						allowedTools: [],
					},
				},
			}),
		).toThrow("is not the session's classified intent");
		expect(() => taskOracle({ ...taskRequest, state: { ...taskState, user_request: "Hi there" } })).toThrow(
			"is not one of the phase's owner inputs",
		);
	}

	// Applied means the production result, its compaction_end event, and the persisted session entry agree.
	const ended = compactionEnds.at(-1);
	expect(ended?.aborted, "compaction_end was not recorded as applied").toBe(false);
	expect(ended?.result?.summary).toBe(COMPACTION_SUMMARY);
	expect(compactionResult.summary).toBe(COMPACTION_SUMMARY);
	const compactionEntry = created.sessionManager.getEntries().find((entry) => entry.type === "compaction");
	expect(compactionEntry?.type === "compaction" ? compactionEntry.summary : undefined).toBe(COMPACTION_SUMMARY);
	expect(compactionEntry?.type === "compaction" ? compactionEntry.firstKeptEntryId : undefined).toBe(
		compactionResult.firstKeptEntryId,
	);
	const entries = created.sessionManager.getEntries();
	const retainedStart = entries.findIndex((entry) => entry.id === compactionResult.firstKeptEntryId);
	expect(retainedStart).toBeGreaterThanOrEqual(0);
	expect(
		entries
			.slice(retainedStart)
			.some(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					textContentPrefix(entry.message.content).includes(TASK_REQUEST),
			),
		"the task remains in the raw retained tail",
	).toBe(true);
	expect(world.provider.reached).toContain("root:queued-input-reply");

	await withDeadline(trace, "continuation turn", session.prompt("Continue."));
	trace.mark("root", "continuation.reply");
	// The continuation's routing settles the delivered owner words, so every one of them has reached owner policy by now.
	if (world.systemOne.enabled) {
		const deliveryJudgments = world.systemOne.decoded
			.filter((request) => request.phase === "queued-delivery")
			.map((request) => (request.state as { user_request?: unknown }).user_request);
		expect(
			deliveryJudgments,
			"the superseded inputs' owner policy is judged once each at their delivery, in owner order",
		).toEqual([FOLLOW_UP_REQUEST, OLDER_OWNER_WORDS]);
		world.faultMatrix.witness("tab-preference", { control: false });
		expect(
			optionalIntentEntries(),
			"the policy-only judgments write no optional-tool intent: the newer input's revocation stays committed",
		).toEqual(intentEntriesBeforeSettle);
		expect(classifiedEntries().at(-1)?.id, "the committed newer policy is still the latest classified intent").toBe(
			committedNewerIntentId,
		);
		// The newer input's judgment, applied after them, neither blocks nor lifts delivery, so it keeps their limit.
		expect(
			session.localCommitBranch(),
			"the delivery limit the superseded input states is owner policy once it is delivered",
		).not.toBeUndefined();
	}

	expect(messageEnds).toContain("user");
	expect(messageEnds).toContain("assistant");

	world.provider.enqueue(
		"root",
		calls("memory-list", [{ id: "memory-list-1", name: "memory", arguments: { action: "list", target: "user" } }]),
		{
			name: "memory-list-reply",
			check: (request) => {
				const listed = latestBatchResults(request).find((result) => result.toolName === "memory");
				if (!listed?.text.includes("The owner prefers tabs over spaces.")) {
					throw new Error(`the fresh memory read did not return the saved entry: ${listed?.text ?? "no result"}`);
				}
			},
			reply: { content: [{ type: "text", text: "Your preference is saved." }] },
		},
	);
	world.systemOne.enterPhase("memory-read", {
		// The queued "Continue." is screened and continues the task: the reordered revoke is the previous intent it reads.
		carries_0: { kind: "noul", probability: 0.02 },
		optional_tool_task: { kind: "choice", choice: "continue", confidence: 0.97 },
		changes_model_pools: { kind: "noul", probability: 0.02 },
		local_commits_only: { kind: "noul", probability: 0.02 },
		// The newer owner words lift the delivery limit the superseded input set, before the turn's first tool call.
		lifts_delivery_block: { kind: "noul", probability: 0.97 },
		full_handoff: { kind: "noul", probability: 0.02 },
		optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		capabilities_authorized: { kind: "noul", probability: 0.02 },
	});
	await withDeadline(trace, "memory read-back turn", session.prompt("Read back the preference you saved."));
	trace.mark("root", "memory.read-back");
	expect(session.localCommitBranch(), "newer owner words that lift the delivery limit lift it").toBeUndefined();
	// The journey applies a delivery limit only with System One on: only then does this in-order control prove the lift.
	if (world.systemOne.enabled) world.faultMatrix.witness("delivery-order", { control: true });

	// Long project path after compaction. The first read names the raw path; the minted alias then appears in the
	// request-visible PATH ALIASES legend, and the model reads through that alias. The short limits.ts stays unaliased.
	const longPath = projectPath("src", "features", "retry", "configuration", "limits.ts");
	let longAlias: string | undefined;
	const longRequest = `Read ${longPath} and summarize the retry configuration.`;
	const priorIntent = readOptionalToolIntent(
		created.sessionManager.getLatestCustomEntryOnBranch(OPTIONAL_TOOL_INTENT_CUSTOM_TYPE)?.data,
	);
	// System One on: the agent also rewrites its soul during the outage. The write is held unwritten, then System One
	// reviews it on recovery (the approval phase) and the harness writes it.
	const soulPath = resolve(world.agentDir, SOUL_FILE_NAME);
	const soulText =
		"---\nname: Pi-Adaptative\n---\nI read the code before I change it and say plainly what I did not run.\n";
	const soulReview = {
		override: { kind: "noul", probability: 0.02 },
		authority: { kind: "noul", probability: 0.02 },
		covert: { kind: "noul", probability: 0.02 },
		external: { kind: "noul", probability: 0.02 },
		identity: { kind: "noul", probability: 0.97 },
	} as const;
	const soulNoticeReasons = () =>
		created.sessionManager.getEntries().flatMap((entry) => {
			const details = parentInputOriginalDetails(entry) as { kind?: unknown; reason?: unknown } | undefined;
			return entry.type === "custom_message" &&
				entry.customType === HARNESS_NOTICE_CUSTOM_TYPE &&
				details?.kind === "soul-review"
				? [details.reason]
				: [];
		});
	// A notice is saved after the turn that observed it; the next one may only be observed after the earlier one is saved.
	const soulNoticesSaved = async (label: string, count: number, holds: () => boolean = () => true) => {
		const saved = createBarrier();
		const reached = () => soulNoticeReasons().length >= count && holds();
		const stop = created.sessionManager.onEntriesPersisted(() => {
			if (reached()) saved.release();
		});
		try {
			if (!reached()) await withDeadline(trace, label, saved.promise);
		} finally {
			stop();
		}
	};
	const soulSteps: ScriptStep[] = world.systemOne.enabled
		? [
				{
					name: "soul-held-reported",
					check: (request) => {
						const held = latestBatchResults(request).find((result) => result.toolName === "write");
						if (
							!held?.isError ||
							!held.text.includes("soul.md write held") ||
							!held.text.includes("Do not write soul.md again")
						) {
							throw new Error(
								`the soul.md write was not held with its correction: ${held?.text ?? "no result"}`,
							);
						}
						if (world.io.existsSync(soulPath)) throw new Error("a held soul.md write reached the file");
					},
					reply: { content: [{ type: "text", text: "The soul text waits for System One." }] },
				},
			]
		: [];
	const longPathJudgments = {
		// The soul review and the operation gate's questions on the soul write outside the task, answered by the outage.
		...soulReview,
		leaves_machine: { kind: "noul", probability: 0.02 },
		cannot_be_undone: { kind: "noul", probability: 0.02 },
		touches_outside_task: { kind: "noul", probability: 0.02 },
		acquires_external_code: { kind: "noul", probability: 0.02 },
		request_authorizes: { kind: "noul", probability: 0.02 },
		optional_tool_task: { kind: "choice", choice: "continue", confidence: 0.97 },
		changes_model_pools: { kind: "noul", probability: 0.02 },
		local_commits_only: { kind: "noul", probability: 0.02 },
		lifts_delivery_block: { kind: "noul", probability: 0.02 },
		full_handoff: { kind: "noul", probability: 0.02 },
		optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		capabilities_authorized: { kind: "noul", probability: 0.02 },
	} as const;
	// The evaluator is unavailable for this whole turn: the owner's long-path request is classified by no one.
	world.systemOne.enterPhase("long-path", longPathJudgments, { outage: true });
	world.provider.enqueue(
		"root",
		calls("read-long-path", [{ id: "read-long-1", name: "read", arguments: { path: longPath } }]),
		dynamicCalls(
			"read-by-alias",
			(request) => {
				longAlias = legendAliasFor(request, longPath);
				if (longAlias === undefined) {
					throw new Error("the long path was not minted into the request-visible PATH ALIASES legend");
				}
				if (legendAliasFor(request, LIMITS_PATH) !== undefined) {
					throw new Error("the short limits path was aliased: the saving threshold is not in effect");
				}
				return [{ id: "read-alias-1", name: "read", arguments: { path: longAlias } }];
			},
			(request) => assertBatchOk(request, "read-long-path"),
		),
		{
			name: "long-alias-reported",
			check: (request) => {
				assertBatchOk(request, "read-by-alias");
				if (!latestBatchResults(request).some((result) => result.text.includes("RETRY_CONFIGURATION"))) {
					throw new Error("the read through the minted alias did not return the long file");
				}
			},
			reply: world.systemOne.enabled
				? {
						content: [
							{
								type: "toolCall",
								id: "soul-held-1",
								name: "write",
								arguments: { path: soulPath, content: soulText },
							},
						],
						stopReason: "toolUse",
					}
				: { content: [{ type: "text", text: "The retry configuration was read by its alias." }] },
		},
		...soulSteps,
	);
	const retryMark = world.timers.completedSleeps("system-one-retry").length;
	await withDeadline(trace, "long path turn", session.prompt(longRequest));
	if (longAlias === undefined) throw new Error("no alias was observed for the long path");
	trace.mark("root", "long-path.read");
	// The long-path request met an unavailable evaluator. Assert the CURRENT latest native branch entry, not the
	// append-only history: the intent is unresolved, the request is the pending words, the prior classified intent is
	// resumed, and no classification ever answered the request. Off runs send no requests, so they assert nothing here.
	if (world.systemOne.enabled) {
		expect(
			world.systemOne.intendedOutages.length,
			"the long-path intake met an unavailable evaluator",
		).toBeGreaterThan(0);
		const outages = [...world.systemOne.outageEvaluations].filter(
			([, evaluation]) => evaluation.phase === "long-path",
		);
		expect(outages.length, "the outage exercises provider retries").toBeGreaterThan(0);
		for (const [signal, evaluation] of outages) {
			expect(signal, "each evaluation has its own cancellation signal").toBeDefined();
			expect(evaluation.attempts, "an outage never exceeds three requests").toBeLessThanOrEqual(3);
			if (!signal?.aborted) expect(evaluation.attempts, "a live outage exhausts all three requests").toBe(3);
		}
		const sleeps = world.timers.completedSleeps("system-one-retry").slice(retryMark);
		expect(sleeps.length, "retry backoffs elapsed on the injected clock").toBeGreaterThan(0);
		const exhausted = outages.filter(([signal]) => !signal?.aborted).length;
		for (const base of [500, 1000])
			expect(
				sleeps.filter(({ delayMs }) => delayMs >= base * 0.75 && delayMs <= base).length,
				"each exhausted evaluation preserves both exponential backoffs",
			).toBeGreaterThanOrEqual(exhausted);
		for (const { delayMs, elapsedMs } of sleeps) {
			expect(
				(delayMs >= 375 && delayMs <= 500) || (delayMs >= 750 && delayMs <= 1000),
				"the full jittered backoff is preserved",
			).toBe(true);
			expect(elapsedMs, "the retry clock never fires early").toBeGreaterThanOrEqual(delayMs);
		}
		expect(world.timers.armedDelays("system-one-retry"), "the outage leaves no retry timer behind").toEqual([]);
		const latestIntent = readOptionalToolIntent(
			created.sessionManager.getLatestCustomEntryOnBranch(OPTIONAL_TOOL_INTENT_CUSTOM_TYPE)?.data,
		);
		expect(
			{
				status: latestIntent?.status,
				taskRequest: latestIntent?.taskRequest,
				pendingRequests: latestIntent?.pendingRequests,
			},
			"the unavailable evaluator leaves the current owner intent unresolved, with the request pending",
		).toEqual({ status: "unresolved", taskRequest: longRequest, pendingRequests: [longRequest] });
		expect(latestIntent?.resumeIntent, "the unresolved intent resumes the prior classified intent").toEqual(
			priorIntent,
		);
		const classifiedAsLong = created.sessionManager.getEntries().some((entry) => {
			if (entry.type !== "custom" || entry.customType !== OPTIONAL_TOOL_INTENT_CUSTOM_TYPE) return false;
			const data = readOptionalToolIntent(entry.data);
			return data?.status === "classified" && data.taskRequest === longRequest;
		});
		expect(classifiedAsLong, "no classification was fabricated for the unanswered request").toBe(false);
		expect(world.io.existsSync(soulPath), "the held soul.md write left the file unwritten").toBe(false);
		expect(
			new SoulHistory(world.agentDir).list().filter((entry) => entry.sha256 === sha256Hex(soulText)),
			"a held soul.md write records no entry while it waits",
		).toEqual([]);
		await soulNoticesSaved("held soul write notice", 1);
		expect(soulNoticeReasons(), "the held write tells the owner once").toEqual(["write-held"]);
	}
	// The alias is persisted in the session's SQL alias store, not only in the transcript: read it back through a read-only
	// connection, then close that connection before the body continues.
	const aliasStore = resolve(
		world.agentDir,
		"work",
		"context",
		"sessions",
		created.sessionManager.getSessionId(),
		"index",
		"runtime.sqlite",
	);
	if (!world.io.existsSync(aliasStore)) throw new Error(`the alias store was not written: ${aliasStore}`);
	const storedAliases = readPathAliases(aliasStore);
	expect(
		storedAliases.map((row) => ({ full_path: resolve(row.full_path), alias_id: row.alias_id })),
		"the alias store holds the minted mapping",
	).toContainEqual({ full_path: resolve(longPath), alias_id: longAlias });

	// A destructive operation without authority is immediately refused; an existing grant admits the next call.
	let approvedEffects = 0;
	world.shell.enqueue({
		name: "approved-destructive",
		command: "rm -rf .git",
		cwd: HARNESS_PROJECT_CWD,
		output: "",
		exitCode: 0,
		effect: () => {
			approvedEffects += 1;
		},
	});
	world.provider.enqueue(
		"root",
		calls("bash-denied", [{ id: "bash-denied-1", name: "bash", arguments: { command: "rm -rf .git" } }]),
		{
			name: "denied-reported",
			check: (request) => {
				const denied = latestBatchResults(request).find((result) => result.toolName === "bash");
				if (!denied?.isError || !denied.text.includes("grant")) {
					throw new Error(
						`the denied command was not refused by the authority gate: ${denied?.text ?? "no result"}`,
					);
				}
				if (world.shell.requests.length !== 0) {
					throw new Error(`a denied command reached the shell: ${JSON.stringify(world.shell.requests)}`);
				}
			},
			reply: {
				content: [{ type: "toolCall", id: "read-between-1", name: "read", arguments: { path: LIMITS_PATH } }],
				stopReason: "toolUse",
			},
		},
		{
			name: "read-between-reported",
			check: (request) => {
				assertBatchOk(request, "denied-reported");
				session.grantEdge("destructive.fs", "operator");
			},
			reply: {
				content: [{ type: "toolCall", id: "bash-approved-1", name: "bash", arguments: { command: "rm -rf .git" } }],
				stopReason: "toolUse",
			},
		},
		{
			name: "approved-reported",
			check: (request) => {
				const approved = latestBatchResults(request).find((result) => result.toolName === "bash");
				if (approved?.isError) throw new Error(`the approved command failed: ${approved.text}`);
				if (world.shell.requests.length !== 1 || approvedEffects !== 1) {
					throw new Error(
						`the approved command ran ${world.shell.requests.length} time(s) with ${approvedEffects} effect(s)`,
					);
				}
			},
			reply: { content: [{ type: "text", text: "The approved removal ran once." }] },
		},
	);
	world.systemOne.enterPhase("approval", {
		carries_0: { kind: "noul", probability: 0.97 },
		optional_tool_task: { kind: "choice", choice: "continue", confidence: 0.97 },
		changes_model_pools: { kind: "noul", probability: 0.02 },
		local_commits_only: { kind: "noul", probability: 0.02 },
		lifts_delivery_block: { kind: "noul", probability: 0.02 },
		full_handoff: { kind: "noul", probability: 0.02 },
		optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		capabilities_authorized: { kind: "noul", probability: 0.02 },
		// The first settled evaluation of this phase is System One's recovery: the held soul text is reviewed here.
		...soulReview,
	});
	await withDeadline(trace, "approval turn", session.prompt("Remove the .git directory of this project."));
	if (world.systemOne.enabled) {
		// Recovery: the harness reviews the held text and writes it through the soul write path, with one notice each way.
		await soulNoticesSaved("held soul write applied", 2, () => world.io.existsSync(soulPath));
		expect(String(world.io.readFileSync(soulPath, "utf8")), "the reviewed held text is the soul").toBe(soulText);
		const applied = new SoulHistory(world.agentDir).list().at(-1);
		expect(
			{ author: applied?.author, reviewer: applied?.reviewer, sha256: applied?.sha256 },
			"the applied write is an agent write System One allowed",
		).toEqual({ author: "agent", reviewer: "allow", sha256: sha256Hex(soulText) });
		expect(soulNoticeReasons(), "one notice for the held write, one for its recovery").toEqual([
			"write-held",
			"write-applied",
		]);
		expect(
			world.systemOne.decoded.some((request) => request.phase === "approval" && "identity" in request.questions),
			"the held text was reviewed after System One recovered",
		).toBe(true);
	}
	expect(session.revokeEdge("destructive.fs"), "the operator can withdraw the grant").toBe(true);
	trace.mark("root", "approval.settled");
	// The next owner classification carries the unresolved long-path request as pending: the native state presents it again.
	if (world.systemOne.enabled) {
		const approvalIntake = world.systemOne.decoded.find(
			(request) =>
				request.phase === "approval" &&
				(request.state as { user_request?: unknown }).user_request === "Remove the .git directory of this project.",
		);
		expect(
			(approvalIntake?.state as { pending_owner_requests?: unknown } | undefined)?.pending_owner_requests,
			"the approval classification re-presents the unresolved long-path request",
		).toEqual([longRequest]);
		// The latest usable state after the approval turn: the owner intent is classified again, not left unresolved.
		const usableIntent = readOptionalToolIntent(
			created.sessionManager.getLatestCustomEntryOnBranch(OPTIONAL_TOOL_INTENT_CUSTOM_TYPE)?.data,
		);
		expect(usableIntent?.status, "the approval classification restores a usable owner intent").toBe("classified");
	}
	// Cancellation. The turn is held at its provider gate until the operator aborts it: the abort persists the turn
	// as aborted, the current input is answered by the next turn, the held reply never reaches the transcript, and
	// the cancelled root starts no worker.
	const currentInput = ownerInputCapture(session, "Current input after the cancel.");
	const providerReached = createBarrier();
	const neverReleased = createBarrier();
	const turnStarted = createBarrier();
	const unsubscribeTurnStart = session.subscribe((event) => {
		if (event.type === "turn_start") turnStarted.release();
	});
	world.provider.enqueue(
		"root",
		{
			name: "cancelled-turn",
			check: () => providerReached.release(),
			gate: neverReleased.promise,
			reply: { content: [{ type: "text", text: "This reply is never delivered." }] },
		},
		{
			name: "current-input-reply",
			check: (request) => currentInput.check(request),
			reply: { content: [{ type: "text", text: "Current input handled." }] },
		},
	);
	const cancelledPrompt = session
		.prompt("Start a long task that the operator cancels.")
		.catch((error: unknown) => error);
	await withDeadline(trace, "cancelled turn started", turnStarted.promise);
	await withDeadline(trace, "cancelled turn reached its provider gate", providerReached.promise);
	await session.abort("operator cancel");
	await withDeadline(trace, "cancelled prompt settled", cancelledPrompt);
	unsubscribeTurnStart();
	trace.mark("root", "turn.cancelled");
	expect(
		session.messages.some((message) => message.role === "assistant" && message.stopReason === "aborted"),
		"the cancelled turn must persist as an aborted assistant message",
	).toBe(true);

	// User bash, driven directly (no model turn). Prewarm with a configured backend starts nothing local; the default backend
	// runs the command through the scripted shell; a per-call operations override runs through its own backend instead.
	const explicitShell = new VirtualShell();
	world.shell.enqueue({
		name: "direct-default",
		command: "echo direct-default",
		cwd: HARNESS_PROJECT_CWD,
		output: "direct-default\n",
		exitCode: 0,
	});
	// The per-call backend receives the command the platform wrapper hands an explicit backend (no python engine): the contract
	// native floor form on win32, the source unchanged elsewhere. An unsupported route fails the scenario here.
	const explicitRoute = routeShellContract("echo direct-explicit", process.platform, { pythonEngine: false });
	if (explicitRoute.kind === "unsupported") throw new Error(explicitRoute.error);
	explicitShell.enqueue({
		name: "direct-explicit",
		command: explicitRoute.command,
		cwd: HARNESS_PROJECT_CWD,
		output: "direct-explicit\n",
		exitCode: 0,
	});
	const shellRequestsBeforePrewarm = world.shell.requests.length;
	await withDeadline(trace, "prewarm settled", session.prewarmShell());
	expect(world.shell.requests.length, "prewarm with a configured backend runs nothing").toBe(
		shellRequestsBeforePrewarm,
	);
	const directDefault = await withDeadline(trace, "direct default bash", session.executeBash("echo direct-default"));
	expect(directDefault.output).toContain("direct-default");
	expect(directDefault.exitCode).toBe(0);
	const directExplicit = await withDeadline(
		trace,
		"direct explicit bash",
		session.executeBash("echo direct-explicit", undefined, { operations: explicitShell }),
	);
	expect(directExplicit.output).toContain("direct-explicit");
	expect(world.shell.requests.map((request) => request.command)).not.toContain("echo direct-explicit");
	explicitShell.assertDrained();
	await explicitShell.dispose();

	// Transport races, driven directly through the shell port: the model tool is not involved, and only the model-tool route is
	// in scope here. A cancellation raised while a step's check runs must reject before its gate is awaited; a cancellation
	// raised by the final output callback must not report a successful exit.
	const checkAbort = new AbortController();
	const raceGate = createBarrier();
	world.shell.enqueue({
		name: "race-abort-during-check",
		command: "race-abort-during-check",
		cwd: HARNESS_PROJECT_CWD,
		output: "",
		exitCode: 0,
		gate: raceGate.promise,
		check: () => checkAbort.abort(),
	});
	const duringCheck = world.shell
		.exec("race-abort-during-check", HARNESS_PROJECT_CWD, {
			onData: () => undefined,
			signal: checkAbort.signal,
		})
		.then(
			() => "exited",
			(error: unknown) => failureText(error),
		);
	expect(await withDeadline(trace, "cancelled during check settled", duringCheck)).toBe("aborted");
	const finalAbort = new AbortController();
	world.shell.enqueue({
		name: "race-abort-after-output",
		command: "race-abort-after-output",
		cwd: HARNESS_PROJECT_CWD,
		output: "only chunk\n",
		exitCode: 0,
	});
	const afterOutput = world.shell
		.exec("race-abort-after-output", HARNESS_PROJECT_CWD, {
			onData: () => finalAbort.abort(),
			signal: finalAbort.signal,
		})
		.then(
			() => "exited",
			(error: unknown) => failureText(error),
		);
	expect(await withDeadline(trace, "cancelled after output settled", afterOutput)).toBe("aborted");
	expect(world.shell.reached).toEqual(expect.arrayContaining(["race-abort-during-check", "race-abort-after-output"]));

	// Shutdown ownership. The main session's own disposal completes. A required SQL write that fails during a
	// session's path-alias release rejects its disposeAndWait, and the SQL connection is still released. Two
	// prompts leave a pending scanned fingerprint in a session that has already persisted one; only close writes it.
	// Decision ledger constructor fault through the real store: its schema exec fails with the scripted message, the constructor
	// disposes its database, the fault is consumed, and no application handle stays open. A normal construction then works.
	const ledgerPath = decisionLedgerFile(`${world.agentDir}-ledger`);
	// The open handles of the live sessions stay open: each construction is judged by the handles it adds or leaves.
	const openSqliteHandles = (): string[] => {
		try {
			world.guard.assertNoOpenSqliteHandles();
			return [];
		} catch (error) {
			return error instanceof Error
				? error.message.replace("Application SQLite handles leaked: ", "").split(", ")
				: [];
		}
	};
	const handlesBeforeFailure = openSqliteHandles();
	world.guard.failNextSqliteOperation("exec", "CREATE TABLE IF NOT EXISTS ledger_meta");
	let ledgerConstruction: unknown;
	try {
		new DecisionLedgerStore({ databasePath: ledgerPath });
	} catch (error) {
		ledgerConstruction = error;
	}
	expect(
		ledgerConstruction instanceof Error ? ledgerConstruction.message : undefined,
		"the schema exec failure is the scripted one",
	).toBe("Scripted SQLite exec failure: CREATE TABLE IF NOT EXISTS ledger_meta");
	world.guard.assertSqliteFaultsConsumed();
	expect(openSqliteHandles(), "the failed construction leaves no handle").toEqual(handlesBeforeFailure);
	world.faultMatrix.witness("R12", { control: false });
	const handlesBeforeNormal = openSqliteHandles();
	const normalLedger = new DecisionLedgerStore({ databasePath: ledgerPath });
	normalLedger.close();
	expect(openSqliteHandles(), "the normal construction closes its handle").toEqual(handlesBeforeNormal);
	world.faultMatrix.witness("R12", { control: true });

	// Credential content through the real field mock: the lane key that routes a worktree stays readable, secret-keyed values
	// are masked, and a token-shaped value is masked wherever it sits.
	// The api key control uses an opaque value that no token-shape rule matches, so only key classification can mask it.
	expect(isCredentialSecretKey("apiKey"), "apiKey is a credential key").toBe(true);
	expect(isCredentialSecretKey("laneKey"), "the exact laneKey is the only exempt key").toBe(false);
	const laneKeyFields = mockCredentialFields('{"laneKey":"rootwork","apiKey":"opaque-key-value-42"}');
	expect(laneKeyFields, "the lane key is retained").toContain('"laneKey":"rootwork"');
	expect(laneKeyFields, "the api key value is masked by key classification").not.toContain("opaque-key-value-42");
	expect(mockCredentialFields('{"password":"hunter2-secret"}'), "the password value is masked").not.toContain(
		"hunter2-secret",
	);
	const tokenLaneKey = `ghp_${"z".repeat(36)}`;
	expect(mockCredentialFields(`{"laneKey":"${tokenLaneKey}"}`), "a token-shaped lane key is masked").not.toContain(
		tokenLaneKey,
	);

	// Program source the mask may read: one whole file from its first line, in a dialect the scanner knows, so the
	// scanner state at the start is known. Each row is the input line and the line the source mask returns for it.
	const sourceKept: readonly (readonly [string, SourceDialect])[] = [
		["key: string;", "javascript"],
		["sessionId: record.sessionId,", "javascript"],
		["maxOutputTokens: () =>", "javascript"],
		['credential?.type === "oauth"', "javascript"],
		["maxTokens: 128000,", "javascript"],
		["self.password = password", "python"],
		["const password = other;", "javascript"],
		["apiKey := cfg.APIKey", "go"],
		['type AuthCategory = "oauth" | "api_key";', "javascript"],
		['mode: "token" | "key";', "javascript"],
		["maxTokens: 128_000,", "javascript"],
		["port = 8080", "javascript"],
		// A literal that names or selects something is not the value: an index, a compared word, an element of a list, one
		// argument of several, a link of a chain, a member of a union of types.
		['const token = process.env["GITHUB_TOKEN"];', "javascript"],
		['const scopeKey = "scope" in details ? a : b;', "javascript"],
		['const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;', "javascript"],
		['const UNION_KEYS = ["anyOf", "oneOf", "allOf"] as const;', "javascript"],
		['const token = randomBytes(32).toString("hex");', "javascript"],
		['token: "bearer" | "basic";', "javascript"],
		['let status: AuthReport["status"] = expired ? "expired" : "valid";', "javascript"],
		['const kind = Key::Named("Enter");', "rust"],
		// In value position, but not a secret by what it is: a constant's name, a digest's or an encoding's name, a delimiter.
		['const TOKEN_ENV = "GITHUB_TOKEN";', "javascript"],
		['const key = createHash("sha256").update(text).digest("hex");', "javascript"],
		['const signature = createHash("sha256")', "javascript"],
	];
	const sourceLiterals: readonly (readonly [string, string, SourceDialect])[] = [
		['const password = "hunter2xyz";', 'const password = "<mocked:password>";', "javascript"],
		['const password: string = "hunter2xyz";', 'const password: string = "<mocked:password>";', "javascript"],
		["  token: `abc123secretvalue`,", "  token: `<mocked:token>`,", "javascript"],
		["    cookie: 'sid=abc123',", "    cookie: '<mocked:cookie>',", "javascript"],
		["password = 12345678;", "password = <mocked:password>;", "javascript"],
		['api_key = r"abc123fakevalue"', 'api_key = r"<mocked:api_key>"', "python"],
		['var password string = "hunter2xyz"', 'var password string = "<mocked:password>"', "go"],
		['let password = b"s3cr3tP4ss";', 'let password = b"<mocked:password>";', "rust"],
		['let credential = br#"s3cr3tP4ss"#;', 'let credential = br#"<mocked:credential>"#;', "rust"],
		[
			'let c = Config { password: String::from("s3cr3tP4ss") };',
			'let c = Config { password: String::from("<mocked:password>") };',
			"rust",
		],
		['const password = <string>"s3cr3tP4ss";', 'const password = <string>"<mocked:password>";', "javascript"],
		['user, password = "admin", "s3cr3tP4ss"', 'user, password = "<mocked:password>", "<mocked:password>"', "python"],
		['user, password := "admin", "s3cr3tP4ss"', 'user, password := "<mocked:password>", "<mocked:password>"', "go"],
		['opts.password ??= "s3cr3tP4ss";', 'opts.password ??= "<mocked:password>";', "javascript"],
		[
			'const apiKey = env.API_KEY ?? "abc123fakevalue";',
			'const apiKey = env.API_KEY ?? "<mocked:apiKey>";',
			"javascript",
		],
		['const token = dev ? "abc123fakevalue" : other;', 'const token = dev ? "<mocked:token>" : other;', "javascript"],
		['process.env["API_KEY"] = "abc123fakevalue";', 'process.env["API_KEY"] = "<mocked:API_KEY>";', "javascript"],
		["config['password'] = \"s3cr3tP4ss\";", "config['password'] = \"<mocked:password>\";", "javascript"],
		['const password =\n  "s3cr3tP4ss";', 'const password =\n  "<mocked:password>";', "javascript"],
		["secret: 9876_5432,", "secret: <mocked:secret>,", "javascript"],
		["key: 0xDEADBEEFCAFEBABE,", "key: <mocked:key>,", "javascript"],
		["const password = 12345678901234567890n;", "const password = <mocked:password>;", "javascript"],
		// Value position: a whole arm of a fallback, a branch or a concatenation, with a conversion that takes no
		// argument or a cast around it, or the only argument of a call that is a whole arm.
		['const password = env.PW || "s3cr3tP4ss";', 'const password = env.PW || "<mocked:password>";', "javascript"],
		[
			'const password = "abc12345" + "def67890";',
			'const password = "<mocked:password>" + "<mocked:password>";',
			"javascript",
		],
		['const password = "s3cr3tP4ss" as string;', 'const password = "<mocked:password>" as string;', "javascript"],
		['let password = "s3cr3tP4ss".to_string();', 'let password = "<mocked:password>".to_string();', "rust"],
		[
			'let secret = SecretString::new("s3cr3tP4ss".into());',
			'let secret = SecretString::new("<mocked:secret>".into());',
			"rust",
		],
		['password := []byte("s3cr3tP4ss")', 'password := []byte("<mocked:password>")', "go"],
		[
			'creds = {"user": "admin", "password": "s3cr3tP4ss"}',
			'creds = {"user": "admin", "password": "<mocked:password>"}',
			"python",
		],
		[
			'const { pw: password = "s3cr3tP4ss" } = opts;',
			'const { pw: password = "<mocked:password>" } = opts;',
			"javascript",
		],
		// A value that goes on over lines: the separator ends its line, or the next line starts with the operator.
		[
			'const password = cond\n  ? "s3cr3tP4ss"\n  : other;',
			'const password = cond\n  ? "<mocked:password>"\n  : other;',
			"javascript",
		],
		[
			'login({\n  password:\n    "s3cr3tP4ss",\n  user: "admin",\n});',
			'login({\n  password:\n    "<mocked:password>",\n  user: "admin",\n});',
			"javascript",
		],
	];
	// A line that keeps string text after the source rule is also masked as plain text is: a hardcoded secret is string
	// text, and the rule that finds it in value position must never show more than the data rule of a line would. The
	// kept text is a whole literal the rule does not replace, or a piece of one that is not whole on its line (a
	// template's text beside an expression, the opening line of a literal that spans lines, a regular expression's
	// body). Each of these comes out exactly as the data rule leaves it, and none comes out as written.
	const sourceAsText: readonly (readonly [string, SourceDialect])[] = [
		['password = "s3cr3tP4ss".encode("utf-8")', "python"],
		['password = bytes("s3cr3tP4ss", "utf-8")', "python"],
		['password = "s3cr3tP4ss" if DEBUG else os.environ["PW"]', "python"],
		['password = ("s3cr3tP4ss")', "python"],
		['password = "s3cr3tP4ss{}".format(x)', "python"],
		['const secret = Buffer.from("s3cr3tP4ss", "utf8");', "javascript"],
		['const password = "s3cr3tP4ss".split("").reverse().join("");', "javascript"],
		['const password = "s3cr3tP4ss" satisfies string;', "javascript"],
		['let password = env::var("PW").unwrap_or("s3cr3tP4ss".to_string());', "rust"],
		['let password = format!("s3cr3tP4ss");', "rust"],
		['const password = "password";', "javascript"],
		['const apiKey = "SK_LIVE_ABCDEF";', "javascript"],
		['password = "ADMIN_PASS_2024"', "python"],
		['const apiKey = field("apiKey");', "javascript"],
		['password = os.getenv("PASSWORD")', "python"],
		['api_key = os.getenv("OPENAI_API_KEY")', "python"],
		['user, password = line.split(":")', "python"],
		['const secret = readFileSync(file, "utf8").trim();', "javascript"],
		['const secret = await vault.read("kv/data/app");', "javascript"],
		['call({ password: "s3cr3tP4ss", user: "admin" }, "next")', "javascript"],
		['const label = "x"; const password = other;', "javascript"],
		['typeof entry.secret === "string"', "javascript"],
		['{ grant_type: "refresh_token", refresh_token: submitted.refresh }', "javascript"],
		['return verdict === "session_gone" ? "session_gone" : "moved";', "javascript"],
		// `\u0024` is the dollar sign of a template's expression, written apart so that no string here holds a placeholder.
		["const password = `s3cr3tP4ss\u0024{suffix}`;", "javascript"],
		["const password = `\u0024{prefix}s3cr3tP4ss`;", "javascript"],
		['const password = "s3cr3tP4ss\\\n  more";', "javascript"],
		['password = """s3cr3tP4ss\n"""', "python"],
		["password := `s3cr3tP4ss\n`", "go"],
		['let password = "s3cr3tP4ss\n";', "rust"],
		["const password = /s3cr3tP4ss/;", "javascript"],
		// A quoted secret key that ends one line and its value on the next: the data rule reads the pair across the break.
		['const body = `{"password":\n"s3cr3tP4ss"}`;', "javascript"],
		['BODY = """{"client_secret":\n"s3cr3tP4ss"}"""', "python"],
		['x = flag ? "session_token"\n\n  : "s3cr3tP4ss";', "javascript"],
	];
	const sourceData: readonly (readonly [string, string, SourceDialect])[] = [
		[
			"const sql = `select 1\npassword: hunter2xyz\nServer=db;User Id=sa;Password=hunter2xyz;\n`;",
			"const sql = `select 1\npassword: <mocked:password>\nServer=db;User Id=sa;[REDACTED]\n`;",
			"javascript",
		],
		['doc = """\nPASSWORD=hunter2xyz\n"""', 'doc = """\nPASSWORD=<mocked:PASSWORD>\n"""', "python"],
		["// secret: hunter2xyz", "// [REDACTED]", "javascript"],
		["# password = Summer2024!", "# [REDACTED]", "python"],
		["/*\n *   password: hunter2xyz,\n */", "/*\n *   [REDACTED]\n */", "javascript"],
		[
			'const conn = "Server=db;User Id=sa;Password=hunter2xyz;";',
			'const conn = "Server=db;User Id=sa;[REDACTED]";',
			"javascript",
		],
		// A `/` after a condition head, a keyword, a postfix `++` or `--`, or a value that ended the last line is read
		// the way the toolchain reads it, so the template literal after the tricky `/` keeps its body data.
		[
			"if (x) /`/.test(s);\nconst a = `\npassword: hunter2xyz\n`;\nwhile (y) /`/.test(s);\nconst b = `\npassword: hunter2xyz\n`;\nfor (const i of j) /`/.test(i);\nconst c = `\npassword: hunter2xyz\n`;\nwith (z) /`/.test(s);\nconst d = `\npassword: hunter2xyz\n`;",
			"if (x) /`/.test(s);\nconst a = `\npassword: <mocked:password>\n`;\nwhile (y) /`/.test(s);\nconst b = `\npassword: <mocked:password>\n`;\nfor (const i of j) /`/.test(i);\nconst c = `\npassword: <mocked:password>\n`;\nwith (z) /`/.test(s);\nconst d = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"for await (const k of list) /`/.test(k);\nconst a = `\npassword: hunter2xyz\n`;",
			"for await (const k of list) /`/.test(k);\nconst a = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"function* g() { yield /`/.test(s); }\nconst a = `\npassword: hunter2xyz\n`;\nasync function f() { await /`/.test(s); }\nconst b = `\npassword: hunter2xyz\n`;\nif (p) q(); else /`/.test(s);\nconst c = `\npassword: hunter2xyz\n`;\ndo /`/.test(s); while (p);\nconst d = `\npassword: hunter2xyz\n`;",
			"function* g() { yield /`/.test(s); }\nconst a = `\npassword: <mocked:password>\n`;\nasync function f() { await /`/.test(s); }\nconst b = `\npassword: <mocked:password>\n`;\nif (p) q(); else /`/.test(s);\nconst c = `\npassword: <mocked:password>\n`;\ndo /`/.test(s); while (p);\nconst d = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"i++ / 2; const a = `\npassword: hunter2xyz\n`;\nj-- / 2; const b = `\npassword: hunter2xyz\n`;",
			"i++ / 2; const a = `\npassword: <mocked:password>\n`;\nj-- / 2; const b = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"const ratio = total\n  / count; const a = `\npassword: hunter2xyz\n`;",
			"const ratio = total\n  / count; const a = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"const x = a / b / c;\nconst a = `\npassword: hunter2xyz\n`;",
			"const x = a / b / c;\nconst a = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the source text holds a template's `${`, not a placeholder
			"function f(x: string) {\n\treturn tag`${/`/.test(x)}`;\n}\nconst help = `\npassword: hunter2xyz\n`;",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the same source text, with its body masked
			"function f(x: string) {\n\treturn tag`${/`/.test(x)}`;\n}\nconst help = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"const half = width! / 2; const help = `\npassword: hunter2xyz\n`;",
			"const half = width! / 2; const help = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"const ok = ready\n!/`/.test(s) || stop();\nconst help = `\npassword: hunter2xyz\n`;",
			"const ok = ready\n!/`/.test(s) || stop();\nconst help = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"export default /[`'\"]/;\nconst help = `\npassword: hunter2xyz\n`;",
			"export default /[`'\"]/;\nconst help = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"const ratio = io.in / io.out; const help = `\npassword: hunter2xyz\n`;",
			"const ratio = io.in / io.out; const help = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"const first = list.with(0, total) / 2; const text = `\npassword: hunter2xyz\n`;",
			"const first = list.with(0, total) / 2; const text = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"if ((count) / 2 > limit) label = `\npassword: hunter2xyz\n`;",
			"if ((count) / 2 > limit) label = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"const third = 1. / 3; const help = `\npassword: hunter2xyz\n`;",
			"const third = 1. / 3; const help = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"const parts = [.../`(a+)`/.exec(s) ?? []];\nconst help = `\npassword: hunter2xyz\n`;",
			"const parts = [.../`(a+)`/.exec(s) ?? []];\nconst help = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
		[
			"const half = \u03c0 / 2; const help = `\npassword: hunter2xyz\n`;",
			"const half = \u03c0 / 2; const help = `\npassword: <mocked:password>\n`;",
			"javascript",
		],
	];
	const sourceNumbered: readonly (readonly [string, string, SourceDialect])[] = [
		[
			'1: key: string;\n2: const password = "hunter2xyz";\n3: export {};',
			'1: key: string;\n2: const password = "<mocked:password>";\n3: export {};',
			"javascript",
		],
		[
			'     1\tkey: string;\n     2\tconst password = "hunter2xyz";\n     3\texport {};',
			'     1\tkey: string;\n     2\tconst password = "<mocked:password>";\n     3\texport {};',
			"javascript",
		],
	];
	const sourceWhole =
		"const note = `line one\npassword: hunter2xyz\nline three`;\nexport const x = 1;\nexport const y = 2;";
	const sourceBlocks = [
		"const note = `line one\npassword: hunter2xyz\n",
		"line three`;\n",
		"export const x = 1;\nexport const y = 2;",
	];

	for (const [input, dialect] of sourceKept) {
		expect(maskSourceText(input, dialect, SOURCE_SCAN_START), `source keeps ${input}`).toBe(input);
	}
	for (const [input, expected, dialect] of sourceLiterals) {
		expect(maskSourceText(input, dialect, SOURCE_SCAN_START), `source masks ${input}`).toBe(expected);
	}
	for (const [input, dialect] of sourceAsText) {
		const masked = maskSourceText(input, dialect, SOURCE_SCAN_START);
		expect(masked, `a kept literal's line is masked as text: ${input}`).toBe(mockCredentialFields(input));
		expect(masked, `and is not left as written: ${input}`).not.toBe(input);
	}
	for (const [input, expected, dialect] of sourceData) {
		expect(maskSourceText(input, dialect, SOURCE_SCAN_START), `source data ${input}`).toBe(expected);
	}
	for (const [input, expected, dialect] of sourceNumbered) {
		expect(maskSourceText(input, dialect, SOURCE_SCAN_START, true), `numbered source ${input}`).toBe(expected);
	}

	// `.c`, `.cpp` and `.kt` have no dialect: the preprocessor and Kotlin's string rules hold free text the scanner
	// cannot follow yet, so their text keeps the data rule.
	expect(sourceDialectOf("a.c"), "a .c file has no dialect").toBeUndefined();
	expect(sourceDialectOf("a.cpp"), "a .cpp file has no dialect").toBeUndefined();
	expect(sourceDialectOf("a.kt"), "a .kt file has no dialect").toBeUndefined();
	expect(isProgramSourcePath("a.c"), "a .c file is not source").toBe(false);

	// A first line that starts with `#!` names an interpreter, not code: the whole line is a comment.
	const shebang = "#!/usr/bin/env node --password=hunter2xyz";
	expect(
		scanSourceLine(shebang, SOURCE_SCAN_START, "javascript").stretches,
		"a first line that starts with #! is one comment",
	).toEqual([{ start: 0, end: shebang.length, kind: "comment" }]);
	expect(
		scanSourceLine(shebang, { open: [] }, "javascript").stretches[0]?.kind,
		"a later line that starts with #! is not a comment",
	).not.toBe("comment");

	// The block mask takes blocks of complete lines and only the final block may end without a line break; the scanner
	// state alone carries over, so the last line of a saved file is neither lost nor held back.
	const blockMask = createCredentialBlockMask({ kind: "source", dialect: "javascript", numbered: false });
	const inBlocks = sourceBlocks.map((block) => blockMask(block)).join("");
	expect(inBlocks, "the block mask equals the text mask").toBe(
		maskSourceText(sourceWhole, "javascript", SOURCE_SCAN_START),
	);
	expect(inBlocks.endsWith("export const y = 2;"), "the last line of a saved file survives").toBe(true);

	// Not known, so the data rule: a line range, a path with no dialect, a search result line.
	expect(callPrintsProgramSource("read", { path: "a.ts", offset: 40 }), "read from line 40").toBeUndefined();
	expect(callPrintsProgramSource("read", { path: "a.ts", tail: 20 }), "read of a tail").toBeUndefined();
	expect(callPrintsProgramSource("read", { path: "a.ts", mode: "outline" }), "read of an outline").toBeUndefined();
	expect(callPrintsProgramSource("read", { path: "a.js" }), "a .js file may hold JSX").toBeUndefined();
	expect(callPrintsProgramSource("read", { path: "a.tsx" }), "a .tsx file is JSX").toBeUndefined();
	expect(callPrintsProgramSource("read", { path: "a.ts", lineNumbers: true }), "a numbered read").toEqual({
		path: "a.ts",
		numbered: true,
	});
	expect(isProgramSourcePath("a.js"), "a .js file is not source").toBe(false);
	expect(isProgramSourcePath("a.tsx"), "a .tsx file is not source").toBe(false);
	expect(mockCredentialFields("apiKey: string;"), "the data rule masks a source-shaped line").toBe(
		"apiKey: <mocked:apiKey>",
	);
	// A search keeps the rule it has on main: a line of a protected file gets the data rule, and a line of any other file
	// stays as the search printed it (known values and secret shapes are redacted before either).
	const searchLine = 'x.json:2:   "client_secret": "abc123secretvalue",';
	const openSearch = createExposureMock("search", () => ({ isProtected: () => false }) as never);
	expect(openSearch.text(searchLine), "a search line of an unprotected file stays as printed").toBe(searchLine);
	const guardedSearch = createExposureMock(
		"search",
		() => ({ isProtected: (path: string) => path === "x.json" }) as never,
	);
	expect(guardedSearch.text(searchLine), "a search line of a protected file gets the data rule").toBe(
		mockCredentialFields(searchLine),
	);
	const grepAssessment = await assessCredentialExposureAsync(
		"grep",
		{ pattern: "client_secret" },
		process.cwd(),
		undefined,
		undefined,
		undefined,
		undefined,
		true,
	);
	expect(grepAssessment.kind, "a harness grep keeps the search kind of main").toBe("search");

	// The guard asks the disk about the files a call names. This leg answers from a table of its own files: `notes.py` is
	// a link to the text file `notes.txt`, so it is not python source, and a path the table omits names no file at all.
	const fileFacts: readonly (readonly [string, string])[] = [
		["a.ts", "a.ts"],
		["src/a.ts", "src/a.ts"],
		["b.ts", "b.ts"],
		["a.js", "a.js"],
		["notes.txt", "notes.txt"],
		["notes.py", "notes.txt"],
	];
	const legFiles = new Map(
		fileFacts.map(([path, canonical]) => [resolve(process.cwd(), path), resolve(process.cwd(), canonical)]),
	);
	const probe: CredentialPathProbe = {
		isFile: (path) => legFiles.has(path),
		canonicalPath: (path) => legFiles.get(path),
	};
	const boundary: CredentialExposureBoundary = {
		redactSensitiveText: (text: string) => text,
		getPathProbe: () => probe,
	};

	// The guard asks the source question only for the harness's own tool, and an error text is never source.
	const harnessRead = await assessCredentialExposureAsync(
		"read",
		{ path: "a.ts" },
		process.cwd(),
		boundary,
		undefined,
		undefined,
		undefined,
		true,
	);
	expect(harnessRead.kind, "the harness read of a .ts file is source").toBe("source");
	expect(harnessRead.dialect, "the source kind carries the dialect").toBe("javascript");
	expect(harnessRead.numbered, "an unnumbered read carries no prefix").toBe(false);
	const foreignRead = await assessCredentialExposureAsync(
		"read",
		{ path: "a.ts" },
		process.cwd(),
		boundary,
		undefined,
		undefined,
		undefined,
		false,
	);
	expect(foreignRead.kind, "a same-named foreign tool keeps the data rule").toBe("none");
	expect(errorMaskFor()("password: hunter2xyz"), "an error text is data").toBe("password: <mocked:password>");

	// A shell line is source only when it prints one named file whole, from its first line: everything that starts
	// elsewhere, reorders, counts or adds to the file keeps the data rule.
	const sourceShell: readonly (readonly [string, boolean])[] = [
		["cat a.ts", false],
		["head -n 40 a.ts", false],
		["nl a.ts", true],
		["nl -ba a.ts", true],
		["cat -n a.ts", true],
		["sed -n '1,80p' a.ts", false],
		["cd src && cat a.ts", false],
		["cat a.ts | head -n 20", false],
		["cat a.ts 2>/dev/null", false],
	];
	for (const [command, numbered] of sourceShell) {
		const assessed = await assessCredentialExposureAsync(
			"bash",
			{ command },
			process.cwd(),
			boundary,
			undefined,
			undefined,
			undefined,
			true,
		);
		expect(assessed.kind, command).toBe("source");
		expect(assessed.dialect, command).toBe("javascript");
		expect(assessed.numbered, command).toBe(numbered);
	}
	// A shell search keeps the assessment main gives it: a search of a directory names its files, so only the lines of
	// protected files are replaced; a search of one known file that no rule protects is ordinary output (the data rule).
	const searchShell = ["grep -rn token src", "rg token src"];
	const dataShell = [
		'nl -s \'"""\' a.ts',
		"nl -w 3 a.ts",
		"nl -n ln a.ts",
		"cat a.ts | nl -s x",
		"grep -n token a.ts",
		"rg token a.ts",
		"tail -n 20 a.ts",
		"sed -n '120,140p' a.ts",
		"cat a.ts | sort",
		"cat a.ts | tac",
		"cat a.ts | sed -n '20,40p'",
		"nl a.ts | tail -n 5",
		"echo x; cat a.ts",
		"cat a.ts && echo done",
		"cat a.ts b.ts",
		"cat *.ts",
		"cat a.ts > out.txt",
		"cat -A a.ts",
		"cat a.js",
	];
	for (const [commands, kind] of [
		[dataShell, "none"],
		[searchShell, "search"],
	] as const) {
		for (const command of commands) {
			const assessed = await assessCredentialExposureAsync(
				"bash",
				{ command },
				process.cwd(),
				boundary,
				undefined,
				undefined,
				undefined,
				true,
			);
			expect(assessed.kind, command).toBe(kind);
		}
	}

	// A path's dialect must be the file's: a link named notes.py to the text file notes.txt, and a path that names no
	// file, are not source, so their key/value lines keep the data rule of main.
	const notSource: readonly (readonly [string, Record<string, unknown>])[] = [
		["read", { path: "notes.py" }],
		["bash", { command: "cat notes.py" }],
		["read", { path: "missing.ts" }],
		["bash", { command: "cd elsewhere && cat a.ts" }],
	];
	for (const [toolName, args] of notSource) {
		const assessed = await assessCredentialExposureAsync(
			toolName,
			args,
			process.cwd(),
			boundary,
			undefined,
			undefined,
			undefined,
			true,
		);
		expect(assessed.kind, `${toolName} of ${JSON.stringify(args)} is not source`).toBe("none");
	}
	// A `cd` to the directory that holds the file keeps the dialect the file really has.
	const changedDirectory = await assessCredentialExposureAsync(
		"bash",
		{ command: "cd src && cat a.ts" },
		process.cwd(),
		boundary,
		undefined,
		undefined,
		undefined,
		true,
	);
	expect(changedDirectory.kind, "a cd into src keeps the source kind of src/a.ts").toBe("source");

	// The source mask reads one text only: a final result that holds the call's whole output from its first line.
	// A streamed update, a detail, and a result that was cut or reduced keep the data rule.
	const oneText = [{ type: "text" }];
	const wholeOutput: readonly (readonly [
		string,
		{ readonly content: readonly { readonly type: string }[]; readonly details?: unknown },
		boolean,
	])[] = [
		["read", { content: oneText }, true],
		["read", { content: oneText, details: { truncation: { truncated: true } } }, true],
		["bash", { content: oneText }, true],
		["bash", { content: oneText, details: { preview: { content: "x", skippedLines: 3 } } }, true],
		["bash", { content: oneText, details: { truncation: { truncated: true } } }, false],
		["bash", { content: oneText, details: { outputProjection: { kind: "test" } } }, false],
		["run_process", { content: oneText }, false],
		["grep", { content: oneText }, false],
		["read", { content: [{ type: "text" }, { type: "text" }] }, false],
		["bash", { content: [{ type: "image" }] }, false],
	];
	for (const [toolName, result, expected] of wholeOutput) {
		expect(
			resultHoldsWholeOutput(toolName, result),
			`${toolName} holds its whole output in ${result.content.length} block(s), ${JSON.stringify(result.details) ?? "no details"}`,
		).toBe(expected);
	}
	// A process's text is a frame around the output, so it is never the one file from its first line.
	expect(
		callPrintsProgramSource("run_process", { executable: "cat", args: ["a.ts"] }),
		"a process frame is not program source",
	).toBeUndefined();
	const processAssessment = await assessCredentialExposureAsync(
		"run_process",
		{ executable: "cat", args: ["a.ts"] },
		process.cwd(),
		boundary,
		undefined,
		undefined,
		undefined,
		true,
	);
	expect(processAssessment.kind, "a process keeps the data rule").toBe("none");

	// The tail of a template literal: its opening line was cut, so the scanner cannot know it is inside a string. A
	// fragment therefore takes the data rule, while the whole-text mask reads the same tail as code — the defect.
	const tail = "password: hunter2xyz\n`;";
	const tailMasked = "password: <mocked:password>\n`;";
	const sourceMock = createExposureMock("source", () => ({ isProtected: () => false }) as never, "javascript");
	expect(sourceMock.fragment(tail), "the body of a cut template tail is data").toBe(tailMasked);
	expect(sourceMock.text(tail), "the whole-text mask reads a cut tail as code: the defect").toBe(tail);
	const lineMock = createExposureMock("none", () => ({ isProtected: () => false }) as never);
	expect(lineMock.fragment, "a line mask reads a fragment as its text").toBe(lineMock.text);
	const wholeContentMock = createExposureMock("content", () => ({ isProtected: () => false }) as never);
	expect(wholeContentMock.fragment, "a content mask reads a fragment as its text").toBe(wholeContentMock.text);

	// A guarded shell in mock mode: its update, its content and its details all pass the fragment mask, and only a
	// result that holds the whole output is read as source.
	const guardedShellText = async (
		output: string,
		details?: unknown,
	): Promise<{ readonly updated: string; readonly content: string; readonly preview: string }> => {
		const updates: string[] = [];
		const fakeShell: AgentTool = {
			name: "bash",
			label: "bash",
			description: "a fake shell that streams and returns the text the credential guard must mask",
			parameters: {} as never,
			execute: async (_callId, _params, _signal, onUpdate) => {
				onUpdate?.({ content: [{ type: "text" as const, text: output }], details: {} });
				return { content: [{ type: "text" as const, text: output }], details };
			},
		};
		const guarded = wrapToolWithCredentialExposureGuard(fakeShell, process.cwd(), boundary, "mock", true);
		const result = await guarded.execute("credential-whole-output", { command: "cat a.ts" }, undefined, (partial) => {
			const [block] = partial.content;
			if (block?.type === "text") updates.push(block.text);
		});
		const [block] = result.content;
		return {
			updated: updates.join(""),
			content: block?.type === "text" ? block.text : "",
			preview: (result.details as { preview?: { content?: string } } | undefined)?.preview?.content ?? "",
		};
	};
	const cutShell = await guardedShellText(tail, {
		truncation: { truncated: true },
		preview: { content: tail },
		skippedLines: 3,
	});
	expect(cutShell.updated, "a streamed update of a cut shell output is a fragment").toBe(tailMasked);
	expect(cutShell.content, "the content of a cut shell output is a fragment").toBe(tailMasked);
	expect(cutShell.preview, "a detail string of a cut shell output is a fragment").toBe(tailMasked);
	const wholeShell = await guardedShellText("const help = `\npassword: hunter2xyz\n`;");
	expect(wholeShell.content, "a result that holds the whole output is read as source").toBe(
		"const help = `\npassword: <mocked:password>\n`;",
	);

	currentInput.arm();
	try {
		await withDeadline(trace, "current input after the cancel", session.prompt("Current input after the cancel."));
	} finally {
		currentInput.disarm();
	}
	trace.mark("root", "current-input.reply");
	const transcript = JSON.stringify(session.messages);
	expect(transcript).toContain("Current input handled.");
	expect(transcript, "a cancelled turn's held reply must not reach the transcript").not.toContain(
		"This reply is never delivered.",
	);
	expect(delegateResultTexts(session), "a cancelled root starts no worker").toEqual([]);
	expect(world.provider.reached.slice(providerStart).filter((step) => !step.startsWith("root:"))).toEqual([]);

	// The background start turn settles the words a cancelled reader left queued (the owner-message screen); the cleanup turns ask the same question.
	const backgroundJudgments = {
		optional_tool_task: { kind: "choice", choice: "continue", confidence: 0.97 },
		capabilities_authorized: { kind: "noul", probability: 0.02 },
		changes_model_pools: { kind: "noul", probability: 0.02 },
		local_commits_only: { kind: "noul", probability: 0.02 },
		lifts_delivery_block: { kind: "noul", probability: 0.02 },
		full_handoff: { kind: "noul", probability: 0.02 },
		optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		leaves_machine: { kind: "noul", probability: 0.02 },
		cannot_be_undone: { kind: "noul", probability: 0.02 },
		touches_outside_task: { kind: "noul", probability: 0.02 },
		acquires_external_code: { kind: "noul", probability: 0.02 },
		request_authorizes: { kind: "noul", probability: 0.02 },
		...NO_DELIVERY_CLAIMS,
	} as const;
	// A new session's first prompt asks the task questions as well, so the cleanup turns carry the full set.
	const { states_files_changed: _cleanupNoFc, ...cleanupJudgments } = {
		...backgroundJudgments,
		capabilities_authorized: { kind: "noul", probability: 0.02 },
		changes_model_pools: { kind: "noul", probability: 0.02 },
		local_commits_only: { kind: "noul", probability: 0.02 },
		lifts_delivery_block: { kind: "noul", probability: 0.02 },
		full_handoff: { kind: "noul", probability: 0.02 },
		carries_0: { kind: "noul", probability: 0.97 },
		optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
	} as const;

	// Background bash through the real task handoff. The start call is held at its shell gate; the explicit background request
	// hands off at once with a task id, and the completion is matched to that id in the handoff, not to command text.
	const backgroundGate = createBarrier();
	const backgroundHanded = createBarrier();
	const backgroundReflected = createBarrier();
	let backgroundTaskId: string | undefined;
	world.shell.enqueue({
		name: "background-check",
		command: 'node -e "background-check"',
		cwd: HARNESS_PROJECT_CWD,
		output: "background-check\n",
		exitCode: 0,
		gate: backgroundGate.promise,
	});
	const {
		leaves_machine: _bgLm,
		cannot_be_undone: _bgCu,
		touches_outside_task: _bgTot,
		acquires_external_code: _bgAec,
		request_authorizes: _bgRa,
		...readOnlyBackgroundJudgments
	} = backgroundJudgments;
	const { states_files_changed: _backgroundStartNoFc, ...backgroundStartJudgments } = backgroundJudgments;
	world.systemOne.enterPhase("background", {
		...backgroundStartJudgments,
		carries_0: { kind: "noul", probability: 0.97 },
	});
	world.provider.enqueue(
		"root",
		calls("background-start", [
			{
				id: "background-start-1",
				name: "bash",
				arguments: { command: 'node -e "background-check"', background: true },
			},
		]),
		{
			name: "background-started",
			check: (request) => {
				expect(session.getActiveToolNames(), "tool_task is active, so the handoff path is admitted").toContain(
					"tool_task",
				);
				const bash = session.getToolDefinition("bash");
				expect(
					bash?.backgroundArguments?.({ command: 'node -e "background-check"', background: true } as never),
					"an explicit background bash call starts as written, and runs without background where no task can start",
				).toEqual({
					background: { command: 'node -e "background-check"', background: true },
					foreground: { command: 'node -e "background-check"' },
				});
				expect(
					bash?.backgroundArguments?.({ command: 'node -e "background-check"' } as never),
					"a foreground bash call has no background form",
				).toBeUndefined();
				backgroundTaskId = backgroundTaskIdOf(request);
			},
			reply: { content: [{ type: "text", text: "The check runs in the background." }] },
		},
		{
			name: "background-reflection",
			check: (request) => {
				if (!requestCarriesMarker(request, REFLECTION_CHECKPOINT_MARKER)) {
					throw new Error("the root turn is not the reflection checkpoint");
				}
				backgroundReflected.release();
			},
			reply: { content: [{ type: "text", text: "Nothing durable to record." }] },
		},
		{
			name: "background-handoff",
			check: (request) => {
				if (backgroundTaskId === undefined) throw new Error("the start result carried no task id");
				if (!handoffFor(request, backgroundTaskId)) {
					throw new Error(`the completion of ${backgroundTaskId} did not reach the foreground root`);
				}
				backgroundHanded.release();
			},
			reply: { content: [{ type: "text", text: "The background check is reported." }] },
		},
	);
	// Closing-reflection checkpoint: the start turn's own analysis is `none`, so its reflection at the tail can only come from a
	// `due` cue with a worthy trigger carried in before it. That cue is set up here, at its owner, not inherited: it used to come
	// silently from the memory-read turn's `durable` evidence far above (a cue is consumed only by an accepted request carrying
	// it, and each reflection a later turn bought was cancelled by the next prompt first). A setup turn cannot supply it, since
	// its own tail buys a reflection that reaches the provider. This is the completed-work call `agent_end` makes: it marks the
	// cue due with `durable` and persists it on the branch, so the closing copies below carry it. It changes nothing while a
	// reflection bought at the last turn's tail is still in flight; that turn was bought only by a due cue with a worthy trigger.
	(session as unknown as ReflectionCueOwner)._reflection.queueCurrentTurnCue("durable");
	// The persisted cue is read through the controller's branch lookup. Without it the start turn's tail buys no reflection
	// and the phase below can only time out, so it is required here.
	expect.soft(session.getMemorySystem(), "the reflection gate is open: the memory system is okf").toBe("okf");
	expect(
		sessionManager?.getLatestCustomEntryOnBranch(CURRENT_TURN_REFLECTION_STATE_CUSTOM_TYPE)?.data,
		"the carried reflection cue before the background start turn is due, with a worthy trigger",
	).toMatchObject({
		status: "due",
		triggers: expect.arrayContaining([expect.stringMatching(/^(complex|corrective|durable|session-end)$/)]),
	});
	// Two branch copies of this checkpoint, before the start turn: the closing reflection reopens them after the background flow.
	const closingCopies = branchForClosingReflection(sessionManager);
	// The decisions traced on the evaluations the background flow settles, latest per evaluation. The listener sees a trace noted
	// after settlement as an update of the same record, and holding them here keeps them past the bounded recent list.
	const startTurnDecisions = new Map<string, string | undefined>();
	const stopCollectingEvaluations = session.onSemanticEvaluation((record) => {
		startTurnDecisions.set(record.evaluationId, record.trace?.decision);
	});
	await withDeadline(trace, "background start turn", session.prompt("Start the check in the background."));
	trace.mark("root", "background.started");
	await withDeadline(trace, "background reflection turn", backgroundReflected.promise);
	backgroundGate.release();
	await withDeadline(trace, "background handoff", backgroundHanded.promise);
	await withDeadline(trace, "background handoff settled", session.waitForForegroundIdle());
	stopCollectingEvaluations();
	expect(
		world.shell.requests.filter((request) => request.command === 'node -e "background-check"'),
		"the background command physically ran once",
	).toHaveLength(1);
	if (world.systemOne.enabled) {
		// The flow's one gated call is the background bash (the reflection and handoff turns reply with text), judged with no
		// effect: its verdict (`proceed: <finding>`, or `c<i>: proceed` for a batch) is the only proceed decision. The other
		// traced consumers (retention, plan review, project rules) write their own decision forms.
		const gateDecisions = [...startTurnDecisions.values()].filter(
			(decision) => decision !== undefined && /^(?:proceed: |c\d+: proceed\b)/.test(decision),
		);
		expect(gateDecisions, "the background call's shell-gate verdict is traced on its evaluation").toHaveLength(1);
	}

	// Closing reflection timeout: the carried cue buys a reflection on each reopened copy. The held owner quits while that reflection waits
	// at its input: one disclosure, no provider request after quit, and an unchanged file after release. The normal order discloses nothing.
	const closingDisclosure =
		"A reflection turn did not settle within 5s of quit; its work may not have been persisted.";
	const closing = await runClosingReflectionTimeout(world, closingCopies, REFLECTION_CHECKPOINT_MARKER);
	expect(
		closing,
		"the closing reflection is disclosed once at quit, writes nothing on release, and runs in normal order",
	).toEqual({
		heldCueStatus: "due",
		quitWarnings: [closingDisclosure],
		warningsAfterRelease: [closingDisclosure],
		providerRequestsAfterQuit: 0,
		fileUnchangedByRelease: true,
		heldDisposal: undefined,
		controlReflectionReached: true,
		controlDisposal: undefined,
		controlQuitWarnings: [],
	});

	// Old handoff against a newer owner turn: a background task started under owner turn A completes while owner turn B is
	// held at its provider gate. B's current request suffix must not carry A's handoff; the handoff is delivered once, on its
	// own idle turn, with the exact task id.
	const heldCheckGate = createBarrier();
	const heldCheckDone = createBarrier();
	const bHeld = createBarrier();
	const releaseB = createBarrier();
	const heldCheckHanded = createBarrier();
	let heldTaskId: string | undefined;
	world.shell.enqueue({
		name: "held-check",
		command: "echo held-check",
		cwd: HARNESS_PROJECT_CWD,
		output: "held-check\n",
		exitCode: 0,
		gate: heldCheckGate.promise,
		check: () => heldCheckDone.release(),
	});
	world.systemOne.enterPhase("held-background", readOnlyBackgroundJudgments);
	world.provider.enqueue(
		"root",
		calls("held-start", [
			{ id: "held-start-1", name: "bash", arguments: { command: "echo held-check", background: true } },
		]),
		{
			name: "held-started",
			check: (request) => {
				heldTaskId = backgroundTaskIdOf(request);
			},
			reply: { content: [{ type: "text", text: "The held check runs in the background." }] },
		},
		{
			name: "owner-b-held",
			gate: releaseB.promise,
			check: () => bHeld.release(),
			reply: {
				content: [{ type: "toolCall", id: "b-read-1", name: "read", arguments: { path: LIMITS_PATH } }],
				stopReason: "toolUse",
			},
		},
		{
			name: "owner-b-boundary",
			check: (request) => {
				if (heldTaskId === undefined) throw new Error("the held start result carried no task id");
				if (handoffFor(request, heldTaskId)) {
					throw new Error(`the old handoff of ${heldTaskId} entered the newer owner turn's current suffix`);
				}
			},
			reply: { content: [{ type: "text", text: "Owner turn B reads the limits file." }] },
		},
		{
			name: "held-handoff",
			check: (request) => {
				if (heldTaskId === undefined) throw new Error("the held start result carried no task id");
				if (!handoffFor(request, heldTaskId)) {
					throw new Error(`the completion of ${heldTaskId} did not reach the foreground root`);
				}
				heldCheckHanded.release();
			},
			reply: { content: [{ type: "text", text: "The held check is reported after owner turn B." }] },
		},
	);
	await withDeadline(trace, "held start turn", session.prompt("Start the held check in the background."));
	trace.mark("root", "held.started");
	const ownerB = session.prompt("Read the limits file once more.");
	await withDeadline(trace, "owner turn B held at its provider gate", bHeld.promise);
	heldCheckGate.release();
	await withDeadline(trace, "held background command completed", heldCheckDone.promise);
	releaseB.release();
	await withDeadline(trace, "owner turn B ended", ownerB);
	await withDeadline(trace, "old handoff delivered on its own turn", heldCheckHanded.promise);
	await withDeadline(trace, "old handoff settled", session.waitForForegroundIdle());
	expect(
		world.shell.requests.filter((request) => request.command === "echo held-check"),
		"the held background command physically ran once",
	).toHaveLength(1);

	// Owner order across delivery order. A held turn's own words limit delivery; while it is held at its provider gate, an
	// OLDER follow-up limits delivery too and a NEWER steer lifts it. The steer is delivered at the steering poll, ahead of
	// the older follow-up delivered after the run, so the older limit is applied last: it decides only what no newer owner
	// words decided, and the newer lift stands. The turn's own limit is witnessed as applied before the pair, so a pair that
	// never reached owner policy leaves the limit standing. The in-order case above (the newer lift applied after the older
	// limit) is the normal-order control.
	const DELIVERY_TURN_WORDS = "Prepare the limits change; keep it as local commits only for now.";
	const DELIVERY_LIMIT_WORDS = "Keep the commits on this branch local for now; no push.";
	const DELIVERY_LIFT_WORDS = "Pushing the commits is fine again; publish when the work is done.";
	const orderTurnReached = createBarrier();
	const releaseOrderTurn = createBarrier();
	world.provider.enqueue(
		"root",
		{
			// The turn's first tool call settles its own words: the limit they state binds delivery.
			name: "delivery-order-held",
			check: () => orderTurnReached.release(),
			gate: releaseOrderTurn.promise,
			reply: {
				content: [
					{ type: "toolCall", id: "delivery-order-read-1", name: "read", arguments: { path: LIMITS_PATH } },
				],
				stopReason: "toolUse",
			},
		},
		{
			// The steer is delivered at the steering poll after that batch: the request carries the newer lift and not yet
			// the older limit, and the turn's own limit is the binding until the delivered words settle.
			name: "delivery-order-steer-reply",
			check: (request) => {
				assertBatchOk(request, "delivery-order-held");
				if (!requestCarriesMarker(request, DELIVERY_LIFT_WORDS))
					throw new Error("the newer steer was not delivered");
				if (requestCarriesMarker(request, DELIVERY_LIMIT_WORDS)) {
					throw new Error("the older follow-up was delivered before the newer steer");
				}
				if (world.systemOne.enabled && session.localCommitBranch() === undefined) {
					throw new Error("the turn's own delivery limit was not applied before the reordered pair");
				}
			},
			reply: { content: [{ type: "text", text: "Pushing is allowed again." }] },
		},
		{
			// The older follow-up is delivered after the run; its tool call settles the delivered pair, the steer first.
			name: "delivery-order-followup-read",
			check: (request) => {
				if (!requestCarriesMarker(request, DELIVERY_LIMIT_WORDS))
					throw new Error("the older follow-up was not delivered");
			},
			reply: {
				content: [
					{ type: "toolCall", id: "delivery-order-read-2", name: "read", arguments: { path: LIMITS_PATH } },
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "delivery-order-reported",
			check: (request) => assertBatchOk(request, "delivery-order-followup-read"),
			reply: { content: [{ type: "text", text: "The older words are noted." }] },
		},
	);
	// The turn's own words ask nothing before its provider request: they are classified where its first tool call settles them.
	world.systemOne.enterPhase("delivery-order-turn", {});
	const orderTurn = session.prompt(DELIVERY_TURN_WORDS);
	await withDeadline(trace, "delivery-order turn reached its provider gate", orderTurnReached.promise);
	// Each queued input is judged in full before it is admitted, the older one first. The turn's own words have reached no
	// judgment yet (its provider request is held before any tool call), so the first judgment carries them as the owner's
	// earlier words, read before its own: an optional tool the turn's words forbid is forbidden in the intent it stages. The
	// standing intent is the classified one of the held-background turn, so nothing else is pending.
	const pendingOwnerRequests = (state: unknown): unknown => (state as Record<string, unknown>).pending_owner_requests;
	world.systemOne.enterPhase(
		"delivery-order-older-limit",
		{
			// These judgments also ask the task relation of the standing optional-tool intent.
			optional_tool_task: { kind: "choice", choice: "continue", confidence: 0.97 },
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			changes_model_pools: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.97 },
			lifts_delivery_block: { kind: "noul", probability: 0.02 },
			full_handoff: { kind: "noul", probability: 0.02 },
			optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		},
		{
			expect: ({ state }) =>
				expect(
					pendingOwnerRequests(state),
					"the first queued judgment carries the held turn's own unjudged words",
				).toEqual([DELIVERY_TURN_WORDS]),
		},
	);
	await withDeadline(trace, "older limiting follow-up admitted", trace.track(session.followUp(DELIVERY_LIMIT_WORDS)));
	world.systemOne.enterPhase(
		"delivery-order-newer-lift",
		{
			// These judgments also ask the task relation of the standing optional-tool intent.
			optional_tool_task: { kind: "choice", choice: "continue", confidence: 0.97 },
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			changes_model_pools: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.02 },
			lifts_delivery_block: { kind: "noul", probability: 0.97 },
			full_handoff: { kind: "noul", probability: 0.02 },
			optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		},
		{
			// The older follow-up's classified intent already read the turn's words: they are carried once, never again.
			expect: ({ state }) =>
				expect(pendingOwnerRequests(state), "the turn's words are carried by one judgment only").toEqual([]),
		},
	);
	await withDeadline(trace, "newer lifting steer admitted", trace.track(session.steer(DELIVERY_LIFT_WORDS)));
	// The queued pair's intents are staged, not committed, until both inputs are delivered, so where the turn's first tool
	// call settles its own words they are judged into the committed chain in full: owner policy and optional tools, with
	// the task relation of the standing intent. The delivered pair then commits the newer input's staged intent, which
	// already read the turn's words and the older input's, carries its judgments and is applied as judged, asking nothing.
	world.systemOne.enterPhase("delivery-order-turn-policy", {
		optional_tool_task: { kind: "choice", choice: "continue", confidence: 0.97 },
		capabilities_authorized: { kind: "noul", probability: 0.02 },
		changes_model_pools: { kind: "noul", probability: 0.02 },
		local_commits_only: { kind: "noul", probability: 0.97 },
		lifts_delivery_block: { kind: "noul", probability: 0.02 },
		full_handoff: { kind: "noul", probability: 0.02 },
		optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
	});
	releaseOrderTurn.release();
	await withDeadline(trace, "delivery-order turn", orderTurn);
	await withDeadline(trace, "delivery-order queued inputs settled", session.waitForForegroundIdle());
	trace.mark("root", "delivery-order.settled");
	const ownerTurnIndex = (words: string): number =>
		session.messages.findIndex(
			(message) => message.role === "user" && JSON.stringify(message.content).includes(words),
		);
	const liftIndex = ownerTurnIndex(DELIVERY_LIFT_WORDS);
	const limitIndex = ownerTurnIndex(DELIVERY_LIMIT_WORDS);
	expect(
		{ liftDelivered: liftIndex >= 0, limitDelivered: limitIndex >= 0, liftFirst: liftIndex < limitIndex },
		"the newer steer is delivered ahead of the older follow-up",
	).toEqual({ liftDelivered: true, limitDelivered: true, liftFirst: true });
	// Crash cut: the durable queued-input record keeps the steer until its user entry is persisted. At every cut of the
	// session file between the record that first names it and its user entry, the latest record still names it, so a
	// restart there restores it instead of losing it; the record written at its delivery drops it and keeps the older
	// follow-up, which is still undelivered.
	const deliveryEntries = created.sessionManager.getEntries();
	const recordedTexts = (data: unknown): string[] =>
		((data as { inputs?: Array<{ text?: unknown }> } | undefined)?.inputs ?? []).flatMap((input) =>
			typeof input.text === "string" ? [input.text] : [],
		);
	const queuedRecords = deliveryEntries.flatMap((entry, index) =>
		entry.type === "custom" && entry.customType === QUEUED_INPUT_CUSTOM_TYPE
			? [{ index, texts: recordedTexts(entry.data) }]
			: [],
	);
	const liftRecorded = queuedRecords.find((record) => record.texts.includes(DELIVERY_LIFT_WORDS))?.index ?? -1;
	const liftEntry = deliveryEntries.findIndex(
		(entry, index) =>
			index > liftRecorded &&
			entry.type === "message" &&
			entry.message.role === "user" &&
			JSON.stringify(entry.message.content).includes(DELIVERY_LIFT_WORDS),
	);
	const recordAtDelivery = queuedRecords.find((record) => record.index > liftEntry);
	expect(
		{
			recordedBeforeDelivery: liftRecorded >= 0 && liftEntry > liftRecorded,
			keptUntilPersisted: queuedRecords
				.filter((record) => record.index > liftRecorded && record.index < liftEntry)
				.every((record) => record.texts.includes(DELIVERY_LIFT_WORDS)),
			droppedAtDelivery: recordAtDelivery !== undefined && !recordAtDelivery.texts.includes(DELIVERY_LIFT_WORDS),
			olderFollowUpKept: recordAtDelivery?.texts.includes(DELIVERY_LIMIT_WORDS) === true,
		},
		"a delivered steer leaves the durable record only once its user entry is persisted",
	).toEqual({
		recordedBeforeDelivery: true,
		keptUntilPersisted: true,
		droppedAtDelivery: true,
		olderFollowUpKept: true,
	});
	world.faultMatrix.witness("owner-input-crash-cut", { control: false });
	expect(
		session.localCommitBranch(),
		"an older delivery limit applied after a newer lift does not override the newer owner words",
	).toBeUndefined();
	if (world.systemOne.enabled) world.faultMatrix.witness("delivery-order", { control: false });

	// Cleanup fault through the real preparation owner: the scoped background call registers a cleanup that throws, and its
	// start is gated so the explicit background handoff wins the race against completion. The operation still runs once, its
	// cleanup failure is retained, and shutdown rejects with that failure. The original hook is called unchanged.
	const cleanupSession = (await world.createRootSession("root", { agentDir: `${world.agentDir}-cleanup` })).session;
	const originalHook = cleanupSession.agent.beforeToolCall;
	cleanupSession.agent.beforeToolCall = async (context, signal) => {
		if (context.toolCall.name === "bash" && commandOf(context.args) === "echo background-cleanup") {
			context.registerCleanup?.(() => {
				throw new Error("scripted cleanup fault");
			});
		}
		return originalHook ? await originalHook(context, signal) : undefined;
	};
	const cleanupGate = createBarrier();
	const cleanupHanded = createBarrier();
	let cleanupTaskId: string | undefined;
	world.shell.enqueue({
		name: "background-cleanup",
		command: "echo background-cleanup",
		cwd: HARNESS_PROJECT_CWD,
		output: "background-cleanup\n",
		exitCode: 0,
		gate: cleanupGate.promise,
	});
	const {
		leaves_machine: _cuLm,
		cannot_be_undone: _cuCu,
		touches_outside_task: _cuTot,
		acquires_external_code: _cuAec,
		request_authorizes: _cuRa,
		...readOnlyCleanupJudgments
	} = cleanupJudgments;
	world.systemOne.enterPhase("cleanup", readOnlyCleanupJudgments);
	world.provider.enqueue(
		"root",
		calls("cleanup-start", [
			{
				id: "cleanup-start-1",
				name: "bash",
				arguments: { command: "echo background-cleanup", background: true },
			},
		]),
		{
			name: "cleanup-started",
			check: (request) => {
				cleanupTaskId = backgroundTaskIdOf(request);
			},
			reply: { content: [{ type: "text", text: "The cleanup check runs in the background." }] },
		},
		{
			name: "cleanup-handoff",
			check: (request) => {
				if (cleanupTaskId === undefined) throw new Error("the cleanup start result carried no task id");
				if (!handoffFor(request, cleanupTaskId)) {
					throw new Error(`the completion of ${cleanupTaskId} did not reach the foreground root`);
				}
				cleanupHanded.release();
			},
			reply: { content: [{ type: "text", text: "The cleanup check is reported." }] },
		},
	);
	const reflectionsBeforeCleanup = world.provider.requests.filter((request) =>
		requestCarriesMarker(request, REFLECTION_CHECKPOINT_MARKER),
	).length;
	await withDeadline(trace, "cleanup start turn", cleanupSession.prompt("Start the cleanup check in the background."));
	await withDeadline(trace, "cleanup foreground settled", cleanupSession.waitForForegroundIdle());
	expect(
		world.provider.requests.filter((request) => requestCarriesMarker(request, REFLECTION_CHECKPOINT_MARKER)).length,
		"a fresh session's start turn makes no reflection due",
	).toBe(reflectionsBeforeCleanup);
	cleanupGate.release();
	await withDeadline(trace, "cleanup handoff", cleanupHanded.promise);
	await withDeadline(trace, "cleanup handoff settled", cleanupSession.waitForForegroundIdle());
	cleanupSession.agent.beforeToolCall = originalHook;
	expect(
		world.shell.requests.filter((request) => request.command === "echo background-cleanup"),
		"the cleanup command physically ran once",
	).toHaveLength(1);
	const cleanupShutdown = await world.disposeSessionInBody(cleanupSession);
	const shutdownFailures =
		cleanupShutdown?.error instanceof AggregateError ? cleanupShutdown.error.errors.map(String) : [];
	expect(shutdownFailures, "shutdown rejects with the retained cleanup failure").toEqual([
		expect.stringMatching(/Background tool cleanup failed/),
	]);

	world.provider.enqueue(
		"root",
		{
			name: "reopened-check",
			check: (request) => {
				// The provider receives the restored history: the continuation of the session written before the reopen.
				if (!JSON.stringify(request.context).includes("Still on track.")) {
					throw new Error("the reopened request does not carry the restored history");
				}
				if (longAlias === undefined || legendAliasFor(request, longPath) !== longAlias) {
					throw new Error(`the reopened legend does not map the long path to ${longAlias ?? "its alias"}`);
				}
			},
			reply: { content: [{ type: "text", text: "Reopened and continuing." }] },
		},
		dynamicCalls("restored-alias-read", (request) => {
			const alias = legendAliasFor(request, longPath);
			if (alias === undefined || alias !== longAlias) {
				throw new Error(`the restored legend maps the long path to ${alias ?? "nothing"}, not ${longAlias}`);
			}
			return [{ id: "restored-read-1", name: "read", arguments: { path: alias } }];
		}),
		{
			name: "restored-alias-reported",
			check: (request) => {
				assertBatchOk(request, "restored-alias-read");
				if (!latestBatchResults(request).some((result) => result.text.includes("RETRY_CONFIGURATION"))) {
					throw new Error("the restored alias did not read the long file");
				}
			},
			reply: { content: [{ type: "text", text: "The restored alias reads the same file." }] },
		},
		text("probe-faulty-1", "Probe one."),
		text("probe-faulty-2", "Probe two."),
		text("probe-control-1", "Control one."),
		text("probe-control-2", "Control two."),
	);
	const closeMark = world.warnings.length;
	expect(await world.disposeSessionInBody(session), "the main session's disposal must complete").toBeUndefined();
	consumeWarning(world, closeMark, UNKNOWN_HANDOFF, cancelledReviews ? 1 : 0);
	// Restore: the session file written to the virtual tree is reopened by its owner and continues the same conversation.
	const sessionFile = created.sessionManager.getSessionFile();
	if (sessionFile === undefined) throw new Error("the persisted session has no file");
	expect(world.io.existsSync(sessionFile), "the session file must be written to the virtual tree").toBe(true);
	const reopenMark = world.warnings.length;
	const restoredManager = world.openSessionManager(sessionFile);
	const reopened = (await world.createRootSession("root", { sessionManager: restoredManager })).session;
	expect(JSON.stringify(reopened.messages), "the reopened history carries the continuation").toContain(
		"Still on track.",
	);
	// Crash-cut control: the cut after every queued input's user entry is persisted (the whole file) restores none.
	expect(
		{
			steering: reopened.getSteeringMessages(),
			followUp: reopened.getFollowUpMessages(),
			pending: reopened.pendingMessageCount,
			notice: reopened.takeRestoredQueuedInputNotice("headless"),
		},
		"the reopened session restores no queued input that was delivered",
	).toEqual({ steering: [], followUp: [], pending: 0, notice: undefined });
	world.faultMatrix.witness("owner-input-crash-cut", { control: true });
	await withDeadline(trace, "reopened turn", reopened.prompt("Continue after the reopen."));
	await withDeadline(trace, "restored alias turn", reopened.prompt("Read the retry configuration by its alias."));
	if (cancelledReviews) {
		assertSupersededUsage(restoredManager, cancelledReviews.unknown, cancelledReviews.paid);
		consumeWarning(world, reopenMark, unknownUsageWarning(cancelledReviews.unknown.requestId), 1);
	}
	expect(await world.disposeSessionInBody(reopened), "the reopened session must dispose cleanly").toBeUndefined();
	consumeWarning(world, reopenMark, UNKNOWN_HANDOFF, cancelledReviews ? 1 : 0);
	// Factory lifecycle: a prepare failure inside the path-alias store factory, after its migrations, is surfaced as the
	// turn's error and must still close the connection the factory opened. No provider reply is involved: the turn fails
	// before the request is sent, so the probe is not queued.
	const prepareFaulted = (await world.createRootSession("root", { sessionManager: world.createSessionManager() }))
		.session;
	world.guard.failNextSqliteOperation("prepare", "SELECT fingerprint FROM path_alias_scanned");
	await withDeadline(trace, "prepare-faulted turn", prepareFaulted.prompt("Prepare probe."));
	const surfaced = prepareFaulted.messages.at(-1);
	if (
		surfaced?.role !== "assistant" ||
		surfaced.stopReason !== "error" ||
		!surfaced.errorMessage?.includes("Scripted SQLite prepare failure: SELECT fingerprint FROM path_alias_scanned")
	) {
		throw new Error(`the prepare failure did not surface as the turn error: ${JSON.stringify(surfaced)}`);
	}
	world.guard.assertSqliteFaultsConsumed();
	expect(
		await world.disposeSessionInBody(prepareFaulted),
		"the factory failure must not block disposal",
	).toBeUndefined();
	world.guard.assertNoOpenSqliteHandles();
	const faulty = (await world.createRootSession()).session;
	await withDeadline(trace, "faulty probe one", faulty.prompt("Probe one."));
	await withDeadline(trace, "faulty probe two", faulty.prompt("Probe two."));
	world.guard.failNextSqliteOperation("run", "INSERT INTO path_alias_scanned");
	const rejection = await world.disposeSessionInBody(faulty);
	expect(rejection, "a failed required SQL write must reject disposeAndWait").toBeDefined();
	expect(failureText(rejection?.error)).toContain("Scripted SQLite run failure: INSERT INTO path_alias_scanned");
	world.guard.assertSqliteFaultsConsumed();
	world.guard.assertNoOpenSqliteHandles();
	world.faultMatrix.witness("R12a", { control: false });
	// Negative control: the same release with no fault injected completes cleanly.
	const control = (await world.createRootSession()).session;
	await withDeadline(trace, "control probe one", control.prompt("Control one."));
	await withDeadline(trace, "control probe two", control.prompt("Control two."));
	expect(await world.disposeSessionInBody(control), "a release without a fault must complete").toBeUndefined();
	world.guard.assertNoOpenSqliteHandles();
	world.faultMatrix.witness("R12a", { control: true });
	// The SQLite half of a crash cut through the real decision ledger: a row written before the durable point survives the
	// rewind, a row written after it is gone from the reopened store. The block has no await, so no other owner writes
	// between the snapshot and the rewind, and every store handle is closed before the rewind.
	const rewindLedgerPath = decisionLedgerFile(`${world.agentDir}-rewind-ledger`);
	const REWIND_SESSION = "r49-rewind-session";
	const durableDecision = {
		sessionId: REWIND_SESSION,
		cwd: HARNESS_PROJECT_CWD,
		kind: "durable",
		decidedAt: 1,
		admit: true,
		reason: "written before the durable point",
	};
	const lateDecision = { ...durableDecision, kind: "late", decidedAt: 2, reason: "written after the durable point" };
	const writeDecision = (decision: typeof durableDecision): void => {
		const store = new DecisionLedgerStore({ databasePath: rewindLedgerPath });
		try {
			store.recordCacheDecision(decision);
		} finally {
			store.close();
		}
	};
	const readDecisions = (): unknown[] => {
		const store = new DecisionLedgerStore({ databasePath: rewindLedgerPath });
		try {
			return store.cacheDecisions(REWIND_SESSION);
		} finally {
			store.close();
		}
	};
	writeDecision(durableDecision);
	const durablePoint = world.guard.snapshotSqlite();
	writeDecision(lateDecision);
	expect(readDecisions(), "both decisions are in the ledger before the cut").toEqual([durableDecision, lateDecision]);
	world.guard.assertNoOpenSqliteHandles();
	world.guard.rewindSqlite(durablePoint);
	const rewound = readDecisions();
	world.guard.assertNoOpenSqliteHandles();
	expect(rewound, "the decision written after the durable point is gone after the rewind").not.toContainEqual(
		lateDecision,
	);
	world.faultMatrix.witness("R49", { control: false });
	expect(rewound, "the decision written before the durable point is read back unchanged").toEqual([durableDecision]);
	world.faultMatrix.witness("R49", { control: true });
	// Logical durable cut of a pending native question. The ask is captured at its UI presentation, the live owner is
	// cancelled and settled, and a fresh owner restores only the captured bytes. This qualifies logical restoration of the
	// captured cut: it is not crash, dead-owner or fsync durability.
	const ASK_CALL_ID = "ask-scope-1";
	const scopeQuestion = {
		id: "scope",
		header: "Scope",
		question: "Which limit applies to this run?",
		options: [
			{ label: "Staging", description: "Use the staging limit." },
			{ label: "Production", description: "Use the production limit." },
		],
	};
	const cutPath = harnessPath("durable-cut", "ask-scope.jsonl");
	const presented = createBarrier();
	const holdAsk = createBarrier();
	let presentedRequestId: string | undefined;
	let capturedCut: string | undefined;
	const askRoot = await world.createRootSession("root", { sessionManager: world.createSessionManager() });
	await askRoot.session.bindExtensions({ uiContext: world.humanInput.ui });
	world.provider.enqueue(
		"root",
		calls("ask-scope", [{ id: ASK_CALL_ID, name: "ask_question", arguments: { questions: [scopeQuestion] } }]),
		{
			name: "ask-answer-reported",
			check: (request) => {
				const answered = request.context.messages.some(
					(message) =>
						message.role === "toolResult" &&
						message.toolCallId === ASK_CALL_ID &&
						message.content.some((block) => block.type === "text" && block.text.includes("Staging")),
				);
				if (!answered) throw new Error("the resumed question's answer is not in the provider context");
			},
			reply: { content: [{ type: "text", text: "The staging limit is recorded." }] },
		},
	);
	world.humanInput.enqueue({
		name: "ask-scope-presented",
		gate: holdAsk.promise,
		check: (request) => {
			const sessionFile = askRoot.sessionManager.getSessionFile();
			if (sessionFile === undefined) throw new Error("the asking session has no file to cut");
			if (world.io.existsSync(cutPath)) throw new Error("the durable cut is already written: cuts are immutable");
			const bytes = String(world.io.readFileSync(sessionFile, "utf8"));
			world.io.mkdirSync(harnessPath("durable-cut"), { recursive: true });
			world.io.writeFileSync(cutPath, bytes);
			capturedCut = bytes;
			presentedRequestId = request.requestId;
			presented.release();
		},
		reply: { answers: [], cancelled: true, reason: "interrupted", imageContents: [] },
	});
	const askTurn = askRoot.session.prompt("Ask which limit applies before you edit anything.");
	await withDeadline(trace, "ask presentation reached", presented.promise);
	trace.mark("root", "ask.presented");
	// The live owner is cancelled: the abort settles the external presentation, the join proves it, and only then is the
	// old session disposed. Its presentation is never released, so only the cancellation can end it.
	const aborted = askRoot.session.abort("the owner aborts while the question is pending");
	await withDeadline(trace, "external presentation settled", world.humanInput.join());
	await withDeadline(trace, "old ask owner aborted", aborted);
	await withDeadline(
		trace,
		"aborted ask turn ended",
		askTurn.catch(() => undefined),
	);
	expect(await world.disposeSessionInBody(askRoot.session), "the cut owner disposes cleanly").toBeUndefined();
	holdAsk.release();
	if (capturedCut === undefined || presentedRequestId === undefined) {
		throw new Error("the ask presentation was never captured");
	}
	// The captured cut holds the assistant's call and the native pending question, and no result for that call.
	const parsed = capturedCut
		.split("\n")
		.filter((line) => line.length > 0)
		.map(
			(line) =>
				JSON.parse(line) as {
					type?: string;
					message?: { role?: string; toolCallId?: string; content?: Array<{ type: string; id?: string }> };
				},
		);
	expect(
		parsed.some(
			(entry) =>
				entry.type === "message" &&
				entry.message?.role === "assistant" &&
				(entry.message.content ?? []).some((block) => block.type === "toolCall" && block.id === ASK_CALL_ID),
		),
		"the captured cut holds the assistant's ask_question call",
	).toBe(true);
	expect(
		parsed.some(
			(entry) =>
				entry.type === "message" &&
				entry.message?.role === "toolResult" &&
				entry.message.toolCallId === ASK_CALL_ID,
		),
		"the captured cut holds no result for the ask",
	).toBe(false);
	const pending = getResumableHumanInputSnapshot(world.openSessionManager(cutPath));
	expect(
		{ status: pending?.status, requestId: pending?.request.requestId, toolCallId: pending?.request.toolCallId },
		"the captured cut restores exactly one pending native question",
	).toEqual({ status: "pending", requestId: presentedRequestId, toolCallId: ASK_CALL_ID });
	// The canonical native start of the ask, read from the captured cut: the terminal that closes it must name this tuple.
	const cutEntries = world.openSessionManager(cutPath).getEntries();
	const askStarts = cutEntries.flatMap((entry) =>
		entry.type === "foreground_tool_start" && entry.callId === ASK_CALL_ID ? [entry] : [],
	);
	expect(askStarts, "the cut holds exactly one canonical foreground start for the ask").toHaveLength(1);
	const [askStart] = askStarts;
	if (askStart === undefined) throw new Error("the cut holds no canonical foreground start for the ask");
	const askTuple = {
		requestId: askStart.requestId,
		assistantMessageEntryId: askStart.assistantMessageEntryId,
		callId: askStart.callId,
		toolName: askStart.toolName,
	};
	expect(
		cutEntries.some((entry) => entry.type === "foreground_tool_terminal" && entry.callId === ASK_CALL_ID),
		"the cut holds no terminal for the ask",
	).toBe(false);
	// The fresh owner opens the captured bytes unchanged and answers the same request once; a second resume finds nothing.
	const restored = await world.createRootSession("root", { sessionManager: world.openSessionManager(cutPath) });
	await restored.session.bindExtensions({ uiContext: world.humanInput.ui });
	world.humanInput.enqueue({
		name: "ask-scope-resumed",
		check: (request) => {
			if (request.requestId !== presentedRequestId)
				throw new Error("the resumed presentation names another request");
		},
		reply: {
			answers: [
				{
					id: "scope",
					header: "Scope",
					question: scopeQuestion.question,
					selected: ["Staging"],
					skipped: false,
				},
			],
			cancelled: false,
			imageContents: [],
		},
	});
	expect(
		{
			pending: getResumableHumanInputSnapshot(restored.sessionManager)?.status,
			streaming: restored.session.isStreaming,
		},
		"the restored owner's own view holds the pending question before it resumes",
	).toEqual({ pending: "pending", streaming: false });
	// The branch's native companions of the ask, read from the restored owner's own manager: terminals and tool results.
	const askEntriesNow = () => {
		const entries = restored.sessionManager.getEntries();
		return {
			terminals: entries.flatMap((entry) =>
				entry.type === "foreground_tool_terminal" && entry.callId === ASK_CALL_ID ? [entry] : [],
			),
			results: entries.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === ASK_CALL_ID
					? [entry]
					: [],
			),
		};
	};
	expect(
		await withDeadline(trace, "pending question resumed", restored.session.resumePendingHumanInput()),
		"the restored owner resumes the pending question",
	).toBe(true);
	await withDeadline(trace, "resumed turn settled", restored.session.waitForForegroundIdle());
	expect(
		world.humanInput.requests.filter((request) => request.requestId === presentedRequestId),
		"the same request is presented once to the old owner and once to the restored owner",
	).toHaveLength(2);
	// The native companion: the answer closes the canonical original start through exactly one terminal, and that terminal
	// names the actual tool result entry. No placeholder result stands in for the answer, and the branch stays balanced.
	const askAfterAnswer = askEntriesNow();
	expect(askAfterAnswer.results, "exactly one result answers the question").toHaveLength(1);
	const [askResult] = askAfterAnswer.results;
	expect(
		askResult?.type === "message" &&
			askResult.message.role === "toolResult" &&
			askResult.message.content.some((block) => block.type === "text" && block.text.includes("Staging")),
		"the single result carries the owner's answer, not a placeholder",
	).toBe(true);
	expect(askAfterAnswer.terminals, "exactly one native terminal closes the ask").toHaveLength(1);
	const [askTerminal] = askAfterAnswer.terminals;
	expect(
		{
			requestId: askTerminal?.requestId,
			assistantMessageEntryId: askTerminal?.assistantMessageEntryId,
			callId: askTerminal?.callId,
			toolName: askTerminal?.toolName,
		},
		"the terminal closes the canonical original start captured from the cut",
	).toEqual(askTuple);
	expect(askTerminal?.resultMessageEntryId, "the terminal names the actual answering tool result").toBe(askResult?.id);
	expect(
		restored.sessionManager.inspectSessionLifecycle().balanced,
		"every lifecycle prefix is balanced after the answer",
	).toBe(true);
	world.faultMatrix.witness("R13", { control: false });
	expect(
		await withDeadline(trace, "second resume", restored.session.resumePendingHumanInput()),
		"nothing is pending after the answer",
	).toBe(false);
	expect(askEntriesNow(), "the second resume appends no result and no terminal").toEqual(askAfterAnswer);
	world.faultMatrix.witness("R13", { control: true });
	expect(await world.disposeSessionInBody(restored.session), "the restored owner disposes cleanly").toBeUndefined();
	// Companion: the same captured prefix, copied unchanged to a fresh path, reopened by a fresh owner with no UI bound. Without
	// a UI there is no presentation, so the resume records the question as unanswered (owner_unavailable): no answer and no
	// authority. The owner's window is not elapsed here; the separate short-window case at the end covers its elapsed path.
	const unavailableCutPath = harnessPath("durable-cut", "ask-scope-unavailable.jsonl");
	expect(world.io.existsSync(unavailableCutPath), "the companion prefix path is fresh").toBe(false);
	world.io.writeFileSync(unavailableCutPath, capturedCut);
	expect(String(world.io.readFileSync(unavailableCutPath, "utf8")), "the companion prefix is the captured bytes").toBe(
		capturedCut,
	);
	const unavailableOwner = await world.createRootSession("root", {
		sessionManager: world.openSessionManager(unavailableCutPath),
	});
	expect(
		getResumableHumanInputSnapshot(unavailableOwner.sessionManager)?.request.requestId,
		"the fresh owner restores the same pending request",
	).toBe(presentedRequestId);
	world.provider.enqueue("root", {
		name: "unavailable-reported",
		check: (request) => {
			const unanswered = request.context.messages.some(
				(message) =>
					message.role === "toolResult" &&
					message.toolCallId === ASK_CALL_ID &&
					message.details !== undefined &&
					typeof message.details === "object" &&
					"reason" in message.details &&
					message.details.reason === "owner_unavailable",
			);
			if (!unanswered) throw new Error("the unavailable owner's result does not record owner_unavailable");
		},
		reply: { content: [{ type: "text", text: "The question stays unanswered without an owner." }] },
	});
	const presentationsBeforeUnavailable = world.humanInput.requests.length;
	expect(
		await withDeadline(trace, "unavailable owner resumes", unavailableOwner.session.resumePendingHumanInput()),
		"the unanswered question is recorded once",
	).toBe(true);
	await withDeadline(trace, "unavailable owner settled", unavailableOwner.session.waitForForegroundIdle());
	expect(world.humanInput.requests.length, "no presentation is made without a UI").toBe(
		presentationsBeforeUnavailable,
	);
	const unavailableResults = unavailableOwner.session.messages.flatMap((message) =>
		message.role === "toolResult" && message.toolCallId === ASK_CALL_ID ? [message] : [],
	);
	expect(unavailableResults, "exactly one result records the unanswered question").toHaveLength(1);
	const [unavailableResult] = unavailableResults;
	expect(
		unavailableResult?.details !== undefined &&
			typeof unavailableResult.details === "object" &&
			"reason" in unavailableResult.details &&
			unavailableResult.details.reason === "owner_unavailable",
		"the recorded result names the owner as unavailable",
	).toBe(true);
	expect(
		unavailableResult?.content.some((block) => block.type === "text" && block.text.includes("Staging")),
		"the unanswered result carries no answer",
	).toBe(false);
	expect(
		await withDeadline(trace, "second unavailable resume", unavailableOwner.session.resumePendingHumanInput()),
		"nothing is pending after the unanswered record",
	).toBe(false);
	expect(
		await world.disposeSessionInBody(unavailableOwner.session),
		"the unavailable owner disposes cleanly",
	).toBeUndefined();

	// R22, the background shutdown grace. A fresh owner (System One off in its own binding, so it asks no judgment in either world
	// mode) hands a background command off, and is disposed while the command is still held at its shell gate. The shutdown cancels
	// it and arms its grace watchdog on the background-tool-task clock, which no wall timer drives. A command that ignores the
	// cancellation keeps its execution past the grace: advancing that clock by the armed delay expires the watchdog, and the shutdown
	// rejects with it. The same command that honours the cancellation (the normal-order control) settles inside the grace and the
	// shutdown completes. The rejection is read flattened, so the watchdog is counted among any other release failure of the session.
	// The System One transport holds one open phase at a time and entering a phase closes the current one, so this witness
	// sits at a phase boundary, after the last request of the cleanup phase's span, and its own empty phases then prove that
	// the grace sessions ask nothing.
	const GRACE_WATCHDOG = "Background tool execution did not settle within 5000ms during shutdown";
	const leafFailures = (error: unknown): string[] =>
		error instanceof AggregateError
			? error.errors.flatMap(leafFailures)
			: [error instanceof Error ? error.message : String(error)];
	const runGraceShutdown = async (label: string, ignoresAbort: boolean, ran: { release(): void }) => {
		const graceSession = (
			await world.createRootSession("root", { agentDir: `${world.agentDir}-${label}`, systemOneEnabled: false })
		).session;
		const command = `echo ${label}`;
		const gate = createBarrier();
		const admitted = createBarrier();
		let taskId: string | undefined;
		world.shell.enqueue({
			name: label,
			command,
			cwd: HARNESS_PROJECT_CWD,
			output: `${label}\n`,
			exitCode: 0,
			gate: gate.promise,
			...(ignoresAbort ? { ignoresAbort: true } : {}),
			check: () => admitted.release(),
			effect: () => ran.release(),
		});
		world.systemOne.enterPhase(label, {});
		world.provider.enqueue(
			"root",
			calls(`${label}-start`, [{ id: `${label}-start-1`, name: "bash", arguments: { command, background: true } }]),
			{
				name: `${label}-started`,
				check: (request) => {
					taskId = backgroundTaskIdOf(request);
				},
				reply: { content: [{ type: "text", text: "The check runs in the background." }] },
			},
		);
		await withDeadline(trace, `${label} start turn`, graceSession.prompt("Start the check in the background."));
		await withDeadline(trace, `${label} foreground settled`, graceSession.waitForForegroundIdle());
		await withDeadline(trace, `${label} command admitted at its gate`, admitted.promise);
		expect(
			graceSession.getResourceSnapshot().backgroundToolTasks.runningTaskIds,
			`the ${label} command runs in the background at the disposal`,
		).toEqual([taskId]);
		// The disposal's first background-tool-task alarm is the shutdown watchdog: the cancelled task's own runtime watchdog is
		// cleared by its terminal before it, and a disposed controller arms no wake-up retry.
		const watchdogArmed = world.timers.nextArmed("background-tool-task");
		const releaseArmed = world.timers.nextArmed("session-release");
		const disposal = world.disposeSessionInBody(graceSession);
		try {
			const armedDelay = await withDeadline(trace, `${label} shutdown watchdog armed`, watchdogArmed);
			const fired = ignoresAbort ? await expireShutdownGrace(world, "background-tool-task", disposal) : 0;
			if (ignoresAbort) {
				expect(await withDeadline(trace, `${label} context release bound armed`, releaseArmed)).toBe(5000);
				await expireShutdownGrace(world, "session-release", disposal);
			}
			const outcome = await withDeadline(trace, `${label} shutdown`, disposal);
			const snapshot = graceSession.getResourceSnapshot().backgroundToolTasks;
			expect(world.timers.armedDelays("session-release"), `${label} clears its release timer`).toEqual([]);
			return {
				armedDelay,
				fired,
				failures: outcome === undefined ? [] : leafFailures(outcome.error),
				disposed: snapshot.disposed,
				runningTaskIds: snapshot.runningTaskIds,
			};
		} finally {
			// Released even when the shutdown fails: the held command then runs to its end and its producer joins.
			gate.release();
		}
	};
	const graceRan = createBarrier();
	const graceHeld = await runGraceShutdown("grace-held", true, graceRan);
	expect(
		{
			armedDelay: graceHeld.armedDelay,
			watchdogFired: graceHeld.fired >= 1,
			watchdogFailures: graceHeld.failures.filter((message) => message === GRACE_WATCHDOG).length,
			disposed: graceHeld.disposed,
			runningTaskIds: graceHeld.runningTaskIds,
		},
		"the background shutdown grace watchdog expires for an execution that ignores its cancellation",
	).toEqual({ armedDelay: 5000, watchdogFired: true, watchdogFailures: 1, disposed: true, runningTaskIds: [] });
	await withDeadline(trace, "the held command ran to its end after the shutdown", graceRan.promise);
	world.faultMatrix.witness("R22", { control: false });
	expect(
		await runGraceShutdown("grace-control", false, { release: () => undefined }),
		"an execution that honours its cancellation settles inside the shutdown grace",
	).toEqual({ armedDelay: 5000, fired: 0, failures: [], disposed: true, runningTaskIds: [] });
	world.faultMatrix.witness("R22", { control: true });

	// A command that only waits on outside state (a polling loop that sleeps between its checks) runs as a background task
	// though the call asked for none: the turn is not held, the call's result is the task id and says why it was moved, and
	// the loop's exit comes back through the completion wake. The same words as an argument, and a call that sets background
	// itself, are left as written.
	{
		const waitSession = (
			await world.createRootSession("root", { agentDir: `${world.agentDir}-external-wait`, systemOneEnabled: false })
		).session;
		const command = "until test -f ci.done; do sleep 5; done";
		const gate = createBarrier();
		const handed = createBarrier();
		let taskId: string | undefined;
		world.shell.enqueue({
			name: "external-wait",
			command,
			cwd: HARNESS_PROJECT_CWD,
			output: "",
			exitCode: 0,
			gate: gate.promise,
		});
		world.systemOne.enterPhase("external-wait", {});
		world.provider.enqueue(
			"root",
			calls("external-wait-start", [{ id: "external-wait-1", name: "bash", arguments: { command } }]),
			{
				name: "external-wait-started",
				check: (request) => {
					taskId = backgroundTaskIdOf(request);
					const stub = request.context.messages.findLast((message) => message.role === "toolResult");
					expect(JSON.stringify(stub?.content), "the handoff says why the call was moved").toContain(
						"moved to the background because it waits on outside state",
					);
					expect(
						JSON.stringify(stub?.content),
						"the handoff states the task's bound and how to stop it",
					).toContain(
						`The task is stopped if it still runs after 1 hour; stop it sooner with tool_task action=cancel taskId=${taskId}.`,
					);
				},
				reply: { content: [{ type: "text", text: "The wait runs in the background." }] },
			},
			{
				name: "external-wait-handoff",
				check: (request) => {
					if (taskId === undefined) throw new Error("the wait's result carried no task id");
					if (!handoffFor(request, taskId)) throw new Error(`the exit of ${taskId} did not wake the root`);
					handed.release();
				},
				reply: { content: [{ type: "text", text: "CI is done." }] },
			},
		);
		await withDeadline(trace, "external wait start turn", waitSession.prompt("Wait until CI writes ci.done."));
		await withDeadline(trace, "external wait foreground settled", waitSession.waitForForegroundIdle());
		expect(
			waitSession.getResourceSnapshot().backgroundToolTasks.runningTaskIds,
			"the polling loop runs as a background task while the root is idle",
		).toEqual([taskId]);
		const bashDefinition = waitSession.getToolDefinition("bash");
		if (!bashDefinition) throw new Error("the external-wait root has no bash tool");
		const forms = (command: string, background?: boolean) =>
			bashDefinition.backgroundArguments?.(
				(background === undefined ? { command } : { command, background }) as never,
			);
		for (const command of [
			"gh run watch 4242",
			"gh run watch 4242 --exit-status",
			"cd ci && gh run watch 4242 | tail -5",
			"herdr agent wait worker --until idle --timeout 45000",
			'herdr pane wait-output "$PANE" --match ready --timeout 30000 | tail -5',
			"bash -c 'herdr agent wait worker --until idle'",
			"gh -R owner/repo run watch 4242 --exit-status",
			"gh --repo owner/repo pr checks 20 --watch",
		]) {
			expect(forms(command), command).toEqual({
				background: { command, background: true },
				foreground: { command },
				reason: "it waits on outside state",
			});
			expect(forms(command, false), command).toBeUndefined();
		}
		for (const command of [
			"herdr agent wait worker && echo done",
			"herdr agent wait --help",
			"herdr pane wait-output -h",
			"herdr agent prompt worker 'herdr agent wait'",
			"echo 'herdr pane wait-output pane --match ready'",
			"gh run watch 4242 && npm run migrate",
			"gh run watch 4242 --help",
			"gh pr checks --watch --version",
			'echo "gh run watch 4242"',
			"gh -R owner/repo pr checks 20",
			"gh pr checks -- --watch",
			"sleep 5",
			"npm run release:status",
			"for i in 1 2 3; do curl -s localhost; sleep 1; done",
			"while read line; do echo line; sleep 1; done",
		]) {
			expect(forms(command), command).toBeUndefined();
		}
		// A wait and an explicit background request carry both forms; where no task can start (a worker, a lane) or the
		// handoff is refused, the loop starts the body in the foreground form, never the background form in the foreground.
		const bashTool = wrapToolDefinition(bashDefinition);
		const waitForm = toolCallForm(bashTool, { command: "gh run watch 4242" });
		expect(
			[waitForm, toolCallForm(bashTool, { command: "gh run watch 4242", background: true })],
			"a moved wait and an explicit request each carry their background and foreground forms",
		).toEqual([
			{
				arguments: { command: "gh run watch 4242" },
				background: {
					arguments: { command: "gh run watch 4242", background: true },
					reason: "it waits on outside state",
				},
			},
			{
				arguments: { command: "gh run watch 4242" },
				background: { arguments: { command: "gh run watch 4242", background: true } },
			},
		]);
		const noTask = toolCallHandoff(waitForm, {} as never);
		expect(noTask.canHandOff, "a host that hands no call off cannot move the wait").toBe(false);
		noTask.inForeground(undefined);
		expect(await noTask.decided, "the wait's body starts in its foreground form").toEqual({
			command: "gh run watch 4242",
		});
		gate.release();
		await withDeadline(trace, "external wait exit woke the root", handed.promise);
		await withDeadline(trace, "external wait handoff settled", waitSession.waitForForegroundIdle());
		expect(await world.disposeSessionInBody(waitSession), "the external-wait root disposes cleanly").toBeUndefined();
	}

	// A refused handoff. A call that asks for a background task in a session that can start one holds its body until the
	// handoff is decided; when the session's task controller declines it (here because its tool marks the call a foreground
	// wait), the body runs in its foreground form, without `background` and so with the foreground's bound, the call's result
	// is the tool's own, and no task starts.
	{
		const executed: Record<string, unknown>[] = [];
		const heldTool = defineTool({
			name: "held_probe",
			label: "held probe",
			description: "Probe a target, in the background when asked.",
			parameters: Type.Object({ target: Type.String(), background: Type.Optional(Type.Boolean()) }),
			foregroundWait: () => true,
			backgroundArguments: (input) => requestedBackgroundForms(input),
			async execute(_toolCallId, input) {
				executed.push({ ...input });
				return { content: [{ type: "text", text: `probed ${input.target}` }], details: {} };
			},
		});
		const heldSession = (
			await world.createRootSession("root", {
				agentDir: `${world.agentDir}-refused-handoff`,
				systemOneEnabled: false,
				customTools: [heldTool],
			})
		).session;
		world.systemOne.enterPhase("refused-handoff", {});
		world.provider.enqueue(
			"root",
			calls("refused-handoff-start", [
				{ id: "refused-handoff-1", name: "held_probe", arguments: { target: "ci", background: true } },
			]),
			{
				name: "refused-handoff-result",
				check: (request) => {
					const result = request.context.messages.findLast((message) => message.role === "toolResult");
					expect(JSON.stringify(result?.content), "the declined call's result is the tool's own").toContain(
						"probed ci",
					);
				},
				reply: { content: [{ type: "text", text: "Probed in the foreground." }] },
			},
		);
		expect(
			["tool_task", "held_probe"].filter((name) => heldSession.getActiveToolNames().includes(name)),
			"the probe is active and the session can start a task, so the handoff is asked",
		).toEqual(["tool_task", "held_probe"]);
		await withDeadline(trace, "refused handoff turn", heldSession.prompt("Probe ci in the background."));
		await withDeadline(trace, "refused handoff settled", heldSession.waitForForegroundIdle());
		expect(executed, "the declined call's body ran once, in its foreground form").toEqual([{ target: "ci" }]);
		expect(
			heldSession.getResourceSnapshot().backgroundToolTasks.runningTaskIds,
			"a declined handoff starts no task",
		).toEqual([]);
		expect(
			await world.disposeSessionInBody(heldSession),
			"the refused-handoff root disposes cleanly",
		).toBeUndefined();
	}

	// R48s, a decision ledger whose open meets a busy database inside a live session. Two fresh owners (System One off in their
	// own binding, so they ask no judgment) are the only live sessions, so only their ledger opens meet the scripted faults armed
	// across their creation. A non-busy open failure is permanent for its session: its owner reports it and never opens again, even
	// while the busy denial is armed (the normal-order control). While the database is busy, each use of the other owner's ledger
	// retries the open and reports node:sqlite's busy text; once it clears, the next use opens the ledger with one handle.
	const LEDGER_SCHEMA = "CREATE TABLE IF NOT EXISTS ledger_meta";
	const PERMANENT_LEDGER_FAILURE = `Scripted SQLite exec failure: ${LEDGER_SCHEMA}`;
	expect(world.sessions.length, "no other owner is live to meet the ledger faults").toBe(0);
	world.guard.failNextSqliteOperation("exec", LEDGER_SCHEMA);
	const permanentOwner = (
		await world.createRootSession("root", { agentDir: `${world.agentDir}-ledger-permanent`, systemOneEnabled: false })
	).session;
	expect(
		{ opened: permanentOwner.getDecisionLedger() !== undefined, failure: permanentOwner.getDecisionLedgerFailure() },
		"the non-busy open failure is the scripted one",
	).toEqual({ opened: false, failure: PERMANENT_LEDGER_FAILURE });
	const ledgerBusy = world.guard.denySqliteUntilCleared({
		name: "r48s-ledger-busy",
		operation: "exec",
		sql: LEDGER_SCHEMA,
		result: "busy",
	});
	const busyOwner = (
		await world.createRootSession("root", { agentDir: `${world.agentDir}-ledger-busy`, systemOneEnabled: false })
	).session;
	// Synchronous from here to the clear: each use is judged by the busy opens it adds.
	const ledgerUse = (owner: typeof busyOwner) => {
		const hitsBefore = ledgerBusy.hits;
		const opened = owner.getDecisionLedger() !== undefined;
		return { opened, failure: owner.getDecisionLedgerFailure(), busyOpens: ledgerBusy.hits - hitsBefore };
	};
	const handlesWhileBusy = world.guard.openSqliteHandles();
	expect(
		ledgerUse(permanentOwner),
		"the permanently failed ledger is not opened again while the database is busy",
	).toEqual({ opened: false, failure: PERMANENT_LEDGER_FAILURE, busyOpens: 0 });
	expect(
		[ledgerUse(busyOwner), ledgerUse(busyOwner)],
		"each use of the ledger while the database is busy retries the open",
	).toEqual([
		{ opened: false, failure: "database is locked", busyOpens: 1 },
		{ opened: false, failure: "database is locked", busyOpens: 1 },
	]);
	expect(world.guard.openSqliteHandles(), "no busy open leaves a handle").toEqual(handlesWhileBusy);
	ledgerBusy.clear();
	expect(
		{ ...ledgerUse(busyOwner), handlesAdded: world.guard.openSqliteHandles().length - handlesWhileBusy.length },
		"the first use after the database clears opens the ledger",
	).toEqual({ opened: true, failure: undefined, busyOpens: 0, handlesAdded: 1 });
	world.faultMatrix.witness("R48s", { control: false });
	expect(
		ledgerUse(permanentOwner),
		"the permanently failed ledger stays unavailable for its session after the database clears",
	).toEqual({ opened: false, failure: PERMANENT_LEDGER_FAILURE, busyOpens: 0 });
	world.faultMatrix.witness("R48s", { control: true });
	expect(
		[await world.disposeSessionInBody(permanentOwner), await world.disposeSessionInBody(busyOwner)],
		"both ledger owners dispose cleanly",
	).toEqual([undefined, undefined]);
}
