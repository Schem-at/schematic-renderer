/**
 * Plain-object deep merge used for renderer option defaults.
 * Preserves class instances, functions, arrays, and DOM nodes by reference.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function deepMerge<T extends Record<string, any> = Record<string, any>>(
	target: Record<string, any>,
	...sources: Array<Record<string, any> | undefined>
): T {
	for (const source of sources) {
		if (!source || typeof source !== "object") continue;
		for (const key of Object.keys(source)) {
			if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
			const srcVal = source[key];
			if (srcVal === undefined) continue;
			const tgtVal = target[key];
			if (isPlainObject(srcVal) && isPlainObject(tgtVal)) {
				target[key] = deepMerge({ ...tgtVal }, srcVal);
			} else if (isPlainObject(srcVal)) {
				target[key] = deepMerge({}, srcVal);
			} else {
				target[key] = srcVal;
			}
		}
	}
	return target as T;
}
