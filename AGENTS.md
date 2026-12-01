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
- `src/effects.ts`: optional durable-effect definition, storage, and executor.
- `src/effect-protocol.ts`: private machine-to-effect integration.
- `src/lifecycle.ts`: asynchronous lifecycle tracking and success dispatch.
- `test/machine.test.ts`: transition, persistence, and auditing contracts.
- `test/effects.test.ts`: durable-effect recovery contracts.
- `test/machine-effects.test.ts`: declared effects and dispatch boundaries.
- `test/contracts.test.ts`: generated transition and fingerprint contracts.
- `test/interleavings.test.ts`: concurrency and recovery schedules.
- `test/mutations.ts`: selected defects that the test suite must catch.
- `test/database.ts`: SQLite test fixture, not a production database adapter.
- `test/types.ts`: positive and negative type contracts.

## API and dependencies

- Preserve the object API: `defineMachine({ ... })` and `send(tx, command)`.
- Infer row, transaction, identity, state, event, and audit types from callbacks.
  Retain support for explicit type annotations. Treat long generic workarounds
  for ordinary definitions as inference defects, including machines that mix
  events with and without effects.
- Keep `lock` and `save` in the machine definition. Use the caller's storage context.
  `tx` is an application-owned storage context with no imposed shape.
- Keep runtime, development, and peer dependencies at zero.
- Do not add ORM imports, database adapters, factories, or registries to the core.
- Keep the public entry points `continuant` and `continuant/effects`.
- Audit payloads are application-defined and typed through the audit hook.
- Enforce configuration dependencies through types. Do not add explicit
  rejection fields or runtime guards solely for removed options.

## Transition contracts

- Preserve validation, coordination, authorization, guards, and conditional saves.
- Validate loaded and saved row identity and state.
- Reject patches to identity, state, and prototype fields.
- Borrow transaction, row, input, actor, and payload references. Treat them as
  immutable. Do not add deep copies to the execution path.
- Keep all related business writes in `create` or `save` and audit writes in the
  supplied storage context. Do not restore a separate `writeRelated` flow.
- Prepare declared effects after validating the writer result, before audit and
  final checks. Failed requirements must prevent the success hook.
- Infer `auditEntry` output from the machine's audit hook. Reject builders when
  the machine has no audit hook. Calls may omit auditing.
- Propagate failures. The caller owns storage consistency. Database transactions
  must roll back failures and await commit before returning success. Continuant
  does not start or commit database transactions.
- Keep `graph.next` a static lookup. It does not authorize or execute a transition.

## Durable effects

- Declare event `effects`; provide `onTransitionSuccess` to call or retain
  `dispatch` according to application storage rules. Do not infer commit.
- Keep effect execution methods private. Do not add public `prepare`, `run`,
  claim, or settlement methods, a transaction runner, or a background worker.
- Route outcomes through event-binding `onResult` commands. Keep storage out of
  command builders and send through the current or configured target machine.
- Preserve application-owned storage, fenced claims, and atomic outcome/command
  writes. `save` must await `apply(tx)` within its accepted atomic storage boundary.
- Keep provider calls outside machine lifecycles and open database transactions.
  Immediate stores need no commit step; dispatch when their writes are ready.
  Preserve asynchronous ancestor tracking without blocking unrelated work.
- Generate fingerprints and provider keys internally. Effect IDs and snapshots
  come from event builders and must describe stable logical work.
- Reconcile uncertain operations before repeating provider calls.
- Respect provider idempotency retention limits from the first claim.
- Completed command retries recover existing preparations; they must not create
  missing effect records.

## Skills and documentation

- `skills/continuant/SKILL.md` routes application tasks to focused references.
- `skills.sh.json` points skill discovery at `skills/`; npm includes that folder.
- Keep references aligned with public types and the installed-version contract.
  Do not replace the README proposition when shortening examples or prose.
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
