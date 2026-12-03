import { expect, test } from "bun:test";
import { absent, defineMachine } from "../src/index.js";

function machineFor(
	states: readonly unknown[],
	from: unknown,
	to: unknown,
	loaded = from,
	saved = to,
) {
	let writes = 0;
	const machine = defineMachine({
		name: "states",
		key: "id",
		state: "status",
		states,
		lock: ({ id }: { id: string }) => ({ id, status: loaded }),
		save: ({ row }) => {
			writes++;
			return { ...row, status: saved };
		},
		events: { advance: { from: [from], to } },
	});
	return { machine, writes: () => writes };
}
const actor = { id: "actor" };

test("declaration order governs numeric enums regardless of numeric value", async () => {
	enum Status {
		Pending = 50,
		Approved = 10,
		Done = 0,
	}
	const state = machineFor(
		[Status.Pending, Status.Approved, Status.Done],
		Status.Pending,
		Status.Approved,
	);
	expect((await state.machine.send({ id: "one", event: "advance", actor })).status).toBe(
		Status.Approved,
	);
	expect(() =>
		machineFor([Status.Pending, Status.Approved], Status.Approved, Status.Pending),
	).toThrow("backward");
});

test("self transitions and forward skips remain valid", async () => {
	for (const destination of ["pending", "done"]) {
		const state = machineFor(["pending", "approved", "done"], "pending", destination);
		expect((await state.machine.send({ id: "one", event: "advance", actor })).status).toBe(
			destination,
		);
	}
});

test("objects match by nested contents across load, navigation and save", async () => {
	const states = [{ phase: "pending", details: { flags: [1, 2] } }, { phase: "done" }];
	const from = { details: { flags: [1, 2] }, phase: "pending" };
	const to = { phase: "done" };
	const state = machineFor(states, from, to, structuredClone(from), structuredClone(to));
	expect(state.machine.graph.next(structuredClone(from), "advance")).toEqual(to);
	expect((await state.machine.send({ id: "one", event: "advance", actor })).status).toEqual(to);
	expect(state.writes()).toBe(1);
});

test("structurally duplicated states and backward object edges fail at definition", () => {
	expect(() =>
		machineFor(
			[{ phase: "pending" }, { phase: "pending" }],
			{ phase: "pending" },
			{ phase: "pending" },
		),
	).toThrow("unique");
	expect(() =>
		machineFor(
			[{ phase: "pending" }, { phase: "done" }],
			{ phase: "done" },
			{ phase: "pending" },
		),
	).toThrow("backward");
});

test("unrecognized loaded and saved object contents are rejected", async () => {
	const states = [{ phase: "pending" }, { phase: "done" }];
	const invalidLoad = machineFor(states, states[0], states[1], { phase: "unknown" });
	await expect(
		invalidLoad.machine.send({ id: "one", event: "advance", actor }),
	).rejects.toMatchObject({ code: "STATE" });
	expect(invalidLoad.writes()).toBe(0);
	const invalidSave = machineFor(states, states[0], states[1], states[0], { phase: "unknown" });
	await expect(
		invalidSave.machine.send({ id: "one", event: "advance", actor }),
	).rejects.toMatchObject({ code: "CONFLICT" });
});

test("undefined is a real destination rather than a missing graph edge", async () => {
	const state = machineFor([false, null, undefined], null, undefined);
	expect(
		(await state.machine.send({ id: "one", event: "advance", actor })).status,
	).toBeUndefined();
	expect(state.writes()).toBe(1);
});

test("null states and absent creation are distinct", async () => {
	let stored: { id: string; status: null | number } | undefined;
	let creates = 0;
	let saves = 0;
	const machine = defineMachine({
		name: "null-state",
		key: "id",
		state: "status",
		states: [null, 1],
		lock: ({ id: _id }: { id: string }) => stored,
		create: ({ id, to, from }) => {
			expect(from).toBe(absent);
			creates++;
			stored = { id, status: to };
			return stored;
		},
		save: ({ row, to, from }) => {
			expect(from).toBeNull();
			saves++;
			stored = { ...row, status: to };
			return stored;
		},
		events: { open: { from: [absent], to: null }, advance: { from: [null], to: 1 } },
	});
	await machine.send({ id: "one", event: "open", actor });
	await machine.send({ id: "one", event: "advance", actor });
	expect([creates, saves]).toEqual([1, 1]);
	expect(stored?.status).toBe(1);
});

test("ordinary cyclic objects match by contents", async () => {
	const make = () => {
		const value: { phase: string; self?: unknown } = { phase: "pending" };
		value.self = value;
		return value;
	};
	const state = machineFor([make(), "done"], make(), "done", make());
	expect((await state.machine.send({ id: "one", event: "advance", actor })).status).toBe("done");
});

test("primitive state distinctions are preserved", async () => {
	for (const [from, to] of [
		[-0, 0],
		[NaN, Infinity],
		[1n, 2n],
	]) {
		const state = machineFor([from, to], from, to);
		await state.machine.send({ id: "one", event: "advance", actor });
		expect(state.writes()).toBe(1);
	}
});

test("native runtime objects are accepted by reference", async () => {
	const pairs = [
		[new Date(1), new Date(1)],
		[new Map([["x", 1]]), new Map([["x", 1]])],
		[new Set([1]), new Set([1])],
		[new URL("https://a.test"), new URL("https://a.test")],
		[new Uint8Array([1]), new Uint8Array([1])],
	];
	for (const [from, to] of pairs) {
		const state = machineFor([from, to], from, to);
		expect(state.machine.graph.next(from, "advance")).toBe(to);
		expect((await state.machine.send({ id: "one", event: "advance", actor })).status).toBe(to);
	}
	const original = new Date(1);
	const state = machineFor([original, "done"], original, "done", new Date(1));
	await expect(state.machine.send({ id: "one", event: "advance", actor })).rejects.toMatchObject({
		code: "STATE",
	});
	expect(state.writes()).toBe(0);
});

test("explicit absence remains visible when null is not a declared state", async () => {
	const machine = defineMachine({
		name: "explicit-absence",
		key: "id",
		state: "status",
		states: ["pending"],
		lock: ({ id: _id }: { id: string }) =>
			undefined as { id: string; status: string } | undefined,
		create: ({ id, to, from }) => {
			expect(from).toBe(absent);
			return { id, status: to };
		},
		save: ({ row }) => row,
		events: { open: { from: [absent], to: "pending" } },
	});
	await machine.send({ id: "one", event: "open", actor });
});

test("custom instance data matches a reloaded plain object", async () => {
	class Pending {
		phase = "pending";
	}
	const state = machineFor(
		[new Pending(), { phase: "done" }],
		{ phase: "pending" },
		{ phase: "done" },
		{ phase: "pending" },
		{ phase: "done" },
	);
	expect((await state.machine.send({ id: "one", event: "advance", actor })).status).toEqual({
		phase: "done",
	});
});

test("structural comparison rejects changed nested values without invoking accessors", async () => {
	let reads = 0;
	const get = () => {
		reads++;
		return "pending";
	};
	const make = (count: number) =>
		Object.defineProperty({ details: { count } }, "phase", { get, enumerable: true });
	const state = machineFor([make(1), "done"], make(1), "done", make(2));
	await expect(state.machine.send({ id: "one", event: "advance", actor })).rejects.toMatchObject({
		code: "STATE",
	});
	expect(state.writes()).toBe(0);
	expect(reads).toBe(0);
});
