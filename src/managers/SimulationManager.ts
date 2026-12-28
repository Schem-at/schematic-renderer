// SimulationManager.ts
import { EventEmitter } from "events";
import { SimulationLogger } from "../utils/SimulationLogger";
import { TickSettleMode, TickSimulation, type Schematic } from "../nucleationExports";
import {
	getBlockStringSafe,
	getDimensionsTuple,
	getTightBoundsMinTuple,
} from "../utils/nucleationHelpers";

/**
 * Simulation synchronization modes
 * - 'synced': Every tick drains block deltas and updates only dirty chunks (fast incremental visual sync)
 * - 'headless': No automatic visual syncing (fastest, manual sync when needed)
 * - 'io-only': Only syncs IO state callbacks without re-meshing visuals every tick
 */
export type SyncMode = "synced" | "headless" | "io-only";

export type SettleModeName = "InWorld" | "Placement" | "Quiet";

/**
 * Options for initializing a `TickSimulation` (`mc-tick`) session.
 */
export interface SimulationConfig {
	/**
	 * Synchronization mode
	 * @default 'synced'
	 */
	syncMode?: SyncMode;

	/**
	 * How the structure is settled before tick 0 (`InWorld`, `Placement`, or `Quiet`).
	 * @default 'InWorld'
	 */
	settleMode?: SettleModeName;

	/**
	 * World origin `[x, y, z]` passed to `mc-tick` (wire update order hashes absolute positions).
	 * @default [0, 0, 0]
	 */
	origin?: [number, number, number];

	/**
	 * Semicolon-separated extra block states to pre-intern for later `placeBlock` calls.
	 * @default ""
	 */
	extraStates?: string;

	/**
	 * Optional RNG seed for deterministic `java.util.Random` parity.
	 */
	rngSeed?: bigint | number;

	/**
	 * Record per-tick redstone update telemetry for heatmap/wave inspection.
	 * @default false
	 */
	recordUpdates?: boolean;

	/**
	 * Legacy option retained for API compatibility.
	 * @default false
	 */
	optimize?: boolean;

	/**
	 * Custom IO positions for power injection/monitoring
	 * @default []
	 */
	customIo?: Array<{ x: number; y: number; z: number }>;

	/**
	 * Tick speed in ticks per second for auto-tick mode
	 * @default 20
	 */
	tickSpeed?: number;
}

export interface SimulationState {
	isRunning: boolean;
	tickCount: number;
	autoTickEnabled: boolean;
	tickSpeed: number;
	syncMode: SyncMode;
	customIoPositions: Array<{ x: number; y: number; z: number }>;
	isRecordingTimeline: boolean;
	isRecordingUpdates: boolean;
}

export interface CustomIoState {
	x: number;
	y: number;
	z: number;
	power: number;
	tick: number;
}

export type CustomIoCallback = (state: CustomIoState) => void;

export interface BlockStateChange {
	position: [number, number, number];
	blockName: string;
	oldState?: Record<string, string>;
	newState?: Record<string, string>;
}

export interface TickBlockChange {
	tick: number;
	pos: [number, number, number];
	from: string;
	to: string;
}

export interface BlockDelta {
	pos: [number, number, number];
	state: string;
}

export interface MovingBlockEntry {
	to: [number, number, number];
	from: [number, number, number];
	state: string;
	carried: string;
	carried_short: string | null;
	remains: string | null;
	dir: string;
	extending: boolean;
	started: number;
	lands: number;
	source_piston: boolean;
}

export interface SimulationItemEntity {
	id: number;
	item: string;
	count: number;
	pos: [number, number, number];
	vel: [number, number, number];
	on_ground: boolean;
	contents?: Array<{ id: string; count: number }>;
}

export interface SimulationMinecartEntity {
	id: number;
	kind: string;
	pos: [number, number, number];
	vel: [number, number, number];
	yaw: number;
}

export interface SimulationEntitiesSnapshot {
	items: SimulationItemEntity[];
	minecarts: SimulationMinecartEntity[];
}

export interface UpdatesHeatCell {
	p: [number, number, number];
	n: number;
	nb: number;
	sh: number;
	ph: number[];
}

