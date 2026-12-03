# Continuant agent instructions

Continuant is a machine-driven API that makes business rules provable within
declared boundaries. The code itself is the proof, requiring fewer tests and no
separate proofs, with invariants and API requirements defined through `ensures`.
Keep the library small, fast, and independent of frameworks and databases.

These instructions cover maintaining Continuant. For building an application,
use [the Continuant skill](skills/continuant/SKILL.md) and its relevant references.

## File layout

- `src/index.ts`: public machine exports.
- `src/machine.ts`: transitions, validation, and public machine types.
- `src/errors.ts`: shared errors.
- `src/effects.ts`: optional durable effect definition, storage, validation, and execution.
- `src/effect-protocol.ts`: private machine-to-effect integration.
- `src/lifecycle.ts`: asynchronous lifecycle tracking and success notifications.
- `test/machine.test.ts`: transition, persistence, and auditing contracts.
- `test/effects.test.ts`: durable effect validation, recovery, and settlement contracts.
- `test/machine-effects.test.ts`: declared effects and success notification boundaries.
- `test/contracts.test.ts`: generated transition and fingerprint contracts.
- `test/interleavings.test.ts`: concurrency and recovery schedules.
- `test/mutations.ts`: selected defects that the test suite must catch.
- `test/database.ts`: SQLite test fixture, not a production database adapter.
- `test/types.ts`: positive and negative type contracts.

## API and dependencies

- Preserve the object API: `defineMachine({ ... })` and `send({ id, event, actor, input })`.
- Infer row, input, identity, state, event, and audit types from callbacks.
  Retain support for explicit type annotations. Treat long generic workarounds
  for ordinary definitions as inference defects, including machines that mix
  events with and without effects.
- Keep `lock` and `save` in the machine definition. The application owns persistence.
  Input is optional and application-defined, with no required storage handle.
- Keep runtime, development, and peer dependencies at zero.
- Do not add ORM imports, database adapters, factories, or registries to the core,
  apart from the optional `defineQuery` inference helper.
- Keep the public entry points `continuant` and `continuant/effects`.
- Audit payloads are application-defined and typed through the audit hook.
- Enforce configuration dependencies through types. Do not add explicit
  rejection fields or runtime guards solely for removed options.

## Transition contracts

- Preserve validation, coordination, authorization, guards, and conditional saves.
- Validate loaded and saved row identity and state.
- Reject patches to identity, state, and prototype fields.
- Borrow row, input, actor, and payload references. Treat them as
  immutable. Do not add deep copies to the execution path.
- Keep all related business writes in `create` or `save` and audit writes in the
  supplied storage context. Do not restore a separate `writeRelated` flow.
- Report declared effect names after auditing and final checks succeed.
  Failed requirements must prevent the success hook.
- Infer `auditEntry` output from the machine's audit hook. Reject builders when
  the machine has no audit hook. Calls may omit auditing.
- Propagate failures. The caller owns storage consistency. Database transactions
  must roll back failures and await commit before returning success. Continuant
  does not start or commit database transactions.
- Accept application-defined state values and match ordinary objects and arrays by contents.
  Native runtime objects use reference identity.
  Declaration order defines rank; reject backward edges at definition time.
  Preserve self transitions, enum inference, and null/undefined state values.
  Use the exported `absent` marker when null is itself a declared state.
- Keep `graph.next` a static lookup. It does not authorize or execute a transition.

## Durable effects

- Declare event effect bindings with operation input builders and `onResult`.
  Prepare records in the machine transaction before auditing and final checks.
- Require `onTransitionSuccess` for declared effects. It receives saved facts
  and effect names, without tx or a dispatcher. It does not establish commit.
- Public `effect.send({ id, machine })` executes or recovers prepared work using
  the declaring machine's stored binding, without transition replay.
- Public `effect.send({ id, input })` validates and invokes directly, without
  storage execution guarantees or machine result routing. The modes exclude
  each other, and neither send form accepts tx.
- Preserve effect storage, fenced claims, stable fingerprints and provider keys,
  reconciliation before uncertain retries, and idempotency retention limits.
- Route machine-backed outcomes through binding `onResult` commands. Storage
  must await `apply({ input })` inside the same accepted atomic outcome boundary.
- Provider `handle` receives validated input and execution metadata, never tx.
  Keep transactional preparation separate from provider execution after commit.
- Preserve asynchronous ancestor tracking without blocking unrelated work.
- Completed command retries recover existing preparations; they cannot create
  missing records. Keep claim, preparation, and settlement methods private.
- Pass validated input unchanged through lifecycle callbacks.
  Do not reserve tx or require storage in machine inputs.
  Do not add a separate public effect executor, registry, or background worker.

## Skills and documentation

- `skills/continuant/SKILL.md` routes application tasks to focused references.
- `skills.sh.json` points skill discovery at `skills/`; npm includes that folder.
- Keep references aligned with public types and the installed-version contract.
  Do not replace the README proposition when shortening examples or prose.
- Show definition fields explicitly in consumer examples.
- Start consumer examples with inferred factory calls and typed storage/audit
  boundaries. Do not normalize repeated callback casts or generic lists.
- Keep examples small. In-memory storage is valid. Avoid elaborate provider
  adapters or invented application services in examples.

## Development commands

- `bun run lint`: check source, tests, and package configuration.
- `bun run typecheck`: check source and type contracts.
- `bun test`: run runtime tests.
- `bun run test:mutations`: verify selected semantic defects are caught.
- `bun run build`: build both public entry points into `dist/`.

Run checks relevant to the change. Add mutation cases for distinct execution
guarantees rather than increasing the count without a reason.

`dist/` and `.check/` contain generated output.
