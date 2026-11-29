import { defineMachine } from "../src/index.js";
import { createMemoryStore } from "../src/memory.js";
import { defineDurableEffect } from "../src/effects.js";

const memory = createMemoryStore({
	key: "id",
	state: "status",
	rows: [{ id: "one", status: "pending", reviewedBy: "" }],
});
const machine = defineMachine({
	name: "request",
	table: memory.table,
	key: memory.table.id,
	state: memory.table.status,
	states: ["pending", "approved", "rejected"],
	store: memory.store,
	input: {
		parse: (value: { reviewer: string }) => {
			if (typeof value?.reviewer !== "string") throw new TypeError("Expected reviewer");
			return value;
		},
	},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			patch: ({ row, input, actor, tx }) => {
				const id: string = row.id;
				const reviewer: string = input.reviewer;
				const actorId: string = actor.id;
				const kind: "continuant.memory" = tx.kind;
				return { reviewedBy: reviewer || actorId || id || kind };
			},
		},
		reject: { from: ["pending"], to: "rejected" },
	},
});

async function types() {
	await memory.transaction(async (tx) => {
		const row = await machine.send(tx, {
			id: "one",
			event: "approve",
			actor: { id: "actor" },
			input: { reviewer: "reviewer" },
		});
		const id: string = row.id;
		const state: "approved" = row.status;
		void id;
		void state;
		await machine.send(tx, {
			id: "one",
			// @ts-expect-error Unknown event.
			event: "missing",
			actor: { id: "actor" },
			input: { reviewer: "reviewer" },
		});
		await machine.send(tx, {
			id: "one",
			event: "approve",
			actor: { id: "actor" },
			// @ts-expect-error Incorrect input.
			input: { reviewer: 2 },
		});
	});
}
void types;
void defineDurableEffect;

const custom = createMemoryStore({
	key: "reference",
	state: "phase",
	rows: [{ reference: 42, phase: "ready", amount: 3 }],
});
const phases = defineMachine({
	name: "custom",
	table: custom.table,
	key: custom.table.reference,
	state: custom.table.phase,
	states: ["ready", "done"],
	store: custom.store,
	events: { finish: { from: ["ready"], to: "done" } },
});
async function customTypes() {
	await custom.transaction(async (tx) => {
		const row = await phases.send(tx, { id: 42, event: "finish", actor: { id: "actor" } });
		const reference: number = row.reference;
		const amount: number = row.amount;
		const phase: "done" = row.phase;
		void reference;
		void amount;
		void phase;
		// @ts-expect-error Numeric identity required.
		await phases.send(tx, { id: "42", event: "finish", actor: { id: "actor" } });
	});
}
void customTypes;

// @ts-expect-error Graph state must belong to declared states.
phases.graph.next("missing", "finish");

defineMachine({
	name: "invalid",
	table: memory.table,
	key: memory.table.id,
	state: memory.table.status,
	states: ["pending", "approved"],
	store: memory.store,
	events: {
		approve: {
			from: ["pending"],
			// @ts-expect-error Destination is not a declared state.
			to: "typo",
		},
	},
});

defineMachine({
	name: "protected",
	table: memory.table,
	key: memory.table.id,
	state: memory.table.status,
	states: ["pending", "approved"],
	store: memory.store,
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			// @ts-expect-error Only the runtime may patch state.
			patch: () => ({ status: "approved" }),
		},
	},
});
