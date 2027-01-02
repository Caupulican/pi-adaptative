import "./setup-tool-catalog.ts";
import { describe, expect, it } from "vitest";
import { SESSION_REPLACEMENT_MACHINE } from "../src/core/agent-session-runtime.ts";
import { compileExecutionCharter } from "../src/core/autonomy/execution-charter.ts";
import { COMPACTION_OPERATION_MACHINE } from "../src/core/compaction/compaction-operation.ts";
import { CacheCustody } from "../src/core/context/cache-custody.ts";
import { WORKER_OUTCOME_MACHINE } from "../src/core/delegation/worker-outcome-machine.ts";
import { POLICY_SURFACE_MACHINE } from "../src/core/extensions/lifecycle.ts";
import { FLEET_STOP_MACHINE } from "../src/core/fleet/fleet-admission-machine.ts";
import { FOREGROUND_SUBMISSION_MACHINE } from "../src/core/foreground-submission.ts";
import { HOST_TURN_CUSTOM_TYPES, hostTurnCustomType } from "../src/core/host-turn-reasoning.ts";
import { DEPLOY_BINDING_MACHINE } from "../src/core/objective-execution/release-delivery.ts";
import { PLAN_NODE_MACHINE } from "../src/core/plan/plan-node-machine.ts";
import { sanitizeDeliveryErrorText } from "../src/kernel/delivery-intent.ts";
import { modelShapeFailures } from "../src/kernel/machine-model.ts";
import { livenessShapeFailures } from "../src/kernel/machine-model-liveness.ts";
import { classifyPosixShellInvocation } from "../src/kernel/tool-contracts/posix-shell-options.ts";
import { SEND_NOW_MACHINE } from "../src/modes/interactive/queued-message-controller.ts";
import { boundDeliveryLifecycleModel } from "./models/bound-delivery-lifecycle-model.ts";
import { policyReloadAuthorityModel } from "./models/policy-reload-authority-model.ts";
import { responsibilityObligationModel } from "./models/responsibility-obligation-model.ts";
import { sessionReplacementShutdownModel } from "./models/session-replacement-shutdown-model.ts";

describe("exported defineMachine transition tables", () => {
	it("validates DEPLOY_BINDING_MACHINE legal and illegal transitions", () => {
		expect(DEPLOY_BINDING_MACHINE.name).toBe("deploy-binding");
		expect(DEPLOY_BINDING_MACHINE.initial).toBe("idle");
		expect(DEPLOY_BINDING_MACHINE.next("idle", "bind")).toBe("bound");
		expect(DEPLOY_BINDING_MACHINE.next("bound", "dispatch_ok")).toBe("deployed");
		expect(DEPLOY_BINDING_MACHINE.next("deployed", "observe_ok")).toBe("observed");
		expect(DEPLOY_BINDING_MACHINE.next("idle", "observe_ok")).toBeUndefined();
		expect(DEPLOY_BINDING_MACHINE.can("observed", "bind")).toBe(false);
		expect(DEPLOY_BINDING_MACHINE.can("failed", "dispatch_ok")).toBe(false);
	});

	it("validates WORKER_OUTCOME_MACHINE, PLAN_NODE_MACHINE, and FLEET_STOP_MACHINE", () => {
		expect(WORKER_OUTCOME_MACHINE.name).toBe("worker-outcome");
		expect(WORKER_OUTCOME_MACHINE.next("none", "succeeded")).toBe("succeeded");
		expect(WORKER_OUTCOME_MACHINE.next("partial", "failed")).toBe("failed");
		expect(WORKER_OUTCOME_MACHINE.can("succeeded", "failed")).toBe(false);
		expect(WORKER_OUTCOME_MACHINE.can("cancelled", "succeeded")).toBe(false);

		expect(PLAN_NODE_MACHINE.name).toBe("plan-node");
		expect(PLAN_NODE_MACHINE.next("planned", "ready")).toBe("ready");
		expect(PLAN_NODE_MACHINE.next("ready", "running")).toBe("running");
		expect(PLAN_NODE_MACHINE.can("superseded", "ready")).toBe(false);
		expect(PLAN_NODE_MACHINE.can("cancelled", "running")).toBe(false);

		expect(FLEET_STOP_MACHINE.name).toBe("fleet-admission");
		expect(FLEET_STOP_MACHINE.next("running", "stop")).toBe("stopped");
		expect(FLEET_STOP_MACHINE.next("stopped", "resume")).toBe("running");
		expect(FLEET_STOP_MACHINE.can("running", "resume")).toBe(false);
		expect(FLEET_STOP_MACHINE.can("stopped", "stop")).toBe(false);
	});

	it("validates newly exposed runtime machines (foreground-submission, send-now, policy-surface, session-replacement, compaction-operation)", () => {
		expect(FOREGROUND_SUBMISSION_MACHINE.name).toBe("foreground-submission");
		expect(SEND_NOW_MACHINE.name).toBe("send-now");
		expect(POLICY_SURFACE_MACHINE.name).toBe("policy-surface");
		expect(POLICY_SURFACE_MACHINE.next("untrusted_synced", "trust_grant")).toBe("pending_rediscovery");
		expect(POLICY_SURFACE_MACHINE.next("trusted_project_synced", "trust_withdraw")).toBe("surface_stale");
		expect(POLICY_SURFACE_MACHINE.next("reloading", "reload_rollback_pruned")).toBe("degraded_pruned");
		expect(SESSION_REPLACEMENT_MACHINE.name).toBe("session-replacement");
		expect(SESSION_REPLACEMENT_MACHINE.next("preparing", "prepare")).toBe("setup");
		expect(COMPACTION_OPERATION_MACHINE.name).toBe("compaction-operation");
		expect(COMPACTION_OPERATION_MACHINE.next("admitted", "prepare")).toBe("preparing");
	});
});

