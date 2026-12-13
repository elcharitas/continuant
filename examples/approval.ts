import { defineMachine } from "continuant";

const rows = new Map<string, { id: string; status: "pending" | "approved" }>();
rows.set("42", { id: "42", status: "pending" });

const reviews = defineMachine({
	name: "review",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: ({ id }: { id: string }) => rows.get(id),
	save: ({ id, from, to }) => {
		if (rows.get(id)?.status !== from) return;
		const row = { id, status: to };
		rows.set(id, row);
		return row;
	},
	events: { approve: { from: ["pending"], to: "approved" } },
});

export const row = await reviews.send({
	id: "42",
	event: "approve",
	actor: { id: "reviewer" },
});
// row.status is inferred as "approved".
