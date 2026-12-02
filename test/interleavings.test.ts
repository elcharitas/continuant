import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { effectProtocol } from "../src/effect-protocol.js";
import { defineMachine } from "../src/index.js";
import { createDatabase, type Row } from "./database.js";
import { effectExecutor as defineDurableEffect, effectStorage } from "./effect-storage.js";
import { fixtureInput } from "./input-fixture.js";

function gate() {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

for (const winner of [0, 1] as const) {
	test(`conditional SQLite save rejects the stale worker, winner ${winner}`, async () => {
		const connection = new Database(":memory:");
		try {
			connection.exec(
				"CREATE TABLE requests (id TEXT PRIMARY KEY, status TEXT, reviewedBy TEXT, count INTEGER)",
			);
			connection.run("INSERT INTO requests VALUES ('request', 'pending', '', 0)");
			const loaded = [gate(), gate()] as const;
			const resume = [gate(), gate()] as const;
			let related = 0;
			// Autocommit exposes stale snapshots to the conditional writer.
			const machine = defineMachine({
				input: fixtureInput(undefined),
				name: "competing-decisions",
				key: "id",
				state: "status",
				states: ["pending", "approved", "rejected"],
				lock: async ({
					input: { tx },
					id,
				}: {
					input: { tx: { worker: 0 | 1 }; value: unknown };
					id: string;
				}) => {
					const row =
						connection
							.query<Row, [string]>("SELECT * FROM requests WHERE id = ?")
							.get(id) ?? undefined;
					loaded[tx.worker].release();
					await resume[tx.worker].promise;
					return row;
				},
				save: ({ id, from, to }) => {
					const saved =
						connection
							.query<Row, [string, string, string]>(
								"UPDATE requests SET status = ? WHERE id = ? AND status = ? RETURNING *",
							)
							.get(to, id, from) ?? undefined;
					if (saved) related++;
					return saved;
				},
				events: {
					approve: {
						from: ["pending"],
						to: "approved",
					},
					reject: {
						from: ["pending"],
						to: "rejected",
					},
				},
			});
			const attempts = (["approve", "reject"] as const).map((event, worker) =>
				machine
					.send({
						input: { tx: { worker: worker as 0 | 1 }, value: undefined },
						id: "request",
						event,
						actor: { id: "reviewer" },
					})
					.then(
						(row) => ({ status: "success" as const, row }),
						(error: unknown) => ({ status: "error" as const, error }),
					),
			);
			await Promise.all(loaded.map((entry) => entry.promise));
			resume[winner].release();
			const first = await attempts[winner];
			const loser = winner === 0 ? 1 : 0;
			resume[loser].release();
			const second = await attempts[loser];
			expect(first?.status).toBe("success");
			expect(second).toMatchObject({ status: "error", error: { code: "CONFLICT" } });
			expect(connection.query("SELECT status FROM requests").get()).toEqual({
				status: winner === 0 ? "approved" : "rejected",
			});
			expect(related).toBe(1);
		} finally {
			connection.close();
		}
	});
}

test("a queued duplicate sees completion after the first transaction commits", async () => {
	const data = createDatabase();
	await data.transaction((tx) =>
		tx.connection.exec("CREATE TABLE commands (key TEXT PRIMARY KEY, fingerprint TEXT)"),
	);
	const saving = gate();
	const resume = gate();
	let writes = 0;
	let locks = 0;
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "queued-duplicate",
		key: "id",
		state: "status",
		states: ["pending", "approved"],
		lock: ({
			input: { tx },
			id,
		}: {
			input: { tx: Parameters<typeof data.lock>[0]["tx"]; value: unknown };
			id: string;
		}) => {
			locks++;
			return data.lock({ input: { tx: tx, value: undefined }, id });
		},
		save: async ({ input: { tx }, id, row, from, to, idempotency }) => {
			writes++;
			const result = data.save({
				input: { tx: tx, value: undefined },
				id,
				row,
				from,
				to,
				patch: undefined,
			});
			if (!idempotency) throw new Error("Missing command identity");
			tx.connection.run("INSERT INTO commands VALUES (?, ?)", [
				idempotency.key,
				idempotency.fingerprint,
			]);
			saving.release();
			await resume.promise;
			return result;
		},
		events: {
			approve: {
				from: ["pending"],
				to: "approved",
				idempotency: {
					input: (input) => input.value,
					identify: ({ input: { tx }, id, key, fingerprint }) => {
						const row = data.lock({ input: { tx: tx, value: undefined }, id });
						if (!row) throw new Error("Missing row");
						const previous = tx.connection
							.query<{ fingerprint: string }, [string]>(
								"SELECT fingerprint FROM commands WHERE key = ?",
							)
							.get(key);
						return {
							key,
							fingerprint: previous?.fingerprint ?? fingerprint,
							attempt: previous ? 2 : 1,
							...(previous
								? {
										previous: {
											row: {
												...row,
												status: "approved" as const,
											},
										},
									}
								: {}),
						};
					},
					handle: ({ previous }) => previous.row,
				},
			},
		},
	});
	const command = {
		id: "request",
		event: "approve" as const,
		actor: { id: "reviewer" },
		idempotencyKey: "same-command",
	};
	const first = data.transaction((tx) =>
		machine.send({ ...command, input: { tx: tx, value: command.input } }),
	);
	await saving.promise;
	const duplicate = data.transaction((tx) =>
		machine.send({ ...command, input: { tx: tx, value: command.input } }),
	);
	expect(locks).toBe(1);
	resume.release();
	expect(await duplicate).toEqual(await first);
	expect(writes).toBe(1);
	expect(locks).toBe(2);
});

