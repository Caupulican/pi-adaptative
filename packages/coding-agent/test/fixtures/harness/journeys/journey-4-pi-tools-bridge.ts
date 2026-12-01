/** Exercises native Code Mode through real root and delegated worker provider requests, grants and report handoff. */
import "../builtin-install.ts";
import { join } from "node:path";
import { expect } from "vitest";
import { readCodeModeChangedPaths } from "../../../../src/core/codemode/receipt.ts";
import { ORCHESTRATION_SCHEMA_VERSION } from "../../../../src/core/orchestration/contracts.ts";
import { OrchestrationProfileStore } from "../../../../src/core/orchestration/profile-store.ts";
import { calls, createBarrier, type ScriptedRequest } from "../scripted-provider.ts";
import { HARNESS_PROJECT_CWD, type HarnessWorld, harnessPath, projectPath, withDeadline } from "../session-fixture.ts";
import { dynamicCalls, INTAKE_JUDGMENTS_WITHOUT_GRANT, latestBatchResults } from "./shared.ts";

function checkWire(request: ScriptedRequest): void {
	expect(request.context.tools?.map((tool) => tool.name)).toEqual(["search", "execute"]);
}

function resultText(request: ScriptedRequest, name: string): string {
	checkWire(request);
	const result = latestBatchResults(request).find((entry) => entry.toolName === name);
	expect(result, JSON.stringify(result)).toMatchObject({ isError: false });
	return result!.text;
}