describe("hostTurnCustomType", () => {
	it("recognizes host completion custom messages, scans past trailing transient records, and rejects trailing user turns", () => {
		for (const customType of HOST_TURN_CUSTOM_TYPES) {
			expect(
				hostTurnCustomType([{ role: "custom", customType, content: "done", display: true, timestamp: 1 }]),
			).toBe(customType);
		}
		expect(
			hostTurnCustomType([
				{
					role: "custom",
					customType: "background-worker-completion",
					content: "done",
					display: true,
					timestamp: 1,
				},
				{ role: "custom", customType: "discovered_skill_header:alpha", content: "h", display: false, timestamp: 2 },
				{ role: "custom", customType: "path_alias_legend", content: "l", display: false, timestamp: 3 },
				{ role: "custom", customType: "context_visibility_projection", content: "v", display: false, timestamp: 4 },
				{ role: "custom", customType: "pipeline_context", content: "p", display: false, timestamp: 5 },
			]),
		).toBe("background-worker-completion");
		expect(
			hostTurnCustomType([
				{
					role: "custom",
					customType: "background-worker-completion",
					content: "done",
					display: true,
					timestamp: 1,
				},
				{ role: "user", content: "follow up", timestamp: 2 },
			]),
		).toBeUndefined();
	});
});

describe("CacheCustody conversation isolation", () => {
	it("keeps reasoning pinning and classification tokens scoped per conversation", () => {
		const custody = new CacheCustody();
		expect(custody.admitReasoning("conv-a", "main", "high", "high", () => true)).toBe("high");
		expect(custody.admitReasoning("conv-b", "main", "medium", "medium", () => true)).toBe("medium");
		expect(custody.admitReasoning("conv-a", "main", "high", "low", () => false)).toBe("high");
		expect(custody.admitReasoning("conv-b", "main", "medium", "low", () => true)).toBe("low");

		custody.sanction("gc", "pack", { conversation: "conv-a", lane: "main" });
		const sibling = custody.classify({
			conversation: "conv-c",
			lane: "main",
			prefixIntact: false,
			firstDivergentKind: "user",
			firstDivergentIndex: 0,
		});
		expect(sibling.classification).toBe("unsanctioned");

		const target = custody.classify({
			conversation: "conv-a",
			lane: "main",
			prefixIntact: false,
			firstDivergentKind: "user",
			firstDivergentIndex: 0,
		});
		expect(target.classification).toBe("sanctioned");

		custody.sanction("gc", "pending pack", { conversation: "conv-a", lane: "other" });
		custody.evictConversation("conv-a");
		expect(custody.admitReasoning("conv-a", "main", "high", "low", () => false)).toBe("low");
		expect(custody.classify({ conversation: "conv-a", lane: "main", prefixIntact: "unknown" }).classification).toBe(
			"first",
		);
		expect(custody.classify({ conversation: "conv-a", lane: "other", prefixIntact: false }).classification).toBe(
			"unsanctioned",
		);
		expect(custody.admitReasoning("conv-b", "main", "medium", "high", () => false)).toBe("low");
	});
});

describe("Reviewer A regression checks", () => {
	it("keeps delivery error sanitization bounded on repeated query-bearing schemes and resets dangling SCP markers", () => {
		const scheme = ["https:", "", ""].join("/");
		const cred = ["u", "p"].join(":");
		const repeated = `${scheme}${cred}?x,`.repeat(200);
		const sanitized = sanitizeDeliveryErrorText(repeated);
		expect(sanitized.length).toBeGreaterThan(0);

		const danglingThenClean = `bad@ /safe/path ${["alice", "secret"].join(":")}@example.com:repo.git`;
		const cleaned = sanitizeDeliveryErrorText(danglingThenClean);
		expect(cleaned).not.toContain("secret");
		expect(cleaned).not.toContain("alice:");
		expect(cleaned).toContain("bad@ /safe/path");
	});

	it("handles contiguous and/or conjunctions in execution charter negation spans", () => {
		const deniedBoth = compileExecutionCharter({
			objectiveId: "r37-and-or-deny",
			prompt: "do not push to main and/or deploy to staging",
		});
		expect(deniedBoth.git.push).toBe(false);
		expect(deniedBoth.release.deploy_targets).toEqual([]);

		const trailingNeg = compileExecutionCharter({
			objectiveId: "r37-and-or-end",
			prompt: "do not push to main and/or wait; deploy to staging",
		});
		expect(trailingNeg.git.push).toBe(false);
		expect(trailingNeg.release.deploy_targets).toEqual(["staging"]);
	});

	it("treats /proc/self/task/self/root as cross-pid root in POSIX shell classification", () => {
		const mode = classifyPosixShellInvocation([{ value: "sh" }, { value: "/proc/self/task/self/root/bin/true" }]);
		expect(mode?.kind).toBe("stdin");
	});
});

describe("R37 formal model definitions", () => {
	it("has clean model and liveness shapes for all 4 new defineModel specs", () => {
		const check = <S>(model: import("../src/kernel/machine-model.ts").ModelSpec<S>) => {
			expect(modelShapeFailures(model)).toEqual([]);
			expect(livenessShapeFailures(model)).toEqual([]);
			expect(model.init).toHaveLength(1);
			expect(model.bounds.maxStates).toBe(4000);
		};
		check(policyReloadAuthorityModel);
		check(boundDeliveryLifecycleModel);
		check(sessionReplacementShutdownModel);
		check(responsibilityObligationModel);
	});
});
