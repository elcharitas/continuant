import { expect, test } from "bun:test";
import { defineDurableEffect } from "../src/effects.js";
import { defineMachine } from "../src/index.js";
import { effectStorage } from "./effect-storage.js";
import { fixtureInput } from "./input-fixture.js";

type Order = { id: string; status: string; amount: number };
type Tx = { rows: Map<string, Order> };

function setup(failure = "", automatic = false) {
	const calls: string[] = [];
	const storage: Tx = {
		rows: new Map([["order", { id: "order", status: "pending", amount: 60 }]]),
	};
	let dispatch: () => Promise<readonly unknown[]> = async () => [];
	let saved: Order | undefined;
	let creates = 0;
	let writes = 0;
	const store = effectStorage<Tx, { orderId: string; amount: number }, string>(
		async (apply, commit) => {
			const tx = { rows: new Map(storage.rows) };
			await apply(tx);
			commit();
			storage.rows = tx.rows;
		},
	);
	const payment = defineDurableEffect({
		name: "payment",
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		...store.storage,
		create: (context) => {
			calls.push("prepare");
			if (failure === "prepare") throw new Error("Preparation failed");
			creates++;
			return store.storage.create(context);
		},
		handle: () => {
			calls.push("invoke");
			return { status: "succeeded", value: "receipt" };
		},
		reconcile: () => ({ status: "absent" }),
		input: (value) => value,
	});
	const machine = defineMachine({
		input: fixtureInput((input: { reference: string } | undefined) => {
			calls.push("parse");
			return input;
		}),
		name: "order",
		key: "id",
		state: "status",
		states: ["pending", "requested", "paid"],
		lock: ({ input: { tx }, id }: { input: { tx: Tx; value: unknown }; id: string }) => {
			calls.push("lock");
			return tx.rows.get(id);
		},
		authorize: () => {
			calls.push("authorize");
		},
		save: ({ input: { tx, value: input }, id, row, from, to, patch, actor, event, now }) => {
			calls.push("save");
			if (event === "request") expect(tx).toBe(storage);
			else expect(tx.rows).not.toBe(storage.rows);
			expect(actor.id).toBe(event === "request" ? "customer" : "provider");
			expect(now).toBeInstanceOf(Date);
			if (event === "request") expect(input?.reference).toBe("ref");
			const current = tx.rows.get(id);
			if (current?.status !== from) return undefined;
			const updated = { ...row, ...patch, status: to };
			tx.rows.set(id, updated);
			calls.push("related");
			if (failure === "save") throw new Error("Writer failed");
			if (failure === "invalid-row") return { ...updated, id: "other" };
			if (event === "request") {
				saved = updated;
				writes++;
			}
			return updated;
		},
		observe: ({ input: { tx }, id }) => {
			const row = tx.rows.get(id);
			calls.push(`observe:${row?.status}`);
			return { amount: row?.amount ?? 0, prepared: store.rows.has(`payment:${id}`) };
		},
		invariants: { positive: (facts) => failure !== "invariant" && facts.amount > 0 },
		audit: () => {
			calls.push("audit");
			if (failure === "audit") throw new Error("Audit failed");
		},
		onTransitionSuccess: async (context) => {
			const { row, event, effects } = context;
			expect(context).not.toHaveProperty("tx");
			expect(context).not.toHaveProperty("dispatch");
			const deliver = async () =>
				effects.includes(payment.name)
					? [
							{
								effect: payment.name,
								id: `payment:${row.id}`,
								...(await payment.send({ id: `payment:${row.id}`, machine })),
							},
						]
					: [];
			calls.push(`success:${event}`);
			expect(row.status).toBe(event === "request" ? "requested" : "paid");
			if (event === "request") {
				expect(effects).toEqual([payment.name]);
				dispatch = deliver;
				if (automatic) await deliver();
			}
		},
		events: {
			request: {
				from: ["pending"],
				to: "requested",
				guard: () => {
					calls.push("guard");
					if (failure === "guard") throw new Error("Guard failed");
				},
				idempotency: {
					input: (input) => input.value,
					identify: ({ key, fingerprint }) => ({
						key,
						fingerprint,
						attempt: saved ? 2 : 1,
						...(saved
							? { previous: { row: saved as Order & { status: "requested" } } }
							: {}),
					}),
					handle: ({ previous }) => previous.row,
				},
				effects: [
					{
						effect: payment,
						onResult: {
							command: ({ input: settlementInput, operation }) => {
								calls.push("handoff");
								return {
									input: settlementInput,
									id: operation.snapshot.orderId,
									event: "paid",
									actor: { id: "provider" },
								};
							},
						},
						input: ({ row, to }) => {
							calls.push("effect-input");
							expect(row.status).toBe("requested");
							expect(to).toBe("requested");
							return {
								id: `payment:${row.id}`,
								snapshot: { orderId: row.id, amount: row.amount },
							};
						},
					},
				],
				ensures: {
					prepared: ({ after }) => {
						calls.push("ensures");
						return failure !== "ensures" && after.prepared;
					},
				},
			},
			paid: { from: ["requested"], to: "paid" },
		},
	});
	const send = () =>
		machine.send({
			input: { tx: storage, value: { reference: "ref" } },
			id: "order",
			event: "request",
			actor: { id: "customer" },
			idempotencyKey: "request-1",
			auditEntry: () => {
				calls.push("audit-entry");
				return "requested";
			},
		});
	return {
		machine,
		payment,
		storage,
		calls,
		send,
		store,
		dispatch: () => dispatch(),
		get creates() {
			return creates;
		},
		get writes() {
			return writes;
		},
	};
}

