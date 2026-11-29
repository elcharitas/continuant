# Continuant agent instructions

Continuant preserves continuity across machine-driven API transitions. Keep the
library small, fast, and independent of application frameworks and databases.

## File layout

- `src/index.ts`: public machine exports.
- `src/machine.ts`: transitions, validation, and public machine types.
- `src/errors.ts`: shared errors.
- `src/effects.ts`: optional durable-effect protocol and executor.
- `test/machine.test.ts`: transition, persistence, and auditing contracts.
- `test/effects.test.ts`: durable-effect recovery contracts.
- `test/database.ts`: SQLite test fixture, not a production database adapter.
- `test/types.ts`: positive and negative type contracts.

## API and dependencies

- Preserve the object API: `defineMachine({ ... })` and `send(tx, command)`.
- Infer row, transaction, identity, state, event, and audit types from callbacks.
  Retain support for explicit type annotations.
- Keep `lock` and `save` in the machine definition. Use the caller's transaction.
- Keep runtime, development, and peer dependencies at zero.
- Do not add ORM imports, database adapters, factories, or registries to the core.
- Keep the public entry points `continuant` and `continuant/effects`.
- Audit payloads are application-defined and typed through the audit hook.

## Transition contracts

- Preserve validation, coordination, authorization, guards, and conditional saves.
- Validate loaded and saved row identity and state.
- Reject patches to identity, state, and prototype fields.
- Borrow transaction, row, input, actor, and payload references. Treat them as
  immutable. Do not add deep copies to the execution path.
- Keep related writes and audit writes in the supplied transaction. Run related
  writes before audit entry construction and audit persistence.
- Infer `auditEntry` output from the machine's audit hook. Reject builders when
  the machine has no audit hook. Calls may omit auditing.
- Propagate failures. The caller must roll back failures and await commit before
  returning success. Continuant does not start or commit database transactions.
- Keep `graph.next` a static lookup. It does not authorize or execute a transition.

## Durable effects

- Preserve application-owned journals, fenced claims, and atomic completion.
- Keep provider calls outside database transactions.
- Reconcile uncertain operations before repeating provider calls.
- Respect provider idempotency retention limits.

## Development commands

- `bun run typecheck`: check source and type contracts.
- `bun test`: run runtime tests.
- `bun run build`: build both public entry points into `dist/`.

`dist/` and `.check/` contain generated output.
