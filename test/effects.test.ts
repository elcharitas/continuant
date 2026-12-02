import { expect, test } from "bun:test";
import { effectProtocol } from "../src/effect-protocol.js";
import type { EffectRecord, EffectStorage } from "../src/effects.js";
import { defineDurableEffect as defineProvider } from "../src/effects.js";
import { defineMachine } from "../src/index.js";
import { createDatabase, type Transaction } from "./database.js";
import { effectExecutor as defineDurableEffect, effectStorage } from "./effect-storage.js";
import { fixtureInput } from "./input-fixture.js";

type Snapshot = { amount: number; currency?: string };
type Result = { receipt: string };

function setup(name = "payment.confirm", id = "attempt") {
	let now = 1000;
	let credited = 0;
	let provider: Result | undefined;
	let lostResponse = false;
	let failCompletion = false;
	let absent = false;
	let reconcileDelay = 0;
	let decline = false;
	let heldResponse: Promise<void> | undefined;
	let notifyInvoked = () => {};
	const invoked = new Promise<void>((resolve) => {
		notifyInvoked = resolve;
	});
	const store = effectStorage<{ credit: (amount: number) => void }, Snapshot, Result>(
		async (apply, commit) => {
			let pendingCredit = credited;
			await apply({
				credit: (amount) => {
					pendingCredit += amount;
				},
			});
			commit();
			credited = pendingCredit;
		},
	);
	const definition: Parameters<
		typeof defineDurableEffect<Snapshot, Result, { credit: (amount: number) => void }>
	>[0] = {
		name,
		...store.storage,
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		clock: () => now,
		handle: async (current) => {
			if (decline) return { status: "failed", reason: "Declined" } as const;
			// Provider receipts survive response loss and worker retries.
			provider ??= { receipt: current.idempotencyKey };
			notifyInvoked();
			if (heldResponse) await heldResponse;
			if (lostResponse) throw new Error("Response lost after provider committed");
			return { status: "succeeded", value: provider } as const;
		},
		reconcile: () => {
			now += reconcileDelay;
			return provider && !absent
				? ({ status: "succeeded", value: provider } as const)
				: ({ status: "absent" } as const);
		},
		handoff: ({ input: { tx }, operation: current, outcome }) => {
			if (outcome.status === "succeeded") tx.credit(current.snapshot.amount);
			if (failCompletion) throw new Error("Completion failed");
		},
		input: (value) => value,
	};
	const effect = defineDurableEffect(definition);
	return {
		effect,
		withoutHandoff: () => {
			const { handoff: _handoff, ...rest } = definition;
			return defineDurableEffect(rest);
		},
		configure: (overrides: Partial<typeof definition>) =>
			defineDurableEffect({ ...definition, ...overrides }),
		invoked,
		store,
		prepare: (snapshot: Snapshot = { amount: 60 }) =>
			effect[effectProtocol].prepare({
				input: { tx: { credit: () => {} }, value: undefined },
				id,
				snapshot,
			}),
		get operation() {
			return store.rows.get(id);
		},
		get credited() {
			return credited;
		},
		get provider() {
			return provider;
		},
		advance: (time: number) => {
			now += time;
		},
		loseResponse: () => {
			lostResponse = true;
		},
		failCompletion: (fail: boolean) => {
			failCompletion = fail;
		},
		forgetProvider: () => {
			absent = true;
		},
		delayReconciliation: (time: number) => {
			reconcileDelay = time;
		},
		decline: () => {
			decline = true;
		},
		holdResponse: () => {
			let release: () => void = () => {};
			heldResponse = new Promise<void>((resolve) => {
				release = resolve;
			});
			return release;
		},
	};
}

test("effect replay returns the durable outcome without double credit", async () => {
	const state = setup();
	await state.prepare();
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("settled");
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("settled");
	expect(state.credited).toBe(60);
	expect(state.provider?.receipt).toBe("payment.confirm:attempt");
});

test("a lost response is reconciled from the provider receipt", async () => {
	const state = setup();
	await state.prepare();
	state.loseResponse();
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("uncertain");
	expect(state.credited).toBe(0);
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("settled");
	expect(state.credited).toBe(60);
});

