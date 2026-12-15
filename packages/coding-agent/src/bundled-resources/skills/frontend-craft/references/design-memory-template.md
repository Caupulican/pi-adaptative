# Design Memory Template (`DESIGN.md`)

Use this optional template when a design record is requested or the project already maintains one. Keep it in the project's established location. The static gate can read a supplied record through `--design` when execution is permitted.

```markdown
# DESIGN

- archetype: app
- theme: cold-tool.css

## Rejections & Rules

ban: backdrop-filter
ban: linear-gradient(135deg
ban-text: Get started
ban-text: AI-powered
verb: Delete != Remove, Trash
freq: !important <= 0
freq: shadow <= 2
ignore: R01
```

## Directive Syntax

| Prefix | Meaning | Example |
| :--- | :--- | :--- |
| `ban:` | Disallow substring or pattern in HTML/CSS (`D01` error) | `ban: gradient` |
| `ban-text:` | Disallow phrase in visible copy (`D02` error) | `ban-text: Revolutionize` |
| `verb:` | Declare one canonical verb and forbidden synonyms (`D03` error) | `verb: Copy != Duplicate, Clone` |
| `freq:` | Cap occurrence count across combined HTML+CSS (`D04` error) | `freq: !important <= 0` |
| `ignore:` | Suppress noisy rule codes on legacy pages | `ignore: R01, M02` |
