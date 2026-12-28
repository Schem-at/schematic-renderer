import { Schematic, DefinitionRegion } from "../nucleationExports";

export interface PaletteEntry {
	name: string;
	properties: Record<string, string>;
}

export interface ChunkBlockData {
	chunk_x: number;
	chunk_y: number;
	chunk_z: number;
	blocks: Int32Array;
}

export interface MergedChunksResult {
	palette: PaletteEntry[];
	paletteMap: Map<string, number>;
	chunks: ChunkBlockData[];
	aprons: Map<string, Int32Array>;
}

export interface NormalizedBlockEntity {
	id: string;
	position: [number, number, number];
	nbt: Record<string, unknown>;
}

interface RenderRegionJson {
	name: string;
	min: [number, number, number];
	size: [number, number, number];
	length: number;
	contentBounds: { min: [number, number, number]; max: [number, number, number] } | null;
	palette: Array<{ name: string; properties?: Record<string, string> | Array<[string, string]> }>;
}

interface NucleationBlockJson {
	x: number;
	y: number;
	z: number;
	name: string;
	properties?: Record<string, string> | Array<[string, string]>;
}

interface ChunkBoundaryFaces {
	negX: number[];
	posX: number[];
	negY: number[];
	posY: number[];
	negZ: number[];
	posZ: number[];
}

export const AIR_BLOCKS = new Set(["minecraft:air", "minecraft:cave_air", "minecraft:void_air"]);
const REGION_BATCH_CELLS = 65536;

/**
 * Returns true if the error is a Diplomat `NucleationError.NotFound`.
 */
export function isNotFoundError(err: unknown): boolean {
	return err instanceof Error && err.message.includes("NotFound");
}

/**
 * Duck-typed check for a Nucleation `Schematic` instance.
 */
export function isSchematicInstance(obj: unknown): obj is Schematic {
	if (!obj || typeof obj !== "object") return false;
	const candidate = obj as Record<string, unknown>;
	return (
		(typeof Schematic === "function" && obj instanceof Schematic) ||
		(typeof candidate.dimensions === "function" &&
			typeof candidate.getBlockName === "function" &&
			typeof candidate.setBlock === "function") ||
		typeof candidate.renderRegionsJson === "function"
	);
}

/**
 * Normalize block properties from either `[key, value][]` pairs or a plain object.
 */
export function normalizeBlockProperties(raw: unknown): Record<string, string> {
	if (Array.isArray(raw)) {
		const out: Record<string, string> = {};
		for (const entry of raw) {
			if (Array.isArray(entry) && entry.length >= 2) {
				out[String(entry[0])] = String(entry[1]);
			}
		}
		return out;
	}
	if (raw && typeof raw === "object") {
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
			out[k] = String(v);
		}
		return out;
	}
	return {};
}

/**
 * Parse a Minecraft block state string (e.g. `minecraft:repeater[delay=2,facing=south,powered=true]`)
 * into a structured `{ name, properties }` palette entry. Strips any trailing SNBT `{...}`.
 */
export function parseBlockStateString(state: string): PaletteEntry {
	const trimmed = state.trim();
	const nbtIdx = trimmed.indexOf("{");
	const clean = nbtIdx >= 0 ? trimmed.slice(0, nbtIdx).trim() : trimmed;
	const bracketStart = clean.indexOf("[");
	if (bracketStart < 0) {
		return { name: clean, properties: {} };
	}
	const bracketEnd = clean.lastIndexOf("]");
	const name = clean.slice(0, bracketStart).trim();
	const propsStr = bracketEnd > bracketStart ? clean.slice(bracketStart + 1, bracketEnd) : "";
	const properties: Record<string, string> = {};
	if (propsStr.length > 0) {
		for (const part of propsStr.split(",")) {
			const eq = part.indexOf("=");
			if (eq > 0) {
				properties[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
			}
		}
	}
	return { name, properties };
}

/**
 * Unwrap a single Nucleation typed-NBT JSON node (`{"String": "..."}`, `{"Compound": {...}}`, etc.)
 * into plain JavaScript values expected by Cubane (sign text, chest contents, banners).
 */
export function unwrapNbtValue(v: unknown): unknown {
	if (v === null || v === undefined || typeof v !== "object") return v;
	if (Array.isArray(v)) return v.map(unwrapNbtValue);
	const entries = Object.entries(v as Record<string, unknown>);
	if (entries.length !== 1) {
		return Object.fromEntries(entries.map(([k, val]) => [k, unwrapNbtValue(val)]));
	}
	const [tag, val] = entries[0];
	switch (tag) {
		case "Byte":
		case "Short":
		case "Int":
		case "Long":
		case "Float":
		case "Double":
		case "String":
		case "Boolean":
			return val;
		case "List":
		case "ByteArray":
		case "IntArray":
		case "LongArray":
			return Array.isArray(val) ? val.map(unwrapNbtValue) : [];
		case "Compound":
			return val && typeof val === "object"
				? Object.fromEntries(
						Object.entries(val as Record<string, unknown>).map(([k, x]) => [k, unwrapNbtValue(x)])
					)
				: {};
		default:
			return Object.fromEntries(entries.map(([k, x]) => [k, unwrapNbtValue(x)]));
	}
}

/**
 * Unwrap a top-level NBT compound object into plain JS values.
 */
export function unwrapNbtCompound(nbt: unknown): Record<string, unknown> {
	if (!nbt || typeof nbt !== "object" || Array.isArray(nbt)) return {};
	const unwrapped = unwrapNbtValue(nbt);
	return unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)
		? (unwrapped as Record<string, unknown>)
		: {};
}

