import type { EffectRecord, EffectStorage } from "../src/effects.js";

// Tests stage business writes and commit them with the effect row.
export function effectStorage<Tx, Snapshot, Result>(
	transaction: (apply: (tx: Tx) => Promise<void>, commit: () => void) => Promise<void>,
) {
	type Row = EffectRecord<Snapshot, Result>;
	const rows = new Map<string, Row>();
	const stale = new Error("Stale effect write");
	const storage: EffectStorage<Tx, Snapshot, Result> = {
		load: ({ id }) => rows.get(id),
		create: ({ row }) => {
			if (rows.has(row.id)) return undefined;
			rows.set(row.id, row);
			return row;
		},
		save: async ({ id, version, row, apply }) => {
			const previous = rows.get(id);
			if (!previous || previous.version !== version) return undefined;
			try {
				await transaction(
					async (tx) => {
						await apply?.(tx);
					},
					() => {
						if (rows.get(id) !== previous) throw stale;
						rows.set(id, row);
					},
				);
			} catch (error) {
				if (error === stale) return undefined;
				throw error;
			}
			return row;
		},
	};
	return { rows, storage };
}
