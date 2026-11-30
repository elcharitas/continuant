import { ContinuantError } from "./errors.js";

// Sorted fields and reference tags preserve structure and aliases.
export async function fingerprint(value: unknown): Promise<string> {
	const seen = new Map<object, number>();
	function encode(value: unknown): unknown {
		if (value === null) return ["null"];
		switch (typeof value) {
			case "undefined":
				return ["undefined"];
			case "string":
			case "boolean":
				return [typeof value, value];
			case "number":
				return ["number", Object.is(value, -0) ? "-0" : String(value)];
			case "bigint":
				return ["bigint", String(value)];
			case "object":
				break;
			default:
				throw new ContinuantError("INPUT", "Unsupported idempotency fingerprint value");
		}
		const previous = seen.get(value);
		if (previous !== undefined) return ["reference", previous];
		const reference = seen.size;
		seen.set(value, reference);
		const prototype = Object.getPrototypeOf(value);
		const keys = Reflect.ownKeys(value);
		if (keys.some((key) => typeof key !== "string"))
			throw new ContinuantError("INPUT", "Fingerprint fields cannot use symbols");
		if (prototype === Date.prototype && keys.length === 0) {
			const time = Date.prototype.getTime.call(value);
			return ["date", reference, String(time)];
		}
		const array = Array.isArray(value) && prototype === Array.prototype;
		if (!array && prototype !== Object.prototype && prototype !== null)
			throw new ContinuantError("INPUT", "Fingerprint input requires plain data or dates");
		const fields: unknown[] = [];
		for (const key of Object.getOwnPropertyNames(value).sort()) {
			if (array && key === "length") continue;
			const field = Object.getOwnPropertyDescriptor(value, key);
			if (typeof key !== "string" || !field?.enumerable || !("value" in field))
				throw new ContinuantError("INPUT", "Fingerprint fields must be enumerable data");
			fields.push([key, encode(field.value)]);
		}
		return [
			array ? "array" : prototype === null ? "null-object" : "object",
			reference,
			array ? (value as unknown[]).length : null,
			fields,
		];
	}
	const encoded = JSON.stringify(["continuant:idempotency:v1", encode(value)]);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(encoded));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}
