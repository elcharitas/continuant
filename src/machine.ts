import {
	type BoundEffects,
	type EffectBinding,
	type EffectDeclarations,
	type EffectHandoffContext,
	type EffectNames,
	effectProtocol,
	machineProtocol,
	type RuntimeEffectBinding,
} from "./effect-protocol.js";
import { ContinuantError, InvariantError, QueryInvariantError } from "./errors.js";
import { fingerprint } from "./fingerprint.js";
import { machineLifecycle } from "./lifecycle.js";
import { equalState } from "./state-equal.js";
/** Explicit source for creating an absent entity. */
export const absent = Symbol("continuant.absent");
type Absent<State> = null extends State ? typeof absent : null | typeof absent;

/** A callback result that can be returned directly or awaited. */
export type Awaitable<T> = T | PromiseLike<T>;
/**
 * Application identity supplied with a command.
 * Continuant requires a nonempty id; authorization is application-owned.
 */
export type Actor = Readonly<{
	/**
	 * Nonempty application identity used for authorization.
	 */
	id: string;
	/**
	 * Optional application-defined actor category.
	 */
	type?: string;
}>;
/** A machine or query input callback. */
type InputCallback = (input: never) => unknown;
/** Parsed callback output shared with lifecycle hooks. */
export type OutputOf<T> = [T] extends [never]
	? undefined
	: T extends (...args: never[]) => infer Output
		? Awaited<Output>
		: undefined;
/** Raw input accepted by an input callback. */
export type InputOf<T> = [T] extends [never]
	? undefined
	: T extends (input: infer Input) => unknown
		? Input
		: undefined;
/**
 * Partial business-field update. Protected keys cannot be patched.
 * Machine execution also rejects identity, state, and prototype keys.
 */
export type Patch<Row, Protected extends keyof Row = never> = Row extends unknown
	? Readonly<Partial<Omit<Row, Protected>> & { [Key in Protected]?: never }>
	: never;

/**
 * Idempotency key and generated fingerprint of the parsed command.
 * The caller supplies the key; Continuant computes the fingerprint.
 */
export type IdempotencyIdentity = Readonly<{
	/**
	 * Caller-supplied key identifying one logical command.
	 */
	key: string;
	/**
	 * Continuant-generated digest binding the key to command data.
	 */
	fingerprint: string;
}>;
/**
 * Validated command identity and application-recorded attempt number.
 * isRetry is true when attempt exceeds one.
 */
export type IdempotencyContext = IdempotencyIdentity &
	Readonly<{
		/**
		 * Positive safe integer attempt returned by identify.
		 */
		attempt: number;
		/**
		 * True when the recorded attempt is greater than one.
		 */
		isRetry: boolean;
	}>;
/**
 * Previously completed destination row recorded by the application.
 */
export type PreviousExecution<Row> = Readonly<{
	/**
	 * Saved destination row from the completed command.
	 */
	row: Readonly<Row>;
}>;
/**
 * Application lookup result for a command identity.
 * Echo key and fingerprint, return a positive safe integer attempt,
 * and include previous only for a completed execution.
 */
export type IdentifiedExecution<Row> = IdempotencyIdentity &
	Readonly<{
		/**
		 * Positive safe integer attempt coordinated by the application.
		 */
		attempt: number;
		/**
		 * Completed execution, omitted when the command has no result yet.
		 */
		previous?: PreviousExecution<Row>;
	}>;
/**
 * Validated command identity supplied after authorization.
 * Use input to coordinate attempts and load prior results atomically.
 */
export type IdentifyContext<Input, Id, Event extends string = string> = IdempotencyIdentity &
	Readonly<{
		/**
		 * Entity identity requested by the command.
		 */
		id: Id;
		/**
		 * Name of the machine processing the command.
		 */
		machine: string;
		/**
		 * Event name included in the generated command fingerprint.
		 */
		event: Event;
		/**
		 * Parsed command input included in the generated fingerprint.
		 */
		input: Input;
		/**
		 * Borrowed command actor included in the generated fingerprint.
		 */
		actor: Actor;
	}>;
/**
 * Application-owned command identification and completed-result reuse.
 * A completed command conflicts unless handle returns a valid row.
 * Handled retries skip guards, writers, audit, and transition checks.
 */
export type Idempotency<Row, Input, Id, Event extends string = string> = {
	/** Select stable business values when input also carries resources. */
	readonly input?: (input: Input) => Awaitable<unknown>;
	/**
	 * Coordinate this command and return its recorded identity and attempt.
	 * Failure stops execution before guards and writes.
	 * @param context Generated command identity and caller-owned coordination data.
	 */
	readonly identify: (
		context: IdentifyContext<Input, Id, Event>,
	) => Awaitable<IdentifiedExecution<Row>>;
	/**
	 * Reuse a completed result or throw an application error.
	 * The returned row must match the requested identity and destination.
	 * @param context Prior execution, identity, and current attempt.
	 */
	readonly handle?: (
		context: IdentifyContext<Input, Id, Event> & {
			/**
			 * Positive safe integer attempt coordinated by identify.
			 */
			readonly attempt: number;
			/**
			 * True when the coordinated attempt is greater than one.
			 */
			readonly isRetry: boolean;
			/**
			 * Previously completed destination row returned by identify.
			 */
			readonly previous: PreviousExecution<Row>;
		},
	) => Awaitable<Readonly<Row>>;
};

/**
 * Full transition context for an existing-row conditional update.
 * Persist patch and related business writes through application-owned persistence.
 * Return undefined on conflict; otherwise return the destination row.
 */
export type SaveContext<Row, Id, State, Input = unknown, Event extends string = string> = Context<
	Row,
	Input,
	Id,
	State
> & {
	/**
	 * Name of the event requested by the command.
	 */
	readonly event: Event;
	/**
	 * Business-field updates from the event patch builder, if configured.
	 */
	readonly patch: Patch<Row> | undefined;
};

/**
 * Saved transition facts and requested effect names.
 * Machine success does not establish commit of the caller's transaction.
 */
export type TransitionSuccessContext<
	Row,
	Input,
	Id,
	State,
	Effects extends string = string,
	Event extends string = string,
> = Context<Row, Input, Id, State, State | Absent<State>> & {
	readonly effects: readonly Effects[];
	readonly event: Event;
};

type DispatchRequirement<
	Events extends PropertyKey,
	Row,
	Input,
	Id,
	State,
	Effects extends string,
> =
	| {
			readonly onTransitionSuccess: (
				context: TransitionSuccessContext<
					Row,
					Input,
					Id,
					State,
					Effects,
					Extract<Events, string>
				>,
			) => Awaitable<unknown>;
	  }
	| { readonly events: { [Event in Events]: { readonly effects?: never } } };

/**
 * Borrowed transition data. Treat referenced values as immutable.
 * Input has no imposed shape or storage requirement.
 * Before creation, row is undefined and from is null.
 */
export interface Context<Row, Input, Id, State, From extends State | Absent<State> = State> {
	/**
	 * Entity identity requested by the command.
	 */
	readonly id: Id;
	/**
	 * Loaded row before writing; saved destination row in later hooks.
	 */
	readonly row: NoInfer<Readonly<Row>>;
	/**
	 * Parsed command input, borrowed without copying.
	 */
	readonly input: Input;
	/**
	 * Borrowed application actor; authorization decides its access.
	 */
	readonly actor: Actor;
	/**
	 * Name of the event requested by the command.
	 */
	readonly event: string;
	/**
	 * Loaded source state, or the creation marker when the entity is absent.
	 */
	readonly from: From;
	/**
	 * Declared event destination state.
	 */
	readonly to: State;
	/**
	 * One timestamp shared by the transition callbacks.
	 */
	readonly now: Date;
	/**
	 * Generated identity and validated attempt for an idempotent event.
	 */
	readonly idempotency?: IdempotencyContext;
}

// Correlate an absent row with its creation source for narrowing.
type PhaseContext<Row, Input, Id, State, From extends State | Absent<State>> = [From] extends [
	Absent<State>,
]
	? Context<undefined, Input, Id, State, From>
	: [Extract<From, Absent<State>>] extends [never]
		? Context<Row, Input, Id, State, From>
		:
				| Context<undefined, Input, Id, State, Extract<From, Absent<State>>>
				| Context<Row, Input, Id, State, Exclude<From, Absent<State>>>;

/**
 * Application-defined audit entry persisted through application-owned persistence.
 */
export type AuditContext<Input, Entry> = {
	/**
	 * Parsed input shared with the transition callbacks.
	 */
	readonly input: Input;
	/** Application-defined payload returned by the audit builder. */
	readonly entry: Entry;
};

/**
 * Inputs for reading persisted facts before and after all writes.
 * Return stable observations so later writes cannot alter before.
 */
export type ObservationContext<Input, Id, Event extends string = string> = {
	/**
	 * Entity identity requested by the command.
	 */
	readonly id: Id;
	/**
	 * Parsed input supplied after validation succeeds.
	 */
	readonly input: Input;
	/**
	 * Borrowed application actor; authorization decides its access.
	 */
	readonly actor: Actor;
	/**
	 * Name of the event requested by the command.
	 */
	readonly event: Event;
	/**
	 * Single timestamp shared by this transition execution.
	 */
	readonly now: Date;
};

/**
 * Full context for inserting a missing entity and related writes.
 * Return undefined on conflict or the new destination row on success.
 */
export type CreateContext<
	Row,
	Input,
	Id,
	State,
	Source extends Absent<State> = Absent<State>,
> = Context<undefined, Input, Id, State, Source> & {
	/**
	 * Business-field updates from the event patch builder, if configured.
	 */
	readonly patch: Patch<Row> | undefined;
};

/**
 * Synchronous predicate over observed storage facts.
 * Only literal true passes; throws and other results fail the check.
 * @param observation Borrowed persisted facts returned by observe.
 * @returns True when the declared invariant holds.
 */