test("completion failure is retryable and does not commit partial business state", async () => {
	const state = setup();
	await state.prepare();
	state.failCompletion(true);
	await expect(state.effect[effectProtocol].run("attempt")).rejects.toThrow("Completion failed");
	expect(state.credited).toBe(0);
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("busy");
	state.advance(101);
	state.failCompletion(false);
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("settled");
	expect(state.credited).toBe(60);
});

test("an absent old operation stays uncertain beyond provider retention", async () => {
	const state = setup();
	await state.prepare();
	state.loseResponse();
	await state.effect[effectProtocol].run("attempt");
	state.advance(1001);
	state.forgetProvider();
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("uncertain");
	expect(state.credited).toBe(0);
});

test("a worker that loses its lease cannot complete a second time", async () => {
	const state = setup();
	await state.prepare();
	const release = state.holdResponse();
	const first = state.effect[effectProtocol].run("attempt");
	await state.invoked;
	state.advance(101);
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("settled");
	release();
	expect((await first).status).toBe("superseded");
	expect(state.credited).toBe(60);
});

test("a definitive failure settles without granting business credit", async () => {
	const state = setup();
	await state.prepare();
	state.decline();
	expect(await state.effect[effectProtocol].run("attempt")).toEqual({
		status: "settled",
		outcome: { status: "failed", reason: "Declined" },
	});
	expect(state.credited).toBe(0);
	expect(await state.effect[effectProtocol].run("attempt")).toMatchObject({
		status: "settled",
		outcome: { status: "failed" },
	});
});

test("reconciliation cannot recreate an operation after retention expires", async () => {
	const state = setup();
	await state.prepare();
	state.loseResponse();
	await state.effect[effectProtocol].run("attempt");
	state.forgetProvider();
	state.delayReconciliation(1001);
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("uncertain");
	expect(state.credited).toBe(0);
});

test("effect keys distinguish reserved characters in names and IDs", async () => {
	const pairs = [
		["a:b", "c"],
		["a", "b:c"],
		["a%3Ab", "c"],
		["a%", ":b"],
		["a", "%:b"],
		["a:b", "%c"],
	] as const;
	const keys: string[] = [];
	for (const [name, id] of pairs) {
		const state = setup(name, id);
		await state.prepare();
		expect((await state.effect[effectProtocol].run(id)).status).toBe("settled");
		expect((await state.effect[effectProtocol].run(id)).status).toBe("settled");
		expect(state.credited).toBe(60);
		keys.push(state.provider?.receipt ?? "");
	}
	expect(new Set(keys).size).toBe(pairs.length);
	expect(keys[0]).toBe("a%3Ab:c");
	expect(keys[1]).toBe("a:b:c");
});

