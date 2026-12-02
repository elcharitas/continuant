import { describe, expect, test } from "bun:test";
import type { QueryAuthorizationContext, QueryContext, SaveContext } from "../src/index.js";
import { ContinuantError, defineMachine } from "../src/index.js";
import type { Row, Transaction } from "./database.js";
import { createDatabase } from "./database.js";
import { fixtureInput } from "./input-fixture.js";

function setup() {
	return createDatabase();
}

const actor = { id: "moderator" };

test("lock must return the requested identity", async () => {
	const data = setup();
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "request",
		key: "id",
		state: "status",
		states: ["pending", "approved"],
		lock: ({
			input: { tx: _tx },
			id: _id,
		}: {
			input: { tx: Parameters<typeof data.lock>[0]["tx"]; value: unknown };
			id: string;
		}) => ({
			id: "other",
			status: "pending" as string,
		}),
		save: ({ row, to }) => ({ ...row, status: to }),
		events: { approve: { from: ["pending"], to: "approved" } },
	});
	await expect(
		data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "approve",
				actor,
			}),
		),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(data.get("request")?.status).toBe("pending");
});

describe("persistent transitions", () => {
	test("commits the inferred event destination and borrowed patch data", async () => {
		const data = setup();
		const input = { reviewer: "moderator" };
		const original = data.get("request");
		const machine = defineMachine({
			input: fixtureInput({ parse: (value: typeof input) => value }),
			name: "requests",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			events: {
				approve: {
					from: ["pending"],
					to: "approved",
					patch: (context) => {
						expect(context.input.value).toBe(input);
						expect(context.actor).toBe(actor);
						expect(data.loaded).toBe(context.row);
						return { reviewedBy: context.input.value.reviewer };
					},
				},
			},
		});
		const result = await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: input },
				id: "request",
				event: "approve",
				actor,
			}),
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
			input: fixtureInput(undefined),
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		const send = () =>
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			);
		await send();
		await expect(send()).rejects.toMatchObject({ code: "STATE" });
		expect(data.get("request")?.status).toBe("approved");
	});

	test("competing approve and reject cannot both commit", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved", "rejected"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			events: {
				approve: { from: ["pending"], to: "approved" },
				reject: { from: ["pending"], to: "rejected" },
			},
		});
		const results = await Promise.allSettled([
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			),
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "reject",
					actor,
				}),
			),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(data.get("request")?.status).toBe("approved");
	});

	test("a failed related write rolls back the state change", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: async ({ input: { tx }, id, row, from, to, patch }) => {
				const saved = await data.save({
					input: { tx: tx, value: undefined },
					id,
					row,
					from,
					to,
					patch,
				});
				expect(saved?.status).toBe("approved");
				throw new Error("Related write failed");
			},
			events: {
				approve: {
					from: ["pending"],
					to: "approved",
				},
			},
		});
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toThrow("Related write failed");
		expect(data.get("request")?.status).toBe("pending");
	});

	test("a save cannot substitute another entity in a successful transition", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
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
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(data.get("request")?.status).toBe("pending");
	});

	test("asynchronous Standard Schema validates and transforms raw input", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput({
				"~standard": {
					version: 1 as const,
					vendor: "test",
					validate: async (value: unknown) =>
						typeof value === "string"
							? { value: value.toUpperCase() }
							: { issues: [{ message: "Expected string" }] },
				},
			}),
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			events: {
				approve: {
					from: ["pending"],
					to: "approved",
					patch: ({ input: { value: input } }) => ({ reviewedBy: input }),
				},
			},
		});
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: 3 },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "INPUT" });
		expect(data.get("request")?.status).toBe("pending");
		await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: "reviewer" },
				id: "request",
				event: "approve",
				actor,
			}),
		);
		expect(data.get("request")?.reviewedBy).toBe("REVIEWER");
	});

	test("authorization and business guards execute inside the transaction", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			authorize: ({ input: { tx }, id }) => {
				expect(data.lock({ input: { tx: tx, value: undefined }, id })).toBeDefined();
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
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toThrow("Banned");
		expect(data.get("request")?.status).toBe("pending");
	});

	test("save must accept the expected current state", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: () => undefined,
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("untyped patches cannot overwrite identity or state", async () => {
		const data = setup();
		const patch = JSON.parse('{"status":"rejected"}');
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			events: { approve: { from: ["pending"], to: "approved", patch: () => patch } },
		});
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "PATCH" });
		expect(data.get("request")?.status).toBe("pending");
	});

	test("input parsers validate runtime input before any transition", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput({
				parse: (value: unknown) => {
					if (typeof value !== "string") throw new TypeError("Expected string");
					return value;
				},
			}),
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: 3 },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toThrow("Expected string");
		expect(data.get("request")?.status).toBe("pending");
	});

	test("static-only schema objects require an explicit validator", () => {
		const data = setup();
		expect(() =>
			defineMachine({
				input: fixtureInput({ type: "object" }),
				name: "request",
				key: "id",
				state: "status",
				states: ["pending", "approved"],
				lock: data.lock,
				save: ({ input: { tx }, id, row, from, to, patch }) =>
					data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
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
			input: fixtureInput(undefined),
			name: "request",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			events: { approve },
		});
		from[0] = "approved";
		approve.to = "pending";
		expect(machine.graph.next("pending", "approve")).toBe("approved");
		expect(machine.graph.next("approved", "approve")).toBeUndefined();
	});
});

