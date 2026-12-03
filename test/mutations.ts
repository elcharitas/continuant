import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

type Mutation = { name: string; file: string; before: string; after: string };
const mutations: Mutation[] = [
	{
		name: "charge the wrong business amount",
		file: "../skills/continuant/examples/payment.ts",
		before: "snapshot: { orderId: row.id, amount: row.amount }",
		after: "snapshot: { orderId: row.id, amount: row.amount + 1 }",
	},
	{
		name: "ignore notification failure in ancestry",
		file: "lifecycle.ts",
		before: "for (const callback of frame.successes) await callback();\n\t\t} catch (error) {\n\t\t\tframe.failed = true;",
		after: "for (const callback of frame.successes) await callback();\n\t\t} catch (error) {\n\t\t\tframe.failed = false;",
	},
	{
		name: "let children bypass pending success hooks",
		file: "lifecycle.ts",
		before: "!parent.active && !parent.notifying",
		after: "!parent.active",
	},

	{
		name: "allow backward state edges",
		file: "machine.ts",
		before: "if ((sourceRank as number) > (rank(rule.to) as number))",
		after: "if (false)",
	},
	{
		name: "validate object results by reference",
		file: "machine.ts",
		before: "!equalState(Reflect.get(value, stateKey), to)",
		after: "!Object.is(Reflect.get(value, stateKey), to)",
	},
	{
		name: "treat undefined destinations as missing",
		file: "machine.ts",
		before: "if (!edges?.has(event))",
		after: "if (destination === undefined)",
	},

	{
		name: "ignore command input projection",
		file: "machine.ts",
		before: "rule.idempotency.input ? await rule.idempotency.input(input) : input",
		after: "input",
	},
	{
		name: "lose parsed lock input",
		file: "machine.ts",
		before: "lock({ input, id: command.id })",
		after: "lock({ input: undefined as Input, id: command.id })",
	},

	{
		name: "skip shared authorization",
		file: "machine.ts",
		before: "if (authorize) await authorize(context);",
		after: "if (false && authorize) await authorize(context);",
	},
	{ name: "do not await save", file: "machine.ts", before: ": await save({", after: ": save({" },
	{
		name: "accept disallowed transitions",
		file: "machine.ts",
		before: "if (!edges?.has(event))",
		after: "if (false && !edges?.has(event))",
	},
	{
		name: "skip fresh idempotent source check",
		file: "machine.ts",
		before: "\t\t\tcheckSource(row, fromRank, command.event, creation);",
		after: "\t\t\tvoid row;",
	},
	{
		name: "accept nonboolean invariants",
		file: "machine.ts",
		before: "if (result !== true)",
		after: "if (result === false)",
	},
	{
		name: "accept nonboolean query checks",
		file: "machine.ts",
		before: "if (checked !== true)",
		after: "if (checked === false)",
	},
	{
		name: "ignore hidden protected fields",
		file: "machine.ts",
		before: "Object.getOwnPropertyNames(patch)",
		after: "Object.keys(patch)",
	},
	{
		name: "accept incorrect result identity",
		file: "machine.ts",
		before: "!Object.is(Reflect.get(value, idKey), id)",
		after: "false",
	},
	{
		name: "accept a null state on a loaded replay row",
		file: "machine.ts",
		before: "rule.idempotency && row !== undefined && fromRank === undefined",
		after: "rule.idempotency && from !== null && fromRank === undefined",
	},
	{
		name: "ignore command fingerprint mismatch",
		file: "machine.ts",
		before: "identified.fingerprint !== identity.fingerprint",
		after: "false",
	},
	{
		name: "fall through after completed command handling",
		file: "machine.ts",
		before: "return result as unknown as Result<Row, StateKey, To[E]>;",
		after: "void result;",
	},
	{
		name: "invoke recovered effects without reconciliation",
		file: "effects.ts",
		before: "if (recovered ||",
		after: "if (false ||",
	},
	{
		name: "ignore retention after reconciliation",
		file: "effects.ts",
		before: "invocationAge >= retentionMs",
		after: "false",
	},
	{
		name: "report stale completion as settled",
		file: "effects.ts",
		before: "return accepted\n\t\t\t?",
		after: "return true\n\t\t\t?",
	},
	{
		name: "allow effect name and ID collisions",
		file: "effects.ts",
		before: 'name.replaceAll("%", "%25").replaceAll(":", "%3A")',
		after: "name",
	},
	{
		name: "allow effects inside a machine lifecycle",
		file: "effects.ts",
		before: "await requireEffectExecution();",
		after: "void 0;",
	},
	{
		name: "accept changed stored effect inputs",
		file: "effects.ts",
		before: "row.fingerprint !== (await identity(id, row.snapshot, row.route))",
		after: "false",
	},
	{
		name: "accept an omitted or unfinished handoff",
		file: "effects.ts",
		before: "if (apply && (calls !== 1 || !finished || failed))",
		after: "if (false)",
	},
	{
		name: "skip declarative effect preparation",
		file: "machine.ts",
		before: "await prepareEffects(rule, context);",
		after: "void 0;",
	},
	{
		name: "dispatch nested effects before the parent succeeds",
		file: "lifecycle.ts",
		before: "if (parent) parent.successes.push(...frame.successes);",
		after: "if (false && parent) parent.successes.push(...frame.successes);",
	},
	{
		name: "dispatch a late child after its parent failed",
		file: "lifecycle.ts",
		before: "if (parent.failed) return result;",
		after: "if (false) return result;",
	},
	{
		name: "skip event authorization",
		file: "machine.ts",
		before: "if (rule.authorize) await rule.authorize(context);",
		after: "void 0;",
	},
	{
		name: "skip shared guards",
		file: "machine.ts",
		before: "if (guard) await guard(context);",
		after: "void 0;",
	},
	{
		name: "skip event guards",
		file: "machine.ts",
		before: "if (rule.guard) await rule.guard(context);",
		after: "void 0;",
	},
	{
		name: "skip input parsing",
		file: "machine.ts",
		before: "(parse ? await parse(command.input) : command.input) as Input",
		after: "command.input as Input",
	},
	{
		name: "accept a mismatched locked identity",
		file: "machine.ts",
		before: "!Object.is(Reflect.get(row, idKey), command.id)",
		after: "false",
	},
	{
		name: "accept conditional writer conflicts",
		file: "machine.ts",
		before: "validateResult(updated, command.id, to);",
		after: "if (updated !== undefined) validateResult(updated, command.id, to);",
	},
	{
		name: "accept an incorrect saved destination",
		file: "machine.ts",
		before: "!equalState(Reflect.get(value, stateKey), to)",
		after: "false",
	},
	{
		name: "skip audit persistence",
		file: "machine.ts",
		before: "await audit({ input, entry });",
		after: "void entry;",
	},
	{
		name: "skip final invariants",
		file: "machine.ts",
		before: 'verify(invariants, after, command.event, "after");',
		after: "void after;",
	},
	{
		name: "skip transition postconditions",
		file: "machine.ts",
		before: "if (rule.checks.length > 0) {",
		after: "if (false) {",
	},
	{
		name: "run query reads before authorization finishes",
		file: "machine.ts",
		before: "context.access = await query.authorize(context)",
		after: "context.access = query.authorize(context)",
	},
	{
		name: "recreate missing effects on command replay",
		file: "machine.ts",
		before: "existingOnly: replay,",
		after: "existingOnly: false,",
	},
	{
		name: "skip effect input conflict detection",
		file: "effects.ts",
		before: "if (existing.fingerprint !== digest)",
		after: "if (false)",
	},
	{
		name: "accept invalid effect record states",
		file: "effects.ts",
		before: '!["prepared", "running", "uncertain", "settled"].includes(row.state)',
		after: "false",
	},
	{
		name: "accept inconsistent conditional effect writes",
		file: "effects.ts",
		before: "row.version !== expected.version",
		after: "false",
	},
	{
		name: "repeat settled provider operations",
		file: "effects.ts",
		before: 'if (current.state === "settled")',
		after: "if (false)",
	},
	{
		name: "steal a live effect lease",
		file: "effects.ts",
		before: 'if (current.state === "running" && (current.leaseUntil as number) > now)',
		after: "if (false)",
	},
	{
		name: "invoke after losing the claim",
		file: "effects.ts",
		before: 'if (!(await write(current, claim))) return { status: "superseded" } as const;',
		after: "await write(current, claim);",
	},
	{
		name: "reset the provider retention clock on recovery",
		file: "effects.ts",
		before: "firstAttemptAt: current.firstAttemptAt ?? now",
		after: "firstAttemptAt: now",
	},
	{
		name: "settle pending reconciliation as provider absence",
		file: "effects.ts",
		before: 'if (result.status === "pending") return undefined;',
		after: 'if (result.status === "pending") result = { status: "absent" };',
	},
	{
		name: "skip outcome handoff",
		file: "effects.ts",
		before: "operation && handoff",
		after: "false && operation && handoff",
	},
	{
		name: "accept malformed provider outcomes",
		file: "effects.ts",
		before: "if (!outcome(result))",
		after: "if (false)",
	},
	{
		name: "drop the active ancestor lifecycle check",
		file: "lifecycle.ts",
		before: "frame = frame.parent",
		after: "frame = undefined",
	},
	{
		name: "forget object field canonical ordering",
		file: "fingerprint.ts",
		before: "Object.getOwnPropertyNames(value).sort()",
		after: "Object.getOwnPropertyNames(value)",
	},
	{
		name: "conflate positive and negative zero",
		file: "fingerprint.ts",
		before: 'Object.is(value, -0) ? "-0" : String(value)',
		after: "String(value)",
	},
	{
		name: "conflate sparse array lengths",
		file: "fingerprint.ts",
		before: "array ? (value as unknown[]).length : null",
		after: "null",
	},
	{
		name: "conflate distinct reference targets",
		file: "fingerprint.ts",
		before: 'return ["reference", previous]',
		after: 'return ["reference", 0]',
	},
	{
		name: "accept fingerprint accessors",
		file: "fingerprint.ts",
		before: '!field?.enumerable || !("value" in field)',
		after: "!field?.enumerable",
	},
	{
		name: "reuse an operation across event bindings",
		file: "effects.ts",
		before: "...(route === undefined ? [] : [route])",
		after: "...[]",
	},
	{
		name: "skip the configured destination command",
		file: "machine.ts",
		before: "await result.machine.send(command as never);",
		after: "void command;",
	},
	{
		name: "dispatch through a different stored route",
		file: "effects.ts",
		before: "if (current.route !== route)",
		after: "if (false)",
	},
	{
		name: "skip direct input validation",
		file: "effects.ts",
		before: "const snapshot = await parse(command.input);",
		after: "const snapshot = command.input as unknown as Snapshot;",
	},
	{
		name: "accept a foreign machine binding",
		file: "machine.ts",
		before: "binding.effect.name !== effect || expected !== route",
		after: "binding.effect.name !== effect",
	},
	{
		name: "skip transactional effect validation",
		file: "effects.ts",
		before: "const snapshot = await parse(operationInput.snapshot);",
		after: "const snapshot = operationInput.snapshot as unknown as Snapshot;",
	},
	{
		name: "do not await direct validation",
		file: "effects.ts",
		before: "const snapshot = await parse(command.input);",
		after: "const snapshot = parse(command.input) as unknown as Snapshot;",
	},
];

