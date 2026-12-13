import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export function tooling() {
	const directory = resolve(".check/tooling");
	const compiler = resolve(directory, "node_modules/typescript/bin/tsc");
	const versions = { typescript: "5.9.3", "@types/bun": "1.4.5" };
	const ready = Object.entries(versions).every(([name, version]) => {
		const manifest = `${directory}/node_modules/${name}/package.json`;
		return (
			existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).version === version
		);
	});
	if (!ready) {
		mkdirSync(directory, { recursive: true });
		writeFileSync(`${directory}/package.json`, '{"private":true}');
		const installed = Bun.spawnSync(
			["bun", "add", "--cwd", directory, "--exact", "typescript@5.9.3", "@types/bun@1.4.5"],
			{ stdout: "inherit", stderr: "inherit" },
		);
		if (installed.exitCode) throw new Error("Typecheck tooling installation failed");
	}
	return { directory, compiler };
}
