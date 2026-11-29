import { describe, expect, test } from "bun:test";
import { ContinuantError, defineMachine } from "../src/index.js";
import { createMemoryStore } from "../src/memory.js";

function setup() {
	const memory = createMemoryStore({
		key: "id",
		state: "status",
		rows: [{ id: "request", status: "pending", reviewedBy: "", count: 0 }],
	});
	return memory;
}

const actor = { id: "moderator" };

describe("persistent transitions", () => {
	test("commits the inferred event destination and borrowed patch data", async () => {
		const memory = setup();
		const input = { reviewer: "moderator" };
		const original = memory.get("request");
		const machine = defineMachine({
			name: "requests",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: memory.store,
			input: { parse: (value: typeof input) => value },
			events: {
				approve: {
					from: ["pending"],
					to: "approved",
					patch: (context) => {
						expect(context.input).toBe(input);
						expect(context.actor).toBe(actor);
						expect(context.row).toBe(original);
						return { reviewedBy: context.input.reviewer };
					},
				},
			},
		});
		const result = await memory.transaction((tx) =>
			machine.send(tx, { id: "request", event: "approve", actor, input }),
		);
		expect(result).toEqual({
			id: "request",
			status: "approved",
			reviewedBy: "moderator",
			count: 0,
		});
		expect(memory.get("request")).toBe(result);
		expect(original?.status).toBe("pending");
	});

	test("rejects terminal replay and leaves the committed row intact", async () => {
		const memory = setup();
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: memory.store,
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		const send = () =>
			memory.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor }),
			);
		await send();
		await expect(send()).rejects.toMatchObject({ code: "STATE" });
		expect(memory.get("request")?.status).toBe("approved");
	});

	test("competing approve and reject cannot both commit", async () => {
		const memory = setup();
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved", "rejected"],
			store: memory.store,
			events: {
				approve: { from: ["pending"], to: "approved" },
				reject: { from: ["pending"], to: "rejected" },
			},
		});
		const results = await Promise.allSettled([
			memory.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor }),
			),
			memory.transaction((tx) => machine.send(tx, { id: "request", event: "reject", actor })),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(memory.get("request")?.status).toBe("approved");
	});

	test("a failed related write rolls back the state change", async () => {
		const memory = setup();
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: memory.store,
			events: {
				approve: {
					from: ["pending"],
					to: "approved",
					writeRelated: ({ row }) => {
						expect(row.status).toBe("approved");
						throw new Error("Related write failed");
					},
				},
			},
		});
		await expect(
			memory.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor }),
			),
		).rejects.toThrow("Related write failed");
		expect(memory.get("request")?.status).toBe("pending");
	});

	test("a store cannot substitute another entity in a successful transition", async () => {
		const memory = setup();
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: {
				lock: memory.store.lock,
				save: () => ({
					id: "another-request",
					status: "approved",
					reviewedBy: "",
					count: 0,
				}),
			},
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await expect(
			memory.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor }),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(memory.get("request")?.status).toBe("pending");
	});

	test("expired and foreign transactions cannot write to the memory store", async () => {
		const memory = setup();
		const expired = await memory.transaction((tx) => tx);
		expect(() => memory.store.lock(expired, "request")).toThrow(ContinuantError);
		const other = setup();
		await expect(
			other.transaction((tx) => memory.store.lock(tx, "request")),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("asynchronous Standard Schema validates and transforms raw input", async () => {
		const memory = setup();
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: memory.store,
			input: {
				"~standard": {
					version: 1 as const,
					vendor: "test",
					validate: async (value: unknown) =>
						typeof value === "string"
							? { value: value.toUpperCase() }
							: { issues: [{ message: "Expected string" }] },
				},
			},
			events: {
				approve: {
					from: ["pending"],
					to: "approved",
					patch: ({ input }) => ({ reviewedBy: input }),
				},
			},
		});
		await expect(
			memory.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor, input: 3 }),
			),
		).rejects.toMatchObject({ code: "INPUT" });
		expect(memory.get("request")?.status).toBe("pending");
		await memory.transaction((tx) =>
			machine.send(tx, { id: "request", event: "approve", actor, input: "reviewer" }),
		);
		expect(memory.get("request")?.reviewedBy).toBe("REVIEWER");
	});

	test("authorization and business guards execute inside the transaction", async () => {
		const memory = setup();
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: memory.store,
			authorize: ({ tx, id }) => {
				expect(memory.store.lock(tx, id)).toBeDefined();
			},
			events: {
				approve: {
					from: ["pending"],
					to: "approved",
					guard: () => {
						throw new Error("Banned");
					},
				},
			},
		});
		await expect(
			memory.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor }),
			),
		).rejects.toThrow("Banned");
		expect(memory.get("request")?.status).toBe("pending");
	});

	test("the store must accept the expected current state", async () => {
		const memory = setup();
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: { lock: memory.store.lock, save: () => undefined },
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await expect(
			memory.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor }),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("untyped patches cannot overwrite identity or state", async () => {
		const memory = setup();
		const patch = JSON.parse('{"status":"rejected"}');
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: memory.store,
			events: { approve: { from: ["pending"], to: "approved", patch: () => patch } },
		});
		await expect(
			memory.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor }),
			),
		).rejects.toMatchObject({ code: "PATCH" });
		expect(memory.get("request")?.status).toBe("pending");
	});

	test("input parsers validate runtime input before any transition", async () => {
		const memory = setup();
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: memory.store,
			input: {
				parse: (value: unknown) => {
					if (typeof value !== "string") throw new TypeError("Expected string");
					return value;
				},
			},
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await expect(
			memory.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor, input: 3 }),
			),
		).rejects.toThrow("Expected string");
		expect(memory.get("request")?.status).toBe("pending");
	});

	test("static-only schema objects require an explicit validator", () => {
		const memory = setup();
		expect(() =>
			defineMachine({
				name: "request",
				table: memory.table,
				key: memory.table.id,
				state: memory.table.status,
				states: ["pending", "approved"],
				store: memory.store,
				input: { type: "object" },
				events: { approve: { from: ["pending"], to: "approved" } },
			}),
		).toThrow(ContinuantError);
	});

	test("compiled graph remains stable after caller configuration changes", () => {
		const memory = setup();
		const from: Array<"pending" | "approved"> = ["pending"];
		const approve: { from: Array<"pending" | "approved">; to: "pending" | "approved" } = {
			from,
			to: "approved",
		};
		const machine = defineMachine({
			name: "request",
			table: memory.table,
			key: memory.table.id,
			state: memory.table.status,
			states: ["pending", "approved"],
			store: memory.store,
			events: { approve },
		});
		from[0] = "approved";
		approve.to = "pending";
		expect(machine.graph.next("pending", "approve")).toBe("approved");
		expect(machine.graph.next("approved", "approve")).toBeUndefined();
	});
});