test("machine declares, prepares, checks, and dispatches its own effects", async () => {
	const state = setup("", true);
	const row = await state.send();
	expect(row.status).toBe("requested");
	expect(state.storage.rows.get("order")?.status).toBe("paid");
	expect(state.store.rows.get("payment:order")?.state).toBe("settled");
	const ordered = [
		"save",
		"related",
		"effect-input",
		"prepare",
		"audit-entry",
		"audit",
		"observe:requested",
		"ensures",
		"success:request",
		"invoke",
		"handoff",
		"success:paid",
	];
	let previous = -1;
	for (const step of ordered) {
		const next = state.calls.indexOf(step);
		expect(next).toBeGreaterThan(previous);
		previous = next;
	}
	expect(Object.keys(state.payment)).toEqual(["name", "send"]);
});

for (const failure of [
	"invariant",
	"guard",
	"save",
	"invalid-row",
	"prepare",
	"audit",
	"ensures",
]) {
	test(`no dispatch integration runs after ${failure} fails`, async () => {
		const state = setup(failure, true);
		await expect(state.send()).rejects.toBeInstanceOf(Error);
		expect(state.calls.some((step) => step.startsWith("success:"))).toBe(false);
		expect(state.calls).not.toContain("invoke");
	});
}

test("the success hook can defer execution and retry the same dispatcher", async () => {
	const state = setup();
	await state.send();
	expect(state.calls).not.toContain("invoke");
	expect(state.store.rows.get("payment:order")?.state).toBe("prepared");
	expect(await state.dispatch()).toMatchObject([
		{ effect: "payment", id: "payment:order", status: "settled" },
	]);
	await state.dispatch();
	expect(state.calls.filter((step) => step === "invoke")).toHaveLength(1);
	expect(state.calls.filter((step) => step === "handoff")).toHaveLength(1);
});

test("a completed command can redispatch its existing effects without rewriting", async () => {
	const state = setup();
	await state.send();
	await state.send();
	expect(state.creates).toBe(1);
	expect(state.writes).toBe(1);
	expect((await state.dispatch())[0]).toMatchObject({ status: "settled" });
	await state.send();
	await state.dispatch();
	expect(state.writes).toBe(1);
	expect(state.creates).toBe(1);
	expect(state.calls.filter((step) => step === "invoke")).toHaveLength(1);
});

test("a completed command cannot recreate a missing prepared effect", async () => {
	const state = setup();
	await state.send();
	state.store.rows.clear();
	await expect(state.send()).rejects.toMatchObject({ code: "CONFLICT" });
	expect(state.creates).toBe(1);
});