export function getDimensionsTuple(schematic: Schematic): [number, number, number] {
	const d = schematic.dimensions();
	return [d.x, d.y, d.z];
}

export function getTightDimensionsTuple(schematic: Schematic): [number, number, number] {
	const d = schematic.tightDimensions();
	return [d.x, d.y, d.z];
}

export function getTightBoundsMinTuple(schematic: Schematic): [number, number, number] | null {
	try {
		const min = schematic.tightBoundsMin();
		return [min.x, min.y, min.z];
	} catch (err) {
		if (isNotFoundError(err)) return null;
		throw err;
	}
}

export function getTightBoundsMaxTuple(schematic: Schematic): [number, number, number] | null {
	try {
		const max = schematic.tightBoundsMax();
		return [max.x, max.y, max.z];
	} catch (err) {
		if (isNotFoundError(err)) return null;
		throw err;
	}
}

export function getBlockNameSafe(
	schematic: Schematic,
	x: number,
	y: number,
	z: number
): string | undefined {
	try {
		return schematic.getBlockName(x, y, z);
	} catch (err) {
		if (isNotFoundError(err)) return undefined;
		throw err;
	}
}

export function getBlockStringSafe(schematic: Schematic, x: number, y: number, z: number): string {
	try {
		return schematic.getBlockString(x, y, z);
	} catch (err) {
		if (isNotFoundError(err)) return "";
		throw err;
	}
}

export function getBlockWithPropertiesSafe(
	schematic: Schematic,
	x: number,
	y: number,
	z: number
): PaletteEntry | undefined {
	try {
		const bs = schematic.getBlock(x, y, z);
		const name = bs.name();
		const propsRaw = bs.propertiesJson();
		const properties = propsRaw ? normalizeBlockProperties(JSON.parse(propsRaw)) : {};
		return { name, properties };
	} catch (err) {
		if (isNotFoundError(err)) return undefined;
		throw err;
	}
}

export function getBlockEntitySafe(
	schematic: Schematic,
	x: number,
	y: number,
	z: number
): NormalizedBlockEntity | undefined {
	try {
		const rawJson = schematic.getBlockEntityJson(x, y, z);
		if (!rawJson) return undefined;
		const e = JSON.parse(rawJson) as {
			id?: string;
			position?: [number, number, number];
			nbt?: Record<string, unknown> | null;
		};
		return {
			id: e.id ?? "",
			position: (Array.isArray(e.position) && e.position.length === 3 ? e.position : [x, y, z]) as [
				number,
				number,
				number,
			],
			nbt: unwrapNbtCompound(e.nbt),
		};
	} catch (err) {
		if (isNotFoundError(err)) return undefined;
		throw err;
	}
}

export function getAllBlockEntities(schematic: Schematic): NormalizedBlockEntity[] {
	const rawJson = schematic.getAllBlockEntitiesJson();
	if (!rawJson) return [];
	const items = JSON.parse(rawJson) as Array<{
		id?: string;
		position?: [number, number, number];
		nbt?: Record<string, unknown> | null;
	}>;
	return items
		.filter((e) => Array.isArray(e.position) && e.position.length === 3)
		.map((e) => ({
			id: e.id ?? "",
			position: e.position as [number, number, number],
			nbt: unwrapNbtCompound(e.nbt),
		}));
}