export interface UpdatesHeatReport {
	phases: string[];
	ticks: Array<{
		tick: number;
		total: number;
		cells: UpdatesHeatCell[];
	}>;
}

export interface BlockEntityAudit {
	present: number;
	missing_total: number;
	missing: Array<{ name: string; count: number }>;
	summary: string;
}

export interface TimelineActivity {
	start: number;
	end: number;
	ticks: Array<{
		tick: number;
		changes: number;
		inputs: number;
		pistons: number;
	}>;
}

export interface ConductionTraceNode {
	pos: [number, number, number];
	state: string;
	kind: string;
	power: number;
	cycle?: boolean;
	inputs?: Array<{
		mechanism: string;
		power: number;
		source: ConductionTraceNode;
	}>;
}

function resolveSettleMode(mode: SettleModeName = "InWorld"): TickSettleMode {
	switch (mode) {
		case "Placement":
			return TickSettleMode.Placement;
		case "Quiet":
			return TickSettleMode.Quiet;
		case "InWorld":
		default:
			return TickSettleMode.InWorld;
	}
}

export class SimulationManager {
	private eventEmitter: EventEmitter;
	private simulationWorld: TickSimulation | null = null;
	private schematic: Schematic | null = null;
	private initialCheckpoint: number | null = null;
	// Schematic tight-bounds min offset: sim-local (0,0,0) maps to this schematic coordinate
	private simOriginOffset: [number, number, number] = [0, 0, 0];
	private changeCursor = 0;
	private lastTickWallTime = 0;
	private customIoLastPower: Map<string, number> = new Map();
	private customIoOriginalBlock: Map<string, string> = new Map();
	private state: SimulationState = {
		isRunning: false,
		tickCount: 0,
		autoTickEnabled: false,
		tickSpeed: 20,
		syncMode: "synced",
		customIoPositions: [],
		isRecordingTimeline: false,
		isRecordingUpdates: false,
	};
	private autoTickInterval: ReturnType<typeof setInterval> | null = null;
	private customIoCallbacks: Map<string, CustomIoCallback[]> = new Map();

	constructor(eventEmitter: EventEmitter) {
		this.eventEmitter = eventEmitter;
	}

	/**
	 * Audit a schematic for blocks whose behavior depends on block-entity data missing from the file
	 * (e.g. comparators/containers stripped by an exporter).
	 */
	static auditBlockEntities(schematic: Schematic): BlockEntityAudit {
		try {
			return JSON.parse(TickSimulation.blockEntityAuditJson(schematic)) as BlockEntityAudit;
		} catch {
			return { present: 0, missing_total: 0, missing: [], summary: "" };
		}
	}

