import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { listModels } from "../src/cli/list-models.ts";
import { type AgentSessionServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import {
	findInitialModel,
	resolveCliModel,
	resolveModelScopeWithDiagnostics,
} from "../src/core/models/model-resolver.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { configFile } from "../src/core/storage/agent-paths.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { canUseFastListModelsPath, prepareFastListModelsRegistry } from "../src/main.ts";
import { createModelSearch } from "../src/presentation/model-catalog.ts";

const BEDROCK_VERIFIED_MODEL = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const BEDROCK_UNVERIFIED_MODEL = "amazon.nova-lite-v1:0";

const BEDROCK_ENV_KEYS = [
	"AWS_BEARER_TOKEN_BEDROCK",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_PROFILE",
	"AWS_REGION",
	"AWS_BEDROCK_SKIP_AUTH",
	"AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
] as const;

async function withIsolatedAwsEnv<T>(
	overrides: Partial<Record<(typeof BEDROCK_ENV_KEYS)[number], string>>,
	fn: () => Promise<T>,
): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const key of BEDROCK_ENV_KEYS) {
		saved[key] = process.env[key];
		const value = overrides[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const key of BEDROCK_ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	}
}

async function captureListModelsOutput(
	modelRegistry: Parameters<typeof listModels>[0],
	searchPattern?: string,
): Promise<string> {
	const lines: string[] = [];
	const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	});
	try {
		await listModels(modelRegistry, searchPattern);
	} finally {
		logSpy.mockRestore();
	}
	return lines.join("\n");
}

it("does not rebuild a retired Daybreak ID as a custom model or silently restore it", () => {
	const model = { provider: "openai-codex", id: "gpt-6.3-astra", name: "Astra" } as Model<Api>;
	const registry = {
		getAll: () => [model],
		getAvailable: () => [model],
		hasConfiguredAuth: () => true,
		find: () => undefined,
	};
	for (const color of ["blue", "red"]) {
		const id = `gpt-daybreak-${color}-latest`;
		const result = resolveCliModel({ cliModel: `codex/${id}:high`, modelRegistry: registry });
		expect(result.model).toBeUndefined();
		expect(result.error).toContain("/daybreak on");
		const restored = findInitialModel(
			{ getDefaultProvider: () => model.provider, getDefaultModel: () => id },
			registry,
			[{ model }],
		);
		expect(restored.error).toContain("--model");
		expect(restored.model).toBeUndefined();
		const custom = { ...model, provider: "other", id };
		const conflicting = { ...registry, getAll: () => [model, custom] };
		expect(resolveCliModel({ cliModel: id, modelRegistry: conflicting }).error).toContain("/daybreak on");
		expect(resolveCliModel({ cliModel: `other/${id}`, modelRegistry: conflicting }).model).toBe(custom);
		expect(
			resolveCliModel({ cliProvider: "codex", cliModel: `openai-codex/${id}`, modelRegistry: conflicting }).error,
		).toContain("/daybreak on");
	}
	expect(
		findInitialModel({ getDefaultProvider: () => model.provider, getDefaultModel: () => "missing" }, registry, [
			{ model },
		]).model,
	).toBe(model);
	expect(resolveCliModel({ cliModel: "codex/custom-id", modelRegistry: registry }).model?.id).toBe("custom-id");
});