type AuditRecord = { description: string };

// Real SQL verifies rollback across transition and audit callbacks.
async function setupAudited() {
	const data = setup();
	await data.transaction((tx) =>
		tx.connection.exec(
			"CREATE TABLE audit (description TEXT NOT NULL); CREATE TABLE related (request_id TEXT PRIMARY KEY)",
		),
	);
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "audited",
		key: "id",
		state: "status",
		states: ["pending", "approved", "rejected"],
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
			if (saved && event === "approve")
				tx.connection.run("INSERT INTO related VALUES (?)", [saved.id]);
			return saved;
		},
		audit: async ({
			input: { tx },
			entry,
		}: {
			input: { tx: Transaction; value: unknown };
			entry: AuditRecord;
		}) => {
			tx.connection.run("INSERT INTO audit VALUES (?)", [entry.description]);
			if (entry.description === "fail") throw new Error("Audit write failed");
		},
		events: {
			approve: {
				from: ["pending"],
				to: "approved",
			},
			reject: { from: ["pending"], to: "rejected" },
		},
	});
	return { data, machine };
}

// Separate builders keep shared machines free of request state.
describe("optional transactional auditing", () => {
	test("the audit payload can be a scalar and writer results are ignored", async () => {
		const { data } = await setupAudited();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "scalar-audit",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			audit: ({
				input: { tx },
				entry,
			}: {
				input: { tx: Transaction; value: unknown };
				entry: string;
			}) => tx.connection.run("INSERT INTO audit VALUES (?)", [entry]),
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "approve",
				actor,
				auditEntry: () => "application-owned text",
			}),
		);
		const entries = await data.transaction((tx) =>
			tx.connection.query<{ description: string }, []>("SELECT * FROM audit").all(),
		);
		expect(entries).toEqual([{ description: "application-owned text" }]);
		expect(data.get("request")?.status).toBe("approved");
	});
	test("persists an application-defined entry after related writes", async () => {
		const { data, machine } = await setupAudited();
		const updated = await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "approve",
				actor,
				auditEntry: async (context) => {
					expect(context.input.tx).toBe(tx);
					expect(context.actor).toBe(actor);
					expect(context.row.status).toBe("approved");
					const related = tx.connection
						.query<{ request_id: string }, []>("SELECT * FROM related")
						.get();
					expect(related?.request_id).toBe(context.row.id);
					return { description: `${context.event}:${context.from}:${context.to}` };
				},
			}),
		);
		expect(updated.status).toBe("approved");
		const entries = await data.transaction((tx) =>
			tx.connection.query<{ description: string }, []>("SELECT * FROM audit").all(),
		);
		expect(entries).toEqual([{ description: "approve:pending:approved" }]);
	});
	test("an audited machine can execute an event without auditing", async () => {
		const { data, machine } = await setupAudited();
		await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "reject",
				actor,
			}),
		);
		const entries = await data.transaction((tx) =>
			tx.connection.query("SELECT * FROM audit").all(),
		);
		expect(entries).toHaveLength(0);
		expect(data.get("request")?.status).toBe("rejected");
	});
	test("audit persistence failure rolls back the transition, related write, and entry", async () => {
		const { data, machine } = await setupAudited();
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
					auditEntry: () => ({ description: "fail" }),
				}),
			),
		).rejects.toThrow("Audit write failed");
		expect(data.get("request")?.status).toBe("pending");
		const result = await data.transaction((tx) => ({
			audit: tx.connection.query("SELECT * FROM audit").all(),
			related: tx.connection.query("SELECT * FROM related").all(),
		}));
		expect(result).toEqual({ audit: [], related: [] });
	});
	test("entry builder rejection rolls back earlier writes", async () => {
		const { data, machine } = await setupAudited();
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
					auditEntry: async () => {
						throw new Error("Cannot build entry");
					},
				}),
			),
		).rejects.toThrow("Cannot build entry");
		expect(data.get("request")?.status).toBe("pending");
		expect(
			await data.transaction((tx) => tx.connection.query("SELECT * FROM related").all()),
		).toHaveLength(0);
	});
	test("outer transaction failure rolls back a completed audit", async () => {
		const { data, machine } = await setupAudited();
		await expect(
			data.transaction(async (tx) => {
				await machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
					auditEntry: () => ({ description: "approved" }),
				});
				throw new Error("Later operation failed");
			}),
		).rejects.toThrow("Later operation failed");
		expect(data.get("request")?.status).toBe("pending");
		expect(
			await data.transaction((tx) => tx.connection.query("SELECT * FROM audit").all()),
		).toHaveLength(0);
	});
	test("untyped callers cannot silently discard an entry without a hook", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "no-audit",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		const send = machine.send as (command: {
			input: { tx: Transaction; value: unknown };
			id: string;
			event: "approve";
			actor: typeof actor;
			auditEntry: () => unknown;
		}) => Promise<unknown>;
		await expect(
			data.transaction((tx) =>
				send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
					auditEntry: () => ({ description: "approved" }),
				}),
			),
		).rejects.toMatchObject({ code: "INPUT" });
		expect(data.get("request")?.status).toBe("pending");
	});
});

type Projection = {
	exists: boolean;
	status: string | null;
	count: number;
	related: boolean;
};

