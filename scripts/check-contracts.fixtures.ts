import { strict as assert } from "node:assert";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tooling } from "./tooling.js";

tooling();
const scratch = mkdtempSync(resolve(".check/contracts-"));
try {
	for (const path of ["src", "scripts", "examples", "package.json"])
		cpSync(path, `${scratch}/${path}`, { recursive: true });
	symlinkSync(resolve(".check"), `${scratch}/.check`, "dir");
	const manifest = readFileSync(`${scratch}/package.json`, "utf8");
	const cases = [
		[
			"package.json",
			JSON.stringify({ ...JSON.parse(manifest), dependencies: { forbidden: "1" } }),
			"dependency-free",
		],
		[
			"package.json",
			JSON.stringify({
				...JSON.parse(manifest),
				exports: { ...JSON.parse(manifest).exports, "./worker": "./worker.js" },
			}),
			"entry points",
		],
		["src/index.ts", "\nexport const unexpected = 1;", "runtime API"],
		["src/machine.ts", '\nimport type { Storage } from "orm";', "external import"],
		["src/machine.ts", '\nconst extension = () => import("orm");', "dynamic import"],
		["examples/approval.ts", "\ndefineMachine({ ...{} });", "fields explicitly"],
	];
	function check() {
		return Bun.spawnSync(["bun", "scripts/check-contracts.ts"], { cwd: scratch });
	}
	assert.equal(check().exitCode, 0);
	for (const [path, change, expected] of cases) {
		assert.ok(path && change && expected);
		const original = readFileSync(`${scratch}/${path}`, "utf8");
		writeFileSync(`${scratch}/${path}`, path === "package.json" ? change : original + change);
		try {
			const result = check();
			assert.notEqual(result.exitCode, 0, `Missed ${expected}`);
			assert.match(result.stderr.toString(), new RegExp(expected));
		} finally {
			writeFileSync(`${scratch}/${path}`, original);
		}
	}
	console.log(`Rejected ${cases.length} architecture violations`);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
