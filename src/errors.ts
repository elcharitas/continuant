/**
 * Stable failure categories for handling errors without matching text.
 * LIFECYCLE prevents effect execution inside active machines or
 * when the runtime cannot track asynchronous execution contexts.
 */
export type ErrorCode =
	| "DEFINITION"
	| "INPUT"
	| "NOT_FOUND"
	| "STATE"
	| "CONFLICT"
	| "PATCH"
	| "INVARIANT"
	| "LIFECYCLE";

/**
 * Continuant boundary failure with a stable code.
 * Application callback failures otherwise propagate unchanged.
 */
export class ContinuantError extends Error {
	/**
	 * @param code Stable boundary category.
	 * @param message Human-readable failure description.
	 */
	constructor(
		readonly code: ErrorCode,
		message: string,
	) {
		super(message);
		this.name = "ContinuantError";
	}
}

/**
 * Named transition check failure with machine, event, and phase.
 * Thrown predicates and observation failures retain their cause.
 * The caller must roll back any writes from the failed transition.
 */
export class InvariantError extends ContinuantError {
	/**
	 * @param machine Configured machine name.
	 * @param event Event whose transition failed.
	 * @param rule Failed predicate name, or $observe for observation failure.
	 * @param phase Whether the failure occurred before or after writes.
	 * @param cause Original thrown value, when a callback threw.
	 */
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

/**
 * Named query postcondition failure without including result data.
 * A thrown predicate is retained as cause.
 */
export class QueryInvariantError extends ContinuantError {
	/**
	 * Queries check their result after the read completes.
	 */
	readonly phase = "after";
	/**
	 * @param machine Configured machine name.
	 * @param query Query whose result check failed.
	 * @param rule Failed query predicate name.
	 * @param cause Original thrown value, when the predicate threw.
	 */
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
