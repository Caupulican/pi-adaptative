import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@caupulican/pi-ai";
import { AssistantMessageEventStream, createEmptyUsage } from "@caupulican/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PromptOptions } from "../src/core/agent-session-contracts.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRouterController } from "../src/core/model-router-controller.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { Agent } from "../src/kernel/agent.ts";
import { ownerInputIdOf } from "../src/kernel/owner-input-stamp.ts";
import {
	captureSessionAppendIdentity,
	captureSessionAppendWriteIdentity,
	type SessionAppendReceipt,
	SessionAppendUncertainError,
} from "../src/kernel/session/session-append-receipt.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import type { AgentMessage } from "../src/kernel/types.ts";
import { QueuedMessageController, type QueuedMessageHost } from "../src/modes/interactive/queued-message-controller.ts";

// Exercise the synchronous custody contract with an explicit tool consumer. Ordinary
// prompts go straight to foreground recovery and cannot select a script from owner text.
async function runToolkitHit(
	deps: { agent: Agent; persistMessage(message: Message): void },
	script: string,
	messages: readonly AgentMessage[],
	signal?: AbortSignal,
	onDispatched?: () => void,
) {
	const tool = deps.agent.state.tools.find((candidate) => candidate.name === "run_toolkit_script");
	if (!tool) return;
	for (const message of messages) {
		if (message.role !== "user") continue;
		deps.agent.appendMessage(message);
		deps.persistMessage(message);
	}
	onDispatched?.();
	await tool.execute("synthetic-toolkit", { script }, signal);
}

function createQueuedHost(
	promptImpl: (
		text: string,
		options: PromptOptions | undefined,
		controls: { setPendingMessageCount(count: number): void },
	) => Promise<void>,
) {
	let editorText = "";
	let pendingMessageCount = 0;
	const callOrder: string[] = [];
	const statuses: string[] = [];
	const errors: string[] = [];
	const promptCalls: Array<{ text: string; options: PromptOptions | undefined }> = [];

	const host = {
		session: {
			isCompacting: false,
			get pendingMessageCount() {
				return pendingMessageCount;
			},
			takeQueuedMessages: () => ({
				steering: [{ text: "steer me", pasted: [] }],
				followUp: [],
			}),
			abort: vi.fn(async () => {
				callOrder.push("abort");
			}),
			waitForForegroundIdle: vi.fn(async () => {
				callOrder.push("waitForForegroundIdle");
			}),
			prompt: vi.fn(async (text: string, options?: PromptOptions) => {
				callOrder.push("prompt");
				promptCalls.push({ text, options });
				await promptImpl(text, options, {
					setPendingMessageCount: (count) => {
						pendingMessageCount = count;
					},
				});
			}),
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
			getQueuedExtensionCommands: () => [],
		},
		ui: { requestRender: vi.fn() },
		editor: {
			getText: () => editorText,
			getExpandedText: () => editorText,
			getPastedRanges: () => [],
			setText: (next: string) => {
				editorText = next;
			},
		},
		chatContainer: { clear: vi.fn(), addChild: vi.fn() },
		pendingMessagesContainer: { clear: vi.fn(), addChild: vi.fn() },
		activityLane: { announce: vi.fn(), wait: vi.fn(), remove: vi.fn() },
		extensionRunner: undefined,
		clipboardQueue: { pending: [] },
		clipboardImageStore: undefined,
		pendingBashComponents: [],
		compactionQueuedMessages: [],
		showStatus: (message: string) => {
			statuses.push(message);
		},
		showError: (message: string) => {
			errors.push(message);
		},
		refreshAutonomyFooterStatus: vi.fn(),
		getAppKeyDisplay: () => "alt+x",
	} as unknown as QueuedMessageHost;

	return {
		controller: new QueuedMessageController(host),
		host,
		callOrder,
		promptCalls,
		statuses,
		errors,
		getEditorText: () => editorText,
	};
}