for (const failParent of [false, true]) {
	test(`nested success dispatch waits for the parent lifecycle, failure ${failParent}`, async () => {
		const calls: string[] = [];
		const tx = {};
		const store = effectStorage<object, undefined, string>(async (apply, commit) => {
			await apply(tx);
			commit();
		});
		const effect = defineDurableEffect({
			name: "nested",
			...store.storage,
			leaseMs: 100,
			maximumIdempotencyAgeMs: 1000,
			handle: () => {
				calls.push("invoke");
				return { status: "succeeded", value: "receipt" };
			},
			reconcile: () => ({ status: "absent" }),
			input: (value) => value,
		});
		const child = defineMachine({
			input: fixtureInput(undefined),
			name: "child",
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
			onTransitionSuccess: async ({ id }) => {
				calls.push("child-success");
				await effect.send({ id, machine: child });
			},
			events: {
				finish: {
					from: ["pending"],
					to: "done",
					effects: [{ effect, input: ({ id }) => ({ id, snapshot: undefined }) }],
				},
			},
		});
		const parent = defineMachine({
			input: fixtureInput(undefined),
			name: "parent",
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
			save: async ({ id, to }) => {
				await child.send({
					input: { tx: tx, value: undefined },
					id,
					event: "finish",
					actor: { id: "test" },
				});
				calls.push("parent-save");
				if (failParent) throw new Error("Parent failed");
				return { id, status: to };
			},
			onTransitionSuccess: () => {
				calls.push("parent-success");
			},
			events: { finish: { from: ["pending"], to: "done" } },
		});
		const result = parent.send({
			input: { tx: tx, value: undefined },
			id: "one",
			event: "finish",
			actor: { id: "test" },
		});
		if (failParent) {
			await expect(result).rejects.toThrow("Parent failed");
			expect(calls).toEqual(["parent-save"]);
		} else {
			await result;
			expect(calls).toEqual(["parent-save", "child-success", "invoke", "parent-success"]);
		}
	});
}

test("a captured dispatcher cannot execute inside another machine lifecycle", async () => {
	const state = setup();
	await state.send();
	const other = defineMachine({
		input: fixtureInput(undefined),
		name: "other",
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
					await state.dispatch();
				},
			},
		},
	});
	await expect(
		other.send({
			input: { tx: {}, value: undefined },
			id: "one",
			event: "finish",
			actor: { id: "test" },
		}),
	).rejects.toMatchObject({ code: "LIFECYCLE" });
	expect(state.calls).not.toContain("invoke");
});

test("creation writers receive the full context before effect preparation", async () => {
	const tx = { kind: "test" };
	const actor = { id: "creator" };
	const input = { amount: 60 };
	const now = new Date();
	let written = false;
	let called = false;
	const store = effectStorage<typeof tx, { amount: number }, string>(async (apply, commit) => {
		await apply(tx);
		commit();
	});
	const effect = defineDurableEffect({
		name: "created",
		...store.storage,
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		handle: ({ input: snapshot }) => {
			expect(written).toBe(true);
			expect(snapshot.amount).toBe(60);
			called = true;
			return { status: "succeeded", value: "receipt" };
		},
		reconcile: () => ({ status: "absent" }),
		input: (value) => value,
	});
	const machine = defineMachine({
		input: fixtureInput((value: { amount: number }) => value),
		name: "create",
		key: "id",
		state: "status",
		states: ["pending"],
		clock: () => now,
		lock: ({
			input: { tx: _tx },
			id: _id,
		}: {
			input: { tx: typeof tx; value: unknown };
			id: string;
		}) => undefined as { id: string; status: string; amount: number } | undefined,
		create: (context) => {
			expect(context.input.tx).toBe(tx);
			expect(context.input.value).toBe(input);
			expect(context.actor).toBe(actor);
			expect(context.now).toBe(now);
			expect(context.from).toBeNull();
			expect(context.row).toBeUndefined();
			expect(context.event).toBe("open");
			written = true;
			return { id: context.id, status: context.to, amount: context.input.value.amount };
		},
		save: () => {
			throw new Error("Unexpected save");
		},
		onTransitionSuccess: ({ id }) => effect.send({ id, machine }),
		events: {
			open: {
				from: [null],
				to: "pending",
				effects: [
					{
						effect,
						input: ({ row }) => ({ id: row.id, snapshot: { amount: row.amount } }),
					},
				],
			},
		},
	});
	await machine.send({ input: { tx: tx, value: input }, id: "created", event: "open", actor });
	expect(called).toBe(true);
});

