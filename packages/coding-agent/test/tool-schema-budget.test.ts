import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discloseToolSchemas, type Tool } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { projectToolsForProvider } from "../src/kernel/provider-tool-projection.ts";

// The last complete inventory before the test suite was rebuilt is in
// 057f8d0b5^:packages/coding-agent/test/context-composition.test.ts.
const baseTools = [
	"artifact_retrieve",
	"ask_question",
	"bash",
	"create_goal",
	"delegate",
	"edit",
	"get_goal",
	"goal",
	"improvement_loop",
	"pipeline",
	"python",
	"read",
	"run_toolkit_script",
	"runtime_update",
	"secret_store",
	"skill",
	"skill_audit",
	"skillify",
	"task_steps",
	"tool_task",
	"update_goal",
	"webfetch",
	"write",
];
const individualLimits = { skill: 160, task_steps: 1200, secret_store: 330, pipeline: 220, improvement_loop: 350 };
const originalExtras = {
	task_directory: 350,
	task_automation: 720,
	decision_ledger_read: 100,
	repo_read: 143,
	self_compact: 140,
	web_search: 153,
};
const laterTools = {
	routine: 2530,
	watch: 1510,
	knowledge: 720,
	plan: 510,
	visualize: 420,
	lookup: 390,
	bot: 340,
	cowork_window: 210,
	assign: 170,
	proactivity: 170,
	tool_search: 65,
	zoom: 85,
	date: 50,
};

interface Schema {
	type?: string;
	const?: string;
	enum: string[];
	pattern: string;
	items: Schema;
	properties: Record<string, Schema>;
	required: string[];
	anyOf: Schema[];
}

function characters({ name, description, parameters }: Tool): number {
	return JSON.stringify({ name, description, parameters }).length;
}

function check(label: string, chars: number, limit: number) {
	expect.soft(chars, label).toBeGreaterThan(0);
	expect.soft(Math.ceil(chars / 4), label).toBeLessThanOrEqual(limit);
	return chars;
}

/** Measure one addition at a time. Any unlisted field or action is charged to the original surface. */
function component(tool: Tool, label: string, limit: number, remove: (properties: Schema["properties"]) => void) {
	const full = characters(tool);
	remove((tool.parameters as Schema).properties);
	return check(label, full - characters(tool), limit);
}

function excludeAction(properties: Schema["properties"], ...actions: string[]) {
	const action = properties.action!;
	action.enum = action.enum.filter((name) => !actions.includes(name));
}

/** Reproject the original action alternatives from b24f6d4db before the provider groups equivalent branches. */
function delegateBudget(delegate: Tool, source: Tool) {
	const web = component(delegate, "delegate web tools", 5, (p) => {
		const names = p.toolNames!.items;
		expect(names.pattern).toContain("|webfetch|web_search");
		names.pattern = names.pattern.replace("|webfetch|web_search", "");
	});
	const slices = component(delegate, "delegate slice scope", 66, (p) => {
		for (const key of ["files", "readOnly", "model", "dependsOn"]) delete p.slices!.items.properties[key];
	});
	const parallel = component(delegate, "parallel work", 75, (p) => {
		delete p.parallelWork;
	});
	component(delegate, "structured briefs and fanout", 195, (p) => {
		for (const key of ["goal", "note", "refs", "doneWhen", "outOfScope", "evid", "out", "slices", "race"])
			delete p[key];
	});
	component(delegate, "read, write and knowledge grants", 120, (p) => {
		for (const key of ["readPaths", "writePaths", "knowledge"]) delete p[key];
	});
	const newerActions = ["events", "subscriptions", "handoff"];
	component(delegate, "event controls and handoff", 250, (p) => {
		for (const key of ["subscriptions", "eventId", "eventView", "taskId", "expectedRevision"]) delete p[key];
		excludeAction(p, ...newerActions);
	});
	component(delegate, "favorites and worker capabilities", 48, (p) => {
		p.model = p.model!.anyOf.find((item) => item.type === "object")!;
		p.thinkingLevel!.enum = p.thinkingLevel!.enum.filter((level) => level !== "persistent");
		const names = p.toolNames!.items;
		names.pattern = names.pattern.replace(
			/bot_message\||\|(?:search|execute|tool_search|lookup|zoom|date|systemone)(?=\||\))/gu,
			"",
		);
	});
	const schema = delegate.parameters as Schema;
	const branchCost = characters(delegate);
	schema.anyOf = structuredClone((source.parameters as Schema).anyOf).filter(({ properties, required }) => {
		const action = properties.action!.const!;
		if (action === "interrupt") delete properties.message;
		if (action === "profile_create") delete properties.task;
		if (action === "review" && required.includes("agentId")) return false;
		if (action === "start" && required.includes("goal")) return false;
		if ((action === "send" || action === "follow_up") && required.includes("task")) return false;
		return !newerActions.includes(action);
	});
	const original = projectToolsForProvider([delegate])[0]!;
	check("constrained actions and aliases", branchCost - characters(original), 130);
	const legacy = characters({
		...original,
		description: "Coordinate autonomous persistent workers through host-compiled profiles.",
	});
	check("delegate examples and scope guidance", characters(original) - legacy, 220);
	check("original delegate", legacy, 875);
	return { web, slices, base: legacy + parallel };
}