test("effect preparation generates stable fingerprints and rejects changed input", async () => {
	const state = setup();
	await state.prepare({ amount: 60, currency: "NGN" });
	expect(state.operation?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
	await state.prepare({ currency: "NGN", amount: 60 });
	await expect(state.prepare({ amount: 61, currency: "NGN" })).rejects.toMatchObject({
		code: "CONFLICT",
	});
	expect(state.provider).toBeUndefined();
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("settled");
	expect(state.credited).toBe(60);
});

test("effect fingerprints bind the effect name and operation ID", async () => {
	const states = [setup("payment", "one"), setup("payment", "two"), setup("refund", "one")];
	for (const state of states) await state.prepare();
	expect(new Set(states.map((state) => state.operation?.fingerprint)).size).toBe(3);
});

test("effect preparation ignores caller fingerprint overrides", async () => {
	const state = setup();
	await state.prepare();
	const input = {
		id: "attempt",
		snapshot: { amount: 60 },
		fingerprint: "caller-value",
	};
	await state.effect[effectProtocol].prepare({
		...input,
		input: { tx: { credit: () => {} }, value: input.input },
	});
	expect(state.operation?.fingerprint).not.toBe(input.fingerprint);
});

test("unsupported effect snapshots fail before storage preparation", async () => {
	const state = setup();
	await expect(state.prepare({ amount: (() => 60) as unknown as number })).rejects.toMatchObject({
		code: "INPUT",
	});
	expect(state.operation).toBeUndefined();
	expect(state.provider).toBeUndefined();
});

test("effects expose no public execution methods, and handoff is optional", async () => {
	const state = setup();
	expect(Object.keys(state.effect)).toEqual(["name", "send"]);
	const effect = state.withoutHandoff();
	await state.prepare();
	expect((await effect[effectProtocol].run("attempt")).status).toBe("settled");
	expect(state.credited).toBe(0);
});

test("preparation does not start the retention clock or reset a retry", async () => {
	const state = setup();
	await state.prepare();
	expect(state.operation?.firstAttemptAt).toBeNull();
	state.advance(10_000);
	await state.effect[effectProtocol].run("attempt");
	const completed = state.operation;
	await state.prepare();
	expect(state.operation).toBe(completed);
	expect(state.operation?.firstAttemptAt).toBe(11_000);
});

for (const mode of [
	"skipped",
	"twice",
	"not-awaited",
	"rejected-write",
	"swallowed-error",
] as const) {
	test(`storage cannot report success with ${mode} handoff`, async () => {
		const state = setup();
		await state.prepare();
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const effect = state.configure({
			handoff: async () => {
				if (mode === "not-awaited") await held;
				if (mode === "swallowed-error") throw new Error("Handoff failed");
			},
			save: async (context) => {
				if (context.row.state !== "settled") return state.store.storage.save(context);
				const tx = { credit: () => {} };
				if (mode === "not-awaited")
					void context.apply?.({ input: { tx: tx, value: undefined } });
				if (mode === "twice") {
					await context.apply?.({ input: { tx: tx, value: undefined } });
					await context.apply?.({ input: { tx: tx, value: undefined } }).catch(() => {});
				}
				if (mode === "rejected-write") {
					await context.apply?.({ input: { tx: tx, value: undefined } });
					return undefined;
				}
				if (mode === "swallowed-error")
					await context.apply?.({ input: { tx: tx, value: undefined } }).catch(() => {});
				return context.row;
			},
		});
		await expect(effect[effectProtocol].run("attempt")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		release();
		expect(state.operation?.state).toBe("running");
	});
}

test("uncertain storage failures propagate without a second write attempt", async () => {
	const state = setup();
	await state.prepare();
	let writes = 0;
	const effect = state.configure({
		handle: () => {
			throw new Error("Response lost");
		},
		save: (context) => {
			if (context.row.state === "uncertain") {
				writes++;
				throw new Error("Storage unavailable");
			}
			return state.store.storage.save(context);
		},
	});
	await expect(effect[effectProtocol].run("attempt")).rejects.toThrow("Storage unavailable");
	expect(writes).toBe(1);
});

for (const stateName of [
	"bad-id",
	"bad-version",
	"bad-state",
	"bad-fingerprint",
	"bad-outcome",
] as const) {
	test(`invalid loaded records reject before invoking: ${stateName}`, async () => {
		const state = setup();
		await state.prepare();
		const row = state.operation;
		if (!row) throw new Error("Missing prepared operation");
		const invalid = {
			...row,
			...(stateName === "bad-id" ? { id: "other" } : {}),
			...(stateName === "bad-version" ? { version: -1 } : {}),
			...(stateName === "bad-state" ? { state: "other" } : {}),
			...(stateName === "bad-fingerprint" ? { snapshot: { amount: 99 } } : {}),
			...(stateName === "bad-outcome" ? { outcome: { status: "succeeded" } } : {}),
		};
		const effect = state.configure({ load: () => invalid as typeof row });
		await expect(effect[effectProtocol].run("attempt")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(state.provider).toBeUndefined();
	});
}

test("invalid conditional saves cannot reach the provider", async () => {
	const state = setup();
	await state.prepare();
	const effect = state.configure({ save: ({ row }) => ({ ...row, version: 999 }) });
	await expect(effect[effectProtocol].run("attempt")).rejects.toMatchObject({ code: "CONFLICT" });
	expect(state.provider).toBeUndefined();
});

test("pending and malformed provider outcomes stay uncertain without handoff", async () => {
	const state = setup();
	await state.prepare();
	const malformed = state.configure({ handle: () => ({ status: "succeeded" }) as never });
	expect((await malformed[effectProtocol].run("attempt")).status).toBe("uncertain");
	let calls = 0;
	const pending = state.configure({
		handle: () => {
			calls++;
			return { status: "succeeded", value: { receipt: "wrong" } };
		},
		reconcile: () => ({ status: "pending" }),
	});
	expect((await pending[effectProtocol].run("attempt")).status).toBe("uncertain");
	expect(calls).toBe(0);
	expect(state.credited).toBe(0);
});

for (const phase of ["lock", "guard", "save", "query"] as const) {
	test(`run is rejected inside machine ${phase}, including after await`, async () => {
		const state = setup();
		await state.prepare();
		let reads = 0;
		const effect = state.configure({
			load: (context) => {
				reads++;
				return state.store.storage.load(context);
			},
		});
		const reject = async () => {
			await Promise.resolve();
			await effect[effectProtocol].run("attempt");
		};
		const machine = defineMachine({
			name: "guard-test",
			key: "id",
			state: "status",
			states: ["pending", "done"],
			lock: async ({
				input: { tx: _tx },
				id,
			}: {
				input: { tx: object; value: unknown };
				id: string;
			}) => {
				if (phase === "lock") await reject();
				return { id, status: "pending" };
			},
			save: async ({ id, to }) => {
				if (phase === "save") await reject();
				return { id, status: to };
			},
			...(phase === "guard" ? { guard: reject } : {}),
			events: {
				finish: {
					from: ["pending"],
					to: "done",
				},
			},
			queries: { inspect: { input: fixtureInput(undefined), read: reject } },
			input: fixtureInput(undefined),
		});
		const execution =
			phase === "query"
				? machine.query({
						input: { tx: {}, value: undefined },
						query: "inspect",
						actor: { id: "test" },
					})
				: machine.send({
						input: { tx: {}, value: undefined },
						id: "one",
						event: "finish",
						actor: { id: "test" },
					});
		await expect(execution).rejects.toMatchObject({ code: "LIFECYCLE" });
		expect(reads).toBe(0);
		expect(state.provider).toBeUndefined();
		expect((await state.effect[effectProtocol].run("attempt")).status).toBe("settled");
	});
}

test("a suspended machine does not block unrelated effect execution", async () => {
	const state = setup();
	await state.prepare();
	let entered = () => {};
	let release = () => {};
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "suspended",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({
			input: { tx: _tx },
			id,
		}: {
			input: { tx: object; value: unknown };
			id: string;
		}) => ({ id, status: "pending" }),
		save: ({ id, to }) => ({ id, status: to }),
		events: {
			finish: {
				from: ["pending"],
				to: "done",
				guard: async () => {
					entered();
					await waiting;
				},
			},
		},
	});
	const transition = machine.send({
		input: { tx: {}, value: undefined },
		id: "one",
		event: "finish",
		actor: { id: "test" },
	});
	await started;
	try {
		expect((await state.effect[effectProtocol].run("attempt")).status).toBe("settled");
	} finally {
		release();
	}
	await transition;
});

test("handoff uses the same SQLite transaction as the effect outcome", async () => {
	const data = createDatabase();
	let now = 1000;
	let failHandoff = true;
	let calls = 0;
	await data.transaction((tx) =>
		tx.connection.exec(
			"CREATE TABLE effects (id TEXT PRIMARY KEY, version INTEGER, record TEXT)",
		),
	);
	type Row = EffectRecord<{ orderId: string }, string>;
	const read = (tx: Transaction, id: string) => {
		const stored = tx.connection
			.query<{ record: string }, [string]>("SELECT record FROM effects WHERE id = ?")
			.get(id);
		return stored ? (JSON.parse(stored.record) as Row) : undefined;
	};
	const store: EffectStorage<Transaction, { orderId: string }, string> = {
		load: ({ input: fixtureInput, id }) =>
			fixtureInput?.tx ? read(fixtureInput.tx, id) : data.transaction((tx) => read(tx, id)),
		create: ({ input: { tx }, row }) => {
			const inserted = tx.connection
				.query<{ id: string }, [string, number, string]>(
					"INSERT INTO effects VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id",
				)
				.get(row.id, row.version, JSON.stringify(row));
			return inserted ? row : undefined;
		},
		save: ({ id, version, row, apply }) =>
			data.transaction(async (tx) => {
				const saved = tx.connection
					.query<{ id: string }, [number, string, string, number]>(
						"UPDATE effects SET version = ?, record = ? WHERE id = ? AND version = ? RETURNING id",
					)
					.get(row.version, JSON.stringify(row), id, version);
				if (!saved) return undefined;
				await apply?.({ input: { tx: tx, value: undefined } });
				return row;
			}),
	};
	let dispatchPayment: () => Promise<readonly unknown[]> = async () => [];
	const effect = defineProvider({
		name: "payment",
		...store,
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		clock: () => now,
		handle: () => {
			calls++;
			return { status: "succeeded", value: "receipt" };
		},
		reconcile: () => ({ status: "succeeded", value: "receipt" }),
		input: (value) => value,
	});
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "order",
		key: "id",
		state: "status",
		states: ["pending", "requested", "paid"],
		lock: data.lock,
		save: async ({ input: { tx }, id, row, from, to, patch, event }) => {
			const saved = await data.save({
				input: { tx: tx, value: undefined },
				id,
				row,
				from,
				to,
				patch,
			});
			if (event === "paid" && failHandoff) throw new Error("Handoff failed");
			return saved;
		},
		onTransitionSuccess: ({ event }) => {
			if (event === "request")
				dispatchPayment = async () => [await effect.send({ id: "payment", machine })];
		},
		events: {
			request: {
				from: ["pending"],
				to: "requested",
				effects: [
					{
						effect,
						input: ({ id }) => ({ id: "payment", snapshot: { orderId: id } }),
						onResult: {
							command: ({ input: settlementInput, operation }) => ({
								input: settlementInput,
								id: operation.snapshot.orderId,
								event: "paid",
								actor: { input: settlementInput, id: "payment" },
							}),
						},
					},
				],
			},
			paid: {
				from: ["requested"],
				to: "paid",
			},
		},
	});
	await expect(
		data.transaction(async (tx) => {
			await machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "request",
				actor: { id: "test" },
			});
			throw new Error("Original rollback");
		}),
	).rejects.toThrow("Original rollback");
	expect(await store.load({ id: "payment" })).toBeUndefined();
	expect(data.get("request")?.status).toBe("pending");
	await expect(effect.send({ id: "payment", machine })).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
	expect(calls).toBe(0);
	await data.transaction((tx) =>
		machine.send({
			input: { tx: tx, value: undefined },
			id: "request",
			event: "request",
			actor: { id: "test" },
		}),
	);
	await expect(dispatchPayment()).rejects.toThrow("Handoff failed");
	expect(data.get("request")?.status).toBe("requested");
	expect((await store.load({ id: "payment" }))?.state).toBe("running");
	now += 101;
	failHandoff = false;
	expect((await dispatchPayment())[0]).toMatchObject({ status: "settled" });
	expect(data.get("request")?.status).toBe("paid");
	expect((await store.load({ id: "payment" }))?.state).toBe("settled");
	expect(calls).toBe(1);
});

