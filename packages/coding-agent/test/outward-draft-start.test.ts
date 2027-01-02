import "./setup-tool-catalog.ts";
import { expect, it } from "vitest";
import { EDGE_GRANT_CUSTOM_TYPE } from "../src/core/autonomy/edge-policy.ts";
import { createOwnerDraftDecisions, registerOutwardDraftRelease } from "../src/core/autonomy/owner-draft-decisions.ts";
import {
	keepOutwardDraft,
	OUTWARD_DRAFT_STATE_CUSTOM_TYPE,
	OWNER_DRAFT_EXPIRY_MS,
	outwardDraftStates,
	remoteOwnerEdgeGrants,
	standingEdgeGrants,
} from "../src/core/orchestration/agent-session-edge.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

it("keeps remote prompt answers out of the standing grants used for third-party work", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	manager.appendCustomEntry(EDGE_GRANT_CUSTOM_TYPE, {
		version: 1,
		class: "operation.irreversible",
		source: "operator",
		prompt: true,
	});
	manager.appendCustomEntry(EDGE_GRANT_CUSTOM_TYPE, { version: 1, class: "package.install", source: "instructions" });
	const deps = { getEdgeRecords: () => manager.getBranch(), getThirdPartySettingsAllow: () => ["agent.delegate"] };
	expect(remoteOwnerEdgeGrants(deps).map((grant) => grant.class)).toEqual([
		"agent.delegate",
		"operation.irreversible",
	]);
	expect(standingEdgeGrants(deps).map((grant) => grant.class)).toEqual(["agent.delegate"]);
});

it.each(["approve", "deny"] as const)("timestamps %s with the exact clock used to check draft expiry", (action) => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const by = { channel: "inbox", senderDigest: "sender", ref: "answer", eventDigest: "event" };
	const { added } = keepOutwardDraft(manager, {
		toolName: "update",
		origin: { v: 1, k: "owner-channel", verified: true, ref: "request", channel: by.channel },
		ownerSender: by.senderDigest,
		operations: [{ class: "operation.irreversible", operation: "apply update", reason: "changes live state" }],
		call: { toolName: "update", args: { target: "alpha" } },
	});
	if (!added) throw new Error("Missing held draft");
	const expires = Date.parse(added.preparedAt) + OWNER_DRAFT_EXPIRY_MS;
	let clock = expires - 1;
	const decisions = createOwnerDraftDecisions({
		getBranch: () => manager.getBranch(),
		appendCustomEntry: (type, value) => manager.appendCustomEntry(type, value),
		isApprovalDeliveryPending: (ref) => ref === by.ref,
		now: () => clock++,
	});
	const actor = { ...by, full: true as const };
	const approved = action === "approve";
	const decide = () =>
		approved ? decisions.approve(added.id, actor, { terminalOnlyClasses: [] }) : decisions.deny(added.id, actor);
	expect(decide()).toBe(approved ? "approved" : "denied");
	expect(clock).toBe(expires);
	expect(decide()).toBe(approved ? "expired" : "denied");
	expect(manager.getCustomEntriesOnBranch([OUTWARD_DRAFT_STATE_CUSTOM_TYPE]).map((entry) => entry.data)).toEqual([
		{
			version: 1,
			id: added.id,
			at: new Date(expires - 1).toISOString(),
			by,
			...(approved ? { state: "approved", callDigest: added.callDigest } : { state: "denied" }),
		},
	]);
});

it("keeps a watch draft pending until its exact terminal call starts", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const operations = [
		{ class: "operation.irreversible" as const, operation: "apply update", reason: "changes live state" },
	];
	const origin = { v: 1 as const, k: "inbound-channel" as const, thirdParty: true as const };
	const call = { toolName: "update", args: { target: "alpha" } };
	const other = { ...call, args: { target: "beta" } };
	const hold = (item: typeof call) =>
		keepOutwardDraft(manager, { origin, toolName: item.toolName, operations, call: item });
	const held = hold(call),
		distinct = hold(other);
	expect(held.id).not.toBe(distinct.id);
	expect(held.added?.rendering).toBeUndefined();
	const legacy = keepOutwardDraft(manager, { origin, toolName: call.toolName, operations });
	expect(legacy.added?.callDigest).toBeUndefined();
	const starts: (() => void)[] = [];
	registerOutwardDraftRelease(
		manager,
		call,
		() => operations,
		(start) => starts.push(start),
	);
	expect(starts).toHaveLength(1);
	expect(outwardDraftStates(manager.getBranch(), true).map((row) => row.state)).toEqual([
		"pending",
		"pending",
		"pending",
	]);
	starts[0]!();
	starts[0]!();
	expect(outwardDraftStates(manager.getBranch(), true).map((row) => row.state)).toEqual([
		"released",
		"pending",
		"released",
	]);
	expect(manager.getCustomEntriesOnBranch([OUTWARD_DRAFT_STATE_CUSTOM_TYPE])).toHaveLength(1);
});

it("keeps a legacy operations-only draft held when a later gate refuses the call or the owner switches branches", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const root = manager.appendCustomEntry("root", {});
	const operations = [
		{ class: "operation.irreversible" as const, operation: "apply update", reason: "changes live state" },
	];
	keepOutwardDraft(manager, {
		toolName: "update",
		origin: { v: 1, k: "inbound-channel", thirdParty: true },
		operations,
	});
	const leaf = manager.getLeafId()!;
	const callbacks: (() => void)[] = [];
	registerOutwardDraftRelease(
		manager,
		{ toolName: "update", args: {} },
		() => operations,
		(start) => callbacks.push(start),
	);
	expect(callbacks).toHaveLength(1);
	expect(outwardDraftStates(manager.getBranch(), true)[0]?.state).toBe("pending");
	manager.branch(root);
	expect(() => callbacks[0]!()).toThrow(/branch changed/);
	manager.branch(leaf);
	expect(outwardDraftStates(manager.getBranch(), true)[0]?.state).toBe("pending");
});