async function observedMachine(
	options: {
		omitRelated?: boolean;
		corruptAudit?: boolean;
		readError?: "before" | "after";
		predicate?: (projection: Readonly<Projection>) => boolean;
		pretendSave?: boolean;
		createConflict?: boolean;
		badCreate?: boolean;
		creationFails?: boolean;
	} = {},
) {
	const { data } = await setupAudited();
	const now = new Date("2026-11-29T12:00:00Z");
	const machine = defineMachine({
		input: fixtureInput((value: number | undefined) => value ?? 0),
		name: "observed",
		key: "id",
		state: "status",
		states: ["pending", "approved"],
		lock: data.lock,
		save: async ({ input: { tx }, id, row, from, to, patch, event }) => {
			const saved = options.pretendSave
				? { ...row, ...patch, status: to }
				: await data.save({
						input: { tx: tx, value: undefined },
						id,
						row,
						from,
						to,
						patch,
					});
			if (saved && event === "approve" && !options.omitRelated)
				tx.connection.run("INSERT INTO related VALUES (?)", [saved.id]);
			return saved;
		},
		create: ({ input: { tx }, id, from, row, to, patch }) => {
			expect(from).toBeNull();
			expect(row).toBeUndefined();
			if (options.createConflict) return undefined;
			const saved =
				tx.connection
					.query<Row, [string, string, string, number]>(
						"INSERT INTO requests VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING *",
					)
					.get(options.badCreate ? "different" : id, to, patch?.reviewedBy ?? "", 0) ??
				undefined;
			if (saved) tx.connection.run("INSERT INTO related VALUES (?)", [saved.id]);
			return saved;
		},
		clock: () => now,
		observe: ({ input: { tx }, id, now: time, event }) => {
			expect(time).toBe(now);
			const row = tx.connection
				.query<Pick<Row, "status" | "count">, [string]>(
					"SELECT status, count FROM requests WHERE id = ?",
				)
				.get(id);
			if (options.readError === (row?.status === "approved" ? "after" : "before"))
				throw new Error("Observer unavailable");
			return {
				exists: row !== null,
				status: row?.status ?? null,
				count: row?.count ?? 0,
				// Only approval's final check consumes related-row existence.
				related:
					event === "approve" &&
					row?.status === "approved" &&
					tx.connection
						.query<{ present: number }, [string]>(
							"SELECT 1 AS present FROM related WHERE request_id = ? LIMIT 1",
						)
						.get(id) !== null,
			};
		},
		invariants: {
			nonnegative: (value) =>
				options.predicate ? options.predicate(value) : value.count >= 0,
		},
		audit: ({
			input: { tx },
			entry,
		}: {
			input: { tx: Transaction; value: unknown };
			entry: string;
		}) => {
			tx.connection.run("INSERT INTO audit VALUES (?)", [entry]);
			if (options.corruptAudit) tx.connection.run("UPDATE requests SET count = -1");
		},
		events: {
			create: {
				from: [null],
				to: "pending",
				patch: ({ actor }) => ({ reviewedBy: actor.id }),
				ensures: {
					created: ({ before, after, row }) =>
						!options.creationFails &&
						!before.exists &&
						after.exists &&
						row.status === "pending",
				},
			},
			approve: {
				from: ["pending"],
				to: "approved",
				patch: ({ input: { value: input }, row }) => ({ count: row.count + input }),
				ensures: {
					admitted: ({ input: { value: input }, before, after, row }) =>
						before.status === "pending" &&
						after.status === "approved" &&
						after.related &&
						after.count === before.count + input &&
						row.status === "approved",
				},
			},
			edit: {
				from: ["pending"],
				to: "pending",
				patch: ({ input: { value: input } }) => ({ count: input }),
			},
		},
	});
	return { data, machine };
}

