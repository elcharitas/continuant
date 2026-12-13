import { defineMachine } from "continuant";

const rows = new Map<string, { id: string; ownerId: string; title: string }>();
rows.set("42", { id: "42", ownerId: "alice", title: "Example" });

const records = defineMachine({
	name: "records",
	queries: {
		find: {
			input: (value: { id: string }) => value.id,
			authorize: ({ input, actor }) => {
				const row = rows.get(input);
				if (!row || row.ownerId !== actor.id) throw new Error("Forbidden");
				return row;
			},
			read: ({ access }) => ({ id: access.id, title: access.title }),
		},
	},
});

export const record = await records.query({
	query: "find",
	actor: { id: "alice" },
	input: { id: "42" },
});
// record: { id: string; title: string }
