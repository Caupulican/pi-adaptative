---
name: n-plus-2-architecture
description: "Review data layout, allocation, and growth on a performance-sensitive path. Use for a requested performance investigation or design involving repeated scans, growing history, buffering, batching, or bounded memory."
triggers: ["allocation hot path", "memory layout", "hot path performance", "reduce allocations", "data locality", "reduzir alocações"]
---

# N+2 Architecture

## How to use the skill

Identify the workload, current ownership, and hot path before proposing a change. Apply these principles when they fit the measured or observed problem.

## North Star

Keep work and memory proportional to the useful input and the required retained state.

## Core Sections

- Trace how cost grows with new input and retained history. Look for repeated full scans, copies, and rebuilds.
- Choose bounded buffers, incremental updates, batching, or pooling where their lifecycle and limits are clear.
- Define who owns activation, mutation, release, and eviction. Preserve ordering, concurrency, and failure behavior.
- Validate at trust boundaries and handle internal missing data according to the domain contract.
- Use available measurements and permitted static checks. Run local performance trials only with the user's authorization.

## Anti-Patterns

- Introducing a pool or cache without a bound or invalidation rule.
- Assuming a linear-time design is faster without evidence from the relevant workload.
- Trading correctness or authority boundaries for fewer allocations.

## Examples

A queue that rescans all completed entries for every append may retain a cursor and process only newly eligible entries, provided pruning and restart preserve its ordering.

## Self-Check

- What grows with total history and what grows with new input?
- Are memory bounds and lifecycle ownership explicit?
- What evidence supports the performance claim?

## Known Gaps

The best data structure depends on workload and platform. This skill does not itself measure performance.
