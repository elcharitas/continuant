# Requirements through code

Read [adoption and guarantee ownership](adoption.md) when replacing an existing implementation. Turn the business requirement into a callback at the boundary it describes. Keep the requirement in the machine so every execution follows it.

| Requirement | Express it with |
| --- | --- |
| Accept only valid input | `input` parser/schema or `validateInput` |
| Permit only allowed actors | Shared or event `authorize` |
| Require a condition before writing | Shared or event `guard` |
| Require persisted facts before and after writing | `observe` and named `invariants` |
| Require a particular transition result | Event `ensures` using `before`, `after`, and saved `row` |
| Require a particular query result | Query `ensures` |

## Input and access

Continuant calls the configured validator; the application defines what is valid. A parser function is sufficient for simple inputs; existing schema protocols also work. A thrown parser error stops execution before storage callbacks. `validateInput` overrides schema parsing when supplied.

Authorization and guards can be asynchronous. Throw to reject an operation; returning `false` from these callbacks does not reject it. Shared authorization precedes event authorization. Shared guards precede event guards. Put access rules in `authorize`, including access needed on completed retries. Guards describe fresh-operation preconditions and do not run for a handled retry.

## Observe persisted facts

Configure `observe` when using machine invariants or event `ensures`. Read the application state that establishes the requirement through your callbacks. Return stable values; an object later mutated by a writer cannot represent the original `before` observation.

Invariants run before guards and after all writes. Event `ensures` runs after the writer, effect preparation, audit, and final invariants. Both require synchronous literal `true`; promises and other truthy values fail. Query `ensures` has the same predicate rule but does not require a machine observer.

For an approval that must preserve an amount, these are the relevant callbacks inside a machine definition:

```ts
observe: ({ id }) => ({ amount: rows.get(id)?.amount }),
invariants: {
  positiveAmount: ({ amount }) => typeof amount === "number" && amount > 0,
},
events: {
  approve: {
    from: ["pending"],
    to: "approved",
    ensures: {
      amountPreserved: ({ before, after }) => before.amount === after.amount,
    },
  },
},
```

`rows` here is an application-owned Map closed over by the callbacks. The callbacks are an excerpt; supply the machine's identity, states, and writers as in the machine reference.

Read stored results rather than flags computed from the requested action. An `eligible` flag followed by an assertion of that flag does not verify a persisted business outcome. Prefer checks about business results or persisted relationships. Continuant already checks the writer's identity and destination.

## Check related writes

For a transfer, observe both balances and verify both persisted deltas after the writer. Updating the debit and credit in `save` keeps them in one transaction; named `ensures` states the required business result. A check on the returned source row alone cannot establish that the destination changed correctly.


## Failure and verification

An `InvariantError` identifies the machine, event, rule, and `before` or `after` phase. Observation failures use `$observe` as the rule and retain their cause. `QueryInvariantError` identifies the query and failed rule. Other application callback errors propagate. Effect validation failures propagate. Machine-backed provider failures follow the uncertainty and reconciliation protocol; direct handler errors propagate.

A failed final check can occur after storage writes. The application must roll back its transaction; an in-memory integration needs its own staging to support rollback.

The code is the proof of the declared execution boundaries. Express the intended business expectations in the callbacks. Use integration checks for expected outcomes, atomic writes, and external contracts where needed; avoid duplicating the transition engine in application tests or adding separate proof documents.