export type Invariant<Observation> = (observation: Readonly<NoInfer<Observation>>) => boolean;

/**
 * Postcondition facts after business, effect, and audit writes.
 * before and after come from observe.
 * Predicates must return literal true synchronously.
 */
export type EnsuresContext<
	Row,
	Input,
	Id,
	State,
	Observation,
	From extends State | Absent<State> = State,
> = Omit<Context<Row, Input, Id, State, From>, "row"> & {
	/**
	 * Saved destination row validated against command identity and state.
	 */
	readonly row: NoInfer<Readonly<Row>>;
	/**
	 * Persisted facts observed before guards and business writes.
	 */
	readonly before: Readonly<NoInfer<Observation>>;
	/**
	 * Persisted facts observed after business, effect, and audit writes.
	 */
	readonly after: Readonly<NoInfer<Observation>>;
};

/**
 * One event transition and its optional execution requirements.
 * Effects use the saved destination row and prepare with the same input.
 * Named ensures require observe in the machine definition.
 */
export type Rule<
	Row,
	Input,
	Id,
	State,
	Protected extends keyof Row = never,
	From extends State | Absent<State> = State,
	To extends State = State,
	Observation = never,
	StateKey extends keyof Row = never,
> = {
	/**
	 * Allowed source states. Use [absent] for creation events.
	 */
	readonly from: readonly From[];
	/**
	 * Destination state required from the persistence callback.
	 */
	readonly to: To;
	/**
	 * Coordinate command retries after authorization and before guards.
	 */
	readonly idempotency?: Idempotency<Result<Row, StateKey, NoInfer<To>>, Input, Id>;
	/**
	 * Event authorization after shared authorization; throw to deny.
	 * @param context Parsed input, actor, and current execution context.
	 */
	readonly authorize?: (context: PhaseContext<Row, Input, Id, State, From>) => Awaitable<void>;
	/**
	 * Event precondition after shared guards; throw to stop execution.
	 * @param context Authorized transition context before business writes.
	 */
	readonly guard?: (context: PhaseContext<Row, Input, Id, State, From>) => Awaitable<void>;
	/**
	 * Build business-field updates before the writer runs.
	 * @param context Authorized source row and parsed command input.
	 */
	readonly patch?: (
		context: PhaseContext<Row, Input, Id, State, From>,
	) => Awaitable<Patch<Row, Protected>>;
	/**
	 * Build durable work from the saved row before audit and final checks.
	 * Requires the machine onTransitionSuccess hook in TypeScript.
	 */
	readonly effects?: readonly EffectBinding<
		Omit<Context<Row, Input, Id, State, From>, "row" | "to"> & {
			/**
			 * Saved destination row validated against command identity and state.
			 */
			readonly row: Readonly<Result<Row, StateKey, To>>;
			/**
			 * Destination state required from the persistence callback.
			 */
			readonly to: To;
		},
		Input
	>[];
	/**
	 * Named synchronous postconditions over before and after observations.
	 * Each predicate receives its declared postcondition facts.
	 */
	readonly ensures?: Readonly<
		Record<
			string,
			(
				context: EnsuresContext<
					Result<Row, StateKey, To>,
					Input,
					Id,
					State,
					Observation,
					From
				> & {
					/**
					 * Declared destination state for this event.
					 */
					readonly to: To;
				},
			) => boolean
		>
	>;
};

/**
 * Transition request with actor, input, and optional audit builder.
 * Idempotent events require a nonempty idempotencyKey.
 * auditEntry requires a machine audit hook; its output is application-defined.
 */
export type Command<Event extends string, Input, Id, AuditEntryContext = never, Entry = never> = {
	/**
	 * Entity identity requested by the command.
	 */
	readonly id: Id;
	/**
	 * Name of the event requested by the command.
	 */
	readonly event: Event;
	/**
	 * Borrowed application actor; authorization decides its access.
	 */
	readonly actor: Actor;
	/**
	 * Caller key for one logical command; required for idempotent events.
	 */
	readonly idempotencyKey?: string;
	/**
	 * Build the application audit payload after business writes.
	 * Requires a machine audit hook; omit to skip audit for this command.
	 * @param context Validated saved row and full transition context.
	 */
	readonly auditEntry?: [Entry] extends [never]
		? never
		: (context: AuditEntryContext) => Awaitable<Entry>;
} & (undefined extends Input
	? {
			/**
			 * Raw command or query input; optional when its type permits undefined.
			 */
			readonly input?: Input;
		}
	: {
			/**
			 * Required raw command or query input supplied to its parser.
			 */
			readonly input: Input;
		});

/**
 * Parsed query input and actor used to authorize a read.
 */
export type QueryAuthorizationContext<Input> = {
	/**
	 * Parsed input supplied after validation succeeds.
	 */
	readonly input: Input;
	/**
	 * Borrowed application actor; authorization decides its access.
	 */
	readonly actor: Actor;
	/**
	 * Name of the query to authorize, read, and check.
	 */
	readonly query: string;
};

/**
 * Read context containing the awaited authorization result as access.
 */
export type QueryContext<
	Input = undefined,
	Access = undefined,
> = QueryAuthorizationContext<Input> & {
	/**
	 * Awaited authorization result, or undefined without an authorizer.
	 */
	readonly access: Access;
};

/**
 * Query result and authorization facts for synchronous postconditions.
 * Checks must return literal true.
 */
export type QueryEnsuresContext<Input, Access, Result> = {
	/**
	 * Parsed input supplied after validation succeeds.
	 */
	readonly input: Input;
	/**
	 * Borrowed application actor; authorization decides its access.
	 */
	readonly actor: Actor;
	/**
	 * Name of the query to authorize, read, and check.
	 */
	readonly query: string;
	/**
	 * Awaited query authorization result, or undefined without a hook.
	 */
	readonly access: Access;
	/**
	 * Borrowed read result checked before query returns.
	 */
	readonly result: Readonly<Result>;
};

/**
 * Named read request with actor and callback input, when required.
 */
export type QueryCommand<Name extends string, Input = undefined> = {
	/**
	 * Name of the query to authorize, read, and check.
	 */
	readonly query: Name;
	/**
	 * Borrowed application actor; authorization decides its access.
	 */
	readonly actor: Actor;
} & (undefined extends Input
	? {
			/**
			 * Raw command or query input; optional when its type permits undefined.
			 */
			readonly input?: Input;
		}
	: {
			/**
			 * Required raw command or query input supplied to its parser.
			 */
			readonly input: Input;
		});

type QueryOutput<Schema> = unknown extends Schema ? undefined : OutputOf<Schema>;
type QueryInput<Schema> = unknown extends Schema ? undefined : InputOf<Schema>;
type QueryFunction = (...args: never[]) => unknown;
type QueryAccess<F> = QueryFunction extends F
	? undefined
	: F extends QueryFunction
		? Awaited<ReturnType<F>> extends void
			? undefined
			: Awaited<ReturnType<F>>
		: undefined;
type QueryDefinition<Schema, Access, Result> = {
	readonly input?: Schema & InputCallback;
	readonly read: (context: QueryContext<NoInfer<OutputOf<Schema>>, NoInfer<Access>>) => Result;
	readonly ensures?: Readonly<
		Record<
			string,
			(
				context: QueryEnsuresContext<
					NoInfer<OutputOf<Schema>>,
					NoInfer<Access>,
					NoInfer<Awaited<Result>>
				>,
			) => boolean
		>
	>;
};

/**
 * Infer a query's parsed input, authorization access, and read result together.
 * Returns the definition unchanged for use in a machine's queries.
 */
export function defineQuery<Schema = undefined, Access = undefined, Result = unknown>(
	definition: QueryDefinition<Schema, QueryAccess<() => Access>, Result> & {
		readonly authorize: (
			context: QueryAuthorizationContext<NoInfer<OutputOf<Schema>>>,
		) => Access;
	},
): QueryDefinition<Schema, QueryAccess<() => Access>, Result> & {
	readonly authorize: (context: QueryAuthorizationContext<OutputOf<Schema>>) => Access;
};
export function defineQuery<Schema = undefined, Result = unknown>(
	definition: QueryDefinition<Schema, undefined, Result> & { readonly authorize?: undefined },
): QueryDefinition<Schema, undefined, Result>;
export function defineQuery(definition: unknown): unknown {
	return definition;
}

type IsUnion<Value, Whole = Value> = Value extends unknown
	? [Whole] extends [Value]
		? false
		: true
	: never;

type SingleQuery<Name extends string, Schema, Access, Read> = {
	[K in Name]: {
		readonly input?: Schema & InputCallback;
		readonly authorize?: (
			context: QueryAuthorizationContext<NoInfer<OutputOf<Schema>>> & { readonly query: K },
		) => Access;
		readonly read: (
			context: QueryContext<NoInfer<OutputOf<Schema>>, NoInfer<QueryAccess<() => Access>>> & {
				readonly query: K;
			},
		) => Read;
		readonly ensures?: Readonly<
			Record<
				string,
				(
					context: QueryEnsuresContext<
						NoInfer<OutputOf<Schema>>,
						NoInfer<QueryAccess<() => Access>>,
						NoInfer<Awaited<Read>>
					> & { readonly query: K },
				) => boolean
			>
		>;
	};
} & (string extends Name ? never : IsUnion<Name> extends true ? never : unknown);

type QuerySlots = {
	/**
	 * Parsed input supplied after validation succeeds.
	 */
	readonly input?: unknown;
	readonly authorize?: unknown;
	readonly read?: unknown;
	readonly ensures?: unknown;
};

// Infer producers before contextualizing dependent query callbacks.
type QueryDefinitions<
	Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	_Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
