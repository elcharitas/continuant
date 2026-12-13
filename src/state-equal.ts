// Native runtime objects carry hidden state and compare by identity.
function data(value: object): boolean {
	for (
		let prototype = Object.getPrototypeOf(value);
		prototype && prototype !== Object.prototype && prototype !== Array.prototype;
		prototype = Object.getPrototypeOf(prototype)
	) {
		const owner = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
		if (
			typeof owner === "function" &&
			Function.prototype.toString.call(owner).includes("[native code]")
		)
			return false;
	}
	return true;
}

export function equalState(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	const parents: object[] = [];
	const peers: object[] = [];
	function equal(left: unknown, right: unknown): boolean {
		if (Object.is(left, right)) return true;
		if (
			left === null ||
			right === null ||
			typeof left !== "object" ||
			typeof right !== "object"
		)
			return false;
		const cycle = parents.indexOf(left);
		if (cycle !== -1) return peers[cycle] === right;
		if (
			peers.includes(right) ||
			Array.isArray(left) !== Array.isArray(right) ||
			!data(left) ||
			!data(right)
		)
			return false;
		const keys = Reflect.ownKeys(left);
		if (keys.length !== Reflect.ownKeys(right).length) return false;
		parents.push(left);
		peers.push(right);
		try {
			for (const key of keys) {
				const a = Object.getOwnPropertyDescriptor(left, key);
				const b = Object.getOwnPropertyDescriptor(right, key);
				if (!a || !b || "value" in a !== "value" in b) return false;
				if ("value" in a ? !equal(a.value, b.value) : a.get !== b.get || a.set !== b.set)
					return false;
			}
			return true;
		} finally {
			parents.pop();
			peers.pop();
		}
	}
	return equal(left, right);
}
