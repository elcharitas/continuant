import { describe, expect, test } from "bun:test";
import { ContinuantError, defineMachine } from "../src/index.js";
import { createDatabase } from "./database.js";

function setup() {
	return createDatabase();
}

const actor = { id: "moderator" };

test("lock must return the requested identity", async () => {
	const data = setup();
	const machine = defineMachine({
		name: "request",
		key: "id",
		state: "status",
		states: ["pending", "approved"],
		lock: (_tx: Parameters<typeof data.lock>[0], _id: string) => ({
			id: "other",
			status: "pending" as string,
		}),
		save: ({ row, to }) => ({ ...row, status: to }),
		events: { approve: { from: ["pending"], to: "approved" } },
	});
	await expect(
		data.transaction((tx) => machine.send(tx, { id: "request", event: "approve", actor })),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(data.get("request")?.status).toBe("pending");
});

describe("persistent transitions", () => {
	test("commits the inferred event destination and borrowed patch data", async () => {
		const data = setup();
		const input = { reviewer: "moderator" };
		const original = data.get("request");
		const machine = defineMachine({
			name: "requests",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
			input: { parse: (value: typeof input) => value },
			events: {
				approve: {
					from: ["pending"],
					to: "approved",
					patch: (context) => {
						expect(context.input).toBe(input);
						expect(context.actor).toBe(actor);
						expect(data.loaded).toBe(context.row);
						return { reviewedBy: context.input.reviewer };
					},
				},
			},
		});
		const result = await data.transaction((tx) =>
			machine.send(tx, { id: "request", event: "approve", actor, input }),
		);
		expect(result).toEqual({
			id: "request",
			status: "approved",
			reviewedBy: "moderator",
			count: 0,
		});
		expect(data.get("request")).toEqual(result);
		expect(original?.status).toBe("pending");
	});

	test("rejects terminal replay and leaves the committed row intact", async () => {
		const data = setup();
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		const send = () =>
			data.transaction((tx) => machine.send(tx, { id: "request", event: "approve", actor }));
		await send();
		await expect(send()).rejects.toMatchObject({ code: "STATE" });
		expect(data.get("request")?.status).toBe("approved");
	});

	test("competing approve and reject cannot both commit", async () => {
		const data = setup();
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved", "rejected"],
			lock: data.lock,
			save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
			events: {
				approve: { from: ["pending"], to: "approved" },
				reject: { from: ["pending"], to: "rejected" },
			},
		});
		const results = await Promise.allSettled([
			data.transaction((tx) => machine.send(tx, { id: "request", event: "approve", actor })),
			data.transaction((tx) => machine.send(tx, { id: "request", event: "reject", actor })),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(data.get("request")?.status).toBe("approved");
	});

	test("a failed related write rolls back the state change", async () => {
		const data = setup();
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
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
			data.transaction((tx) => machine.send(tx, { id: "request", event: "approve", actor })),
		).rejects.toThrow("Related write failed");
		expect(data.get("request")?.status).toBe("pending");
	});

	test("a save cannot substitute another entity in a successful transition", async () => {
		const data = setup();
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: () => ({
				id: "another-request",
				status: "approved",
				reviewedBy: "",
				count: 0,
			}),
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await expect(
			data.transaction((tx) => machine.send(tx, { id: "request", event: "approve", actor })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(data.get("request")?.status).toBe("pending");
	});

	test("asynchronous Standard Schema validates and transforms raw input", async () => {
		const data = setup();
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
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
			data.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor, input: 3 }),
			),
		).rejects.toMatchObject({ code: "INPUT" });
		expect(data.get("request")?.status).toBe("pending");
		await data.transaction((tx) =>
			machine.send(tx, { id: "request", event: "approve", actor, input: "reviewer" }),
		);
		expect(data.get("request")?.reviewedBy).toBe("REVIEWER");
	});

	test("authorization and business guards execute inside the transaction", async () => {
		const data = setup();
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
			authorize: ({ tx, id }) => {
				expect(data.lock(tx, id)).toBeDefined();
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
			data.transaction((tx) => machine.send(tx, { id: "request", event: "approve", actor })),
		).rejects.toThrow("Banned");
		expect(data.get("request")?.status).toBe("pending");
	});

	test("save must accept the expected current state", async () => {
		const data = setup();
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: () => undefined,
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await expect(
			data.transaction((tx) => machine.send(tx, { id: "request", event: "approve", actor })),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("untyped patches cannot overwrite identity or state", async () => {
		const data = setup();
		const patch = JSON.parse('{"status":"rejected"}');
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
			events: { approve: { from: ["pending"], to: "approved", patch: () => patch } },
		});
		await expect(
			data.transaction((tx) => machine.send(tx, { id: "request", event: "approve", actor })),
		).rejects.toMatchObject({ code: "PATCH" });
		expect(data.get("request")?.status).toBe("pending");
	});

	test("input parsers validate runtime input before any transition", async () => {
		const data = setup();
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
			input: {
				parse: (value: unknown) => {
					if (typeof value !== "string") throw new TypeError("Expected string");
					return value;
				},
			},
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await expect(
			data.transaction((tx) =>
				machine.send(tx, { id: "request", event: "approve", actor, input: 3 }),
			),
		).rejects.toThrow("Expected string");
		expect(data.get("request")?.status).toBe("pending");
	});

	test("static-only schema objects require an explicit validator", () => {
		const data = setup();
		expect(() =>
			defineMachine({
				name: "request",
				key: "id",
				state: "status",
				states: ["pending", "approved"],
				lock: data.lock,
				save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
				input: { type: "object" },
				events: { approve: { from: ["pending"], to: "approved" } },
			}),
		).toThrow(ContinuantError);
	});

	test("compiled graph remains stable after caller configuration changes", () => {
		const data = setup();
		const from: Array<"pending" | "approved"> = ["pending"];
		const approve: { from: Array<"pending" | "approved">; to: "pending" | "approved" } = {
			from,
			to: "approved",
		};
		const machine = defineMachine({
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ tx, id, row, from, to, patch }) => data.save(tx, id, row, from, to, patch),
			events: { approve },
		});
		from[0] = "approved";
		approve.to = "pending";
		expect(machine.graph.next("pending", "approve")).toBe("approved");
		expect(machine.graph.next("approved", "approve")).toBeUndefined();
	});
});