test("storage cannot mutate Continuant's proposed effect state", async () => {
	const state = setup();
	await state.prepare();
	const effect = state.configure({ save: ({ row }) => Object.assign(row, { state: "settled" }) });
	await expect(effect[effectProtocol].run("attempt")).rejects.toThrow(TypeError);
	expect(state.provider).toBeUndefined();
});

test("counter exhaustion rejects before calling the provider", async () => {
	const state = setup();
	await state.prepare();
	const row = state.operation;
	if (!row) throw new Error("Missing prepared operation");
	state.store.rows.set("attempt", { ...row, version: Number.MAX_SAFE_INTEGER - 1 });
	await expect(state.effect[effectProtocol].run("attempt")).rejects.toMatchObject({
		code: "CONFLICT",
	});
	expect(state.provider).toBeUndefined();
});

test("nested asynchronous work retains its active parent machine lifecycle", async () => {
	const state = setup();
	await state.prepare();
	let release = () => {};
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	let detached: Promise<unknown> = Promise.resolve();
	const inner = defineMachine({
		name: "inner",
		queries: {
			inspect: {
				input: fixtureInput(undefined),
				read: () => {
					detached = waiting.then(() => state.effect[effectProtocol].run("attempt"));
					void detached.catch(() => {});
					return true;
				},
			},
		},
	});
	const outer = defineMachine({
		input: fixtureInput(undefined),
		name: "outer",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({
			input: { tx: _tx },
			id,
		}: {
			input: { tx: object; value: unknown };
			id: string;
		}) => ({ id, status: "pending" }),
		save: ({ id, to }) => ({ id, status: to }),
		events: {
			finish: {
				from: ["pending"],
				to: "done",
				guard: async () => {
					await inner.query({
						input: { tx: {}, value: undefined },
						query: "inspect",
						actor: { id: "test" },
					});
					release();
					await expect(detached).rejects.toMatchObject({ code: "LIFECYCLE" });
				},
			},
		},
	});
	await outer.send({
		input: { tx: {}, value: undefined },
		id: "one",
		event: "finish",
		actor: { id: "test" },
	});
	expect(state.provider).toBeUndefined();
	expect((await state.effect[effectProtocol].run("attempt")).status).toBe("settled");
});