it.each([
	["cloudflare-ai-gateway", "claude-sonnet-4-5"],
	["cloudflare-ai-gateway", "o4-mini"],
	["openrouter", "z-ai/glm-4.5v"],
])("does not invent a route, resolve a sibling, or restore a default for withdrawn %s/%s", async (provider, id) => {
	const other: Model<"openai-completions"> = {
		provider: "other",
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://other.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	};
	const sibling = { ...other, provider, id: `${id}-latest`, catalogAliases: [id] };
	const models = [sibling, other, { ...other, id: `${provider}/${id}` }];
	const registry = {
		getAll: () => models,
		getAvailable: () => models,
		hasConfiguredAuth: () => true,
		find: (p: string, name: string) => models.find((m) => m.provider === p && m.id === name),
	};
	const ref = `${provider}/${id}`;
	for (const flags of [{ cliProvider: provider, cliModel: id }, { cliModel: ref }, { cliModel: `${ref}:high` }]) {
		const result = resolveCliModel({ ...flags, modelRegistry: registry });
		expect(result).toMatchObject({ model: undefined, retired: true, error: expect.stringContaining(ref) });
	}
	const settings = { getDefaultProvider: () => provider, getDefaultModel: () => id };
	expect(findInitialModel(settings, registry, [{ model: sibling }]).error).toContain(ref);
	const scope = await resolveModelScopeWithDiagnostics([`${ref}:high`], registry);
	expect(scope.scopedModels).toEqual([]);
	expect(scope.diagnostics).toMatchObject([{ type: "error", code: "retired" }]);
	const previous = new Map([[ref, "high" as const]]);
	const refreshed = await resolveModelScopeWithDiagnostics(previous, registry);
	expect(refreshed.diagnostics).toEqual([
		{ type: "error", code: "retired", message: expect.stringContaining(ref), pattern: ref },
	]);
	expect(refreshed.selection).toEqual(previous);
	expect(refreshed.scopedModels).toEqual([]);
	expect(resolveCliModel({ cliModel: `other/${id}`, modelRegistry: registry }).model).toBe(other);
	const explicit = { ...other, provider, baseUrl: "https://local.invalid" };
	models.push(explicit);
	expect(resolveCliModel({ cliModel: ref, modelRegistry: registry }).model).toBe(explicit);
	expect(findInitialModel(settings, registry).model).toBe(explicit);
});

it("shows published plan hints only when the filtered catalog supplies one", async () => {
	const models = ["command-code", "fixture"].map(
		(provider) =>
			({
				provider,
				id: "sample",
				contextWindow: 32000,
				maxTokens: 1024,
				input: ["text"],
				...(provider === "command-code" ? { catalogMinimumPlan: "GOAT", catalogAliases: ["older/vendor-id"] } : {}),
			}) as Model<Api>,
	);
	const registry = { getAvailable: () => models, getError: () => undefined };
	const mixed = await captureListModelsOutput(registry);
	expect(mixed).not.toContain("catalog-status");
	expect(mixed).toContain("catalog-plan");
	expect(mixed).toMatch(/command-code\s+sample.*GOAT/);
	expect(mixed).toMatch(/fixture\s+sample.*-$/m);
	expect(await captureListModelsOutput(registry, "fixture")).not.toContain("catalog-plan");
	const alias = await captureListModelsOutput(registry, "older/vendor-id");
	expect(alias).toMatch(/command-code\s+sample.*GOAT/);
	expect(alias).not.toContain("older/vendor-id");
	expect(alias).not.toContain("fixture");
});

it.each([undefined, "gpt"])(
	"lists versions newest first across providers without mutating the catalog (query %s)",
	async (query) => {
		const models = [
			["z", "gpt-6.4"],
			["a", "gpt-5.6"],
			["a", "gpt-6.3"],
			["a", "gpt-6.10"],
			["a", "gpt-oss-120b"],
			["a", "gpt-3.5"],
			["a", "gpt-4o-2024-08-06"],
			["a", "gpt-4o-2024-11-20"],
			["a", "gpt-4o"],
		].map(
			([provider, id]) => ({ provider, id, contextWindow: 32000, maxTokens: 1024, input: ["text"] }) as Model<Api>,
		);
		const original = [...models];
		const output = await captureListModelsOutput({ getAvailable: () => models, getError: () => undefined }, query);
		expect(
			output
				.split("\n")
				.slice(1)
				.map((line) => line.split(/\s+/).slice(0, 2)),
		).toEqual([
			["a", "gpt-6.10"],
			["z", "gpt-6.4"],
			["a", "gpt-6.3"],
			["a", "gpt-5.6"],
			["a", "gpt-4o"],
			["a", "gpt-4o-2024-11-20"],
			["a", "gpt-4o-2024-08-06"],
			["a", "gpt-3.5"],
			["a", "gpt-oss-120b"],
		]);
		expect(models).toEqual(original);
	},
);

it.each([
	["claude-sonnet-4-5-20251001-v1:0", "claude-sonnet-4-5-20250929-v1:0"],
	["command-r-01-2026", "command-r-12-2025"],
	["codestral-2601", "codestral-2512"],
	["deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-0731"],
	["deepseek-v4p1-flash-1017-us-spot", "deepseek-v4p1-flash-0731-fast"],
	["command-a-plus", "CohereLabs/command-a-plus-05-2026-bf16"],
	["command-a-plus-01-2027-bf16", "command-a-plus-05-2026-bf16"],
	["mistral.pixtral-large-2502-v1:0", "mistral.pixtral-large-2412-v1:0"],
	["nvidia.nemotron-nano-9b-v2", "nvidia.nemotron-nano-9b-v1"],
	["gpt-6.3-2025-01-01", "gpt-5.6-2026-09-09"],
])("orders %s ahead of %s in the catalog and repeated searches", (newer, older) => {
	const models = [older, newer].map((id) => ({ provider: "fixture", id }));
	const search = createModelSearch();
	for (const query of ["", "fixture", ""]) expect(search(models, query)).toEqual([models[1], models[0]]);
});

it("preserves configured scope order and offline entries while overlapping globs keep the first thinking level", async () => {
	const models = [
		["z", "gpt-6.3"],
		["z", "gpt-5.6"],
		["a", "gpt-6.3"],
		["z", "claude-sonnet-4-5"],
	].map(([provider, id]) => ({ provider, id }) as Model<Api>);
	const result = await resolveModelScopeWithDiagnostics(
		[
			"offline/first",
			"z/gpt-*:high",
			"offline/*:low",
			"gpt-*:low",
			"z/*:medium",
			"z/gpt-*:off",
			"z/gpt-6.3:low",
			"offline/last",
		],
		{ getAvailable: () => models },
	);

	expect(result.scopedModels).toEqual([
		{ model: models[0], thinkingLevel: "high" },
		{ model: models[1], thinkingLevel: "high" },
		{ model: models[2], thinkingLevel: "low" },
		{ model: models[3], thinkingLevel: "medium" },
	]);
	expect([...result.selection.keys()]).toEqual([
		"offline/first",
		"z/gpt-6.3",
		"z/gpt-5.6",
		"offline/*:low",
		"a/gpt-6.3",
		"z/claude-sonnet-4-5",
		"offline/last",
	]);
	expect(result.diagnostics.map(({ code, pattern }) => ({ code, pattern }))).toEqual([
		{ code: "no-match", pattern: "offline/first" },
		{ code: "no-match", pattern: "offline/*:low" },
		{ code: "no-match", pattern: "offline/last" },
	]);
});

it("resolves a literal bracketed model id before interpreting it as a glob", async () => {
	const literal = { provider: "fixture", id: "gpt-[1]" } as Model<Api>;
	const globMatch = { provider: "fixture", id: "gpt-1" } as Model<Api>;
	const result = await resolveModelScopeWithDiagnostics(["gpt-[1]:high", "fixture/gpt-[1]:low"], {
		getAvailable: () => [globMatch, literal],
	});

	expect(result.scopedModels).toEqual([{ model: literal, thinkingLevel: "high" }]);
	expect([...result.selection]).toEqual([["fixture/gpt-[1]", "high"]]);
	expect(result.diagnostics).toEqual([]);
});

it("gates fast --list-models shortcut off when explicit -e paths or factories are provided", () => {
	expect(canUseFastListModelsPath(parseArgs(["--list-models", "--no-extensions"]), [])).toBe(true);
	expect(
		canUseFastListModelsPath(parseArgs(["--list-models", "--no-extensions", "-e", "./ext.js"]), ["/abs/ext.js"]),
	).toBe(false);
	expect(canUseFastListModelsPath(parseArgs(["--list-models"]), [])).toBe(false);
	expect(canUseFastListModelsPath(parseArgs(["--list-models", "--no-extensions"]), [], [() => {}])).toBe(false);
});

it("keeps explicit -e extension providers available when --no-extensions disables discovery", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-list-models-explicit-ext-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const discoveredPath = join(agentDir, "extensions", "discovered-provider.js");
	const explicitPath = join(agentDir, "explicit-provider.js");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(
		discoveredPath,
		`export default function (pi) {
 pi.registerProvider('list-models-discovered-provider', {
  baseUrl:'https://zero-io.invalid',apiKey:'fixture',api:'list-models-test-api',
  models:[{id:'discovered-witness',name:'Discovered',reasoning:false,input:['text'],contextWindow:32000,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
  streamSimple(){throw new Error('Must not invoke inference');}
 });
}`,
	);
	writeFileSync(
		explicitPath,
		`export default function (pi) {
 pi.registerProvider('list-models-explicit-provider', {
  baseUrl:'https://zero-io.invalid',apiKey:'fixture',api:'list-models-test-api',
  models:[{id:'explicit-witness',name:'Explicit',reasoning:false,input:['text'],contextWindow:32000,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
  streamSimple(){throw new Error('Must not invoke inference');}
 });
}`,
	);

	let services: AgentSessionServices | undefined;
	try {
		services = await createAgentSessionServices({
			cwd,
			agentDir,
			resourceLoaderOptions: {
				noExtensions: true,
				additionalExtensionPaths: [explicitPath],
			},
		});
		const output = await captureListModelsOutput(services.modelRegistry);
		expect(output).toContain("list-models-explicit-provider");
		expect(output).toContain("explicit-witness");
		expect(output).not.toContain("list-models-discovered-provider");
		expect(output).not.toContain("discovered-witness");
	} finally {
		services?.modelRegistry.unregisterProvider("list-models-explicit-provider");
		services?.modelRegistry.unregisterProvider("list-models-discovered-provider");
		await services?.resourceLoader.dispose?.();
		rmSync(root, { recursive: true, force: true });
	}
});