function roundedCost(entries: Iterable<number>) {
	let tokens = 0;
	for (const chars of entries) tokens += Math.ceil(chars / 4);
	return tokens;
}

function checkCatalog(tools: Tool[], source: Tool, eager: number, deferred: number) {
	const byName = new Map(tools.map((tool) => [tool.name, tool]));
	const included = [...baseTools, ...Object.keys(originalExtras), "systemone", "peer"];
	expect(tools.map((tool) => tool.name).sort()).toEqual([...included, ...Object.keys(laterTools)].sort());
	const get = (name: string) => {
		const tool = byName.get(name);
		if (!tool) throw new Error(`Missing default tool '${name}' in schema budget fixture`);
		return structuredClone(tool);
	};
	for (const [name, limit] of Object.entries({ ...individualLimits, ...originalExtras, ...laterTools }))
		check(name, characters(byName.get(name)!), limit);
	const total = tools.reduce((sum, tool) => sum + characters(tool), 0);
	expect(eager + deferred).toBe(total);
	check("full root including deferred schemas", total, 16_550);
	check("resident schemas including tool_search", eager, 9_300);

	const costs = new Map(included.map((name) => [name, characters(byName.get(name)!)]));
	expect(get("delegate").description).toContain("Review parent edits in the parent checkout.");
	const delegate = delegateBudget(get("delegate"), source);
	costs.set("delegate", delegate.base + delegate.web + delegate.slices);
	const goal = get("goal");
	component(goal, "agent and forge authority", 8, (p) => {
		p.edgeClass!.enum = p.edgeClass!.enum.filter((name) => !["agent.delegate", "forge.write"].includes(name));
	});
	costs.set("goal", check("goal", characters(goal), 417));
	check("create_goal", costs.get("create_goal")!, 177);
	const peer = get("peer");
	component(peer, "peer recovery and checkout scope", 175, (p) => {
		excludeAction(p, "status", "recover_result", "dispose_attempt", "acknowledge");
		delete p.attempt;
		delete p.acknowledgement;
		delete p.review!.properties.newlyModifiedFiles;
		delete p.review!.properties.cwd;
	});
	component(peer, "active peer consultation", 26, (p) => {
		excludeAction(p, "consult");
		delete p.question;
		delete p.recover;
	});
	costs.set("peer", check("peer review and proof", characters(peer), 350));
	const system = get("systemone");
	component(system, "System One vision, locator and worker fit", 925, (p) => {
		excludeAction(p, "vision", "locate");
		delete p.vision;
		delete p.locate;
		delete p.uncertainty!.properties.workerTaskFit;
	});
	costs.set("systemone", check("systemone", characters(system), 932));

	// The old report counted projected parameters and the tool's own first line. Bound the omitted
	// provider-generated argument lists separately, and keep charging them to the current surface.
	const original = new Map(costs);
	let guidanceChars = 0;
	for (const name of ["edit", "write", "task_steps", "task_directory"]) {
		const tool = byName.get(name)!;
		const size = characters({ ...tool, description: tool.description.split("\n", 1)[0]! });
		guidanceChars += costs.get(name)! - size;
		original.set(name, size);
	}
	check("provider argument lists", guidanceChars, 225);
	expect(roundedCost(original.values()), "original aggregate including web and scoped slices").toBeLessThanOrEqual(
		7332,
	);

	const fetch = get("webfetch");
	const fullFetch = characters(fetch);
	const parameters = fetch.parameters as Schema;
	for (const field of ["urls", "extractMain", "outline", "section", "cursor", "query"])
		delete parameters.properties[field];
	parameters.required = ["url"];
	fetch.description = "Fetch a public web page";
	const fetchBase = check("webfetch", characters(fetch), 73);
	check("webfetch navigation", fullFetch - fetchBase, 69);
	// The base includes improvement_loop and parallelWork. Keep even the generated argument lists here.
	costs.set("webfetch", fetchBase);
	costs.set("delegate", delegate.base);
	costs.set("goal", Math.min(330 * 4, costs.get("goal")!));
	costs.set("create_goal", Math.min(84 * 4, costs.get("create_goal")!));
	expect(roundedCost(baseTools.map((name) => costs.get(name)!)), "original base").toBeLessThanOrEqual(4500);
}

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
			const sources = session.agent.state.tools;
			const tools = projectToolsForProvider(sources);
			const report = session.getContextCompositionReport();
			expect(report.tools).toHaveLength(tools.length);
			for (const tool of tools) {
				expect(report.tools.find((row) => row.name === tool.name)?.schemaTokens).toBe(
					Math.ceil(characters(tool) / 4),
				);
			}
			const {
				context,
				decision: { plan },
			} = discloseToolSchemas(model, { tools, messages: [] }, { appendActivated: true });
			expect(plan.mode).toBe("harness");
			const disclosed = context.tools!.reduce((sum, tool) => sum + characters(tool), 0);
			check("first request including the deferred catalog", disclosed, 9650);
			for (const tool of tools) if (tool.neverDefer) expect(plan.eagerToolNames.has(tool.name)).toBe(true);
			const { eagerSchemaCharacters, deferredSchemaCharacters } = plan.metrics;
			checkCatalog(
				tools,
				sources.find((tool) => tool.name === "delegate")!,
				eagerSchemaCharacters,
				deferredSchemaCharacters,
			);
		} finally {
			await session.disposeAndWait();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