test("late child completion cannot dispatch after its parent failed", async () => {
	const tx = {};
	let invoked = false;
	let release = () => {};
	let entered = () => {};
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const store = effectStorage<object, undefined, string>(async (apply, commit) => {
		await apply(tx);
		commit();
	});
	const effect = defineDurableEffect({
		name: "late-child",
		...store.storage,
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		handle: () => {
			invoked = true;
			return { status: "succeeded", value: "receipt" };
		},
		reconcile: () => ({ status: "absent" }),
		input: (value) => value,
	});
	let reads = 0;
	let childResult: Promise<unknown> = Promise.resolve();
	const child = defineMachine({
		input: fixtureInput(undefined),
		name: "child",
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
		observe: async () => {
			if (++reads === 2) {
				entered();
				await waiting;
			}
			return true;
		},
		invariants: { valid: (facts) => facts },
		onTransitionSuccess: ({ id }) => effect.send({ id, machine }),
		events: {
			finish: {
				from: ["pending"],
				to: "done",
				effects: [{ effect, input: ({ id }) => ({ id, snapshot: undefined }) }],
			},
		},
	});
	const parent = defineMachine({
		input: fixtureInput(undefined),
		name: "parent",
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
		save: async () => {
			childResult = child.send({
				input: { tx: tx, value: undefined },
				id: "one",
				event: "finish",
				actor: { id: "test" },
			});
			await started;
			throw new Error("Parent failed");
		},
		events: { finish: { from: ["pending"], to: "done" } },
	});
	await expect(
		parent.send({
			input: { tx: tx, value: undefined },
			id: "one",
			event: "finish",
			actor: { id: "test" },
		}),
	).rejects.toThrow("Parent failed");
	release();
	await childResult;
	expect(invoked).toBe(false);
});

