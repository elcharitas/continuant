import {
	type DurableEffect,
	type EffectCommand,
	type EffectHandoffContext,
	type EffectInput,
	effectProtocol,
	machineProtocol,
} from "./effect-protocol.js";
import { ContinuantError } from "./errors.js";

export type {
	DurableEffect,
	EffectCommand,
	EffectDispatchResult,
	EffectExecution,
	EffectInput,
	EffectMachine,
	EffectResultContext,
} from "./effect-protocol.js";

import { fingerprint } from "./fingerprint.js";
import { requireEffectExecution } from "./lifecycle.js";
import type { Awaitable } from "./machine.js";

/**
 * Confirmed provider success or failure, suitable for settlement.
 * Thrown or malformed responses leave the operation uncertain.
 */
export type EffectOutcome<Result> =
	| {
			/**
			 * Confirmed provider success.
			 */
			readonly status: "succeeded";
			/**
			 * Application-defined result returned by the provider.
			 */
			readonly value: Result;
	  }
	| {
			/**
			 * Confirmed provider failure.
			 */
			readonly status: "failed";
			/**
			 * Provider or application explanation of the confirmed failure.
			 */
			readonly reason: string;
	  };

/**
 * Provider lookup result used before repeating uncertain work.
 * pending defers execution; absent permits retry within retention.
 */
export type Reconciliation<Result> =
	| EffectOutcome<Result>
	| {
			/**
			 * Provider confirms that work is still in progress; do not repeat it.
			 */
			readonly status: "pending";
	  }
	| {
			/**
			 * Provider confirms no operation; retry only within key retention.
			 */
			readonly status: "absent";
	  };

/**
 * Immutable execution metadata with a borrowed application snapshot.
 * Continuant generates fingerprint and the stable provider key.
 * firstAttemptAt starts when the operation is first claimed.
 */
export type EffectOperation<Snapshot> = {
	/**
	 * Stable application identity for one logical effect operation.
	 */
	readonly id: string;
	/**
	 * Borrowed immutable provider inputs used in the generated fingerprint.
	 */
	readonly snapshot: Readonly<Snapshot>;
	/**
	 * Continuant-generated provider key, stable across recovery attempts.
	 */
	readonly idempotencyKey: string;
	/**
	 * Continuant-generated digest binding effect name, id, and snapshot.
	 */
	readonly fingerprint: string;
	/**
	 * First claim timestamp in milliseconds, preserved across all retries.
	 */
	readonly firstAttemptAt: number;
};

/**
 * Provider handler input and generated execution metadata, without a machine context.
 */
export type EffectHandlerContext<Input> = Omit<EffectOperation<Input>, "snapshot"> & {
	readonly input: Readonly<Input>;
};

/**
 * Application-persisted state managed by Continuant.
 * Preserve generated metadata and use version for conditional writes.
 * Prepared records have no lease or first attempt timestamp.
 */
export type EffectRecord<Snapshot, Result> = Omit<EffectOperation<Snapshot>, "firstAttemptAt"> & {
	/**
	 * Generated record version; compare against stored version when saving.
	 */
	readonly version: number;
	/**
	 * Generated machine/event binding identity; preserve during recovery.
	 */
	readonly route?: string;
	/**
	 * Claim count; zero before execution and incremented on each claim.
	 */
	readonly attempt: number;
	/**
	 * Lifecycle state: prepared, running, uncertain, or settled.
	 */
	readonly state: "prepared" | "running" | "uncertain" | "settled";
	/**
	 * First claim time in milliseconds; null until the first attempt.
	 */
	readonly firstAttemptAt: number | null;
	/**
	 * Claim expiry in milliseconds; null outside the running state.
	 */
	readonly leaseUntil: number | null;
	/**
	 * Confirmed provider outcome, present only after settlement.
	 */
	readonly outcome?: EffectOutcome<Result>;
};

/**
 * Application storage contract for durable effect records.
 * Creation shares the machine input; later writes own atomicity.
 */