> = { [K in keyof Schemas]: QuerySlots & { readonly input?: Schemas[K] & InputCallback } } & {
	[K in keyof Authorizers]: QuerySlots & {
		readonly authorize?: (
			context: QueryAuthorizationContext<NoInfer<QueryOutput<Schemas[K & string]>>> & {
				readonly query: K;
			},
		) => Authorizers[K];
	};
} & {
	[K in keyof Results]: {
		readonly input?: unknown;
		readonly authorize?: unknown;
		readonly read: (
			context: QueryContext<
				NoInfer<QueryOutput<Schemas[K & string]>>,
				NoInfer<QueryAccess<() => Authorizers[K & string]>>
			> & { readonly query: K },
		) => Results[K];
		readonly ensures?: Readonly<
			Record<
				string,
				(
					context: QueryEnsuresContext<
						NoInfer<QueryOutput<Schemas[K & string]>>,
						NoInfer<QueryAccess<() => Authorizers[K & string]>>,
						NoInfer<Awaited<Results[K]>>
					> & { readonly query: K },
				) => boolean
			>
		>;
	};
};

type QueryMachine<
	Schemas extends Record<string, unknown>,
	Results extends Record<string, unknown>,
> = {
	/**
	 * Parse, authorize, read, and check a named query using the supplied input.
	 * Returns the read result after all synchronous postconditions pass.
	 * @param command Storage context, query name, actor, and raw input.
	 */
	readonly query: <K extends Extract<keyof Results, string>>(
		command: QueryCommand<K, NoInfer<QueryInput<Schemas[K]>>>,
	) => Promise<Awaited<Results[K]>>;
};

type QueryOnly<
	Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
> = {
	/**
	 * Stable name included in query check errors.
	 */
	readonly name: string;
	/**
	 * Named reads with independent input and authorization contracts.
	 */
	readonly queries: QueryDefinitions<Schemas, Authorizers, Readers, Results>;
	readonly events?: never;
	readonly key?: never;
	readonly state?: never;
	readonly states?: never;
	readonly lock?: never;
	readonly save?: never;
	readonly create?: never;
	/**
	 * Parsed input supplied after validation succeeds.
	 */
	readonly input?: never;
	readonly scope?: never;
	readonly authorize?: never;
	readonly guard?: never;
	readonly observe?: never;
	readonly invariants?: never;
	readonly audit?: never;
	readonly clock?: never;
};

type Result<Row, Key extends PropertyKey, State> = Row extends unknown
	? Key extends keyof Row
		? [Row[Key] & State] extends [never]
			? never
			: Readonly<Omit<Row, Key> & { [K in Key]: Row[K] & State }>
		: never
	: never;

type CreationEvents<From extends Sources<State>, To extends Destinations<State>, State> = {
	[E in keyof From & keyof To]: Extract<From[E][number], Absent<State>> extends never ? never : E;
}[keyof From & keyof To];

type CreationState<
	From extends Sources<State>,
	To extends Destinations<State>,
	State,
> = To[CreationEvents<From, To, State>];

type CreationContext<
	Row,
	Input,
	Id,
	State,
	From extends Sources<State>,
	To extends Destinations<State>,
> = Omit<
	CreateContext<Row, Input, Id, State, Extract<From[keyof From][number], Absent<State>>>,
	"to"
> & {
	readonly to: CreationState<From, To, State>;
	readonly event: Extract<CreationEvents<From, To, State>, string>;
};

type IdentityRequirement<Id, Row, Key extends keyof Row> = unknown extends Id
	? unknown
	: [Id] extends [Row[Key]]
		? unknown
		: never;

type MachineRow<Row, Key extends keyof Row, Created, StateKey extends keyof Row, State> = Row &
	(unknown extends Row[Key]
		? Omit<NonNullable<Awaited<Created>>, StateKey> & { [K in StateKey]: State }
		: unknown);

type EventContext<
	Row,
	Input,
	Id,
	State,
	From extends State | Absent<State>,
	To,
	Key extends keyof Row,
	Event extends string,
> = Omit<PhaseContext<Result<Row, Key, From>, Input, Id, State, From>, "event" | "to"> & {
	readonly event: Event;
	readonly to: To;
};

type Sources<State> = Record<string, readonly State[] | readonly [Absent<State>]>;
type Destinations<State> = Record<string, State>;

type PersistedContext<Row, Input, Id, State, From extends State | Absent<State>> = Omit<
	Context<Row, Input, Id, State, From>,
	"row"
> & { readonly row: Readonly<Row> };

type IdempotentEvents<Policies> = {
	[E in keyof Policies]: unknown extends Policies[E] ? never : E;
}[keyof Policies];
// Explicit generics can erase event policy inference.
type IdempotencyCommand<Event, Policies> = string extends keyof Policies
	? { readonly idempotencyKey?: string }
	: Event extends IdempotentEvents<Policies>
		? { readonly idempotencyKey: string }
		: { readonly idempotencyKey?: never };

type RoutedCommand<
	Id,
	Row extends object,
	Schema,
	StateKey extends keyof Row,
	State,
	From extends Sources<State>,
	To extends Destinations<State>,
	Entry,
	Policies,
> = {
	[Event in Extract<keyof From & keyof To, string>]: Command<
		Event,
		InputOf<Schema>,
		Id,
		PersistedContext<
			Result<Row, StateKey, To[Event]>,
			OutputOf<Schema>,
			Id,
			State,
			From[Event][number]
		> & { readonly event: Event; readonly to: To[Event] },
		NoInfer<Entry>
	> &
		IdempotencyCommand<Event, Policies>;
}[Extract<keyof From & keyof To, string>];

// Infer transition literals before typing their callbacks.
type EventRule<
	Row,
	Input,
	Id,
	State,
	Protected extends keyof Row,
	StateKey extends keyof Row,
	From extends readonly (State | Absent<State>)[],
	To extends State,
	Observation,
	Observed extends boolean,
	Enabled extends boolean = false,
	Event extends string = string,
	SavedRow = Row,
> = Omit<
	Rule<
		Row,
		Input,
		Id,
		State,
		Protected,
		NoInfer<From[number]>,
		NoInfer<To>,
		NoInfer<Observation>,
		StateKey
	>,
	"from" | "to" | "ensures" | "authorize" | "guard" | "patch" | "idempotency" | "effects"
> & {
	/**
	 * Identify attempts and handle completed commands after authorization.
	 */
	readonly idempotency?: Enabled extends true
		? Idempotency<Result<SavedRow, StateKey, NoInfer<To>>, Input, Id, Event>
		: never;
	/**
	 * Event authorization, including completed command retries.
	 * @param context Parsed input, actor, and current execution context.
	 */
	readonly authorize?: (
		context: EventContext<
			Row,
			Input,
			Id,
			State,
			Enabled extends true ? State | Extract<From[number], Absent<State>> : From[number],
			To,
			StateKey,
			Event
		>,
	) => Awaitable<void>;
	readonly guard?: (
		context: EventContext<Row, Input, Id, State, From[number], To, StateKey, Event>,
	) => Awaitable<void>;
	readonly patch?: (
		context: EventContext<Row, Input, Id, State, From[number], To, StateKey, Event>,
	) => Awaitable<Patch<Row, Protected>>;
	/**
	 * Prepare durable work using the saved row before final checks.
	 * Requires onTransitionSuccess to report the requested effect names.
	 */
	readonly effects?: readonly EffectBinding<
		Omit<EventContext<Row, Input, Id, State, From[number], To, StateKey, Event>, "row"> & {
			readonly row: Result<SavedRow, StateKey, To>;
		},
		Input
	>[];
	/**
	 * Allowed sources; [absent] declares creation and requires create.
	 */
	readonly from: From;
	/**
	 * Destination state required from the writer and replay handler.
	 */
	readonly to: To;
	/**
	 * Named synchronous predicates over before and after observations.
	 * Requires observe; only literal true satisfies a predicate.
	 * Each predicate receives its declared postcondition facts.
	 */
	readonly ensures?: Observed extends true
		? Rule<
				Row,
				Input,
				Id,
				State,
				Protected,
				NoInfer<From[number]>,
				NoInfer<To>,
				NoInfer<Observation>,
				StateKey
			>["ensures"] extends infer Checks
			? Checks extends Readonly<Record<string, (context: infer C) => boolean>>
				? Readonly<
						Record<
							string,
							(
								context: Omit<C, "event" | "row"> & {
									readonly event: Event;
									readonly row: Result<SavedRow, StateKey, To>;
								},
							) => boolean
						>
					>
				: never
			: never
		: never;
};

type Definition<
	Id,
	Row extends Record<Key | StateKey, unknown>,
	Schema,
	Key extends string,
	StateKey extends string,
	State,
	From extends Sources<State>,
	To extends Destinations<State>,
	Entry,
	Observation,
	Observed extends boolean,
	Policies extends Record<string, unknown> = Record<never, never>,
	Enabled extends boolean = false,
	Effects extends EffectDeclarations = Record<never, never>,
	Targets extends Record<string, unknown> = Record<never, never>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
