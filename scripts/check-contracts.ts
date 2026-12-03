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
const publicNames = {
	"src/index.ts": [
		"ContinuantError",
		"InvariantError",
		"QueryInvariantError",
		"absent",
		"defineMachine",
		"defineQuery",
	],
	"src/effects.ts": ["defineDurableEffect"],
};
const transpiler = new Bun.Transpiler({ loader: "ts" });
for (const [file, expected] of Object.entries(publicNames)) {
	const actual = transpiler.scan(readFileSync(file, "utf8")).exports.sort();
	if (actual.join() !== expected.sort().join())
		throw new Error(`Unexpected runtime API: ${file}: ${actual}`);
}
for await (const file of new Bun.Glob("{src,examples}/**/*.ts").scan(".")) {
	const source = readFileSync(file, "utf8");
	const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const constants = new Map<string, string>();
	function collect(
		node: import("../.check/tooling/node_modules/typescript/lib/typescript.js").Node,
	) {
		if (
			ts.isVariableDeclaration(node) &&
			node.initializer &&
			ts.isStringLiteral(node.initializer)
		)
			constants.set(node.name.getText(tree), node.initializer.text);
		ts.forEachChild(node, collect);
	}
	collect(tree);
	function visit(
		node: import("../.check/tooling/node_modules/typescript/lib/typescript.js").Node,
	) {
		if (
			file.startsWith("src/") &&
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier
		) {
			const module = node.moduleSpecifier.getText(tree).slice(1, -1);
			if (!module.startsWith("./"))
				throw new Error(`Core external import: ${file}: ${module}`);
		}
		if (
			file.startsWith("src/") &&
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword
		) {
			const argument = node.arguments[0];
			let module = argument && ts.isStringLiteral(argument) ? argument.text : undefined;
			if (!module && argument && ts.isIdentifier(argument)) {
				module = constants.get(argument.text);
			}
			if (!module || (!module.startsWith("./") && module !== "node:async_hooks"))
				throw new Error(`Core dynamic import: ${file}`);
		}
		if (
			file.startsWith("examples/") &&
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
console.log("Package, core imports, public API, and example definitions checked");
