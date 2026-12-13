import { expect, test } from "bun:test";
import { defineMachine } from "../src/index.js";

test("machines need neither input nor a storage handle", async () => {
	const machine = defineMachine({
		name: "plain",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
		save: ({ row, to }) => ({ ...row, status: to }),
		events: { finish: { from: ["pending"], to: "done" } },
	});
	expect(await machine.send({ id: "one", event: "finish", actor: { id: "user" } })).toEqual({
		id: "one",
		status: "done",
	});
});

test("validated arbitrary input is borrowed by every lifecycle callback", async () => {
	const input = { label: "accepted", notify: () => {} };
	const seen: unknown[] = [];
	const calls: string[] = [];
	function record(phase: string, context: { input: typeof input }) {
		expect(context).not.toHaveProperty("tx");
		calls.push(phase);
		seen.push(context.input);
	}
	const machine = defineMachine({
		name: "arbitrary",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		input: (raw: string) => {
			if (raw !== "valid") throw new Error("Invalid input");
			return input;
		},
		scope: (context) => record("scope", context),
		lock: (context: { id: string; input: typeof input }) => {
			record("lock", context);
			return { id: context.id, status: "pending" };
		},
		authorize: (context) => record("authorize", context),
		save: (context) => {
			record("save", context);
			return { ...context.row, status: context.to };
		},
		observe: (context) => {
			record("observe", context);
			return { valid: true };
		},
		invariants: { valid: (facts) => facts.valid },
		audit: (context: { input: typeof input; entry: string }) => record("audit", context),
		onTransitionSuccess: (context) => record("success", context),
		events: {
			finish: {
				from: ["pending"],
				to: "done",
				guard: (context) => record("guard", context),
				patch: (context) => {
					record("patch", context);
					return {};
				},
				ensures: {
					valid: (context) => {
						record("ensures", context);
						return true;
					},
				},
			},
		},
	});
	const command = {
		id: "one",
		event: "finish" as const,
		actor: { id: "user" },
		auditEntry: (context: { input: typeof input }) => {
			record("entry", context);
			return "entry";
		},
	};
	await expect(machine.send({ ...command, input: "invalid" })).rejects.toThrow("Invalid input");
	expect(calls).toEqual([]);
	await machine.send({ ...command, input: "valid" });
	expect(calls).toEqual([
		"scope",
		"lock",
		"authorize",
		"observe",
		"guard",
		"patch",
		"save",
		"entry",
		"audit",
		"observe",
		"ensures",
		"success",
	]);
	expect(seen.every((value) => value === input)).toBe(true);
});

