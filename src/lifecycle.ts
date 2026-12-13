import { ContinuantError } from "./errors.js";

type Frame = {
	active: boolean;
	notifying: boolean;
	failed: boolean;
	parent: Frame | undefined;
	successes: (() => Promise<void>)[];
};
type Scope = {
	run<T>(value: Frame, work: () => T): T;
	getStore(): Frame | undefined;
};
type ScopeConstructor = new () => Scope;
let scope: Scope | undefined;
let loading: Promise<Scope | undefined> | undefined;

function executionScope() {
	if (scope) return Promise.resolve(scope);
	loading ??= (async () => {
		try {
			const moduleName = "node:async_hooks";
			const runtime = (await import(moduleName)) as { AsyncLocalStorage: ScopeConstructor };
			scope = new runtime.AsyncLocalStorage();
			return scope;
		} catch {
			return undefined;
		}
	})();
	return loading;
}

export async function machineLifecycle<T>(
	work: () => Promise<T>,
	success?: () => Promise<void>,
): Promise<T> {
	const context = await executionScope();
	if (!context) {
		const result = await work();
		await success?.();
		return result;
	}
	const frame: Frame = {
		active: true,
		notifying: false,
		failed: false,
		parent: context.getStore(),
		successes: [],
	};
	const result = await context.run(frame, async () => {
		try {
			return await work();
		} catch (error) {
			frame.failed = true;
			throw error;
		} finally {
			frame.active = false;
		}
	});
	if (success) frame.successes.push(success);
	let parent = frame.parent;
	while (parent && !parent.active && !parent.notifying) {
		if (parent.failed) return result;
		parent = parent.parent;
	}
	if (parent) parent.successes.push(...frame.successes);
	else {
		frame.notifying = true;
		try {
			for (const callback of frame.successes) await callback();
		} catch (error) {
			frame.failed = true;
			throw error;
		} finally {
			frame.notifying = false;
		}
	}
	return result;
}

export function requireEffectExecution() {
	function verify(context: Scope | undefined) {
		if (!context)
			throw new ContinuantError(
				"LIFECYCLE",
				"Effect execution requires async context support",
			);
		for (let frame = context.getStore(); frame; frame = frame.parent)
			if (frame.active)
				throw new ContinuantError(
					"LIFECYCLE",
					"Effects cannot run within a machine lifecycle",
				);
	}
	if (scope) return verify(scope);
	return executionScope().then(verify);
}
