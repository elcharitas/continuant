import { drizzle } from "drizzle-orm/pglite";
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { and, eq } from "drizzle-orm";
import { defineMachine, rowScope } from "../src/drizzle.js";

const groups = pgTable("groups", { id: text().primaryKey() });
export const requests = pgTable("requests", {
	id: text().primaryKey(),
	groupId: text().notNull(),
	status: text({ enum: ["pending", "approved", "rejected"] }).notNull(),
	reviewedBy: text(),
	reviewedAt: timestamp(),
	count: integer().notNull().default(0),
});
const scope = rowScope({ table: groups, key: groups.id });
const db = drizzle();
export const machine = defineMachine({
	name: "request",
	table: requests,
	key: requests.id,
	state: requests.status,
	states: ["pending", "approved", "rejected"],
	input: (input: { groupId: string }) => input,
	scope: ({ tx, input }) => scope.lock(tx, input.groupId),
	guard: ({ row, input }) => {
		if (row.groupId !== input.groupId) throw new Error("Wrong group");
	},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			patch: ({ row, actor, now }) => ({
				reviewedBy: actor.id,
				reviewedAt: now,
				count: row.count + 1,
			}),
			writeRelated: async ({ tx, row, input }) => {
				const [group] = await tx
					.select({ id: groups.id })
					.from(groups)
					.where(and(eq(groups.id, input.groupId), eq(groups.id, row.groupId)))
					.limit(1);
				const id: string | undefined = group?.id;
				void id;
			},
		},
		reject: { from: ["pending"], to: "rejected" },
	},
});
async function check() {
	await db.transaction(async (tx) => {
		const row = await machine.send(tx, {
			id: "one",
			event: "approve",
			actor: { id: "me" },
			input: { groupId: "g" },
		});
		const status: "approved" = row.status;
		const count: number = row.count;
		const reviewedAt: Date | null = row.reviewedAt;
		void status;
		void count;
		void reviewedAt;
		await machine.send(tx, {
			id: "one",
			// @ts-expect-error Unknown event.
			event: "other",
			actor: { id: "me" },
			input: { groupId: "g" },
		});
		await machine.send(tx, {
			// @ts-expect-error String ID required.
			id: 1,
			event: "approve",
			actor: { id: "me" },
			input: { groupId: "g" },
		});
		// @ts-expect-error Database is not a transaction.
		await machine.send(db, {
			id: "one",
			event: "approve",
			actor: { id: "me" },
			input: { groupId: "g" },
		});
	});
}
void check;

defineMachine({
	name: "protected",
	table: requests,
	key: requests.id,
	state: requests.status,
	states: ["pending", "approved"],
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			// @ts-expect-error Identity cannot be patched.
			patch: () => ({ id: "other" }),
		},
	},
});

defineMachine({
	name: "invalid",
	table: requests,
	key: requests.id,
	state: requests.status,
	states: ["pending", "approved"],
	events: {
		approve: {
			from: ["pending"],
			// @ts-expect-error Destination must be declared in states.
			to: "typo",
		},
	},
});