for (const oldResponseFirst of [true, false]) {
	test(`recovered effect fences a delayed provider response, old first ${oldResponseFirst}`, async () => {
		let now = 0;
		let credit = 0;
		let invocations = 0;
		let reconciliations = 0;
		const invoked = gate();
		const response = gate();
		const reconciling = gate();
		const reconciliation = gate();
		const store = effectStorage<{ credit: () => void }, { amount: number }, string>(
			async (apply, commit) => {
				let staged = credit;
				await apply({
					credit: () => {
						staged += 60;
					},
				});
				commit();
				credit = staged;
			},
		);
		const effect = defineDurableEffect({
			name: "payment",
			...store.storage,
			leaseMs: 10,
			maximumIdempotencyAgeMs: 100,
			clock: () => now,
			handle: async () => {
				invocations++;
				invoked.release();
				await response.promise;
				return { status: "succeeded", value: "receipt" };
			},
			reconcile: async () => {
				reconciliations++;
				reconciling.release();
				await reconciliation.promise;
				return { status: "succeeded", value: "receipt" };
			},
			handoff: ({ input: { tx } }) => tx.credit(),
			input: (value) => value,
		});
		await effect[effectProtocol].prepare({
			input: { tx: { credit: () => {} }, value: undefined },
			id: "operation",
			snapshot: { amount: 60 },
		});
		const first = effect[effectProtocol].run("operation");
		await invoked.promise;
		expect((await effect[effectProtocol].run("operation")).status).toBe("busy");
		now = 10;
		const recovered = effect[effectProtocol].run("operation");
		await reconciling.promise;
		if (oldResponseFirst) {
			response.release();
			expect((await first).status).toBe("superseded");
			expect(credit).toBe(0);
			reconciliation.release();
			expect((await recovered).status).toBe("settled");
		} else {
			reconciliation.release();
			expect((await recovered).status).toBe("settled");
			response.release();
			expect((await first).status).toBe("superseded");
		}
		expect(credit).toBe(60);
		expect(invocations).toBe(1);
		expect(reconciliations).toBe(1);
		expect((await effect[effectProtocol].run("operation")).status).toBe("settled");
		expect(credit).toBe(60);
	});
}

for (const reconciliationEndsAt of [99, 100, 101]) {
	test(`reconciliation finishing at age ${reconciliationEndsAt} respects retention`, async () => {
		let now = 1;
		let invocations = 0;
		let completions = 0;
		const store = effectStorage<undefined, undefined, string>(async (apply, commit) => {
			await apply(undefined);
			commit();
		});
		const effect = defineDurableEffect({
			name: "boundary",
			...store.storage,
			leaseMs: 10,
			maximumIdempotencyAgeMs: 100,
			clock: () => now,
			reconcile: () => {
				now = reconciliationEndsAt;
				return { status: "absent" };
			},
			handle: () => {
				invocations++;
				return { status: "succeeded", value: "receipt" };
			},
			handoff: () => {
				completions++;
			},
			input: (value) => value,
		});
		await effect[effectProtocol].prepare({
			input: { tx: undefined, value: undefined },
			id: "operation",
			snapshot: undefined,
		});
		const row = store.rows.get("operation");
		if (!row) throw new Error("Missing prepared operation");
		store.rows.set("operation", {
			...row,
			version: 1,
			attempt: 1,
			state: "uncertain",
			firstAttemptAt: 0,
		});
		expect((await effect[effectProtocol].run("operation")).status).toBe(
			reconciliationEndsAt < 100 ? "settled" : "uncertain",
		);
		expect(invocations).toBe(reconciliationEndsAt < 100 ? 1 : 0);
		expect(completions).toBe(invocations);
	});
}
