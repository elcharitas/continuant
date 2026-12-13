import { readFileSync } from "node:fs";
import { tooling } from "./tooling.js";

tooling();
const ts = await import("../.check/tooling/node_modules/typescript/lib/typescript.js");
const manifest = JSON.parse(readFileSync("package.json", "utf8"));
for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
	if (Object.keys(manifest[key] ?? {}).length)
		throw new Error(`Core must remain dependency-free: ${key}`);
}
if (Object.keys(manifest.exports).sort().join() !== ".,./effects")
	throw new Error("Unexpected entry points");
for await (const file of new Bun.Glob("{src,examples,skills}/**/*.ts").scan(".")) {
	const source = readFileSync(file, "utf8");
	const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	function visit(
		node: import("../.check/tooling/node_modules/typescript/lib/typescript.js").Node,
	) {
		if (
			file.startsWith("src/") &&
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier
		) {
			const module = node.moduleSpecifier.getText(tree).slice(1, -1);
			if (
				!module.startsWith("./") &&
				!module.startsWith("../") &&
				!module.startsWith("node:")
			)
				throw new Error(`Core external import: ${file}: ${module}`);
		}
		if (
			(file.startsWith("examples/") || file.startsWith("skills/")) &&
			ts.isCallExpression(node) &&
			/^(defineMachine|defineQuery|defineDurableEffect)$/.test(node.expression.getText(tree))
		) {
			const definition = node.arguments[0];
			if (
				definition &&
				ts.isObjectLiteralExpression(definition) &&
				definition.properties.some(ts.isSpreadAssignment)
			) {
				throw new Error(`Example definition must show fields explicitly: ${file}`);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(tree);
}
console.log("Package, static core imports, and example definitions checked");
