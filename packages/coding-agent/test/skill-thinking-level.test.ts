import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { expect, it } from "vitest";
import { loadSkillsFromDir } from "../src/core/context/skills.ts";
import {
	MODEL_DEFAULT_THINKING_LEVEL_SCHEMA,
	ORCHESTRATION_THINKING_LEVEL_SCHEMA,
} from "../src/core/orchestration/thinking-level-schema.ts";
import { isThinkingLevel } from "../src/core/settings/settings-rules.ts";
import { VALID_THINKING_LEVELS } from "../src/kernel/thinking-level.ts";

it("loads every settings thinking level as a skill hint and ignores invalid hints", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-skill-thinking-"));
	try {
		const values = [...VALID_THINKING_LEVELS, "unsupported", 7];
		for (const [index, value] of values.entries()) {
			writeFileSync(
				join(dir, `level-${index}.md`),
				`---\nname: level-${index}\ndescription: Read a skill hint\nthinking: ${JSON.stringify(value)}\n---\nBody\n`,
			);
		}
		const result = loadSkillsFromDir({ dir, source: "project" });
		expect(result.diagnostics).toEqual([]);
		const loaded = new Map(result.skills.map((skill) => [skill.name, skill.thinking]));
		expect(loaded.size).toBe(values.length);
		for (const [index, value] of values.entries()) {
			const supported = index < VALID_THINKING_LEVELS.length;
			expect(isThinkingLevel(value)).toBe(supported);
			expect(Value.Check(ORCHESTRATION_THINKING_LEVEL_SCHEMA, value)).toBe(supported);
			expect(Value.Check(MODEL_DEFAULT_THINKING_LEVEL_SCHEMA, value)).toBe(
				supported && value !== "off" && value !== "persistent",
			);
			expect(loaded.get(`level-${index}`)).toBe(supported ? value : undefined);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