export function paletteKey(name: string, props: Record<string, string>): string {
	const keys = Object.keys(props);
	if (keys.length === 0) return name;
	keys.sort();
	return `${name}\u0000${keys.map((k) => `${k}=${props[k]}`).join("\u0001")}`;
}

export function internPaletteEntry(
	palette: PaletteEntry[],
	paletteMap: Map<string, number>,
	name: string,
	properties: Record<string, string>
): number {
	const key = paletteKey(name, properties);
	let idx = paletteMap.get(key);
	if (idx === undefined) {
		idx = palette.length;
		paletteMap.set(key, idx);
		palette.push({ name, properties });
	}
	return idx;
}

function createEmptyFaces(): ChunkBoundaryFaces {
	return { negX: [], posX: [], negY: [], posY: [], negZ: [], posZ: [] };
}

function assembleAprons(
	chunkList: Array<{ cx: number; cy: number; cz: number }>,
	facesByKey: Map<string, ChunkBoundaryFaces>
): Map<string, Int32Array> {
	const aprons = new Map<string, Int32Array>();
	for (const { cx, cy, cz } of chunkList) {
		const parts: number[][] = [];
		const pushIf = (k: string, pick: (f: ChunkBoundaryFaces) => number[]) => {
			const f = facesByKey.get(k);
			if (f) {
				const arr = pick(f);
				if (arr.length > 0) parts.push(arr);
			}
		};
		pushIf(`${cx + 1},${cy},${cz}`, (f) => f.negX);
		pushIf(`${cx - 1},${cy},${cz}`, (f) => f.posX);
		pushIf(`${cx},${cy + 1},${cz}`, (f) => f.negY);
		pushIf(`${cx},${cy - 1},${cz}`, (f) => f.posY);
		pushIf(`${cx},${cy},${cz + 1}`, (f) => f.negZ);
		pushIf(`${cx},${cy},${cz - 1}`, (f) => f.posZ);

		let total = 0;
		for (const p of parts) total += p.length;
		if (total === 0) continue;

		const apron = new Int32Array(total);
		let offset = 0;
		for (const p of parts) {
			apron.set(p, offset);
			offset += p.length;
		}
		aprons.set(`${cx},${cy},${cz}`, apron);
	}
	return aprons;
}

/**
 * Stream all regions from a Nucleation `Schematic` using the packed `renderRegionsJson()` +
 * `regionBlockIndices()` bridge, merging multi-region palettes with proper precedence
 * (default region wins, then lexically earlier named regions) and binning non-air blocks
 * into `bottom_up`-sorted chunks of flat `Int32Array([x, y, z, paletteIndex, ...])`.
 *
 * Boundary planes for cross-chunk face culling (`aprons`) are captured in the same single pass,
 * eliminating a second full scan of the schematic.
 */