export type EffectStorage<Preparation, Snapshot, Result> = {
	/**
	 * Return the record or undefined. Preparation supplies input; execution
	 * loads saved work without a machine input.
	 * @param context Operation identity and optional preparation input.
	 */
	readonly load: (context: {
		/**
		 * Application-defined preparation input; omitted when execution loads work.
		 */
		readonly input?: Preparation;
		/**
		 * Stable application identity of the effect operation.
		 */
		readonly id: string;
	}) => Awaitable<EffectRecord<Snapshot, Result> | undefined>;
	/**
	 * Insert the generated prepared record using the supplied machine input.
	 * Return it on success or undefined on a creation conflict.
	 * @param context New record inputs and caller-owned storage context.
	 */
	readonly create: (context: {
		/**
		 * Parsed machine input used during preparation.
		 */
		readonly input: Preparation;
		/**
		 * Generated effect record to persist without changing its metadata.
		 */
		readonly row: EffectRecord<Snapshot, Result>;
	}) => Awaitable<EffectRecord<Snapshot, Result> | undefined>;
	/**
	 * Atomically replace the record only if its stored version matches.
	 * Await apply({ input }), when present, exactly once in the same atomic storage
	 * boundary as the update; leave both writes unaccepted on failure.
	 * Return the saved record, or undefined on conflict without apply.
	 * @param context Expected version, replacement record, and optional handoff.
	 */
	readonly save: (context: {
		/**
		 * Stable application identity of the effect operation.
		 */
		readonly id: string;
		/**
		 * Expected stored version required to accept this conditional update.
		 */
		readonly version: number;
		/**
		 * Generated effect record to persist without changing its metadata.
		 */
		readonly row: EffectRecord<Snapshot, Result>;
		/**
		 * Await once with the accepted save transaction shared by settlement
		 * and business writes. Do not call when the conditional write conflicts.
		 * @param context Storage context shared by settlement and the routed command.
		 */
		readonly apply?: (context: { readonly input: Preparation }) => Promise<void>;
	}) => Awaitable<EffectRecord<Snapshot, Result> | undefined>;
};

type EffectDefinition<Snapshot, Result, Preparation, Input, Name extends string> = EffectStorage<
	Preparation,
	Snapshot,
	Result
> & {
	/**
	 * Stable effect name included in fingerprints and provider keys.
	 */
	readonly name: Name;
	/**
	 * Positive ownership duration in milliseconds.
	 * Expired claims require reconciliation before repeating provider work.
	 */
	readonly leaseMs: number;
	/**
	 * Provider retention from first claim, in milliseconds.
	 * Must exceed leaseMs; absent work beyond retention remains uncertain.
	 */
	readonly maximumIdempotencyAgeMs: number;
	/** Validate or transform raw provider input before execution. */
	readonly input: (input: Input) => Awaitable<Snapshot>;
	/**
	 * Call the provider with the stable generated identity and snapshot.
	 * Return confirmed success or failure; throws become uncertainty.
	 * @param context Generated provider identity and validated input, without a machine context.
	 */
	readonly handle: (
		context: EffectHandlerContext<NoInfer<Snapshot>>,
	) => Awaitable<EffectOutcome<Result>>;
	/**
	 * Look up the provider operation before repeating recovered work.
	 * Return success, failure, pending, or confirmed absence.
	 * @param operation Stable identity of the uncertain provider work.
	 */
	readonly reconcile: (operation: EffectOperation<Snapshot>) => Awaitable<Reconciliation<Result>>;
	/**
	 * Millisecond clock for leases and retention; defaults to Date.now.
	 */
	readonly clock?: () => number;
};

type OutcomeValue<Outcome> =
	Awaited<Outcome> extends infer Confirmed
		? Confirmed extends { readonly status: "succeeded"; readonly value: infer Value }
			? Value
			: never
		: never;

/**
 * Define durable provider work for machine event declarations.
 * Continuant owns preparation, claims, recovery, and settlement.
 * Storage must enforce conditional versions and atomic handoff writes.
 * Provider calls run outside machine lifecycles via machine-backed send.
 * Async context support is required; unsupported runtimes reject machine-backed execution.
 * Reconcile uncertain work before retries and respect provider retention.
 * @param definition Provider callbacks, timing, and atomic storage hooks.
 * @returns An effect with direct and machine-backed send overloads.
 */
export function defineDurableEffect<
	Snapshot,
	Outcome extends Awaitable<EffectOutcome<unknown>>,
	Preparation,
	Reconciled extends Awaitable<Reconciliation<unknown>>,
	Input = Snapshot,
	const Name extends string = string,
