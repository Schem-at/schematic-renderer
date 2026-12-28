import * as THREE from "three";
import type { Cubane } from "../../cubane";
import type {
	MovingBlockEntry,
	SimulationEntitiesSnapshot,
	UpdatesHeatReport,
} from "../SimulationManager";

/**
 * Lightweight Three.js overlay attached to a `SchematicObject.group` that renders:
 * 1. Smoothly interpolated moving piston blocks (`TickSimulation.movingBlocksJson()`)
 * 2. Live item entities & minecarts (`TickSimulation.itemEntitiesJson()`)
 * 3. Optional instanced redstone update heatmap (`TickSimulation.updatesHeatJson()`)
 *
 * Parented directly to the schematic's `group` so world transforms (position/rotation/scale)
 * are inherited automatically.
 */
export class SimulationVisualsOverlay {
	public readonly group: THREE.Group;
	private cubane: Cubane;

	private movingGroup: THREE.Group;
	private entitiesGroup: THREE.Group;
	private heatmapMesh: THREE.InstancedMesh | null = null;
	private heatmapGeometry: THREE.BoxGeometry;
	private heatmapMaterial: THREE.MeshBasicMaterial;

	// Prototype mesh cache keyed by Minecraft block state string
	private blockMeshCache = new Map<string, THREE.Object3D>();
	private activeMovingEntries: MovingBlockEntry[] = [];
	private activeMovingNodes: Array<{
		entry: MovingBlockEntry;
		carriedObj: THREE.Object3D | null;
		carriedShortObj: THREE.Object3D | null;
		remainsObj: THREE.Object3D | null;
	}> = [];
	private lastTickCount = 0;

	// Shared fallback geometries/materials for entities
	private itemGeo = new THREE.BoxGeometry(0.28, 0.28, 0.28);
	private itemMat = new THREE.MeshStandardMaterial({
		color: 0xffd166,
		roughness: 0.45,
		metalness: 0.15,
		emissive: 0x332200,
		emissiveIntensity: 0.25,
	});
	private cartGeo = new THREE.BoxGeometry(0.98, 0.7, 0.78);
	private cartMat = new THREE.MeshStandardMaterial({
		color: 0x6c757d,
		roughness: 0.55,
		metalness: 0.6,
	});
	private fallbackBlockGeo = new THREE.BoxGeometry(0.98, 0.98, 0.98);
	private fallbackBlockMat = new THREE.MeshStandardMaterial({
		color: 0xcccccc,
		roughness: 0.8,
	});

	private lastEntities: SimulationEntitiesSnapshot = { items: [], minecarts: [] };
	private entityMeshes = new Map<string, THREE.Mesh>();

	constructor(cubane: Cubane) {
		this.cubane = cubane;
		this.group = new THREE.Group();
		this.group.name = "simulation_visuals_overlay";

		this.movingGroup = new THREE.Group();
		this.movingGroup.name = "simulation_moving_blocks";
		this.group.add(this.movingGroup);

		this.entitiesGroup = new THREE.Group();
		this.entitiesGroup.name = "simulation_entities";
		this.group.add(this.entitiesGroup);

		this.heatmapGeometry = new THREE.BoxGeometry(1.06, 1.06, 1.06);
		this.heatmapMaterial = new THREE.MeshBasicMaterial({
			transparent: true,
			opacity: 0.48,
			depthWrite: false,
		});
	}

	/**
	 * Attach this overlay to a schematic's root `THREE.Group`.
	 */
	public attachTo(parent: THREE.Object3D): void {
		if (this.group.parent !== parent) {
			this.group.parent?.remove(this.group);
			parent.add(this.group);
		}
	}

	private async getBlockPrototype(stateString: string): Promise<THREE.Object3D> {
		const cached = this.blockMeshCache.get(stateString);
		if (cached) return cached;

		try {
			const mesh = await this.cubane.getBlockMesh(stateString, "plains", true);
			if (mesh) {
				this.blockMeshCache.set(stateString, mesh);
				return mesh;
			}
		} catch {
			/* fall through to fallback box */
		}

		const fallback = new THREE.Mesh(this.fallbackBlockGeo, this.fallbackBlockMat);
		this.blockMeshCache.set(stateString, fallback);
		return fallback;
	}