describe("QueuedMessageController.sendQueuedMessagesNow & live-consumer steer dispatch", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("restores pasted ranges once when notification fails after a nondispatched send", async () => {
		const { controller, host } = createQueuedHost(async () => {});
		host.editor.getExpandedText = () => "draft";
		host.editor.getPastedRanges = () => [{ start: 0, end: 5 }];
		const set = vi.spyOn(host.editor, "setText");
		host.showStatus = () => {
			throw new Error("notification failed");
		};
		await controller.sendQueuedMessagesNow();
		expect(set).toHaveBeenCalledExactlyOnceWith("steer me\n\ndraft", [{ start: 10, end: 15 }]);
	});

	it("passes streamingBehavior: 'steer' and skips editor restore when onDispatched fires", async () => {
		const fixture = createQueuedHost(async (_text, options) => {
			await Promise.resolve();
			options?.preflightResult?.(true);
			options?.onDispatched?.();
		});

		await fixture.controller.sendQueuedMessagesNow();

		expect(fixture.host.session.abort).toHaveBeenCalledWith("send now", { ordinaryWork: "transfer" });
		expect(fixture.callOrder).toEqual(["abort", "waitForForegroundIdle", "prompt"]);
		expect(fixture.promptCalls).toHaveLength(1);
		expect(fixture.promptCalls[0]?.text).toBe("steer me");
		expect(fixture.promptCalls[0]?.options?.streamingBehavior).toBe("steer");
		expect(fixture.promptCalls[0]?.options?.processSlashCommands).toBe(false);
		expect(fixture.promptCalls[0]?.options?.withdrawUndispatchedEcho).toBe(true);
		expect(fixture.getEditorText()).toBe("");
		expect(fixture.statuses).toEqual([]);
		expect(fixture.errors).toEqual([]);
	});

	it("restores queued messages when prompt resolves without dispatching and was not withdrawn or held", async () => {
		const fixture = createQueuedHost(async (_text, options) => {
			options?.preflightResult?.(false, { state: "cancelled", reason: "interrupted before run" });
		});

		await fixture.controller.sendQueuedMessagesNow();

		expect(fixture.getEditorText()).toContain("steer me");
		expect(fixture.statuses).toHaveLength(1);
		expect(fixture.errors).toEqual([]);
	});

	it.each(["withdrawn", "held"] as const)(
		"does not duplicate queued entries into editor when preflight ends %s",
		async (state) => {
			const fixture = createQueuedHost(async (_text, options) => {
				options?.preflightResult?.(false, { state, reason: `ended ${state}` });
			});

			await fixture.controller.sendQueuedMessagesNow();

			expect(fixture.getEditorText()).toBe("");
			expect(fixture.statuses).toEqual([]);
			expect(fixture.errors).toEqual([]);
		},
	);

	it.each(["withdrawn", "held"] as const)(
		"skips editor restore when onEnded reports %s after early preflightResult(true) (resolved or rejected)",
		async (state) => {
			const resolved = createQueuedHost(async (_text, options) => {
				options?.preflightResult?.(true);
				options?.onEnded?.({ state, reason: `ended ${state}` });
			});

			await resolved.controller.sendQueuedMessagesNow();

			expect(resolved.getEditorText()).toBe("");
			expect(resolved.statuses).toEqual([]);
			expect(resolved.errors).toEqual([]);

			const rejected = createQueuedHost(async (_text, options) => {
				options?.preflightResult?.(true);
				options?.onEnded?.({ state, reason: `ended ${state}` });
				throw new Error(`prompt failed after ${state}`);
			});

			await rejected.controller.sendQueuedMessagesNow();

			expect(rejected.getEditorText()).toBe("");
			expect(rejected.statuses).toEqual([]);
			expect(rejected.errors).toEqual([`prompt failed after ${state}`]);
		},
	);

	it("restores queued input accurately when send-now fails/refuses even if pendingMessageCount grew concurrently", async () => {
		const refused = createQueuedHost(async (_text, options, controls) => {
			controls.setPendingMessageCount(2);
			options?.preflightResult?.(true);
			options?.onEnded?.({ state: "refused", reason: "rejected" });
		});

		await refused.controller.sendQueuedMessagesNow();

		expect(refused.getEditorText()).toContain("steer me");
		expect(refused.statuses).toHaveLength(1);
		expect(refused.errors).toEqual([]);

		const rejected = createQueuedHost(async (_text, options, controls) => {
			controls.setPendingMessageCount(3);
			options?.onEnded?.({ state: "cancelled", reason: "aborted" });
			throw new Error("concurrent queue failure");
		});

		await rejected.controller.sendQueuedMessagesNow();

		expect(rejected.getEditorText()).toContain("steer me");
		expect(rejected.errors).toHaveLength(1);
	});

	it("does not invoke onDispatched when before_agent_start removes run_toolkit_script, and Send Now restores draft", async () => {
		const persisted: unknown[] = [];
		const execute = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "ran" }],
			details: { exitCode: 0 },
		}));
		const tools = [{ name: "run_toolkit_script", execute }];
		const mockAgent = {
			state: { tools, messages: [] as unknown[] },
			appendMessage: vi.fn((message: unknown) => {
				mockAgent.state.messages.push(message);
			}),
		};
		const toolkitDeps = {
			agent: mockAgent as never,
			persistMessage: (message: unknown) => {
				persisted.push(message);
			},
		};

		const fixture = createQueuedHost(async (text, options) => {
			options?.preflightResult?.(true);
			// Simulate before_agent_start removing run_toolkit_script before toolkit execution.
			tools.length = 0;
			await runToolkitHit(
				toolkitDeps,
				"deploy",
				[{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }],
				undefined,
				options?.onDispatched,
			);
			options?.onEnded?.({ state: "cancelled", reason: "toolkit tool removed" });
		});

		await fixture.controller.sendQueuedMessagesNow();

		expect(execute).not.toHaveBeenCalled();
		expect(persisted).toHaveLength(0);
		expect(fixture.getEditorText()).toContain("steer me");
		expect(fixture.statuses).toHaveLength(1);
		expect(fixture.errors).toEqual([]);

		// Pre-persistence failure inside runToolkitHit must NOT invoke onDispatched, so Send Now restores the draft.
		const failingDeps = {
			agent: {
				state: { tools: [{ name: "run_toolkit_script", execute }], messages: [] as unknown[] },
				appendMessage: vi.fn(),
			} as never,
			persistMessage: () => {
				throw new Error("disk full before persistence");
			},
		};
		const failFixture = createQueuedHost(async (text, options) => {
			options?.preflightResult?.(true);
			await runToolkitHit(
				failingDeps,
				"deploy",
				[{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }],
				undefined,
				options?.onDispatched,
			);
		});

		await failFixture.controller.sendQueuedMessagesNow();

		expect(failFixture.getEditorText()).toContain("steer me");
		expect(failFixture.errors).toEqual(["Send now failed: disk full before persistence"]);
	});

	it("invokes onDispatched without AgentBusyError when admitting a steer while a live consumer streams", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-send-now-steer-"));
		const agentDir = join(root, "agent");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline fixture");
			}),
		);
		const authStorage = AuthStorage.inMemory({
			openai: { type: "api_key", key: "synthetic" },
		});
		const modelRegistry = ModelRegistry.create(authStorage, join(root, "models.json"));
		const model = modelRegistry.find("openai", "gpt-4.1");
		if (!model) throw new Error("Missing fixture model");
		const settingsManager = SettingsManager.inMemory({
			memorySystem: "okf",
			contextPolicy: { memory: { enabled: false, includeInPrompt: false } },
			autoLearn: { enabled: false },
			proactivity: { enabled: false },
			systemOne: { enabled: false },
			modelCapability: { mode: "off" },
			modelRouter: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			installMissingPackages: false,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			settingsManager,
			resourceLoader,
			authStorage,
			modelRegistry,
			model,
			pinnedModel: true,
			isExplicitModel: true,
			systemOneEnabled: false,
			noTools: "all",
			tools: [],
		});

		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let turnCount = 0;
		session.agent.streamFn = (usedModel) => {
			turnCount++;
			const currentTurn = turnCount;
			const message = {
				role: "assistant" as const,
				api: usedModel.api,
				provider: usedModel.provider,
				model: usedModel.id,
				content: [{ type: "text" as const, text: `reply-${currentTurn}` }],
				stopReason: "stop" as const,
				usage: createEmptyUsage(),
				timestamp: Date.now(),
			};
			const stream = new AssistantMessageEventStream();
			queueMicrotask(async () => {
				stream.push({ type: "start", partial: message });
				if (currentTurn === 1) {
					firstStarted.resolve();
					await releaseFirst.promise;
				}
				stream.push({ type: "done", reason: "stop", message });
				stream.end();
			});
			return stream;
		};

		try {
			await session.initializeMemory();
			const firstTurn = session.prompt("first turn");
			await firstStarted.promise;

			let steerDispatched = false;
			await session.prompt("steer while live", {
				streamingBehavior: "steer",
				processSlashCommands: false,
				onDispatched: () => {
					steerDispatched = true;
				},
			});
			expect(steerDispatched).toBe(true);

			releaseFirst.resolve();
			await firstTurn;
			await session.waitForForegroundIdle();
			expect(turnCount).toBe(2);
		} finally {
			releaseFirst.resolve();
			await session.abort("fixture teardown", { ordinaryWork: "preserve" });
			await session.disposeAndWait();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("drives synchronous and ordinary consumers through Send Now custody (pre-commit restore, committed/uncertain no-restore, single-shot onDispatched)", async () => {
		// Unit custody check for onUncertain callback on QueuedMessageController:
		const uncertainFixture = createQueuedHost(async (_text, options) => {
			options?.onUncertain?.();
			throw new Error("Session write outcome is unknown");
		});
		await uncertainFixture.controller.sendQueuedMessagesNow();
		expect(uncertainFixture.getEditorText()).toBe("");
		expect(uncertainFixture.errors).toEqual(["Session write outcome is unknown"]);

		// Both consumers use the production lease, owner stamp and foreground append receipts.
		const root = mkdtempSync(join(tmpdir(), "pi-send-now-custody-"));
		const agentDir = join(root, "agent");
		const authStorage = AuthStorage.inMemory({
			openai: { type: "api_key", key: "synthetic" },
		});
		const modelRegistry = ModelRegistry.create(authStorage, join(root, "models.json"));
		const model = modelRegistry.find("openai", "gpt-4.1");
		if (!model) throw new Error("Missing fixture model");
		const settingsManager = SettingsManager.inMemory({
			memorySystem: "okf",
			contextPolicy: { memory: { enabled: false, includeInPrompt: false } },
			autoLearn: { enabled: false },
			proactivity: { enabled: false },
			systemOne: { enabled: false },
			modelCapability: { mode: "off" },
			modelRouter: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			installMissingPackages: false,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		const executeToolkit = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "toolkit ok" }],
			details: { exitCode: 0 },
		}));
		const sessionManager = SessionManager.create(root, ownerSessionStorageRoots(agentDir));
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			sessionManager,
			settingsManager,
			resourceLoader,
			authStorage,
			modelRegistry,
			model,
			pinnedModel: true,
			isExplicitModel: true,
			systemOneEnabled: false,
			tools: [],
			customTools: [
				{
					name: "run_toolkit_script",
					label: "run_toolkit_script",
					description: "Run toolkit script",
					parameters: {} as never,
					execute: executeToolkit,
				},
			],
		});
		session.setActiveToolsByName(["run_toolkit_script"]);
		let appendMode:
			| "pre_commit_error"
			| "pre_commit_ordinary"
			| "ordinary_happy"
			| "ordinary_committed_error"
			| "ordinary_uncertain"
			| "committed_error"
			| "uncertain"
			| "happy" = "pre_commit_error";
		const router = vi.spyOn(ModelRouterController.prototype, "runRoutedTurn");
		const recovery = session["_foregroundRecovery"];
		const ordinary = recovery.runAgentPrompt.bind(recovery);
		const consumer = vi.spyOn(recovery, "runAgentPrompt").mockImplementation(async (...args) => {
			if (appendMode.includes("ordinary")) return ordinary(...args);
			const [messages, , signal, onDispatched] = args;
			try {
				await runToolkitHit(
					{
						agent: session.agent,
						persistMessage: (message) => session["_foregroundLifecycle"].appendMessage(message),
					},
					"deploy",
					Array.isArray(messages) ? messages : [messages],
					signal,
					onDispatched,
				);
			} finally {
				session["_reflection"].ownerEvidence.endOwnerTurn();
			}
		});
		type AppendArgs = Parameters<SessionManager["appendMessageBatchWithReceipt"]>;
		const appendWithOutcome = <T extends string[] | Promise<string[]>>(
			[args, finish]: AppendArgs,
			append: (...args: AppendArgs) => T,
		) => {
			const [entries, , attempt] = args;
			if (!entries.some((entry) => entry.kind === "message" && entry.message.role === "user"))
				return append(args, finish);
			if (appendMode === "pre_commit_error") throw new Error("disk full before commit");
			if (appendMode === "pre_commit_ordinary") throw new Error("ordinary pre-commit failure");
			if (appendMode === "uncertain" || appendMode === "ordinary_uncertain") {
				const identity = captureSessionAppendIdentity(
					sessionManager.getSessionId(),
					sessionManager.getSessionFile(),
					entries.map((entry, idx) => {
						const ownerInputId = entry.kind === "message" ? ownerInputIdOf(entry.message) : undefined;
						return {
							type: entry.kind === "message" ? "message" : "custom_message",
							id: `uncertain-${idx}`,
							parentId: sessionManager.getLeafId(),
							timestamp: new Date().toISOString(),
							...(ownerInputId !== undefined ? { ownerInputId } : {}),
							...(entry.kind === "message" ? { message: entry.message } : {}),
						} as never;
					}),
					entries.map((entry) => entry.message),
					attempt,
				);
				return finish({
					error: new SessionAppendUncertainError(
						captureSessionAppendWriteIdentity(
							identity,
							entries.map(() => "{}"),
						),
						new Error("uncertain fsync"),
					),
				});
			}
			if (appendMode === "committed_error" || appendMode === "ordinary_committed_error")
				return append(args, () => finish({ error: new Error("post-commit observer failure") }));
			return append(args, finish);
		};
		const originalAppend = sessionManager.appendMessageBatchWithReceipt.bind(sessionManager);
		const appendSpy = vi
			.spyOn(sessionManager, "appendMessageBatchWithReceipt")
			.mockImplementation((args, finish) => appendWithOutcome([args, finish], originalAppend));
		const originalAppendAwaitable = sessionManager.appendMessageBatchAwaitable.bind(sessionManager);
		const appendAwaitableSpy = vi
			.spyOn(sessionManager, "appendMessageBatchAwaitable")
			.mockImplementation(async (args, finish, beforeAdmit) =>
				appendWithOutcome([args, finish], (batch, done) => originalAppendAwaitable(batch, done, beforeAdmit)),
			);

		const capturedContexts: string[] = [];
		session.agent.streamFn = (usedModel, context) => {
			if (appendMode !== "ordinary_happy") {
				throw new Error("streamFn should not be called before user persistence");
			}
			capturedContexts.push(JSON.stringify(context.messages));
			const message = {
				role: "assistant" as const,
				api: usedModel.api,
				provider: usedModel.provider,
				model: usedModel.id,
				content: [{ type: "text" as const, text: "ordinary ok" }],
				stopReason: "stop" as const,
				usage: createEmptyUsage(),
				timestamp: Date.now(),
			};
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
				stream.end();
			});
			return stream;
		};
		try {
			await session.initializeMemory();
			const runSendNow = async () => {
				let editorText = "";
				let dispatchCount = 0;
				const errors: string[] = [];
				const host = {
					session: {
						isCompacting: false,
						get pendingMessageCount() {
							return session.pendingMessageCount;
						},
						takeQueuedMessages: () => ({ steering: [{ text: "steer me", pasted: [] }], followUp: [] }),
						abort: session.abort.bind(session),
						waitForForegroundIdle: session.waitForForegroundIdle.bind(session),
						prompt: (text: string, options?: PromptOptions) =>
							session.prompt(text, {
								...options,
								onDispatched: () => {
									dispatchCount += 1;
									options?.onDispatched?.();
								},
							}),
					},
					ui: {
						getEditorText: () => editorText,
						setEditorText: (value: string) => {
							editorText = value;
						},
						setWorkingMessage: () => {},
						requestRender: () => {},
					},
					compactionQueuedMessages: [],
					showStatus: () => {},
					showError: (message: string) => errors.push(message),
					refreshAutonomyFooterStatus: () => {},
					setPendingMessagesDisplay: () => {},
				} as unknown as QueuedMessageHost;
				await new QueuedMessageController(host).sendQueuedMessagesNow();
				return { editorText, dispatchCount, errors };
			};

			appendMode = "pre_commit_error";
			const preCommit = await runSendNow();
			expect(preCommit.editorText).toContain("steer me");
			expect(preCommit.dispatchCount).toBe(0);

			appendMode = "pre_commit_ordinary";
			const preCommitOrdinary = await runSendNow();
			expect(preCommitOrdinary.editorText).toContain("steer me");
			expect(preCommitOrdinary.dispatchCount).toBe(0);
			expect(session.agent.state.errorMessage).toContain("ordinary pre-commit failure");
			expect(JSON.stringify(session.agent.state.messages)).not.toContain("steer me");

			appendMode = "ordinary_happy";
			const events = vi.spyOn(ExtensionRunner.prototype, "emit");
			try {
				await session.prompt("after failure", { processSlashCommands: false });
				expect(events.mock.calls.filter(([event]) => event.type === "agent_settled")).toHaveLength(1);
			} finally {
				events.mockRestore();
			}
			await session.waitForForegroundIdle();
			expect(router).not.toHaveBeenCalled();
			expect(capturedContexts).toHaveLength(1);
			expect(capturedContexts[0]).toContain("after failure");
			expect(capturedContexts[0]).not.toContain("steer me");

			appendMode = "committed_error";
			const committedErr = await runSendNow();
			expect(committedErr.editorText).toBe("");
			expect(committedErr.dispatchCount).toBe(1);

			appendMode = "uncertain";
			const uncertainErr = await runSendNow();
			expect(uncertainErr.editorText).toBe("");
			expect(uncertainErr.dispatchCount).toBe(0);

			appendMode = "happy";
			const happy = await runSendNow();
			expect(happy.editorText).toBe("");
			expect(happy.dispatchCount).toBe(1);
			expect(executeToolkit).toHaveBeenCalledTimes(1);

			appendMode = "ordinary_happy";
			const delivered = await runSendNow();
			expect(delivered.editorText).toBe("");
			expect(delivered.dispatchCount).toBe(1);
			expect(capturedContexts).toHaveLength(2);

			appendMode = "ordinary_committed_error";
			const committed = await runSendNow();
			expect(committed.editorText).toBe("");
			expect(committed.dispatchCount).toBe(1);

			appendMode = "ordinary_uncertain";
			const uncertain = await runSendNow();
			expect(uncertain.editorText).toBe("");
			expect(uncertain.dispatchCount).toBe(0);
			expect(capturedContexts).toHaveLength(2);
			expect(executeToolkit).toHaveBeenCalledTimes(1);
			expect(router).not.toHaveBeenCalled();
		} finally {
			consumer.mockRestore();
			router.mockRestore();
			appendSpy.mockRestore();
			appendAwaitableSpy.mockRestore();
			await session.disposeAndWait();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns _awaitingPersistence Send Now steer to visible held state on pre-commit append failure while preserving committed/uncertain semantics", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-send-now-awaiting-"));
		const agentDir = join(root, "agent");
		const authStorage = AuthStorage.inMemory({
			openai: { type: "api_key", key: "synthetic" },
		});
		const modelRegistry = ModelRegistry.create(authStorage, join(root, "models.json"));
		const model = modelRegistry.find("openai", "gpt-4.1");
		if (!model) throw new Error("Missing fixture model");
		const settingsManager = SettingsManager.inMemory({
			memorySystem: "okf",
			contextPolicy: { memory: { enabled: false, includeInPrompt: false } },
			autoLearn: { enabled: false },
			proactivity: { enabled: false },
			systemOne: { enabled: false },
			modelCapability: { mode: "off" },
			modelRouter: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			installMissingPackages: false,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		const sessionManager = SessionManager.create(root, ownerSessionStorageRoots(agentDir));
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			sessionManager,
			settingsManager,
			resourceLoader,
			authStorage,
			modelRegistry,
			model,
			pinnedModel: true,
			isExplicitModel: true,
			systemOneEnabled: false,
			noTools: "all",
			tools: [],
		});

		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let turnCount = 0;
		session.agent.streamFn = (usedModel) => {
			turnCount += 1;
			const currentTurn = turnCount;
			const message = {
				role: "assistant" as const,
				api: usedModel.api,
				provider: usedModel.provider,
				model: usedModel.id,
				content: [{ type: "text" as const, text: `reply-${currentTurn}` }],
				stopReason: "stop" as const,
				usage: createEmptyUsage(),
				timestamp: Date.now(),
			};
			const stream = new AssistantMessageEventStream();
			queueMicrotask(async () => {
				stream.push({ type: "start", partial: message });
				if (currentTurn === 1) {
					firstStarted.resolve();
					await releaseFirst.promise;
				}
				stream.push({ type: "done", reason: "stop", message });
				stream.end();
			});
			return stream;
		};

		let steerFailMode: "pre_commit" | "committed_error" | "uncertain" = "pre_commit";
		let trackRetractionEvents = false;
		const retractionEvents: string[] = [];
		let retractionSnapshot: string[] | undefined;
		const unsubRetractionEvents = session.subscribe((event) => {
			if (!trackRetractionEvents) return;
			if (event.type === "user_message_withdrawn" || event.type === "queue_update") {
				retractionEvents.push(event.type);
				if (event.type === "user_message_withdrawn" && retractionSnapshot === undefined) {
					queueMicrotask(() => {
						retractionSnapshot = [...retractionEvents];
					});
				}
			}
		});
		const originalAppendAwaitable = sessionManager.appendMessageBatchAwaitable.bind(sessionManager);
		const appendAwaitableSpy = vi
			.spyOn(sessionManager, "appendMessageBatchAwaitable")
			.mockImplementation(async (args, finish, beforeAdmit) => {
				const [entries, onReceipt, attempt] = args;
				const isSteeredUser = entries.some(
					(entry) =>
						entry.kind === "message" &&
						entry.message.role === "user" &&
						JSON.stringify(entry.message.content).includes("steer me awaiting"),
				);
				if (isSteeredUser) {
					if (steerFailMode === "pre_commit") {
						trackRetractionEvents = true;
						throw new Error("steer pre-commit append failure");
					}
					if (steerFailMode === "uncertain") {
						const identity = captureSessionAppendIdentity(
							sessionManager.getSessionId(),
							sessionManager.getSessionFile(),
							entries.map((entry, idx) => {
								const ownerInputId = entry.kind === "message" ? ownerInputIdOf(entry.message) : undefined;
								return {
									type: entry.kind === "message" ? "message" : "custom_message",
									id: `uncertain-steer-${idx}`,
									parentId: sessionManager.getLeafId(),
									timestamp: new Date().toISOString(),
									...(ownerInputId !== undefined ? { ownerInputId } : {}),
									...(entry.kind === "message" ? { message: entry.message } : {}),
								} as never;
							}),
							entries.map((entry) => entry.message),
							attempt,
						);
						return finish({
							error: new SessionAppendUncertainError(
								captureSessionAppendWriteIdentity(
									identity,
									entries.map(() => "{}"),
								),
								new Error("steer uncertain fsync"),
							),
						});
					}
					return await originalAppendAwaitable(
						[
							entries,
							(receipt: SessionAppendReceipt) => {
								onReceipt?.(receipt);
							},
							attempt,
						],
						() => finish({ error: new Error("steer committed observer error") }),
						beforeAdmit,
					);
				}
				return await originalAppendAwaitable(args, finish, beforeAdmit);
			});

		try {
			await session.initializeMemory();
			// 1. Pre-commit failure while dequeued into _awaitingPersistence: retracts from agent.state.messages and moves to held.
			const turn1 = session.prompt("turn 1");
			await firstStarted.promise;
			await session.prompt("steer me awaiting", {
				streamingBehavior: "steer",
				processSlashCommands: false,
				withdrawUndispatchedEcho: true,
			});
			steerFailMode = "pre_commit";
			releaseFirst.resolve();
			await turn1;
			await session.waitForForegroundIdle();
			unsubRetractionEvents();
			expect(retractionSnapshot).toEqual(["user_message_withdrawn", "queue_update"]);
			expect(retractionEvents.filter((type) => type === "user_message_withdrawn")).toEqual([
				"user_message_withdrawn",
			]);
			expect(JSON.stringify(session.agent.state.messages)).not.toContain("steer me awaiting");
			expect(session.pendingMessageCount).toBe(1);
			expect(session.deliverablePendingMessageCount).toBe(0);
			const held = session.takeQueuedMessages();
			expect(held.steering.map((item) => item.text)).toContain("steer me awaiting");

			// 2. SessionAppendCommittedError preserves receipt semantics (delivered, NOT held back in queue).
			const turn2Started = Promise.withResolvers<void>();
			const releaseTurn2 = Promise.withResolvers<void>();
			turnCount = 0;
			session.agent.streamFn = (usedModel) => {
				turnCount += 1;
				const currentTurn = turnCount;
				const message = {
					role: "assistant" as const,
					api: usedModel.api,
					provider: usedModel.provider,
					model: usedModel.id,
					content: [{ type: "text" as const, text: `reply2-${currentTurn}` }],
					stopReason: "stop" as const,
					usage: createEmptyUsage(),
					timestamp: Date.now(),
				};
				const stream = new AssistantMessageEventStream();
				queueMicrotask(async () => {
					stream.push({ type: "start", partial: message });
					if (currentTurn === 1) {
						turn2Started.resolve();
						await releaseTurn2.promise;
					}
					stream.push({ type: "done", reason: "stop", message });
					stream.end();
				});
				return stream;
			};
			const turn2 = session.prompt("turn 2");
			await turn2Started.promise;
			await session.prompt("steer me awaiting committed", {
				streamingBehavior: "steer",
				processSlashCommands: false,
			});
			steerFailMode = "committed_error";
			releaseTurn2.resolve();
			await turn2;
			await session.waitForForegroundIdle();
			expect(session.takeQueuedMessages().steering).toEqual([]);

			// 3. SessionAppendUncertainError keeps uncertain receipt semantics (NOT retracted or returned to takeQueuedMessages).
			const turn3Started = Promise.withResolvers<void>();
			const releaseTurn3 = Promise.withResolvers<void>();
			turnCount = 0;
			session.agent.streamFn = (usedModel) => {
				turnCount += 1;
				const currentTurn = turnCount;
				const message = {
					role: "assistant" as const,
					api: usedModel.api,
					provider: usedModel.provider,
					model: usedModel.id,
					content: [{ type: "text" as const, text: `reply3-${currentTurn}` }],
					stopReason: "stop" as const,
					usage: createEmptyUsage(),
					timestamp: Date.now(),
				};
				const stream = new AssistantMessageEventStream();
				queueMicrotask(async () => {
					stream.push({ type: "start", partial: message });
					if (currentTurn === 1) {
						turn3Started.resolve();
						await releaseTurn3.promise;
					}
					stream.push({ type: "done", reason: "stop", message });
					stream.end();
				});
				return stream;
			};
			const turn3 = session.prompt("turn 3");
			await turn3Started.promise;
			await session.prompt("steer me awaiting uncertain", {
				streamingBehavior: "steer",
				processSlashCommands: false,
			});
			steerFailMode = "uncertain";
			releaseTurn3.resolve();
			await turn3;
			await session.waitForForegroundIdle();
			expect(JSON.stringify(session.agent.state.messages)).toContain("steer me awaiting uncertain");
			expect(session.takeQueuedMessages().steering).toEqual([]);
		} finally {
			releaseFirst.resolve();
			appendAwaitableSpy.mockRestore();
			await session.abort("fixture teardown", { ordinaryWork: "preserve" });
			await session.disposeAndWait();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