> = {
	/**
	 * Stable machine name used in errors and command fingerprints.
	 */
	readonly name: string;
	/**
	 * Row identity field that must match the command id.
	 */
	readonly key: Key;
	/**
	 * Row field containing the current declared state.
	 */
	readonly state: StateKey;
	/**
	 * Nonempty, unique state values in ascending hierarchy order.
	 */
	readonly states: readonly State[];
	/**
	 * Load and coordinate access to the entity through application-owned persistence.
	 * Return undefined when absent; storage isolation is application-owned.
	 * @param context Parsed input and entity identity.
	 */
	readonly lock: (context: {
		readonly input: OutputOf<Schema>;
		readonly id: Id;
	}) => Awaitable<Row | undefined>;
	/**
	 * Conditionally persist the destination and all related business writes.
	 * Return the saved row or undefined on conflict.
	 * @param context Source row, destination, patch, and related-write inputs.
	 */
	readonly save: (
		context: SaveContext<
			Row,
			Id & Row[Key],
			State,
			OutputOf<Schema>,
			Extract<keyof From & keyof To, string>
		>,
	) => Awaitable<NoInfer<Readonly<Row>> | undefined>;
	/**
	 * Insert a missing entity and related writes using application-owned persistence.
	 * Required when an event declares creation from absence.
	 * @param context Missing entity context, destination, and initial patch.
	 */
	readonly create?: (
		context: CreationContext<Row, OutputOf<Schema>, Id & Row[Key], State, From, To>,
	) => Created;
	/**
	 * Input callback for validation before storage access.
	 */
	readonly input?: Schema & InputCallback;
	/**
	 * Shared coordination before lock for cross-entity constraints.
	 * @param context Parsed command data for coordination before lock.
	 */
	readonly scope?: (context: {
		/**
		 * Entity identity requested by the command.
		 */
		readonly id: Id & Row[Key];
		/**
		 * Parsed command input, borrowed without copying.
		 */
		readonly input: OutputOf<Schema>;
		/**
		 * Application actor used by authorization.
		 */
		readonly actor: Actor;
	}) => Awaitable<void>;
	/**
	 * Shared authorization before event authorization and identification.
	 * @param context Parsed input, actor, and current execution context.
	 */
	readonly authorize?: (
		context: PhaseContext<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			State,
			State | Extract<NoInfer<From[keyof From][number]>, Absent<State>>
		> & { readonly event: Extract<keyof From & keyof To, string> },
	) => Awaitable<void>;
	/**
	 * Shared precondition before event guards, patches, and writers.
	 * @param context Authorized transition context before business writes.
	 */
	readonly guard?: (
		context: PhaseContext<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			State,
			State | Extract<NoInfer<From[keyof From][number]>, Absent<State>>
		> & { readonly event: Extract<keyof From & keyof To, string> },
	) => Awaitable<void>;
	/**
	 * Read persisted facts before checks and after all transition writes.
	 * Required for invariants and ensures; observations must remain stable.
	 * @param context Transition identity and parsed input for persisted facts.
	 */
	readonly observe?: (
		context: ObservationContext<
			OutputOf<Schema>,
			Id & Row[Key],
			Extract<keyof From & keyof To, string>
		>,
	) => Awaitable<Observation>;
	/**
	 * Named synchronous predicates checked before and after writes.
	 */
	readonly invariants?: Observed extends true
		? Readonly<Record<string, Invariant<Observation>>>
		: never;
	/**
	 * Application clock used once per transition; defaults to new Date().
	 */
	readonly clock?: () => Date;
	/**
	 * Declared event transitions and their execution requirements.
	 * Infer graph literals before contextualizing callback consumers.
	 */
	readonly events: {
		[E in keyof From & keyof To]: { readonly from: From[E]; readonly to: To[E] };
	} & NoInfer<{
		[E in keyof From & keyof To]: Omit<
			EventRule<
				Row,
				OutputOf<Schema>,
				Id & Row[Key],
				State,
				Key | StateKey,
				StateKey,
				From[E],
				To[E],
				Observation,
				Observed,
				Enabled,
				Extract<E, string>,
				MachineRow<Row, Key, Created, StateKey, State>
			>,
			"from" | "to"
		>;
	}> & {
			[E in keyof Policies]: Partial<
				Readonly<
					Record<
						"from" | "to" | "authorize" | "guard" | "patch" | "effects" | "ensures",
						unknown
					>
				>
			> & { readonly idempotency?: Policies[E] };
		} & {
			[E in keyof Effects]: Partial<
				Readonly<
					Record<
						"from" | "to" | "authorize" | "guard" | "patch" | "ensures" | "idempotency",
						unknown
					>
				>
			> & {
				/**
				 * Work prepared from this event's saved destination row.
				 */
				readonly effects?: BoundEffects<
					Effects[E],
					Omit<
						Context<
							Row,
							OutputOf<Schema>,
							Id & Row[Key],
							State,
							Enabled extends true
								?
										| State
										| Extract<
												NoInfer<From>[E & keyof From][number],
												Absent<State>
										  >
								: NoInfer<From>[E & keyof From][number]
						>,
						"row" | "to" | "event"
					> & {
						readonly event: Extract<E, string>;
						/**
						 * Saved destination row validated against command identity and state.
						 */
						readonly row: Result<
							MachineRow<Row, Key, Created, StateKey, State>,
							StateKey,
							NoInfer<To>[E & keyof To]
						>;
						/**
						 * Declared destination state for this event.
						 */
						readonly to: NoInfer<To>[E & keyof To];
					},
					OutputOf<Schema>,
					RoutedCommand<
						Id & Row[Key],
						Row,
						Schema,
						StateKey,
						State,
						From,
						To,
						Entry,
						Policies
					>,
					E extends keyof Targets ? Targets[E] : unknown
				>;
			};
		} & {
			[E in keyof Targets]: {
				readonly effects?: {
					readonly [Index in keyof Targets[E]]: {
						readonly effect?: unknown;
						readonly input?: unknown;
						readonly onResult?: {
							readonly machine?: Targets[E][Index];
							readonly command?: unknown;
						};
					};
				};
			};
		};
	/**
	 * Persist the command auditEntry output with the same parsed input.
	 * Runs after business writes and effect preparation, before final checks.
	 * @param context Audit payload and parsed input.
	 */
	readonly audit?: (context: AuditContext<OutputOf<Schema>, Entry>) => Awaitable<unknown>;
	/**
	 * Runs outside the lifecycle after enclosing transitions succeed.
	 * Use saved facts and effect names to arrange execution after commit.
	 * Hook errors propagate; Continuant does not commit or roll back storage.
	 * @param context Saved transition facts and requested effect names.
	 */
	readonly onTransitionSuccess?: (
		context: TransitionSuccessContext<
			Result<MachineRow<Row, Key, Created, StateKey, State>, StateKey, State>,
			OutputOf<Schema>,
			Id & Row[Key],
			State,
			EffectNames<NoInfer<Effects>>,
			Extract<keyof From & keyof To, string>
		>,
	) => Awaitable<unknown>;
};

// Only declared absence events make creation mandatory.
type CreationRequirement<
	Row,
	Input,
	Id,
	State,
	From extends Sources<State>,
	To extends Destinations<State>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
> = [Extract<NoInfer<From[keyof From][number]>, Absent<State>>] extends [never]
	? unknown
	: {
			/**
			 * Insert the missing entity and related writes through application-owned persistence.
			 * @param context Creation identity, input, destination, and patch.
			 */
			readonly create: (context: CreationContext<Row, Input, Id, State, From, To>) => Created;
		};

/**
 * Inferred command, result, and navigation contracts of a lifecycle machine.
 * Returned by defineMachine; ordinary definitions need no generic arguments.
 */
export type Machine<
	Id,
	Row extends object,
	Schema,
	StateKey extends keyof Row,
	State,
	From extends Sources<State>,
	To extends Destinations<State>,
	Entry,
	Policies extends Record<string, unknown> = Record<never, never>,
> = {
	readonly [machineProtocol]: {
		readonly resolveEffect: (context: { effect: string; route: string }) => {
			readonly apply?: (
				context: import("./effect-protocol.js").EffectHandoffContext<
					OutputOf<Schema>,
					unknown,
					unknown
				>,
			) => Promise<void>;
		};
		readonly command?: RoutedCommand<
			Id,
			Row,
			Schema,
			StateKey,
			State,
			From,
			To,
			Entry,
			Policies
		>;
	};
	/**
	 * Stable machine name included in errors and command fingerprints.
	 */
	readonly name: string;
	/**
	 * Static transition navigation; it does not execute business rules.
	 */
	readonly graph: {
		/**
		 * Look up a static destination or undefined for a disallowed event.
		 * Does not authorize, validate, lock, write, or execute the transition.
		 * @param state Source state, or null for creation.
		 * @param event Event name to look up without executing callbacks.
		 */
		readonly next: (
			state: State | Extract<From[keyof From][number], Absent<State>>,
			event: Extract<keyof From & keyof To, string>,
		) => State | undefined;
	};
	/**
	 * Execute the command and return its saved row.
	 * Rejects on failed requirements. The caller owns storage consistency.
	 * Database transactions must roll back failures and await commit.
	 * @param command Storage entity, event, actor, input, and audit builder.
	 */
	readonly send: <E extends Extract<keyof From & keyof To, string>>(
		command: Command<
			E,
			InputOf<Schema>,
			Id,
			PersistedContext<
				Result<Row, StateKey, To[E]>,
				OutputOf<Schema>,
				Id,
				State,
				From[E][number]
			> & {
				readonly event: E;
				readonly to: To[E];
			},
			NoInfer<Entry>
		> &
			IdempotencyCommand<NoInfer<E>, Policies>,
	) => Promise<Result<Row, StateKey, To[E]>>;
};

// Resolve parser protocols once, outside the send path.
function parser(input: unknown) {
	if (input === undefined) return undefined;
	if (typeof input !== "function")
		throw new ContinuantError("DEFINITION", "Input must be a callback");
	return input as (input: unknown) => Awaitable<unknown>;
}

