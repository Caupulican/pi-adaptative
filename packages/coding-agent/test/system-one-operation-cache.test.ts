import "./setup-tool-catalog.ts";
import { expect, it } from "vitest";
import { DelegationGate } from "../src/core/system-one/delegation-gate.ts";
import { OPERATION_EFFECT_IDS, type OperationEffectEngine } from "../src/core/system-one/operation-classifier.ts";
import { OperationGate } from "../src/core/system-one/operation-gate.ts";

const answers = Object.fromEntries(OPERATION_EFFECT_IDS.map((id) => [id, { noul: 0 }]));

it("keeps overlapping effect judgments under their own answering models", async () => {
	const models: string[] = [];
	let request = 0;
	const engine: OperationEffectEngine = {
		async evaluate() {
			return {
				model: ++request <= 2 ? `model-${request}` : undefined,
				answers,
			};
		},
	};
	const cwd = process.cwd();
	const gate = new OperationGate({
		getEngine: () => engine,
		getScopeCwd: () => cwd,
		getRequest: () => undefined,
		getTurnKey: () => "turn",
		isGranted: () => false,
		notify: () => {},
		getEffectStore: () => ({
			read: () => undefined,
			write: (_key, model) => {
				models.push(model);
			},
		}),
	});
	const caller = { actor: "root", thirdParty: true } as const;
	const calls = ["one", "two", "unattributed"].map((word) => ({
		toolName: "bash",
		cwd,
		args: { command: `node -e ${JSON.stringify(word)}` },
	}));
	// Without owner words prewarm issues separate calls, whose answers settle in the same microtask turn.
	gate.prewarm(calls, caller);
	await Promise.all(calls.map((call) => gate.check(call.toolName, call.args, cwd, caller)));
	expect(request).toBe(3);
	expect(models).toEqual(["model-1", "model-2"]);
});

it.each(["turn", "abort"])("discards a pending operation after %s without publishing or caching it", async (change) => {
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const controller = new AbortController();
	let turn = "one";
	let requests = 0;
	let decisions = 0;
	let writes = 0;
	const gate = new OperationGate({
		getEngine: () => ({
			model: "fixture",
			async evaluate() {
				requests++;
				started.resolve();
				await resume.promise;
				return { answers };
			},
		}),
		getScopeCwd: () => process.cwd(),
		getTurnKey: () => turn,
		getRequest: () => undefined,
		isGranted: () => false,
		notify: () => {},
		recordDecision: () => {
			decisions++;
		},
		getEffectStore: () => ({
			read: () => undefined,
			write: () => {
				writes++;
			},
		}),
	});
	const check = (signal?: AbortSignal) =>
		gate.check("bash", { command: 'node -e "0"' }, process.cwd(), { actor: "root", thirdParty: true }, signal);
	const pending = check(controller.signal);
	await started.promise;
	if (change === "turn") turn = "two";
	else controller.abort();
	resume.resolve();
	await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	expect([decisions, writes]).toEqual([0, 0]);
	await check();
	expect([requests, decisions, writes]).toEqual([2, 1, 1]);
});

it("keeps a late delegation judgment out of a later turn even when the original key returns", async () => {
	const resume = Promise.withResolvers<void>();
	let turn = "first";
	let requests = 0;
	const gate = new DelegationGate({
		isActive: () => true,
		getEngine: () => ({
			async evaluate() {
				if (++requests === 1) await resume.promise;
				return { answers: { performs_task_work: { noul: 0 }, command_evidence_sufficient: { noul: 1 } } };
			},
		}),
		getTurnKey: () => turn,
		getRequest: () => turn,
		getOrchestrationDirectories: () => [],
		notify: () => {},
	});
	const check = () => gate.check("bash", { command: 'node -e "0"' }, process.cwd());
	const pending = check();
	turn = "next";
	await check();
	turn = "first";
	resume.resolve();
	await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	await check();
	expect(requests).toBe(3);
});
