import { describe, it, expect } from "vitest";
import {
	parseBlockStateString,
	unwrapNbtCompound,
	internPaletteEntry,
	extractMergedPaletteAndChunks,
	type PaletteEntry,
} from "../nucleationHelpers";

describe("nucleationHelpers", () => {
	describe("parseBlockStateString", () => {
		it("parses plain block ids", () => {
			expect(parseBlockStateString("minecraft:stone")).toEqual({
				name: "minecraft:stone",
				properties: {},
			});
		});

		it("parses block states with properties and strips trailing SNBT", () => {
			expect(
				parseBlockStateString(
					'minecraft:repeater[delay=2,facing=south,powered=true]{CustomName:"test"}'
				)
			).toEqual({
				name: "minecraft:repeater",
				properties: { delay: "2", facing: "south", powered: "true" },
			});
		});
	});

	describe("unwrapNbtCompound", () => {
		it("unwraps Nucleation typed NBT JSON into plain JS values", () => {
			const typed = {
				front_text: {
					Compound: {
						color: { String: "black" },
						has_glowing_text: { Byte: 1 },
						messages: { List: [{ String: "line1" }, { String: "line2" }] },
					},
				},
			};
			expect(unwrapNbtCompound(typed)).toEqual({
				front_text: {
					color: "black",
					has_glowing_text: 1,
					messages: ["line1", "line2"],
				},
			});
		});
	});

	describe("internPaletteEntry", () => {
		it("deduplicates entries regardless of property insertion order", () => {
			const palette: PaletteEntry[] = [{ name: "minecraft:air", properties: {} }];
			const map = new Map<string, number>([["minecraft:air", 0]]);
			const id1 = internPaletteEntry(palette, map, "minecraft:repeater", {
				facing: "north",
				delay: "2",
			});
			const id2 = internPaletteEntry(palette, map, "minecraft:repeater", {
				delay: "2",
				facing: "north",
			});
			expect(id1).toBe(1);
			expect(id2).toBe(1);
			expect(palette).toHaveLength(2);
		});
	});

	describe("extractMergedPaletteAndChunks", () => {
		it("extracts chunks and single-pass neighbor aprons across chunk seams", () => {
			// 2 adjacent blocks across the x=15 / x=16 chunk seam
			const mockSchematic = {
				renderRegionsJson: () =>
					JSON.stringify([
						{
							name: "default",
							min: [15, 0, 0],
							size: [2, 1, 1],
							length: 2,
							contentBounds: { min: [15, 0, 0], max: [16, 0, 0] },
							palette: [{ name: "minecraft:air" }, { name: "minecraft:stone" }],
						},
					]),
				regionBlockIndices: () => new Uint32Array([1, 1]),
			};

			const { palette, chunks, aprons } = extractMergedPaletteAndChunks(
				mockSchematic as never,
				16,
				16,
				16
			);

			expect(palette).toHaveLength(2);
			expect(chunks).toHaveLength(2);
			expect(chunks[0]).toMatchObject({ chunk_x: 0, chunk_y: 0, chunk_z: 0 });
			expect(chunks[1]).toMatchObject({ chunk_x: 1, chunk_y: 0, chunk_z: 0 });
			// Chunk (0,0,0) gets block (16,0,0) in its apron, and chunk (1,0,0) gets (15,0,0)
			expect(Array.from(aprons.get("0,0,0") ?? [])).toEqual([16, 0, 0, 1]);
			expect(Array.from(aprons.get("1,0,0") ?? [])).toEqual([15, 0, 0, 1]);
		});
	});
});
