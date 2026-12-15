---
name: icm-architect
description: "Design or improve an ICM workspace that makes a recurring process, knowledge collection or editable system navigable through files. Use for a requested workspace, context map or change-impact map."
triggers: ["icm workspace", "design an icm", "organize an icm", "workspace icm"]
---

# ICM Architect

## How to use the skill

Identify the work, its entry point and the artifacts people need to find or change. Read [forms](references/forms.md) for the available workspace shapes and [system maps](references/system-map.md) for an editable code or knowledge map. Reuse an existing structure when it already serves the work.

## North Star

Make a workspace that a new reader can navigate through small routing files, explicit contracts and linked evidence. Keep the structure proportional to the work.

## Core Sections

Choose the smallest useful form. A sequential pipeline suits repeated stages, a library suits accumulating records, and a system map suits change impact. Separate stable reference material from run-specific outputs. Give each working folder a clear purpose and identify its inputs, action and outputs. Link to the source of a fact instead of maintaining competing copies. Copy and adapt [templates](assets/templates/) where they help.

For an existing workspace, inventory what is present and what refers to it. Preserve data and references while proposing or making changes within the request. Treat any human review points as requirements of the user's workflow, with their actual authority and timing stated explicitly.

Pi's `pipeline` tool supports `list`, `start`, `status`, `increment` and `abandon`. An increment completes the current stage when its output contains files and no linked open task steps or running tool tasks block it. It then starts the next stage or completes the run. A file's presence does not itself establish quality or human review. Concurrent or branching work may use the available delegation tools when authorized.

Review the entry file and one representative contract as a cold reader. Check paths, ownership, links, inputs, outputs and a relevant change route. [Core guidance](references/core.md) provides further context.

## Anti-Patterns

- Creating a workspace for a one-off task that needs no durable structure.
- Duplicating canonical facts across routing and content files.
- Moving or deleting files without preserving their references and the owner's data.
- Assuming the pipeline tool enforces a human review gate.

## Examples

A recurring report can use research and drafting stages with shared reference material. A codebase map can link object descriptions to processes and affected files.

## Self-Check

A reader can find the entry point, current work, required inputs and expected outputs. The stated workflow matches the host tools and any requested review points.

## Known Gaps

Filesystem structure alone does not coordinate arbitrary concurrent work or prove the quality of an output.
