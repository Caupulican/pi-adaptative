import { describe, expect, it } from "vitest";
import { createKnowledgeTool } from "../src/core/memory/knowledge-tool.ts";
import { REVIEW_SYSTEM_PROMPT } from "../src/core/proactivity/proactivity-review.ts";
import { executeBoundedRepoRead } from "../src/core/tools/bounded-repo-read.ts";
import { boundedRepoReadSchema, createRepoReadToolDefinition, repoReadSchema } from "../src/core/tools/repo-read.ts";
import type { ReadOperation } from "../src/core/util/read-operation-context.ts";
import { bashSchema } from "../src/kernel/tool-contracts/bash-schema.ts";

describe("bounded internal tool schemas and guidance", () => {
	it("documents bash timeout as seconds (not milliseconds) with max 3600", () => {
		const desc = (bashSchema.properties.timeout as { description?: string }).description ?? "";
		expect(desc).toContain("seconds");
		expect(desc).toContain("not milliseconds");
		expect(desc).toContain("3600");
	});

	it("uses discriminated boundedRepoReadSchema only when readOperation is set", () => {
		const unbounded = createRepoReadToolDefinition(".");
		expect(unbounded.parameters).toBe(repoReadSchema);

		const bounded = createRepoReadToolDefinition(".", {
			readOperation: () => ({}) as ReadOperation,
		});
		expect(bounded.parameters).toBe(boundedRepoReadSchema);
		expect(bounded.description).toContain("do NOT pass `.`");
		expect(bounded.description).not.toContain("blame,");

		const schemaJson = JSON.stringify(bounded.parameters);
		expect(schemaJson).not.toContain('"blame"');
		expect(boundedRepoReadSchema.anyOf).toHaveLength(2);
		expect(boundedRepoReadSchema.anyOf[0]?.required).toContain("paths");
		expect(boundedRepoReadSchema.anyOf[0]?.properties.revisions).toBeDefined();
		expect(boundedRepoReadSchema.anyOf[1]?.required ?? []).not.toContain("paths");
	});

	it("explains required vs optional bounded repo_read paths in errors and proactivity prompt", async () => {
		await expect(executeBoundedRepoRead({} as ReadOperation, { action: "status" }, ".")).rejects.toThrow(
			/status, diff, show, ls-files.*optional for log and rev-parse/i,
		);
		expect(REVIEW_SYSTEM_PROMPT).toContain("status/diff/show/ls-files require explicit literal paths");
		expect(REVIEW_SYSTEM_PROMPT).toContain("log and rev-parse allow optional paths");
	});

	it("splits read-only knowledge tool schema without change and directs callers to search first", async () => {
		const rw = createKnowledgeTool(() => undefined);
		const rwJson = JSON.stringify(rw.parameters);
		expect(rwJson).toContain('"change"');

		const ro = createKnowledgeTool(
			() => ({
				store: {
					revision: () => 1,
					get: () => undefined,
					list: () => [],
					history: () => [],
				},
				scope: { kind: "owner" } as never,
				retrievalEnabled: true,
			}),
			{ readOnly: true },
		);
		const roJson = JSON.stringify(ro.parameters);
		expect(roJson).not.toContain('"change"');
		expect(ro.description).toContain('action:"search"');
		expect("anyOf" in ro.parameters).toBe(true);
		if ("anyOf" in ro.parameters) {
			expect(ro.parameters.anyOf).toHaveLength(4);
			const readBranch = ro.parameters.anyOf.find(
				(branch) => "properties" in branch && branch.properties.action.const === "read",
			);
			const historyBranch = ro.parameters.anyOf.find(
				(branch) => "properties" in branch && branch.properties.action.const === "history",
			);
			expect(readBranch && "required" in readBranch ? readBranch.required : []).toContain("id");
			expect(historyBranch && "required" in historyBranch ? historyBranch.required : []).toContain("id");
		}

		const res = await ro.execute("k1", { action: "read", id: "" as never }, undefined);
		expect("isError" in res && res.isError === true).toBe(true);
		const text = res.content[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain('action:"search"');
	});
});
