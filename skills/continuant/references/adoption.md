# Replace procedural flows with declared guarantees

## Establish the installed API first

Read the package version and exported declarations before adapting application code. Confirm the actual callback shapes, input types, and execution boundaries. Follow those declarations rather than assuming how a state-machine library usually behaves.

## Make the machine the implementation

Start by identifying one entity, its complete business lifecycle, and the actions callers request. Put all valid states and events in one definition. Review uncertainty, retries, and terminal outcomes before selecting callback implementations. Different starting states do not require different definitions of the same machine.

Map each existing condition to its actual boundary. Then move writes into `create` or `save` and remove the replaced procedural path. Calling both the previous transition function and `machine.send` leaves two implementations of the business action.

For example, this approval repeats transition checks around an in-memory write:

```ts
async function approve(id: string, actor: { id: string }) {
  const row = rows.get(id);
  if (!row) throw new Error("Missing request");
  if (actor.id !== "reviewer") throw new Error("Not authorized");
  if (row.status !== "pending") throw new Error("Already processed");
  const saved = { id, status: "approved" as const };
  rows.set(id, saved);
  if (saved.id !== id || saved.status !== "approved") throw new Error("Invalid result");
  return saved;
}
```

Replace that function with the machine and its call. This is a complete example:

```ts
import { defineMachine } from "continuant";

const rows = new Map<string, { id: string; status: "pending" | "approved" }>();
rows.set("42", { id: "42", status: "pending" });

const reviews = defineMachine({
  name: "review",
  key: "id",
  state: "status",
  states: ["pending", "approved"],
  lock: ({ id }: { id: string }) => rows.get(id),
  authorize: ({ actor }) => {
    if (actor.id !== "reviewer") throw new Error("Not authorized");
  },
  save: ({ id, from, to }) => {
    if (rows.get(id)?.status !== from) return;
    const saved = { id, status: to };
    rows.set(id, saved);
    return saved;
  },
  events: { approve: { from: ["pending"], to: "approved" } },
});

const approved = await reviews.send({
  tx: rows,
  id: "42",
  event: "approve",
  actor: { id: "reviewer" },
});
```

The separate missing-row, source-state, returned-identity, and returned-destination checks disappear from the caller. Authorization lives in one callback. The application still supplies its storage write. Keep the conditional source check in that writer: it protects against a storage race that an earlier graph check cannot prevent. A database adapter expresses this through conditional writes or equivalent isolation.

The result state and callback contexts follow from the definition. Annotate storage, parsing, provider, and audit boundaries when information enters the application. Let the remaining callbacks infer their parameters and return types.

## Assign each requirement once

| Requirement | Declare it here | Remove from the surrounding flow |
| --- | --- | --- |
| Caller may request this action | `authorize` | Duplicate permission checks around `send` |
| Fresh execution needs a business precondition | Event `guard` | An eligibility flag followed by a check of that same flag |
| Stored facts must remain valid | `observe` and `invariants` | Separate pre/post wrappers that repeat the invariant |
| The action must change a persisted relationship | Event `ensures` | Assertions on a flag computed from the intended action |
| A named read must return permitted results | Query authorization and `ensures` | A second query executor outside the machine |
| The same logical command must reuse completion | Event `idempotency` and transactional recording | A parallel retry executor around `send` |

Observe actual persisted facts. To verify a transfer, read the two stored balances before and after the writer. Checking `after.transferAllowed === true` only repeats a decision if the writer supplied that flag. It does not establish that the credit reached the other account.

Requirements at independent entry points can still need their own validation. A directly callable provider effect validates its input even if a machine also validates its commands. This protects a separate boundary, rather than repeating transition enforcement.

## Know what the package enforces

