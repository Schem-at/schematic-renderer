import { describe, it, expect } from "vitest";
import { deepMerge } from "../deepMerge";

describe("deepMerge", () => {
	it("merges nested plain objects without mutating sources", () => {
		const defaults = { a: 1, nested: { x: true, y: 2 } };
		const overrides = { nested: { y: 99, z: "hi" } };
		const result = deepMerge({}, defaults, overrides);

		expect(result).toEqual({ a: 1, nested: { x: true, y: 99, z: "hi" } });
		expect(defaults.nested.y).toBe(2);
	});

	it("ignores undefined override fields", () => {
		const result = deepMerge({}, { a: 1, b: 2 }, { a: undefined, b: 3 });
		expect(result).toEqual({ a: 1, b: 3 });
	});

	it("preserves arrays, functions, and class instances by reference", () => {
		class Custom {
			value = 42;
		}
		const inst = new Custom();
		const fn = () => "ok";
		const arr = [1, 2, 3];
		const result = deepMerge<{ inst: Custom; fn: () => string; arr: number[] }>(
			{},
			{ inst: null, fn: null, arr: [] },
			{ inst, fn, arr }
		);
		expect(result.inst).toBe(inst);
		expect(result.fn).toBe(fn);
		expect(result.arr).toBe(arr);
	});

	it("guards against prototype pollution keys", () => {
		const malicious = JSON.parse('{"__proto__":{"polluted":true}}');
		const result = deepMerge({}, malicious);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect((result as Record<string, unknown>).polluted).toBeUndefined();
	});
});
