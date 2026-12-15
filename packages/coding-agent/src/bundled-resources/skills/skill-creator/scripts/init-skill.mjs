#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALLOWED_RESOURCES = new Set(["assets", "references", "scripts"]);

function fail(message) {
	console.error(`Error: ${message}`);
	process.exitCode = 1;
}

function parseArguments(argv) {
	const [name, ...rest] = argv;
	let outputPath;
	let description;
	let disableModelInvocation = false;
	let resources = [];

	for (let index = 0; index < rest.length; index++) {
		const option = rest[index];
		if (option === "--disable-model-invocation") {
			disableModelInvocation = true;
			continue;
		}
		const value = rest[index + 1];
		if (option === "--path" || option === "--description" || option === "--resources") {
			if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
			index++;
			if (option === "--path") outputPath = value;
			if (option === "--description") description = value;
			if (option === "--resources") resources = value.split(",").filter(Boolean);
			continue;
		}

		throw new Error(`unknown option: ${option}`);
	}

	return { name, outputPath, description, disableModelInvocation, resources };
}

function titleFromName(name) {
	return name
		.split("-")
		.map((part) => part[0].toUpperCase() + part.slice(1))
		.join(" ");
}

function renderSkill(name, description, disableModelInvocation) {
	const title = titleFromName(name);
	const routedDescription =
		description ??
		`Describe the outcome and when to use ${title}.`;
	const invocationLine = disableModelInvocation ? "\ndisable-model-invocation: true" : "";

	return `---
name: ${name}
description: ${JSON.stringify(routedDescription)}${invocationLine}
---

# ${title}

## How to use the skill

Describe the outcome and when this guidance is useful. Name any references or
scripts to use for the current task.

## North Star

Describe the observable outcome and the existing owner.

## Core Sections

### Scope and routing

Describe the inputs and relevant workflow. Add concise literal triggers to
frontmatter when automatic suggestions are appropriate. Add paths only for
relevant working-tree files. Declare any external effects the workflow needs.

### Work and evidence

Describe how to carry out the requested work and assess the result. Follow the
current session's authority for actions, tests, external calls and delegation.

## Anti-Patterns

- List the shortcuts or boundary violations this skill must prevent.

## Examples

Provide one positive routing example and one adjacent negative example.

## Self-Check

- The requested outcome and validation evidence are explicit.

## Known Gaps

- Record what this skill cannot prove or perform.
`;
}

let parsed;
try {
	parsed = parseArguments(process.argv.slice(2));
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}

if (parsed) {
	const { name, outputPath, description, disableModelInvocation, resources } = parsed;
	if (!name || !NAME_PATTERN.test(name) || name.length > 64) {
		fail("skill name must be 1-64 lowercase alphanumeric characters separated by single hyphens");
	} else if (!outputPath) {
		fail("--path is required");
	} else if (description !== undefined && (description.trim().length === 0 || description.length > 1000)) {
		fail("--description must contain 1-1000 characters");
	} else {
		const invalidResource = resources.find((resource) => !ALLOWED_RESOURCES.has(resource));
		if (invalidResource) {
			fail(`unsupported resource directory: ${invalidResource}`);
		} else {
			const parent = resolve(outputPath);
			mkdirSync(parent, { recursive: true });
			const canonicalParent = realpathSync(parent);
			const destination = join(canonicalParent, name);
			if (existsSync(destination)) {
				fail(`destination already exists: ${destination}`);
			} else {
				const stage = join(canonicalParent, `.pi-skill-${process.pid}-${randomUUID()}`);
				try {
					mkdirSync(stage, { mode: 0o700 });
					writeFileSync(join(stage, "SKILL.md"), renderSkill(name, description, disableModelInvocation), {
						encoding: "utf8",
						flag: "wx",
						mode: 0o600,
					});
					for (const resource of [...new Set(resources)].sort()) {
						mkdirSync(join(stage, resource), { mode: 0o700 });
					}
					renameSync(stage, destination);
					console.log(`Created provider-neutral Pi skill: ${destination}`);
				} catch (error) {
					rmSync(stage, { recursive: true, force: true });
					fail(error instanceof Error ? error.message : String(error));
				}
			}
		}
	}
}