	/**
	 * Initialize a vanilla-accurate `TickSimulation` (`mc-tick`) for a schematic.
	 */
	async initializeSimulation(schematic: Schematic, config?: SimulationConfig): Promise<boolean> {
		try {
			const {
				syncMode = "synced",
				settleMode = "InWorld",
				origin = [0, 0, 0],
				extraStates = "",
				rngSeed,
				recordUpdates = false,
				customIo = [],
				tickSpeed = 20,
			} = config || {};

			SimulationLogger.info(
				`Initializing TickSimulation [mode=${syncMode}, settle=${settleMode}, customIo=${customIo.length}]`
			);

			// Clean up any prior session
			if (this.simulationWorld) {
				this.stopAutoTick();
				this.schematic?.clearContents();
			}

			// Store config
			this.state.syncMode = syncMode;
			this.state.tickSpeed = tickSpeed;
			this.state.customIoPositions = [...customIo];
			this.state.isRecordingTimeline = false;
			this.state.isRecordingUpdates = recordUpdates;

			// Check schematic dimensions & origin offset
			const dimensions = getDimensionsTuple(schematic);
			this.simOriginOffset = getTightBoundsMinTuple(schematic) ?? [0, 0, 0];
			SimulationLogger.info(
				`Schematic dimensions: [${dimensions[0]}, ${dimensions[1]}, ${dimensions[2]}], simOriginOffset: [${this.simOriginOffset.join(", ")}]`
			);

			// Warn if schematic is missing expected block-entity data (comparators, chests, etc.)
			const audit = SimulationManager.auditBlockEntities(schematic);
			if (audit.missing_total > 0 && audit.summary) {
				SimulationLogger.warn(`Block-entity audit: ${audit.summary}`);
			}

			// Create TickSimulation (mc-tick) world from schematic
			this.schematic = schematic.deepClone();
			this.simulationWorld = TickSimulation.fromSchematic(
				this.schematic,
				resolveSettleMode(settleMode),
				origin[0],
				origin[1],
				origin[2],
				extraStates
			);

			if (rngSeed !== undefined) {
				this.simulationWorld.setRngSeed(BigInt(rngSeed));
			}
			if (recordUpdates) {
				this.simulationWorld.recordUpdates(true);
			}

			this.initialCheckpoint = this.simulationWorld.checkpoint();
			this.changeCursor = this.simulationWorld.changesCount();
			this.lastTickWallTime = typeof performance !== "undefined" ? performance.now() : Date.now();

			this.customIoLastPower.clear();
			this.customIoOriginalBlock.clear();
			for (const pos of customIo) {
				const key = `${pos.x},${pos.y},${pos.z}`;
				const local = this.toSimCoords(pos.x, pos.y, pos.z);
				this.customIoLastPower.set(key, this.readPowerAtSim(local[0], local[1], local[2]));
				this.customIoOriginalBlock.set(
					key,
					this.simulationWorld.getBlock(local[0], local[1], local[2])
				);
			}

			this.state.isRunning = true;
			this.state.tickCount = 0;

			SimulationLogger.success("✓ TickSimulation initialized successfully");

			this.eventEmitter.emit("simulationInitialized", {
				syncMode,
				settleMode,
				customIoCount: customIo.length,
				blockEntityAudit: audit,
			});

			if (customIo.length > 0) {
				this.eventEmitter.emit("customIoPositionsChanged", {
					positions: this.state.customIoPositions,
				});
			}

			return true;
		} catch (error) {
			const detail =
				typeof TickSimulation?.lastErrorDetail === "function"
					? TickSimulation.lastErrorDetail()
					: "";
			SimulationLogger.error(
				`Failed to initialize simulation${detail ? ` (${detail})` : ""}:`,
				error
			);
			this.eventEmitter.emit("simulationError", { error: detail || error });
			return false;
		}
	}

	private toSimCoords(x: number, y: number, z: number): [number, number, number] {
		return [x - this.simOriginOffset[0], y - this.simOriginOffset[1], z - this.simOriginOffset[2]];
	}

	private toSchematicCoords(pos: [number, number, number]): [number, number, number] {
		return [
			pos[0] + this.simOriginOffset[0],
			pos[1] + this.simOriginOffset[1],
			pos[2] + this.simOriginOffset[2],
		];
	}

	/**
	 * Drain all block changes recorded since `changeCursor`, translating coordinates into
	 * schematic space and clearing the underlying log when not recording a timeline.
	 */
	private drainDeltas(): BlockDelta[] {
		if (!this.simulationWorld) return [];
		const rawJson = this.simulationWorld.changesJsonFrom(this.changeCursor);
		const raw = rawJson ? (JSON.parse(rawJson) as TickBlockChange[]) : [];

		if (this.state.isRecordingTimeline) {
			this.changeCursor = this.simulationWorld.changesCount();
		} else {
			const cleared = this.simulationWorld.clearChanges();
			this.changeCursor = cleared ? 0 : this.simulationWorld.changesCount();
		}

		return raw.map((c) => ({
			pos: this.toSchematicCoords(c.pos),
			state: c.to,
		}));
	}

	/**
	 * Emit incremental delta + moving-block + entity snapshots so the renderer updates
	 * ONLY dirty chunks and smooth piston/entity overlays without full rebuilds.
	 */
	private emitVisualDeltaFrame(): BlockDelta[] {
		const deltas = this.drainDeltas();
		const movingBlocks = this.getMovingBlocks();
		const entities = this.getItemEntities();

		this.eventEmitter.emit("simulationDeltas", {
			tickCount: this.state.tickCount,
			deltas,
			movingBlocks,
			entities,
		});

		return deltas;
	}

