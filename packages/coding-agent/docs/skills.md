> pi can create skills. Ask it to build one for your use case.

# Skills

Skills are self-contained capability packages that the agent loads on-demand. A skill provides specialized workflows, setup instructions, helper scripts, and reference documentation for specific tasks.

Pi implements the [Agent Skills standard](https://agentskills.io/specification), warning about most violations but remaining lenient. Pi allows skill names to differ from their parent directory even though the standard disallows it; that rule is suboptimal for shared skill directories used across multiple agent harnesses.

## Table of Contents

- [Locations](#locations)
- [How Skills Work](#how-skills-work)
- [Skill Commands](#skill-commands)
- [Skill Structure](#skill-structure)
- [Frontmatter](#frontmatter)
- [Validation](#validation)
- [Example](#example)
- [Skill Repositories](#skill-repositories)

## Locations

> **Security:** Skills can instruct the model to perform any action and may include executable code the model invokes. Review skill content before use.

Pi loads skills from:

- Global:
  - `~/.pi/agent/skills/`
  - `~/.agents/skills/`
- Project:
  - `.pi/skills/`
  - `.agents/skills/` in `cwd` and ancestor directories (up to git repo root, or filesystem root when not in a repo)
- Packages: `skills/` directories or `pi.skills` entries in `package.json`
- Settings: `skills` array with files or directories
- CLI: `--skill <path>` (repeatable, additive even with `--no-skills`)

Discovery rules:
- In `~/.pi/agent/skills/` and `.pi/skills/`, direct root `.md` files are discovered as individual skills
- In all skill locations, directories containing `SKILL.md` are discovered recursively
- In `~/.agents/skills/` and project `.agents/skills/`, root `.md` files are ignored

With `--no-skills`, Pi offers only explicit `--skill` paths to the model, the profile editor and worker resource catalogs. Loading a package with `--extension` keeps its other resources available and skips its accompanying skills. Profile restrictions still apply to explicit paths.

Unload specific skills with settings filters. Put user-wide filters in `~/.pi/agent/settings.json` or project-specific filters in `.pi/settings.json`:

```json
{
  "disabledResources": {
    "skills": ["trello-fix-release", "project-only-skill"]
  }
}
```

The existing `skills` array also accepts resource patterns: plain entries include local files/directories, `!pattern` excludes matching auto-discovered resources, `+path` force-includes an exact path, and `-path` force-excludes an exact path. `disabledResources.skills` is the explicit reversible unload form. It removes matching skills from vault search and skill commands after reload; an active skill is invalidated before another request can use it.

### Using Skills from Other Harnesses

To use skills from Claude Code or OpenAI Codex, add their directories to settings:

```json
{
  "skills": [
    "~/.claude/skills",
    "~/.codex/skills"
  ]
}
```

For project-level Claude Code skills, add to `.pi/settings.json`:

```json
{
  "skills": ["../.claude/skills"]
}
```

## How Skills Work

1. At startup, Pi reads a bounded frontmatter prefix from each skill. It retains routing metadata, not the body.
2. When the `skill` tool is active, the stable system prompt carries one brief rule: search the vault if, and only if, specialist focus would help. It contains no skill catalog, paths, bodies, or XML wrappers.
3. The agent calls `skill { action: "search", query: "..." }` with a concrete task or exact name. Pi returns up to one eligible match. Exact names and recognized output-format requests resolve locally. With System One enabled, task searches send the query and up to 200 compact eligible headers for semantic ranking. Pi reuses decisive results for two minutes on unchanged inputs and shares identical concurrent requests within the same accounting scope. Local keyword ranking handles disabled, uncertain, or unavailable semantic ranking. A semantic failure or three-second timeout starts a ten-second retry cooldown for that conversation and engine. Keyword search asks for a narrower query when the best matches tie. The conversation retains up to eight selected headers. A separate `load` by exact name admits the body. `/skill:name` performs the same load for the user.
4. The host keeps up to three loaded skills. Each loaded skill's body rides its own hidden durable record in the message stream (kind `active_skill_context:<name>`), cached like any other message. A skill's record is appended when its rendered body changes, or when the request no longer shows its last record in full (a compaction or projection dropped it); loading or unloading one skill never re-sends the others, and otherwise nothing is sent. When a skill leaves, one cleared record says so for that skill. The body never enters the system prompt: a system-prompt change would invalidate the provider's cached prefix for the whole conversation on every load, unload, or expiry.
5. The host moves the skill from `loaded_pending` to `active` on the first provider request. It records monotonic time on provider projections, completed model turns, tool execution; invalidates changed or profile-blocked resources; expires ten minutes of observed inactivity before the next host event. No polling timer runs.
6. Loading another skill can evict a loaded body at the skill count or byte limit. Explicit unload is optional. The host expires and invalidates bodies on its own.

Search publishes a compact name and description. Repeating a search for the same skill reuses its header record. Workers have their own header context, and effectful skills are excluded before worker ranking.

Pi reuses compiled search metadata while the eligible catalog stays the same. When semantic ranking is available, a paraphrase can match the current catalog without a disk scan. A miss can refresh the roots once. The loader reuses parsed frontmatter for unchanged files, and a changed catalog can be ranked again within the original deadline.

Model requests reuse the rendered skill records. Before acceptance and dispatch, Pi still checks that the active profile permits each skill and that loaded files and idle deadlines remain current.

Descriptions are the routing contract. Write narrow descriptions so metadata search can select the most task-specific skill. The `/context` dashboard includes the active request-local body in its estimate without refreshing the skill's activity clock.

Compaction never serializes an active skill body into a summary. The skill record is host-owned request context: provider admission compacts durable history around it, and the host vault offers the record again on the replanned request, so a compacted conversation still carries the active skill. If the fixed envelope still cannot fit, Pi reports an explicit overflow instead of truncating or dropping the skill. Skill-vault state is in memory: `/new`, `/resume`, `/fork`, or a process restart starts a new vault with no selected headers or loaded bodies. `/reload` retains an unchanged eligible skill and invalidates it if the resource changed or became unavailable.

Skills may carry optional resource profile blocks:

```markdown
<resource-profile name="reviewer">
{ "tools": { "allow": ["read", "rg"] } }
</resource-profile>
```

These blocks are JSON config, not instructions. Pi parses only matching profile blocks and strips them from every vault activation.

## Bundled workflows

Pi includes 28 core skills. Enabling the pi-chat extension adds a separate guide for local peer sessions. Bot teams use their own group messages, and delegated workers use the parent’s worker tools. Descriptions explain what each skill does. For automatic suggestions, bundled skills use positive phrases in a `triggers` array. Pi keeps one such workflow suggestion in the conversation. A new suggestion replaces the previous header. A turn with no match clears that suggestion. Neither operation unloads bodies you selected. Asking for a diagram, HTML explainer, video or a first bot team takes priority over incidental subject words. An ordinary request to add tests does not select TDD. Explicit search and exact-name loading remain available.

The phrases are short literal word sequences. Use up to 16 phrases, each with 2–80 characters and at most eight words. A short English or Portuguese negation can suppress a match. Long qualifications and unfamiliar wording can still be missed. An empty array disables automatic phrase and semantic matches. A malformed list produces a warning and is treated as empty. Omitting the field keeps the original discovery behavior for unconfigured skills, including the shared three-header turn limit.

A header is a suggestion. Loading its body makes the guide active. A successful workflow load clears unpinned model selections outside the requested workflow batch. Selecting one member of a previous batch keeps that member and releases its unpinned peers. An ordinary follow-up, such as answering setup questions, keeps the active guide. When space runs short, Pi evicts unpinned model choices first, then unpinned user choices, then pins, oldest first within each group. User pins have the highest priority. A failed load leaves the previous set in place. Pi checks the file’s current name, description, invocation rules, effects and triggers against the catalog before returning the body. Changed metadata requires a refresh. Use unload for a temporary change of focus. Exclude a persistent conflict by name and reason for the session.

| Earlier skill | Current owner |
| --- | --- |
| `critical-thinking-with-agents` | `fan-out-and-review` covers briefing, evidence and review |
| `polish-loop` | `long-run-discipline` covers bounded improvement rounds |
| `write-discoverable-code`, `delete-comment` | `design-before-code` covers naming, ownership and comments |
| `skill-architect`, `verification-skill` | `skill-creator` covers routing, authoring and verification guides |
| `pi-harness-learning` | `harness-self-adaptation` covers observed friction and approved learning |

Update old explicit skill names in local prompts or resource profiles. The `/delete-comment` prompt remains available. For a guided, persistent AI team, ask Pi to [design your first team](bots-and-groups.md#design-your-first-team).

## Skill Commands

Ask Pi to “review the comments in this directory” or use `/delete-comment <path>`. Both can use the comment guidance in `design-before-code`. The worker can correct stale descriptions and preserve required notices without starting an issue-filing workflow.

Skills register as `/skill:name` commands:

```bash
/skill:brave-search           # Load and execute the skill
/skill:pdf-tools extract      # Load skill with arguments
```

Arguments after the command remain the user request. The selected body is injected separately and request-locally.

Toggle skill commands via `/settings` in interactive mode or in `settings.json`:

```json
{
  "enableSkillCommands": true
}
```

## Skill Structure

A skill is a directory with a `SKILL.md` file. Everything else is freeform.

```
my-skill/
├── SKILL.md              # Required: frontmatter + instructions
├── scripts/              # Helper scripts
│   └── process.sh
├── references/           # Detailed docs loaded on-demand
│   └── api-reference.md
└── assets/
    └── template.json
```

### SKILL.md Format

````markdown
---
name: my-skill
description: What this skill does and when to use it. Be specific.
---

# My Skill

## Setup

Run once before first use:
```bash
cd /path/to/skill && npm install
```

## Usage

```bash
./scripts/process.sh <input>
```
````

Use relative paths from the skill directory:

```markdown
See [the reference guide](references/REFERENCE.md) for details.
```

## Frontmatter

Per the [Agent Skills specification](https://agentskills.io/specification#frontmatter-required):

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Max 64 chars. Lowercase a-z, 0-9, hyphens. Unlike the standard, Pi does not require this to match the parent directory because that standard requirement is suboptimal for shared skill directories. |
| `description` | Yes | Max 1024 chars. What the skill does and when to use it. |
| `license` | No | License name or reference to bundled file. |
| `compatibility` | No | Max 500 chars. Environment requirements. |
| `metadata` | No | Arbitrary key-value mapping. |
| `allowed-tools` | No | Space-delimited list of pre-approved tools (experimental). |
| `paths` | No | Working-tree globs the skill is for (a YAML list, or a comma-separated string; commas inside `{a,b}` stay in the glob), for example `["src/**/*.ts", "*.rs"]`. A pattern without a slash matches in any directory. Up to 16 patterns of at most 200 characters; absolute, negated and over-limit entries are ignored with a load warning. See [Path-scoped skills](#path-scoped-skills). |
| `disable-model-invocation` | No | When `true`, skill is hidden from model search and cannot be model-loaded. Users may still use `/skill:name`. For full project/user unload, prefer `disabledResources.skills` in settings. |

### Path-scoped skills

A skill that declares `paths` ranks higher in `skill { action: "search" }` when the session's recent file work matches one
of its globs, and the result carries a `[matches these paths]` marker. The host records the files the session's path-scoped
tool calls name (read, edit, write, search and similar; the 64 most recent, relative to the working directory, aliases
expanded) as the calls start, so no model cooperation is needed. The match only reorders skills the query already matched;
it never adds a candidate, loads a skill, or makes a model call. A skill without `paths` ranks as before.

A query that demands one output format with a producing phrase ("make a diagram", "explain it in HTML", "explainer video",
"draw how it flows") lists the matching bundled `explain-*` skill first with a `[recommended]` marker. The bare format word
is not a demand ("html parsing bug" names a topic), and a query that demands several formats gets no marker.

### Name Rules

- 1-64 characters
- Lowercase letters, numbers, hyphens only
- No leading/trailing hyphens
- No consecutive hyphens
Pi does not require the name to match the parent directory. The Agent Skills standard does, but that requirement is suboptimal for shared skill directories used by multiple tools.

Valid: `pdf-processing`, `data-analysis`, `code-review`
Invalid: `PDF-Processing`, `-pdf`, `pdf--processing`

### Description Best Practices

The description determines when the agent loads the skill. Be specific.

Good:
```yaml
description: Extracts text and tables from PDF files, fills PDF forms, and merges multiple PDFs. Use when working with PDF documents.
```

Poor:
```yaml
description: Helps with PDFs.
```

## Validation

Pi validates skills against the Agent Skills standard. Most issues produce warnings but still load the skill:

- Name exceeds 64 characters or contains invalid characters
- Name starts/ends with hyphen or has consecutive hyphens
- Description exceeds 1024 characters

Unknown frontmatter fields are ignored.

**Exception:** Skills with missing description are not loaded.

Name collisions (same name from different locations) warn and keep the first skill found.

## Example

```
brave-search/
├── SKILL.md
├── search.js
└── content.js
```

**SKILL.md:**
````markdown
---
name: brave-search
description: Web search and content extraction via Brave Search API. Use for searching documentation, facts, or any web content.
---

# Brave Search

## Setup

```bash
cd /path/to/brave-search && npm install
```

## Search

```bash
./search.js "query"              # Basic search
./search.js "query" --content    # Include page content
```

## Extract Page Content

```bash
./content.js https://example.com
```
````

## Skill Repositories

- [Anthropic Skills](https://github.com/anthropics/skills) - Document processing (docx, pdf, pptx, xlsx), web development
- Add repository-specific skills under `~/.pi/agent/skills/` or `.pi/skills/` and review every third-party skill before use.