test("idempotency projections exclude resources and still detect business changes", async () => {
	let saved: { id: string; status: string } | undefined;
	let recorded = "";
	let writes = 0;
	const policy = {
		input: (input: { amount: number; callback: () => void }) => ({ amount: input.amount }),
		identify: ({ key, fingerprint }: { key: string; fingerprint: string }) => ({
			key,
			fingerprint: recorded || fingerprint,
			attempt: saved ? 2 : 1,
			...(saved ? { previous: { row: { ...saved, status: "done" as const } } } : {}),
		}),
		handle: ({ previous }: { previous: { row: { id: string; status: "done" } } }) =>
			previous.row,
	};
	const machine = defineMachine({
		name: "projected",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		input: (input: { amount: number; callback: () => void }) => input,
		lock: ({ id }: { id: string }) => saved ?? { id, status: "pending" },
		save: ({ row, to, idempotency }) => {
			writes++;
			recorded = idempotency?.fingerprint ?? "";
			saved = { ...row, status: to };
			return saved;
		},
		events: { finish: { from: ["pending"], to: "done", idempotency: policy } },
	});
	policy.input = () => {
		throw new Error("Later mutation");
	};
	const command = {
		id: "one",
		event: "finish" as const,
		actor: { id: "user" },
		idempotencyKey: "key",
	};
	await machine.send({ ...command, input: { amount: 10, callback: () => {} } });
	await machine.send({ ...command, input: { amount: 10, callback: () => {} } });
	await expect(
		machine.send({ ...command, input: { amount: 11, callback: () => {} } }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(writes).toBe(1);
});

test("async input callbacks validate before loading and preserve references", async () => {
	const input = { label: "parsed" };
	const calls: string[] = [];
	const failure = new Error("Invalid input");
	const machine = defineMachine({
		name: "schema",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		input: async (raw: string) => {
			if (raw !== "valid") throw failure;
			return input;
		},
		lock: ({ id, input: parsed }: { id: string; input: typeof input }) => {
			calls.push("lock");
			expect(parsed).toBe(input);
			return { id, status: "pending" };
		},
		save: ({ row, to }) => ({ ...row, status: to }),
		events: { finish: { from: ["pending"], to: "done" } },
	});
	const command = { id: "one", event: "finish" as const, actor: { id: "user" } };
	await expect(machine.send({ ...command, input: "invalid" })).rejects.toBe(failure);
	expect(calls).toEqual([]);
	await machine.send({ ...command, input: "valid" });
	expect(calls).toEqual(["lock"]);
});

test("durable effects can bind to a machine that accepts no input", async () => {
	const { defineDurableEffect } = await import("../src/effects.js");
	type Record = import("../src/effects.js").EffectRecord<{ id: string }, string>;
	const records = new Map<string, Record>();
	let row = { id: "one", status: "pending" };
	const effect = defineDurableEffect({
		name: "notify",
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		input: (value: { id: string }) => value,
		load: ({ id }: { id: string; input?: undefined }) => records.get(id),
		create: ({ row }: { row: Record; input: undefined }) => {
			records.set(row.id, row);
			return row;
		},
		save: async ({ id, version, row, apply }) => {
			if (records.get(id)?.version !== version) return undefined;
			await apply?.({ input: undefined });
			records.set(id, row);
			return row;
		},
		handle: () => ({ status: "succeeded", value: "receipt" }),
		reconcile: () => ({ status: "absent" }),
	});
	const machine = defineMachine({
		name: "no-input-effects",
		key: "id",
		state: "status",
		states: ["pending", "requested", "done"],
		lock: ({ id }: { id: string }) => (id === row.id ? row : undefined),
		save: ({ to }) => {
			row = { ...row, status: to };
			return row;
		},
		onTransitionSuccess: () => {},
		events: {
			request: {
				from: ["pending"],
				to: "requested",
				effects: [
					{
						effect,
						input: ({ id }) => ({ id, snapshot: { id } }),
						onResult: {
							command: ({ operation }) => ({
								id: operation.snapshot.id,
								event: "finish",
								actor: { id: "provider" },
							}),
						},
					},
				],
			},
			finish: { from: ["requested"], to: "done" },
		},
	});
	await machine.send({ id: "one", event: "request", actor: { id: "user" } });
	expect(await effect.send({ id: "one", machine })).toMatchObject({ status: "settled" });
	expect(row.status).toBe("done");
});

test("input definitions accept callbacks and reject parser objects", () => {
	const unsafe = defineMachine as unknown as (definition: unknown) => unknown;
	const invalid = [
		{ parse: (value: unknown) => value },
		{ "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }) } },
		{ static: { amount: 1 } },
		null,
		"input",
		1,
	];
	for (const input of invalid) {
		expect(() =>
			unsafe({
				name: "callback-only",
				key: "id",
				state: "status",
				states: ["pending"],
				input,
				lock: () => ({ id: "one", status: "pending" }),
				save: () => undefined,
				events: { refresh: { from: ["pending"], to: "pending" } },
			}),
		).toThrow("Input must be a callback");
		expect(() =>
			unsafe({
				name: "callback-only-query",
				queries: { find: { input, read: () => true } },
			}),
		).toThrow("Input must be a callback");
	}
});