	/**
	 * Tick the simulation forward.
	 *
	 * @param numTicks - Number of game ticks to advance
	 * @param syncOverride - Override sync behavior ('auto' | 'force' | 'none')
	 */
	tick(numTicks: number = 1, syncOverride: "auto" | "force" | "none" = "auto"): void {
		if (!this.isSimulationActive() || !this.simulationWorld) {
			SimulationLogger.warn("Simulation not active");
			return;
		}

		try {
			if (numTicks > 0) {
				this.simulationWorld.run(numTicks);
				this.state.tickCount = this.simulationWorld.tickCount();
				this.lastTickWallTime = typeof performance !== "undefined" ? performance.now() : Date.now();
				SimulationLogger.tick(this.state.tickCount, numTicks);
			}

			this.checkCustomIoChanges();

			const shouldSync =
				syncOverride === "force"
					? true
					: syncOverride === "none"
						? false
						: this.state.syncMode === "synced";

			if (shouldSync) {
				this.emitVisualDeltaFrame();
			}

			this.eventEmitter.emit("simulationTicked", {
				tickCount: this.state.tickCount,
				numTicks,
				synced: shouldSync,
			});
		} catch (error) {
			SimulationLogger.error("Failed to tick simulation:", error);
			this.eventEmitter.emit("simulationError", { error });
		}
	}

	/**
	 * Advance until nothing is scheduled/queued or `budget` ticks pass.
	 * Returns `true` if the simulation settled quiescent.
	 */
	runUntilQuiescent(budget = 1000, syncVisuals = true): boolean {
		if (!this.isSimulationActive() || !this.simulationWorld) {
			SimulationLogger.warn("Simulation not active");
			return true;
		}
		const settled = this.simulationWorld.runUntilQuiescent(budget);
		this.state.tickCount = this.simulationWorld.tickCount();
		this.lastTickWallTime = typeof performance !== "undefined" ? performance.now() : Date.now();
		this.checkCustomIoChanges();
		if (syncVisuals && this.state.syncMode === "synced") {
			this.emitVisualDeltaFrame();
		}
		this.eventEmitter.emit("simulationTicked", {
			tickCount: this.state.tickCount,
			numTicks: 0,
			synced: syncVisuals,
			quiescent: settled,
		});
		return settled;
	}

	isQuiescent(): boolean {
		return this.simulationWorld ? this.simulationWorld.isQuiescent() : true;
	}

	/**
	 * Return the fraction `[0, 1]` elapsed since the last game tick (for 60 FPS sub-tick interpolation).
	 */
	getSubTickAlpha(): number {
		if (!this.state.autoTickEnabled || this.state.tickSpeed <= 0) return 0;
		const now = typeof performance !== "undefined" ? performance.now() : Date.now();
		const tickMs = 1000 / this.state.tickSpeed;
		return Math.max(0, Math.min(1, (now - this.lastTickWallTime) / tickMs));
	}

	/**
	 * Manually bake full simulation state back into a `Schematic` clone (for headless sync or export).
	 */
	syncToSchematic(): Schematic | null {
		if (!this.isSimulationActive() || !this.simulationWorld || !this.schematic) {
			SimulationLogger.warn("Simulation not active");
			return null;
		}

		try {
			SimulationLogger.info("Syncing simulation state back to schematic...");
			this.simulationWorld.bakeTo(this.schematic);
			const updatedSchematic = this.schematic.deepClone();

			// Advance cursor past any deltas already reflected in the baked snapshot
			this.drainDeltas();

			if (this.state.customIoPositions.length > 0) {
				this.state.customIoPositions.forEach((pos) => {
					const blockString = getBlockStringSafe(updatedSchematic, pos.x, pos.y, pos.z);
					const signalStrength = this.getSignalStrength(pos.x, pos.y, pos.z);
					SimulationLogger.info(
						`  [${pos.x},${pos.y},${pos.z}] signal=${signalStrength}, block="${blockString}"`
					);
				});
			}

			SimulationLogger.sync();

			this.eventEmitter.emit("simulationSynced", {
				tickCount: this.state.tickCount,
				updatedSchematic,
			});

			return updatedSchematic;
		} catch (error) {
			SimulationLogger.error("Failed to sync simulation:", error);
			return null;
		}
	}

	setSyncMode(mode: SyncMode): void {
		this.state.syncMode = mode;
		SimulationLogger.info(`Sync mode changed to: ${mode}`);
		this.eventEmitter.emit("syncModeChanged", { syncMode: mode });
	}

