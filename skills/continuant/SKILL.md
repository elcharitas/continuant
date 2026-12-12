---
name: continuant
description: Build or review machine-driven APIs with Continuant, including transitions, business requirements through ensures, command idempotency, and durable effects. Use when adding or changing Continuant usage in an application.
---

# Build with Continuant

Continuant is a machine-driven API that makes business rules provable within declared boundaries. The code itself is the proof, requiring fewer tests and no separate proofs, with invariants and API requirements defined through `ensures`.

## Read the installed contract

Check the application's installed `continuant/package.json` and its exported TypeScript declarations before choosing an API shape. The package ships types, comments, and implementation in `src/index.ts`, `src/machine.ts`, and `src/effects.ts`. Start with relevant declarations; read the execution code when needed to understand behavior.

These references document the current public API. If a separately distributed skill differs from the installed package, use the package declarations as the contract.

## Adopt by replacement

Read [adoption and guarantee ownership](references/adoption.md) first when introducing Continuant or replacing an existing flow. Make the machine the implementation: declare the complete entity lifecycle, move writes into its callbacks, and remove the previous procedural path. Express each requirement once at its actual boundary.

Inspect existing storage before proposing schema changes. Persistence callbacks prescribe durable information and atomicity, not tables or columns. Use one coherent definition across normal, uncertain, and recovery states. Keep inferred callback types and remove duplicate transition checks and tests that the package already owns.

After adoption, review what disappeared as well as what passes. Retain conditional storage writes, transaction rollback/commit, provider behavior, and post-commit scheduling responsibilities. The [complete transaction example](examples/payment.ts) demonstrates command retries and provider recovery with one machine definition.

## Choose the work

- For transition storage, creation, queries, or command retry details, read [machines](references/machines.md).
- For validation, authorization, invariants, or business result requirements, read [requirements](references/requirements.md).
- For external provider work, recovery, or business handoff, read [effects](references/effects.md).

## Keep the machine in control

- State values may be strings, enums, or objects. Declaration order defines ascending rank; events may remain at the same rank or advance. Backward edges fail at definition time. Ordinary objects and arrays match by contents; native runtime objects use identity. Use `absent` for creation when `null` is a declared state.
- Define transitions with `defineMachine({ ... })` and execute them with `machine.send({ id, event, actor, input })`.
- Show definition fields explicitly in examples.
- Start with inferred factory calls. Supply types at data boundaries such as `lock`, effect `input`, or the audit entry hook. Do not repeat inferred types across callbacks or default to a long machine generic signature. Report an inference failure rather than hiding it with casts.
- For multiple queries that need dependent authorization or result checks, annotate callback parameters inline with `QueryAuthorizationContext` and `QueryContext` at storage boundaries. Keep these definitions inside `queries`; do not extract them to repair inference.
- Input is application-defined and optional. Define it with a callback that validates or transforms values. Do not supply schema objects or parser overrides. Pass the callback's output unchanged through the lifecycle. Do not assume input contains storage. Authors may include a transaction or any other dependency if needed.
- Express requirements through machine callbacks rather than building a second transition executor around `send`.
- Keep related business writes in `create` or `save`, and keep audit writes in the same supplied context.
- Declare effect bindings as event `effects`, preserving transactional preparation and `onResult`. The success hook receives effect names and transition facts and the same parsed input. After commit, execute prepared work with `effect.send({ id, machine })`, directly or from an application queue. Explicit `effect.send({ id, input })` invokes the handler without the machine-backed guarantees. Keep provider handlers free of storage contexts.
- Use integration checks for expected business output and storage behavior where needed. Runtime checks enforce the declared boundaries; separate proof files are unnecessary.

## Finish

Run the application's relevant type check and existing checks for the change. Verify business outcomes and the remaining storage/provider responsibilities. Check that failed requirements reach the application rollback boundary. Report what ran and anything that remains unchecked.
