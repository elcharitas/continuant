import type { Awaitable } from "../src/index.js";

// Keep scenario inputs inside their application transaction.
export function fixtureInput<Value = unknown, Parsed = Value>(
	parse?: (value: Value) => Awaitable<Parsed>,
) {
	return async (input: { tx: unknown; value?: Value }) => ({
		tx: input.tx,
		value: parse ? await parse(input.value as Value) : input.value,
	});
}