export function extractMergedPaletteAndChunks(
	schematic: Schematic,
	chunkWidth = 16,
	chunkHeight = 16,
	chunkLength = 16
): MergedChunksResult {
	const palette: PaletteEntry[] = [{ name: "minecraft:air", properties: {} }];
	const paletteMap = new Map<string, number>([[paletteKey("minecraft:air", {}), 0]]);

	if (typeof schematic.renderRegionsJson !== "function") {
		return { palette, paletteMap, chunks: [], aprons: new Map() };
	}

	const regions = JSON.parse(schematic.renderRegionsJson()) as RenderRegionJson[];
	if (!Array.isArray(regions) || regions.length === 0) {
		return { palette, paletteMap, chunks: [], aprons: new Map() };
	}

	const chunkBuckets = new Map<
		string,
		{ cx: number; cy: number; cz: number; data: number[]; faces: ChunkBoundaryFaces }
	>();

	const recordBlock = (x: number, y: number, z: number, globalId: number) => {
		const cx = Math.floor(x / chunkWidth);
		const cy = Math.floor(y / chunkHeight);
		const cz = Math.floor(z / chunkLength);
		const key = `${cx},${cy},${cz}`;
		let bucket = chunkBuckets.get(key);
		if (!bucket) {
			bucket = { cx, cy, cz, data: [], faces: createEmptyFaces() };
			chunkBuckets.set(key, bucket);
		}
		bucket.data.push(x, y, z, globalId);

		const lx = x - cx * chunkWidth;
		const ly = y - cy * chunkHeight;
		const lz = z - cz * chunkLength;
		if (lx === 0) bucket.faces.negX.push(x, y, z, globalId);
		if (lx === chunkWidth - 1) bucket.faces.posX.push(x, y, z, globalId);
		if (ly === 0) bucket.faces.negY.push(x, y, z, globalId);
		if (ly === chunkHeight - 1) bucket.faces.posY.push(x, y, z, globalId);
		if (lz === 0) bucket.faces.negZ.push(x, y, z, globalId);
		if (lz === chunkLength - 1) bucket.faces.posZ.push(x, y, z, globalId);
	};

	if (regions.length === 1) {
		const region = regions[0];
		const content = region.contentBounds;
		if (!content || region.length <= 0) {
			return { palette, paletteMap, chunks: [], aprons: new Map() };
		}

		const remap = new Int32Array(region.palette.length);
		for (let i = 0; i < region.palette.length; i++) {
			const entry = region.palette[i];
			if (AIR_BLOCKS.has(entry.name)) {
				remap[i] = 0;
			} else {
				const props = normalizeBlockProperties(entry.properties);
				remap[i] = internPaletteEntry(palette, paletteMap, entry.name, props);
			}
		}

		const [width, , length] = region.size;
		const layerSize = width * length;

		for (let start = 0; start < region.length; start += REGION_BATCH_CELLS) {
			const count = Math.min(REGION_BATCH_CELLS, region.length - start);
			const indices = schematic.regionBlockIndices(region.name, start, count);
			for (let j = 0; j < indices.length; j++) {
				const globalId = remap[indices[j]];
				if (globalId === 0) continue;

				const i = start + j;
				const yOff = Math.floor(i / layerSize);
				const rem = i - yOff * layerSize;
				const zOff = Math.floor(rem / width);
				const xOff = rem - zOff * width;

				const x = region.min[0] + xOff;
				const y = region.min[1] + yOff;
				const z = region.min[2] + zOff;

				if (
					x < content.min[0] ||
					y < content.min[1] ||
					z < content.min[2] ||
					x > content.max[0] ||
					y > content.max[1] ||
					z > content.max[2]
				) {
					continue;
				}

				recordBlock(x, y, z, globalId);
			}
		}
	} else {
		// Multi-region path: walk from lowest precedence (last) to highest (first, default region).
		const merged = new Map<string, [number, number, number, number]>();
		for (let rIdx = regions.length - 1; rIdx >= 0; rIdx--) {
			const region = regions[rIdx];
			const content = region.contentBounds;
			if (!content || region.length <= 0) continue;

			const remap = new Int32Array(region.palette.length);
			for (let i = 0; i < region.palette.length; i++) {
				const entry = region.palette[i];
				if (AIR_BLOCKS.has(entry.name)) {
					remap[i] = 0;
				} else {
					const props = normalizeBlockProperties(entry.properties);
					remap[i] = internPaletteEntry(palette, paletteMap, entry.name, props);
				}
			}

			const [width, , length] = region.size;
			const layerSize = width * length;
			const mayOverwrite = merged.size > 0;

			for (let start = 0; start < region.length; start += REGION_BATCH_CELLS) {
				const count = Math.min(REGION_BATCH_CELLS, region.length - start);
				const indices = schematic.regionBlockIndices(region.name, start, count);
				for (let j = 0; j < indices.length; j++) {
					const globalId = remap[indices[j]];
					if (globalId === 0 && !mayOverwrite) continue;

					const i = start + j;
					const yOff = Math.floor(i / layerSize);
					const rem = i - yOff * layerSize;
					const zOff = Math.floor(rem / width);
					const xOff = rem - zOff * width;

					const x = region.min[0] + xOff;
					const y = region.min[1] + yOff;
					const z = region.min[2] + zOff;

					if (
						x < content.min[0] ||
						y < content.min[1] ||
						z < content.min[2] ||
						x > content.max[0] ||
						y > content.max[1] ||
						z > content.max[2]
					) {
						continue;
					}

					const posKey = `${x},${y},${z}`;
					if (globalId === 0) {
						merged.delete(posKey);
					} else {
						merged.set(posKey, [x, y, z, globalId]);
					}
				}
			}
		}

		for (const [x, y, z, globalId] of merged.values()) {
			recordBlock(x, y, z, globalId);
		}
	}

	const sortedBuckets = Array.from(chunkBuckets.values()).sort(
		(a, b) => a.cy - b.cy || a.cz - b.cz || a.cx - b.cx
	);
	const facesByKey = new Map<string, ChunkBoundaryFaces>();
	const chunks: ChunkBlockData[] = sortedBuckets.map((b) => {
		facesByKey.set(`${b.cx},${b.cy},${b.cz}`, b.faces);
		return {
			chunk_x: b.cx,
			chunk_y: b.cy,
			chunk_z: b.cz,
			blocks: new Int32Array(b.data),
		};
	});
	const aprons = assembleAprons(sortedBuckets, facesByKey);

	return { palette, paletteMap, chunks, aprons };
}