	getState(): SimulationState {
		return { ...this.state };
	}

	isSimulationActive(): boolean {
		return this.state.isRunning && this.simulationWorld !== null;
	}

	getSimOriginOffset(): [number, number, number] {
		return [...this.simOriginOffset];
	}

	// ============================================================================
	// LIVE VISUALS, ENTITIES & DIAGNOSTICS (mc-tick)
	// ============================================================================

	/**
	 * Every block currently in flight via piston extension/retraction (in schematic coordinates).
	 */
	getMovingBlocks(): MovingBlockEntry[] {
		if (!this.simulationWorld) return [];
		try {
			const raw = JSON.parse(this.simulationWorld.movingBlocksJson()) as MovingBlockEntry[];
			return raw.map((entry) => ({
				...entry,
				from: this.toSchematicCoords(entry.from),
				to: this.toSchematicCoords(entry.to),
			}));
		} catch {
			return [];
		}
	}

	/**
	 * Live item entities and minecarts (in schematic coordinates).
	 */
	getItemEntities(): SimulationEntitiesSnapshot {
		if (!this.simulationWorld) return { items: [], minecarts: [] };
		try {
			const raw = JSON.parse(this.simulationWorld.itemEntitiesJson()) as SimulationEntitiesSnapshot;
			return {
				items: (raw.items ?? []).map((item) => ({
					...item,
					pos: this.toSchematicCoords(item.pos),
				})),
				minecarts: (raw.minecarts ?? []).map((cart) => ({
					...cart,
					pos: this.toSchematicCoords(cart.pos),
				})),
			};
		} catch {
			return { items: [], minecarts: [] };
		}
	}

	/**
	 * Return the power-source conduction tree explaining why a block is powered or unpowered.
	 */
	getConductionTrace(x: number, y: number, z: number): ConductionTraceNode | null {
		if (!this.simulationWorld) return null;
		try {
			const [sx, sy, sz] = this.toSimCoords(x, y, z);
			return JSON.parse(this.simulationWorld.conductionTrace(sx, sy, sz)) as ConductionTraceNode;
		} catch {
			return null;
		}
	}

	/**
	 * Static structural analysis of the machine (adhesion groups, piston/observer graph, engines).
	 */
	getMachineGraph(): Record<string, unknown> | null {
		if (!this.simulationWorld) return null;
		try {
			return JSON.parse(this.simulationWorld.machineGraphJson()) as Record<string, unknown>;
		} catch {
			return null;
		}
	}

	/**
	 * Set the deterministic vanilla LCG random seed (`java.util.Random`).
	 */
	setRngSeed(seed: bigint | number): void {
		this.simulationWorld?.setRngSeed(BigInt(seed));
	}

	/**
	 * Read the current live block state string at schematic coordinates `(x, y, z)`.
	 */
	getBlock(x: number, y: number, z: number): string {
		if (!this.simulationWorld) return "minecraft:air";
		const [sx, sy, sz] = this.toSimCoords(x, y, z);
		return this.simulationWorld.getBlock(sx, sy, sz);
	}

	/**
	 * Place or replace a block directly in the live simulation (`"minecraft:air"` breaks it).
	 */
	placeBlock(x: number, y: number, z: number, state: string, emitDeltas = true): boolean {
		if (!this.simulationWorld) return false;
		try {
			const [sx, sy, sz] = this.toSimCoords(x, y, z);
			this.simulationWorld.placeBlock(sx, sy, sz, state);
			this.checkCustomIoChanges();
			if (emitDeltas && this.state.syncMode === "synced") {
				this.emitVisualDeltaFrame();
			}
			return true;
		} catch (error) {
			SimulationLogger.error("Failed to place block in simulation:", error);
			return false;
		}
	}

	// ============================================================================
	// UPDATE TELEMETRY & TIMELINE RECORDING
	// ============================================================================

	startRecordingUpdates(): void {
		if (!this.simulationWorld) return;
		this.simulationWorld.recordUpdates(true);
		this.state.isRecordingUpdates = true;
	}

	stopRecordingUpdates(): void {
		if (!this.simulationWorld) return;
		this.simulationWorld.recordUpdates(false);
		this.state.isRecordingUpdates = false;
	}

