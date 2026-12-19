import { join } from "node:path";
import { expect, it } from "vitest";
import { loadSkillsFromDir, workerEligibleSkills } from "../src/core/context/skills.ts";
import { createWorkerSkillAccess } from "../src/core/delegation/worker-skill-access.ts";
import { SkillVaultController } from "../src/core/skill-vault.ts";

it("lets a delegated worker read comment guidance through its design owner", async () => {
	const { skills } = loadSkillsFromDir({
		dir: join(import.meta.dirname, "../src/bundled-resources/skills"),
		source: "bundled",
	});
	const parent = new SkillVaultController({ getSkills: () => skills });
	const worker = createWorkerSkillAccess(parent).getSkillReadBroker();
	const name = "design-before-code";

	expect(workerEligibleSkills(skills).some((skill) => skill.name === name)).toBe(true);
	expect((await worker.search(name)).candidates).toMatchObject([{ name }]);
	expect(worker.headers?.previewSkillHeaders()).toMatchObject([{ name }]);
	expect(parent.previewSkillHeaders()).toEqual([]);
	expect(worker.read(name)).toMatchObject({ ok: true, name, body: expect.stringMatching(/comments/i) });
});
