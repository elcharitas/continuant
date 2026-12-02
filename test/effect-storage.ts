import { effectProtocol } from "../src/effect-protocol.js";
import type {
	DurableEffect,
	EffectOperation,
	EffectOutcome,
	EffectRecord,
	EffectStorage,
} from "../src/effects.js";
import { defineDurableEffect } from "../src/effects.js";

// Tests stage business writes and commit them with the effect row.
export function effectStorage<Tx, Snapshot, Result>(
	transaction: (apply: (tx: Tx) => Promise<void>, commit: () => void) => Promise<void>,
) {
	type Row = EffectRecord<Snapshot, Result>;
	const rows = new Map<string, Row>();
	const stale = new Error("Stale effect write");
	const storage: EffectStorage<{ tx: Tx; value?: unknown }, Snapshot, Result> = {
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
						await apply?.({ input: { tx: tx, value: undefined } });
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

export function effectExecutor<Snapshot, Result, Tx>(
	definition: Parameters<typeof defineDurableEffect<Snapshot, Result, Tx>>[0] & {
		handoff?: (context: {
			input: { tx: Tx; value: unknown };
			operation: EffectOperation<Snapshot>;
			outcome: EffectOutcome<Result>;
		}) => void | Promise<void>;
	},
): DurableEffect<{ tx: Tx; value?: unknown }, Snapshot, Result> {
	const { handoff, ...configuration } = definition;
	const effect = defineDurableEffect(configuration);
	const protocol = effect[effectProtocol];
	return Object.freeze({
		name: effect.name,
		send: effect.send,
		[effectProtocol]: {
			...protocol,
			run: (id: string) =>
				protocol.run(
					id,
					handoff
						? async ({ input: { tx }, operation, outcome }) => {
								await handoff({
									input: { tx: tx, value: undefined },
									operation,
									outcome,
								});
							}
						: undefined,
				),
		},
	});
}
