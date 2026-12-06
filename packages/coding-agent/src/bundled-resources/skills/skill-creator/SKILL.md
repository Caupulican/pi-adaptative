---
name: skill-creator
description: "Create, scaffold, validate, and package provider-neutral Pi skills with safe deterministic tooling. Use when the user asks to create a Pi skill, turn a workflow into a bundled or user skill, initialize a SKILL.md directory, validate skill structure, or add references/scripts/assets without provider-specific metadata."
---

# Pi Skill Creator

## How to use the skill

Use this skill for the physical creation and validation of Pi skill packages.
Use `skill-architect` for instruction design, routing quality, Freedom Dial, and
overlap decisions; this skill owns filesystem layout and deterministic gates.

**Freedom Dial: Low Freedom for packaging.** Paths, frontmatter, required
headers, provider neutrality, non-overwrite behavior, and validation have one
correct contract. Skill content may use the Freedom Dial selected by
`skill-architect`.

Create a new skill with:

```bash
node <this-skill-directory>/scripts/init-skill.mjs <skill-name> --path <skills-directory> --resources references,scripts
```

Validate it with:

```bash
node <this-skill-directory>/scripts/validate-skill.mjs <skill-directory>
```

Read [references/pi-skill-contract.md](references/pi-skill-contract.md) before
changing discovery, packaging, or validation rules.

## North Star

Produce one narrow, discoverable, provider-neutral Pi skill whose package is
safe to create, complete enough to route correctly, bounded in context cost,
and validated by executable checks without overwriting user work.

Think before writing, reuse or refine an existing owner when possible, keep the
change surgical, define a testable user outcome, and leave credentials,
destructive changes, publication, and authority expansion to explicit human
approval.

## Core Sections

### 1. Audit ownership first

Search bundled, user, project, plugin, and configured skill roots by name,
description, triggers, and semantic responsibility. Do not create a near-duplicate
skill to avoid editing the existing owner.

Choose one outcome:

- refine the existing skill;
- split a genuinely distinct job with explicit routing boundaries;
- merge competing skills and update callers;
- create a new skill only when no owner fits.

For Pi harness work, final bundled behavior belongs under
`packages/coding-agent/src/bundled-resources/skills/`. User-level files are
temporary migration or validation sources unless the user explicitly requested
a user-only skill.

### 2. Scaffold safely

For interactive user-requested creation, propose the ownership decision,
classification (**reference** vs **task**), invocation posture, and routing
frontmatter draft before writing files. Use `scripts/init-skill.mjs`; do not
hand-create a parallel layout. The initializer:

- accepts only lowercase hyphen-case names;
- creates exactly one direct child of the selected skills directory;
- stages then atomically renames the package;
- refuses an existing destination and never overwrites;
- creates only requested `scripts`, `references`, or `assets` directories;
- writes quoted YAML frontmatter (plus optional `disable-model-invocation` when explicit-only) and the required Markdown spine;
- never creates `agents/openai.yaml` or other provider-specific metadata.

Do not use a broad home/workspace path as the destination. Resolve the exact
skill root first and inspect worktree state when working in a repository.

### 3. Author one job

Use `skill-architect` to classify reference vs task posture and set routing.
Keep the main `SKILL.md` under 500 lines and preferably under 350. Its
frontmatter description is the routing face: front-load the decisive capability
and trigger contexts in the first ~150 characters (1,000 max) without claiming
unrelated domains. For explicit side-effect/task skills, set
`disable-model-invocation: true` (and `argument-hint` on companion prompts).

Use these exact level-two headers in order:

1. `## How to use the skill`
2. `## North Star`
3. `## Core Sections`
4. `## Anti-Patterns`
5. `## Examples`
6. `## Self-Check`
7. `## Known Gaps`

Move heavy or rarely needed knowledge into `references/`, deterministic
checks/automation into zero-dependency Node.js `scripts/*.mjs`, and output
ingredients into `assets/`. Link only resources the skill actually needs and
state when to read or run them.

### 4. Preserve provider and authority neutrality

Pi is multi-provider. Skill behavior belongs in Markdown and deterministic
resources, not `agents/openai.yaml`, provider model names, hidden reasoning, or
one provider's tool protocol. Refer to capabilities by semantic role and adapt
to the active tool surface.

A skill is instruction, not authority. It cannot grant credentials, network
scope, filesystem/process access, destructive actions, settings changes,
publishing, or delegation. Preserve the host's user/session/worker capability
intersection and repository instructions.

For a skill intended for workers, trace its steps and any helper scripts through
the worker's available tools and write scope. Pi filters skills with declared
`effects` out of worker discovery and reads. Declare every external effect the
executor needs. If a checkout-local procedure produces a useful result on its
own, let it end there. For example, a worker can repair a workaround and return
tracker-ready issue text. The parent can file it when authorized. A skill that
itself files the issue still needs its external effects.

### 5. Check the package

Run the structural validator on the completed skill directory and inspect its
diagnostics. For a bundled skill, inspect the resource-copy path and confirm it
includes every linked resource.

### 6. Check discovery for the intended agent

Test routing on natural user phrasing, explicit `/skill:<name>` invocation, an
adjacent negative request that belongs elsewhere, and an ambiguous request. For
a worker skill, check both visibility and access to its instructions. When
tuning or competing on skill quality, run blind before/after evaluation with
`skill-eval`.

Use the validation layers in `references/pi-skill-contract.md` to distinguish
source evidence from an observed session. Follow the owner's permissions for
test maintenance and execution separately.

### 7. Hand off precisely

Report the skill name/path, ownership decision, created resources, focused test
(only if requested), validator result, overlap decision, rejected candidates, and known gaps. Mention
provider neutrality explicitly. Do not claim a skill is installed in an already
released binary until the package was built/released and tested there.

## Anti-Patterns

- Creating a skill before searching existing owners.
- Combining several jobs into a broad expert persona.
- Copying external prompts or exploit catalogues verbatim.
- Generating provider-specific metadata for a multi-provider Pi skill.
- Writing scripts that overwrite existing directories or accept traversal names.
- Keeping large catalogues in `SKILL.md` when a reference is more selective.
- Treating a valid frontmatter parse as proof of useful routing or behavior.
- Claiming bundled source is already installed in a released executable.

## Examples

**New narrow workflow:** no existing skill owns authorized web assessment.
Scaffold `authorized-web-security-audit`, keep the assessment contract in
`references/`, validate, and forward-test an authorized and an unauthorized
prompt (a focused discovery test only if the owner asked for tests).

**Overlap found:** a requested "prompt writer" duplicates `skill-architect`.
Refine that owner instead of creating `prompt-writer`.

**Unsafe name:** `../security` or `Security Review` is rejected by the
initializer. Choose `security-review`; never normalize traversal into a path.

## Self-Check

- Existing skill roots were searched for name and semantic overlap.
- The skill has one job and a discriminating quoted description.
- The initializer created one direct child and overwrote nothing.
- No provider-specific metadata exists.
- Required headers are present in order and `SKILL.md` is under 500 lines.
- Every linked resource exists and has an explicit load/run trigger.
- The validator result, source review and any authorized runtime observations are reported separately.
- Bundled versus installed/released status is reported accurately.

## Known Gaps

- Structural validation cannot prove domain correctness or routing quality.
- The initializer does not install, publish, or enable a skill in a running
  process; reload/restart and package/release steps remain separate.
- Existing third-party skill formats may need a reviewed Pi-native migration
  instead of direct scaffolding.
