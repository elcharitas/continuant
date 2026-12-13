import { expect, test } from "bun:test";
import { fingerprint } from "../src/fingerprint.js";
import { defineMachine } from "../src/index.js";
import { createDatabase, type Row } from "./database.js";
import { fixtureInput } from "./input-fixture.js";

function at<T>(values: readonly T[], index: number): T {
	const value = values[index];
	if (value === undefined) throw new Error(`Missing generated value at ${index}`);
	return value;
}

function generator(seed: number) {
	let state = seed >>> 0;
	return (maximum: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % maximum;
	};
}

for (const seed of [1, 42, 0xdeadbeef, 0xffffffff]) {
	test(`generated transition graphs preserve their relation, seed ${seed}`, async () => {
		const random = generator(seed);
		for (let model = 0; model < 16; model++) {
			const data = createDatabase();
			const states = Array.from({ length: 2 + random(5) }, (_, index) => `s${index}`);
			const events = Array.from({ length: 2 + random(6) }, (_, index) => `e${index}`);
			const relation = states.map(() => events.map(() => random(3) !== 0));
			const destinations = events.map(() => random(states.length));
			const definitions: Record<string, { from: string[]; to: string }> = {};
			for (let event = 0; event < events.length; event++) {
				at(relation, 0)[event] = true;
				definitions[at(events, event)] = {
					from: states.filter(
						(_, source) =>
							source <= at(destinations, event) && at(at(relation, source), event),
					),
					to: at(states, at(destinations, event)),
				};
			}
			await data.transaction((tx) => {
				tx.connection.run("UPDATE requests SET status = ?", [at(states, 0)]);
			});
			let writes = 0;
			const machine = defineMachine({
				input: fixtureInput((input: { delta: number }) => {
					if (!Number.isSafeInteger(input.delta) || input.delta < 0)
						throw new Error("Invalid input");
					return input;
				}),
				name: `generated-${seed}-${model}`,
				key: "id",
				state: "status",
				states,
				lock: data.lock,
				authorize: ({ actor }) => {
					if (actor.id !== "allowed") throw new Error("Denied");
				},
				save: ({ input: { tx }, id, row, from, to }) => {
					writes++;
					return data.save({
						input: { tx: tx, value: undefined },
						id,
						row,
						from,
						to,
						patch: { count: row.count + 1 },
					});
				},
				events: definitions,
			});
			let source = 0;
			let committed = 0;
			for (let command = 0; command < 64; command++) {
				const event = random(events.length);
				const allowed = random(5) !== 0;
				const valid = random(7) !== 0;
				const expected =
					source <= at(destinations, event) &&
					at(at(relation, source), event) &&
					allowed &&
					valid;
				let result: Awaited<ReturnType<typeof machine.send>> | undefined;
				let failure: unknown;
				try {
					result = await data.transaction((tx) =>
						machine.send({
							input: { tx: tx, value: { delta: valid ? random(100) : -1 } },
							id: "request",
							event: at(events, event),
							actor: { id: allowed ? "allowed" : "denied" },
						}),
					);
				} catch (error) {
					failure = error;
				}
				expect(result !== undefined).toBe(expected);
				expect(failure !== undefined).toBe(!expected);
				if (expected) {
					source = at(destinations, event);
					committed++;
				}
				expect(data.get("request")).toMatchObject({
					status: at(states, source),
					count: committed,
				});
				expect(writes).toBe(committed);
			}
		}
	});

	test(`generated idempotent sequences agree with command history, seed ${seed}`, async () => {
		const random = generator(seed);
		const data = createDatabase();
		await data.transaction((tx) => {
			tx.connection.exec(
				"CREATE TABLE commands (key TEXT PRIMARY KEY, fingerprint TEXT, count INTEGER)",
			);
		});
		let writes = 0;
		const machine = defineMachine({
			input: fixtureInput((input: { delta: number }) => input),
			name: "generated-idempotency",
			key: "id",
			state: "status",
			states: ["pending"],
			lock: data.lock,
			save: ({ input: { tx }, id, row, from, to, patch, idempotency }) => {
				if (!idempotency) throw new Error("Missing command identity");
				const saved = data.save({
					input: { tx: tx, value: undefined },
					id,
					row,
					from,
					to,
					patch,
				});
				if (!saved) return undefined;
				tx.connection.run("INSERT INTO commands VALUES (?, ?, ?)", [
					idempotency.key,
					idempotency.fingerprint,
					saved.count,
				]);
				writes++;
				return saved;
			},
			events: {
				add: {
					from: ["pending"],
					to: "pending",
					patch: ({ input: { value: input }, row }) => ({
						count: row.count + input.delta,
					}),
					idempotency: {
						input: (input) => input.value,
						identify: ({ input: { tx }, id, key, fingerprint }) => {
							const previous = tx.connection
								.query<{ fingerprint: string; count: number }, [string]>(
									"SELECT fingerprint, count FROM commands WHERE key = ?",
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
													id,
													status: "pending" as const,
													reviewedBy: "",
													count: previous.count,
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
		const history = new Map<string, { delta: number; result: number }>();
		let count = 0;
		for (let step = 0; step < 256; step++) {
			const key = `key-${random(40)}`;
			const delta = random(6);
			const previous = history.get(key);
			const conflict = previous !== undefined && previous.delta !== delta;
			let result: Readonly<Row> | undefined;
			let failure: unknown;
			try {
				result = await data.transaction((tx) =>
					machine.send({
						input: { tx: tx, value: { delta } },
						id: "request",
						event: "add",
						actor: { id: "actor" },
						idempotencyKey: key,
					}),
				);
			} catch (error) {
				failure = error;
			}
			if (conflict) {
				expect(failure).toMatchObject({ code: "CONFLICT" });
				expect(result).toBeUndefined();
			} else {
				expect(failure).toBeUndefined();
				if (!previous) {
					count += delta;
					history.set(key, { delta, result: count });
				}
				expect(result?.count).toBe(previous?.result ?? count);
			}
			expect(data.get("request")?.count).toBe(count);
			expect(writes).toBe(history.size);
		}
	});
}

test("generated fingerprint records preserve ordering laws and reject changed data", async () => {
	const random = generator(0x12345678);
	for (let sample = 0; sample < 256; sample++) {
		const entries = Array.from(
			{ length: 1 + random(10) },
			(_, index) =>
				[
					`field-${index}`,
					{ number: random(1000), text: `value-${random(1000)}` },
				] as const,
		);
		const forward = Object.fromEntries(entries);
		const reverse = Object.fromEntries([...entries].reverse());
		expect(await fingerprint(forward)).toBe(await fingerprint(reverse));
		expect(await fingerprint(forward)).not.toBe(
			await fingerprint({ ...forward, extra: sample }),
		);
	}
});

test("a mismatched locked identity rejects before any transition callback", async () => {
	const calls: string[] = [];
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "locked-identity",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({
			input: { tx: _tx },
			id: _id,
		}: {
			input: { tx: object; value: unknown };
			id: string;
		}) => ({
			id: "other",
			status: "pending",
		}),
		authorize: () => {
			calls.push("authorize");
		},
		guard: () => {
			calls.push("guard");
		},
		save: ({ id, to }) => {
			calls.push("save");
			return { id, status: to };
		},
		onTransitionSuccess: () => {
			calls.push("success");
		},
		events: { finish: { from: ["pending"], to: "done" } },
	});
	await expect(
		machine.send({
			input: { tx: {}, value: undefined },
			id: "requested",
			event: "finish",
			actor: { id: "actor" },
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(calls).toEqual([]);
});

test("conditional writer conflicts reject without reporting transition success", async () => {
	let successes = 0;
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "writer-conflict",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({
			input: { tx: _tx },
			id,
		}: {
			input: { tx: object; value: unknown };
			id: string;
		}) => ({ id, status: "pending" }),
		save: () => undefined,
		onTransitionSuccess: () => {
			successes++;
		},
		events: { finish: { from: ["pending"], to: "done" } },
	});
	await expect(
		machine.send({
			input: { tx: {}, value: undefined },
			id: "one",
			event: "finish",
			actor: { id: "actor" },
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(successes).toBe(0);
});

test("fingerprints preserve which object a repeated reference targets", async () => {
	const left = { value: 1 };
	const right = { value: 1 };
	const first = { left, right, target: left };
	const second = { left, right, target: right };
	expect(await fingerprint(first)).not.toBe(await fingerprint(second));
	expect(await fingerprint(first)).toBe(await fingerprint({ target: left, right, left }));
	const firstCycle: { self?: unknown; parent?: unknown } = {};
	const secondCycle: { self?: unknown; parent?: unknown } = {};
	firstCycle.self = firstCycle;
	secondCycle.parent = firstCycle;
	expect(await fingerprint([firstCycle, secondCycle, secondCycle])).not.toBe(
		await fingerprint([firstCycle, secondCycle, firstCycle]),
	);
});