test("one provider effect routes to different machines and recovers rejected commands", async () => {
	let now = 0;
	let calls = 0;
	let reject = true;
	const tx: Tx = {
		rows: new Map([
			["first", { id: "first", status: "pending", amount: 60 }],
			["second", { id: "second", status: "pending", amount: 60 }],
			["receipt", { id: "receipt", status: "pending", amount: 60 }],
			["notice", { id: "notice", status: "pending", amount: 60 }],
		]),
	};
	const store = effectStorage<Tx, { id: string }, string>(async (apply, commit) => {
		const staged = { rows: new Map(tx.rows) };
		await apply(staged);
		commit();
		tx.rows = staged.rows;
	});
	const provider = defineDurableEffect({
		name: "reusable-provider",
		...store.storage,
		leaseMs: 10,
		maximumIdempotencyAgeMs: 100,
		clock: () => now,
		handle: ({ input: snapshot }) => {
			calls++;
			return snapshot.id === "first"
				? { status: "succeeded", value: "receipt" }
				: { status: "failed", reason: "declined" };
		},
		reconcile: () => ({ status: "succeeded", value: "receipt" }),
		input: (value) => value,
	});
	const receipt = defineMachine({
		input: fixtureInput(undefined),
		name: "receipt",
		key: "id",
		state: "status",
		states: ["pending", "confirmed"],
		lock: ({ input: { tx: storage }, id }: { input: { tx: Tx; value: unknown }; id: string }) =>
			storage.rows.get(id),
		save: ({ input: { tx: storage }, id, row, to }) => {
			const saved = { ...row, status: to };
			storage.rows.set(id, saved);
			return saved;
		},
		events: {
			confirm: {
				from: ["pending"],
				to: "confirmed",
				guard: () => {
					if (reject) throw new Error("Confirmation rejected");
				},
			},
		},
	});
	const notice = defineMachine({
		input: fixtureInput(undefined),
		name: "notice",
		key: "id",
		state: "status",
		states: ["pending", "declined"],
		lock: ({ input: { tx: storage }, id }: { input: { tx: Tx; value: unknown }; id: string }) =>
			storage.rows.get(id),
		save: ({ input: { tx: storage }, id, row, to }) => {
			const saved = { ...row, status: to };
			storage.rows.set(id, saved);
			return saved;
		},
		events: { decline: { from: ["pending"], to: "declined" } },
	});
	const dispatchers: (() => Promise<readonly unknown[]>)[] = [];
	const source = defineMachine({
		input: fixtureInput(undefined),
		name: "source",
		key: "id",
		state: "status",
		states: ["pending", "requested"],
		lock: ({ input: { tx: storage }, id }: { input: { tx: Tx; value: unknown }; id: string }) =>
			storage.rows.get(id),
		save: ({ input: { tx: storage }, id, row, to }) => {
			const saved = { ...row, status: to };
			storage.rows.set(id, saved);
			return saved;
		},
		onTransitionSuccess: ({ id }) => {
			dispatchers.push(async () => [await provider.send({ id, machine: source })]);
		},
		events: {
			requestReceipt: {
				from: ["pending"],
				to: "requested",
				effects: [
					{
						effect: provider,
						input: ({ id }) => ({ id, snapshot: { id } }),
						onResult: {
							machine: receipt,
							command: (context) => {
								expect(Object.keys(context).sort()).toEqual([
									"input",
									"operation",
									"outcome",
								]);
								expect(context.operation.snapshot.id).toBe("first");
								expect(context.outcome.status).toBe("succeeded");
								return {
									input: context.input,
									id: "receipt",
									event: "confirm",
									actor: { id: "provider" },
								};
							},
						},
					},
				],
			},
			requestNotice: {
				from: ["pending"],
				to: "requested",
				effects: [
					{
						effect: provider,
						input: ({ id }) => ({ id, snapshot: { id } }),
						onResult: {
							machine: notice,
							command: ({ input: settlementInput, outcome }) => {
								expect(outcome).toEqual({ status: "failed", reason: "declined" });
								return {
									input: settlementInput,
									id: "notice",
									event: "decline",
									actor: { id: "provider" },
								};
							},
						},
					},
				],
			},
		},
	});
	await source.send({
		input: { tx: tx, value: undefined },
		id: "first",
		event: "requestReceipt",
		actor: { id: "user" },
	});
	await source.send({
		input: { tx: tx, value: undefined },
		id: "second",
		event: "requestNotice",
		actor: { id: "user" },
	});
	const first = dispatchers[0];
	const second = dispatchers[1];
	if (!first || !second) throw new Error("Missing dispatchers");
	await expect(first()).rejects.toThrow("Confirmation rejected");
	expect(tx.rows.get("receipt")?.status).toBe("pending");
	expect(store.rows.get("first")?.state).toBe("running");
	expect(await first()).toMatchObject([{ status: "busy" }]);
	now = 11;
	reject = false;
	await first();
	await first();
	await second();
	expect(tx.rows.get("receipt")?.status).toBe("confirmed");
	expect(tx.rows.get("notice")?.status).toBe("declined");
	expect(store.rows.get("first")?.state).toBe("settled");
	expect(store.rows.get("second")?.state).toBe("settled");
	expect(calls).toBe(2);
});

