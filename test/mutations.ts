import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

type Mutation = { name: string; file: string; before: string; after: string };
const mutations: Mutation[] = [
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
		before: "if (destination === undefined)",
		after: "if (false && destination === undefined)",
	},
	{
		name: "skip fresh idempotent source check",
		file: "machine.ts",
		before: "\t\t\tcheckSource(row, from, command.event, creation);",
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
		before: "rule.idempotency &&\n\t\t\trow !== undefined &&",
		after: "rule.idempotency &&\n\t\t\tfrom !== null &&",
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
		before: "return result as Result<Row, StateKey, To[E]>;",
		after: "void result;",
	},
	{
		name: "invoke recovered effects without reconciliation",
		file: "effects.ts",
		before: "claim.recovered ||",
		after: "false ||",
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
];

const root = resolve(dirname(import.meta.path), "..");
const check = join(root, ".check");
await mkdir(check, { recursive: true });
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
	for (const path of ["src", "test", "package.json", "tsconfig.json"]) {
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
	throw new Error("Mutation checks failed; see .check/mutation-results.json");
}
console.log(`Caught ${results.length}/${mutations.length} selected mutations`);
