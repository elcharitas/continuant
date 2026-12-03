import { tooling } from "./tooling.js";

const { directory, compiler } = tooling();
const result = Bun.spawnSync(
	[
		"bun",
		compiler,
		"--noEmit",
		"--types",
		"bun",
		"--typeRoots",
		`${directory}/node_modules/@types`,
	],
	{ stdout: "inherit", stderr: "inherit" },
);
process.exit(result.exitCode);