test("an operation cannot be prepared by a different event binding", async () => {
	const state = setup();
	await state.send();
	const existing = state.store.rows.get("payment:order");
	let successes = 0;
	const other = defineMachine({
		input: fixtureInput(undefined),
		name: "other-source",
		key: "id",
		state: "status",
		states: ["pending", "requested"],
		lock: ({ input: { tx: _tx }, id }: { input: { tx: Tx; value: unknown }; id: string }) => ({
			id,
			status: "pending",
			amount: 60,
		}),
		save: ({ row, to }) => ({ ...row, status: to }),
		onTransitionSuccess: ({ id }) => {
			successes++;
			return state.payment.send({ id: `payment:${id}`, machine: other });
		},
		events: {
			request: {
				from: ["pending"],
				to: "requested",
				effects: [
					{
						effect: state.payment,
						input: ({ id, row }) => ({
							id: `payment:${id}`,
							snapshot: { orderId: id, amount: row.amount },
						}),
					},
				],
			},
		},
	});
	await expect(
		other.send({
			input: { tx: state.storage, value: undefined },
			id: "order",
			event: "request",
			actor: { id: "user" },
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(state.store.rows.get("payment:order")).toBe(existing);
	expect(state.calls).not.toContain("invoke");
	expect(successes).toBe(0);
	await state.dispatch();
	expect(state.storage.rows.get("order")?.status).toBe("paid");
});

test("a fresh worker recovers the binding without replaying the original transition", async () => {
	const state = setup();
	await state.send();
	const job = JSON.parse(JSON.stringify({ id: "payment:order", machine: "order" })) as {
		id: string;
		machine: string;
	};
	let charges = 0;
	const payment = defineDurableEffect({
		name: "payment",
		...state.store.storage,
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		handle: (context) => {
			expect(context).not.toHaveProperty("tx");
			charges += context.input.amount;
			return { status: "succeeded", value: "receipt" };
		},
		reconcile: () => ({ status: "absent" }),
		input: (input: { orderId: string; amount: number }) => input,
	});
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "order",
		key: "id",
		state: "status",
		states: ["pending", "requested", "paid"],
		lock: ({ input: { tx }, id }: { input: { tx: Tx; value: unknown }; id: string }) =>
			tx.rows.get(id),
		save: ({ input: { tx }, id, row, to }) => {
			const saved = { ...row, status: to };
			tx.rows.set(id, saved);
			return saved;
		},
		onTransitionSuccess: () => {},
		events: {
			request: {
				from: ["pending"],
				to: "requested",
				effects: [
					{
						effect: payment,
						input: ({ row }) => ({
							id: `payment:${row.id}`,
							snapshot: { orderId: row.id, amount: row.amount },
						}),
						onResult: {
							command: ({ input: settlementInput, operation }) => ({
								input: settlementInput,
								id: operation.snapshot.orderId,
								event: "paid",
								actor: { id: "provider" },
							}),
						},
					},
				],
			},
			paid: { from: ["requested"], to: "paid" },
		},
	});
	expect(await payment.send({ id: job.id, machine })).toMatchObject({ status: "settled" });
	expect(await payment.send({ id: job.id, machine })).toMatchObject({ status: "settled" });
	expect(charges).toBe(60);
	expect(state.storage.rows.get("order")?.status).toBe("paid");
	expect(state.writes).toBe(1);
});

test("machine-backed send rejects missing work instead of directly calling the provider", async () => {
	const state = setup();
	await expect(
		state.payment.send({ id: "missing", machine: state.machine }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect(state.calls).not.toContain("invoke");
	expect(state.store.rows.size).toBe(0);
});

test("the supplied machine must own the stored operation binding", async () => {
	const state = setup();
	await state.send();
	const other = defineMachine({
		input: fixtureInput(undefined),
		name: "other",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({ id }: { input: { tx: Tx; value: unknown }; id: string }) => ({
			id,
			status: "pending",
		}),
		save: ({ row, to }) => ({ ...row, status: to }),
		events: { finish: { from: ["pending"], to: "done" } },
	});
	await expect(state.payment.send({ id: "payment:order", machine: other })).rejects.toMatchObject(
		{ code: "CONFLICT" },
	);
	expect(state.calls).not.toContain("invoke");
	expect(state.store.rows.get("payment:order")?.state).toBe("prepared");
});

test("direct input invocation does not prepare, claim, or route a machine command", async () => {
	const state = setup();
	expect(
		await state.payment.send({ id: "standalone", input: { orderId: "order", amount: 60 } }),
	).toEqual({ status: "succeeded", value: "receipt" });
	expect(state.store.rows.size).toBe(0);
	expect(state.storage.rows.get("order")?.status).toBe("pending");
	expect(state.calls).toEqual(["invoke"]);
});

test("preparation validates raw input and recovery uses the persisted transformed snapshot", async () => {
	const store = effectStorage<object, { amount: number }, string>(async (apply, commit) => {
		await apply({});
		commit();
	});
	let validations = 0;
	let amount = "invalid";
	let notified = 0;
	let charged = 0;
	const payment = defineDurableEffect({
		name: "parsed",
		...store.storage,
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		handle: ({ input }) => {
			charged += input.amount;
			return { status: "succeeded", value: "receipt" };
		},
		reconcile: () => ({ status: "absent" }),
		input: async (input: { amount: string }) => {
			validations++;
			const amount = Number(input.amount);
			if (!(amount > 0)) throw new Error("Invalid amount");
			return { amount };
		},
	});
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "parsed",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({ id }: { input: { tx: object; value: unknown }; id: string }) => ({
			id,
			status: "pending",
		}),
		save: ({ row, to }) => ({ ...row, status: to }),
		onTransitionSuccess: () => {
			notified++;
		},
		events: {
			finish: {
				from: ["pending"],
				to: "done",
				effects: [{ effect: payment, input: ({ id }) => ({ id, snapshot: { amount } }) }],
			},
		},
	});
	await expect(
		machine.send({
			input: { tx: {}, value: undefined },
			id: "operation",
			event: "finish",
			actor: { id: "caller" },
		}),
	).rejects.toThrow("Invalid amount");
	expect(store.rows.size).toBe(0);
	expect(charged).toBe(0);
	expect(notified).toBe(0);
	amount = "60";
	await machine.send({
		input: { tx: {}, value: undefined },
		id: "operation",
		event: "finish",
		actor: { id: "caller" },
	});
	expect(store.rows.get("operation")?.snapshot).toEqual({ amount: 60 });
	expect(charged).toBe(0);
	expect(validations).toBe(2);
	await payment.send({ id: "operation", machine });
	await payment.send({ id: "operation", machine });
	expect(charged).toBe(60);
	expect(validations).toBe(2);
	await expect(payment.send({ id: "direct", input: { amount: "invalid" } })).rejects.toThrow(
		"Invalid amount",
	);
	expect(charged).toBe(60);
});

for (const failure of [false, true]) {
	test(`late child waits for an asynchronous parent success hook, failure ${failure}`, async () => {
		let releaseChild = () => {};
		let childEntered = () => {};
		let releaseHook = () => {};
		let hookEntered = () => {};
		const childWaiting = new Promise<void>((resolve) => (releaseChild = resolve));
		const childStarted = new Promise<void>((resolve) => (childEntered = resolve));
		const hookWaiting = new Promise<void>((resolve) => (releaseHook = resolve));
		const hookStarted = new Promise<void>((resolve) => (hookEntered = resolve));
		let notifications = 0;
		let childResult: Promise<unknown> = Promise.resolve();
		const child = defineMachine({
			name: "late-child-success",
			key: "id",
			state: "status",
			states: ["pending", "done"],
			lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
			save: async ({ row, to }) => {
				childEntered();
				await childWaiting;
				return { ...row, status: to };
			},
			onTransitionSuccess: () => {
				notifications++;
			},
			events: { finish: { from: ["pending"], to: "done" } },
		});
		const parent = defineMachine({
			name: "parent-success-hook",
			key: "id",
			state: "status",
			states: ["pending", "done"],
			lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
			save: async ({ row, to }) => {
				childResult = child.send({ id: "child", event: "finish", actor: { id: "actor" } });
				await childStarted;
				return { ...row, status: to };
			},
			onTransitionSuccess: async () => {
				hookEntered();
				await hookWaiting;
				if (failure) throw new Error("Success hook failed");
			},
			events: { finish: { from: ["pending"], to: "done" } },
		});
		const parentResult = parent.send({ id: "parent", event: "finish", actor: { id: "actor" } });
		await hookStarted;
		releaseChild();
		await childResult;
		expect(notifications).toBe(0);
		releaseHook();
		if (failure) await expect(parentResult).rejects.toThrow("Success hook failed");
		else await parentResult;
		expect(notifications).toBe(failure ? 0 : 1);
	});
}

test("late child stays suppressed after the parent success hook rejects", async () => {
	let release = () => {};
	const waiting = new Promise<void>((resolve) => (release = resolve));
	let childResult: Promise<unknown> = Promise.resolve();
	let notifications = 0;
	const child = defineMachine({
		name: "child-after-hook-failure",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
		save: async ({ row, to }) => {
			await waiting;
			return { ...row, status: to };
		},
		onTransitionSuccess: () => {
			notifications++;
		},
		events: { finish: { from: ["pending"], to: "done" } },
	});
	const parent = defineMachine({
		name: "failed-hook-parent",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
		save: ({ row, to }) => {
			childResult = child.send({ id: "child", event: "finish", actor: { id: "actor" } });
			return { ...row, status: to };
		},
		onTransitionSuccess: () => {
			throw new Error("Success hook failed");
		},
		events: { finish: { from: ["pending"], to: "done" } },
	});
	await expect(
		parent.send({ id: "parent", event: "finish", actor: { id: "actor" } }),
	).rejects.toThrow("Success hook failed");
	release();
	await childResult;
	expect(notifications).toBe(0);
});