	clearUpdates(): void {
		this.simulationWorld?.clearUpdates();
	}

	getUpdatesHeat(fromTick: number, toTick: number): UpdatesHeatReport {
		if (!this.simulationWorld) return { phases: [], ticks: [] };
		try {
			return JSON.parse(
				this.simulationWorld.updatesHeatJson(fromTick, toTick)
			) as UpdatesHeatReport;
		} catch {
			return { phases: [], ticks: [] };
		}
	}

	getUpdatesWave(tick: number): Record<string, unknown> | null {
		if (!this.simulationWorld) return null;
		try {
			return JSON.parse(this.simulationWorld.updatesWaveJson(tick)) as Record<string, unknown>;
		} catch {
			return null;
		}
	}

	startTimelineRecording(): void {
		if (!this.simulationWorld) return;
		this.simulationWorld.recordTimeline();
		// Starting a timeline resets the change log back to 0 per TickSimulation contract
		this.changeCursor = 0;
		this.state.isRecordingTimeline = true;
	}

	stopTimelineRecording(): void {
		if (!this.simulationWorld) return;
		this.simulationWorld.stopTimeline();
		this.state.isRecordingTimeline = false;
	}

	getTimelineActivity(): TimelineActivity {
		if (!this.simulationWorld) return { start: 0, end: 0, ticks: [] };
		try {
			return JSON.parse(this.simulationWorld.timelineActivityJson()) as TimelineActivity;
		} catch {
			return { start: 0, end: 0, ticks: [] };
		}
	}

	getTimelineCycles(): Record<string, unknown> {
		if (!this.simulationWorld) return { exact: null, translated: null };
		try {
			return JSON.parse(this.simulationWorld.timelineCyclesJson()) as Record<string, unknown>;
		} catch {
			return { exact: null, translated: null };
		}
	}

	exportAnimationTimeline(startTick: number, endTick: number, tickMs = 50): string | null {
		if (!this.simulationWorld) return null;
		try {
			return this.simulationWorld.animationTimelineJson(startTick, endTick, tickMs);
		} catch (error) {
			SimulationLogger.error("Failed to export animation timeline:", error);
			return null;
		}
	}

	checkpoint(): number | null {
		return this.simulationWorld ? this.simulationWorld.checkpoint() : null;
	}

	restore(checkpointId: number): boolean {
		if (!this.simulationWorld) return false;
		try {
			this.simulationWorld.restore(checkpointId);
			this.state.tickCount = this.simulationWorld.tickCount();
			this.changeCursor = this.simulationWorld.changesCount();
			return true;
		} catch (error) {
			SimulationLogger.error("Failed to restore checkpoint:", error);
			return false;
		}
	}

	// ============================================================================
	// CUSTOM IO API
	// ============================================================================

	private readPowerAtSim(sx: number, sy: number, sz: number): number {
		if (!this.simulationWorld) return 0;
		try {
			const trace = JSON.parse(this.simulationWorld.conductionTrace(sx, sy, sz)) as {
				power?: number;
			};
			return typeof trace.power === "number" ? trace.power : 0;
		} catch {
			return 0;
		}
	}

	setSignalStrength(x: number, y: number, z: number, strength: number): boolean {
		if (!this.isSimulationActive() || !this.simulationWorld) {
			SimulationLogger.warn("Simulation not active");
			return false;
		}

		try {
			const clamped = Math.max(0, Math.min(15, Math.round(strength)));
			SimulationLogger.info(`Set signal strength at (${x},${y},${z}) to ${clamped}`);
			const [sx, sy, sz] = this.toSimCoords(x, y, z);
			const key = `${x},${y},${z}`;
			if (!this.customIoOriginalBlock.has(key)) {
				this.customIoOriginalBlock.set(key, this.simulationWorld.getBlock(sx, sy, sz));
			}
			const current = this.simulationWorld.getBlock(sx, sy, sz);
			if (current.startsWith("minecraft:redstone_wire")) {
				this.simulationWorld.placeBlock(sx, sy, sz, `minecraft:redstone_wire[power=${clamped}]`);
			} else if (clamped > 0) {
				this.simulationWorld.placeBlock(sx, sy, sz, "minecraft:redstone_block");
			} else {
				const original = this.customIoOriginalBlock.get(key) || "minecraft:air";
				this.simulationWorld.placeBlock(
					sx,
					sy,
					sz,
					original === "minecraft:redstone_block" ? "minecraft:air" : original
				);
			}

			this.checkCustomIoChanges();
			if (this.state.syncMode === "synced") {
				this.emitVisualDeltaFrame();
			}

			return true;
		} catch (error) {
			SimulationLogger.error("Failed to set signal strength:", error);
			return false;
		}
	}

