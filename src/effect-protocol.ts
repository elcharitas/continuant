import type { Awaitable } from "./machine.js";

export const effectProtocol = Symbol("continuant.effect");

/**
 * Stable operation id and snapshot built from a machine event.
 * Retries must identify the same work. No fingerprint input is needed.
 */
export type EffectInput<Snapshot> = Readonly<{
	/**
	 * Stable application identity for this logical operation.
	 */
	readonly id: string;
	/**
	 * Borrowed immutable inputs; retries must describe the same work.
	 */
	readonly snapshot: Readonly<Snapshot>;
}>;
/**
 * Dispatch result for one durable operation.
 * settled includes its recorded outcome; busy has a live owner,
 * uncertain requires recovery, and superseded lost a conditional write.
 */
export type EffectExecution<Result> =
	| {
			/**
			 * Execution status; settled includes its recorded confirmed outcome.
			 */
			readonly status: "settled";
			/**
			 * Recorded provider success or failure; no additional invocation occurs.
			 */
			readonly outcome:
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
	  }
	| {
			/**
			 * busy has a live owner; uncertain needs recovery; superseded lost a write.
			 */
			readonly status: "busy" | "uncertain" | "superseded";
	  };

/**
 * Opaque effect handle returned by defineDurableEffect.
 * Declare this handle on machine events; execution methods are private.
 */
export type DurableEffect<Tx, Snapshot, Result = unknown> = {
	/**
	 * Stable configured effect name, available without execution methods.
	 */
	readonly name: string;
	readonly [effectProtocol]: {
		readonly prepare: (
			tx: Tx,
			input: EffectInput<Snapshot>,
			existingOnly?: boolean,
		) => Promise<void>;
		readonly run: (id: string) => Promise<EffectExecution<Result>>;
	};
};

export type EffectHandle<Tx = never> = DurableEffect<Tx, never>;
export type EffectSnapshot<Effect> =
	Effect extends DurableEffect<never, infer Snapshot> ? Snapshot : never;
export type EffectDeclarations = Record<string, readonly EffectHandle[]>;
export type EffectBinding<Context, Tx> = {
	/**
	 * Durable effect handle to prepare for this machine event.
	 */
	readonly effect: EffectHandle<Tx>;
	/**
	 * Build stable operation identity and inputs from saved transition facts.
	 * @param context Saved destination row and full transition context.
	 */
	readonly input: (context: Context) => Awaitable<EffectInput<unknown>>;
};
export type BoundEffects<Declarations extends readonly EffectHandle[], Context, Tx> = {
	readonly [Index in keyof Declarations]: {
		/**
		 * Durable effect handle to prepare for this machine event.
		 */
		readonly effect: Declarations[Index] & EffectHandle<Tx>;
		/**
		 * Build stable operation identity and inputs from saved transition facts.
		 * @param context Saved destination row and full transition context.
		 */
		readonly input: (
			context: Context,
		) => Awaitable<EffectInput<EffectSnapshot<Declarations[Index]>>>;
	};
};
/**
 * Effect name, operation id, and execution status returned by dispatch.
 * Settled failures are outcomes; storage and lifecycle errors reject.
 */
export type EffectDispatchResult = EffectExecution<unknown> &
	Readonly<{
		/**
		 * Name of the declared durable effect.
		 */
		readonly effect: string;
		/**
		 * Operation identity produced by the event input builder.
		 */
		readonly id: string;
	}>;