>(
	definition: Omit<
		EffectDefinition<Snapshot, unknown, Preparation, Input, Name>,
		"load" | "handle" | "reconcile"
	> & {
		readonly load: (context: {
			readonly input?: Preparation;
			readonly id: string;
		}) => Awaitable<undefined>;
		readonly handle: (context: EffectHandlerContext<NoInfer<Snapshot>>) => Outcome;
		readonly reconcile: (operation: EffectOperation<NoInfer<Snapshot>>) => Reconciled;
	},
): DurableEffect<Preparation, Snapshot, OutcomeValue<Outcome | Reconciled>, Input, Name>;
export function defineDurableEffect<
	Snapshot,
	Result,
	Preparation,
	Input = Snapshot,
	const Name extends string = string,
>(
	definition: EffectDefinition<Snapshot, Result, Preparation, Input, Name>,
): DurableEffect<Preparation, Snapshot, Result, Input, Name>;
export function defineDurableEffect<
	Snapshot,
	Result,
	Preparation,
	Input = Snapshot,
	const Name extends string = string,
>(value: unknown): DurableEffect<Preparation, Snapshot, Result, Input, Name> {
	const definition = value as EffectDefinition<Snapshot, Result, Preparation, Input, Name>;
	if (
		typeof definition.name !== "string" ||
		!definition.name ||
		!Number.isFinite(definition.leaseMs) ||
		definition.leaseMs <= 0 ||
		!Number.isFinite(definition.maximumIdempotencyAgeMs) ||
		definition.maximumIdempotencyAgeMs <= definition.leaseMs ||
		[
			definition.load,
			definition.create,
			definition.save,
			definition.input,
			definition.handle,
			definition.reconcile,
		].some((callback) => typeof callback !== "function") ||
		(definition.clock !== undefined && typeof definition.clock !== "function")
	)
		throw new ContinuantError(
			"DEFINITION",
			"Effect storage, callbacks, and timing are required",
		);
	const { name, load, create, save, input: parse, handle, reconcile, leaseMs } = definition;
	const invoke = ({ snapshot, ...operation }: EffectOperation<Snapshot>) =>
		handle({ ...operation, input: snapshot });
	const retentionMs = definition.maximumIdempotencyAgeMs;
	const clock = definition.clock ?? Date.now;
	const prefix = `${name.replaceAll("%", "%25").replaceAll(":", "%3A")}:`;
	type Row = EffectRecord<Snapshot, Result>;

	function conflict(message: string): never {
		throw new ContinuantError("CONFLICT", message);
	}
	function time() {
		const now = clock();
		if (!Number.isFinite(now)) throw new ContinuantError("INPUT", "A finite clock is required");
		return now;
	}
	function outcome(value: unknown): value is EffectOutcome<Result> {
		if (!value || typeof value !== "object") return false;
		const result = value as Record<string, unknown>;
		return result.status === "succeeded"
			? Object.hasOwn(result, "value")
			: result.status === "failed" && typeof result.reason === "string";
	}
	async function identity(id: string, snapshot: Readonly<Snapshot>, route?: string) {
		return fingerprint([
			"continuant:effect:v1",
			name,
			id,
			snapshot,
			...(route === undefined ? [] : [route]),
		]);
	}
	async function validate(row: Row, id: string) {
		if (
			!row ||
			typeof row !== "object" ||
			row.id !== id ||
			(row.route !== undefined && typeof row.route !== "string") ||
			row.idempotencyKey !== `${prefix}${id}` ||
			!Number.isSafeInteger(row.version) ||
			row.version < 0 ||
			!Number.isSafeInteger(row.attempt) ||
			row.attempt < 0 ||
			!["prepared", "running", "uncertain", "settled"].includes(row.state) ||
			(row.state === "prepared"
				? row.attempt !== 0 || row.firstAttemptAt !== null
				: row.attempt === 0 ||
					!Number.isFinite(row.firstAttemptAt) ||
					row.firstAttemptAt === null) ||
			(row.state === "running"
				? row.leaseUntil === null || !Number.isFinite(row.leaseUntil)
				: row.leaseUntil !== null) ||
			(row.state === "settled" ? !outcome(row.outcome) : row.outcome !== undefined)
		)
			conflict("Storage returned an invalid effect record");
		if (row.fingerprint !== (await identity(id, row.snapshot, row.route)))
			conflict("Storage returned an inconsistent effect fingerprint");
		return row;
	}
	async function verifyWrite(row: Row, expected: Row) {
		await validate(row, expected.id);
		if (
			row.version !== expected.version ||
			row.route !== expected.route ||
			row.attempt !== expected.attempt ||
			row.state !== expected.state ||
			row.fingerprint !== expected.fingerprint ||
			row.firstAttemptAt !== expected.firstAttemptAt ||
			row.leaseUntil !== expected.leaseUntil ||
			row.outcome?.status !== expected.outcome?.status ||
			(row.outcome?.status === "failed" &&
				expected.outcome?.status === "failed" &&
				row.outcome.reason !== expected.outcome.reason)
		)
			conflict("Storage returned an inconsistent effect update");
	}
	async function write(
		previous: Row,
		row: Row,
		operation?: EffectOperation<Snapshot>,
		handoff?: (context: EffectHandoffContext<Preparation, Snapshot, Result>) => Promise<void>,
	) {
		Object.freeze(row);
		if (!Number.isSafeInteger(row.version)) conflict("Effect version is exhausted");
		let open = true;
		let calls = 0;
		let finished = false;
		let failed = false;
		const apply =
			operation && handoff
				? ({ input }: { input: Preparation }) => {
						const task = (async () => {
							if (!open || ++calls !== 1) {
								failed = true;
								conflict("Storage must apply handoff exactly once");
							}
							try {
								await handoff({
									input,
									operation,
									outcome: row.outcome as EffectOutcome<Result>,
								});
							} catch (error) {
								failed = true;
								throw error;
							} finally {
								finished = true;
							}
						})();
						void task.catch(() => {});
						return task;
					}
				: undefined;
		try {
			const saved = await save({
				id: row.id,
				version: previous.version,
				row,
				...(apply ? { apply } : {}),
			});
			if (saved === undefined) {
				if (calls) conflict("Storage applied handoff for a rejected write");
				return false;
			}
			if (apply && (calls !== 1 || !finished || failed))
				conflict("Storage did not await a successful handoff");
			await verifyWrite(saved, row);
			return true;
		} finally {
			open = false;
		}
	}

	async function prepare({
		input: preparationInput,
		existingOnly = false,
		route,
		...operationInput
	}: EffectInput<Input> & {
		readonly input: Preparation;
		readonly existingOnly?: boolean;
		readonly route?: string;
	}) {
		if (typeof operationInput.id !== "string" || !operationInput.id)
			throw new ContinuantError("INPUT", "Operation identity is required");
		const snapshot = await parse(operationInput.snapshot);
		const digest = await identity(operationInput.id, snapshot, route);
		const existing = await load({ input: preparationInput, id: operationInput.id });
		if (existing !== undefined) {
			await validate(existing, operationInput.id);
			if (existing.fingerprint !== digest)
				conflict("Effect identity was reused with different inputs");
			return;
		}
		if (existingOnly) conflict("Completed command has no prepared effect");
		const row: Row = {
			id: operationInput.id,
			snapshot,
			fingerprint: digest,
			...(route === undefined ? {} : { route }),
			idempotencyKey: `${prefix}${operationInput.id}`,
			version: 0,
			attempt: 0,
			state: "prepared",
			firstAttemptAt: null,
			leaseUntil: null,
		};
		const created = await create({ input: preparationInput, row: Object.freeze(row) });
		if (created !== undefined) return verifyWrite(created, row);
		const concurrent = await load({ input: preparationInput, id: operationInput.id });
		if (concurrent === undefined) conflict("Effect creation conflicted");
		await validate(concurrent, operationInput.id);
		if (concurrent.fingerprint !== digest)
			conflict("Effect identity was reused with different inputs");
	}

	async function run(
		id: string,
		handoff?: (context: EffectHandoffContext<Preparation, Snapshot, Result>) => Promise<void>,
		route?: string,
	) {
		await requireEffectExecution();
		if (typeof id !== "string" || !id)
			throw new ContinuantError("INPUT", "Operation identity is required");
		const loaded = await load({ id });
		if (loaded === undefined)
			throw new ContinuantError("NOT_FOUND", "Effect operation not found");
		const current = await validate(loaded, id);
		if (current.route !== route) conflict("Effect belongs to a different machine binding");
		if (current.state === "settled")
			return {
				status: "settled",
				outcome: current.outcome as EffectOutcome<Result>,
			} as const;
		const now = time();
		if (current.state === "running" && (current.leaseUntil as number) > now)
			return { status: "busy" } as const;
		const recovered = current.attempt > 0;
		const claim: Row = {
			...current,
			version: current.version + 1,
			attempt: current.attempt + 1,
			state: "running",
			firstAttemptAt: current.firstAttemptAt ?? now,
			leaseUntil: now + leaseMs,
		};
		if (
			!Number.isFinite(claim.leaseUntil) ||
			!Number.isSafeInteger(claim.attempt) ||
			!Number.isSafeInteger(claim.version + 1)
		)
			conflict("Effect attempt or lease is exhausted");
		if (!(await write(current, claim))) return { status: "superseded" } as const;
		const operation: EffectOperation<Snapshot> = Object.freeze({
			id,
			snapshot: claim.snapshot,
			idempotencyKey: claim.idempotencyKey,
			fingerprint: claim.fingerprint,
			firstAttemptAt: claim.firstAttemptAt as number,
		});
		const uncertain = async () => {
			const accepted = await write(claim, {
				...claim,
				version: claim.version + 1,
				state: "uncertain",
				leaseUntil: null,
			});
			return { status: accepted ? "uncertain" : "superseded" } as const;
		};
		async function resolveOutcome(): Promise<EffectOutcome<Result> | undefined> {
			const age = clock() - operation.firstAttemptAt;
			let result: Reconciliation<Result>;
			if (recovered || !Number.isFinite(age) || age >= retentionMs || age < 0) {
				result = await reconcile(operation);
				if (result.status === "pending") return undefined;
				if (result.status === "absent") {
					const invocationAge = clock() - operation.firstAttemptAt;
					if (
						!Number.isFinite(age) ||
						age >= retentionMs ||
						age < 0 ||
						!Number.isFinite(invocationAge) ||
						invocationAge < 0 ||
						invocationAge >= retentionMs
					)
						return undefined;
					result = await invoke(operation);
				}
			} else {
				result = await invoke(operation);
			}
			if (!outcome(result))
				throw new TypeError("Provider returned an invalid effect outcome");
			return result;
		}
		let result: EffectOutcome<Result> | undefined;
		try {
			result = await resolveOutcome();
		} catch {
			return uncertain();
		}
		if (result === undefined) return uncertain();
		const accepted = await write(
			claim,
			{
				...claim,
				version: claim.version + 1,
				state: "settled",
				leaseUntil: null,
				outcome: result,
			},
			operation,
			handoff,
		);
		return accepted
			? ({ status: "settled", outcome: result } as const)
			: ({ status: "superseded" } as const);
	}
	async function send(command: EffectCommand<Input, Preparation>) {
		if (typeof command.id !== "string" || !command.id)
			throw new ContinuantError("INPUT", "Operation identity is required");
		if ((command.machine !== undefined) === Object.hasOwn(command, "input"))
			throw new ContinuantError("INPUT", "Supply a machine or direct input, exclusively");
		if (command.machine !== undefined) {
			await Promise.resolve(requireEffectExecution());
			const stored = await load({ id: command.id });
			if (stored === undefined)
				throw new ContinuantError("NOT_FOUND", "Effect operation not found");
			const current = await validate(stored, command.id);
			if (current.route === undefined) conflict("Effect has no machine binding");
			const binding = command.machine[machineProtocol].resolveEffect({
				effect: name,
				route: current.route,
			});
			return run(command.id, binding.apply, current.route);
		}
		const snapshot = await parse(command.input);
		return invoke({
			id: command.id,
			snapshot,
			idempotencyKey: `${prefix}${command.id}`,
			fingerprint: await identity(command.id, snapshot),
			firstAttemptAt: time(),
		});
	}
	return Object.freeze({
		name,
		send: send as DurableEffect<Preparation, Snapshot, Result, Input, Name>["send"],
		[effectProtocol]: Object.freeze({ prepare, run }),
	});
}
