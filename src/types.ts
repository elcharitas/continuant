export type Awaitable<T> = T | PromiseLike<T>;
export type Actor = Readonly<{ id: string; type?: string }>;
// Validation uses a structural protocol with no schema dependency.
export type StandardSchema<T = unknown, Input = unknown> = {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		readonly types?: { readonly input: Input; readonly output: T };
		readonly validate: (
			value: unknown,
		) => Awaitable<
			| { readonly value: T; readonly issues?: undefined }
			| { readonly issues: readonly unknown[] }
		>;
	};
};
// Parsed output may differ from the raw command input.
export type OutputOf<T> = T extends undefined
	? undefined
	: T extends StandardSchema<infer Output>
		? Output
		: T extends { readonly parse: (...args: never[]) => infer Output }
			? Awaited<Output>
			: T extends { readonly static: infer Output }
				? Output
				: T extends (...args: never[]) => infer Output
					? Awaited<Output>
					: unknown;
export type InputOf<T> = T extends undefined
	? undefined
	: T extends StandardSchema<unknown, infer Input>
		? Input
		: T extends { readonly parse: (input: infer Input) => unknown }
			? Input
			: T extends { readonly static: infer Input }
				? Input
				: T extends (input: infer Input) => unknown
					? Input
					: unknown;
// Protected keys stay forbidden even on otherwise partial patches.
export type Patch<Row, Protected extends keyof Row = never> = Readonly<
	Partial<Omit<Row, Protected>> & { [Key in Protected]?: never }
>;

export type SaveContext<Row, Tx, Id, State extends string> = {
	readonly tx: Tx;
	readonly id: Id;
	readonly row: Readonly<Row>;
	readonly from: State;
	readonly to: State;
	readonly patch: Patch<Row> | undefined;
};

// Each execution borrows its row, input, actor, and transaction.
export interface Context<Row, Input, Tx, Id, State extends string> {
	readonly tx: Tx;
	readonly id: Id;
	readonly row: Readonly<Row>;
	readonly input: Input;
	readonly actor: Actor;
	readonly event: string;
	readonly from: State;
	readonly to: State;
	readonly now: Date;
}

// The audit payload belongs to the application and stays unchanged.
export type AuditContext<Tx, Entry> = {
	readonly tx: Tx;
	readonly entry: Entry;
};

export type Rule<Row, Input, Tx, Id, State extends string, Protected extends keyof Row = never> = {
	readonly from: readonly State[];
	readonly to: State;
	readonly replay?: "conflict";
	readonly authorize?: (context: Context<Row, Input, Tx, Id, State>) => Awaitable<void>;
	readonly guard?: (context: Context<Row, Input, Tx, Id, State>) => Awaitable<void>;
	readonly patch?: (
		context: Context<Row, Input, Tx, Id, State>,
	) => Awaitable<Patch<Row, Protected>>;
	readonly writeRelated?: (context: Context<Row, Input, Tx, Id, State>) => Awaitable<void>;
};

export type Command<Event extends string, Input, Id, AuditEntryContext = never, Entry = never> = {
	readonly id: Id;
	readonly event: Event;
	readonly actor: Actor;
	// With no typed hook, Entry defaults to never and disables auditing.
	readonly auditEntry?: [Entry] extends [never]
		? never
		: (context: AuditEntryContext) => Awaitable<Entry>;
} & (undefined extends Input ? { readonly input?: Input } : { readonly input: Input });
