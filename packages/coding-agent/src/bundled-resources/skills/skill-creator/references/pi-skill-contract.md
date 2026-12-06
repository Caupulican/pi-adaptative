# Pi skill package contract

## Required layout

```text
<skill-name>/
  SKILL.md
  scripts/       optional deterministic automation
  references/    optional selectively loaded knowledge
  assets/        optional output ingredients
```

The directory name and frontmatter `name` are the same lowercase hyphen-case
identifier. Pi bundled skills are provider-neutral; do not add an `agents/`
directory or `openai.yaml`.

## Required frontmatter

```yaml
---
name: narrow-skill-name
description: "Front-loaded action + trigger contexts in first ~150 chars; under 1000 chars total."
disable-model-invocation: true # optional boolean: true for explicit task/side-effect skills
effects: [] # optional worker-safety filter: non-empty excludes worker discovery
---
```

Use one `name`, one quoted, non-empty `description`, and no duplicate keys.
Keep the decisive routing words in the first ~150 characters and the whole
description under 1,000 characters so adjacent skills do not collide.
- **Reference skill** (ambient conventions/standards): omit `disable-model-invocation`.
- **Task / side-effect skill**: consider `disable-model-invocation: true` so it
  triggers explicitly via `/skill:<name>` or a companion prompt with `argument-hint`.

## Required spine

Use these headers once and in order:

1. `## How to use the skill`
2. `## North Star`
3. `## Core Sections`
4. `## Anti-Patterns`
5. `## Examples`
6. `## Self-Check`
7. `## Known Gaps`

The main file must be under 500 lines (preferably under 350), and every required
header must have a non-empty body. Prefer `references/` over a large main file
and push mechanical checks into zero-dependency Node.js `scripts/*.mjs`, without
creating empty documentation merely to satisfy a layout convention.

## Resource rules

- Reference links are relative to the skill directory and must not escape it.
- `scripts/` must be deterministic, bounded, non-destructive by default, and
  portable across supported platforms or explicit about its platform.
- `assets/` are copied/read as data; never hide executable instructions there.
- Do not duplicate the same rule across the main file and references. The main
  file routes to the authoritative detail.
- Do not embed credentials, host-specific paths, provider tokens, or generated
  runtime state.

## Validation layers

The validator checks files statically. Review routing examples against the
description by inspection. Blank-profile discovery, script execution, live
routing trials and package smoke runs need execution permission under the
owner’s policy. Follow that policy separately when maintaining tests and fixtures.

1. `validate-skill.mjs`: package shape, safe name, quoted frontmatter, line
   bound, required header order, provider neutrality, and linked-resource paths.
2. Discovery test: a blank Pi profile finds the bundled skill and its source
   scope is correct.
3. Content contract: the critical behavior and linked resources are present.
4. Script tests: success, malformed input, traversal, collision, and platform
   behavior.
5. Forward and negative routing: natural phrasing, explicit `/skill:<name>`,
   adjacent negative prompts, and ambiguous prompts (`skill-eval` for A/B proof).
6. Package smoke: built/released Pi includes and loads the resources.

## Ownership boundary

`skill-creator` owns package creation and structural validation.
`skill-architect` owns instruction architecture and content quality.
`pi-harness-learning` decides whether a recurring lesson belongs in memory,
skill, prompt, extension, or core source. `deduplicate-by-evidence` resolves
overlap between competing skills.