/**
 * Extract all non-air blocks as a flat `Int32Array([x, y, z, paletteIndex, ...])`
 * along with the corresponding merged palette.
 */
export function extractAllNonAirBlocks(schematic: Schematic): {
	palette: PaletteEntry[];
	blocks: Int32Array;
} {
	const { palette, chunks } = extractMergedPaletteAndChunks(schematic, 64, 64, 64);
	let totalLen = 0;
	for (const c of chunks) totalLen += c.blocks.length;
	const blocks = new Int32Array(totalLen);
	let offset = 0;
	for (const c of chunks) {
		blocks.set(c.blocks, offset);
		offset += c.blocks.length;
	}
	return { palette, blocks };
}

/**
 * Extract non-air blocks inside a single chunk box, interning into `palette`.
 * Returns `paletteChanged = true` and `previousPaletteLength` if new block states were appended.
 */
export function extractChunkBlocks(
	schematic: Schematic,
	offsetX: number,
	offsetY: number,
	offsetZ: number,
	width: number,
	height: number,
	length: number,
	palette: PaletteEntry[],
	paletteMap?: Map<string, number>
): { blocks: Int32Array; paletteChanged: boolean; previousPaletteLength: number } {
	const map = paletteMap ?? new Map<string, number>();
	if (!paletteMap) {
		for (let i = 0; i < palette.length; i++) {
			map.set(paletteKey(palette[i].name, palette[i].properties ?? {}), i);
		}
	}
	const initialLen = palette.length;

	const raw = JSON.parse(
		schematic.getChunkNonAirBlocksJson(offsetX, offsetY, offsetZ, width, height, length)
	) as NucleationBlockJson[];

	const out: number[] = [];
	for (const b of raw) {
		if (AIR_BLOCKS.has(b.name)) continue;
		const props = normalizeBlockProperties(b.properties);
		const idx = internPaletteEntry(palette, map, b.name, props);
		out.push(b.x, b.y, b.z, idx);
	}

	return {
		blocks: new Int32Array(out),
		paletteChanged: palette.length !== initialLen,
		previousPaletteLength: initialLen,
	};
}

/**
 * Safe wrapper for `DefinitionRegion.bounds()` that returns `null` when empty.
 */
export function getRegionBoundsSafe(
	region: DefinitionRegion
): { min: [number, number, number]; max: [number, number, number] } | null {
	try {
		const b = region.bounds();
		return {
			min: [b.minX, b.minY, b.minZ],
			max: [b.maxX, b.maxY, b.maxZ],
		};
	} catch (err) {
		if (isNotFoundError(err)) return null;
		throw err;
	}
}

/**
 * Convert `DefinitionRegion.boxesJson()` (flat `[minX, minY, minZ, maxX, maxY, maxZ, ...]`)
 * into structured box objects.
 */
export function getRegionBoxes(
	region: DefinitionRegion
): Array<{ min: [number, number, number]; max: [number, number, number] }> {
	const flat = JSON.parse(region.boxesJson()) as number[];
	const boxes: Array<{ min: [number, number, number]; max: [number, number, number] }> = [];
	for (let i = 0; i + 5 < flat.length; i += 6) {
		boxes.push({
			min: [flat[i], flat[i + 1], flat[i + 2]],
			max: [flat[i + 3], flat[i + 4], flat[i + 5]],
		});
	}
	return boxes;
}
