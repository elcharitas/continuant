import { expect, test } from "bun:test";
import { defineMachine, InvariantError, QueryInvariantError } from "../src/index.js";
import { createDatabase, type Transaction } from "./database.js";

for (const creation of [false, true]) {
	const writer = creation ? "create" : "save";
	const path = [
		"parse",
		"scope",
		"lock",
		"authorize",
		"event-authorize",
		"identify",
		"observe-before",
		"invariant-before",
		"guard",
		"event-guard",
		"patch",
		writer,
		"related",
		"entry",
		"audit",
		"observe-after",
		"invariant-after",
		"ensures",
	];
	for (const asynchronous of [false, true]) {
		for (const failure of path) {
			test(`${writer} stops at ${failure}, ${asynchronous ? "rejected promise" : "throw"}`, async () => {
				const data = createDatabase();
				await data.transaction((tx) => {
					tx.connection.exec("CREATE TABLE log (kind TEXT)");
				});
				const calls: string[] = [];
				const error = new Error(`Failure at ${failure}`);
				function touch(stage: string) {
					calls.push(stage);
					if (stage === failure) throw error;
				}
				function step<Value>(stage: string, work: () => Value): Value | Promise<Value> {
					if (asynchronous)
						return Promise.resolve().then(() => {
							touch(stage);
							return work();
						});
					touch(stage);
					return work();
				}
				let observations = 0;
				const machine = defineMachine({
					name: "fault-matrix",
					key: "id",
					state: "status",
					states: ["pending", "approved"],
					input: (input: { count: number }) => step("parse", () => input),
					scope: () => step("scope", () => {}),
					lock: ({ tx, id }: { tx: Transaction; id: string }) =>
						step("lock", () => data.lock({ tx, id })),
					authorize: () => step("authorize", () => {}),
					guard: () => step("guard", () => {}),
					save: async ({ tx, id, row, from, to, patch }) => {
						const saved = await step("save", () =>
							data.save({ tx, id, row, from, to, patch }),
						);
						await step("related", () => {
							tx.connection.run("INSERT INTO log VALUES ('related')");
						});
						return saved;
					},
					create: async ({ tx, id, to, input }) => {
						const saved = await step("create", () => {
							tx.connection.run("INSERT INTO requests VALUES (?, ?, '', ?)", [
								id,
								to,
								input.count,
							]);
							return data.lock({ tx, id });
						});
						await step("related", () => {
							tx.connection.run("INSERT INTO log VALUES ('related')");
						});
						return saved;
					},
					observe: ({ tx, id }) => {
						const phase = observations++ === 0 ? "before" : "after";
						return step(`observe-${phase}`, () => ({
							phase,
							count: data.lock({ tx, id })?.count ?? 0,
						}));
					},
					invariants: {
						valid: (facts) => {
							touch(`invariant-${facts.phase}`);
							return true;
						},
					},
					audit: ({ tx }: { tx: Transaction; entry: string }) =>
						step("audit", () => {
							tx.connection.run("INSERT INTO log VALUES ('audit')");
						}),
					events: {
						approve: {
							from: creation ? [null] : ["pending"],
							to: "approved",
							authorize: () => step("event-authorize", () => {}),
							guard: () => step("event-guard", () => {}),
							patch: ({ input }) => step("patch", () => ({ count: input.count })),
							ensures: {
								correct: () => {
									touch("ensures");
									return true;
								},
							},
							idempotency: {
								identify: ({ key, fingerprint }) =>
									step("identify", () => ({ key, fingerprint, attempt: 1 })),
							},
						},
					},
				});
				let rejected: unknown;
				try {
					await data.transaction((tx) =>
						machine.send({
							tx: tx,
							id: creation ? "new" : "request",
							event: "approve",
							actor: { id: "reviewer" },
							input: { count: 7 },
							idempotencyKey: "command",
							auditEntry: () => step("entry", () => "approved"),
						}),
					);
				} catch (caught) {
					rejected = caught;
				}
				expect(
					rejected === error ||
						(rejected instanceof InvariantError && rejected.cause === error),
				).toBe(true);
				expect(calls).toEqual(path.slice(0, path.indexOf(failure) + 1));
				expect(data.get("request")).toMatchObject({ status: "pending", count: 0 });
				expect(data.get("new")).toBeUndefined();
				await data.transaction((tx) => {
					expect(
						tx.connection
							.query<{ total: number }, []>("SELECT COUNT(*) AS total FROM log")
							.get()?.total,
					).toBe(0);
				});
			});
		}
	}
}

for (const asynchronous of [false, true]) {
	for (const failure of ["parse", "authorize", "read", "ensures"]) {
		test(`queries stop at ${failure}, ${asynchronous ? "rejected promise" : "throw"}`, async () => {
			const data = createDatabase();
			const calls: string[] = [];
			const error = new Error(`Query ${failure}`);
			function touch(stage: string) {
				calls.push(stage);
				if (stage === failure) throw error;
			}
			function step<Value>(stage: string, work: () => Value): Value | Promise<Value> {
				if (asynchronous)
					return Promise.resolve().then(() => {
						touch(stage);
						return work();
					});
				touch(stage);
				return work();
			}
			const query = defineMachine({
				name: "query-faults",
				queries: {
					find: {
						input: (input: string) => step("parse", () => input),
						authorize: ({ tx }: { tx: Transaction }) => step("authorize", () => tx),
						read: ({ tx }: { tx: Transaction }) =>
							step("read", () => {
								tx.connection.run("UPDATE requests SET count = 1");
								return 1;
							}),
						ensures: {
							valid: () => {
								touch("ensures");
								return true;
							},
						},
					},
				},
			});
			let rejected: unknown;
			try {
				await data.transaction((tx) =>
					query.query({ tx: tx, query: "find", actor: { id: "reader" }, input: "x" }),
				);
			} catch (caught) {
				rejected = caught;
			}
			expect(
				rejected === error ||
					(rejected instanceof QueryInvariantError && rejected.cause === error),
			).toBe(true);
			const path = ["parse", "authorize", "read", "ensures"];
			expect(calls).toEqual(path.slice(0, path.indexOf(failure) + 1));
			expect(data.get("request")?.count).toBe(0);
		});
	}
}
