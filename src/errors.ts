export type ErrorCode = "DEFINITION" | "INPUT" | "NOT_FOUND" | "STATE" | "CONFLICT" | "PATCH";

export class ContinuantError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
	) {
		super(message);
		this.name = "ContinuantError";
	}
}
