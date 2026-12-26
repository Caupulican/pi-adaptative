---
name: code-security-review
description: "Review diffs and code boundaries for untrusted input flows, path escapes, secret exposure, and supply-chain or hook-bypass risks."
triggers: ["code security review", "diff security review", "secret scan", "supply chain review", "revisão de segurança de código", "varredura de segredos"]
---

# Code Security Review

## How to use the skill

Use for reviewing diffs, pull requests, or local code boundaries for concrete security defects. This skill covers source-level boundary review: it is distinct from `authorized-web-security-audit` (reviewing an existing web assessment report) and `secure-agent-tool-surfaces` (designing agent-tool permission contracts and approvals).

## North Star

Every untrusted input is traced to its side effect, filesystem and trust boundaries hold on every supported platform, and findings are reported without exposing sensitive values or claiming unrun checks passed.

## Core Sections

### Trace untrusted input boundaries

- Map each changed path as `source -> parser -> validator -> side effect`.
- Verify authentication and authorization execute at the owning boundary before state mutation or sensitive reads.
- Check for command injection, SQL/query interpolation, HTML/template injection, prototype pollution, unsafe deserialization, SSRF, and missing size, depth, or timeout bounds.
- Reject unknown fields, wrong types, and out-of-range values before passing data to downstream helpers.

### Enforce portable filesystem containment

- Reject `..` segments, absolute path overrides, drive-letter or UNC confusion, and null bytes before joining paths.
- Resolve and verify real containment so symlinks cannot escape the intended root; inspect entries with `lstat` before following links or recursively deleting.
- Reject Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`) and trailing dots or spaces when writing user-controlled filenames.
- Create sensitive temporary files and directories with private permissions (`0o600` files, `0o700` directories) inside an owned root rather than predictable shared paths.

### Report secrets safely

- Report findings using only `file:line` and the rule label or secret class.
- Never print secrets, tokens, or credentials.
- Never echo raw matched lines, partial prefixes/suffixes, or private config values in findings, diffs, logs, or review summaries.
- Check whether error handlers, telemetry, or debug dumps accidentally attach full request bodies, headers, or environment maps.

### Review supply-chain and hook-bypass risks

- Inspect added or modified dependencies, install/postinstall lifecycle scripts, local `file:` references, and unpinned download URLs or floating git refs.
- Flag git hook bypasses (`--no-verify`, overridden hook directories, disabled linters/checks) and changes that weaken CI or repo-gate scripts.
- Verify host trust policy cannot be escalated by repo-local configuration files, untrusted project scripts, or environment overrides.

### Keep verification status honest

- Mark any unrun security scanner, dynamic check, fuzz run, or test suite as `NOT RUN`, never `PASS`.
- Separate confirmed defects (traced source-to-sink in code) from defense-in-depth notes and unverified runtime assumptions.

## Anti-Patterns

- Pasting a matched secret value or raw line into a finding to "prove" detection.
- Checking `path.startsWith(root)` without a trailing path separator or symlink resolution.
- Treating a clean diff review as proof that unrun dependency, container, or runtime checks passed.
- Confusing report-only document review (`authorized-web-security-audit`) with active code-boundary inspection.

## Examples

Safe finding format and containment check:

```text
HIGH · src/config/loader.ts:42 · path-escape-symlink
  source -> sink: request.name -> path.join(baseDir, name) -> writeFileSync
  gap: missing trailing separator check and realpath/lstat containment before write.
  fix: reject reserved/absolute/traversal segments, verify realpath stays inside baseDir + sep.

HIGH · src/hooks/publish.ts:19 · secret-logging-risk
  location only (no matched value echoed)
  gap: full header map passed to error logger on non-2xx response.
  fix: log status code and request id only.

Checks:
  static source trace: done
  automated scanners/tests: NOT RUN
```

## Self-Check

- Did you trace every changed untrusted input from `source -> parser -> validator -> side effect`?
- Do filesystem checks cover traversal, absolute paths, symlinks, Windows reserved names, and private temp permissions?
- Are all secret-related findings strictly `file:line` plus rule label, with zero echoed values or raw lines?
- Did you check lifecycle scripts, `file:` deps, unpinned fetches, hook bypasses, and repo-local trust escalation?
- Are unrun checks explicitly marked `NOT RUN`?

## Known Gaps

Source review cannot inspect transitive binary artifacts, deployed secrets, live server headers, or runtime IAM policies without authorized evidence. State those areas as unverified rather than clear.