const root = resolve(dirname(import.meta.path), "..");
const check = await mkdtemp(join(tmpdir(), "continuant-mutation-results-"));
const scratch = await mkdtemp(join(check, "mutations-"));
const results: { name: string; status: string; failures?: string[] }[] = [];
const transpiler = new Bun.Transpiler({ loader: "ts" });

async function run(bail = false) {
	const command = [Bun.which("bun") ?? "bun", "test"];
	if (bail) command.push("--bail");
	const process = Bun.spawn(command, {
		cwd: scratch,
		stdout: "pipe",
		stderr: "pipe",
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		process.kill();
	}, 15000);
	try {
		const [code, stdout, stderr] = await Promise.all([
			process.exited,
			new Response(process.stdout).text(),
			new Response(process.stderr).text(),
		]);
		return { code, timedOut, output: stdout + stderr };
	} finally {
		clearTimeout(timer);
	}
}

try {
	for (const path of ["src", "test", "examples", "skills", "package.json", "tsconfig.json"]) {
		await cp(join(root, path), join(scratch, path), { recursive: true });
	}
	const baseline = await run();
	if (baseline.code !== 0 || baseline.timedOut)
		throw new Error(`Clean mutation baseline failed:\n${baseline.output}`);
	console.log("Clean mutation baseline passed");
	for (const mutation of mutations) {
		const path = join(scratch, "src", mutation.file);
		const original = await readFile(path, "utf8");
		if (original.split(mutation.before).length !== 2) {
			throw new Error(`Mutation must match exactly once: ${mutation.name}`);
		}
		const changed = original.replace(mutation.before, mutation.after);
		// A syntax error does not demonstrate test sensitivity.
		transpiler.transformSync(changed);
		await writeFile(path, changed);
		try {
			const result = await run(true);
			const failures = result.output.split("\n").filter((line) => line.startsWith("(fail)"));
			const status = result.timedOut
				? "timeout"
				: result.code === 0
					? "survived"
					: failures.length
						? "caught"
						: "invalid";
			results.push({ name: mutation.name, status, failures });
			console.log(`${status}: ${mutation.name}`);
		} finally {
			await writeFile(path, original);
		}
	}
} finally {
	await writeFile(join(check, "mutation-results.json"), `${JSON.stringify(results, null, 2)}\n`);
	await rm(scratch, { recursive: true, force: true });
}
if (results.length !== mutations.length || results.some((result) => result.status !== "caught")) {
	throw new Error(`Mutation checks failed; see ${join(check, "mutation-results.json")}`);
}
console.log(`Caught ${results.length}/${mutations.length} selected mutations`);