	/**
	 * Update the active set of in-flight piston blocks after a simulation tick.
	 */
	public async setMovingBlocks(
		entries: MovingBlockEntry[],
		tickCount: number,
		subTickAlpha = 0
	): Promise<void> {
		this.activeMovingEntries = entries;
		this.lastTickCount = tickCount;

		// Clear previous moving meshes
		while (this.movingGroup.children.length > 0) {
			this.movingGroup.remove(this.movingGroup.children[0]);
		}
		this.activeMovingNodes = [];

		if (!entries || entries.length === 0) return;

		for (const entry of entries) {
			const carriedProto = await this.getBlockPrototype(entry.carried);
			const carriedObj = carriedProto.clone();
			this.movingGroup.add(carriedObj);

			let carriedShortObj: THREE.Object3D | null = null;
			if (entry.carried_short) {
				const shortProto = await this.getBlockPrototype(entry.carried_short);
				carriedShortObj = shortProto.clone();
				carriedShortObj.visible = false;
				this.movingGroup.add(carriedShortObj);
			}

			let remainsObj: THREE.Object3D | null = null;
			if (entry.remains) {
				const remainsProto = await this.getBlockPrototype(entry.remains);
				remainsObj = remainsProto.clone();
				remainsObj.position.set(entry.to[0], entry.to[1], entry.to[2]);
				this.movingGroup.add(remainsObj);
			}

			this.activeMovingNodes.push({
				entry,
				carriedObj,
				carriedShortObj,
				remainsObj,
			});
		}

		this.interpolateFrame(subTickAlpha);
	}

	/**
	 * Update live dropped items and minecarts from `TickSimulation.itemEntitiesJson()`.
	 */
	public setEntities(snapshot: SimulationEntitiesSnapshot, subTickAlpha = 0): void {
		this.lastEntities = snapshot;
		const seen = new Set<string>();

		for (const item of snapshot.items ?? []) {
			const key = `item:${item.id}`;
			seen.add(key);
			let mesh = this.entityMeshes.get(key);
			if (!mesh) {
				mesh = new THREE.Mesh(this.itemGeo, this.itemMat);
				mesh.name = key;
				this.entityMeshes.set(key, mesh);
				this.entitiesGroup.add(mesh);
			}
			mesh.position.set(
				item.pos[0] + (item.vel?.[0] ?? 0) * subTickAlpha - 0.5,
				item.pos[1] + (item.vel?.[1] ?? 0) * subTickAlpha - 0.35,
				item.pos[2] + (item.vel?.[2] ?? 0) * subTickAlpha - 0.5
			);
		}

		for (const cart of snapshot.minecarts ?? []) {
			const key = `cart:${cart.id}`;
			seen.add(key);
			let mesh = this.entityMeshes.get(key);
			if (!mesh) {
				mesh = new THREE.Mesh(this.cartGeo, this.cartMat);
				mesh.name = key;
				this.entityMeshes.set(key, mesh);
				this.entitiesGroup.add(mesh);
			}
			mesh.position.set(
				cart.pos[0] + (cart.vel?.[0] ?? 0) * subTickAlpha - 0.5,
				cart.pos[1] + (cart.vel?.[1] ?? 0) * subTickAlpha - 0.15,
				cart.pos[2] + (cart.vel?.[2] ?? 0) * subTickAlpha - 0.5
			);
			mesh.rotation.y = -((cart.yaw ?? 0) * Math.PI) / 180;
		}

		// Remove despawned entities
		for (const [key, mesh] of this.entityMeshes) {
			if (!seen.has(key)) {
				this.entitiesGroup.remove(mesh);
				this.entityMeshes.delete(key);
			}
		}
	}