describe("observed invariants and postconditions", () => {
	test("fresh observations cover persistence, related writes, and audit", async () => {
		const { data, machine } = await observedMachine();
		const row = await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: 2 },
				id: "request",
				event: "approve",
				actor,
				auditEntry: () => "approved",
			}),
		);
		expect(row.count).toBe(2);
		expect(data.get("request")?.status).toBe("approved");
	});
	test("initial invariant failures block every event", async () => {
		const { data, machine } = await observedMachine();
		await data.transaction((tx) => tx.connection.run("UPDATE requests SET count = -1"));
		for (const event of ["approve", "edit"] as const) {
			await expect(
				data.transaction((tx) =>
					machine.send({
						input: { tx: tx, value: undefined },
						id: "request",
						event,
						actor,
					}),
				),
			).rejects.toMatchObject({
				code: "INVARIANT",
				machine: "observed",
				event,
				rule: "nonnegative",
				phase: "before",
			});
		}
		expect(data.get("request")?.count).toBe(-1);
	});
	test("final invariant failures roll back entity, related writes, and audit", async () => {
		const { data, machine } = await observedMachine();
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: -1 },
					id: "request",
					event: "approve",
					actor,
					auditEntry: () => "attempt",
				}),
			),
		).rejects.toMatchObject({
			code: "INVARIANT",
			rule: "nonnegative",
			phase: "after",
		});
		expect(data.get("request")?.status).toBe("pending");
		expect(data.get("request")?.count).toBe(0);
		expect(
			await data.transaction((tx) => ({
				related: tx.connection.query("SELECT * FROM related").all(),
				audit: tx.connection.query("SELECT * FROM audit").all(),
			})),
		).toEqual({ related: [], audit: [] });
	});
	test("event postconditions detect forgotten related writes", async () => {
		const { data, machine } = await observedMachine({ omitRelated: true });
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
					auditEntry: () => "attempt",
				}),
			),
		).rejects.toMatchObject({
			code: "INVARIANT",
			rule: "admitted",
			phase: "after",
		});
		expect(data.get("request")?.status).toBe("pending");
		expect(
			await data.transaction((tx) => tx.connection.query("SELECT * FROM audit").all()),
		).toEqual([]);
	});
	test("post-audit reads detect an audit hook breaking the invariant", async () => {
		const { data, machine } = await observedMachine({ corruptAudit: true });
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
					auditEntry: () => "attempt",
				}),
			),
		).rejects.toMatchObject({ rule: "nonnegative", phase: "after" });
		expect(data.get("request")?.count).toBe(0);
	});
	test("postconditions reject a save result that was never persisted", async () => {
		const { data, machine } = await observedMachine({ pretendSave: true });
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toMatchObject({ rule: "admitted", phase: "after" });
		expect(data.get("request")?.status).toBe("pending");
	});
	test.each(["before", "after"] as const)(
		"reader rejection fails closed at %s",
		async (phase) => {
			const { data, machine } = await observedMachine({ readError: phase });
			await expect(
				data.transaction((tx) =>
					machine.send({
						input: { tx: tx, value: undefined },
						id: "request",
						event: "approve",
						actor,
					}),
				),
			).rejects.toMatchObject({
				code: "INVARIANT",
				machine: "observed",
				event: "approve",
				rule: "$observe",
				phase,
				cause: new Error("Observer unavailable"),
			});
			expect(data.get("request")?.status).toBe("pending");
		},
	);
	test("predicate exceptions preserve the rule and cause", async () => {
		const cause = new Error("Missing aggregate data");
		const { data, machine } = await observedMachine({
			predicate: () => {
				throw cause;
			},
		});
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toMatchObject({ rule: "nonnegative", phase: "before", cause });
	});
	test.each([
		() => false,
		() => undefined,
		() => 1,
		() => "yes",
		() => Promise.resolve(true),
		() => Promise.reject(new Error("Invalid async predicate")),
		() => ({
			// biome-ignore lint/suspicious/noThenProperty: Invalid input.
			then: (_resolve: unknown, reject: (error: Error) => void) =>
				reject(new Error("Invalid thenable")),
		}),
	])("untyped non-boolean or asynchronous predicates fail closed %#", async (invalid) => {
		const { data, machine } = await observedMachine({
			predicate: invalid as unknown as (projection: Readonly<Projection>) => boolean,
		});
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "approve",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "INVARIANT", rule: "nonnegative", phase: "before" });
		expect(data.get("request")?.status).toBe("pending");
	});
});

describe("optional lifecycle creation", () => {
	test("creation includes related writes, optional audit, and postconditions", async () => {
		const { data, machine } = await observedMachine();
		expect(machine.graph.next(null, "create")).toBe("pending");
		const created = await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "new",
				event: "create",
				actor,
				auditEntry: ({ row, from }) => `${row.status}:${from}`,
			}),
		);
		expect(created).toEqual({ id: "new", status: "pending", reviewedBy: actor.id, count: 0 });
		expect(data.get("new")).toEqual(created);
	});
	test("normal events on absence remain NOT_FOUND", async () => {
		const { data, machine } = await observedMachine();
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "missing",
					event: "approve",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	test("creation against an existing identity conflicts", async () => {
		const { data, machine } = await observedMachine();
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "create",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(data.get("request")?.status).toBe("pending");
	});
	test("queued duplicate creation submissions cannot both commit", async () => {
		const { data, machine } = await observedMachine();
		const results = await Promise.allSettled([
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "new",
					event: "create",
					actor,
				}),
			),
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "new",
					event: "create",
					actor,
				}),
			),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(results.find((result) => result.status === "rejected")).toMatchObject({
			reason: { code: "CONFLICT" },
		});
		expect(data.get("new")?.status).toBe("pending");
	});
	test("a missing insert result reports a conflict", async () => {
		const { data, machine } = await observedMachine({ createConflict: true });
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "new",
					event: "create",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(data.get("new")).toBeUndefined();
	});
	test("creation cannot substitute another identity", async () => {
		const { data, machine } = await observedMachine({ badCreate: true });
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "new",
					event: "create",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(data.get("different")).toBeUndefined();
	});
	test("failed creation postconditions roll back insertion, related writes, and audit", async () => {
		const { data, machine } = await observedMachine({ creationFails: true });
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "new",
					event: "create",
					actor,
					auditEntry: () => "attempt",
				}),
			),
		).rejects.toMatchObject({ code: "INVARIANT", rule: "created", phase: "after" });
		expect(data.get("new")).toBeUndefined();
		expect(
			await data.transaction((tx) => ({
				related: tx.connection.query("SELECT * FROM related").all(),
				audit: tx.connection.query("SELECT * FROM audit").all(),
			})),
		).toEqual({ related: [], audit: [] });
	});
});

