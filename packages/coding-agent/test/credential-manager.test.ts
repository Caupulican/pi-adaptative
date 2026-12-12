import { expect, it, vi } from "vitest";
import { CredentialManager, type CredentialProfileRecord } from "../src/core/secrets/credential-manager.ts";

const key = `local:${"0".repeat(64)}`;
const other = `local:${"1".repeat(64)}`;
const profile = "fixture";
const variables = [{ name: "EXAMPLE", value: "synthetic" }];

function fixture() {
	const calls: string[] = [];
	const writeProfile = vi.fn(async (_record: CredentialProfileRecord, _signal?: AbortSignal) => {
		calls.push("write");
	});
	const readProfile = vi.fn(async () => {
		calls.push("read");
		return { profile, variables, projectKeys: [other] };
	});
	const changed = vi.fn();
	const manager = new CredentialManager({
		initialSessionKey: "fixture-only",
		onEnvironmentChanged: changed,
		resolveProject: async () => {
			calls.push("resolve");
			return { root: process.cwd(), label: "fixture", key, portable: false };
		},
		storage: {
			connect: async () => {
				calls.push("connect");
			},
			refresh: async () => {
				calls.push("refresh");
			},
			listProfiles: async () => {
				calls.push("list");
				return [{ profile, variableNames: ["EXAMPLE"], projectKeys: [key] }];
			},
			deleteProfile: async () => {
				calls.push("delete");
			},
			readProfile,
			writeProfile,
			lock: () => {},
		},
	});
	return { manager, calls, readProfile, writeProfile, changed };
}

it("checks replacement before migration and again at storage, while binding never activates", async () => {
	const { manager, calls, writeProfile, changed } = fixture();
	const cwd = process.cwd();
	await expect(manager.prepareForMigration(cwd, { profile })).rejects.toMatchObject({ code: "profile_exists" });
	await expect(manager.storeVariablesForProject(cwd, { profile, variables })).rejects.toMatchObject({
		code: "profile_exists",
	});
	expect(calls).toEqual(["connect", "resolve", "list", "resolve", "list"]);
	await manager.bindProfileToProject(cwd, profile);
	expect(writeProfile).toHaveBeenCalledWith({ profile, variables, projectKeys: [other, key] }, undefined);
	expect(changed).not.toHaveBeenCalled();
	await manager.storeVariablesForProject(cwd, { profile, variables, replaceExisting: true });
	expect(changed).toHaveBeenCalledOnce();
	expect(calls).not.toContain("refresh");
});

it("validates store inputs in order and removes by name without resolving a project", async () => {
	const { manager, calls } = fixture();
	const input = { profile, variables, description: "" };
	await expect(manager.storeVariablesForProject(process.cwd(), { ...input, profile: "" })).rejects.toMatchObject({
		code: "invalid_profile",
	});
	await expect(manager.storeVariablesForProject(process.cwd(), input)).rejects.toMatchObject({
		code: "invalid_description",
	});
	await expect(manager.removeProfile("missing")).rejects.toMatchObject({ code: "profile_not_found" });
	await expect(manager.removeProfile(profile)).resolves.toEqual({
		status: "removed",
		profile,
		variableNames: ["EXAMPLE"],
	});
	expect(calls).toEqual(["connect", "list", "list", "delete"]);
});

it("refreshes activation and requires both the summary and the record to allow the project", async () => {
	const { manager, calls, changed } = fixture();
	await expect(manager.activateForProject(process.cwd(), profile)).rejects.toMatchObject({
		code: "project_not_bound",
	});
	expect(calls).toEqual(["connect", "refresh", "resolve", "list", "read"]);
	expect(changed).not.toHaveBeenCalled();
});

it.each(["read", "write"])("does not publish a store locked during %s", async (stage) => {
	const { manager, readProfile, writeProfile, changed } = fixture();
	if (stage === "read")
		readProfile.mockImplementationOnce(async () => {
			manager.lock();
			return { profile, variables, projectKeys: [key] };
		});
	else writeProfile.mockImplementationOnce(async () => manager.lock());
	await expect(
		manager.storeVariablesForProject(process.cwd(), { profile, variables, replaceExisting: true }),
	).rejects.toMatchObject({ code: "owner_setup_required" });
	expect(writeProfile).toHaveBeenCalledTimes(stage === "read" ? 0 : 1);
	expect(changed).not.toHaveBeenCalled();
	expect(manager.hasEnvironmentForCwd(process.cwd())).toBe(false);
});
