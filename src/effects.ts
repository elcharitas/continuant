import type { Awaitable } from "./machine.js";

export type EffectOutcome<Result> =
	| { readonly status: "succeeded"; readonly value: Result }
	| { readonly status: "failed"; readonly reason: string };

export type Reconciliation<Result> =
	| EffectOutcome<Result>
	| { readonly status: "pending" }
	| { readonly status: "absent" };

// Retries must retain the original identity and borrowed snapshot.
export type EffectOperation<Snapshot> = {
	readonly id: string;
	readonly snapshot: Readonly<Snapshot>;
	readonly idempotencyKey: string;
	readonly fingerprint: string;
	readonly firstAttemptAt: number;
};

export type EffectClaim<Snapshot, Result> =
	| { readonly status: "busy" }
	| { readonly status: "settled"; readonly outcome: EffectOutcome<Result> }
	| {
			readonly status: "claimed";
			readonly operation: EffectOperation<Snapshot>;
			// Each new claim must fence out all older workers.
			readonly token: string;
			readonly recovered: boolean;
	  };

export interface EffectJournal<Tx, Snapshot, Result> {
	// Persist preparation with domain changes in the supplied tx.
	prepare(
		tx: Tx,
		operation: {
			readonly id: string;
			readonly snapshot: Readonly<Snapshot>;
			readonly fingerprint: string;
			readonly idempotencyKey: string;
		},
	): Awaitable<void>;
	// Claim atomically; set firstAttemptAt only on the first claim.
	claim(id: string, now: number, leaseMs: number): Awaitable<EffectClaim<Snapshot, Result>>;
	// Only the current claim token may record an unknown outcome.
	uncertain(id: string, token: string): Awaitable<boolean>;
	// Fence completion and its business writes atomically.
	settle(
		id: string,
		token: string,
		outcome: EffectOutcome<Result>,
		complete: (tx: Tx) => Awaitable<void>,
	): Awaitable<boolean>;
}

export function defineDurableEffect<Snapshot, Result, Tx>(definition: {
	readonly name: string;
	readonly journal: EffectJournal<Tx, Snapshot, Result>;
	readonly leaseMs: number;
	readonly maximumIdempotencyAgeMs: number;
	readonly invoke: (operation: EffectOperation<Snapshot>) => Awaitable<EffectOutcome<Result>>;
	readonly reconcile: (operation: EffectOperation<Snapshot>) => Awaitable<Reconciliation<Result>>;
	readonly complete: (context: {
		readonly tx: Tx;
		readonly operation: EffectOperation<Snapshot>;
		readonly outcome: EffectOutcome<Result>;
	}) => Awaitable<void>;
	readonly clock?: () => number;
}) {
	if (
		!definition.name ||
		!Number.isFinite(definition.leaseMs) ||
		definition.leaseMs <= 0 ||
		!Number.isFinite(definition.maximumIdempotencyAgeMs) ||
		definition.maximumIdempotencyAgeMs <= definition.leaseMs
	) {
		throw new RangeError("Effect name, lease, and idempotency retention are required");
	}
	const journal = definition.journal;
	const invoke = definition.invoke;
	const reconcile = definition.reconcile;
	const complete = definition.complete;
	const clock = definition.clock ?? Date.now;
	const leaseMs = definition.leaseMs;
	const retentionMs = definition.maximumIdempotencyAgeMs;
	const name = definition.name;
	// Escape the name so its separator cannot be mistaken for an ID.
	const prefix = `${name.replaceAll("%", "%25").replaceAll(":", "%3A")}:`;

	function prepare(
		tx: Tx,
		input: {
			readonly id: string;
			readonly snapshot: Readonly<Snapshot>;
			readonly fingerprint: string;
		},
	) {
		if (!input.id || !input.fingerprint)
			throw new TypeError("Operation identity and fingerprint are required");
		return journal.prepare(tx, {
			id: input.id,
			snapshot: input.snapshot,
			fingerprint: input.fingerprint,
			idempotencyKey: `${prefix}${input.id}`,
		});
	}

	async function run(id: string) {
		const now = clock();
		if (!id || !Number.isFinite(now))
			throw new TypeError("Operation identity and a finite clock are required");
		const claim = await journal.claim(id, now, leaseMs);
		if (claim.status !== "claimed") return claim;
		const operation = claim.operation;
		if (operation.id !== id || operation.idempotencyKey !== `${prefix}${id}` || !claim.token) {
			throw new TypeError("Journal returned an inconsistent operation claim");
		}
		let outcome: EffectOutcome<Result>;
		try {
			const age = clock() - operation.firstAttemptAt;
			if (claim.recovered || !Number.isFinite(age) || age >= retentionMs || age < 0) {
				// Reconcile reclaimed work before another provider invocation.
				const recovered = await reconcile(operation);
				if (
					recovered.status === "pending" ||
					(recovered.status === "absent" &&
						(!Number.isFinite(age) || age >= retentionMs || age < 0))
				) {
					const accepted = await journal.uncertain(id, claim.token);
					return { status: accepted ? "uncertain" : "superseded" } as const;
				}
				if (recovered.status === "absent") {
					// Reconciliation may outlast the provider's retention window.
					const invocationAge = clock() - operation.firstAttemptAt;
					if (
						!Number.isFinite(invocationAge) ||
						invocationAge < 0 ||
						invocationAge >= retentionMs
					) {
						const accepted = await journal.uncertain(id, claim.token);
						return { status: accepted ? "uncertain" : "superseded" } as const;
					}
					outcome = await invoke(operation);
				} else {
					outcome = recovered;
				}
			} else {
				outcome = await invoke(operation);
			}
		} catch {
			// A lost response does not prove that the provider failed.
			const accepted = await journal.uncertain(id, claim.token);
			return { status: accepted ? "uncertain" : "superseded" } as const;
		}
		// Completion errors propagate so the journal can retry later.
		const accepted = await journal.settle(id, claim.token, outcome, (tx) =>
			complete({ tx, operation, outcome }),
		);
		return accepted
			? ({ status: "settled", outcome } as const)
			: ({ status: "superseded" } as const);
	}

	return Object.freeze({ prepare, run });
}