	getSignalStrength(x: number, y: number, z: number): number {
		if (!this.isSimulationActive() || !this.simulationWorld) {
			SimulationLogger.warn("Simulation not active");
			return 0;
		}

		try {
			const [sx, sy, sz] = this.toSimCoords(x, y, z);
			return this.readPowerAtSim(sx, sy, sz);
		} catch (error) {
			SimulationLogger.error("Failed to get signal strength:", error);
			return 0;
		}
	}

	addCustomIoPosition(x: number, y: number, z: number): void {
		if (!this.state.customIoPositions.some((p) => p.x === x && p.y === y && p.z === z)) {
			this.state.customIoPositions.push({ x, y, z });
			this.eventEmitter.emit("customIoPositionsChanged", {
				positions: this.state.customIoPositions,
			});
		}
	}

	removeCustomIoPosition(x: number, y: number, z: number): void {
		const index = this.state.customIoPositions.findIndex(
			(p) => p.x === x && p.y === y && p.z === z
		);
		if (index !== -1) {
			this.state.customIoPositions.splice(index, 1);
			this.eventEmitter.emit("customIoPositionsChanged", {
				positions: this.state.customIoPositions,
			});
		}
	}

	clearCustomIoPositions(): void {
		this.state.customIoPositions = [];
		this.eventEmitter.emit("customIoPositionsChanged", {
			positions: [],
		});
	}

	getCustomIoPositions(): Array<{ x: number; y: number; z: number }> {
		return [...this.state.customIoPositions];
	}

	onCustomIoChange(x: number, y: number, z: number, callback: CustomIoCallback): () => void {
		const key = `${x},${y},${z}`;
		if (!this.customIoCallbacks.has(key)) {
			this.customIoCallbacks.set(key, []);
		}
		this.customIoCallbacks.get(key)!.push(callback);

		return () => {
			const callbacks = this.customIoCallbacks.get(key);
			if (callbacks) {
				const index = callbacks.indexOf(callback);
				if (index !== -1) {
					callbacks.splice(index, 1);
				}
			}
		};
	}

	private checkCustomIoChanges(): void {
		if (!this.isSimulationActive() || !this.simulationWorld) {
			return;
		}

		if (this.state.customIoPositions.length === 0 || this.customIoCallbacks.size === 0) {
			return;
		}

		try {
			for (const pos of this.state.customIoPositions) {
				const key = `${pos.x},${pos.y},${pos.z}`;
				const [sx, sy, sz] = this.toSimCoords(pos.x, pos.y, pos.z);
				const newPower = this.readPowerAtSim(sx, sy, sz);
				const prevPower = this.customIoLastPower.get(key);
				if (prevPower !== newPower) {
					this.customIoLastPower.set(key, newPower);
					const callbacks = this.customIoCallbacks.get(key);
					if (callbacks && callbacks.length > 0) {
						const state: CustomIoState = {
							x: pos.x,
							y: pos.y,
							z: pos.z,
							power: newPower,
							tick: this.state.tickCount,
						};
						callbacks.forEach((cb) => cb(state));
					}
				}
			}
		} catch (error) {
			SimulationLogger.error("Failed to check custom IO changes:", error);
		}
	}

	// ============================================================================
	// BLOCK INTERACTION API
	// ============================================================================

