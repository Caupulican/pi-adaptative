---
name: skill-creator
description: "Create, rewrite, merge, or review Pi skills and reusable instructions. Use for skill routing, package scaffolding, validation, or a project-specific verification workflow."
triggers: ["create a skill", "build a skill", "write a skill", "rewrite these skills", "merge skills", "rewrite this skill", "skill routing", "crie uma skill", "reescreva as skills"]
---

# Skill Creator

## How to use the skill

Search the requested scope for an existing owner. Refine or merge an existing skill when it fits. Create a package when the job has no owner. Read [instruction design](references/instruction-design.md) for routing and content decisions. Read [verification workflows](references/verification-workflows.md) when preparing a project-specific way to check an application.

## North Star

Make a focused, discoverable instruction that gives the next agent the context and procedure needed for the requested outcome. Keep capabilities, authority and evidence clear.

## Core Sections

### Design

Name the outcome, inputs, boundaries and observable result. Use concise principles for judgment and precise steps for formats or safety invariants. Put infrequent detail in linked references and use examples that distinguish adjacent requests. Choose automatic discovery or explicit invocation according to the intended workflow. `disable-model-invocation` hides a skill from model discovery and does not itself grant or restrict an effect.

### Package

Read [the Pi skill contract](references/pi-skill-contract.md) for the package format. For a new directory use `node <skill-directory>/scripts/init-skill.mjs <name> --path <skills-directory> --resources references,scripts`. Omit unneeded resource directories. The initializer refuses an existing destination.

Use the existing owner for an edit. Keep frontmatter descriptive and provider-neutral. Declare external `effects` needed by the skill. Workers cannot discover skills with declared effects. A skill never grants access beyond the session's authority.

### Verify and hand off

Run `node <skill-directory>/scripts/validate-skill.mjs <skill-directory>` when permitted and review its diagnostics. Inspect referenced files and callers. Use `skill-eval` for a controlled comparison when it is needed and authorized. Maintain tests as appropriate and execute them only when requested. Report the path, ownership decision, evidence and unverified behavior. Bundled source is not proof that an installed release contains the change.

## Anti-Patterns

- Creating a duplicate to avoid improving the existing owner.
- Hiding tool capabilities or authority boundaries inside vague prose.
- Treating structural validation as proof of discovery or useful behavior.
- Running a model trial or application verification without the required authorization.

## Examples

A reusable checkout review belongs in an existing review skill when one owns the same outcome. A new `verify-app` skill can document launch, observation and cleanup for a specific application.

## Self-Check

The description identifies the job and its triggers. Instructions match available tools. Linked resources exist. Validation and unrun checks are distinguished.

## Known Gaps

Static package checks cannot prove model routing, domain correctness or runtime behavior.
