import { expect, test } from "bun:test";
import { fingerprint } from "../src/fingerprint.js";
import { defineMachine, type IdempotencyContext } from "../src/index.js";
import { createDatabase, type Row, type Transaction } from "./database.js";
import { fixtureInput } from "./input-fixture.js";

const actor = { id: "reviewer" };
function setup(creation = false, handler = true, source: "pending" | "approved" = "pending") {
	const data = createDatabase();
	const calls: string[] = [];
	let deny = false;
	let fail = false;
	let retryAttempt = 1;
	let writerMetadata: IdempotencyContext | undefined;
	let identifiedMetadata: IdempotencyContext | undefined;
	const policy = {
		identify: async ({
			input: { tx, value: input },
			id,
			key,
			fingerprint: value,
		}: {
			input: { tx: Transaction; value: { count: number } };
			id: string;
			key: string;
			fingerprint: string;
		}) => {
			calls.push("identify");
			expect(input.count).toBeGreaterThanOrEqual(0);
			tx.connection.run(
				`INSERT INTO attempts VALUES (?, ?, ?, ?, 0, 0)
				 ON CONFLICT (id, key) DO UPDATE SET attempt = attempt + 1`,
				[id, key, value, retryAttempt],
			);
			const entry = tx.connection
				.query<
					{
						key: string;
						fingerprint: string;
						attempt: number;
						completed: number;
						count: number;
					},
					[string, string]
				>("SELECT * FROM attempts WHERE id = ? AND key = ?")
				.get(id, key);
			if (!entry) throw new Error("Missing execution");
			identifiedMetadata = {
				key: entry.key,
				fingerprint: entry.fingerprint,
				attempt: entry.attempt,
				isRetry: entry.attempt > 1,
			};
			return {
				key: entry.key,
				fingerprint: entry.fingerprint,
				attempt: entry.attempt,
				...(entry.completed
					? {
							previous: {
								row: {
									id,
									status: "approved" as const,
									reviewedBy: actor.id,
									count: entry.count,
								},
							},
						}
					: {}),
			};
		},
		...(handler
			? {
					handle: ({
						previous,
					}: {
						previous: { row: Readonly<Row & { status: "approved" }> };
					}) => {
						calls.push("handle");
						return previous.row;
					},
				}
			: {}),
		input: (input) => input.value,
	};
	function record(
		tx: Transaction,
		id: string,
		count: number,
		metadata: IdempotencyContext | undefined,
	) {
		if (!metadata) throw new Error("Missing metadata");
		writerMetadata = metadata;
		tx.connection.run("UPDATE attempts SET completed = 1, count = ? WHERE id = ? AND key = ?", [
			count,
			id,
			metadata.key,
		]);
	}
	const machine = defineMachine({
		input: fixtureInput((value: { count: number }) => {
			calls.push("parse");
			if (value.count < 0) throw new Error("Invalid count");
			return value;
		}),
		name: "idempotency",
		key: "id",
		state: "status",
		states: ["pending", "approved"],
		scope: () => {
			calls.push("scope");
		},
		lock: ({
			input: { tx },
			id,
		}: {
			input: { tx: Transaction; value: unknown };
			id: string;
		}) => {
			calls.push("lock");
			tx.connection.exec(
				"CREATE TABLE IF NOT EXISTS attempts (id TEXT, key TEXT, fingerprint TEXT, attempt INTEGER, completed INTEGER, count INTEGER, PRIMARY KEY (id, key))",
			);
			return data.lock({ input: { tx: tx, value: undefined }, id });
		},
		authorize: () => {
			calls.push("authorize");
			if (deny) throw new Error("Denied");
		},
		create: ({ input: { tx, value: input }, id, to, idempotency }) => {
			calls.push("create");
			tx.connection.run("INSERT INTO requests VALUES (?, ?, ?, ?)", [
				id,
				to,
				actor.id,
				input.count,
			]);
			record(tx, id, input.count, idempotency);
			calls.push("related");
			return data.lock({ input: { tx: tx, value: undefined }, id });
		},
		save: ({ input: { tx }, id, row, from, to, patch, idempotency }) => {
			calls.push("save");
			const result = data.save({
				input: { tx: tx, value: undefined },
				id,
				row,
				from,
				to,
				patch,
			});
			if (result) {
				record(tx, id, result.count, idempotency);
				calls.push("related");
			}
			return result;
		},
		observe: () => {
			calls.push("observe");
			return { valid: !fail };
		},
		audit: (_context: { input: { tx: Transaction; value: unknown }; entry: string }) => {
			calls.push("audit");
		},
		events: {
			approve: {
				from: creation ? [null] : [source],
				to: "approved",
				authorize: () => {
					calls.push("event-authorize");
				},
				guard: () => {
					calls.push("guard");
				},
				patch: ({ input: { value: input } }) => {
					calls.push("patch");
					return { count: input.count, reviewedBy: actor.id };
				},
				ensures: { valid: ({ after }) => after.valid },
				idempotency: policy,
			},
			ordinary: { from: ["pending"], to: "approved" },
		},
	});
	const command = {
		id: creation ? "new" : "request",
		event: "approve" as const,
		actor,
		input: { count: 5 },
		idempotencyKey: "command-1",
		auditEntry: () => {
			calls.push("entry");
			return "approved";
		},
	};
	return {
		data,
		calls,
		policy,
		machine,
		command,
		send: () =>
			data.transaction((tx) =>
				machine.send({ ...command, input: { tx: tx, value: command.input } }),
			),
		deny: () => {
			deny = true;
		},
		fail: () => {
			fail = true;
		},
		setAttempt: (attempt: number) => {
			retryAttempt = attempt;
		},
		get metadata() {
			return writerMetadata;
		},
		get identified() {
			return identifiedMetadata;
		},
	};
}