// Query metadata is captured once, outside the execution path.
function compileQueries(name: string, definitions: unknown) {
	type Base = QueryAuthorizationContext<unknown>;
	type Read = QueryContext<unknown, unknown>;
	type Ensures = QueryEnsuresContext<unknown, unknown, unknown>;
	type Compiled = {
		parse: ((input: unknown) => Awaitable<unknown>) | undefined;
		authorize: ((context: Base) => unknown) | undefined;
		read: (context: Read) => unknown;
		checks: readonly (readonly [string, (context: Ensures) => boolean])[];
	};
	const queries = new Map<string, Compiled>();
	if (definitions !== undefined) {
		if (definitions === null || typeof definitions !== "object" || Array.isArray(definitions))
			throw new ContinuantError("DEFINITION", "queries must be an object");
		for (const [key, value] of Object.entries(definitions)) {
			if (!key || !value || typeof value !== "object" || Array.isArray(value))
				throw new ContinuantError("DEFINITION", "Queries require names and definitions");
			const definition = value as Record<string, unknown>;
			if (
				typeof definition.read !== "function" ||
				(definition.authorize !== undefined && typeof definition.authorize !== "function")
			)
				throw new ContinuantError("DEFINITION", `Invalid query callbacks: ${key}`);
			const predicates = definition.ensures;
			if (
				predicates !== undefined &&
				(predicates === null || typeof predicates !== "object" || Array.isArray(predicates))
			)
				throw new ContinuantError("DEFINITION", `Invalid query checks: ${key}`);
			const checks: (readonly [string, (context: Ensures) => boolean])[] = [];
			if (predicates !== undefined)
				for (const [rule, predicate] of Object.entries(predicates)) {
					if (!rule || typeof predicate !== "function")
						throw new ContinuantError(
							"DEFINITION",
							`Invalid query check: ${key}.${rule}`,
						);
					checks.push(Object.freeze([rule, predicate as (context: Ensures) => boolean]));
				}
			queries.set(key, {
				parse: parser(definition.input),
				authorize: definition.authorize as Compiled["authorize"],
				read: definition.read as Compiled["read"],
				checks: Object.freeze(checks),
			});
		}
	}
	return async (command: QueryCommand<string, unknown>): Promise<unknown> => {
		return machineLifecycle(async () => {
			const query = queries.get(command.query);
			if (!query) throw new ContinuantError("STATE", "Unknown query");
			if (typeof command.actor?.id !== "string" || !command.actor.id)
				throw new ContinuantError("INPUT", "Actor identity is required");
			const input = query.parse ? await query.parse(command.input) : command.input;
			const context = {
				input,
				actor: command.actor,
				query: command.query,
				access: undefined as unknown,
			};
			if (query.authorize) context.access = await query.authorize(context);
			const result = await query.read(context);
			if (query.checks.length > 0) {
				// Predicates share one context with the parsed input.
				const facts = {
					input,
					actor: command.actor,
					query: command.query,
					access: context.access,
					result,
				};
				// Direct tuple access avoids iterator overhead in query checks.
				for (let index = 0; index < query.checks.length; index++) {
					const entry = query.checks[index] as (typeof query.checks)[number];
					const rule = entry[0];
					const predicate = entry[1];
					let checked: unknown;
					try {
						checked = predicate(facts as Ensures);
					} catch (cause) {
						throw new QueryInvariantError(name, command.query, rule, cause);
					}
					if (checked !== true) {
						// Consume invalid async rejections without accepting them.
						if (
							checked !== null &&
							(typeof checked === "object" || typeof checked === "function")
						)
							void Promise.resolve(checked).catch(() => {});
						throw new QueryInvariantError(name, command.query, rule);
					}
				}
			}
			return result;
		});
	};
}

/**
 * Define a machine with inferred callback types and fixed rules.
 * send validates, coordinates, authorizes, checks, and persists using application callbacks.
 * The application owns rollback, commit, and execution scheduling.
 * No transaction is started or committed by Continuant.
 * Query-only definitions expose query without transition writers.
 * @param definition Machine rules, callback contracts, and storage hooks.
 * @returns A transition machine, query-only machine, or combined machine.
 */
export function defineMachine(
	definition: Omit<
		QueryOnly<
			Record<never, never>,
			Record<never, never>,
			Record<never, never>,
			Record<never, never>
		>,
		"queries"
	> & { readonly queries: Record<string, never> },
): Readonly<{ name: string }> & QueryMachine<Record<never, never>, Record<never, never>>;
export function defineMachine<const Name extends string, Schema, Access, Read>(
	definition: Omit<
		QueryOnly<
			Record<never, never>,
			Record<never, never>,
			Record<never, never>,
			Record<never, never>
		>,
		"queries"
	> & { readonly queries: SingleQuery<Name, Schema, Access, Read> },
): Readonly<{ name: string }> & QueryMachine<Record<Name, Schema>, Record<Name, Read>>;

export function defineMachine<
	const Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
>(
	definition: QueryOnly<Schemas, Authorizers, Readers, Results>,
): Readonly<{ name: string }> & QueryMachine<Schemas, Results>;

/**
 * Define a machine with inferred callback types and fixed rules.
 * send validates, coordinates, authorizes, checks, and persists using application callbacks.
 * The application owns rollback, commit, and execution scheduling.
 * No transaction is started or committed by Continuant.
 * Query-only definitions expose query without transition writers.
 * @param definition Machine rules, callback contracts, and storage hooks.
 * @returns A transition machine, query-only machine, or combined machine.
 */
export function defineMachine<
	Id,
	Row extends Record<Key | StateKey, unknown>,
	Schema,
	const Key extends string,
	const StateKey extends string,
	const States extends ReadonlyArray<Row[StateKey]>,
	const From extends Sources<States[number]>,
	const To extends Destinations<States[number]>,
	Entry,
	Observation,
	const QueryName extends string,
	QuerySchema,
	QueryAuthorization,
	QueryRead,
	const Policies extends Record<string, unknown>,
	const Effects extends EffectDeclarations,
	Targets extends Record<string, unknown>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
>(
	definition: Definition<
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		true,
		Policies,
		false,
		Effects,
		Targets,
		Created
	> & {
		readonly states: States;
		readonly queries: SingleQuery<QueryName, QuerySchema, QueryAuthorization, QueryRead>;
		readonly observe: (
			context: ObservationContext<
				OutputOf<Schema>,
				Id,
				Extract<keyof From & keyof To, string>
			>,
		) => Awaitable<Observation>;
	} & CreationRequirement<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			From,
			To,
			Created
		> &
		DispatchRequirement<
			Extract<keyof NoInfer<From> & keyof NoInfer<To>, string>,
			Result<
				MachineRow<Row, Key, Created, StateKey, States[number]>,
				StateKey,
				States[number]
			>,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			EffectNames<NoInfer<Effects>>
		> &
		IdentityRequirement<Id, Row, Key>,
): Machine<
	Id & Row[Key],
	MachineRow<Row, Key, Created, StateKey, States[number]>,
	Schema,
	StateKey,
	States[number],
	From,
	To,
	unknown extends Entry ? never : Entry,
	Policies
> &
	QueryMachine<Record<QueryName, QuerySchema>, Record<QueryName, QueryRead>>;
export function defineMachine<
	Id,
	Row extends Record<Key | StateKey, unknown>,
	Schema,
	const Key extends string,
	const StateKey extends string,
	const States extends ReadonlyArray<Row[StateKey]>,
	const From extends Sources<States[number]>,
	const To extends Destinations<States[number]>,
	Entry,
	Observation,
	const QueryName extends string,
	QuerySchema,
	QueryAuthorization,
	QueryRead,
	const Policies extends Record<string, unknown>,
	const Effects extends EffectDeclarations,
	Targets extends Record<string, unknown>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
>(
	definition: Definition<
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		false,
		Policies,
		false,
		Effects,
		Targets,
		Created
	> & {
		readonly states: States;
		readonly queries: SingleQuery<QueryName, QuerySchema, QueryAuthorization, QueryRead>;
		readonly observe?: never;
	} & CreationRequirement<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			From,
			To,
			Created
		> &
		DispatchRequirement<
			Extract<keyof NoInfer<From> & keyof NoInfer<To>, string>,
			Result<
				MachineRow<Row, Key, Created, StateKey, States[number]>,
				StateKey,
				States[number]
			>,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			EffectNames<NoInfer<Effects>>
		> &
		IdentityRequirement<Id, Row, Key>,
): Machine<
	Id & Row[Key],
	MachineRow<Row, Key, Created, StateKey, States[number]>,
	Schema,
	StateKey,
	States[number],
	From,
	To,
	unknown extends Entry ? never : Entry,
	Policies
> &
	QueryMachine<Record<QueryName, QuerySchema>, Record<QueryName, QueryRead>>;
export function defineMachine<
	Id,
	Row extends Record<Key | StateKey, unknown>,
	Schema,
	const Key extends string,
	const StateKey extends string,
	const States extends ReadonlyArray<Row[StateKey]>,
	const From extends Sources<States[number]>,
	const To extends Destinations<States[number]>,
	Entry,
	Observation,
	const QueryName extends string,
	QuerySchema,
	QueryAuthorization,
	QueryRead,
	const Policies extends Record<string, unknown>,
	const Effects extends EffectDeclarations,
	Targets extends Record<string, unknown>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
>(
	definition: Definition<
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		true,
		Policies,
		true,
		Effects,
		Targets,
		Created
	> & {
		readonly states: States;
		readonly queries: SingleQuery<QueryName, QuerySchema, QueryAuthorization, QueryRead>;
		readonly observe: (
			context: ObservationContext<
				OutputOf<Schema>,
				Id,
				Extract<keyof From & keyof To, string>
			>,
		) => Awaitable<Observation>;
	} & CreationRequirement<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			From,
			To,
			Created
		> &
		DispatchRequirement<
			Extract<keyof NoInfer<From> & keyof NoInfer<To>, string>,
			Result<
				MachineRow<Row, Key, Created, StateKey, States[number]>,
				StateKey,
				States[number]
			>,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			EffectNames<NoInfer<Effects>>
		> &
		IdentityRequirement<Id, Row, Key>,
): Machine<
	Id & Row[Key],
	MachineRow<Row, Key, Created, StateKey, States[number]>,
	Schema,
	StateKey,
	States[number],
	From,
	To,
	unknown extends Entry ? never : Entry,
	Policies
> &
	QueryMachine<Record<QueryName, QuerySchema>, Record<QueryName, QueryRead>>;
