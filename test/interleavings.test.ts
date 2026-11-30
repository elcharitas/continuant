import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { defineDurableEffect, type EffectJournal, type EffectOutcome } from "../src/effects.js";
import { defineMachine } from "../src/index.js";
import { createDatabase, type Row } from "./database.js";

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
				name: "competing-decisions",
				key: "id",
				state: "status",
				states: ["pending", "approved", "rejected"],
				lock: async (tx: { worker: 0 | 1 }, id: string) => {
					const row =
						connection
							.query<Row, [string]>("SELECT * FROM requests WHERE id = ?")
							.get(id) ?? undefined;
					loaded[tx.worker].release();
					await resume[tx.worker].promise;
					return row;
				},
				save: ({ id, from, to }) =>
					connection
						.query<Row, [string, string, string]>(
							"UPDATE requests SET status = ? WHERE id = ? AND status = ? RETURNING *",
						)
						.get(to, id, from) ?? undefined,
				events: {
					approve: {
						from: ["pending"],
						to: "approved",
						writeRelated: () => {
							related++;
						},
					},
					reject: {
						from: ["pending"],
						to: "rejected",
						writeRelated: () => {
							related++;
						},
					},
				},
			});
			const attempts = (["approve", "reject"] as const).map((event, worker) =>
				machine
					.send(
						{ worker: worker as 0 | 1 },
						{ id: "request", event, actor: { id: "reviewer" } },
					)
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
		name: "queued-duplicate",
		key: "id",
		state: "status",
		states: ["pending", "approved"],
		lock: (tx: Parameters<typeof data.lock>[0], id: string) => {
			locks++;
			return data.lock(tx, id);
		},
		save: async ({ tx, id, row, from, to, idempotency }) => {
			writes++;
			const result = data.save(tx, id, row, from, to, undefined);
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
					identify: ({ tx, id, key, fingerprint }) => {
						const row = data.lock(tx, id);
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
	const first = data.transaction((tx) => machine.send(tx, command));
	await saving.promise;
	const duplicate = data.transaction((tx) => machine.send(tx, command));
	expect(locks).toBe(1);
	resume.release();
	expect(await duplicate).toEqual(await first);
	expect(writes).toBe(1);
	expect(locks).toBe(2);
});

for (const oldResponseFirst of [true, false]) {
	test(`recovered effect fences a delayed provider response, old first ${oldResponseFirst}`, async () => {
		let now = 0;
		let token = 0;
		let settled: EffectOutcome<string> | undefined;
		let credit = 0;
		let invocations = 0;
		let reconciliations = 0;
		const invoked = gate();
		const response = gate();
		const reconciling = gate();
		const reconciliation = gate();
		const journal: EffectJournal<{ credit: () => void }, { amount: number }, string> = {
			prepare() {},
			claim(id, time) {
				if (settled) return { status: "settled", outcome: settled };
				if (token && time < 10) return { status: "busy" };
				const recovered = token > 0;
				return {
					status: "claimed",
					token: String(++token),
					recovered,
					operation: {
						id,
						snapshot: { amount: 60 },
						fingerprint: "payment",
						idempotencyKey: `payment:${id}`,
						firstAttemptAt: 0,
					},
				};
			},
			uncertain: (_id, current) => current === String(token) && !settled,
			async settle(_id, current, outcome, complete) {
				if (current !== String(token) || settled) return false;
				let staged = credit;
				await complete({
					credit: () => {
						staged += 60;
					},
				});
				if (current !== String(token) || settled) return false;
				credit = staged;
				settled = outcome;
				return true;
			},
		};
		const effect = defineDurableEffect({
			name: "payment",
			journal,
			leaseMs: 10,
			maximumIdempotencyAgeMs: 100,
			clock: () => now,
			invoke: async () => {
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
			complete: ({ tx }) => tx.credit(),
		});
		const first = effect.run("operation");
		await invoked.promise;
		expect((await effect.run("operation")).status).toBe("busy");
		now = 10;
		const recovered = effect.run("operation");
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
		expect((await effect.run("operation")).status).toBe("settled");
		expect(credit).toBe(60);
	});
}

for (const reconciliationEndsAt of [99, 100, 101]) {
	test(`reconciliation finishing at age ${reconciliationEndsAt} respects retention`, async () => {
		let now = 1;
		let invocations = 0;
		let completions = 0;
		const journal: EffectJournal<undefined, undefined, string> = {
			prepare() {},
			claim: (id) => ({
				status: "claimed",
				token: "current",
				recovered: true,
				operation: {
					id,
					snapshot: undefined,
					fingerprint: "fp",
					idempotencyKey: `boundary:${id}`,
					firstAttemptAt: 0,
				},
			}),
			uncertain: () => true,
			settle: async (_id, _token, _outcome, complete) => {
				await complete(undefined);
				return true;
			},
		};
		const effect = defineDurableEffect({
			name: "boundary",
			journal,
			leaseMs: 10,
			maximumIdempotencyAgeMs: 100,
			clock: () => now,
			reconcile: () => {
				now = reconciliationEndsAt;
				return { status: "absent" };
			},
			invoke: () => {
				invocations++;
				return { status: "succeeded", value: "receipt" };
			},
			complete: () => {
				completions++;
			},
		});
		expect((await effect.run("operation")).status).toBe(
			reconciliationEndsAt < 100 ? "settled" : "uncertain",
		);
		expect(invocations).toBe(reconciliationEndsAt < 100 ? 1 : 0);
		expect(completions).toBe(invocations);
	});
}
