import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planToolSchemaDisclosure, type Tool } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { projectToolsForProvider } from "../src/kernel/provider-tool-projection.ts";

const separatelyBudgetedTools = new Map([
	["task_directory", 350],
	["task_automation", 720],
	["decision_ledger_read", 100],
	["repo_read", 143],
	["self_compact", 140],
	["peer", 350],
	["web_search", 153],
]);

it("keeps the projected root schema within the delegate, base and aggregate doctrine budgets", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-schema-budget-"));
	const agentDir = join(root, "agent");
	const settingsManager = SettingsManager.inMemory({
		codeMode: { enabled: false },
		modelCapability: { mode: "full" },
		systemOne: { enabled: true, provider: "typesafe" },
		modelRouter: { enabled: false },
		proactivity: { enabled: false },
		autoLearn: { enabled: false },
	});
	const authStorage = AuthStorage.inMemory({
		openai: { type: "api_key", key: "synthetic-model-fixture" },
		typesafe: { type: "api_key", key: "synthetic-system-one-fixture" },
	});
	const modelRegistry = ModelRegistry.create(authStorage, join(root, "models.json"));
	const model = modelRegistry.find("openai", "gpt-4.1");
	if (!model) throw new Error("Missing test model");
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
	try {
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			settingsManager,
			authStorage,
			modelRegistry,
			model,
			pinnedModel: true,
			isExplicitModel: true,
			systemOneEnabled: true,
			systemOneFetch: async () => {
				throw new Error("Schema projection must stay offline");
			},
			resourceLoader,
		});
		try {
			const schemaCharacters = (tools: readonly Tool[]) => {
				const { eagerSchemaCharacters, deferredSchemaCharacters } = planToolSchemaDisclosure(model, tools).metrics;
				return eagerSchemaCharacters + deferredSchemaCharacters;
			};
			const tools = projectToolsForProvider(session.agent.state.tools);
			const report = session.getContextCompositionReport();
			expect(report.tools).toHaveLength(tools.length);
			for (const { name, description, parameters } of tools) {
				expect(report.tools.find((row) => row.name === name)?.schemaTokens).toBe(
					Math.ceil(JSON.stringify({ name, description, parameters }).length / 4),
				);
			}
			const byName = new Map(tools.map((tool) => [tool.name, tool]));
			const delegate = structuredClone(byName.get("delegate")!);
			const { properties } = delegate.parameters as typeof delegate.parameters & {
				properties: Record<string, Record<string, unknown>>;
			};
			const sliceFields = (properties.slices!.items as { properties: Record<string, unknown> }).properties;
			const fullDelegateCharacters = schemaCharacters([delegate]);
			const workerToolPattern = properties.toolNames!.items as { pattern: string };
			expect(workerToolPattern.pattern).toContain("|webfetch|web_search");
			workerToolPattern.pattern = workerToolPattern.pattern.replace("|webfetch|web_search", "");
			const delegateCharacters = schemaCharacters([{ ...delegate }]);
			const webRosterCharacters = fullDelegateCharacters - delegateCharacters;
			expect(Math.ceil(webRosterCharacters / 4)).toBeLessThanOrEqual(5);
			for (const name of ["files", "readOnly", "model", "dependsOn"]) delete sliceFields[name];
			const originalSliceCharacters = schemaCharacters([{ ...delegate }]);
			expect(Math.ceil((delegateCharacters - originalSliceCharacters) / 4)).toBeLessThanOrEqual(66);
			delete properties.parallelWork;
			const legacyDelegateCharacters = schemaCharacters([{ ...delegate }]);
			expect(Math.ceil((originalSliceCharacters - legacyDelegateCharacters) / 4)).toBeLessThanOrEqual(75);
			expect(Math.ceil(legacyDelegateCharacters / 4)).toBeLessThanOrEqual(875);

			const webfetch = structuredClone(byName.get("webfetch")!);
			const fetchCharacters = schemaCharacters([webfetch]);
			const fetchParameters = webfetch.parameters as typeof webfetch.parameters & {
				properties: Record<string, unknown>;
				required?: string[];
			};
			for (const field of ["urls", "extractMain", "outline", "section", "cursor", "query"])
				delete fetchParameters.properties[field];
			fetchParameters.required = ["url"];
			const legacyFetchCharacters = schemaCharacters([{ ...webfetch, description: "Fetch a public web page" }]);
			const fetchExpansion = fetchCharacters - legacyFetchCharacters;
			expect(Math.ceil(legacyFetchCharacters / 4)).toBeLessThanOrEqual(73);
			expect(Math.ceil(fetchExpansion / 4)).toBeLessThanOrEqual(69);

			let baseCharacters =
				schemaCharacters(tools) -
				(delegateCharacters - originalSliceCharacters) -
				webRosterCharacters -
				fetchExpansion;
			for (const [name, allowance] of separatelyBudgetedTools) {
				const tool = byName.get(name);
				if (!tool) throw new Error(`Missing default tool '${name}' in schema budget fixture`);
				const characters = schemaCharacters([tool]);
				expect(Math.ceil(characters / 4), name).toBeLessThanOrEqual(allowance);
				baseCharacters -= characters;
			}
			for (const [name, baseline, limit] of [
				["goal", 330, 417],
				["create_goal", 84, 177],
				["systemone", 358, 932],
			] as const) {
				const tool = byName.get(name);
				if (!tool) throw new Error(`Missing default tool '${name}' in schema budget fixture`);
				const characters = schemaCharacters([tool]);
				expect(Math.ceil(characters / 4), name).toBeLessThanOrEqual(limit);
				baseCharacters -= Math.max(0, characters - baseline * 4);
			}
			expect(Math.ceil(baseCharacters / 4)).toBeLessThanOrEqual(4500);
			expect(Math.ceil(schemaCharacters(tools) / 4)).toBeLessThanOrEqual(7332);
		} finally {
			await session.disposeAndWait();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