export function defineMachine<
	Id,
	Row extends Record<Key | StateKey, unknown>,
	Schema,
	const Key extends string,
	const StateKey extends string,
	const States extends ReadonlyArray<Row[StateKey]>,
	const From extends Sources<States[number]>,
	const To extends Destinations<States[number]>,
	Entry,
	Observation,
	const QueryName extends string,
	QuerySchema,
	QueryAuthorization,
	QueryRead,
	const Policies extends Record<string, unknown>,
	const Effects extends EffectDeclarations,
	Targets extends Record<string, unknown>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
>(
	definition: Definition<
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		false,
		Policies,
		true,
		Effects,
		Targets,
		Created
	> & {
		readonly states: States;
		readonly queries: SingleQuery<QueryName, QuerySchema, QueryAuthorization, QueryRead>;
		readonly observe?: never;
	} & CreationRequirement<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			From,
			To,
			Created
		> &
		DispatchRequirement<
			Extract<keyof NoInfer<From> & keyof NoInfer<To>, string>,
			Result<
				MachineRow<Row, Key, Created, StateKey, States[number]>,
				StateKey,
				States[number]
			>,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			EffectNames<NoInfer<Effects>>
		> &
		IdentityRequirement<Id, Row, Key>,
): Machine<
	Id & Row[Key],
	MachineRow<Row, Key, Created, StateKey, States[number]>,
	Schema,
	StateKey,
	States[number],
	From,
	To,
	unknown extends Entry ? never : Entry,
	Policies
> &
	QueryMachine<Record<QueryName, QuerySchema>, Record<QueryName, QueryRead>>;
export function defineMachine<
	Id,
	Row extends Record<Key | StateKey, unknown>,
	Schema,
	const Key extends string,
	const StateKey extends string,
	const States extends ReadonlyArray<Row[StateKey]>,
	const From extends Sources<States[number]>,
	const To extends Destinations<States[number]>,
	Entry,
	Observation,
	const Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
	const Policies extends Record<string, unknown>,
	const Effects extends EffectDeclarations,
	Targets extends Record<string, unknown>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
>(
	definition: Definition<
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		true,
		Policies,
		false,
		Effects,
		Targets,
		Created
	> & {
		readonly states: States;
		readonly queries?: QueryDefinitions<Schemas, Authorizers, Readers, Results>;
		readonly observe: (
			context: ObservationContext<
				OutputOf<Schema>,
				Id,
				Extract<keyof From & keyof To, string>
			>,
		) => Awaitable<Observation>;
	} & CreationRequirement<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			From,
			To,
			Created
		> &
		DispatchRequirement<
			Extract<keyof NoInfer<From> & keyof NoInfer<To>, string>,
			Result<
				MachineRow<Row, Key, Created, StateKey, States[number]>,
				StateKey,
				States[number]
			>,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			EffectNames<NoInfer<Effects>>
		> &
		IdentityRequirement<Id, Row, Key>,
): Machine<
	Id & Row[Key],
	MachineRow<Row, Key, Created, StateKey, States[number]>,
	Schema,
	StateKey,
	States[number],
	From,
	To,
	unknown extends Entry ? never : Entry,
	Policies
> &
	QueryMachine<Schemas, Results>;
/**
 * Define a machine with inferred callback types and fixed rules.
 * send validates, coordinates, authorizes, checks, and persists using application callbacks.
 * The application owns rollback, commit, and execution scheduling.
 * No transaction is started or committed by Continuant.
 * Query-only definitions expose query without transition writers.
 * @param definition Machine rules, callback contracts, and storage hooks.
 * @returns A transition machine, query-only machine, or combined machine.
 */
export function defineMachine<
	Id,
	Row extends Record<Key | StateKey, unknown>,
	Schema,
	const Key extends string,
	const StateKey extends string,
	const States extends ReadonlyArray<Row[StateKey]>,
	const From extends Sources<States[number]>,
	const To extends Destinations<States[number]>,
	Entry,
	Observation,
	const Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
	const Policies extends Record<string, unknown>,
	const Effects extends EffectDeclarations,
	Targets extends Record<string, unknown>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
>(
	definition: Definition<
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		false,
		Policies,
		false,
		Effects,
		Targets,
		Created
	> & {
		readonly states: States;
		readonly queries?: QueryDefinitions<Schemas, Authorizers, Readers, Results>;
		readonly observe?: never;
	} & CreationRequirement<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			From,
			To,
			Created
		> &
		DispatchRequirement<
			Extract<keyof NoInfer<From> & keyof NoInfer<To>, string>,
			Result<
				MachineRow<Row, Key, Created, StateKey, States[number]>,
				StateKey,
				States[number]
			>,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			EffectNames<NoInfer<Effects>>
		> &
		IdentityRequirement<Id, Row, Key>,
): Machine<
	Id & Row[Key],
	MachineRow<Row, Key, Created, StateKey, States[number]>,
	Schema,
	StateKey,
	States[number],
	From,
	To,
	unknown extends Entry ? never : Entry,
	Policies
> &
	QueryMachine<Schemas, Results>;
/**
 * Define a machine with inferred callback types and fixed rules.
 * send validates, coordinates, authorizes, checks, and persists using application callbacks.
 * The application owns rollback, commit, and execution scheduling.
 * No transaction is started or committed by Continuant.
 * Query-only definitions expose query without transition writers.
 * @param definition Machine rules, callback contracts, and storage hooks.
 * @returns A transition machine, query-only machine, or combined machine.
 */
export function defineMachine<
	Id,
	Row extends Record<Key | StateKey, unknown>,
	Schema,
	const Key extends string,
	const StateKey extends string,
	const States extends ReadonlyArray<Row[StateKey]>,
	const From extends Sources<States[number]>,
	const To extends Destinations<States[number]>,
	Entry,
	Observation,
	const Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
	const Policies extends Record<string, unknown>,
	const Effects extends EffectDeclarations,
	Targets extends Record<string, unknown>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
>(
	definition: Definition<
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		true,
		Policies,
		true,
		Effects,
		Targets,
		Created
	> & {
		readonly states: States;
		readonly queries?: QueryDefinitions<Schemas, Authorizers, Readers, Results>;
		readonly observe: (
			context: ObservationContext<
				OutputOf<Schema>,
				Id,
				Extract<keyof From & keyof To, string>
			>,
		) => Awaitable<Observation>;
	} & CreationRequirement<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			From,
			To,
			Created
		> &
		DispatchRequirement<
			Extract<keyof NoInfer<From> & keyof NoInfer<To>, string>,
			Result<
				MachineRow<Row, Key, Created, StateKey, States[number]>,
				StateKey,
				States[number]
			>,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			EffectNames<NoInfer<Effects>>
		> &
		IdentityRequirement<Id, Row, Key>,
): Machine<
	Id & Row[Key],
	MachineRow<Row, Key, Created, StateKey, States[number]>,
	Schema,
	StateKey,
	States[number],
	From,
	To,
	unknown extends Entry ? never : Entry,
	Policies
> &
	QueryMachine<Schemas, Results>;
/**
 * Define a machine with inferred callback types and fixed rules.
 * send validates, coordinates, authorizes, checks, and persists using application callbacks.
 * The application owns rollback, commit, and execution scheduling.
 * No transaction is started or committed by Continuant.
 * Query-only definitions expose query without transition writers.
 * @param definition Machine rules, callback contracts, and storage hooks.
 * @returns A transition machine, query-only machine, or combined machine.
 */
export function defineMachine<
	Id,
	Row extends Record<Key | StateKey, unknown>,
	Schema,
	const Key extends string,
	const StateKey extends string,
	const States extends ReadonlyArray<Row[StateKey]>,
	const From extends Sources<States[number]>,
	const To extends Destinations<States[number]>,
	Entry,
	Observation,
	const Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
	const Policies extends Record<string, unknown>,
	const Effects extends EffectDeclarations,
	Targets extends Record<string, unknown>,
	Created extends Awaitable<Row | undefined> = Awaitable<Row | undefined>,
>(
	definition: Definition<
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		false,
		Policies,
		true,
		Effects,
		Targets,
		Created
	> & {
		readonly states: States;
		readonly queries?: QueryDefinitions<Schemas, Authorizers, Readers, Results>;
		readonly observe?: never;
	} & CreationRequirement<
			Row,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			From,
			To,
			Created
		> &
		DispatchRequirement<
			Extract<keyof NoInfer<From> & keyof NoInfer<To>, string>,
			Result<
				MachineRow<Row, Key, Created, StateKey, States[number]>,
				StateKey,
				States[number]
			>,
			OutputOf<Schema>,
			Id & Row[Key],
			States[number],
			EffectNames<NoInfer<Effects>>
		> &
		IdentityRequirement<Id, Row, Key>,
): Machine<
	Id & Row[Key],
	MachineRow<Row, Key, Created, StateKey, States[number]>,
	Schema,
	StateKey,
	States[number],
	From,
	To,
	unknown extends Entry ? never : Entry,
	Policies
> &
	QueryMachine<Schemas, Results>;
/**
 * Define a machine with inferred callback types and fixed rules.
 * send validates, coordinates, authorizes, checks, and persists using application callbacks.
 * The application owns rollback, commit, and execution scheduling.
 * No transaction is started or committed by Continuant.
 * Query-only definitions expose query without transition writers.
 */
export function defineMachine<
	Id extends Row[Key],
	Row extends Record<Key | StateKey, unknown>,
	Schema = undefined,
	const Key extends string = Extract<keyof Row, string>,
	const StateKey extends string = Extract<keyof Row, string>,
	const States extends ReadonlyArray<Row[StateKey]> = ReadonlyArray<Row[StateKey]>,
	const From extends Sources<States[number]> = Sources<States[number]>,
	const To extends Destinations<States[number]> = Destinations<States[number]>,
	Entry = never,
	Observation = unknown,
	const Schemas extends Record<string, unknown> = Record<never, never>,
	Authorizers extends Record<string, unknown> = Record<never, never>,
	Readers extends Record<string, unknown> = Record<never, never>,
	Results extends Record<string, unknown> = Record<never, never>,
