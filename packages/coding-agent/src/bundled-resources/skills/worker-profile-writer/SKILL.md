---
name: worker-profile-writer
description: "Create an explicitly requested reusable session-scoped worker preset with profile_create. Use when the task needs a configured worker profile."
triggers: ["create a worker profile", "reusable worker preset", "new worker profile", "crie um perfil de worker"]
---

# Worker Profile Writer

## How to use the skill

Use this skill to create a session-scoped worker profile for an explicit need. Pi owns admission, model availability, resources, budgets and profile persistence. An ordinary worker can start with the inherited configuration.

## North Star

Create the smallest profile that serves the requested task and use the harness-issued identity within its session.

## Core Sections

- Define the task outcome, intended files, evidence and completion boundary.
- Inspect available bases or model and thinking combinations when that information is needed. A missing owner-authored base does not prevent inherited configuration.
- Choose an authorized base and request only the supported model, thinking level, path and tool subset needed. Omitted settings inherit the base. The host owns grants and budgets.
- Use `delegate` with `profile_create`, check the result, and pass the returned profile ID unchanged when delegating. Keep the owner's test and execution permissions in the worker brief.
- Report an unavailable credential, capability or budget accurately. Ask the owner only when the intended profile requires an authority change.

## Anti-Patterns

- Creating a profile for an ordinary inherited worker start.
- Inventing profile IDs or writing profile configuration into the repository.
- Treating model availability as proof of task fitness.
- Expanding tools, resources or budget beyond the authorized base.

## Examples

- Create a reusable research preset with an authorized read-only tool subset when the owner asks for one.
- Start a one-off worker with inherited settings when no reusable preset is needed.

## Self-Check

- Is a session-scoped preset actually needed?
- Are the chosen settings available and within the inherited or selected base?
- Did the harness return the profile ID and did the worker receive the original task boundaries?

## Known Gaps

- A generated profile remains scoped to its session and cannot increase authority.
- Availability alone does not establish that a model is fit for a particular task.