	/**
	 * Smoothly interpolate moving pistons and entity velocities at 60 FPS between game ticks.
	 * `subTickAlpha` is in `[0, 1]` representing elapsed fraction of the current 50ms tick.
	 */
	public interpolateFrame(subTickAlpha: number): boolean {
		const alpha = Math.max(0, Math.min(1, subTickAlpha));
		const t = this.lastTickCount + alpha;
		let hasMotion = false;

		for (const node of this.activeMovingNodes) {
			hasMotion = true;
			const { entry, carriedObj, carriedShortObj } = node;
			const span = Math.max(1, entry.lands - entry.started);
			const progress = Math.max(0, Math.min(1, (t - entry.started) / span));

			const x = entry.from[0] + (entry.to[0] - entry.from[0]) * progress;
			const y = entry.from[1] + (entry.to[1] - entry.from[1]) * progress;
			const z = entry.from[2] + (entry.to[2] - entry.from[2]) * progress;

			// Use short piston arm while head is within half a block of its body
			const useShort =
				carriedShortObj !== null && (entry.extending ? progress <= 0.5 : progress >= 0.5);

			if (carriedObj) {
				carriedObj.visible = !useShort;
				carriedObj.position.set(x, y, z);
			}
			if (carriedShortObj) {
				carriedShortObj.visible = useShort;
				carriedShortObj.position.set(x, y, z);
			}
		}

		if (
			(this.lastEntities.items && this.lastEntities.items.length > 0) ||
			(this.lastEntities.minecarts && this.lastEntities.minecarts.length > 0)
		) {
			hasMotion = true;
			this.setEntities(this.lastEntities, alpha);
		}

		return hasMotion;
	}

	public hasActiveMovingBlocks(): boolean {
		return this.activeMovingEntries.length > 0;
	}

	/**
	 * Render an instanced redstone update heatmap from `TickSimulation.updatesHeatJson()`.
	 * Aggregates per-cell update counts across all ticks in the report.
	 */
	public showUpdateHeatmap(
		report: UpdatesHeatReport,
		originOffset: [number, number, number] = [0, 0, 0]
	): void {
		this.clearUpdateHeatmap();

		const totals = new Map<string, { x: number; y: number; z: number; count: number }>();
		let maxCount = 1;

		for (const tickEntry of report.ticks ?? []) {
			for (const cell of tickEntry.cells ?? []) {
				const x = cell.p[0] + originOffset[0];
				const y = cell.p[1] + originOffset[1];
				const z = cell.p[2] + originOffset[2];
				const key = `${x},${y},${z}`;
				const prev = totals.get(key);
				const nextCount = (prev?.count ?? 0) + cell.n;
				if (nextCount > maxCount) maxCount = nextCount;
				totals.set(key, { x, y, z, count: nextCount });
			}
		}

		if (totals.size === 0) return;

		const mesh = new THREE.InstancedMesh(this.heatmapGeometry, this.heatmapMaterial, totals.size);
		mesh.name = "simulation_update_heatmap";
		mesh.frustumCulled = false;
		mesh.renderOrder = 3;

		const dummy = new THREE.Object3D();
		const color = new THREE.Color();
		const logMax = Math.log1p(maxCount);
		let idx = 0;

		for (const cell of totals.values()) {
			dummy.position.set(cell.x, cell.y, cell.z);
			dummy.updateMatrix();
			mesh.setMatrixAt(idx, dummy.matrix);

			// Cool blue (low updates) -> amber -> vivid crimson (hotspots)
			const heat = logMax > 0 ? Math.log1p(cell.count) / logMax : 0;
			color.setHSL((1 - heat) * 0.62, 0.9, 0.52);
			mesh.setColorAt(idx, color);
			idx++;
		}

		mesh.instanceMatrix.needsUpdate = true;
		if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

		this.heatmapMesh = mesh;
		this.group.add(mesh);
	}

	public clearUpdateHeatmap(): void {
		if (this.heatmapMesh) {
			this.group.remove(this.heatmapMesh);
			this.heatmapMesh.dispose();
			this.heatmapMesh = null;
		}
	}

	public clear(): void {
		while (this.movingGroup.children.length > 0) {
			this.movingGroup.remove(this.movingGroup.children[0]);
		}
		this.activeMovingEntries = [];
		this.activeMovingNodes = [];

		while (this.entitiesGroup.children.length > 0) {
			this.entitiesGroup.remove(this.entitiesGroup.children[0]);
		}
		this.entityMeshes.clear();
		this.lastEntities = { items: [], minecarts: [] };

		this.clearUpdateHeatmap();
	}

	public dispose(): void {
		this.clear();
		this.group.parent?.remove(this.group);
		this.blockMeshCache.clear();
		this.itemGeo.dispose();
		this.itemMat.dispose();
		this.cartGeo.dispose();
		this.cartMat.dispose();
		this.fallbackBlockGeo.dispose();
		this.fallbackBlockMat.dispose();
		this.heatmapGeometry.dispose();
		this.heatmapMaterial.dispose();
	}
}