describe("checked configuration boundaries", () => {
	test("untyped configurations cannot disable required observation or creation", () => {
		const data = setup();
		const definition = {
			name: "unsafe",
			key: "id",
			state: "status",
			states: ["pending"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }: SaveContext<Row, string, string>) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			events: { edit: { from: ["pending"], to: "pending" } },
		};
		const unsafe = defineMachine as unknown as (value: unknown) => unknown;
		const configurations = [
			{ ...definition, invariants: { valid: () => true } },
			{
				...definition,
				events: {
					edit: { from: ["pending"], to: "pending", ensures: { saved: () => true } },
				},
			},
			{ ...definition, events: { create: { from: [null], to: "pending" } } },
			{
				...definition,
				create: () => undefined,
				events: { create: { from: [null, "pending"], to: "pending" } },
			},
			{ ...definition, observe: "no" },
			{ ...definition, create: 7 },
			{ ...definition, observe: () => ({}), invariants: null },
			{ ...definition, observe: () => ({}), invariants: [] },
			{ ...definition, observe: () => ({}), invariants: { valid: true } },
			{ ...definition, observe: () => ({}), invariants: { "": () => true } },
			{
				...definition,
				observe: () => ({}),
				events: {
					edit: { from: ["pending"], to: "pending", ensures: { saved: undefined } },
				},
			},
		];
		for (const config of configurations) expect(() => unsafe(config)).toThrow(ContinuantError);
	});
	test("missing observation fields fail closed when a predicate reads them", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "missing-facts",
			key: "id",
			state: "status",
			states: ["pending"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			observe: () => undefined as unknown as { summary: { valid: boolean } },
			invariants: { valid: (value) => value.summary.valid },
			events: { edit: { from: ["pending"], to: "pending" } },
		});
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "edit",
					actor,
				}),
			),
		).rejects.toMatchObject({ code: "INVARIANT", rule: "valid", phase: "before" });
	});
	test("event checks reject asynchronous returns and predicate exceptions", async () => {
		for (const predicate of [
			() => Promise.reject(new Error("Invalid asynchronous postcondition")),
			() => {
				throw new Error("Missing after data");
			},
		]) {
			const data = setup();
			const machine = defineMachine({
				input: fixtureInput(undefined),
				name: "bad-ensures",
				key: "id",
				state: "status",
				states: ["pending", "approved"],
				lock: data.lock,
				save: ({ input: { tx }, id, row, from, to, patch }) =>
					data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
				observe: () => true,
				events: {
					approve: {
						from: ["pending"],
						to: "approved",
						ensures: { valid: predicate as unknown as () => boolean },
					},
				},
			});
			await expect(
				data.transaction((tx) =>
					machine.send({
						input: { tx: tx, value: undefined },
						id: "request",
						event: "approve",
						actor,
					}),
				),
			).rejects.toMatchObject({ code: "INVARIANT", rule: "valid", phase: "after" });
			expect(data.get("request")?.status).toBe("pending");
		}
	});
	test("an observer without consuming checks remains inactive", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "optional-observe",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			observe: () => {
				throw new Error("Read failed");
			},
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "approve",
				actor,
			}),
		);
		expect(data.get("request")?.status).toBe("approved");
	});
	test("unchecked events skip observers used by other events", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "selective-observation",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			observe: ({ input: { tx }, id, event }) => {
				if (event === "edit") throw new Error("Unnecessary observation");
				const row = tx.connection
					.query<{ status: string }, [string]>("SELECT status FROM requests WHERE id = ?")
					.get(id);
				return { status: row?.status ?? null };
			},
			events: {
				edit: { from: ["pending"], to: "pending" },
				approve: {
					from: ["pending"],
					to: "approved",
					ensures: {
						approved: (context) =>
							!Object.hasOwn(context, "tx") &&
							context.row.status === "approved" &&
							context.before.status === "pending" &&
							context.after.status === "approved",
					},
				},
			},
		});
		await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "edit",
				actor,
			}),
		);
		expect(data.get("request")?.status).toBe("pending");
		await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "approve",
				actor,
			}),
		);
		expect(data.get("request")?.status).toBe("approved");
	});
	test("empty check records do not activate an observer", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "empty-checks",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			observe: () => {
				throw new Error("Unnecessary observation");
			},
			invariants: {},
			events: { approve: { from: ["pending"], to: "approved", ensures: {} } },
		});
		await data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "approve",
				actor,
			}),
		);
		expect(data.get("request")?.status).toBe("approved");
	});
	test("global invariants protect events without postconditions", async () => {
		const { data, machine } = await observedMachine();
		await expect(
			data.transaction((tx) =>
				machine.send({ input: { tx: tx, value: -1 }, id: "request", event: "edit", actor }),
			),
		).rejects.toMatchObject({ code: "INVARIANT", rule: "nonnegative", phase: "after" });
		expect(data.get("request")?.count).toBe(0);
	});
	test("compiled checks survive later configuration mutation", async () => {
		const data = setup();
		const invariants = { valid: () => false };
		const ensures = { valid: () => false };
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "compiled-checks",
			key: "id",
			state: "status",
			states: ["pending"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			observe: () => ({}),
			invariants,
			events: { edit: { from: ["pending"], to: "pending", ensures } },
		});
		invariants.valid = () => true;
		ensures.valid = () => true;
		await expect(
			data.transaction((tx) =>
				machine.send({
					input: { tx: tx, value: undefined },
					id: "request",
					event: "edit",
					actor,
				}),
			),
		).rejects.toMatchObject({ rule: "valid", phase: "before" });
	});
});