	/**
	 * Interact with a block (e.g., toggle lever, press button, click note block).
	 * When `advanceTicks` > 0 (default 1 when auto-tick is active, else 20), ticks the simulation
	 * and emits incremental block deltas + moving blocks for immediate visual response.
	 */
	async interactWithBlock(
		x: number,
		y: number,
		z: number,
		advanceTicks?: number
	): Promise<Schematic | null> {
		if (!this.isSimulationActive() || !this.simulationWorld || !this.schematic) {
			SimulationLogger.warn("Simulation not active");
			return null;
		}

		try {
			SimulationLogger.info(`Interacting with block at (${x}, ${y}, ${z})`);
			const [sx, sy, sz] = this.toSimCoords(x, y, z);

			this.simulationWorld.useBlock(sx, sy, sz);

			const steps = advanceTicks ?? (this.state.autoTickEnabled ? 1 : 20);
			if (steps > 0) {
				this.simulationWorld.run(steps);
				this.state.tickCount = this.simulationWorld.tickCount();
				this.lastTickWallTime = typeof performance !== "undefined" ? performance.now() : Date.now();
			}

			this.checkCustomIoChanges();

			if (this.state.syncMode === "synced") {
				this.emitVisualDeltaFrame();
				this.simulationWorld.bakeTo(this.schematic);
			}

			const updatedSchematic = this.schematic.deepClone();

			this.eventEmitter.emit("blockInteracted", {
				position: [x, y, z],
				tickCount: this.state.tickCount,
			});

			return updatedSchematic;
		} catch (error) {
			SimulationLogger.error("Failed to interact with block:", error);
			return null;
		}
	}

	// ============================================================================
	// AUTO-TICK API
	// ============================================================================

	startAutoTick(): void {
		if (this.state.autoTickEnabled) {
			SimulationLogger.warn("Auto-tick already enabled");
			return;
		}

		this.state.autoTickEnabled = true;
		const tickInterval = 1000 / this.state.tickSpeed;

		this.autoTickInterval = setInterval(() => {
			if (this.isSimulationActive()) {
				this.tick(1, "auto");
			}
		}, tickInterval);

		SimulationLogger.info(`Auto-tick started at ${this.state.tickSpeed} TPS`);
		this.eventEmitter.emit("autoTickStarted", { tickSpeed: this.state.tickSpeed });
	}

	stopAutoTick(): void {
		if (!this.state.autoTickEnabled) {
			return;
		}

		if (this.autoTickInterval) {
			clearInterval(this.autoTickInterval);
			this.autoTickInterval = null;
		}

		this.state.autoTickEnabled = false;
		SimulationLogger.info("Auto-tick stopped");
		this.eventEmitter.emit("autoTickStopped");
	}

	setTickSpeed(ticksPerSecond: number): void {
		this.state.tickSpeed = ticksPerSecond;

		if (this.state.autoTickEnabled) {
			this.stopAutoTick();
			this.startAutoTick();
		}
	}

	// ============================================================================
	// LIFECYCLE
	// ============================================================================

	reset(): void {
		this.stopAutoTick();
		this.state.tickCount = 0;

		if (this.simulationWorld && this.initialCheckpoint !== null) {
			SimulationLogger.info("Resetting simulation to initial checkpoint...");
			this.simulationWorld.restore(this.initialCheckpoint);
			this.changeCursor = this.simulationWorld.changesCount();
			if (this.schematic) {
				this.simulationWorld.bakeTo(this.schematic);
				this.eventEmitter.emit("simulationSynced", {
					tickCount: 0,
					updatedSchematic: this.schematic.deepClone(),
				});
			}
		}

		this.eventEmitter.emit("simulationReset");
	}

	destroy(): void {
		this.stopAutoTick();

		this.schematic?.clearContents();
		this.simulationWorld = null;
		this.schematic = null;
		this.initialCheckpoint = null;
		this.changeCursor = 0;
		this.customIoLastPower.clear();
		this.customIoOriginalBlock.clear();
		this.state.isRunning = false;
		this.state.isRecordingTimeline = false;
		this.state.isRecordingUpdates = false;
		this.state.customIoPositions = [];
		this.customIoCallbacks.clear();

		SimulationLogger.info("Simulation destroyed");
		this.eventEmitter.emit("simulationDestroyed");
	}

	getSchematic(): Schematic | null {
		if (!this.isSimulationActive() || !this.schematic) {
			return null;
		}

		try {
			this.simulationWorld?.bakeTo(this.schematic);
			return this.schematic.deepClone();
		} catch (error) {
			console.error("Failed to get schematic:", error);
			return null;
		}
	}
}
