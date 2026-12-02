---
name: continuant
description: Build or review machine-driven APIs with Continuant, including transitions, business requirements through ensures, command idempotency, and durable effects. Use when adding or changing Continuant usage in an application.
---

# Build with Continuant

Continuant is a machine-driven API that makes business rules provable within declared boundaries. The code itself is the proof, requiring fewer tests and no separate proofs, with invariants and API requirements defined through `ensures`.

## Read the installed contract

Check the application's installed `continuant/package.json` and its exported TypeScript declarations before choosing an API shape. The package ships types, comments, and implementation in `src/index.ts`, `src/machine.ts`, and `src/effects.ts`. Start with relevant declarations; read the execution code when needed to understand behavior.

These references describe the version shipped with this skill. If an independently installed skill and package disagree, follow the installed package contract. Resolve the version difference before using newer options; do not combine API generations.

## Choose the work

- For transitions, persistence, creation, queries, or command retries, read [machines](references/machines.md).
- For validation, authorization, invariants, or business result requirements, read [requirements](references/requirements.md).
- For external provider work, recovery, or business handoff, read [effects](references/effects.md).

## Keep the machine in control

- Define transitions with `defineMachine({ ... })` and execute them with `machine.send({ tx, ...command })`.
- Show definition fields explicitly in examples.
- Start with inferred factory calls. Supply types at data boundaries such as `lock`, effect `input`, or the audit entry hook. Do not repeat inferred types across callbacks or default to a long machine generic signature. Report an inference failure rather than hiding it with casts.
- Treat `tx` as the application's storage service. It can be a database transaction, an in-memory store, or another valid object.
- Express requirements through machine callbacks rather than building a second transition executor around `send`.
- Keep related business writes in `create` or `save`, and keep audit writes in the same supplied context.
- Declare effect bindings as event `effects`, preserving transactional preparation and `onResult`. The success hook receives effect names and transition facts without `tx`. After commit, execute prepared work with `effect.send({ id, machine })`, directly or from an application queue. Explicit `effect.send({ id, input })` invokes the handler without the machine-backed guarantees. Keep provider handlers free of storage contexts.
- Use integration checks for expected business output and storage behavior where needed. Runtime checks enforce the declared boundaries; separate proof files are unnecessary.

## Finish

Run the application's relevant type check and existing checks for the change. Verify that failed requirements stop execution and that the storage integration handles failure correctly. Report what ran and anything that remains unchecked.