test("authorization precedes observation and initial checks precede guards", async () => {
	const data = setup();
	const base = {
		name: "phases",
		key: "id",
		state: "status",
		states: ["pending"] as const,
		lock: data.lock,
		save: (context: SaveContext<Row, string, "pending">) =>
			data.save({
				input: { tx: context.input.tx, value: undefined },
				id: context.id,
				row: context.row,
				from: context.from,
				to: context.to,
				patch: context.patch,
			}),
	} as const;
	const unauthorized = defineMachine({
		...base,
		authorize: () => {
			throw new Error("Forbidden");
		},
		observe: () => {
			throw new Error("Unauthorized read");
		},
		invariants: { valid: () => true },
		events: { edit: { from: ["pending"], to: "pending" } },
		input: fixtureInput(undefined),
	});
	await expect(
		data.transaction((tx) =>
			unauthorized.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "edit",
				actor,
			}),
		),
	).rejects.toThrow("Forbidden");
	const invalid = defineMachine({
		...base,
		observe: () => false,
		invariants: { valid: (value) => value },
		guard: () => {
			throw new Error("Guard executed");
		},
		events: { edit: { from: ["pending"], to: "pending" } },
		input: fixtureInput(undefined),
	});
	await expect(
		data.transaction((tx) =>
			invalid.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "edit",
				actor,
			}),
		),
	).rejects.toMatchObject({ code: "INVARIANT", rule: "valid", phase: "before" });
});

// Real SQL verifies access scopes without extracting the ORM reader.
async function queryFixture() {
	const data = setup();
	await data.transaction((tx) => {
		tx.connection.exec(
			"CREATE TABLE reader_access (user_id TEXT PRIMARY KEY, max_count INTEGER NOT NULL)",
		);
		tx.connection.run("INSERT INTO reader_access VALUES (?, ?), (?, ?)", [
			"alice",
			2,
			"bob",
			10,
		]);
		tx.connection.run("UPDATE requests SET reviewedBy = ?", ["alice"]);
		tx.connection.run("INSERT INTO requests VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)", [
			"premium",
			"approved",
			"alice",
			5,
			"visible",
			"approved",
			"alice",
			1,
			"other",
			"approved",
			"bob",
			1,
		]);
	});
	const authorize = async ({ input: { tx }, actor }: QueryAuthorizationContext<unknown>) => {
		const permission = tx.connection
			.query<{ max_count: number }, [string]>(
				"SELECT max_count FROM reader_access WHERE user_id = ?",
			)
			.get(actor.id);
		if (!permission) throw new Error("Read access denied");
		return { userId: actor.id, maxCount: permission.max_count };
	};
	const machine = defineMachine({
		name: "requests",
		queries: {
			list: {
				input: fixtureInput((input: { limit: number }) => {
					if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
						throw new ContinuantError("INPUT", "Invalid limit");
					return input.limit;
				}),
				authorize,
				read: ({ input: { tx, value: input }, access }) =>
					tx.connection
						.query<Row, [string, number, number]>(
							"SELECT * FROM requests WHERE reviewedBy = ? AND count <= ? ORDER BY id LIMIT ?",
						)
						.all(access.userId, access.maxCount, input),
			},
			find: {
				input: fixtureInput((id: string) => ({ id })),
				authorize,
				read: ({ input: { tx, value: input }, access }) =>
					tx.connection
						.query<Row, [string, string, number]>(
							"SELECT * FROM requests WHERE id = ? AND reviewedBy = ? AND count <= ?",
						)
						.get(input.id, access.userId, access.maxCount) ?? undefined,
			},
			public: {
				input: fixtureInput(undefined),
				read: ({ input: { tx } }: QueryContext) =>
					tx.connection
						.query<{ total: number }, []>("SELECT count(*) AS total FROM requests")
						.get()?.total,
			},
		},
	});
	return { data, machine };
}

