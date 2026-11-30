// Codes let callers handle failures without matching message text.
export type ErrorCode =
	| "DEFINITION"
	| "INPUT"
	| "NOT_FOUND"
	| "STATE"
	| "CONFLICT"
	| "PATCH"
	| "INVARIANT";

export class ContinuantError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
	) {
		super(message);
		this.name = "ContinuantError";
	}
}

// Failures identify a boundary without exposing aggregate snapshots.
export class InvariantError extends ContinuantError {
	constructor(
		readonly machine: string,
		readonly event: string,
		readonly rule: string,
		readonly phase: "before" | "after",
		cause?: unknown,
	) {
		super("INVARIANT", `Invariant failed: ${machine}.${event}.${rule} (${phase})`);
		this.name = "InvariantError";
		if (cause !== undefined) this.cause = cause;
	}
}

// Query failures retain rule identity without exposing result data.
export class QueryInvariantError extends ContinuantError {
	readonly phase = "after";
	constructor(
		readonly machine: string,
		readonly query: string,
		readonly rule: string,
		cause?: unknown,
	) {
		super("INVARIANT", `Query check failed: ${machine}.${query}.${rule}`);
		this.name = "QueryInvariantError";
		if (cause !== undefined) this.cause = cause;
	}
}
