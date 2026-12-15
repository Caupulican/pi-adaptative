# Pi skill package contract

## Package and frontmatter

A package has a `SKILL.md` and may include `references/`, `scripts/` and `assets/`. For this creator's scaffold and structural validator, use a lowercase hyphenated name matching the directory, at most 64 characters, and a double-quoted description of 1–1000 characters. These are creator conventions. Pi's general loader allows a name that differs from its parent directory and accepts descriptions up to 1024 characters.

```yaml
---
name: example-skill
description: "Describe the outcome and when this guidance helps."
triggers: ["create a report", "review a report"]
paths: ["reports/**/*.md"]
effects: ["network"]
disable-model-invocation: false
---
```

Only `name` and `description` are needed in frontmatter. Choose optional fields for the actual workflow. Do not copy the example's network effect or triggers into an unrelated skill.

## Discovery and scope

Write a specific description for explicit skill search. Optional `triggers` select positive literal phrases for automatic suggestions. A phrase has 2–80 characters, at most eight words, and contains letters or numbers, spaces, apostrophes or hyphens. Use at most 16 phrases. Pi can suppress a match for a nearby short negation. Omitted triggers retain legacy discovery behavior. An empty or malformed list disables automatic phrase and semantic matches for that skill, while explicit search and exact-name loading remain available. Invalid lists produce a warning. A suggestion is a header, not an activated body.

Optional `paths` are working-tree globs that can improve explicit search ranking when recent file work matches. They do not activate the skill. Pi accepts up to 16 relative, non-negated patterns of at most 200 characters each.

`disable-model-invocation: true` hides the skill from model search and loading. The user can still invoke `/skill:name`. Choose it when explicit user invocation is the intended posture, not merely because a workflow can have effects.

`effects` describes effects beyond the working tree. Recognized values are `external-write`, `network`, `external-binary` and `secret`. A nonempty recognized list excludes a skill from worker discovery and reads. Unknown values produce warnings and are not recognized effects, so verify spelling. These fields route guidance and do not grant permission, credentials or capabilities. An absent or empty effect list declares no external effects. Respect the session's authority for every action.

## Structure and resources

The creator's static validator checks these seven headers in order and requires each section to have a body.

1. `## How to use the skill`
2. `## North Star`
3. `## Core Sections`
4. `## Anti-Patterns`
5. `## Examples`
6. `## Self-Check`
7. `## Known Gaps`

Keep the main file under 500 lines and link selectively to detailed references or scripts. Relative resource links must stay within the package. Use bounded scripts appropriate to their documented purpose. Do not put credentials or private runtime state in the package.

The validator checks the package shape, description quoting, line bound, header order, selected provider-specific patterns and resource links in `SKILL.md`. It does not validate trigger or effect semantics, inspect every possible link, prove routing quality or run the workflow. Inspect those separately against Pi's loader and the requested task.

## Verification and ownership

Review the owning skills, callers and linked resources. Check the package structurally when permitted. Maintain tests when useful and run them only when the owner explicitly requests local execution for the current task. Discovery trials, application runs and model evaluations require their own applicable authorization. Report source evidence separately from observed runtime behavior.

`skill-creator` owns instruction design and package guidance. `harness-self-adaptation` routes evidenced learning to an appropriate owner. Use `deduplicate-by-evidence` when overlap needs a separate investigation.