>(value: unknown): unknown {
	const configuration = value as
		| (Definition<
				Id,
				Row,
				Schema,
				Key,
				StateKey,
				States[number],
				From,
				To,
				Entry,
				Observation,
				true
		  > & {
				readonly states: States;
				readonly queries?: QueryDefinitions<Schemas, Authorizers, Readers, Results>;
		  })
		| QueryOnly<Schemas, Authorizers, Readers, Results>;
	if (!configuration.name) throw new ContinuantError("DEFINITION", "Machine name is required");
	const query = compileQueries(configuration.name, configuration.queries);
	if (configuration.events === undefined) {
		if (
			configuration.queries === undefined ||
			[
				"key",
				"state",
				"states",
				"lock",
				"save",
				"create",
				"input",
				"scope",
				"authorize",
				"guard",
				"observe",
				"invariants",
				"audit",
				"clock",
			].some((key) => Object.hasOwn(configuration, key))
		)
			throw new ContinuantError(
				"DEFINITION",
				"Query-only machines cannot define lifecycle fields",
			);
		return Object.freeze({ name: configuration.name, query });
	}
	const definition = configuration as Definition<
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		true
	> & { readonly states: States };
	if (
		typeof definition.lock !== "function" ||
		typeof definition.save !== "function" ||
		!Array.isArray(definition.states)
	)
		throw new ContinuantError(
			"DEFINITION",
			"Lifecycle machines require lock, save, and states",
		);
	type State = States[number];
	type Input = OutputOf<Schema>;
	type Event = Extract<keyof From & keyof To, string>;
	type RuntimeContext = PhaseContext<Row, Input, Id, State, State | Absent<State>> & {
		readonly event: Event;
	};
	type RuntimeRule = Omit<
		Rule<
			Row,
			Input,
			Id,
			State,
			Key | StateKey,
			State | Absent<State>,
			State,
			Observation,
			StateKey
		>,
		"effects"
	> & { readonly effects?: readonly RuntimeEffectBinding<never, Input>[] };
	const stateKey = definition.state;
	const idKey = definition.key;
	const ranks = new Map<unknown, number>();
	const objects: [object, number][] = [];
	const negativeZero = Symbol();
	const key = (state: unknown) => (Object.is(state, -0) ? negativeZero : state);
	function rank(state: unknown): number | undefined {
		const direct = ranks.get(key(state));
		if (direct !== undefined || state === null || typeof state !== "object") return direct;
		for (const [value, index] of objects) if (equalState(value, state)) return index;
		return undefined;
	}
	for (const [index, state] of definition.states.entries()) {
		if (state === absent || rank(state) !== undefined)
			throw new ContinuantError("DEFINITION", "States must be unique and cannot use absent");
		ranks.set(key(state), index);
		if (state !== null && typeof state === "object") objects.push([state, index]);
	}
	const isCreation = (state: unknown) =>
		state === absent || (state === null && rank(null) === undefined);
	if (!definition.name || ranks.size === 0 || Object.is(stateKey, idKey))
		throw new ContinuantError(
			"DEFINITION",
			"States must be nonempty; key and state must differ",
		);
	const observe = definition.observe;
	if (observe !== undefined && typeof observe !== "function")
		throw new ContinuantError("DEFINITION", "observe must be a function");
	if (definition.create !== undefined && typeof definition.create !== "function")
		throw new ContinuantError("DEFINITION", "create must be a function");
	// Capture checks so later configuration edits cannot skip them.
	function checks<Value>(
		value: Readonly<Record<string, (context: Value) => boolean>> | undefined,
	) {
		if (value === undefined)
			return [] as readonly (readonly [string, (context: Value) => boolean])[];
		if (!observe || !value || typeof value !== "object" || Array.isArray(value))
			throw new ContinuantError(
				"DEFINITION",
				"Named checks require observe and a rule object",
			);
		return Object.freeze(
			Object.entries(value).map(([name, check]) => {
				if (!name || typeof check !== "function")
					throw new ContinuantError(
						"DEFINITION",
						"Checks require names and predicate functions",
					);
				return Object.freeze([name, check] as const);
			}),
		);
	}
	const invariants = checks<Readonly<Observation>>(definition.invariants);
	type PostContext = Parameters<NonNullable<RuntimeRule["ensures"]>[string]>[0];
	const rules = new Map<
		string,
		RuntimeRule & {
			readonly checks: readonly (readonly [string, (context: PostContext) => boolean])[];
			readonly observed: boolean;
		}
	>();
	const graph = new Map<number, Map<string, State>>();
	for (const index of ranks.values()) graph.set(index, new Map());
	graph.set(-1, new Map());
	for (const event of Object.keys(definition.events)) {
		const rule = definition.events[event] as unknown as RuntimeRule | undefined;
		if (
			!rule ||
			!Object.hasOwn(rule, "to") ||
			rank(rule.to) === undefined ||
			!Array.isArray(rule.from) ||
			rule.from.length === 0
		)
			throw new ContinuantError("DEFINITION", `Invalid transition: ${event}`);
		const sources = new Set<number>();
		for (const from of rule.from) {
			const sourceRank = isCreation(from) ? -1 : rank(from);
			if (
				(isCreation(from)
					? !definition.create || rule.from.length !== 1
					: sourceRank === undefined) ||
				sources.has(sourceRank as number)
			)
				throw new ContinuantError("DEFINITION", `Invalid source state: ${event}`);
			if ((sourceRank as number) > (rank(rule.to) as number))
				throw new ContinuantError(
					"DEFINITION",
					`Transition moves backward in state order: ${event}`,
				);
			if (from !== null && typeof from === "object") ranks.set(from, sourceRank as number);
			sources.add(sourceRank as number);
			graph.get(sourceRank as number)?.set(event, rule.to);
		}
		if (Object.hasOwn(rule, "replay"))
			throw new ContinuantError("DEFINITION", "Use idempotency instead of replay");
		if (rule.to !== null && typeof rule.to === "object")
			ranks.set(rule.to, rank(rule.to) as number);
		const policy = rule.idempotency;
		if (
			policy !== undefined &&
			(!policy ||
				typeof policy !== "object" ||
				typeof policy.identify !== "function" ||
				(policy.input !== undefined && typeof policy.input !== "function") ||
				(policy.handle !== undefined && typeof policy.handle !== "function"))
		)
			throw new ContinuantError("DEFINITION", "Invalid idempotency callbacks");
		for (const binding of rule.effects ?? []) {
			const route = binding.onResult;
			if (
				route !== undefined &&
				(!route ||
					typeof route.command !== "function" ||
					(route.machine !== undefined &&
						(!route.machine?.[machineProtocol] ||
							typeof route.machine.send !== "function")))
			)
				throw new ContinuantError(
					"DEFINITION",
					"Effect result routing requires a command builder and a machine",
				);
		}
		const postconditions = checks(rule.ensures);
		// Caller edits must not change the compiled transition metadata.
		rules.set(
			event,
			Object.freeze({
				...rule,
				...(policy
					? {
							idempotency: Object.freeze({
								identify: policy.identify,
								...(policy.input ? { input: policy.input } : {}),
								...(policy.handle ? { handle: policy.handle } : {}),
							}),
						}
					: {}),
				from: Object.freeze([...rule.from]),
				checks: postconditions,
				effects: Object.freeze(
					(rule.effects ?? []).map((binding) =>
						Object.freeze({
							effect: binding.effect,
							input: binding.input,
							...(binding.onResult
								? { onResult: Object.freeze({ ...binding.onResult }) }
								: {}),
						}),
					),
				),
				// Observers serve checks, not standalone lifecycle side effects.
				observed: invariants.length > 0 || postconditions.length > 0,
			}),
		);
	}
	const parse = parser(definition.input);
	const { audit, lock, save, create, scope, onTransitionSuccess } = definition;
	// Shared callbacks see absence when creation is possible.
	const authorize = definition.authorize as
		| ((context: RuntimeContext) => Awaitable<void>)
		| undefined;
	const guard = definition.guard as ((context: RuntimeContext) => Awaitable<void>) | undefined;
	const clock = definition.clock ?? (() => new Date());
	const name = definition.name;
	// Static navigation skips authorization, guards, and persistence.
	function next(
		state: State | Extract<From[keyof From][number], Absent<State>>,
		event: Event,
	): State | undefined {
		return graph.get(isCreation(state) ? -1 : (rank(state) as number))?.get(event);
	}
	function verify<Value>(
		rules: readonly (readonly [string, (context: Value) => boolean])[],
		value: Value,
		event: string,
		phase: "before" | "after",
	) {
		for (const [rule, predicate] of rules) {
			let result: unknown;
			try {
				result = predicate(value);
			} catch (cause) {
				throw new InvariantError(name, event, rule, phase, cause);
			}
			// Truthy values and promises do not satisfy synchronous contracts.
			if (result !== true) {
				// Invalid async predicates must not leak rejected promises.
				if (result !== null && (typeof result === "object" || typeof result === "function"))
					void Promise.resolve(result).catch(() => {});
				throw new InvariantError(name, event, rule, phase);
			}
		}
	}
	async function read(context: ObservationContext<Input, Id, Event>, phase: "before" | "after") {
		try {
			return (await observe?.(context)) as Observation;
		} catch (cause) {
			throw new InvariantError(name, context.event, "$observe", phase, cause);
		}
	}
	function validateResult(value: unknown, id: Id, to: State) {
		if (value === undefined)
			throw new ContinuantError("CONFLICT", "Entity changed before the transition completed");
		if (
			value === null ||
			typeof value !== "object" ||
			!Object.hasOwn(value, stateKey) ||
			!Object.hasOwn(value, idKey) ||
			rank(to) === undefined ||
			!equalState(Reflect.get(value, stateKey), to) ||
			!Object.is(Reflect.get(value, idKey), id)
		)
			throw new ContinuantError(
				"CONFLICT",
				"Persistence returned an invalid destination or identity",
			);
	}
	function checkSource(
		row: Readonly<Row> | undefined,
		fromRank: number | undefined,
		event: Event,
		creation: boolean,
	) {
		if (creation && row !== undefined)
			throw new ContinuantError("CONFLICT", "Entity already exists");
		const edges = graph.get(fromRank as number);
		const destination = edges?.get(event);
		if (!edges?.has(event))
			throw new ContinuantError("STATE", "Event is not allowed from the current state");
		return destination as State;
	}
	async function prepareEffects(rule: RuntimeRule, context: RuntimeContext, replay = false) {
		for (const [index, binding] of (rule.effects ?? []).entries()) {
			const built = await binding.input(context as never);
			const input = { id: built.id, snapshot: built.snapshot };
			const route = JSON.stringify([
				name,
				context.event,
				index,
				binding.onResult?.machine?.name ?? name,
				!!binding.onResult,
			]);
			await binding.effect[effectProtocol].prepare({
				input: context.input,
				...input,
				existingOnly: replay,
				route,
			} as never);
		}
	}
	async function send<E extends Event>(
		command: Command<
			E,
			InputOf<Schema>,
			Id,
			PersistedContext<Result<Row, StateKey, To[E]>, Input, Id, State, From[E][number]> & {
				readonly event: E;
				readonly to: To[E];
			},
			// Builders cannot widen the payload type accepted by the hook.
			NoInfer<Entry>
		>,
		success: { context?: RuntimeContext },
	): Promise<Result<Row, StateKey, To[E]>> {
		// Reject a missing audit hook before any storage callbacks.
		const auditEntry = command.auditEntry;
		if (auditEntry !== undefined && (typeof auditEntry !== "function" || !audit))
			throw new ContinuantError(
				"INPUT",
				"auditEntry requires an audit hook and a builder function",
			);
		const rule = rules.get(command.event);
		if (!rule) throw new ContinuantError("STATE", "Unknown event");
		if (typeof command.actor?.id !== "string" || !command.actor.id)
			throw new ContinuantError("INPUT", "Actor identity is required");
		const key = command.idempotencyKey;
		if (rule.idempotency ? typeof key !== "string" || !key : key !== undefined)
			throw new ContinuantError(
				"INPUT",
				"Idempotency keys require an enabled event and a nonempty string",
			);
		const input = (parse ? await parse(command.input) : command.input) as Input;
		const identity = rule.idempotency
			? Object.freeze({
					key: key as string,
					fingerprint: await fingerprint([
						name,
						command.event,
						command.id,
						command.actor,
						rule.idempotency.input ? await rule.idempotency.input(input) : input,
					]),
				})
			: undefined;
		// Shared coordination scopes must precede the entity lock.
		if (scope) await scope({ input, actor: command.actor, id: command.id });
		// The caller owns storage coordination and consistency.
		const row = await lock({ input, id: command.id });
		const creation = isCreation(rule.from[0]);
		if (!creation && row === undefined)
			throw new ContinuantError("NOT_FOUND", "Entity not found");
		if (
			row !== undefined &&
			(!Object.hasOwn(row, idKey) ||
				!Object.hasOwn(row, stateKey) ||
				!Object.is(Reflect.get(row, idKey), command.id))
		)
			throw new ContinuantError("CONFLICT", "Lock returned an invalid entity");
		const from =
			row === undefined
				? (rule.from[0] as Absent<State>)
				: (Reflect.get(row, stateKey) as State);

		const fromRank = row === undefined ? -1 : rank(from);
		if (rule.idempotency && row !== undefined && fromRank === undefined)
			throw new ContinuantError("CONFLICT", "Lock returned an invalid state");
		const to = rule.idempotency ? rule.to : checkSource(row, fromRank, command.event, creation);
		const context: RuntimeContext = {
			id: command.id,
			row: row as RuntimeContext["row"],
			input,
			actor: command.actor,
			event: command.event,
			from,
			to,
			now: clock(),
		} as RuntimeContext;
		if (authorize) await authorize(context);
		if (rule.authorize) await rule.authorize(context);
		let idempotency: IdempotencyContext | undefined;
		if (rule.idempotency && identity) {
			const identifyContext = {
				id: command.id,
				machine: name,
				event: command.event,
				input,
				actor: command.actor,
				...identity,
			};
			const identified = await rule.idempotency.identify(identifyContext);
			if (
				!identified ||
				typeof identified !== "object" ||
				!Number.isSafeInteger(identified.attempt) ||
				identified.attempt < 1
			)
				throw new ContinuantError(
					"INPUT",
					"identify must return a positive safe integer attempt",
				);
			if (identified.key !== identity.key || identified.fingerprint !== identity.fingerprint)
				throw new ContinuantError(
					"CONFLICT",
					"Idempotency key was reused for a different command",
				);
			idempotency = Object.freeze({
				...identity,
				attempt: identified.attempt,
				isRetry: identified.attempt > 1,
			});
			Reflect.set(context, "idempotency", idempotency);
			const previous = identified.previous;
			if (previous !== undefined) {
				validateResult(previous?.row, command.id, to);
				if (!rule.idempotency.handle)
					throw new ContinuantError("CONFLICT", "Command already completed");
				const result = await rule.idempotency.handle({
					...identifyContext,
					...idempotency,
					previous,
				});
				validateResult(result, command.id, to);
				const replayContext = { ...context, row: result } as unknown as RuntimeContext;
				await prepareEffects(rule, replayContext, true);
				success.context = replayContext;
				return result as unknown as Result<Row, StateKey, To[E]>;
			}
			checkSource(row, fromRank, command.event, creation);
		}
		const observationContext = rule.observed
			? {
					id: command.id,
					input,
					actor: command.actor,
					event: command.event,
					now: context.now,
				}
			: undefined;
		const before = observationContext ? await read(observationContext, "before") : undefined;
		if (observationContext) verify(invariants, before as Observation, command.event, "before");
		if (guard) await guard(context);
		if (rule.guard) await rule.guard(context);
		const patch = rule.patch ? await rule.patch(context) : undefined;
		if (patch)
			for (const key of Object.getOwnPropertyNames(patch)) {
				if (
					key === idKey ||
					key === stateKey ||
					key === "__proto__" ||
					key === "constructor" ||
					key === "prototype"
				)
					throw new ContinuantError("PATCH", "Patch contains a protected field");
			}
		const updated =
			row === undefined
				? await create?.({
						...context,
						row: undefined,
						from: from as Extract<NoInfer<From[keyof From][number]>, Absent<State>>,
						patch: patch as Patch<Row> | undefined,
					} as unknown as Parameters<NonNullable<typeof create>>[0])
				: await save({
						id: command.id,
						row: row as Readonly<Row>,
						from: from as State,
						to,
						patch: patch as Patch<Row> | undefined,
						input,
						actor: command.actor,
						event: command.event,
						now: context.now,
						...(idempotency ? { idempotency } : {}),
					});
		validateResult(updated, command.id, to);
		// Reuse the context while exposing the saved row to later hooks.
		Reflect.set(context, "row", updated);
		await prepareEffects(rule, context);
		// Audit after related writes using the same storage context.
		if (auditEntry && audit) {
			const entry = await auditEntry(
				context as unknown as PersistedContext<
					Result<Row, StateKey, To[E]>,
					Input,
					Id,
					State,
					From[E][number]
				> & {
					/**
					 * Event name requested by the command.
					 */
					readonly event: E;
					/**
					 * Declared destination state for this event.
					 */
					readonly to: To[E];
				},
			);
			await audit({ input, entry });
		}
		// Re-read persisted facts after every write, including audit.
		if (observationContext) {
			const after = await read(observationContext, "after");
			verify(invariants, after, command.event, "after");
			if (rule.checks.length > 0) {
				// Build one context with the borrowed parsed input.
				verify(
					rule.checks,
					{
						id: command.id,
						row: updated,
						input,
						actor: command.actor,
						event: command.event,
						from: from as State,
						to,
						now: context.now,
						before: before as Observation,
						after,
					} as unknown as PostContext,
					command.event,
					"after",
				);
			}
		}
		success.context = context;
		return updated as unknown as Result<Row, StateKey, To[E]>;
	}
	function scopedSend<E extends Event>(command: Parameters<typeof send<E>>[0]) {
		const success: { context?: RuntimeContext } = {};
		const succeeded = onTransitionSuccess
			? async () => {
					if (success.context) {
						const facts = success.context;
						const effects = Object.freeze(
							(rules.get(facts.event)?.effects ?? []).map(
								(binding) => binding.effect.name,
							),
						);
						await onTransitionSuccess({ ...facts, effects } as never);
					}
				}
			: undefined;
		return machineLifecycle(() => send(command, success), succeeded);
	}
	function resolveEffect({ effect, route }: { effect: string; route: string }) {
		for (const [event, rule] of rules) {
			for (const [index, binding] of (rule.effects ?? []).entries()) {
				const expected = JSON.stringify([
					name,
					event,
					index,
					binding.onResult?.machine?.name ?? name,
					!!binding.onResult,
				]);
				if (binding.effect.name !== effect || expected !== route) continue;
				const result = binding.onResult;
				if (!result) return {};
				return {
					apply: async ({
						input,
						operation,
						outcome,
					}: EffectHandoffContext<OutputOf<Schema>, unknown, unknown>) => {
						const command = await result.command({ input, operation, outcome });
						if (result.machine) await result.machine.send(command as never);
						else await scopedSend(command as never);
					},
				};
			}
		}
		throw new ContinuantError("CONFLICT", "Effect binding does not belong to this machine");
	}

	return Object.freeze({
		name,
		send: scopedSend,
		query,
		graph: Object.freeze({ next }),
		[machineProtocol]: Object.freeze({ resolveEffect }),
	});
}