| Continuant enforces | Conditions the application must satisfy |
| --- | --- |
| Declared source and destination relation | Declare every valid stored state; `graph.next` alone does not execute requirements |
| Loaded/saved identity and state; protected patch fields | Return the actual loaded or persisted row and implement conditional storage acceptance |
| Callback ordering, awaited writers, and failure propagation | Throw on rejected business requirements and let errors reach the transaction boundary |
| Before/after invariants and event postconditions | Read stable persisted observations; predicates return synchronous literal `true` |
| Optional typed audit execution after writes | Implement the audit hook in the same context; omit the builder when that call needs no audit |
| Generated command fingerprints and completed-command routing | Atomically identify attempts and store the original completed result with business writes |
| Durable effect claims, reconciliation, and recorded settlement | Preserve operation records, conditional versions, and provider idempotency/reconciliation contracts |
| Atomic effect outcome and routed machine command | Storage must await `apply({ input })` within one accepted atomic boundary |
| Success notifications after successful enclosing machine lifecycles | Async context support is needed for ancestor tracking; a machine success is not database commit |

A failed final check does not undo an immediate store's earlier writes. Transactional applications must roll back failures and await commit. Direct `effect.send({ id, input })` deliberately bypasses the prepared-operation guarantees. These conditions remain application responsibilities even when runtime tests pass.

## Use existing storage before proposing schema changes

Inspect the current row model, command history, event log, and operation storage. Determine which durable information they already represent before adding fields, tables, or columns. Callback contracts describe information and atomicity; they do not prescribe a storage layout.

Command retries need a stable key, the generated fingerprint, coordinated attempt metadata, and the original completed result. Effects need their stable ID, validated snapshot, binding identity, generated metadata, ownership state, and recorded outcome. Preserve the full `EffectRecord` contract. Existing records or documents may already hold this information. When they cannot, identify the missing information and consistency boundary before proposing a schema change.

## Model recovery in the same business lifecycle

The [complete payment example](../examples/payment.ts) uses one `order` definition:

| Event | Source | Destination |
| --- | --- | --- |
| `requestPayment` | `pending` | `paymentPending` |
| `paymentUncertain` | `paymentPending`, `paymentUncertain` | `paymentUncertain` |
| `paymentSucceeded` | `paymentPending`, `paymentUncertain` | `paid` |
| `paymentFailed` | `paymentPending`, `paymentUncertain` | `paymentFailed` |

The effect record also tracks execution ownership and uncertainty. The business graph records what uncertainty means to callers; the effect protocol records how to recover provider work. Reconciliation resumes the original operation, and `onResult` selects the existing business event. There is no state-selected machine variant or second implementation of payment completion.

The example uses real SQLite transactions, a generic record store for commands and effects, and a provider fixture that retains its receipt before losing a response. A command retry reuses completion. A fresh application instance then reconciles the same operation and reaches `paid` without another provider call. Definitions use inferred callbacks and explicit fields.

The schema initializes a disposable demonstration. Reuse appropriate existing application storage in an integration. Run it with Bun:

```sh
bun skills/continuant/examples/payment.ts
```

The provider is a local fixture. A real provider integration must implement its own documented idempotency and lookup behavior.

## Verify what remains owned by the application

Application checks should establish business outcomes and integration contracts:

- A failed business write or audit rolls back all related data through the real transaction boundary.
- Conditional storage writes reject stale acceptance and preserve the committed result.
- An accepted provider request can lose its response; the fixture retains the provider receipt so recovery can find it.
- Outcome persistence and the business command succeed or roll back together in the storage adapter.
- Post-commit scheduling can recover if a process exits before queue publication.

The package suite verifies the engine's source-state enforcement, protected patches, callback ordering, and claim protocol. Application tests should focus on their own rules and adapters instead of repeating those engine tests. Retain a test when it protects an application-specific assumption at one of these boundaries.

Finish adoption by examining the resulting implementation, not only passing checks. Remove replaced conditionals, duplicate eligibility flags, retry wrappers, repeated callback types, state-specific definitions, and tests that only repeat package contracts. Keep the storage conditions and external integration checks that make the declared guarantees applicable.
