import { ContinuantError } from "./errors.js";
import type { Store, Table, RowOf } from "./types.js";

export function rowScope<T extends Table, Tx, Id>(options: {
	readonly table: T;
	readonly key: unknown;
	readonly store: Pick<Store<RowOf<T>, Tx, Id, string>, "lock">;
}) {
	const store = options.store;
	return Object.freeze({
		async lock(tx: Tx, id: Id): Promise<void> {
			if (!(await store.lock(tx, id))) {
				throw new ContinuantError("NOT_FOUND", "Coordination scope not found");
			}
		},
	});
}
