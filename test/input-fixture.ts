import { ContinuantError } from "../src/errors.js";
// Keep existing scenario inputs while supplying their test transaction.
export function fixtureInput(schema: unknown, custom?: (value: unknown) => unknown) {
	if (
		schema &&
		typeof schema === "object" &&
		!("parse" in schema) &&
		!("~standard" in schema) &&
		!custom
	)
		throw new ContinuantError(
			"DEFINITION",
			"Supply validateInput for schemas without a runtime parser",
		);
	return async (input: { tx: unknown; value?: unknown }) => {
		let value = input.value;
		if (custom) value = await custom(value);
		else if (typeof schema === "function") value = await schema(value);
		else if (schema && typeof schema === "object") {
			if ("parse" in schema && typeof schema.parse === "function")
				value = await schema.parse(value);
			else if ("~standard" in schema) {
				const result = (await (
					schema as { "~standard": { validate(value: unknown): unknown } }
				)["~standard"].validate(value)) as { value?: unknown; issues?: unknown };
				if (result.issues) throw new ContinuantError("INPUT", "Input validation failed");
				value = result.value;
			} else throw new Error("Unsupported parser");
		}
		return { tx: input.tx, value };
	};
}