test("unknown attempted effect states reject before claiming or reconciliation", async () => {
	const state = setup();
	await state.prepare();
	const row = state.operation;
	if (!row) throw new Error("Missing prepared operation");
	let writes = 0;
	let providerCalls = 0;
	const effect = state.configure({
		load: () => ({
			...row,
			state: "unknown" as never,
			attempt: 1,
			firstAttemptAt: 1000,
		}),
		save: ({ row }) => {
			writes++;
			return row;
		},
		reconcile: () => {
			providerCalls++;
			return { status: "pending" };
		},
	});
	await expect(effect[effectProtocol].run("attempt")).rejects.toMatchObject({ code: "CONFLICT" });
	expect(writes).toBe(0);
	expect(providerCalls).toBe(0);
	expect(state.provider).toBeUndefined();
});

test("a rejected ownership claim performs no provider work or handoff", async () => {
	const state = setup();
	await state.prepare();
	const original = state.operation;
	let providerCalls = 0;
	let handoffs = 0;
	let claims = 0;
	const effect = state.configure({
		save: ({ row }) => {
			claims++;
			expect(row.state).toBe("running");
			return undefined;
		},
		handle: () => {
			providerCalls++;
			return { status: "succeeded", value: { receipt: "unowned" } };
		},
		reconcile: () => {
			providerCalls++;
			return { status: "absent" };
		},
		handoff: () => {
			handoffs++;
		},
	});
	expect(await effect[effectProtocol].run("attempt")).toEqual({ status: "superseded" });
	expect(claims).toBe(1);
	expect(providerCalls).toBe(0);
	expect(handoffs).toBe(0);
	expect(state.operation).toBe(original);
});

test("dispatch rejects a different stored route before provider execution", async () => {
	const state = setup();
	const provider = defineProvider({
		name: "routed",
		...state.store.storage,
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		handle: () => {
			throw new Error("Provider must not run");
		},
		reconcile: () => ({ status: "absent" }),
		input: (value) => value,
	});
	await provider[effectProtocol].prepare({
		input: { tx: { credit: () => {} }, value: undefined },
		id: "routed",
		snapshot: { amount: 60 },
		existingOnly: false,
		route: "first",
	});
	await expect(provider[effectProtocol].run("routed", undefined, "second")).rejects.toMatchObject(
		{ code: "CONFLICT" },
	);
	expect(state.store.rows.get("routed")?.state).toBe("prepared");
});