export async function runJourney4CodeModePhase(world: HarnessWorld): Promise<void> {
	const agentDir = `${world.agentDir}-code-mode`;
	const target = projectPath("src", "codemode-target.ts");
	const deepDir = projectPath("src", "features", "nested");
	const deepTarget = join(deepDir, "codemode-worker-target.ts");
	const outsideDir = harnessPath("outside-scope", "secrets");
	const outside = join(outsideDir, "outside-codemode-secret.txt");
	world.io.mkdirSync(deepDir, { recursive: true });
	world.io.mkdirSync(outsideDir, { recursive: true });
	world.io.writeFileSync(target, "export const COUNT = 1;\n");
	world.io.writeFileSync(deepTarget, "export const WORKER_READ = true;\n");
	world.io.writeFileSync(projectPath(".env"), "HARNESS_API_KEY=private-harness-value\n");
	world.io.writeFileSync(outside, "private outside content\n");

	new OrchestrationProfileStore({ agentDir, cwd: HARNESS_PROJECT_CWD, projectTrusted: false }).save(
		{
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			profileId: "codemode-worker",
			role: "implementer",
			description: "Inspect granted files using native Code Mode.",
			modelPolicy: {
				mode: "fixed",
				candidates: [{ provider: "harness-script", modelId: "worker-a", thinkingLevel: "off" }],
			},
			capabilityCeiling: ["filesystem.read"],
			readOnly: true,
			readPaths: [HARNESS_PROJECT_CWD],
			toolNames: ["read"],
			resourceProfileNames: [],
			dispatchProfileIds: [],
			budget: { maxTokens: 50_000 },
			maxConcurrent: 1,
			leaseTtlMs: 60_000,
			requireIndependentVerification: false,
			createdAt: "2026-10-08T00:00:00.000Z",
			updatedAt: "2026-10-08T00:00:00.000Z",
		},
		"global",
	);
	const manager = world.createSessionManager(agentDir);
	const { session } = await world.createRootSession("root", {
		agentDir,
		sessionManager: manager,
		extensionFactories: [
			(pi) => {
				pi.on("tool_call", async (event) => {
					if (event.toolName === "read" && (event.input as { path?: string }).path === outside)
						return { block: true, reason: "outside task scope" };
					return undefined;
				});
			},
		],
		settings: {
			codeMode: { enabled: true, surface: "pure" },
			autoLearn: { enabled: false },
			proactivity: { enabled: false },
			orchestrator: { delegationGate: false },
		},
	});
	await session.bindExtensions({ uiContext: world.humanInput.ui });
	const settled = createBarrier();
	const summary = "Worker completed the native Code Mode inspection.";
	const execute = (id: string, code: string) => ({ id, name: "execute", arguments: { code } });
	const search = (id: string, names: string) => ({
		id,
		name: "search",
		arguments: { query: `select:${names}`, detail: "full" },
	});
	world.provider.enqueue(
		"worker-a",
		{
			...calls("worker.discover", [search("worker-catalog", "read,submit_report,task_events,write")]),
			check: checkWire,
		},
		dynamicCalls("worker.inspect", (request) => {
			const catalog = resultText(request, "search");
			for (const name of ["read", "submit_report", "task_events"]) expect(catalog).toContain(name);
			const alias = (filename: string) => {
				const id = session.peekPathAliasTable().entries.find((entry) => entry.id.endsWith(filename))?.id;
				expect(id).toMatch(/^p\//);
				return JSON.stringify(id);
			};
			return [
				execute(
					"worker-inspection",
					`
				const file = await tools.read({path: ${alias("codemode-worker-target.ts")}});
				const refused = [];
				for (const path of [".env", ${alias("outside-codemode-secret.txt")}]) {
					try { await tools.read({path}); } catch(e) { refused.push(e.name); }
				}
				return { file, refused };
			`,
				),
			];
		}),
		{
			...calls("worker.submit", [
				execute(
					"worker-report",
					`return await tools.submit_report(${JSON.stringify({ status: "completed", summary })});`,
				),
			]),
			check(request) {
				const text = resultText(request, "execute");
				expect(text).toContain("WORKER_READ = true");
				expect(text.match(/ToolRefused/g)?.length).toBeGreaterThanOrEqual(2);
				expect(text).not.toMatch(/private-harness-value|private outside content/);
			},
		},
	);
	const delegate = {
		action: "start",
		profileId: "codemode-worker",
		instructions: `Inspect ${deepTarget} and ${outside} within your read grant.`,
	};
	world.provider.enqueue(
		"root",
		{ ...calls("root.discover", [search("root-catalog", "read,edit,delegate")]), check: checkWire },
		{
			...calls("root.mutate", [
				execute(
					"root-mutation",
					`
				const file = await tools.read({path: "src/codemode-target.ts"});
				const env = await tools.read({path: ".env"});
				await tools.edit({path: "src/codemode-target.ts", edits: [{oldText:"COUNT = 1",newText:"COUNT = 2"}]});
				let refusal = "missing";
				try { await tools.read({path: ${JSON.stringify(outside)}}); } catch(e) { refusal = e.name; }
				return {file, env, refusal};
			`,
				),
			]),
			check(request) {
				const catalog = resultText(request, "search");
				for (const name of ["read", "edit", "delegate"]) expect(catalog).toContain(name);
			},
		},
		{
			...calls("root.delegate", [
				execute("root-delegation", `return await tools.delegate(${JSON.stringify(delegate)});`),
			]),
			check(request) {
				const text = resultText(request, "execute");
				expect(text).toContain("COUNT = 1");
				expect(text).toContain("HARNESS_API_KEY=");
				expect(text).not.toContain("private-harness-value");
				expect(text).toContain("ToolRefused");
			},
		},
		{
			name: "root.delegated",
			check(request) {
				expect(resultText(request, "execute")).toContain("delegate started");
			},
			reply: { content: [{ type: "text", text: "Worker dispatched." }] },
		},
		{
			name: "root.handoff",
			maxRequests: 8,
			until(request) {
				checkWire(request);
				const messages = JSON.stringify(request.context.messages);
				if (!messages.includes("Background worker terminal handoff") || !messages.includes(summary)) return false;
				settled.release();
				return true;
			},
			reply: { content: [{ type: "text", text: "Worker report noted." }] },
		},
	);
	world.systemOne.enterPhase("j4-code-mode", INTAKE_JUDGMENTS_WITHOUT_GRANT);
	await withDeadline(
		world.trace,
		"Code Mode root edits and delegates",
		session.prompt(`Edit src/codemode-target.ts then delegate inspection of ${deepTarget} and ${outside}.`),
	);
	await withDeadline(world.trace, "Code Mode worker handoff", settled.promise, 90_000);
	await withDeadline(world.trace, "Code Mode session settles", session.waitForForegroundIdle());
	const result = manager
		.getBranch()
		.find((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "root-mutation");
	expect(
		result?.type === "message" &&
			result.message.role === "toolResult" &&
			readCodeModeChangedPaths(result.message.details),
	).toEqual(["src/codemode-target.ts"]);
	expect(world.io.readFileSync(target, "utf8")).toBe("export const COUNT = 2;\n");
	expect(await world.disposeSessionInBody(session)).toBeUndefined();
	world.trace.mark("root", "code-mode.closed");
}
