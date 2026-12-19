import { expect, it, vi } from "vitest";
import {
	applyPendingProviders,
	createExtension,
	createExtensionRuntime,
} from "../src/core/extensions/factory-runtime.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { SkillVaultController } from "../src/core/skill-vault.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { listSlashCommands } from "../src/kernel/slash-commands.ts";

it("attributes extension paths to the named temporary source or the local filesystem", () => {
	expect(createExtension("<sdk:x>", "<sdk:x>").sourceInfo.source).toBe("sdk");
	expect(createExtension("<:x>", "<:x>").sourceInfo.source).toBe("temporary");
	expect(createExtension("x.ts", "x.ts").sourceInfo.source).toBe("local");
});

function runnerFor(...extensions: ReturnType<typeof createExtension>[]) {
	const cwd = process.cwd();
	return new ExtensionRunner(
		extensions,
		createExtensionRuntime(),
		cwd,
		SessionManager.inMemory(ownerSessionStorageRoots(cwd)),
		ModelRegistry.inMemory(AuthStorage.inMemory()),
	);
}

it("lists extension aliases before prompts and skills without exposing handlers or content", () => {
	const a = createExtension("a", "a");
	const b = createExtension("b", "b");
	const review = { name: "review", sourceInfo: a.sourceInfo, async handler() {} };
	a.commands.set(review.name, review);
	b.commands.set(review.name, { ...review, description: "Extension", sourceInfo: b.sourceInfo });
	const prompt = { name: "review", description: "Prompt", sourceInfo: a.sourceInfo, content: "body" };
	const skill = {
		name: "review",
		description: "Skill",
		sourceInfo: b.sourceInfo,
		disableModelInvocation: true,
		filePath: "review/SKILL.md",
		baseDir: "review",
	};
	const skillVault = new SkillVaultController({ getSkills: () => [skill] });
	const runner = runnerFor(a, b);
	const list = () => listSlashCommands(runner.getRegisteredCommands(), { promptTemplates: [prompt], skillVault });
	const commands = list();
	expect(commands).toStrictEqual([
		{ name: "review:1", description: undefined, source: "extension", sourceInfo: a.sourceInfo },
		{ name: "review:2", description: "Extension", source: "extension", sourceInfo: b.sourceInfo },
		{ name: "review", description: "Prompt", source: "prompt", sourceInfo: a.sourceInfo },
		{ name: "skill:review", description: "Skill", source: "skill", sourceInfo: b.sourceInfo },
	]);
	expect(commands[0]?.sourceInfo).toBe(a.sourceInfo);
	expect(skillVault.exclude("review", "Already covered by project instructions.").ok).toBe(true);
	expect(list()).toEqual(commands.slice(0, 3));
});

it("creates one context for an emission only after finding a handler", async () => {
	const extension = createExtension("<inline>", "<inline>");
	const runner = runnerFor(extension);
	const createContext = vi.spyOn(runner, "createContext");
	const event = { type: "agent_start" as const };
	await runner.emit(event);
	await runner.emitToExtension(extension, event);
	expect(createContext).not.toHaveBeenCalled();

	const contexts: unknown[] = [];
	const capture = async (_event: unknown, context: unknown) => {
		contexts.push(context);
	};
	extension.handlers.set(event.type, [capture, capture]);
	await runner.emit(event);
	expect(createContext).toHaveBeenCalledTimes(1);
	expect(contexts).toHaveLength(2);
	expect(contexts[1]).toBe(contexts[0]);
});

it("records only the last admitted, successful provider owner across startup and live overrides", () => {
	const runtime = createExtensionRuntime();
	const a = createExtension("a", "a");
	const b = createExtension("b", "b");
	runtime.registerProvider("model", {}, a.path);
	runtime.registerProvider("model", {}, b.path);
	runtime.registerProvider("model", {}, "withheld");
	const register = vi.fn();
	const apply = applyPendingProviders(runtime, [a, b], register, vi.fn());
	expect(register).toHaveBeenCalledTimes(2);
	expect(runtime.getProvidersForExtension(a.path)).toEqual([]);
	expect(runtime.getProvidersForExtension(b.path)).toEqual(["model"]);
	expect(runtime.pendingProviderRegistrations).toEqual([]);
	register.mockImplementationOnce(() => {
		throw new Error("rejected");
	});
	expect(() => apply("model", {}, a.path)).toThrow("rejected");
	expect(runtime.providerRegistrations.get("model")?.extensionPath).toBe(b.path);
	apply("model", {}, a.path);
	expect(runtime.getProvidersForExtension(b.path)).toEqual([]);
	expect(runtime.getProvidersForExtension(a.path)).toEqual(["model"]);
});

it("tags provider header events and shares the caller's headers across isolated contexts", async () => {
	const extension = createExtension("a", "a");
	const capture = vi.fn(async () => {});
	extension.handlers.set("before_provider_headers", [capture, capture]);
	const request = { provider: "provider", model: "model", headers: {} };
	await runnerFor(extension).emitBeforeProviderHeaders(request);
	const [first, second] = capture.mock.calls as unknown[][];
	expect(first[0]).toEqual({ ...request, type: "before_provider_headers" });
	expect((second[0] as typeof request).headers).toBe(request.headers);
	expect(first[1]).not.toBe(second[1]);
});

it("runs every tool guard and propagates even a falsy first failure after a veto", async () => {
	const a = createExtension("a", "a");
	const b = createExtension("b", "b");
	a.handlers.set("tool_call", [async () => ({ block: true }), async () => Promise.reject(false)]);
	const last = vi.fn(async () => {
		throw new Error("later");
	});
	b.handlers.set("tool_call", [last]);
	const runner = runnerFor(a, b);
	const errors: string[] = [];
	runner.onError((error) => errors.push(error.extensionPath));
	await expect(
		runner.emitToolCall({ type: "tool_call", toolName: "fixture", toolCallId: "id", input: {} }),
	).rejects.toBe(false);
	expect(last).toHaveBeenCalledOnce();
	expect(errors).toEqual(["a", "b"]);
});

it("chains input transformations and stops after the first handled input", async () => {
	const a = createExtension("a", "a");
	const b = createExtension("b", "b");
	const handle = vi.fn(async () => ({ action: "handled" }));
	const late = vi.fn(async () => {});
	a.handlers.set("input", [async () => ({ action: "transform", text: "edited" }), handle]);
	b.handlers.set("input", [late]);
	await expect(runnerFor(a, b).emitInput("initial", undefined, "rpc")).resolves.toEqual({ action: "handled" });
	expect(handle).toHaveBeenCalledWith(expect.objectContaining({ text: "edited" }), expect.anything());
	expect(late).not.toHaveBeenCalled();
});

it("skips throwing provider hooks but refuses expansion beyond the original request", async () => {
	const extension = createExtension("a", "a");
	const late = vi.fn(async () => {});
	extension.handlers.set("before_provider_request", [
		async () => {
			throw new Error("hook");
		},
		async () => "",
		async () => "ok",
		async () => "too long",
		late,
	]);
	const runner = runnerFor(extension);
	const errors: string[] = [];
	runner.onError((error) => errors.push(error.error));
	await expect(runner.emitBeforeProviderRequest("ok")).rejects.toThrow("cannot expand");
	expect(errors).toEqual(["hook", expect.stringContaining("cannot expand")]);
	expect(late).not.toHaveBeenCalled();
});