it("applies absent and saved Bedrock allowlists on the fast --list-models preparation path", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-list-models-bedrock-scope-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	try {
		await withIsolatedAwsEnv({ AWS_BEARER_TOKEN_BEDROCK: "test-bedrock-token" }, async () => {
			const authStorage = AuthStorage.create(configFile(agentDir, "auth.json"));

			// Absent Bedrock scope -> empty Bedrock allowlist even with AWS credentials present
			const absentSettings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const absentRegistry = await prepareFastListModelsRegistry({
				authStorage,
				settingsManager: absentSettings,
				agentDir,
			});
			const absentOutput = await captureListModelsOutput(absentRegistry, "amazon-bedrock");
			expect(absentOutput).not.toContain(BEDROCK_VERIFIED_MODEL);
			expect(absentOutput).not.toContain(BEDROCK_UNVERIFIED_MODEL);

			// Saved Bedrock scope -> lists only the verified Bedrock model subset
			writeFileSync(
				configFile(agentDir, "settings.json"),
				JSON.stringify({
					bedrock: {
						region: "us-east-1",
						modelIds: [BEDROCK_VERIFIED_MODEL],
						verifiedAt: "2026-01-01T00:00:00.000Z",
						verification: "runtime",
					},
				}),
			);
			const savedSettings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const savedRegistry = await prepareFastListModelsRegistry({
				authStorage,
				settingsManager: savedSettings,
				agentDir,
			});
			const savedOutput = await captureListModelsOutput(savedRegistry, "amazon-bedrock");
			expect(savedOutput).toContain(BEDROCK_VERIFIED_MODEL);
			expect(savedOutput).not.toContain(BEDROCK_UNVERIFIED_MODEL);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
