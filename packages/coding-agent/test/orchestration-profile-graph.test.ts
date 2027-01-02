import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createAgentSessionFromServices } from "../src/core/agent-session-services.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { MAX_WORKER_AUTHORITY_PATH_LENGTH, MAX_WORKER_AUTHORITY_PATHS } from "../src/core/orchestration/contracts.ts";
import { OrchestrationProfileRegistry, parseOrchestrationProfile } from "../src/core/orchestration/profile-registry.ts";
import { OrchestrationProfileStore } from "../src/core/orchestration/profile-store.ts";
import {
	SESSION_TASK_PROFILE_CUSTOM_TYPE,
	SessionTaskProfileStore,
} from "../src/core/orchestration/session-task-profile-store.ts";
import { TaskProfileWriter } from "../src/core/orchestration/task-profile-writer.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { readerProfile } from "./fixtures/orchestration-profile.ts";

it("lists each duplicate only once in second-occurrence order", () => {
	const profile = { ...readerProfile("duplicate", "worker-a"), toolNames: ["read", "find", "find", "read", "find"] };
	expect(() => new OrchestrationProfileRegistry([profile])).toThrow(/duplicate toolNames: find, read\./);
});

it("rejects orchestrator targets before registration and prunes the same links on disk", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-graph-"));
	try {
		const store = new OrchestrationProfileStore({ agentDir, cwd: agentDir, projectTrusted: false });
		const root = {
			...readerProfile("root", "worker-a"),
			role: "orchestrator" as const,
			dispatchProfileIds: ["other"],
		};
		const other = { ...root, profileId: "other", dispatchProfileIds: [] };
		const registry = new OrchestrationProfileRegistry([other]);
		expect(() => registry.register(root)).toThrow(/another orchestrator/);
		expect(registry.get("root")).toBeUndefined();
		expect(() => new OrchestrationProfileRegistry([root, other])).toThrow(/another orchestrator/);
		for (const profile of [root, other]) store.save(profile, "global");
		const loaded = store.load();
		expect(loaded.profiles.map((p) => p.profileId)).toEqual(["other"]);
		expect(loaded.registry.list()).toEqual(loaded.profiles);
		expect(loaded.diagnostics.map((d) => d.message)).toEqual([expect.stringMatching(/another orchestrator/)]);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("resolves forward references and prunes a missing verifier's dependents transitively", () => {
	const verifier = { ...readerProfile("check", "worker-a"), role: "verifier" as const };
	const worker = {
		...readerProfile("read", "worker-a"),
		requireIndependentVerification: true,
		verificationProfileId: "check",
	};
	const root = {
		...readerProfile("root", "worker-a"),
		role: "orchestrator" as const,
		dispatchProfileIds: ["read", "check"],
	};
	expect(new OrchestrationProfileRegistry([root, worker, verifier]).list()).toEqual([root, worker, verifier]);
	expect(
		() => new OrchestrationProfileRegistry([{ ...root, dispatchProfileIds: ["read"] }, worker, verifier]),
	).toThrow(/not its verifier/);
	const rejected: string[] = [];
	const registry = new OrchestrationProfileRegistry([root, worker, { ...verifier, role: "explorer" }], (p) =>
		rejected.push(p.profileId),
	);
	expect(rejected).toEqual(["read", "root"]);
	expect(registry.list().map((p) => p.profileId)).toEqual(["check"]);
});

it("uses the worker path bound for both profile inputs, including a deliberately empty read scope", () => {
	const path = `/${"x".repeat(MAX_WORKER_AUTHORITY_PATH_LENGTH - 1)}`;
	const profile = { ...readerProfile("long", "worker-a"), readPaths: [], writePaths: [path] };
	expect(parseOrchestrationProfile(profile).readPaths).toEqual([]);
	expect(new OrchestrationProfileRegistry([profile]).get("long")?.writePaths).toEqual([path]);
	for (const readPaths of [["relative"], [`${path}x`], Array(MAX_WORKER_AUTHORITY_PATHS + 1).fill(path)]) {
		expect(() => parseOrchestrationProfile({ ...profile, readPaths })).toThrow();
		expect(() => new OrchestrationProfileRegistry([{ ...profile, readPaths }])).toThrow();
	}
});

it("inspects and derives private task profiles within the active author's limits", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-task-profile-"));
	try {
		const profiles = new OrchestrationProfileStore({ agentDir, cwd: agentDir, projectTrusted: false });
		profiles.save({ ...readerProfile("check", "worker-a"), role: "verifier" }, "global");
		profiles.save(readerProfile("other", "worker-a"), "global");
		const workspacePath = join(agentDir, "owned");
		const path = join(workspacePath, "job");
		const active = {
			...readerProfile("root", "worker-a", 1234),
			role: "orchestrator" as const,
			dispatchProfileIds: ["check"],
			requireIndependentVerification: true,
			verificationProfileId: "check",
			workspacePath,
			readPaths: [join(path, "input")],
			writePaths: [join(agentDir, "extra")],
		};
		const session = SessionManager.inMemory(ownerSessionStorageRoots(agentDir));
		const store = new SessionTaskProfileStore(session, (record) =>
			session.appendCustomEntry(SESSION_TASK_PROFILE_CUSTOM_TYPE, record),
		);
		const getInheritedBaseProfile = vi.fn(() => undefined);
		const writer = new TaskProfileWriter({
			agentDir,
			cwd: agentDir,
			store,
			getSettingsManager: () => SettingsManager.inMemory({}),
			getModelRegistry: () => ModelRegistry.inMemory(AuthStorage.inMemory()),
			modelUnusableCause: () => undefined,
			getActiveOrchestrationProfile: () => active,
			getInheritedBaseProfile,
		});
		expect(writer.inspectTaskProfileOptions()).toMatchObject({
			baseProfiles: [{ profileId: "check" }],
			inheritedToolNames: ["read"],
		});
		const task = "Review the private job";
		expect(writer.createTaskProfile({ task, baseProfileId: "other" })).toEqual({
			created: false,
			reason: "task_profile_base_not_authorized",
		});
		expect(writer.createTaskProfile({ task, path: "owned-sibling", workspaceOnly: true })).toEqual({
			created: false,
			reason: "task_profile_path_authority_expansion",
		});
		expect(writer.createTaskProfile({ task, path, workspaceOnly: true })).toMatchObject({
			created: true,
			baseProfileId: "root",
		});
		const records = store.load().records;
		expect(records).toMatchObject([
			{
				authorProfileId: "root",
				baseProfileId: "root",
				profile: {
					toolNames: ["read"],
					budget: { maxTokens: 1234 },
					requireIndependentVerification: true,
					verificationProfileId: "check",
					workspacePath: path,
					readPaths: [join(path, "input")],
					shellReadOnly: true,
				},
			},
		]);
		expect(records[0].profile.writePaths).toBeUndefined();
		expect(writer.createTaskProfile({ task, baseProfileId: "check" })).toMatchObject({
			created: true,
			baseProfileId: "check",
		});
		expect(getInheritedBaseProfile).not.toHaveBeenCalled();
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("rejects competing launch profiles before mutating settings or reloading extensions", async () => {
	// Register the real session factory only for the service-to-SDK handoff.
	await import("../src/core/sdk.ts");
	const agentDir = mkdtempSync(join(tmpdir(), "pi-services-profile-"));
	const settingsManager = SettingsManager.inMemory({});
	const authStorage = AuthStorage.inMemory();
	const resourceLoader = new DefaultResourceLoader({ cwd: agentDir, agentDir, settingsManager });
	const reload = vi.spyOn(resourceLoader, "reload").mockRejectedValue(new Error("premature reload"));
	try {
		const before = settingsManager.getActiveResourceProfileNames();
		await expect(
			createAgentSessionFromServices({
				services: {
					cwd: agentDir,
					agentDir,
					settingsManager,
					authStorage,
					modelRegistry: ModelRegistry.inMemory(authStorage),
					resourceLoader,
					diagnostics: [],
				},
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir)),
				orchestrationProfile: readerProfile("reader", "worker-a"),
				resourceProfiles: ["other"],
			}),
		).rejects.toThrow(/conflicting SDK options: resourceProfiles/);
		expect(reload).not.toHaveBeenCalled();
		expect(settingsManager.getActiveResourceProfileNames()).toEqual(before);
	} finally {
		await resourceLoader.dispose();
		rmSync(agentDir, { recursive: true, force: true });
	}
});
