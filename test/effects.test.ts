import { expect, test } from "bun:test";
import type { EffectJournal, EffectOperation, EffectOutcome } from "../src/effects.js";
import { defineDurableEffect } from "../src/effects.js";

type Snapshot = { amount: number };
type Result = { receipt: string };

function setup(name = "payment.confirm", id = "attempt") {
	let now = 1000;
	let operation: EffectOperation<Snapshot> | undefined;
	let token = "";
	let expiresAt = 0;
	let uncertain = false;
	let settled: EffectOutcome<Result> | undefined;
	let generation = 0;
	let credited = 0;
	let provider: Result | undefined;
	let lostResponse = false;
	let failCompletion = false;
	let absent = false;
	let reconcileDelay = 0;
	let decline = false;
	let heldResponse: Promise<void> | undefined;
	const journal: EffectJournal<{ credit: (amount: number) => void }, Snapshot, Result> = {
		prepare(_tx, input) {
			if (operation) {
				if (operation.id !== input.id || operation.fingerprint !== input.fingerprint)
					throw new Error("Operation conflict");
				return;
			}
			operation = { ...input, firstAttemptAt: now };
		},
		claim(id, time, leaseMs) {
			if (!operation || operation.id !== id) throw new Error("Missing operation");
			if (settled) return { status: "settled", outcome: settled };
			if (token && expiresAt > time) return { status: "busy" };
			const recovered = generation > 0 || uncertain;
			token = String(++generation);
			expiresAt = time + leaseMs;
			return { status: "claimed", operation, token, recovered };
		},
		uncertain(_id, current) {
			if (current !== token || settled) return false;
			uncertain = true;
			token = "";
			return true;
		},
		async settle(_id, current, outcome, complete) {
			if (current !== token || settled) return false;
			// Publish staged credit only after completion succeeds.
			let pendingCredit = credited;
			await complete({
				credit: (amount) => {
					pendingCredit += amount;
				},
			});
			credited = pendingCredit;
			settled = outcome;
			return true;
		},
	};
	const effect = defineDurableEffect({
		name,
		journal,
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		clock: () => now,
		invoke: async (current) => {
			if (decline) return { status: "failed", reason: "Declined" } as const;
			// Provider receipts survive response loss and worker retries.
			provider ??= { receipt: current.idempotencyKey };
			if (heldResponse) await heldResponse;
			if (lostResponse) throw new Error("Response lost after provider committed");
			return { status: "succeeded", value: provider } as const;
		},
		reconcile: () => {
			now += reconcileDelay;
			return provider && !absent
				? ({ status: "succeeded", value: provider } as const)
				: ({ status: "absent" } as const);
		},
		complete: ({ tx, operation: current, outcome }) => {
			if (outcome.status === "succeeded") tx.credit(current.snapshot.amount);
			if (failCompletion) throw new Error("Completion failed");
		},
	});
	return {
		effect,
		prepare: () =>
			effect.prepare(
				{ credit: () => {} },
				{ id, snapshot: { amount: 60 }, fingerprint: "authorization-1" },
			),
		get credited() {
			return credited;
		},
		get provider() {
			return provider;
		},
		advance: (time: number) => {
			now += time;
		},
		loseResponse: () => {
			lostResponse = true;
		},
		failCompletion: (fail: boolean) => {
			failCompletion = fail;
		},
		forgetProvider: () => {
			absent = true;
		},
		delayReconciliation: (time: number) => {
			reconcileDelay = time;
		},
		decline: () => {
			decline = true;
		},
		holdResponse: () => {
			let release: () => void = () => {};
			heldResponse = new Promise<void>((resolve) => {
				release = resolve;
			});
			return release;
		},
	};
}

test("effect replay returns the durable outcome without double credit", async () => {
	const state = setup();
	await state.prepare();
	expect((await state.effect.run("attempt")).status).toBe("settled");
	expect((await state.effect.run("attempt")).status).toBe("settled");
	expect(state.credited).toBe(60);
	expect(state.provider?.receipt).toBe("payment.confirm:attempt");
});

test("a lost response is reconciled from the provider receipt", async () => {
	const state = setup();
	await state.prepare();
	state.loseResponse();
	expect((await state.effect.run("attempt")).status).toBe("uncertain");
	expect(state.credited).toBe(0);
	expect((await state.effect.run("attempt")).status).toBe("settled");
	expect(state.credited).toBe(60);
});

test("completion failure is retryable and does not commit partial business state", async () => {
	const state = setup();
	await state.prepare();
	state.failCompletion(true);
	await expect(state.effect.run("attempt")).rejects.toThrow("Completion failed");
	expect(state.credited).toBe(0);
	expect((await state.effect.run("attempt")).status).toBe("busy");
	state.advance(101);
	state.failCompletion(false);
	expect((await state.effect.run("attempt")).status).toBe("settled");
	expect(state.credited).toBe(60);
});

test("an absent old operation stays uncertain beyond provider retention", async () => {
	const state = setup();
	await state.prepare();
	state.loseResponse();
	await state.effect.run("attempt");
	state.advance(1001);
	state.forgetProvider();
	expect((await state.effect.run("attempt")).status).toBe("uncertain");
	expect(state.credited).toBe(0);
});

test("a worker that loses its lease cannot complete a second time", async () => {
	const state = setup();
	await state.prepare();
	const release = state.holdResponse();
	const first = state.effect.run("attempt");
	await Promise.resolve();
	state.advance(101);
	expect((await state.effect.run("attempt")).status).toBe("settled");
	release();
	expect((await first).status).toBe("superseded");
	expect(state.credited).toBe(60);
});

test("a definitive failure settles without granting business credit", async () => {
	const state = setup();
	await state.prepare();
	state.decline();
	expect(await state.effect.run("attempt")).toEqual({
		status: "settled",
		outcome: { status: "failed", reason: "Declined" },
	});
	expect(state.credited).toBe(0);
	expect(await state.effect.run("attempt")).toMatchObject({
		status: "settled",
		outcome: { status: "failed" },
	});
});

test("reconciliation cannot recreate an operation after retention expires", async () => {
	const state = setup();
	await state.prepare();
	state.loseResponse();
	await state.effect.run("attempt");
	state.forgetProvider();
	state.delayReconciliation(1001);
	expect((await state.effect.run("attempt")).status).toBe("uncertain");
	expect(state.credited).toBe(0);
});

test("effect keys distinguish reserved characters in names and IDs", async () => {
	const pairs = [
		["a:b", "c"],
		["a", "b:c"],
		["a%3Ab", "c"],
		["a%", ":b"],
		["a", "%:b"],
		["a:b", "%c"],
	] as const;
	const keys: string[] = [];
	for (const [name, id] of pairs) {
		const state = setup(name, id);
		await state.prepare();
		expect((await state.effect.run(id)).status).toBe("settled");
		expect((await state.effect.run(id)).status).toBe("settled");
		expect(state.credited).toBe(60);
		keys.push(state.provider?.receipt ?? "");
	}
	expect(new Set(keys).size).toBe(pairs.length);
	expect(keys[0]).toBe("a%3Ab:c");
	expect(keys[1]).toBe("a:b:c");
});
