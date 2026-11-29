import { describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import {
	integer,
	pgTable,
	primaryKey,
	text,
	timestamp,
	unique,
	uniqueIndex,
} from "drizzle-orm/pg-core";
import { ContinuantError, defineMachine, rowScope } from "../src/drizzle.js";

const tribes = pgTable("tribes", { id: text().primaryKey() });
const requests = pgTable("requests", {
	id: text().primaryKey(),
	tribeId: text("tribe_id").notNull(),
	status: text({ enum: ["pending", "approved", "rejected"] }).notNull(),
	reviewedBy: text("reviewed_by"),
	reviewedAt: timestamp("reviewed_at"),
	count: integer().notNull().default(0),
	nextCount: integer("next_count").generatedAlwaysAs(sql`count + 1`),
});
const admissions = pgTable("admissions", {
	requestId: text("request_id").primaryKey(),
	tribeId: text("tribe_id").notNull(),
});
const scope = rowScope({ table: tribes, key: tribes.id });
const actor = { id: "moderator" };

async function setup() {
	const client = new PGlite();
	const db = drizzle(client);
	await client.exec(`
		CREATE TABLE tribes (id text PRIMARY KEY);
		CREATE TABLE requests (
			id text PRIMARY KEY, tribe_id text NOT NULL,
			status text NOT NULL, reviewed_by text, reviewed_at timestamp,
			count integer NOT NULL DEFAULT 0,
			next_count integer GENERATED ALWAYS AS (count + 1) STORED
		);
		CREATE TABLE admissions (
			request_id text PRIMARY KEY, tribe_id text NOT NULL
		);
	`);
	await db.insert(tribes).values({ id: "tribe" });
	await db.insert(requests).values({ id: "request", tribeId: "tribe", status: "pending" });
	return { db, client };
}

const machine = defineMachine({
	name: "tribe.join_request",
	table: requests,
	key: requests.id,
	state: requests.status,
	states: ["pending", "approved", "rejected"],
	input: (input: { tribeId: string }) => input,
	scope: ({ tx, input }) => scope.lock(tx, input.tribeId),
	guard: ({ row, input }) => {
		if (row.tribeId !== input.tribeId) throw new Error("Wrong tribe");
	},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			patch: ({ actor, now, row }) => ({
				reviewedBy: actor.id,
				reviewedAt: now,
				count: row.count + 1,
			}),
			writeRelated: async ({ tx, row }) => {
				await tx.insert(admissions).values({ requestId: row.id, tribeId: row.tribeId });
			},
		},
		reject: { from: ["pending"], to: "rejected" },
	},
});

