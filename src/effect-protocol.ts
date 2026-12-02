import type { EffectOperation, EffectOutcome } from "./effects.js";
import type { Awaitable } from "./machine.js";

export const effectProtocol = Symbol("continuant.effect");
export const machineProtocol = Symbol("continuant.machine");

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
 * Storage context and confirmed provider outcome for atomic result routing.
 */
export type EffectHandoffContext<Tx, Snapshot, Result> = {
	readonly tx: Tx;
	readonly operation: EffectOperation<Snapshot>;
	readonly outcome: EffectOutcome<Result>;
};
export type EffectMachine<Tx> = {
	readonly name: string;
	readonly [machineProtocol]: {
		readonly resolveEffect: (context: { effect: string; route: string }) => {
			readonly apply?: (context: EffectHandoffContext<Tx, unknown, unknown>) => Promise<void>;
		};
	};
};
export type EffectCommand<Input, Tx> =
	| { readonly id: string; readonly machine: EffectMachine<Tx>; readonly input?: never }
	| { readonly id: string; readonly input: Input; readonly machine?: never };

/**
 * Named effect with machine-backed recovery and direct invocation.
 * Supply a declaring machine for guarantees, or explicit input to invoke directly.
 */
export type DurableEffect<
	Tx,
	Snapshot,
	Result = unknown,
	Input = Snapshot,
	Name extends string = string,
> = {
	readonly name: Name;
	readonly send: {
		(command: {
			readonly id: string;
			readonly machine: EffectMachine<Tx>;
			readonly input?: never;
		}): Promise<EffectExecution<Result>>;
		(command: {
			readonly id: string;
			readonly input: Input;
			readonly machine?: never;
		}): Promise<EffectOutcome<Result>>;
	};
	readonly [effectProtocol]: {
		readonly prepare: (
			context: EffectInput<Input> & {
				readonly tx: Tx;
				readonly existingOnly?: boolean;
				readonly route?: string;
			},
		) => Promise<void>;
		readonly run: (
			id: string,
			handoff?: (context: EffectHandoffContext<Tx, Snapshot, Result>) => Promise<void>,
			route?: string,
		) => Promise<EffectExecution<Result>>;
	};
};
export type EffectHandle<Tx = never> = {
	readonly name: string;
	readonly [effectProtocol]: {
		readonly prepare: (context: {
			readonly tx: Tx;
			readonly id: string;
			readonly snapshot: never;
			readonly existingOnly?: boolean;
			readonly route?: string;
		}) => Promise<void>;
		readonly run: (
			id: string,
			handoff?: never,
			route?: string,
		) => Promise<EffectExecution<unknown>>;
	};
};
export type EffectSnapshot<Effect> = Effect extends {
	readonly [effectProtocol]: { readonly prepare: (context: infer Context) => unknown };
}
	? Context extends { readonly snapshot: infer Snapshot }
		? Snapshot
		: never
	: never;
// Missing effect lists must not force every event into one array type.
export type EffectDeclarations = Record<string, unknown>;
export type EffectBinding<Context, Tx> = {
	/**
	 * Durable effect handle to prepare for this machine event.
	 */
	readonly effect: EffectHandle<Tx>;
	readonly onResult?: unknown;
	/**
	 * Build stable operation identity and inputs from saved transition facts.
	 * @param context Saved destination row and full transition context.
	 */
	readonly input: (context: Context) => Awaitable<EffectInput<unknown>>;
};
export type RuntimeEffectBinding<Context, Tx> = Omit<EffectBinding<Context, Tx>, "onResult"> & {
	readonly onResult?: {
		readonly machine?: MachineHandle<Tx>;
		readonly command: (context: EffectResultContext<unknown, unknown>) => Awaitable<object>;
	};
};
type MachineHandle<Tx> = {
	readonly [machineProtocol]: EffectMachine<Tx>[typeof machineProtocol];
	readonly name: string;
	readonly send: (command: never) => Promise<unknown>;
};
type MachineCommand<Target> = Target extends {
	readonly [machineProtocol]: { readonly command?: infer Command };
}
	? Command
	: never;
/**
 * Provider identity, original snapshot, and confirmed outcome for routing.
 * Storage is kept private; Continuant sends the returned command.
 */
export type EffectResultContext<Snapshot, Result> = {
	/**
	 * Stable execution identity and original provider inputs.
	 */
	readonly operation: EffectOperation<Snapshot>;
	/**
	 * Confirmed provider success or failure being settled.
	 */
	readonly outcome: EffectOutcome<Result>;
};
type EffectResult<Effect> = Effect extends {
	readonly [effectProtocol]: {
		run: (...args: never[]) => Promise<EffectExecution<infer Result>>;
	};
}
	? Result
	: never;
type EffectOutput<Effect> = Effect extends {
	readonly [effectProtocol]: {
		readonly run: (
			id: string,
			handoff?: (context: infer Context) => Promise<void>,
			...args: never[]
		) => unknown;
	};
}
	? Context extends { readonly operation: EffectOperation<infer Output> }
		? Output
		: never
	: never;
type ResultRoute<Effect, Current, Tx, Target> =
	| {
			/**
			 * Omitted to route to the declaring machine.
			 */
			readonly machine?: undefined;
			/**
			 * Build a command for the declaring machine without a storage context.
			 * @param context Stable operation and confirmed provider outcome.
			 */
			readonly command: (
				context: EffectResultContext<EffectOutput<Effect>, EffectResult<Effect>>,
			) => Awaitable<Current>;
	  }
	| {
			/**
			 * Destination machine accepting the settlement storage context.
			 */
			readonly machine: Target & MachineHandle<Tx>;
			/**
			 * Build a command for the selected machine without a storage context.
			 * @param context Stable operation and confirmed provider outcome.
			 */
			readonly command: (
				context: EffectResultContext<EffectOutput<Effect>, EffectResult<Effect>>,
			) => Awaitable<MachineCommand<Target>>;
	  };
export type BoundEffects<Declarations, Context, Tx, Current, Targets> = {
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
		/**
		 * Route a confirmed outcome through a machine in the atomic save.
		 */
		readonly onResult?: ResultRoute<
			Declarations[Index],
			Current,
			Tx,
			Index extends keyof Targets ? Targets[Index] : unknown
		>;
	};
} & {
	readonly [Index in keyof Targets]: {
		readonly effect?: unknown;
		readonly input?: unknown;
		readonly onResult?: {
			readonly machine?: Targets[Index];
			readonly command?: unknown;
		};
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

export type EffectNames<Effects extends EffectDeclarations> = [keyof Effects] extends [never]
	? string
	: {
			[Event in keyof Effects]: Effects[Event] extends readonly (infer Effect)[]
				? Effect extends { readonly name: infer Name extends string }
					? Name
					: never
				: never;
		}[keyof Effects];