describe("named queries", () => {
	test("one query-only machine supports distinct inputs, scopes, and results", async () => {
		const { data, machine } = await queryFixture();
		const rows = await data.transaction((tx) =>
			machine.query({
				input: { tx: tx, value: { limit: 10 } },
				query: "list",
				actor: { id: "alice" },
			}),
		);
		expect(rows.map((row) => row.id)).toEqual(["request", "visible"]);
		const missing = await data.transaction((tx) =>
			machine.query({
				input: { tx: tx, value: "premium" },
				query: "find",
				actor: { id: "alice" },
			}),
		);
		expect(missing).toBeUndefined();
		const found = await data.transaction((tx) =>
			machine.query({
				input: { tx: tx, value: "other" },
				query: "find",
				actor: { id: "bob" },
			}),
		);
		expect(found?.id).toBe("other");
		expect(
			await data.transaction((tx) =>
				machine.query({ input: { tx: tx, value: undefined }, query: "public", actor }),
			),
		).toBe(4);
		expect(Object.hasOwn(machine, "send")).toBe(false);
		expect(Object.hasOwn(machine, "graph")).toBe(false);
	});
	test("shared machine invocations keep actor access separate", async () => {
		const { data, machine } = await queryFixture();
		const [alice, bob] = await data.transaction((tx) =>
			Promise.all([
				machine.query({
					input: { tx: tx, value: { limit: 10 } },
					query: "list",
					actor: { id: "alice" },
				}),
				machine.query({
					input: { tx: tx, value: { limit: 10 } },
					query: "list",
					actor: { id: "bob" },
				}),
			]),
		);
		expect(alice.map((row) => row.reviewedBy)).toEqual(["alice", "alice"]);
		expect(bob.map((row) => row.reviewedBy)).toEqual(["bob"]);
	});
	test("authorization is fresh after entitlement changes", async () => {
		const { data, machine } = await queryFixture();
		await data.transaction((tx) =>
			tx.connection.run("UPDATE reader_access SET max_count = 10 WHERE user_id = ?", [
				"alice",
			]),
		);
		const found = await data.transaction((tx) =>
			machine.query({
				input: { tx: tx, value: "premium" },
				query: "find",
				actor: { id: "alice" },
			}),
		);
		expect(found?.count).toBe(5);
		await data.transaction((tx) =>
			tx.connection.run("DELETE FROM reader_access WHERE user_id = ?", ["alice"]),
		);
		await expect(
			data.transaction((tx) =>
				machine.query({
					input: { tx: tx, value: { limit: 10 } },
					query: "list",
					actor: { id: "alice" },
				}),
			),
		).rejects.toThrow("Read access denied");
	});
	test("invalid input is rejected before authorization and reading", async () => {
		const { data, machine } = await queryFixture();
		await expect(
			data.transaction((tx) =>
				machine.query({
					input: { tx: tx, value: { limit: 0 } },
					query: "list",
					actor: { id: "denied" },
				}),
			),
		).rejects.toMatchObject({ code: "INPUT" });
	});
	test("query failures propagate through the caller transaction", async () => {
		const { data, machine } = await queryFixture();
		await expect(
			data.transaction(async (tx) => {
				tx.connection.run("UPDATE requests SET count = 100 WHERE id = ?", ["request"]);
				await machine.query({
					input: { tx: tx, value: { limit: 1 } },
					query: "list",
					actor: { id: "denied" },
				});
			}),
		).rejects.toThrow("Read access denied");
		expect(data.get("request")?.count).toBe(0);
	});
	test("mixed machines skip all mutation hooks for a query", async () => {
		const data = setup();
		const machine = defineMachine({
			input: fixtureInput((_input: boolean) => {
				throw new Error("Mutation input used");
			}),
			name: "mixed",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch }) =>
				data.save({ input: { tx: tx, value: undefined }, id, row, from, to, patch }),
			scope: () => {
				throw new Error("Mutation scope used");
			},
			authorize: () => {
				throw new Error("Mutation authorization used");
			},
			guard: () => {
				throw new Error("Mutation guard used");
			},
			observe: () => {
				throw new Error("Mutation observation used");
			},
			invariants: { valid: () => false },
			events: { approve: { from: ["pending"], to: "approved" } },
			queries: {
				approve: {
					input: fixtureInput((id: string) => id),
					read: ({ input: { tx, value: input } }) =>
						tx.connection
							.query<Row, [string]>("SELECT * FROM requests WHERE id = ?")
							.get(input),
				},
			},
		});
		const row = await data.transaction((tx) =>
			machine.query({ input: { tx: tx, value: "request" }, query: "approve", actor }),
		);
		expect(row?.status).toBe("pending");
	});
	test("queries preserve borrowed input, access, result, and native transaction references", async () => {
		const data = setup();
		const input = { id: "request" };
		const access = { allowed: true };
		let result: Row[] = [];
		let nativeTx: Transaction | undefined;
		const machine = defineMachine({
			name: "references",
			queries: {
				find: {
					input: fixtureInput((value: typeof input) => value),
					authorize: ({
						input: { tx },
						actor,
					}: QueryAuthorizationContext<typeof input>) => {
						expect(tx === nativeTx).toBe(true);
						expect(actor).toBe(actorReference);
						return access;
					},
					read: (context: QueryContext<typeof input, typeof access>) => {
						expect(context.input.tx === nativeTx).toBe(true);
						expect(context.input.value).toBe(input);
						expect(context.access).toBe(access);
						result = context.input.tx.connection
							.query<Row, [string]>("SELECT * FROM requests WHERE id = ?")
							.all(context.input.value.id);
						return result;
					},
					ensures: {
						borrowed: (context) =>
							context.result === result &&
							context.input.value === input &&
							context.access === access &&
							!Object.hasOwn(context, "tx"),
					},
				},
			},
		});
		const actorReference = actor;
		const rows = await data.transaction((tx) => {
			nativeTx = tx;
			return machine.query({ input: { tx: tx, value: input }, query: "find", actor });
		});
		expect(rows).toBe(result);
	});
	test("query schemas support asynchronous Standard Schema transformations", async () => {
		const data = setup();
		const machine = defineMachine({
			name: "schema-query",
			queries: {
				find: {
					input: fixtureInput({
						"~standard": {
							version: 1,
							vendor: "query-test",
							types: undefined as unknown as {
								input: string;
								output: { id: string };
							},
							validate: async (value: unknown) =>
								typeof value === "string"
									? { value: { id: value } }
									: { issues: [{ message: "Invalid identity" }] },
						},
					}),
					read: ({ input: { tx, value: input } }: QueryContext<{ id: string }>) =>
						tx.connection
							.query<Row, [string]>("SELECT * FROM requests WHERE id = ?")
							.get(input.id),
				},
			},
		});
		expect(
			(
				await data.transaction((tx) =>
					machine.query({ input: { tx: tx, value: "request" }, query: "find", actor }),
				)
			)?.id,
		).toBe("request");
	});
	test.each([
		() => false,
		() => undefined,
		() => "yes",
		() => 1,
		() => Promise.resolve(true),
		() => Promise.reject(new Error("Async query predicate")),
	])("query result checks reject non-true values and promises %#", async (predicate) => {
		const data = setup();
		const machine = defineMachine({
			name: "invalid-query-check",
			queries: {
				find: {
					input: fixtureInput(undefined),
					read: ({ input: { tx } }: QueryContext) =>
						tx.connection
							.query<Row, [string]>("SELECT * FROM requests WHERE id = ?")
							.get("request"),
					ensures: { valid: predicate as unknown as () => boolean },
				},
			},
		});
		await expect(
			data.transaction((tx) =>
				machine.query({ input: { tx: tx, value: undefined }, query: "find", actor }),
			),
		).rejects.toMatchObject({
			code: "INVARIANT",
			machine: "invalid-query-check",
			query: "find",
			rule: "valid",
			phase: "after",
		});
	});
	test("thrown query checks preserve their cause and roll back", async () => {
		const data = setup();
		const cause = new Error("Bad read result");
		const machine = defineMachine({
			name: "throwing-query",
			queries: {
				find: {
					input: fixtureInput(undefined),
					read: ({ input: { tx } }: QueryContext) =>
						tx.connection
							.query<Row, [string]>("SELECT * FROM requests WHERE id = ?")
							.get("request"),
					ensures: {
						valid: () => {
							throw cause;
						},
					},
				},
			},
		});
		await expect(
			data.transaction(async (tx) => {
				tx.connection.run("UPDATE requests SET count = 9");
				await machine.query({ input: { tx: tx, value: undefined }, query: "find", actor });
			}),
		).rejects.toMatchObject({ code: "INVARIANT", query: "find", rule: "valid", cause });
		expect(data.get("request")?.count).toBe(0);
	});
	test("reader errors propagate without becoming result-check failures", async () => {
		const data = setup();
		const cause = new Error("Reader failed");
		const machine = defineMachine({
			name: "read-failure",
			queries: {
				find: {
					input: fixtureInput(undefined),
					read: (_context: QueryContext) => {
						throw cause;
					},
					ensures: {
						valid: () => {
							throw new Error("Check ran too soon");
						},
					},
				},
			},
		});
		await expect(
			data.transaction((tx) =>
				machine.query({ input: { tx: tx, value: undefined }, query: "find", actor }),
			),
		).rejects.toBe(cause);
	});
	test("query input parser methods retain their schema receiver", async () => {
		const data = setup();
		const schema = {
			prefix: "req",
			parse(value: string) {
				return this.prefix + value;
			},
		};
		const machine = defineMachine({
			name: "receiver",
			queries: {
				find: {
					input: fixtureInput(schema),
					read: ({ input: { tx, value: input } }: QueryContext<string>) =>
						tx.connection
							.query<Row, [string]>("SELECT * FROM requests WHERE id = ?")
							.get(input),
				},
			},
		});
		expect(
			(
				await data.transaction((tx) =>
					machine.query({ input: { tx: tx, value: "uest" }, query: "find", actor }),
				)
			)?.id,
		).toBe("request");
	});
	test("malformed query definitions fail before execution", () => {
		const unsafe = defineMachine as unknown as (definition: unknown) => unknown;
		for (const queries of [
			null,
			[],
			1,
			{ "": { input: fixtureInput(undefined), read: () => 1 } },
			{ list: null },
			{ list: {} },
			{ list: { input: fixtureInput(undefined), read: 1 } },
			{ list: { input: fixtureInput(undefined), read: () => 1, authorize: false } },
			{ list: { input: fixtureInput(undefined), read: () => 1, ensures: [] } },
			{ list: { input: fixtureInput(undefined), read: () => 1, ensures: null } },
			{ list: { input: fixtureInput(undefined), read: () => 1, ensures: { valid: true } } },
			{
				list: {
					input: fixtureInput(undefined),
					read: () => 1,
					ensures: { "": () => true },
				},
			},
			{ list: { input: {}, read: () => 1 } },
			{ list: { validateInput: 1, read: () => 1 } },
		])
			expect(() => unsafe({ name: "bad-query", queries })).toThrow(ContinuantError);
		for (const field of ["lock", "save", "create", "states", "audit", "observe", "clock"])
			expect(() =>
				unsafe({
					name: "bad-query",
					queries: { list: { input: fixtureInput(undefined), read: () => 1 } },
					[field]: () => {},
				}),
			).toThrow(ContinuantError);
	});
	test("unknown query names and invalid actors fail closed", async () => {
		const { data, machine } = await queryFixture();
		const unsafe = machine.query as unknown as (command: {
			input: { tx: Transaction; value: unknown };
			query: string;
			actor: unknown;
		}) => Promise<unknown>;
		await expect(
			data.transaction((tx) =>
				unsafe({ input: { tx: tx, value: undefined }, query: "unknown", actor }),
			),
		).rejects.toMatchObject({ code: "STATE" });
		for (const invalidActor of [undefined, { id: "" }, { id: 1 }])
			await expect(
				data.transaction((tx) =>
					unsafe({
						input: { tx: tx, value: undefined },
						query: "public",
						actor: invalidActor,
					}),
				),
			).rejects.toMatchObject({ code: "INPUT" });
	});
	test("query metadata survives later edits to definition objects", async () => {
		const data = setup();
		const ensures = { present: (context: { result: string }) => context.result === "request" };
		const read = {
			input: fixtureInput(undefined),
			read: (_context: QueryContext) => "request",
			ensures,
		};
		const machine = defineMachine({ name: "snapshot-query", queries: { find: read } });
		read.read = () => "wrong";
		ensures.present = () => false;
		expect(
			await data.transaction((tx) =>
				machine.query({ input: { tx: tx, value: undefined }, query: "find", actor }),
			),
		).toBe("request");
	});
});