describe("Drizzle transactions without store configuration", () => {
	test("commits a transition and native related queries in the supplied transaction", async () => {
		const { db, client } = await setup();
		const row = await db.transaction((tx) =>
			machine.send(tx, {
				id: "request",
				event: "approve",
				actor,
				input: { tribeId: "tribe" },
			}),
		);
		expect(row.status).toBe("approved");
		expect(row.reviewedBy).toBe("moderator");
		expect(row.reviewedAt).toBeInstanceOf(Date);
		expect(row.count).toBe(1);
		expect(row.nextCount).toBe(2);
		expect(await db.select().from(admissions)).toEqual([
			{ requestId: "request", tribeId: "tribe" },
		]);
		await client.close();
	});

	test("a related-write failure rolls back the transition", async () => {
		const { db, client } = await setup();
		await db.insert(admissions).values({ requestId: "request", tribeId: "tribe" });
		await expect(
			db.transaction((tx) =>
				machine.send(tx, {
					id: "request",
					event: "approve",
					actor,
					input: { tribeId: "tribe" },
				}),
			),
		).rejects.toThrow();
		const [row] = await db.select().from(requests);
		expect(row?.status).toBe("pending");
		expect(row?.reviewedBy).toBeNull();
		expect(row?.count).toBe(0);
		await client.close();
	});

	test("later transaction failure rolls back lifecycle and related writes together", async () => {
		const { db, client } = await setup();
		await expect(
			db.transaction(async (tx) => {
				await machine.send(tx, {
					id: "request",
					event: "approve",
					actor,
					input: { tribeId: "tribe" },
				});
				throw new Error("Audit failed");
			}),
		).rejects.toThrow("Audit failed");
		expect((await db.select().from(requests))[0]?.status).toBe("pending");
		expect(await db.select().from(admissions)).toHaveLength(0);
		await client.close();
	});

	test("two conflicting decisions cannot both succeed", async () => {
		const { db, client } = await setup();
		const results = await Promise.allSettled([
			db.transaction((tx) =>
				machine.send(tx, {
					id: "request",
					event: "approve",
					actor,
					input: { tribeId: "tribe" },
				}),
			),
			db.transaction((tx) =>
				machine.send(tx, {
					id: "request",
					event: "reject",
					actor,
					input: { tribeId: "tribe" },
				}),
			),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect((await db.select().from(requests))[0]?.status).toBe("approved");
		expect(await db.select().from(admissions)).toHaveLength(1);
		await client.close();
	});

	test("native guards use the supplied transaction and abort before persistence", async () => {
		const { db, client } = await setup();
		const guarded = defineMachine({
			name: "guarded",
			table: requests,
			key: requests.id,
			state: requests.status,
			states: ["pending", "approved"],
			guard: async ({ tx, row }) => {
				const [blocked] = await tx
					.select({ id: admissions.requestId })
					.from(admissions)
					.where(
						and(eq(admissions.requestId, row.id), eq(admissions.tribeId, row.tribeId)),
					);
				if (blocked) throw new Error("Admission already exists");
			},
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await db.insert(admissions).values({ requestId: "request", tribeId: "tribe" });
		await expect(
			db.transaction((tx) => guarded.send(tx, { id: "request", event: "approve", actor })),
		).rejects.toThrow("Admission already exists");
		expect((await db.select().from(requests))[0]?.status).toBe("pending");
		await client.close();
	});

	test("scope locking requires the coordination row", async () => {
		const { db, client } = await setup();
		await expect(db.transaction((tx) => scope.lock(tx, "missing"))).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await client.close();
	});

	test("a database handle cannot replace a transaction", async () => {
		const { db, client } = await setup();
		const send = machine.send as (
			tx: unknown,
			command: {
				id: string;
				event: "approve";
				actor: typeof actor;
				input: { tribeId: string };
			},
		) => Promise<unknown>;
		await expect(
			send(db, { id: "request", event: "approve", actor, input: { tribeId: "tribe" } }),
		).rejects.toMatchObject({ code: "INPUT" });
		expect((await db.select().from(requests))[0]?.status).toBe("pending");
		await client.close();
	});

	test("state changes after loading cannot silently overwrite the current state", async () => {
		const { db, client } = await setup();
		const stale = defineMachine({
			name: "stale",
			table: requests,
			key: requests.id,
			state: requests.status,
			states: ["pending", "approved", "rejected"],
			guard: async ({ tx, row }) => {
				await tx
					.update(requests)
					.set({ status: "rejected" })
					.where(eq(requests.id, row.id));
			},
			events: { approve: { from: ["pending"], to: "approved" } },
		});
		await expect(
			db.transaction((tx) => stale.send(tx, { id: "request", event: "approve", actor })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await db.select().from(requests))[0]?.status).toBe("pending");
		await client.close();
	});
});

test("nonunique and foreign key columns are rejected at definition", () => {
	expect(() => rowScope({ table: requests, key: requests.tribeId })).toThrow(ContinuantError);
	expect(() => rowScope({ table: requests, key: tribes.id })).toThrow(ContinuantError);
});

test("table-level primary keys, unique constraints, and unique indexes work", () => {
	const primary = pgTable("primary_scope", { id: text().notNull() }, (table) => [
		primaryKey({ columns: [table.id] }),
	]);
	const constrained = pgTable("unique_scope", { id: text().notNull() }, (table) => [
		unique().on(table.id),
	]);
	const indexed = pgTable("indexed_scope", { id: text().notNull() }, (table) => [
		uniqueIndex("scope_key").on(table.id),
	]);
	expect(() => rowScope({ table: primary, key: primary.id })).not.toThrow();
	expect(() => rowScope({ table: constrained, key: constrained.id })).not.toThrow();
	expect(() => rowScope({ table: indexed, key: indexed.id })).not.toThrow();
});

test("patches cannot overwrite database-generated fields", async () => {
	const { db, client } = await setup();
	const generated = defineMachine({
		name: "generated",
		table: requests,
		key: requests.id,
		state: requests.status,
		states: ["pending", "approved"],
		events: {
			approve: {
				from: ["pending"],
				to: "approved",
				patch: () => ({ nextCount: 99 }),
			},
		},
	});
	await expect(
		db.transaction((tx) => generated.send(tx, { id: "request", event: "approve", actor })),
	).rejects.toMatchObject({ code: "PATCH" });
	const [row] = await db.select().from(requests);
	expect(row?.status).toBe("pending");
	expect(row?.nextCount).toBe(1);
	await client.close();
});