test("completed commands reuse authorization and skip transition writes", async () => {
	const state = setup();
	const first = await state.send();
	expect(state.metadata).toMatchObject({ key: "command-1", attempt: 1, isRetry: false });
	expect(state.metadata?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
	expect(state.calls).toEqual([
		"parse",
		"scope",
		"lock",
		"authorize",
		"event-authorize",
		"identify",
		"observe",
		"guard",
		"patch",
		"save",
		"related",
		"entry",
		"audit",
		"observe",
	]);
	state.calls.length = 0;
	const second = await state.send();
	expect(second).toEqual(first);
	expect(state.identified).toMatchObject({ attempt: 2, isRetry: true });
	expect(state.calls).toEqual([
		"parse",
		"scope",
		"lock",
		"authorize",
		"event-authorize",
		"identify",
		"handle",
	]);
	state.deny();
	state.calls.length = 0;
	await expect(state.send()).rejects.toThrow("Denied");
	expect(state.calls).toEqual(["parse", "scope", "lock", "authorize"]);
});

test("reused keys reject changed input or actor before handling", async () => {
	const state = setup();
	await state.send();
	for (const command of [
		{ ...state.command, input: { count: 6 } },
		{ ...state.command, actor: { id: "other" } },
	]) {
		state.calls.length = 0;
		await expect(
			state.data.transaction((tx) =>
				state.machine.send({ ...command, input: { tx: tx, value: command.input } }),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(state.calls).not.toContain("save");
		expect(state.calls).not.toContain("handle");
	}
});

test("creation retries return the prior row and cannot insert twice", async () => {
	const state = setup(true);
	const results = await Promise.all([state.send(), state.send()]);
	expect(results[0]).toEqual(results[1]);
	expect(state.calls.filter((call) => call === "create")).toHaveLength(1);
	expect(state.metadata).toMatchObject({ attempt: 1, isRetry: false });
});

test("failed final checks roll back result recording and attempts", async () => {
	const state = setup();
	state.fail();
	await expect(state.send()).rejects.toMatchObject({ code: "INVARIANT" });
	expect(state.data.get("request")?.status).toBe("pending");
	await state.data.transaction((tx) => {
		expect(
			tx.connection.query("SELECT name FROM sqlite_master WHERE name = 'attempts'").get(),
		).toBeNull();
	});
});

test("retry metadata reaches the original writer", async () => {
	const state = setup();
	state.setAttempt(3);
	await state.send();
	expect(state.metadata).toMatchObject({ attempt: 3, isRetry: true });
	expect(Object.isFrozen(state.metadata)).toBe(true);
});

test("missing handlers reject completed duplicates", async () => {
	const state = setup(false, false);
	await state.send();
	await expect(state.send()).rejects.toMatchObject({ code: "CONFLICT" });
});

test("a new key still follows source-state rules", async () => {
	const state = setup();
	await state.send();
	await expect(
		state.data.transaction((tx) =>
			state.machine.send({
				...state.command,
				idempotencyKey: "command-2",
				input: { tx: tx, value: state.command.input },
			}),
		),
	).rejects.toMatchObject({ code: "STATE" });
});

test("self-transition commands are distinguished by key", async () => {
	const state = setup(false, true, "approved");
	await state.data.transaction((tx) => {
		tx.connection.run("UPDATE requests SET status = 'approved'");
	});
	await state.send();
	await state.send();
	await state.data.transaction((tx) =>
		state.machine.send({
			...state.command,
			idempotencyKey: "command-2",
			input: { tx: tx, value: state.command.input },
		}),
	);
	expect(state.calls.filter((call) => call === "save")).toHaveLength(2);
});

test("definition snapshots retain original idempotency callbacks", async () => {
	const state = setup();
	state.policy.identify = () => {
		throw new Error("Replaced");
	};
	await state.send();
	expect(state.calls).toContain("save");
});

test("fingerprints ignore object key order and distinguish typed values", async () => {
	expect(await fingerprint({ a: 1, b: 2 })).toBe(await fingerprint({ b: 2, a: 1 }));
	const values = [
		undefined,
		null,
		"1",
		1,
		1n,
		-0,
		0,
		NaN,
		Infinity,
		-Infinity,
		[],
		[undefined],
		new Array(1),
		{},
		Object.create(null),
		new Date(0),
		"1970-01-01T00:00:00.000Z",
	];
	const hashes = await Promise.all(values.map(fingerprint));
	expect(new Set(hashes).size).toBe(values.length);
	const shared = {};
	expect(await fingerprint([shared, shared])).not.toBe(await fingerprint([{}, {}]));
	const cycle: { self?: unknown } = {};
	cycle.self = cycle;
	expect(await fingerprint(cycle)).toBe(await fingerprint(cycle));
});

test("unsupported fingerprint values fail before database callbacks", async () => {
	for (const value of [
		new Map(),
		new Set(),
		() => {},
		Symbol(),
		{
			get value() {
				throw new Error("Getter ran");
			},
		},
	]) {
		await expect(fingerprint(value)).rejects.toMatchObject({ code: "INPUT" });
	}
	const state = setup();
	const input = { count: 5, extra: () => {} };
	await expect(
		state.data.transaction((tx) =>
			state.machine.send({ ...state.command, input: { tx: tx, value: input } }),
		),
	).rejects.toMatchObject({ code: "INPUT" });
	expect(state.calls).toEqual(["parse"]);
});

function boundary() {
	type Value = { id: string; status: "pending" | "approved" };
	let identified: unknown;
	let hasIdentified = false;
	let returned: unknown;
	let failure: Error | undefined;
	let handlerFailure: Error | undefined;
	let calls = 0;
	const policy = {
		input: (input) => input.value,
		identify: ({ key, fingerprint }: { key: string; fingerprint: string }) => {
			if (failure) throw failure;
			return (
				hasIdentified
					? identified
					: {
							key,
							fingerprint,
							attempt: 1,
						}
			) as import("../src/index.js").IdentifiedExecution<Value & { status: "approved" }>;
		},
		handle: ({ previous }: { previous: { row: Readonly<Value & { status: "approved" }> } }) => {
			if (handlerFailure) throw handlerFailure;
			return (returned ?? previous.row) as Readonly<Value & { status: "approved" }>;
		},
	};
	let identity: { key: string; fingerprint: string } | undefined;
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "boundary",
		key: "id",
		state: "status",
		states: ["pending", "approved"],
		lock: ({
			input: { tx: _tx },
			id,
		}: {
			input: { tx: object; value: unknown };
			id: string;
		}): Value => ({ id, status: "pending" }),
		save: ({ row, to, idempotency }) => {
			calls++;
			identity = idempotency;
			return { ...row, status: to };
		},
		events: {
			approve: { from: ["pending"], to: "approved", idempotency: policy },
			ordinary: { from: ["pending"], to: "approved" },
		},
	});
	const command = { id: "x", event: "approve" as const, actor, idempotencyKey: "key" };
	return {
		machine,
		command,
		policy,
		send: () => machine.send({ ...command, input: { tx: {}, value: command.input } }),
		setIdentified: (value: unknown) => {
			identified = value;
			hasIdentified = true;
		},
		setResult: (value: unknown) => {
			returned = value;
		},
		setFailure: (value: Error) => {
			failure = value;
		},
		setHandlerFailure: (value: Error) => {
			handlerFailure = value;
		},
		get identity() {
			return identity;
		},
		get calls() {
			return calls;
		},
	};
}

test("invalid identification results cannot reach persistence", async () => {
	for (const invalid of [
		undefined,
		null,
		false,
		1,
		"invalid",
		{},
		{ attempt: 0 },
		{ attempt: -1 },
		{ attempt: 1.5 },
		{ attempt: Infinity },
		{ attempt: Number.MAX_SAFE_INTEGER + 1 },
	]) {
		const state = boundary();
		state.setIdentified(invalid);
		await expect(state.send()).rejects.toMatchObject({ code: "INPUT" });
		expect(state.calls).toBe(0);
	}
});

test("stored and handled rows must match entity and destination", async () => {
	for (const row of [
		null,
		false,
		{},
		{ id: "other", status: "approved" },
		{ id: "x", status: "pending" },
	]) {
		const state = boundary();
		await state.send();
		state.setIdentified({ ...state.identity, attempt: 2, previous: { row } });
		await expect(state.send()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(state.calls).toBe(1);
	}
	const state = boundary();
	await state.send();
	state.setIdentified({
		...state.identity,
		attempt: 2,
		previous: { row: { id: "x", status: "approved" } },
	});
	state.setResult({ id: "other", status: "approved" });
	await expect(state.send()).rejects.toMatchObject({ code: "CONFLICT" });
});

test("identity and handler failures propagate unchanged", async () => {
	const state = boundary();
	const error = new Error("Storage unavailable");
	state.setFailure(error);
	await expect(state.send()).rejects.toBe(error);
	expect(state.calls).toBe(0);
	const second = boundary();
	await second.send();
	second.setIdentified({
		...second.identity,
		attempt: 2,
		previous: { row: { id: "x", status: "approved" } },
	});
	second.policy.handle = () => {
		throw error;
	};
	// Compiled callbacks are snapshots; mutate their captured state.
	second.setHandlerFailure(error);
	await expect(second.send()).rejects.toBe(error);
});

test("keys are checked before parsing or locking", async () => {
	for (const key of [undefined, "", null, 1]) {
		const state = setup();
		await expect(
			state.data.transaction((tx) =>
				state.machine.send({
					...state.command,
					idempotencyKey: key,
					input: { tx: tx, value: undefined },
				} as never),
			),
		).rejects.toMatchObject({ code: "INPUT" });
		expect(state.calls).toEqual([]);
	}
	const state = boundary();
	await expect(
		state.machine.send({
			...state.command,
			event: "ordinary",
			input: { tx: {}, value: undefined },
		} as never),
	).rejects.toMatchObject({ code: "INPUT" });
	expect(state.calls).toBe(0);
});

test("fingerprints bind machine, event, and entity independently of key", async () => {
	const base = ["machine", "event", "entity", actor, { value: 1 }];
	const original = await fingerprint(base);
	for (const index of [0, 1, 2]) {
		const changed = [...base];
		changed[index] = "other";
		expect(await fingerprint(changed)).not.toBe(original);
	}
});

test("non-enumerable protected patches reject before either writer", async () => {
	for (const key of ["id", "status", "__proto__", "constructor", "prototype"]) {
		for (const creation of [false, true]) {
			const data = createDatabase();
			let writes = 0;
			const patch = Object.defineProperty({ count: 1 }, key, { value: "other" });
			const machine = defineMachine({
				input: fixtureInput(undefined),
				name: "protected",
				key: "id",
				state: "status",
				states: ["pending", "approved"],
				lock: data.lock,
				save: ({ row, to }) => {
					writes++;
					return { ...row, status: to };
				},
				create: ({ id, to }) => {
					writes++;
					return { id, status: to, count: 0, reviewedBy: "" };
				},
				events: {
					approve: {
						from: creation ? [null] : ["pending"],
						to: "approved",
						patch: () => patch,
					},
				},
			});
			await expect(
				data.transaction((tx) =>
					machine.send({
						input: { tx: tx, value: undefined },
						id: creation ? "new" : "request",
						event: "approve",
						actor,
					}),
				),
			).rejects.toMatchObject({ code: "PATCH" });
			expect(writes).toBe(0);
		}
	}
});

test("protected accessors reject without invoking their getter", async () => {
	const data = createDatabase();
	let getterCalls = 0;
	const patch = Object.defineProperty({ count: 1 }, "id", {
		get() {
			getterCalls++;
			throw new Error("Getter must not run");
		},
	});
	let writes = 0;
	const machine = defineMachine({
		input: fixtureInput(undefined),
		name: "accessor",
		key: "id",
		state: "status",
		states: ["pending", "approved"],
		lock: data.lock,
		save: ({ row, to }) => {
			writes++;
			return { ...row, status: to };
		},
		events: { approve: { from: ["pending"], to: "approved", patch: () => patch } },
	});
	await expect(
		data.transaction((tx) =>
			machine.send({
				input: { tx: tx, value: undefined },
				id: "request",
				event: "approve",
				actor,
			}),
		),
	).rejects.toMatchObject({ code: "PATCH" });
	expect(writes).toBe(0);
	expect(getterCalls).toBe(0);
});

test("existing null states reject before authorization or identification", async () => {
	for (const creation of [false, true]) {
		let authorization = 0;
		let identification = 0;
		let handling = 0;
		let writes = 0;
		const machine = defineMachine({
			input: fixtureInput(undefined),
			name: "nullable-state",
			key: "id",
			state: "status",
			states: ["pending", "approved"],
			lock: ({
				input: { tx: _tx },
				id,
			}: {
				input: { tx: object; value: unknown };
				id: string;
			}): { id: string; status: string | null } => ({
				id,
				status: null,
			}),
			authorize: () => {
				authorization++;
			},
			save: ({ row, to }) => {
				writes++;
				return { ...row, status: to };
			},
			create: ({ id, to }) => {
				writes++;
				return { id, status: to };
			},
			events: {
				approve: {
					from: creation ? [null] : ["pending"],
					to: "approved",
					idempotency: {
						input: (input) => input.value,
						identify: ({ id, key, fingerprint }) => {
							identification++;
							return {
								key,
								fingerprint,
								attempt: 2,
								previous: { row: { id, status: "approved" as const } },
							};
						},
						handle: ({ previous }) => {
							handling++;
							return previous.row;
						},
					},
				},
			},
		});
		await expect(
			machine.send({
				input: { tx: {}, value: undefined },
				id: "existing",
				event: "approve",
				actor,
				idempotencyKey: "completed-command",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect([authorization, identification, handling, writes]).toEqual([0, 0, 0, 0]);
	}
});
