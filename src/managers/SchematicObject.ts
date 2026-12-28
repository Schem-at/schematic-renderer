// managers/SchematicObject.ts
import * as THREE from "three";
import {
	CircuitBuilder,
	DefinitionRegion,
	ExecutionMode,
	IoType,
	LayoutFunction,
	Schematic,
	SchematicRegions,
	SortStrategy,
	TickSettleMode,
	TickSimulation,
} from "../nucleationExports";
import {
	AIR_BLOCKS,
	extractAllNonAirBlocks,
	extractChunkBlocks,
	extractMergedPaletteAndChunks,
	getAllBlockEntities,
	getBlockNameSafe,
	getBlockWithPropertiesSafe,
	getDimensionsTuple,
	getTightBoundsMaxTuple,
	getTightBoundsMinTuple,
	getTightDimensionsTuple,
	internPaletteEntry,
	parseBlockStateString,
	type ChunkBlockData,
	type PaletteEntry,
} from "../utils/nucleationHelpers";
import { WorldMeshBuilder } from "../WorldMeshBuilder";
import { EventEmitter } from "events";
import { SceneManager } from "./SceneManager";
// Removed unused imports since we're no longer using reactive proxy
import { resetPerformanceMetrics } from "../monitoring";
import { SchematicRenderer } from "../SchematicRenderer";
import type { BlockData } from "../types";
import { performanceMonitor } from "../performance/PerformanceMonitor";
import { SchematicExporter } from "../export/SchematicExporter";
import type { ExportOptions, ExportFormat, ExportResult } from "../types/export";

// Define chunk data interface to fix TypeScript errors

import { EditableRegionHighlight } from "./highlight/EditableRegionHighlight";

export class SchematicObject extends EventEmitter {
	// ... existing imports and properties ...
	public name: string;
	public schematicWrapper: Schematic;
	private schematicRenderer: SchematicRenderer;
	private meshes: THREE.Mesh[] = [];

	private worldMeshBuilder: WorldMeshBuilder;
	private eventEmitter: EventEmitter;
	private sceneManager: SceneManager;
	private chunkMeshes: Map<string, THREE.Object3D[]> = new Map();
	private chunkDimensions: any = {
		chunkWidth: 16,
		chunkHeight: 16,
		chunkLength: 16,
	};

	public id: string;
	public group: THREE.Group;

	// Public properties without underscores
	public position: THREE.Vector3;
	public rotation: THREE.Euler;
	public scale: THREE.Vector3;
	public opacity: number;
	public visible: boolean;

	public meshBoundingBox: [number[], number[]];
	public renderingBounds: {
		min: THREE.Vector3;
		max: THREE.Vector3;
		helper?: THREE.Box3Helper;
		enabled?: boolean;
	};

	// Reactive bounds for direct manipulation
	public bounds: {
		minX: number;
		minY: number;
		minZ: number;
		maxX: number;
		maxY: number;
		maxZ: number;
	};

	private meshesReady: Promise<void>;

	// Cache for dimensions, palette, and per-chunk block maps for O(dirty chunks) live updates
	private _cachedDimensions: [number, number, number] | null = null;
	private _currentPalette: PaletteEntry[] = [];
	private _paletteMap: Map<string, number> = new Map();
	// Map<"cx,cy,cz", Map<packedLocalIndex, paletteIndex>> for fast delta patching & seam aprons
	private _chunkBlockStore: Map<string, Map<number, number>> = new Map();
	private _isDisposed = false;
	private blockEntitiesMap: Map<string, any> | null = null;

	constructor(
		schematicRenderer: SchematicRenderer,
		name: string,
		schematicWrapper: Schematic,
		properties?: Partial<{
			position: THREE.Vector3 | number[];
			rotation: THREE.Euler | number[];
			scale: THREE.Vector3 | number[] | number;
			opacity: number;
			visible: boolean;
			meshBoundingBox?: [number[], number[]];
			renderingBounds?: {
				min: THREE.Vector3 | number[];
				max: THREE.Vector3 | number[];
			};
		}>
	) {
		super();

		this.id = name;
		this.name = name;
		this.schematicWrapper = schematicWrapper;

		this.schematicRenderer = schematicRenderer;
		if (!this.schematicRenderer) {
			throw new Error("SchematicRenderer is required.");
		}
		if (!this.schematicRenderer.worldMeshBuilder) {
			throw new Error("WorldMeshBuilder is required.");
		}
		this.worldMeshBuilder = schematicRenderer.worldMeshBuilder as WorldMeshBuilder;
		this.eventEmitter = schematicRenderer.eventEmitter;
		this.sceneManager = schematicRenderer.sceneManager;

		// Initialize properties with default values
		this.position = new THREE.Vector3();
		this.rotation = new THREE.Euler();
		this.scale = new THREE.Vector3(1, 1, 1);
		this.opacity = 1.0;
		this.visible = properties?.visible ?? true;

		// Set initial properties if provided, avoiding Three.js object conflicts
		if (properties) {
			// Handle Three.js objects carefully
			if (properties.position) {
				if (Array.isArray(properties.position)) {
					this.position.set(properties.position[0], properties.position[1], properties.position[2]);
				} else {
					this.position.copy(properties.position);
				}
			}
			if (properties.rotation) {
				if (Array.isArray(properties.rotation)) {
					this.rotation.set(properties.rotation[0], properties.rotation[1], properties.rotation[2]);
				} else {
					this.rotation.copy(properties.rotation);
				}
			}
			if (properties.scale) {
				if (Array.isArray(properties.scale)) {
					this.scale.set(properties.scale[0], properties.scale[1], properties.scale[2]);
				} else if (typeof properties.scale === "number") {
					this.scale.setScalar(properties.scale);
				} else {
					this.scale.copy(properties.scale);
				}
			}
			if (properties.opacity !== undefined) {
				this.opacity = properties.opacity;
			}
			if (properties.visible !== undefined) {
				this.visible = properties.visible;
			}
		}
		if (this.schematicRenderer.options.chunkSideLength) {
			this.chunkDimensions = {
				chunkWidth: this.schematicRenderer.options.chunkSideLength,
				chunkHeight: this.schematicRenderer.options.chunkSideLength,
				chunkLength: this.schematicRenderer.options.chunkSideLength,
			};
		}

		const schematicDimensions = this.getDimensions();
		const tightDimensions = this.getTightDimensions();

		// Use tight bounds for centering if available, otherwise fall back to allocated dimensions
		const centeringDimensions =
			tightDimensions[0] > 0 && tightDimensions[1] > 0 && tightDimensions[2] > 0
				? tightDimensions
				: schematicDimensions;
		this.position = new THREE.Vector3(
			-centeringDimensions[0] / 2 + 0.5, // Center the schematic
			0.5,
			-centeringDimensions[2] / 2 + 0.5 // Center the schematic
		);

		if (properties?.meshBoundingBox) {
			this.meshBoundingBox = properties.meshBoundingBox;
		} else {
			this.meshBoundingBox = [
				this.position.toArray(),
				this.position
					.clone()
					.add(
						new THREE.Vector3(
							schematicDimensions[0],
							schematicDimensions[1],
							schematicDimensions[2]
						)
					)
					.toArray(),
			];
		}

		// Initialize rendering bounds to the full schematic dimensions
		// But they are disabled by default (they won't be used for culling unless explicitly enabled)
		this.renderingBounds = {
			min: new THREE.Vector3(0, 0, 0),
			max: new THREE.Vector3(
				schematicDimensions[0],
				schematicDimensions[1],
				schematicDimensions[2]
			),
			enabled: false, // Disabled by default
		};

		// Apply custom rendering bounds if provided
		if (properties?.renderingBounds) {
			if (Array.isArray(properties.renderingBounds.min)) {
				this.renderingBounds.min = new THREE.Vector3(
					properties.renderingBounds.min[0],
					properties.renderingBounds.min[1],
					properties.renderingBounds.min[2]
				);
			} else if (properties.renderingBounds.min instanceof THREE.Vector3) {
				this.renderingBounds.min = properties.renderingBounds.min.clone();
			}

			if (Array.isArray(properties.renderingBounds.max)) {
				this.renderingBounds.max = new THREE.Vector3(
					properties.renderingBounds.max[0],
					properties.renderingBounds.max[1],
					properties.renderingBounds.max[2]
				);
			} else if (properties.renderingBounds.max instanceof THREE.Vector3) {
				this.renderingBounds.max = properties.renderingBounds.max.clone();
			}
		}

		// Initialize the reactive bounds property with safe implementation
		const self = this;
		this.bounds = {
			get minX() {
				return self.renderingBounds.min.x;
			},
			set minX(value: number) {
				self.renderingBounds.min.x = value;
				self.updateRenderingBounds();
			},
			get maxX() {
				return self.renderingBounds.max.x;
			},
			set maxX(value: number) {
				self.renderingBounds.max.x = value;
				self.updateRenderingBounds();
			},
			get minY() {
				return self.renderingBounds.min.y;
			},
			set minY(value: number) {
				self.renderingBounds.min.y = value;
				self.updateRenderingBounds();
			},
			get maxY() {
				return self.renderingBounds.max.y;
			},
			set maxY(value: number) {
				self.renderingBounds.max.y = value;
				self.updateRenderingBounds();
			},
			get minZ() {
				return self.renderingBounds.min.z;
			},
			set minZ(value: number) {
				self.renderingBounds.min.z = value;
				self.updateRenderingBounds();
			},
			get maxZ() {
				return self.renderingBounds.max.z;
			},
			set maxZ(value: number) {
				self.renderingBounds.max.z = value;
				self.updateRenderingBounds();
			},
			get enabled() {
				return self.renderingBounds.enabled || false;
			},
			set enabled(value: boolean) {
				self.renderingBounds.enabled = value;
				self.updateRenderingBounds();
				self.showRenderingBoundsHelper(value);
			},
			// Reset to full dimensions
			reset() {
				const dimensions = self.getDimensions();
				self.setRenderingBounds(
					new THREE.Vector3(0, 0, 0),
					new THREE.Vector3(dimensions[0], dimensions[1], dimensions[2])
				);
				return "Reset to full dimensions";
			},
			// Toggle helper visibility
			showHelper(visible = true) {
				self.showRenderingBoundsHelper(visible);
				return `Helper ${visible ? "shown" : "hidden"}`;
			},
			// Apply bounds changes (triggers rebuild)
			apply() {
				self.rebuildMesh();
				return "Bounds applied and mesh rebuilt";
			},
		} as any;

		this.group = new THREE.Group();
		this.group.name = name;

		// Build meshes and other initialization
		this.updateTransform();
		this.sceneManager.add(this.group);
		this.group.visible = this.visible;

		if (this.visible) {
			this.meshesReady = this.buildMeshes();
		} else {
			this.meshesReady = Promise.resolve();
		}

		// Instead of proxying the entire object, set up manual property watchers
		// This avoids interfering with Three.js internal matrix properties
		this.setupPropertyWatchers();
	}

	/**
	 * Set up manual property watchers instead of using reactive proxy
	 * This avoids interference with Three.js internal matrix properties
	 */
	private _propertyWatcherTimer: ReturnType<typeof setTimeout> | null = null;

	/**
	 * Release internal timers and caches. Called automatically by SchematicManager.removeSchematic().
	 */
	public dispose(): void {
		this._isDisposed = true;
		if (this._propertyWatcherTimer !== null) {
			clearTimeout(this._propertyWatcherTimer);
			this._propertyWatcherTimer = null;
		}
		this._chunkBlockStore.clear();
		this._paletteMap.clear();
		this._currentPalette = [];
		this.blockEntitiesMap = null;
		this.chunkMeshes.clear();
		this.meshes = [];
	}

	private setupPropertyWatchers(): void {
		// Store original values for comparison
		let lastPosition = this.position.clone();
		let lastRotation = this.rotation.clone();
		let lastScale = this.scale.clone();
		let lastOpacity = this.opacity;
		let lastVisible = this.visible;

		// Set up property change detection
		const checkForChanges = () => {
			if (this._isDisposed) {
				this._propertyWatcherTimer = null;
				return;
			}
			// Check position
			if (!this.position.equals(lastPosition)) {
				lastPosition = this.position.clone();
				this.updateTransform();
				this.emitPropertyChanged("position", this.position);
			}

			// Check rotation
			if (!this.rotation.equals(lastRotation)) {
				lastRotation = this.rotation.clone();
				this.updateTransform();
				this.emitPropertyChanged("rotation", this.rotation);
			}

			// Check scale
			if (!this.scale.equals(lastScale)) {
				lastScale = this.scale.clone();
				this.updateTransform();
				this.emitPropertyChanged("scale", this.scale);
			}

			// Check opacity
			if (this.opacity !== lastOpacity) {
				lastOpacity = this.opacity;
				this.updateMeshMaterials("opacity");
				this.emitPropertyChanged("opacity", this.opacity);
			}

			// Check visibility
			if (this.visible !== lastVisible) {
				lastVisible = this.visible;
				this.updateMeshVisibility();
				this.emitPropertyChanged("visible", this.visible);
			}

			// Continue checking periodically - use longer interval (250ms) to reduce overhead
			this._propertyWatcherTimer = setTimeout(checkForChanges, 250);
		};

		// Start the change detection loop
		this._propertyWatcherTimer = setTimeout(checkForChanges, 250);
	}

	/**
	 * Get schematic dimensions (allocated space).
	 * Returns [width, height, length] tuple.
	 */
	public getDimensions(): [number, number, number] {
		if (!this._cachedDimensions) {
			this._cachedDimensions = getDimensionsTuple(this.schematicWrapper);
		}
		return this._cachedDimensions;
	}

	/**
	 * Get tight dimensions (actual block content, not pre-allocated space)
	 * Returns [width, height, length] or [0, 0, 0] if no blocks exist
	 */
	public getTightDimensions(): [number, number, number] {
		return getTightDimensionsTuple(this.schematicWrapper);
	}

	/**
	 * Get tight bounding box min coordinates [x, y, z]
	 * Returns null if no non-air blocks have been placed
	 */
	public getTightBoundsMin(): [number, number, number] | null {
		return getTightBoundsMinTuple(this.schematicWrapper);
	}

	/**
	 * Get tight bounding box max coordinates [x, y, z]
	 * Returns null if no non-air blocks have been placed
	 */
	public getTightBoundsMax(): [number, number, number] | null {
		return getTightBoundsMaxTuple(this.schematicWrapper);
	}

	/**
	 * Display detailed performance monitoring results
	 */
	private displayPerformanceResults(sessionData: any): void {
		if (!sessionData) {
			console.warn("displayPerformanceResults called with no data!");
			return;
		}

		// Debug log to check data presence

		// Aggregate metrics from chunk processing data
		let blockCount = 0;
		let meshCount = 0;
		if (sessionData.chunkProcessingData) {
			sessionData.chunkProcessingData.forEach((d: any) => {
				blockCount += d.blockCount || 0;
				meshCount += d.meshCount || 0;
			});
		}

		if (sessionData.breakdown && sessionData.breakdown.length > 0) {
			console.warn("Detailed Breakdown:");
			sessionData.breakdown.forEach((op: any) => {
				console.warn(
					`  - ${op.operationId}: ${op.duration !== undefined ? op.duration.toFixed(2) : "0.00"}ms`
				);
			});
		} else {
			console.warn("No breakdown data available.");
			if (sessionData.timingData) {
				console.log("Raw timing data:", JSON.stringify(sessionData.timingData));
			}
		}
	}

	private emitPropertyChanged(property: string, value: any) {
		this.eventEmitter.emit("schematicPropertyChanged", {
			schematic: this,
			property,
			value,
		});
	}

	private updateTransform(): void {
		this.group.position.copy(this.position);
		this.group.rotation.copy(this.rotation);
		this.group.scale.copy(this.scale);
	}

	public syncTransformFromGroup() {
		this.position.copy(this.group.position);
		this.rotation.copy(this.group.rotation);
		this.scale.copy(this.group.scale);

		// Emit event
		this.emitPropertyChanged("transform", {
			position: this.position,
			rotation: this.rotation,
			scale: this.scale,
		});
	}

	private applyPropertiesToObjects(objects: THREE.Object3D[]) {
		// Determine if the SCHEMATIC ITSELF needs to be faded
		const schematicWantsFade = this.opacity < 1.0;

		objects.forEach((obj) => {
			obj.visible = this.visible;

			if (this.visible) {
				obj.traverse((child) => {
					if (child instanceof THREE.Mesh) {
						child.castShadow = true;
						child.receiveShadow = true;
						child.frustumCulled = true;

						const materials = Array.isArray(child.material) ? child.material : [child.material];

						materials.forEach((mat) => {
							if (mat) {
								// If the schematic is being faded, apply its opacity.
								// Otherwise, let the material keep its original opacity.
								if (schematicWantsFade) {
									mat.opacity = this.opacity;
								}

								// CRITICAL FIX: Only set transparent = true if the schematic
								// is being faded. NEVER set it to false, because that would
								// override materials that are inherently transparent (like glass).
								if (schematicWantsFade) {
									mat.transparent = true;
								}
							}
						});
					}
				});
			}
		});
	}

	/**
	 * Export the schematic using the new modular export system
	 *
	 * @param options Export options including format, quality, and callbacks
	 * @returns Promise resolving to the export result
	 *
	 * @example
	 * // Basic GLB export (recommended)
	 * await schematic.export({ format: 'glb' });
	 *
	 * @example
	 * // Export with options
	 * await schematic.export({
	 *   format: 'gltf',
	 *   quality: 'high',
	 *   normalMode: 'flip',
	 *   filename: 'my_schematic',
	 *   onProgress: (p) => console.log(`${p.progress * 100}%: ${p.message}`)
	 * });
	 */
	public async export(options: ExportOptions = {}): Promise<ExportResult> {
		// Wait for meshes to be ready
		await this.meshesReady;

		const exporter = new SchematicExporter();

		// Set up progress callback to use UI manager if available
		const originalProgress = options.onProgress;
		if (this.schematicRenderer.options.enableProgressBar && this.schematicRenderer.uiManager) {
			this.schematicRenderer.uiManager.showProgressBar(`Exporting ${this.name}`);

			exporter.on("exportProgress", (progress) => {
				this.schematicRenderer.uiManager?.updateProgress(progress.progress, progress.message);
				originalProgress?.(progress);
			});

			exporter.on("exportComplete", () => {
				setTimeout(() => {
					this.schematicRenderer.uiManager?.hideProgressBar();
				}, 1000);
			});

			exporter.on("exportError", () => {
				this.schematicRenderer.uiManager?.hideProgressBar();
			});
		}

		// Merge default options
		const exportOptions: ExportOptions = {
			filename: options.filename || `${this.name}_schematic`,
			format: options.format || "glb",
			quality: options.quality || "high",
			normalMode: options.normalMode || "double-sided", // Default to double-sided for max compatibility
			...options,
		};

		try {
			const result = await exporter.export(this.group, exportOptions);

			// Auto-download if no onComplete callback is provided
			if (!options.onComplete) {
				exporter.download(result);
				// Clean up URL after a delay
				setTimeout(() => exporter.revokeUrl(result), 5000);
			}

			console.log(`Successfully exported schematic "${this.name}" as ${result.filename}`);
			return result;
		} catch (error) {
			console.error("Error exporting schematic:", error);
			throw error;
		}
	}

	/**
	 * Export as GLB (binary GLTF) - recommended for most use cases
	 * @param filename Optional filename (without extension)
	 */
	public async exportAsGLB(filename?: string): Promise<ExportResult> {
		return this.export({
			format: "glb",
			filename: filename || this.name,
		});
	}

	/**
	 * Exports the schematic as a GLTF file
	 * @deprecated Use export() or exportAsGLB() instead for better normal handling
	 * @param options Export options
	 * @returns Promise that resolves when export is complete
	 */
	public async exportAsGLTF(
		options: {
			filename?: string;
			binary?: boolean;
			includeCustomExtensions?: boolean;
			maxTextureSize?: number;
			embedImages?: boolean;
			animations?: THREE.AnimationClip[];
		} = {}
	): Promise<void> {
		// Map old API to new export system
		const format: ExportFormat = options.binary ? "glb" : "gltf";

		await this.export({
			filename: options.filename || `${this.name}_schematic`,
			format,
			includeCustomExtensions: options.includeCustomExtensions,
			maxTextureSize: options.maxTextureSize,
			embedTextures: options.embedImages,
			animations: options.animations,
		});
	}

	private async buildMeshes(): Promise<void> {
		if (!this.visible) {
			return;
		}

		const { meshes, chunkMap } = await this.buildSchematicMeshes(this, this.chunkDimensions);
		this.chunkMeshes = chunkMap;

		// Sign block entities are rendered in a mode-independent pass (the batched/
		// instanced build paths don't process block entities, and signs need both their
		// per-instance NBT text and blockstate facing/rotation).
		try {
			const signMeshes = await this.worldMeshBuilder.buildSignMeshes(this);
			meshes.push(...(signMeshes as THREE.Mesh[]));
		} catch (e) {
			console.warn("[SchematicObject] sign build failed", e);
		}

		// Apply properties to all objects
		this.applyPropertiesToObjects(meshes);

		// Add to group
		meshes.forEach((obj) => {
			this.group.add(obj);
		});

		this.updateTransform(); // This will apply position, rotation, and scale to the group
		this.group.visible = this.visible;
		this.meshes = meshes as THREE.Mesh[]; // Keep for backward compatibility

		this.group.updateMatrixWorld(true);
		this.group.updateWorldMatrix(true, true);

		// Create initial visualizer for rendering bounds
		if (this.sceneManager.schematicRenderer.options.showRenderingBoundsHelper) {
			this.createRenderingBoundsHelper();
		}

		this.sceneManager.schematicRenderer.options.callbacks?.onSchematicRendered?.(this.name);
	}

	// Track chunk building progress
	private reportBuildProgress(
		message: string,
		progress: number,
		totalChunks?: number,
		completedChunks?: number
	) {
		// Only show progress if enabled and UI manager exists
		if (this.schematicRenderer.options.enableProgressBar && this.schematicRenderer.uiManager) {
			// Format detailed progress message if chunks are provided
			let progressMessage = message;
			if (totalChunks !== undefined && completedChunks !== undefined) {
				progressMessage = `${message} (${completedChunks}/${totalChunks} chunks)`;
			}

			// Show progress bar if not already visible
			if (!this.schematicRenderer.uiManager.isProgressBarVisible()) {
				this.schematicRenderer.uiManager.showProgressBar("Building Schematic");
			}

			// Update progress
			this.schematicRenderer.uiManager.updateProgress(progress, progressMessage);

			// Hide when complete
			if (progress >= 1) {
				this.schematicRenderer.uiManager.hideProgressBar();
			}
		}
	}

	public async buildSchematicMeshes(
		schematicObject: SchematicObject,
		chunkDimensions: any = {
			chunkWidth: 16,
			chunkHeight: 16,
			chunkLength: 16,
		},
		buildMode: "immediate" | "incremental" | "instanced" | "batched" = this.schematicRenderer
			.options.meshBuildingMode || "incremental"
	) {
		// Start performance monitoring session
		const sessionId = performanceMonitor.startSession(this.id, buildMode);
		if (this.schematicRenderer.renderManager?.renderer) {
			performanceMonitor.setRenderer(this.schematicRenderer.renderManager.renderer);
		}

		performanceMonitor.startOperation(`schematic-build-${buildMode}`, {
			schematicId: this.id,
			schematicName: this.name,
			buildMode: buildMode,
			chunkDimensions: chunkDimensions,
		});
		performanceMonitor.takeMemorySnapshot(`schematic-build-${buildMode}-start`);

		// Track initial memory state
		const initialMemory = (performance as any).memory
			? (performance as any).memory.usedJSHeapSize
			: 0;

		try {
			let result;
			switch (buildMode) {
				case "immediate":
					result = await this.buildSchematicMeshesImmediate(schematicObject, chunkDimensions);
					break;
				case "incremental":
					result = await this.buildSchematicMeshesIncremental(schematicObject, chunkDimensions);
					break;
				case "instanced":
					result = await this.buildSchematicMeshesInstanced(schematicObject);
					break;
				case "batched":
					// New high-performance batch mode - merges all chunks into a few meshes
					result = await this.buildSchematicMeshesBatched(schematicObject, chunkDimensions);
					break;
				default:
					throw new Error(
						`Invalid build mode: ${buildMode}. Use 'immediate', 'incremental', 'instanced', or 'batched'.`
					);
			}

			// Track final memory state and record detailed metrics
			const finalMemory = (performance as any).memory
				? (performance as any).memory.usedJSHeapSize
				: 0;
			const memoryDelta = finalMemory - initialMemory;
			// Record detailed chunk processing data
			performanceMonitor.recordChunkProcessing({
				chunkId: `${this.id}-complete`,
				chunkCoords: [0, 0, 0],
				processingTime:
					performance.now() - (performanceMonitor as any).getCurrentOperationStartTime?.() || 0,
				blockCount: result.meshes.length,
				meshCount: result.meshes.length,
				memoryUsed: memoryDelta,
				totalVertices: result.meshes.length * 100, // Estimate
				totalIndices: result.meshes.length * 150, // Estimate
				materialGroups: result.meshes.length,
				blockTypes: ["schematic-complete"], // Summary
				renderingPhases: [],
				blockTypeTimings: new Map(),
				geometryStats: {
					facesCulled: 0,
					facesGenerated: result.meshes.length,
					cullingEfficiency: 0,
					averageVerticesPerBlock: 100,
					textureAtlasUsage: [],
				},
				memoryBreakdown: {
					vertexBuffers: memoryDelta * 0.4,
					indexBuffers: memoryDelta * 0.3,
					materials: memoryDelta * 0.1,
					textures: memoryDelta * 0.1,
					other: memoryDelta * 0.1,
				},
			});

			performanceMonitor.takeMemorySnapshot(`schematic-build-${buildMode}-end`);

			// Ensure main operation is closed BEFORE ending session
			performanceMonitor.endOperation(`schematic-build-${buildMode}`);

			// End performance monitoring session and display results
			const sessionData = performanceMonitor.endSession(sessionId);
			if (sessionData) {
				// Gate the console breakdown behind an explicit debug flag — rebuilds
				// fire frequently (e.g. slicer scrubbing) and the table is noisy.
				if (this.schematicRenderer.options.debugOptions?.logBuildPerformance) {
					this.displayPerformanceResults(sessionData);
				}

				// Dispatch event for UI components to react
				if (typeof window !== "undefined") {
					window.dispatchEvent(
						new CustomEvent("schematicRenderComplete", {
							detail: sessionData,
						})
					);
				}
			}

			return result;
		} catch (error) {
			performanceMonitor.endOperation(`schematic-build-${buildMode}`); // Ensure closed on error too
			throw error;
		}
	}

	// TRUE lazy loading - minimal memory footprint

	public async buildSchematicMeshesImmediate(
		schematicObject: SchematicObject,
		chunkDimensions: any = {
			chunkWidth: 16,
			chunkHeight: 16,
			chunkLength: 16,
		}
	): Promise<{
		meshes: THREE.Object3D[];
		chunkMap: Map<string, THREE.Object3D[]>;
	}> {
		const overallStartTime = performance.now();
		const schematic = schematicObject.schematicWrapper;

		// STEP 1: Extract merged palette and chunks via packed Nucleation bridge
		this.reportBuildProgress("Initializing pipeline...", 0.05);

		performanceMonitor.startOperation("Chunk Iterator Creation");
		const { palette, paletteMap, chunks, aprons } = extractMergedPaletteAndChunks(
			schematic,
			chunkDimensions.chunkWidth,
			chunkDimensions.chunkHeight,
			chunkDimensions.chunkLength
		);
		this._currentPalette = palette;
		this._paletteMap = paletteMap;
		this.populateChunkBlockStore(chunks, chunkDimensions);
		performanceMonitor.endOperation("Chunk Iterator Creation");

		performanceMonitor.startOperation("Palette Precomputation");
		await this.worldMeshBuilder.precomputePaletteGeometries(palette);
		performanceMonitor.endOperation("Palette Precomputation");

		this.reportBuildProgress("Creating chunk iterator...", 0.1);

		const totalChunks = chunks.length;

		if (totalChunks === 0) {
			this.reportBuildProgress("Schematic build complete (no chunks)", 1.0, 0, 0);
			return { meshes: [], chunkMap: new Map() };
		}

		const chunkMap: Map<string, THREE.Object3D[]> = new Map();
		const renderingBounds = schematicObject.renderingBounds?.enabled
			? schematicObject.renderingBounds
			: undefined;

		let processedChunkCount = 0;
		let totalMeshCount = 0;
		const progressUpdateInterval = Math.max(1, Math.floor(totalChunks / 20));

		this.reportBuildProgress("Processing chunks with minimal memory...", 0.15, totalChunks, 0);

		performanceMonitor.startOperation("Process All Chunks");

		// Parallel Processing Logic
		const CONCURRENCY_LIMIT = navigator.hardwareConcurrency || 4;
		const activePromises: Promise<void>[] = [];

		// Helper to dispatch a chunk task
		const processChunk = async (chunkData: any) => {
			const { chunk_x, chunk_y, chunk_z, blocks } = chunkData;

			// Bounds culling
			if (renderingBounds?.enabled) {
				const chunkMinX = chunk_x * chunkDimensions.chunkWidth;
				const chunkMinY = chunk_y * chunkDimensions.chunkHeight;
				const chunkMinZ = chunk_z * chunkDimensions.chunkLength;
				const chunkMaxX = chunkMinX + chunkDimensions.chunkWidth;
				const chunkMaxY = chunkMinY + chunkDimensions.chunkHeight;
				const chunkMaxZ = chunkMinZ + chunkDimensions.chunkLength;

				if (
					chunkMaxX < renderingBounds.min.x ||
					chunkMinX > renderingBounds.max.x ||
					chunkMaxY < renderingBounds.min.y ||
					chunkMinY > renderingBounds.max.y ||
					chunkMaxZ < renderingBounds.min.z ||
					chunkMinZ > renderingBounds.max.z
				) {
					processedChunkCount++;
					if (processedChunkCount % progressUpdateInterval === 0) {
						this.reportBuildProgress(
							"Processing chunks (bounds culled)...",
							0.15 + (processedChunkCount / totalChunks) * 0.8,
							totalChunks,
							processedChunkCount
						);
					}
					return;
				}
			}

			// Process chunk (with neighbor apron for seamless cross-chunk culling)
			const chunkMeshes = await this.worldMeshBuilder.getChunkMesh(
				{
					blocks: blocks,
					chunk_x,
					chunk_y,
					chunk_z,
					apronBlocks: aprons.get(`${chunk_x},${chunk_y},${chunk_z}`),
				},
				schematicObject,
				renderingBounds
			);

			processedChunkCount++;

			if (chunkMeshes && chunkMeshes.length > 0) {
				// Store chunk reference for management
				const chunkKey = `${chunk_x},${chunk_y},${chunk_z}`;
				chunkMap.set(chunkKey, chunkMeshes);

				// Apply properties and add to scene
				this.applyPropertiesToObjects(chunkMeshes);
				chunkMeshes.forEach((mesh) => {
					this.group.add(mesh);
				});
				// On-demand rendering: newly-added chunk geometry must trigger a draw.
				this.schematicRenderer.invalidate();

				totalMeshCount += chunkMeshes.length;
			}

			// Update progress occasionally
			if (processedChunkCount % progressUpdateInterval === 0) {
				this.reportBuildProgress(
					"Processing chunks...",
					0.15 + (processedChunkCount / totalChunks) * 0.8,
					totalChunks,
					processedChunkCount
				);
			}
		};

		// Iterate and dispatch tasks
		for (const chunkData of chunks) {
			// Wait if concurrency limit reached
			if (activePromises.length >= CONCURRENCY_LIMIT) {
				await Promise.race(activePromises);
			}

			// Start new task
			const promise = processChunk(chunkData).then(() => {
				// Remove self from active promises
				const idx = activePromises.indexOf(promise);
				if (idx > -1) activePromises.splice(idx, 1);
			});
			activePromises.push(promise);
		}

		// Wait for remaining tasks
		await Promise.all(activePromises);

		performanceMonitor.endOperation("Process All Chunks");

		this.reportBuildProgress("Finalizing scene...", 0.95, totalChunks, processedChunkCount);

		this.group.updateMatrixWorld(true);

		const totalTime = performance.now() - overallStartTime;

		// Return meshes from scene graph (not from accumulator!)
		const finalMeshes = Array.from(this.group.children);

		// Dispatch completion event
		if (typeof window !== "undefined") {
			window.dispatchEvent(
				new CustomEvent("schematicRenderComplete", {
					detail: {
						schematicId: this.id,
						schematicName: this.name,
						totalChunks: totalChunks,
						processedChunks: processedChunkCount,
						buildTimeMs: totalTime,
						meshCount: totalMeshCount,
						optimized: true,
						immediate: true,
						trueLazy: true, // Flag for true lazy loading
					},
				})
			);
		}

		// Log final stats
		const renderer = this.schematicRenderer.renderManager?.renderer;
		if (renderer && renderer.info) {
			console.log(
				`FINAL TRUE LAZY STATS - Draw Calls: ${renderer.info.render.calls}, Tris: ${renderer.info.render.triangles}`
			);
			console.log(
				`Memory - Geometries: ${renderer.info.memory.geometries}, Textures: ${renderer.info.memory.textures}`
			);
		}

		const paletteStats = this.worldMeshBuilder.getPaletteStats();
		console.log(
			`Palette Cache - ${paletteStats.paletteSize} block types, ${(
				paletteStats.memoryEstimate /
				1024 /
				1024
			).toFixed(1)}MB`
		);

		this.reportBuildProgress("TRUE lazy build complete", 1.0, totalChunks, processedChunkCount);

		setTimeout(() => {
			if (this.schematicRenderer.uiManager) {
				this.schematicRenderer.uiManager.hideProgressBar();
			}
		}, 500);

		return { meshes: finalMeshes, chunkMap };
	}

	/**
	 * Build, for every chunk, a flat list of its neighbours' boundary blocks so the
	 * mesher can cull faces that sit on a chunk seam. Runs in a single pass over all
	 * blocks (extract each chunk's 6 boundary planes) plus a cheap assembly pass, so
	 * cost is linear in block count — and it reduces output geometry, which usually
	 * makes large schematics render faster overall.
	 *
	 * Coordinates are world-space; a chunk (cx,cy,cz) spans [cx*W .. cx*W+W-1] etc.
	 * Returns a map of "cx,cy,cz" -> Int32Array of [x, y, z, paletteIndex, …].
	 */
	private computeChunkAprons(
		allChunks: Array<{ chunk_x: number; chunk_y: number; chunk_z: number; blocks: any }>,
		dims: { chunkWidth: number; chunkHeight: number; chunkLength: number }
	): Map<string, Int32Array> {
		const W = dims.chunkWidth;
		const H = dims.chunkHeight;
		const L = dims.chunkLength;
		const key = (cx: number, cy: number, cz: number) => `${cx},${cy},${cz}`;

		const forEachBlock = (
			blocks: any,
			cb: (x: number, y: number, z: number, idx: number) => void
		) => {
			if (blocks instanceof Int32Array) {
				for (let i = 0; i < blocks.length; i += 4) {
					cb(blocks[i], blocks[i + 1], blocks[i + 2], blocks[i + 3]);
				}
			} else if (Array.isArray(blocks)) {
				for (const b of blocks) cb(b[0], b[1], b[2], b[3]);
			}
		};

		type Faces = {
			negX: number[];
			posX: number[];
			negY: number[];
			posY: number[];
			negZ: number[];
			posZ: number[];
		};

		// Pass 1: extract each chunk's six boundary planes.
		const facesByKey = new Map<string, Faces>();
		for (const c of allChunks) {
			const planeNegX = c.chunk_x * W;
			const planePosX = c.chunk_x * W + W - 1;
			const planeNegY = c.chunk_y * H;
			const planePosY = c.chunk_y * H + H - 1;
			const planeNegZ = c.chunk_z * L;
			const planePosZ = c.chunk_z * L + L - 1;
			const f: Faces = { negX: [], posX: [], negY: [], posY: [], negZ: [], posZ: [] };
			forEachBlock(c.blocks, (x, y, z, idx) => {
				if (x === planeNegX) f.negX.push(x, y, z, idx);
				if (x === planePosX) f.posX.push(x, y, z, idx);
				if (y === planeNegY) f.negY.push(x, y, z, idx);
				if (y === planePosY) f.posY.push(x, y, z, idx);
				if (z === planeNegZ) f.negZ.push(x, y, z, idx);
				if (z === planePosZ) f.posZ.push(x, y, z, idx);
			});
			facesByKey.set(key(c.chunk_x, c.chunk_y, c.chunk_z), f);
		}

		// Pass 2: each chunk's apron is the union of its neighbours' facing planes.
		const aprons = new Map<string, Int32Array>();
		for (const c of allChunks) {
			const cx = c.chunk_x;
			const cy = c.chunk_y;
			const cz = c.chunk_z;
			const parts: number[][] = [];
			const add = (k: string, pick: (f: Faces) => number[]) => {
				const f = facesByKey.get(k);
				if (f) parts.push(pick(f));
			};
			add(key(cx + 1, cy, cz), (f) => f.negX);
			add(key(cx - 1, cy, cz), (f) => f.posX);
			add(key(cx, cy + 1, cz), (f) => f.negY);
			add(key(cx, cy - 1, cz), (f) => f.posY);
			add(key(cx, cy, cz + 1), (f) => f.negZ);
			add(key(cx, cy, cz - 1), (f) => f.posZ);

			let total = 0;
			for (const p of parts) total += p.length;
			if (total === 0) continue;

			const apron = new Int32Array(total);
			let offset = 0;
			for (const p of parts) {
				apron.set(p, offset);
				offset += p.length;
			}
			aprons.set(key(cx, cy, cz), apron);
		}

		return aprons;
	}

	// Also fix the incremental version
	public async buildSchematicMeshesIncremental(
		schematicObject: SchematicObject,
		chunkDimensions: any = {
			chunkWidth: 16,
			chunkHeight: 16,
			chunkLength: 16,
		}
	): Promise<{
		meshes: THREE.Object3D[];
		chunkMap: Map<string, THREE.Object3D[]>;
	}> {
		const overallStartTime = performance.now();
		const renderer = this.schematicRenderer.renderManager?.renderer;
		const schematic = schematicObject.schematicWrapper;

		// Initialize pipeline (single-pass chunk + apron extraction)
		const { palette, paletteMap, chunks, aprons } = extractMergedPaletteAndChunks(
			schematic,
			chunkDimensions.chunkWidth,
			chunkDimensions.chunkHeight,
			chunkDimensions.chunkLength
		);
		this._currentPalette = palette;
		this._paletteMap = paletteMap;
		this.populateChunkBlockStore(chunks, chunkDimensions);
		await this.worldMeshBuilder.precomputePaletteGeometries(palette);

		const totalChunks = chunks.length;

		if (totalChunks === 0) {
			this.reportBuildProgress("Schematic build complete (no chunks)", 1.0, 0, 0);
			return { meshes: [], chunkMap: new Map() };
		}

		const chunkMap: Map<string, THREE.Object3D[]> = new Map();
		let totalMeshCount = 0;

		this.reportBuildProgress("Processing optimized chunks...", 0, totalChunks, 0);

		const renderingBounds = schematicObject.renderingBounds?.enabled
			? schematicObject.renderingBounds
			: undefined;

		let processedChunkCount = 0;

		performanceMonitor.startOperation("schematic-build-incremental");
		performanceMonitor.startOperation("Process All Chunks");

		return new Promise(async (resolvePromise, rejectPromise) => {
			try {
				// PERFORMANCE FIX: Batch all worker calls to avoid per-await event loop overhead
				const allChunks: Array<{ chunk_x: number; chunk_y: number; chunk_z: number; blocks: any }> =
					[];

				for (const chunkData of chunks) {
					const { chunk_x, chunk_y, chunk_z, blocks } = chunkData;

					// Bounds culling
					if (renderingBounds?.enabled) {
						const chunkMinX = chunk_x * chunkDimensions.chunkWidth;
						const chunkMinY = chunk_y * chunkDimensions.chunkHeight;
						const chunkMinZ = chunk_z * chunkDimensions.chunkLength;
						const chunkMaxX = chunkMinX + chunkDimensions.chunkWidth;
						const chunkMaxY = chunkMinY + chunkDimensions.chunkHeight;
						const chunkMaxZ = chunkMinZ + chunkDimensions.chunkLength;

						if (
							chunkMaxX < renderingBounds.min.x ||
							chunkMinX > renderingBounds.max.x ||
							chunkMaxY < renderingBounds.min.y ||
							chunkMinY > renderingBounds.max.y ||
							chunkMaxZ < renderingBounds.min.z ||
							chunkMinZ > renderingBounds.max.z
						) {
							continue; // Skip culled chunks
						}
					}

					allChunks.push({ chunk_x, chunk_y, chunk_z, blocks });
				}

				// Reuse single-pass aprons when no bounds clipping altered chunk contents;
				// recompute only when bounds slicing dropped blocks.
				const chunkAprons = renderingBounds?.enabled
					? this.computeChunkAprons(allChunks, chunkDimensions)
					: aprons;

				// Process in batches to avoid overwhelming the worker pool
				const BATCH_SIZE = 8; // Match worker count
				const totalChunksToProcess = allChunks.length;

				for (let batchStart = 0; batchStart < totalChunksToProcess; batchStart += BATCH_SIZE) {
					const batchEnd = Math.min(batchStart + BATCH_SIZE, totalChunksToProcess);
					const batch = allChunks.slice(batchStart, batchEnd);

					// Send all chunks in this batch to workers simultaneously
					const batchPromises = batch.map(({ chunk_x, chunk_y, chunk_z, blocks }) =>
						this.worldMeshBuilder
							.getChunkMesh(
								{
									blocks,
									chunk_x,
									chunk_y,
									chunk_z,
									apronBlocks: chunkAprons.get(`${chunk_x},${chunk_y},${chunk_z}`),
								},
								schematicObject,
								renderingBounds
							)
							.then((meshes) => ({ chunk_x, chunk_y, chunk_z, meshes }))
					);

					// Await entire batch at once - single yield point!
					const batchResults = await Promise.all(batchPromises);

					// Add all batch results to scene
					for (const { chunk_x, chunk_y, chunk_z, meshes } of batchResults) {
						processedChunkCount++;

						if (meshes && meshes.length > 0) {
							const chunkKey = `${chunk_x},${chunk_y},${chunk_z}`;
							chunkMap.set(chunkKey, meshes);

							this.applyPropertiesToObjects(meshes);
							meshes.forEach((mesh) => this.group.add(mesh));
							totalMeshCount += meshes.length;
							// On-demand rendering: trigger a draw for the new chunks.
							this.schematicRenderer.invalidate();
						}
					}

					// Log progress every batch
					console.log(
						`[SceneAdd] batch=${Math.floor(batchStart / BATCH_SIZE) + 1} processed=${processedChunkCount}/${totalChunksToProcess} children=${this.group.children.length}`
					);

					this.reportBuildProgress(
						"Processing chunks...",
						processedChunkCount / totalChunksToProcess,
						totalChunksToProcess,
						processedChunkCount
					);
				}

				// Final render
				if (this.schematicRenderer.renderManager && renderer) {
					const renderStartTime = performance.now();
					this.schematicRenderer.renderManager.render();
					const renderTime = performance.now() - renderStartTime;
					console.log(
						`[RenderTiming] FINAL meshes=${this.group.children.length} renderMs=${renderTime.toFixed(0)}`
					);
				}

				// Complete
				performanceMonitor.endOperation("Process All Chunks");
				this.group.updateMatrixWorld(true);

				const finalMeshes = Array.from(this.group.children);

				if (typeof window !== "undefined") {
					window.dispatchEvent(
						new CustomEvent("schematicRenderComplete", {
							detail: {
								schematicId: this.id,
								schematicName: this.name,
								totalChunks: totalChunks,
								processedChunks: processedChunkCount,
								buildTimeMs: performance.now() - overallStartTime,
								meshCount: totalMeshCount,
								optimized: true,
								incremental: true,
								batchedWorkers: true,
							},
						})
					);
				}

				this.reportBuildProgress("Build complete", 1.0, totalChunks, processedChunkCount);
				performanceMonitor.endOperation("schematic-build-incremental");

				setTimeout(() => {
					if (this.schematicRenderer.uiManager) {
						this.schematicRenderer.uiManager.hideProgressBar();
					}
				}, 800);

				resolvePromise({ meshes: finalMeshes, chunkMap });
			} catch (error) {
				performanceMonitor.endOperation("Process All Chunks");
				performanceMonitor.endOperation("schematic-build-incremental");
				console.error(`[SchematicObject] Error during batched processing:`, error);
				rejectPromise(error);
			}
		});
	}

	/**
	/**
	 * Clip a list of chunks against renderingBounds before they're handed to
	 * the batched worker. `processChunksBatched` doesn't accept bounds, so we
	 * cull whole chunks that fall outside the slice and rewrite the block
	 * Int32Arrays of chunks that overlap.
	 */
	private applyBoundsToChunks(
		chunks: Array<{ blocks: Int32Array; chunk_x: number; chunk_y: number; chunk_z: number }>,
		bounds: { min: THREE.Vector3; max: THREE.Vector3 },
		chunkDimensions: { chunkWidth: number; chunkHeight: number; chunkLength: number }
	): Array<{ blocks: Int32Array; chunk_x: number; chunk_y: number; chunk_z: number }> {
		const out: Array<{ blocks: Int32Array; chunk_x: number; chunk_y: number; chunk_z: number }> =
			[];
		const minX = bounds.min.x;
		const minY = bounds.min.y;
		const minZ = bounds.min.z;
		const maxX = bounds.max.x;
		const maxY = bounds.max.y;
		const maxZ = bounds.max.z;

		for (const c of chunks) {
			const chunkMinX = c.chunk_x * chunkDimensions.chunkWidth;
			const chunkMinY = c.chunk_y * chunkDimensions.chunkHeight;
			const chunkMinZ = c.chunk_z * chunkDimensions.chunkLength;
			const chunkMaxX = chunkMinX + chunkDimensions.chunkWidth;
			const chunkMaxY = chunkMinY + chunkDimensions.chunkHeight;
			const chunkMaxZ = chunkMinZ + chunkDimensions.chunkLength;

			// Whole chunk outside bounds — drop it.
			if (
				chunkMaxX <= minX ||
				chunkMinX >= maxX ||
				chunkMaxY <= minY ||
				chunkMinY >= maxY ||
				chunkMaxZ <= minZ ||
				chunkMinZ >= maxZ
			) {
				continue;
			}

			// Whole chunk inside bounds — keep as-is, no per-block filter.
			if (
				chunkMinX >= minX &&
				chunkMaxX <= maxX &&
				chunkMinY >= minY &&
				chunkMaxY <= maxY &&
				chunkMinZ >= minZ &&
				chunkMaxZ <= maxZ
			) {
				out.push(c);
				continue;
			}

			// Partial overlap — filter the block list.
			const blocks = c.blocks;
			const filtered: number[] = [];
			for (let i = 0; i < blocks.length; i += 4) {
				const x = blocks[i];
				const y = blocks[i + 1];
				const z = blocks[i + 2];
				if (x >= minX && x < maxX && y >= minY && y < maxY && z >= minZ && z < maxZ) {
					filtered.push(x, y, z, blocks[i + 3]);
				}
			}
			if (filtered.length > 0) {
				out.push({
					blocks: new Int32Array(filtered),
					chunk_x: c.chunk_x,
					chunk_y: c.chunk_y,
					chunk_z: c.chunk_z,
				});
			}
		}
		return out;
	}

	/**
	 * High-performance batched build mode
	 *
	 * Processes all chunks through a single worker that accumulates geometry,
	 * then returns just a few merged meshes (one per category: solid, transparent, etc.)
	 *
	 * Benefits:
	 * - Creates only 2-3 THREE.Mesh objects instead of hundreds
	 * - Drastically reduces main thread work
	 * - Best for large schematics where mesh count is the bottleneck
	 */
	public async buildSchematicMeshesBatched(
		schematicObject: SchematicObject,
		chunkDimensions: any = {
			chunkWidth: 16,
			chunkHeight: 16,
			chunkLength: 16,
		}
	): Promise<{
		meshes: THREE.Object3D[];
		chunkMap: Map<string, THREE.Object3D[]>;
	}> {
		const overallStartTime = performance.now();
		const schematic = schematicObject.schematicWrapper;

		// STEP 1 & 2: Extract palette and chunks via packed Nucleation bridge
		this.reportBuildProgress("Initializing batched pipeline...", 0.05);

		performanceMonitor.startOperation("Chunk Iterator Creation");
		const { palette, paletteMap, chunks, aprons } = extractMergedPaletteAndChunks(
			schematic,
			chunkDimensions.chunkWidth,
			chunkDimensions.chunkHeight,
			chunkDimensions.chunkLength
		);
		this._currentPalette = palette;
		this._paletteMap = paletteMap;
		this.populateChunkBlockStore(chunks, chunkDimensions);
		performanceMonitor.endOperation("Chunk Iterator Creation");

		performanceMonitor.startOperation("Palette Precomputation");
		await this.worldMeshBuilder.precomputePaletteGeometries(palette);
		performanceMonitor.endOperation("Palette Precomputation");

		const totalChunks = chunks.length;

		if (totalChunks === 0) {
			this.reportBuildProgress("Schematic build complete (no chunks)", 1.0, 0, 0);
			return { meshes: [], chunkMap: new Map() };
		}

		// STEP 3: Collect non-empty chunk data
		this.reportBuildProgress("Collecting chunk data...", 0.15, totalChunks, 0);

		const allChunks = chunks.filter((chunkData) => chunkData.blocks.length > 0);

		// Apply rendering bounds: drop whole chunks that don't intersect, and
		// filter individual blocks in chunks that overlap the slice. The
		// batched worker path doesn't accept renderingBounds, so we strip
		// the blocks here before they ever leave the main thread.
		const bounds = schematicObject.renderingBounds?.enabled
			? schematicObject.renderingBounds
			: undefined;
		const chunksToProcess: Array<{
			blocks: Int32Array;
			chunk_x: number;
			chunk_y: number;
			chunk_z: number;
			apronBlocks?: Int32Array;
		}> = bounds ? this.applyBoundsToChunks(allChunks, bounds, chunkDimensions) : allChunks;

		// Reuse single-pass aprons unless renderingBounds sliced individual blocks
		const chunkAprons = bounds ? this.computeChunkAprons(chunksToProcess, chunkDimensions) : aprons;
		for (const c of chunksToProcess) {
			c.apronBlocks = chunkAprons.get(`${c.chunk_x},${c.chunk_y},${c.chunk_z}`);
		}

		// STEP 4: Process all chunks in batch mode
		this.reportBuildProgress("Processing chunks in BATCH mode...", 0.2, totalChunks, 0);
		performanceMonitor.startOperation("Process All Chunks");

		let processedCount = 0;
		const batchedMeshes = await this.worldMeshBuilder.processChunksBatched(
			chunksToProcess,
			(processed, total) => {
				processedCount = processed;
				const progress = 0.2 + (processed / total) * 0.7;
				this.reportBuildProgress(`Batch processing chunks...`, progress, total, processed);
			}
		);

		performanceMonitor.endOperation("Process All Chunks");

		// STEP 5: Add meshes to scene
		this.reportBuildProgress(
			"Adding batched meshes to scene...",
			0.95,
			totalChunks,
			processedCount
		);

		// Add meshes progressively to avoid GPU upload freeze
		// Each mesh addition triggers GPU buffer upload, so we spread them out
		const MESHES_PER_FRAME = 2; // Add 2 meshes per frame
		for (let i = 0; i < batchedMeshes.length; i += MESHES_PER_FRAME) {
			const batch = batchedMeshes.slice(i, i + MESHES_PER_FRAME);
			for (const mesh of batch) {
				this.group.add(mesh);
			}

			// Force GPU upload by rendering, then yield
			if (this.schematicRenderer.renderManager) {
				this.schematicRenderer.renderManager.render();
			}

			// Let browser breathe - use RAF for real frame timing
			if (i + MESHES_PER_FRAME < batchedMeshes.length) {
				await new Promise<void>((r) => requestAnimationFrame(() => r()));
			}
		}

		this.group.updateMatrixWorld(true);

		const totalTime = performance.now() - overallStartTime;

		this.reportBuildProgress("Build complete!", 1.0, totalChunks, processedCount);

		// Dispatch completion event
		if (typeof window !== "undefined") {
			setTimeout(() => {
				window.dispatchEvent(
					new CustomEvent("schematicRenderComplete", {
						detail: {
							schematicId: this.id,
							schematicName: this.name,
							totalChunks,
							processedChunks: processedCount,
							buildTimeMs: totalTime,
							meshCount: batchedMeshes.length,
							optimized: true,
							batched: true,
						},
					})
				);
			}, 100);
		}

		return {
			meshes: batchedMeshes,
			chunkMap: new Map([["batched", batchedMeshes]]),
		};
	}

	public async buildSchematicMeshesInstanced(schematicObject: SchematicObject): Promise<{
		meshes: THREE.Object3D[];
		chunkMap: Map<string, THREE.Object3D[]>;
	}> {
		const overallStartTime = performance.now();

		// Initialize instanced rendering
		const { palette, blocks } = extractAllNonAirBlocks(this.schematicWrapper);
		this._currentPalette = palette;
		await this.worldMeshBuilder.precomputePaletteGeometries(palette);

		this.worldMeshBuilder.enableInstancedRendering(this.group, true);

		// Render entire schematic using instanced rendering
		await this.worldMeshBuilder.renderSchematicInstanced(schematicObject, blocks);

		const totalTime = performance.now() - overallStartTime;

		// Return instanced meshes from scene graph
		const instancedMeshes = Array.from(this.group.children);

		// Dispatch completion event
		if (typeof window !== "undefined") {
			window.dispatchEvent(
				new CustomEvent("schematicRenderComplete", {
					detail: {
						schematicId: this.id,
						schematicName: this.name,
						buildTimeMs: totalTime,
						meshCount: instancedMeshes.length,
						optimized: true,
						instanced: true, // Flag for instanced rendering
					},
				})
			);
		}

		return { meshes: instancedMeshes, chunkMap: new Map() };
	}

	/**
	 * Creates or updates the rendering bounds helper visualization
	 */
	private createRenderingBoundsHelper(visible: boolean = true): void {
		// Update the visualizer if it exists
		if (this.renderingBounds.helper) {
			this.group.remove(this.renderingBounds.helper);
		}

		if (visible && this.renderingBounds.enabled) {
			// Create a box to represent the rendering bounds
			const box = new THREE.Box3(
				this.renderingBounds.min.clone().add(new THREE.Vector3(-0.5, -0.5, -0.5)),
				this.renderingBounds.max.clone().add(new THREE.Vector3(-0.5, -0.5, -0.5))
			);

			// Create a box helper to visualize the bounds
			const helper = new THREE.Box3Helper(box, new THREE.Color(0x00ff00));
			this.renderingBounds.helper = helper;
			this.group.add(helper);
		} else {
			this.renderingBounds.helper = undefined;
		}
	}

	/**
	 * Sets the rendering bounds for this schematic
	 * @param min Minimum coordinates for rendering
	 * @param max Maximum coordinates for rendering
	 * @param showHelper Whether to show a visual helper for the bounds
	 */
	public setRenderingBounds(
		min: THREE.Vector3 | number[],
		max: THREE.Vector3 | number[],
		showHelper: boolean = true
	): void {
		// Convert arrays to Vector3 if needed
		if (Array.isArray(min)) {
			min = new THREE.Vector3(min[0], min[1], min[2]);
		}
		if (Array.isArray(max)) {
			max = new THREE.Vector3(max[0], max[1], max[2]);
		}

		// Update the rendering bounds
		this.renderingBounds.min = min.clone();
		this.renderingBounds.max = max.clone();

		// Create/update the visualizer if requested
		this.createRenderingBoundsHelper(showHelper);

		// Rebuild mesh to apply the rendering bounds
		this.rebuildMesh();
	}

	/**
	 * Updates rendering bounds without triggering rebuild - just emits change event
	 */
	private updateRenderingBounds(): void {
		// Just emit change event, don't rebuild automatically
		this.emitPropertyChanged("renderingBounds", {
			min: this.renderingBounds.min.toArray(),
			max: this.renderingBounds.max.toArray(),
			enabled: this.renderingBounds.enabled,
		});
	}

	/**
	 * Shows or hides the rendering bounds helper
	 * @param visible Whether the helper should be visible
	 */
	public showRenderingBoundsHelper(visible: boolean): void {
		this.createRenderingBoundsHelper(visible);
	}

	/**
	 * Resets the rendering bounds to include the full schematic
	 */
	public resetRenderingBounds(): void {
		const dimensions = this.getDimensions();
		this.setRenderingBounds(
			new THREE.Vector3(0, 0, 0),
			new THREE.Vector3(dimensions[0], dimensions[1], dimensions[2])
		);
	}

	public async getMeshes(): Promise<THREE.Object3D[]> {
		await this.meshesReady;
		return Array.from(this.group.children);
	}

	// Update chunk management methods to handle Object3D
	public getChunkObjectsAt(
		chunkX: number,
		chunkY: number,
		chunkZ: number
	): THREE.Object3D[] | null {
		const key = `${chunkX},${chunkY},${chunkZ}`;
		return this.chunkMeshes.get(key) || null;
	}

	public setChunkObjectsAt(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		objects: THREE.Object3D[]
	) {
		const key = `${chunkX},${chunkY},${chunkZ}`;
		this.chunkMeshes.set(key, objects);
	}

	// Keep the old method names for backward compatibility
	public getChunkMeshAt(chunkX: number, chunkY: number, chunkZ: number): THREE.Mesh[] | null {
		return this.getChunkObjectsAt(chunkX, chunkY, chunkZ) as THREE.Mesh[] | null;
	}

	public setChunkMeshAt(chunkX: number, chunkY: number, chunkZ: number, meshes: THREE.Mesh[]) {
		this.setChunkObjectsAt(chunkX, chunkY, chunkZ, meshes);
	}

	// Optimized material update method
	private updateMeshMaterials(property: "opacity") {
		const needsTransparency = this.opacity < 1.0;

		this.group.traverse((child) => {
			if (child instanceof THREE.Mesh) {
				const materials = Array.isArray(child.material) ? child.material : [child.material];

				materials.forEach((mat) => {
					if (mat) {
						mat.opacity = this.opacity;
						mat.transparent = needsTransparency;
					}
				});
			}
		});
		// Emit event if necessary
		this.emitPropertyChanged("material", { property, value: this.opacity });
	}

	private updateMeshVisibility() {
		this.group.visible = this.visible;
		// Emit event if necessary
		this.emitPropertyChanged("visibility", this.visible);
	}

	public async updateMesh() {
		// Remove old meshes from the scene
		this.meshes.forEach((mesh) => {
			this.group.remove(mesh);
			mesh.geometry.dispose();
			if (Array.isArray(mesh.material)) {
				mesh.material.forEach((material) => material.dispose());
			} else {
				mesh.material.dispose();
			}
		});

		// Clear chunk meshes
		this.chunkMeshes.clear();
		if (this.visible) {
			await this.buildMeshes();
		}
	}

	public async rebuildMesh() {
		performanceMonitor.startOperation(`rebuildMesh-${this.name}`);

		// Show progress bar if enabled in renderer options
		const renderer = this.sceneManager?.schematicRenderer;
		if (renderer?.options.enableProgressBar && renderer.uiManager) {
			renderer.uiManager.showProgressBar(`Rebuilding ${this.name}`);
			renderer.uiManager.updateProgress(0.1, "Disposing old meshes...");
		}

		// Remove old meshes from the scene
		this.meshes.forEach((mesh) => {
			this.group.remove(mesh as THREE.Object3D);
			mesh.geometry?.dispose();
			if (Array.isArray(mesh.material)) {
				mesh.material.forEach((material) => material?.dispose());
			} else {
				mesh.material?.dispose();
			}
		});

		// Also clear ALL children from the group, EXCEPT regions
		// Create a copy of children to iterate over safely
		const children = [...this.group.children];
		let removedCount = 0;

		for (const child of children) {
			// Skip regions - regions are parented to the schematic group and have names starting with "region_"
			// We check 'name' because 'id' is an internal three.js integer
			if (child.name && child.name.startsWith("region_")) {
				continue;
			}

			this.group.remove(child);
			removedCount++;
			if (child instanceof THREE.Mesh) {
				child.geometry?.dispose();
				if (Array.isArray(child.material)) {
					child.material.forEach((m) => m?.dispose());
				} else {
					child.material?.dispose();
				}
			}
		}

		// Clear chunk meshes and update progress
		this.chunkMeshes.clear();
		this.meshes = [];

		if (renderer?.options.enableProgressBar && renderer.uiManager) {
			renderer.uiManager.updateProgress(0.2, "Building new meshes...");
		}

		// Build new meshes if visible
		if (this.visible) {
			await this.buildMeshes();
		}

		// Hide progress bar when complete
		if (renderer?.options.enableProgressBar && renderer.uiManager) {
			renderer.uiManager.hideProgressBar();
		}

		performanceMonitor.endOperation(`rebuildMesh-${this.name}`);
	}

	public getSchematicWrapper(): Schematic {
		return this.schematicWrapper;
	}

	public getRegions(): EditableRegionHighlight[] {
		return this.schematicRenderer.regionManager?.getRegionsForSchematic(this.id) || [];
	}

	public getRegion(name: string): EditableRegionHighlight | undefined {
		// First try scoped name
		const scopedName = `${this.id}_${name}`;
		const region = this.schematicRenderer.regionManager?.getRegion(scopedName);
		if (region) return region;

		// Fallback to raw name if user created it manually without scoping
		return this.schematicRenderer.regionManager?.getRegion(name);
	}

	public createRegion(
		name: string,
		min: { x: number; y: number; z: number },
		maxOrOptions?: { x: number; y: number; z: number } | { color?: number; opacity?: number },
		options?: { color?: number; opacity?: number }
	): EditableRegionHighlight {
		const scopedName = `${this.id}_${name}`;

		let max: { x: number; y: number; z: number };
		let finalOptions = options;

		// Check if 3rd argument (maxOrOptions) is a point (has x, y, z)
		if (
			maxOrOptions &&
			typeof maxOrOptions === "object" &&
			"x" in maxOrOptions &&
			"y" in maxOrOptions &&
			"z" in maxOrOptions
		) {
			max = maxOrOptions as { x: number; y: number; z: number };
		} else {
			// It's options or undefined, so default max to min (single block region)
			max = min;
			// If it's defined (options), use it as options
			if (maxOrOptions) {
				finalOptions = maxOrOptions as { color?: number; opacity?: number };
			}
		}

		return this.schematicRenderer.regionManager!.createRegion(
			scopedName,
			min,
			max,
			this.id,
			finalOptions
		);
	}

	// ========================================================================
	// Definition Region Methods
	// ========================================================================

	/**
	 * Track whether definition regions are currently visible for this schematic
	 */
	private _definitionRegionsVisible: boolean = false;

	/**
	 * Whether definition regions from schematic metadata are currently visible
	 */
	public get definitionRegionsVisible(): boolean {
		return this._definitionRegionsVisible;
	}

	/**
	 * Load definition regions from this schematic's metadata.
	 * Definition regions are stored in NucleationDefinitions metadata,
	 * typically created via CircuitBuilder, Insign, or direct API calls.
	 *
	 * @param autoShow - Whether to immediately show the regions (default: true based on renderer options)
	 * @returns Array of created region names
	 */
	public loadDefinitionRegions(autoShow?: boolean): string[] {
		if (!this.schematicRenderer.regionManager) {
			console.warn(
				"[SchematicObject] RegionManager not available, cannot load definition regions."
			);
			return [];
		}

		const shouldShow =
			autoShow ?? this.schematicRenderer.options.definitionRegionOptions?.showOnLoad ?? true;
		const regionNames = this.schematicRenderer.regionManager.loadDefinitionRegionsFromSchematic(
			this.id,
			shouldShow
		);

		this._definitionRegionsVisible = shouldShow && regionNames.length > 0;

		return regionNames;
	}

	/**
	 * Show all definition regions for this schematic
	 */
	public showDefinitionRegions(): void {
		this.schematicRenderer.regionManager?.showDefinitionRegions(this.id);
		this._definitionRegionsVisible = true;
	}

	/**
	 * Hide all definition regions for this schematic
	 */
	public hideDefinitionRegions(): void {
		this.schematicRenderer.regionManager?.hideDefinitionRegions(this.id);
		this._definitionRegionsVisible = false;
	}

	/**
	 * Toggle visibility of all definition regions for this schematic
	 * @returns The new visibility state
	 */
	public toggleDefinitionRegions(): boolean {
		const isVisible =
			this.schematicRenderer.regionManager?.toggleDefinitionRegions(this.id) ?? false;
		this._definitionRegionsVisible = isVisible;
		return isVisible;
	}

	/**
	 * Check if this schematic has any definition regions loaded
	 */
	public hasDefinitionRegions(): boolean {
		return this.schematicRenderer.regionManager?.hasDefinitionRegions(this.id) ?? false;
	}

	/**
	 * Get the names of all definition regions for this schematic
	 */
	public getDefinitionRegionNames(): string[] {
		// First get regions from schematic wrapper metadata
		const metadataRegions = JSON.parse(SchematicRegions.namesJson(this.schematicWrapper));
		return Array.isArray(metadataRegions) ? metadataRegions : [];
	}

	/**
	 * Get a definition region by its original name (from schematic metadata).
	 * Returns the EditableRegionHighlight if loaded, or undefined.
	 */
	public getDefinitionRegion(name: string): EditableRegionHighlight | undefined {
		const scopedName = `${this.id}_defRegion_${name}`;
		return this.schematicRenderer.regionManager?.getRegion(scopedName);
	}

	/**
	 * Remove all loaded definition regions for this schematic
	 */
	public removeDefinitionRegions(): void {
		this.schematicRenderer.regionManager?.removeDefinitionRegions(this.id);
		this._definitionRegionsVisible = false;
	}

	/**
	 * Creates a callable JavaScript function from this schematic using region-based IO.
	 * This allows you to treat the schematic as a black-box function in JS.
	 *
	 * @param inputs List of input definitions
	 * @param outputs List of output definitions
	 * @returns A callable object to run the circuit
	 */
	public createCircuitFunction(
		inputs: Array<{
			name: string;
			bits: number;
			region:
				| { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } }
				| string
				| DefinitionRegion;
			signed?: boolean;
			mode?: "binary" | "signal";
			blockFilter?: string | string[];
			sort?: string | SortStrategy;
		}>,
		outputs: Array<{
			name: string;
			bits: number;
			region:
				| { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } }
				| string
				| DefinitionRegion;
			signed?: boolean;
			mode?: "binary" | "signal";
			blockFilter?: string | string[];
			sort?: string | SortStrategy;
		}>
	) {
		// 1. Build the Circuit using CircuitBuilder
		const builder = CircuitBuilder.create(this.schematicWrapper);

		// Helper to resolve region to flat [x, y, z, ...] positions
		const resolveRegionPositions = (
			region:
				| { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } }
				| string
				| DefinitionRegion,
			filters?: string | string[]
		): number[] => {
			let defRegion: DefinitionRegion;

			if (region instanceof DefinitionRegion) {
				defRegion = region;
			} else if (typeof region === "string") {
				// Try using getRegion to handle scoping automatically
				const regionObj = this.getRegion(region);
				if (!regionObj) {
					throw new Error(`Region '${region}' not found in RegionManager`);
				}
				// Use the region's native conversion method, passing the schematic for filtering
				defRegion = regionObj.toDefinitionRegion(this.schematicWrapper);
			} else {
				// It's a simple bounds object
				defRegion = DefinitionRegion.fromBounds(
					region.min.x,
					region.min.y,
					region.min.z,
					region.max.x,
					region.max.y,
					region.max.z
				);
			}

			if (filters) {
				const filterList = Array.isArray(filters) ? filters : [filters];
				if (filterList.length > 0) {
					// Apply first filter
					const filteredRegion = defRegion.filterByBlock(this.schematicWrapper, filterList[0]);

					// Apply subsequent filters and union results (OR logic)
					for (let i = 1; i < filterList.length; i++) {
						const nextFiltered = defRegion.filterByBlock(this.schematicWrapper, filterList[i]);
						filteredRegion.unionInto(nextFiltered);
					}

					defRegion = filteredRegion;
				}
			}

			return JSON.parse(defRegion.positionsJson()) as number[];
		};

		// Helper to resolve sort strategy
		const resolveSort = (sort?: string | SortStrategy): SortStrategy | undefined => {
			if (!sort) return undefined;
			if (sort instanceof SortStrategy) return sort;
			if (typeof sort === "string") {
				return SortStrategy.fromString(sort);
			}
			return undefined;
		};

		// Add Inputs
		for (const input of inputs) {
			// If using signal mode (packed4), force bits to be at least 4 to match layout expectations
			const effectiveBits = input.mode === "signal" && input.bits < 4 ? 4 : input.bits;

			const type = input.signed
				? IoType.signedInt(effectiveBits)
				: IoType.unsignedInt(effectiveBits);

			const regionPositions = resolveRegionPositions(input.region, input.blockFilter);
			const sortStrategy = resolveSort(input.sort);

			if (input.mode === "signal") {
				const layout = LayoutFunction.packed4();
				if (sortStrategy) {
					builder.withInputSorted(input.name, type, layout, regionPositions, sortStrategy);
				} else {
					builder.withInput(input.name, type, layout, regionPositions);
				}
			} else {
				// Use Auto for default/binary mode
				if (sortStrategy) {
					builder.withInputAutoSorted(input.name, type, regionPositions, sortStrategy);
				} else {
					builder.withInputAuto(input.name, type, regionPositions);
				}
			}
		}

		// Add Outputs
		for (const output of outputs) {
			// If using signal mode (packed4), force bits to be at least 4 to match layout expectations
			const effectiveBits = output.mode === "signal" && output.bits < 4 ? 4 : output.bits;

			const type = output.signed
				? IoType.signedInt(effectiveBits)
				: IoType.unsignedInt(effectiveBits);

			const regionPositions = resolveRegionPositions(output.region, output.blockFilter);
			const sortStrategy = resolveSort(output.sort);

			if (output.mode === "signal") {
				const layout = LayoutFunction.packed4();
				if (sortStrategy) {
					builder.withOutputSorted(output.name, type, layout, regionPositions, sortStrategy);
				} else {
					builder.withOutput(output.name, type, layout, regionPositions);
				}
			} else {
				// Use Auto for default/binary mode
				if (sortStrategy) {
					builder.withOutputAutoSorted(output.name, type, regionPositions, sortStrategy);
				} else {
					builder.withOutputAuto(output.name, type, regionPositions);
				}
			}
		}

		// Build directly to executor
		const executor = builder.build();

		// 4. Return the Interface
		return {
			run: (
				inputValues: Record<string, number | boolean>,
				maxTicks = 1000,
				mode: "stable" | "fixed" = "stable"
			) => {
				// Sanitize inputs: Convert booleans to numbers (1/0)
				const sanitizedInputs: Record<string, number> = {};
				for (const [key, val] of Object.entries(inputValues)) {
					sanitizedInputs[key] = typeof val === "boolean" ? (val ? 1 : 0) : val;
				}

				const executionMode =
					mode === "fixed"
						? ExecutionMode.fixedTicks(maxTicks)
						: ExecutionMode.untilStable(2, maxTicks);

				const rawResult = JSON.parse(
					executor.execute(JSON.stringify(sanitizedInputs), executionMode)
				) as {
					outputs: Record<string, any>;
					ticks_elapsed: number;
					condition_met: boolean;
				};
				const unwrappedOutputs: Record<string, any> = {};
				for (const [key, val] of Object.entries(rawResult.outputs ?? {})) {
					unwrappedOutputs[key] =
						val && typeof val === "object" && "value" in val ? val.value : val;
				}
				return {
					...rawResult,
					outputs: unwrappedOutputs,
				};
			},
			reset: () => executor.reset(),
			sync: async () => {
				const updatedSchematic = executor.syncToSchematic();
				// Update the wrapper reference to the new state
				this.schematicWrapper = updatedSchematic;
				// Rebuild visuals
				await this.rebuildMesh();
			},
			executor,
		};
	}

	public getBlockEntitiesMap(): Map<string, any> {
		if (this.blockEntitiesMap === null) {
			this.blockEntitiesMap = new Map();
			const entities = getAllBlockEntities(this.schematicWrapper);
			for (const entity of entities) {
				const key = `${entity.position[0]},${entity.position[1]},${entity.position[2]}`;
				this.blockEntitiesMap.set(key, entity);
			}
		}
		return this.blockEntitiesMap;
	}

	public async setBlockNoRebuild(position: THREE.Vector3 | number[], blockType: string) {
		// performanceMonitor.startOperation("setBlockNoRebuild"); // Too much overhead for bulk operations
		if (Array.isArray(position)) {
			position = new THREE.Vector3(position[0], position[1], position[2]);
		}

		this.schematicWrapper.setBlock(position.x, position.y, position.z, blockType);

		// Invalidate cached dimensions since we modified the schematic
		this._cachedDimensions = null;
		this.blockEntitiesMap = null;

		// performanceMonitor.endOperation("setBlockNoRebuild");
	}

	public async setBlockWithNbt(
		position: THREE.Vector3 | number[],
		blockType: string,
		nbtData: Record<string, string>
	) {
		performanceMonitor.startOperation("setBlockWithNbt");
		if (Array.isArray(position)) {
			position = new THREE.Vector3(position[0], position[1], position[2]);
		}

		this.schematicWrapper.setBlockWithNbt(
			position.x,
			position.y,
			position.z,
			blockType,
			JSON.stringify(nbtData)
		);
		this._cachedDimensions = null;
		this.blockEntitiesMap = null;
		performanceMonitor.endOperation("setBlockWithNbt");
	}

	/**
	 * Compiles Insign annotations from sign blocks in the schematic
	 * @returns Raw Insign data (DslMap) or null if compilation fails
	 */
	public compileInsign(): any {
		try {
			return JSON.parse(this.schematicWrapper.compileInsignJson());
		} catch (e) {
			console.warn("[SchematicObject] Insign compilation failed:", e);
			return null;
		}
	}

	public async setBlock(position: THREE.Vector3 | number[], blockType: string) {
		if (Array.isArray(position)) {
			position = new THREE.Vector3(position[0], position[1], position[2]);
		}
		await this.setBlockNoRebuild(position, blockType);

		await this.rebuildChunkAtPosition(position);
	}

	// Optimized batch block setting
	public async setBlocks(blocks: [THREE.Vector3 | number[], string][]) {
		const affectedChunks = new Set<string>();
		let startTime = performance.now();
		performanceMonitor.startOperation("setBlocks");
		console.log("Setting blocks");
		resetPerformanceMetrics();

		// Batch all block updates first
		for (let [position, blockType] of blocks) {
			if (Array.isArray(position)) {
				position = new THREE.Vector3(position[0], position[1], position[2]);
			}
			await this.setBlockNoRebuild(position, blockType);
			const chunkCoords = this.getChunkCoordinates(position);
			affectedChunks.add(`${chunkCoords.x},${chunkCoords.y},${chunkCoords.z}`);
		}
		console.log("Blocks set");
		performanceMonitor.endOperation("setBlocks");
		console.log("Time to set blocks:", performance.now() - startTime + "ms");

		startTime = performance.now();
		console.log("Rebuilding chunks");

		// Rebuild all affected chunks in parallel
		const rebuildPromises: Promise<void>[] = [];
		for (const chunk of affectedChunks) {
			const [chunkX, chunkY, chunkZ] = chunk.split(",").map((v) => parseInt(v));
			rebuildPromises.push(this.rebuildChunk(chunkX, chunkY, chunkZ));
		}

		// Wait for all chunks to rebuild
		await Promise.all(rebuildPromises);
		console.log("Chunks rebuilt in", performance.now() - startTime + "ms");
	}

	public async copyRegionFromSchematic(
		sourceSchematicName: string,
		sourceMin?: THREE.Vector3 | number[],
		sourceMax?: THREE.Vector3 | number[],
		targetPosition?: THREE.Vector3 | number[],
		excludeBlocks?: string[],
		rebuild: boolean = false
	) {
		const sourceSchematic =
			this.sceneManager?.schematicRenderer?.schematicManager?.getSchematic(sourceSchematicName);
		if (!sourceSchematic) {
			throw new Error(`Schematic ${sourceSchematicName} not found`);
		}
		if (Array.isArray(sourceMin)) {
			sourceMin = new THREE.Vector3(sourceMin[0], sourceMin[1], sourceMin[2]);
		}
		if (Array.isArray(sourceMax)) {
			sourceMax = new THREE.Vector3(sourceMax[0], sourceMax[1], sourceMax[2]);
		}
		if (Array.isArray(targetPosition)) {
			targetPosition = new THREE.Vector3(targetPosition[0], targetPosition[1], targetPosition[2]);
		}

		const sourceDimensions = sourceSchematic.getDimensions();

		if (!sourceMin) {
			sourceMin = new THREE.Vector3(0, 0, 0);
		}
		if (!sourceMax) {
			sourceMax = new THREE.Vector3(
				sourceDimensions[0] - 1,
				sourceDimensions[1] - 1,
				sourceDimensions[2] - 1
			);
		}

		if (!targetPosition) {
			targetPosition = new THREE.Vector3(0, 0, 0);
		}

		if (!excludeBlocks) {
			excludeBlocks = [];
		}

		this.schematicWrapper.copyRegion(
			sourceSchematic.schematicWrapper,
			sourceMin.x,
			sourceMin.y,
			sourceMin.z,
			sourceMax.x,
			sourceMax.y,
			sourceMax.z,
			targetPosition.x,
			targetPosition.y,
			targetPosition.z,
			JSON.stringify(excludeBlocks)
		);
		this._cachedDimensions = null;
		this.blockEntitiesMap = null;

		if (rebuild) {
			await this.rebuildMesh();
		}
	}

	public getBlock(position: THREE.Vector3 | number[]): string | undefined {
		if (Array.isArray(position)) {
			position = new THREE.Vector3(position[0], position[1], position[2]);
		}
		return getBlockNameSafe(this.schematicWrapper, position.x, position.y, position.z);
	}

	public debugBlock(position: THREE.Vector3 | { x: number; y: number; z: number }) {
		const x = Math.floor(position.x);
		const y = Math.floor(position.y);
		const z = Math.floor(position.z);

		console.log(`🔍 Debug Block at (${x}, ${y}, ${z}):`);
		const blockType = getBlockNameSafe(this.schematicWrapper, x, y, z);
		console.log(`Type: ${blockType}`);

		try {
			const blockState = getBlockWithPropertiesSafe(this.schematicWrapper, x, y, z);
			if (blockState) {
				console.log(`Properties:`, blockState.properties);
			}
		} catch (e) {
			console.warn("Could not get block properties:", e);
		}

		try {
			const sim = TickSimulation.fromSchematic(
				this.schematicWrapper,
				TickSettleMode.InWorld,
				0,
				0,
				0,
				""
			);
			const trace = JSON.parse(sim.conductionTrace(x, y, z)) as { power?: number; state?: string };
			console.log(`Redstone Power: ${trace.power ?? 0}`);
			console.log(`Sim State: ${trace.state ?? ""}`);
		} catch (e) {
			console.warn("Could not check simulation state:", e);
		}
	}

	public async replaceBlock(replaceBlock: string, newBlock: string) {
		const blocks: [THREE.Vector3, string][] = [];
		const dimensions = this.getDimensions();
		for (let x = 0; x < dimensions[0]; x++) {
			for (let y = 0; y < dimensions[1]; y++) {
				for (let z = 0; z < dimensions[2]; z++) {
					const block = getBlockNameSafe(this.schematicWrapper, x, y, z);
					if (block === replaceBlock) {
						blocks.push([new THREE.Vector3(x, y, z), newBlock]);
					}
				}
			}
		}
		await this.setBlocks(blocks);
	}

	public async addCube(
		position: THREE.Vector3 | number[],
		size: THREE.Vector3 | number[],
		blockType: string
	): Promise<SchematicObject> {
		if (Array.isArray(position)) {
			position = new THREE.Vector3(position[0], position[1], position[2]);
		}
		if (Array.isArray(size)) {
			size = new THREE.Vector3(size[0], size[1], size[2]);
		}

		const blocks: [THREE.Vector3, string][] = [];
		for (let x = 0; x < size.x; x++) {
			for (let y = 0; y < size.y; y++) {
				for (let z = 0; z < size.z; z++) {
					blocks.push([position.clone().add(new THREE.Vector3(x, y, z)), blockType]);
				}
			}
		}

		await this.setBlocks(blocks);
		return this;
	}

	public async rebuildChunkAtPosition(position: THREE.Vector3) {
		const chunkCoords = this.getChunkCoordinates(position);
		await this.rebuildChunk(chunkCoords.x, chunkCoords.y, chunkCoords.z);
	}

	public rebuildAllChunks(): void {
		// Rebuild all chunks by triggering a full mesh rebuild
		this.rebuildMesh();
	}

	private getChunkCoordinates(position: THREE.Vector3): {
		x: number;
		y: number;
		z: number;
	} {
		return {
			x: Math.floor(position.x / this.chunkDimensions.chunkWidth),
			y: Math.floor(position.y / this.chunkDimensions.chunkHeight),
			z: Math.floor(position.z / this.chunkDimensions.chunkLength),
		};
	}

	public async rebuildChunk(chunkX: number, chunkY: number, chunkZ: number) {
		const chunkOffset = {
			x: chunkX * this.chunkDimensions.chunkWidth,
			y: chunkY * this.chunkDimensions.chunkHeight,
			z: chunkZ * this.chunkDimensions.chunkLength,
		};

		// Check if chunk is outside rendering bounds - if so, just remove it
		if (this.renderingBounds) {
			const chunkMaxX = chunkOffset.x + this.chunkDimensions.chunkWidth;
			const chunkMaxY = chunkOffset.y + this.chunkDimensions.chunkHeight;
			const chunkMaxZ = chunkOffset.z + this.chunkDimensions.chunkLength;

			// If the chunk is completely outside rendering bounds, just remove it
			if (
				chunkMaxX <= this.renderingBounds.min.x ||
				chunkOffset.x >= this.renderingBounds.max.x ||
				chunkMaxY <= this.renderingBounds.min.y ||
				chunkOffset.y >= this.renderingBounds.max.y ||
				chunkMaxZ <= this.renderingBounds.min.z ||
				chunkOffset.z >= this.renderingBounds.max.z
			) {
				this.removeChunkObjects(chunkX, chunkY, chunkZ);
				return;
			}
		}

		// Extract only the blocks inside this chunk using Nucleation's bounded non-air query
		if (this._currentPalette.length === 0) {
			this._currentPalette = [{ name: "minecraft:air", properties: {} }];
		}
		const { blocks, paletteChanged, previousPaletteLength } = extractChunkBlocks(
			this.schematicWrapper,
			chunkOffset.x,
			chunkOffset.y,
			chunkOffset.z,
			this.chunkDimensions.chunkWidth,
			this.chunkDimensions.chunkHeight,
			this.chunkDimensions.chunkLength,
			this._currentPalette,
			this._paletteMap.size > 0 ? this._paletteMap : undefined
		);

		// Keep per-chunk block store in sync for future incremental deltas & neighbor aprons
		this.replaceChunkInBlockStore(chunkX, chunkY, chunkZ, blocks);

		if (paletteChanged) {
			await this.worldMeshBuilder.appendPaletteEntries(this._currentPalette, previousPaletteLength);
		}

		// Remove old chunk objects from the scene
		this.removeChunkObjects(chunkX, chunkY, chunkZ);

		const apronBlocks = this.buildChunkApronFromStore(chunkX, chunkY, chunkZ);

		// Build new chunk objects using the optimized packed Int32Array format
		const newChunkObjects = await this.worldMeshBuilder.getChunkMesh(
			{
				blocks,
				chunk_x: chunkX,
				chunk_y: chunkY,
				chunk_z: chunkZ,
				apronBlocks,
			},
			this,
			this.renderingBounds
		);

		// Apply properties to the new objects
		this.applyPropertiesToObjects(newChunkObjects);

		newChunkObjects.forEach((obj) => {
			this.group.add(obj);
		});

		// Update the chunk object reference in chunkMeshes map
		this.setChunkObjectsAt(chunkX, chunkY, chunkZ, newChunkObjects);
		this.schematicRenderer.invalidate();
	}

	private packLocalCoord(lx: number, ly: number, lz: number): number {
		const W = this.chunkDimensions.chunkWidth;
		const L = this.chunkDimensions.chunkLength;
		return (ly * L + lz) * W + lx;
	}

	private populateChunkBlockStore(
		chunks: ChunkBlockData[],
		dims: { chunkWidth: number; chunkHeight: number; chunkLength: number }
	): void {
		this._chunkBlockStore.clear();
		const W = dims.chunkWidth;
		const H = dims.chunkHeight;
		const L = dims.chunkLength;
		for (const c of chunks) {
			const map = new Map<number, number>();
			const baseX = c.chunk_x * W;
			const baseY = c.chunk_y * H;
			const baseZ = c.chunk_z * L;
			const b = c.blocks;
			for (let i = 0; i < b.length; i += 4) {
				const lx = b[i] - baseX;
				const ly = b[i + 1] - baseY;
				const lz = b[i + 2] - baseZ;
				map.set((ly * L + lz) * W + lx, b[i + 3]);
			}
			this._chunkBlockStore.set(`${c.chunk_x},${c.chunk_y},${c.chunk_z}`, map);
		}
	}

	private replaceChunkInBlockStore(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		blocks: Int32Array
	): void {
		const key = `${chunkX},${chunkY},${chunkZ}`;
		if (blocks.length === 0) {
			this._chunkBlockStore.delete(key);
			return;
		}
		const W = this.chunkDimensions.chunkWidth;
		const H = this.chunkDimensions.chunkHeight;
		const L = this.chunkDimensions.chunkLength;
		const baseX = chunkX * W;
		const baseY = chunkY * H;
		const baseZ = chunkZ * L;
		const map = new Map<number, number>();
		for (let i = 0; i < blocks.length; i += 4) {
			const lx = blocks[i] - baseX;
			const ly = blocks[i + 1] - baseY;
			const lz = blocks[i + 2] - baseZ;
			map.set((ly * L + lz) * W + lx, blocks[i + 3]);
		}
		this._chunkBlockStore.set(key, map);
	}

	private packChunkBlocksFromStore(chunkX: number, chunkY: number, chunkZ: number): Int32Array {
		const map = this._chunkBlockStore.get(`${chunkX},${chunkY},${chunkZ}`);
		if (!map || map.size === 0) return new Int32Array(0);
		const W = this.chunkDimensions.chunkWidth;
		const H = this.chunkDimensions.chunkHeight;
		const L = this.chunkDimensions.chunkLength;
		const baseX = chunkX * W;
		const baseY = chunkY * H;
		const baseZ = chunkZ * L;
		const layerSize = W * L;
		const out = new Int32Array(map.size * 4);
		let idx = 0;
		for (const [packed, paletteId] of map) {
			const ly = Math.floor(packed / layerSize);
			const rem = packed - ly * layerSize;
			const lz = Math.floor(rem / W);
			const lx = rem - lz * W;
			out[idx++] = baseX + lx;
			out[idx++] = baseY + ly;
			out[idx++] = baseZ + lz;
			out[idx++] = paletteId;
		}
		return out;
	}

	private buildChunkApronFromStore(
		chunkX: number,
		chunkY: number,
		chunkZ: number
	): Int32Array | undefined {
		const W = this.chunkDimensions.chunkWidth;
		const H = this.chunkDimensions.chunkHeight;
		const L = this.chunkDimensions.chunkLength;
		const layerSize = W * L;
		const apron: number[] = [];

		const samplePlane = (
			nx: number,
			ny: number,
			nz: number,
			axis: "x" | "y" | "z",
			fixedLocal: number
		) => {
			const map = this._chunkBlockStore.get(`${nx},${ny},${nz}`);
			if (!map || map.size === 0) return;
			const baseX = nx * W;
			const baseY = ny * H;
			const baseZ = nz * L;
			for (const [packed, paletteId] of map) {
				const ly = Math.floor(packed / layerSize);
				const rem = packed - ly * layerSize;
				const lz = Math.floor(rem / W);
				const lx = rem - lz * W;
				if (
					(axis === "x" && lx === fixedLocal) ||
					(axis === "y" && ly === fixedLocal) ||
					(axis === "z" && lz === fixedLocal)
				) {
					apron.push(baseX + lx, baseY + ly, baseZ + lz, paletteId);
				}
			}
		};

		samplePlane(chunkX + 1, chunkY, chunkZ, "x", 0);
		samplePlane(chunkX - 1, chunkY, chunkZ, "x", W - 1);
		samplePlane(chunkX, chunkY + 1, chunkZ, "y", 0);
		samplePlane(chunkX, chunkY - 1, chunkZ, "y", H - 1);
		samplePlane(chunkX, chunkY, chunkZ + 1, "z", 0);
		samplePlane(chunkX, chunkY, chunkZ - 1, "z", L - 1);

		return apron.length > 0 ? new Int32Array(apron) : undefined;
	}

	/**
	 * Apply a batch of live block-state deltas (e.g. from `TickSimulation.changesJsonFrom`)
	 * by patching only the affected cells and re-meshing ONLY the dirty 16³ chunks
	 * (plus adjacent seam chunks for cross-chunk face culling).
	 *
	 * @returns Number of chunks re-meshed.
	 */
	public async applyBlockDeltas(
		deltas: Array<{ pos: [number, number, number]; state: string }>,
		syncToSchematicWrapper = false
	): Promise<number> {
		if (!deltas || deltas.length === 0) return 0;

		// Ensure we have a per-chunk mesh layout before patching individual chunks.
		// If initially built in merged "batched" mode, split once to per-chunk meshes.
		if (this.chunkMeshes.has("batched")) {
			const batchedMeshes = this.chunkMeshes.get("batched") ?? [];
			for (const obj of batchedMeshes) {
				this.group.remove(obj);
				obj.traverse((child) => {
					if (child instanceof THREE.Mesh) {
						child.geometry?.dispose();
					}
				});
			}
			this.chunkMeshes.delete("batched");
			this.meshes = [];
			const { meshes, chunkMap } = await this.buildSchematicMeshesIncremental(
				this,
				this.chunkDimensions
			);
			this.chunkMeshes = chunkMap;
			this.meshes = meshes as THREE.Mesh[];
		}

		if (this._currentPalette.length === 0) {
			this._currentPalette = [{ name: "minecraft:air", properties: {} }];
		}

		// Deduplicate multiple updates to the same cell within a single tick batch
		const latestByPos = new Map<string, { x: number; y: number; z: number; state: string }>();
		for (const delta of deltas) {
			const [x, y, z] = delta.pos;
			latestByPos.set(`${x},${y},${z}`, { x, y, z, state: delta.state });
		}

		const W = this.chunkDimensions.chunkWidth;
		const H = this.chunkDimensions.chunkHeight;
		const L = this.chunkDimensions.chunkLength;
		const prevPaletteLen = this._currentPalette.length;
		const dirtyChunks = new Map<string, [number, number, number]>();

		const markDirty = (cx: number, cy: number, cz: number) => {
			dirtyChunks.set(`${cx},${cy},${cz}`, [cx, cy, cz]);
		};

		for (const { x, y, z, state } of latestByPos.values()) {
			const cx = Math.floor(x / W);
			const cy = Math.floor(y / H);
			const cz = Math.floor(z / L);
			const lx = x - cx * W;
			const ly = y - cy * H;
			const lz = z - cz * L;
			const chunkKey = `${cx},${cy},${cz}`;
			const packed = this.packLocalCoord(lx, ly, lz);

			const parsed = parseBlockStateString(state);
			const isInvisible = AIR_BLOCKS.has(parsed.name) || parsed.name === "minecraft:moving_piston";

			let chunkMap = this._chunkBlockStore.get(chunkKey);
			const prevId = chunkMap?.get(packed) ?? 0;

			if (isInvisible) {
				if (prevId === 0) continue;
				chunkMap?.delete(packed);
				if (chunkMap && chunkMap.size === 0) {
					this._chunkBlockStore.delete(chunkKey);
				}
			} else {
				const newId = internPaletteEntry(
					this._currentPalette,
					this._paletteMap,
					parsed.name,
					parsed.properties
				);
				if (prevId === newId) continue;
				if (!chunkMap) {
					chunkMap = new Map<number, number>();
					this._chunkBlockStore.set(chunkKey, chunkMap);
				}
				chunkMap.set(packed, newId);
			}

			if (syncToSchematicWrapper) {
				try {
					this.schematicWrapper.setBlockFromString(x, y, z, state);
				} catch {
					/* ignore unsupported/out-of-bounds state strings on wrapper */
				}
			}

			markDirty(cx, cy, cz);
			if (lx === 0 && this._chunkBlockStore.has(`${cx - 1},${cy},${cz}`)) {
				markDirty(cx - 1, cy, cz);
			} else if (lx === W - 1 && this._chunkBlockStore.has(`${cx + 1},${cy},${cz}`)) {
				markDirty(cx + 1, cy, cz);
			}
			if (ly === 0 && this._chunkBlockStore.has(`${cx},${cy - 1},${cz}`)) {
				markDirty(cx, cy - 1, cz);
			} else if (ly === H - 1 && this._chunkBlockStore.has(`${cx},${cy + 1},${cz}`)) {
				markDirty(cx, cy + 1, cz);
			}
			if (lz === 0 && this._chunkBlockStore.has(`${cx},${cy},${cz - 1}`)) {
				markDirty(cx, cy, cz - 1);
			} else if (lz === L - 1 && this._chunkBlockStore.has(`${cx},${cy},${cz + 1}`)) {
				markDirty(cx, cy, cz + 1);
			}
		}

		if (dirtyChunks.size === 0) return 0;

		if (this._currentPalette.length > prevPaletteLen) {
			await this.worldMeshBuilder.appendPaletteEntries(this._currentPalette, prevPaletteLen);
		}

		// Rebuild all dirty chunks in parallel across the worker pool
		const rebuildTasks = Array.from(dirtyChunks.values()).map(async ([cx, cy, cz]) => {
			const blocks = this.packChunkBlocksFromStore(cx, cy, cz);
			const apronBlocks = this.buildChunkApronFromStore(cx, cy, cz);

			if (blocks.length === 0) {
				this.removeChunkObjects(cx, cy, cz);
				return;
			}

			const newChunkObjects = await this.worldMeshBuilder.getChunkMesh(
				{
					blocks,
					chunk_x: cx,
					chunk_y: cy,
					chunk_z: cz,
					apronBlocks,
				},
				this,
				this.renderingBounds
			);

			// Swap atomically: remove old chunk only once the replacement mesh is ready (zero flicker!)
			this.removeChunkObjects(cx, cy, cz);
			this.applyPropertiesToObjects(newChunkObjects);
			for (const obj of newChunkObjects) {
				this.group.add(obj);
			}
			this.setChunkObjectsAt(cx, cy, cz, newChunkObjects);
		});

		await Promise.all(rebuildTasks);
		this.schematicRenderer.invalidate();
		return dirtyChunks.size;
	}

	private removeChunkObjects(chunkX: number, chunkY: number, chunkZ: number) {
		const oldChunkObjects = this.getChunkObjectsAt(chunkX, chunkY, chunkZ);
		if (oldChunkObjects) {
			oldChunkObjects.forEach((obj) => {
				this.group.remove(obj);
				// Dispose of geometries and materials within the object
				obj.traverse((child) => {
					if (child instanceof THREE.Mesh) {
						child.geometry?.dispose();
						if (Array.isArray(child.material)) {
							child.material.forEach((material) => material.dispose());
						} else {
							child.material?.dispose();
						}
					}
				});
			});
			this.chunkMeshes.delete(`${chunkX},${chunkY},${chunkZ}`);
		}
	}

	public containsPosition(position: THREE.Vector3): boolean {
		// Calculate the bounds of the schematic
		const dimensions = this.getDimensions();
		const min = this.position.clone();
		const max = min
			.clone()
			.add(new THREE.Vector3(dimensions[0], dimensions[1], dimensions[2]).multiply(this.scale));

		return (
			position.x >= min.x &&
			position.x <= max.x &&
			position.y >= min.y &&
			position.y <= max.y &&
			position.z >= min.z &&
			position.z <= max.z
		);
	}

	public getSchematicCenter(): THREE.Vector3 {
		const box = this.getTightWorldBox();
		return box.getCenter(new THREE.Vector3());
	}

	/**
	 * Get the world-space bounding box of the schematic's actual block content
	 */
	public getTightWorldBox(): THREE.Box3 {
		const tightMin = this.getTightBoundsMin();
		const tightDimensions = this.getTightDimensions();
		const hasTightBounds =
			tightMin !== null &&
			tightDimensions[0] > 0 &&
			tightDimensions[1] > 0 &&
			tightDimensions[2] > 0;

		const box = new THREE.Box3();
		if (hasTightBounds) {
			box.min.set(tightMin[0], tightMin[1], tightMin[2]);
			box.max.set(
				tightMin[0] + tightDimensions[0],
				tightMin[1] + tightDimensions[1],
				tightMin[2] + tightDimensions[2]
			);
		} else {
			const dims = this.getDimensions();
			box.min.set(0, 0, 0);
			box.max.set(dims[0], dims[1], dims[2]);
		}

		// Apply the group's transform
		this.group.updateMatrixWorld(true);
		box.applyMatrix4(this.group.matrixWorld);

		return box;
	}

	public centerInScene() {
		const averagePosition = this.getSchematicCenter();
		const newSchematicPosition = new THREE.Vector3(
			this.position.x - averagePosition.x,
			this.position.y - averagePosition.y,
			this.position.z - averagePosition.z
		);
		this.position.copy(newSchematicPosition);
		this.updateTransform();
	}

	public centerInScenePlane() {
		const averagePosition = this.getSchematicCenter();
		const newSchematicPosition = new THREE.Vector3(
			this.position.x - averagePosition.x,
			0,
			this.position.z - averagePosition.z
		);
		this.position.copy(newSchematicPosition);
		this.updateTransform();
	}

	public setPosition(position: THREE.Vector3 | number[]): void {
		if (Array.isArray(position)) {
			this.position = new THREE.Vector3(position[0], position[1], position[2]);
			this.updateTransform();
			return;
		}
		this.position = position;
		this.updateTransform();
	}

	public setRotation(rotation: THREE.Euler | number[]): void {
		if (Array.isArray(rotation)) {
			this.rotation = new THREE.Euler(rotation[0], rotation[1], rotation[2]);
			return;
		}
		this.rotation = rotation;
	}

	public setScale(scale: THREE.Vector3 | number[]): void {
		if (Array.isArray(scale)) {
			this.scale = new THREE.Vector3(scale[0], scale[1], scale[2]);
			return;
		}
		this.scale = scale;
	}

	public getWorldPosition(): THREE.Vector3 {
		return this.group.getWorldPosition(new THREE.Vector3());
	}

	public getBoundingBox(): [number[], number[]] {
		// Get the actual world-space bounds after centering
		this.group.updateMatrixWorld();
		const box = new THREE.Box3().setFromObject(this.group);

		const min = [box.min.x, box.min.y, box.min.z];
		const max = [box.max.x, box.max.y, box.max.z];

		return [min, max];
	}

	// Optimized getAllBlocks method with optional filtering
	public getAllBlocks(filter?: (block: BlockData) => boolean): BlockData[] {
		const dimensions = this.getDimensions();
		const blocks: BlockData[] = [];

		for (let x = 0; x < dimensions[0]; x++) {
			for (let y = 0; y < dimensions[1]; y++) {
				for (let z = 0; z < dimensions[2]; z++) {
					const blockState = getBlockWithPropertiesSafe(this.schematicWrapper, x, y, z);
					if (blockState && blockState.name !== "minecraft:air") {
						const properties = blockState.properties;

						const blockData: BlockData = {
							x,
							y,
							z,
							name: blockState.name,
							properties,
							chunk_x: Math.floor(x / this.chunkDimensions.chunkWidth),
							chunk_y: Math.floor(y / this.chunkDimensions.chunkHeight),
							chunk_z: Math.floor(z / this.chunkDimensions.chunkLength),
							stateKey: `${blockState.name}${
								Object.keys(properties).length > 0
									? `[${Object.entries(properties)
											.map(([k, v]) => `${k}=${v}`)
											.join(",")}]`
									: ""
							}`, // Generate stateKey
						};

						// Apply filter if provided
						if (!filter || filter(blockData)) {
							blocks.push(blockData);
						}
					}
				}
			}
		}

		return blocks;
	}

	/**
	 * Creates an object with properties and methods for easily manipulating rendering bounds
	 * Useful for console manipulation and testing
	 * @returns Settings object with properties and methods
	 */
	public createBoundsControls(): any {
		const dimensions = this.getDimensions();
		const [width, height, depth] = dimensions;

		const settings = {
			minX: this.renderingBounds.min.x,
			maxX: this.renderingBounds.max.x,
			minY: this.renderingBounds.min.y,
			maxY: this.renderingBounds.max.y,
			minZ: this.renderingBounds.min.z,
			maxZ: this.renderingBounds.max.z,

			// Apply a specific axis
			applyX: () => {
				const min = this.renderingBounds.min.clone();
				const max = this.renderingBounds.max.clone();
				min.x = settings.minX;
				max.x = settings.maxX;
				this.setRenderingBounds(min, max);
				return `X axis bounds set to [${settings.minX}, ${settings.maxX}]`;
			},

			applyY: () => {
				const min = this.renderingBounds.min.clone();
				const max = this.renderingBounds.max.clone();
				min.y = settings.minY;
				max.y = settings.maxY;
				this.setRenderingBounds(min, max);
				return `Y axis bounds set to [${settings.minY}, ${settings.maxY}]`;
			},

			applyZ: () => {
				const min = this.renderingBounds.min.clone();
				const max = this.renderingBounds.max.clone();
				min.z = settings.minZ;
				max.z = settings.maxZ;
				this.setRenderingBounds(min, max);
				return `Z axis bounds set to [${settings.minZ}, ${settings.maxZ}]`;
			},

			// Apply all axes
			applyAll: () => {
				this.setRenderingBounds(
					[settings.minX, settings.minY, settings.minZ],
					[settings.maxX, settings.maxY, settings.maxZ]
				);
				return `All bounds set to min:[${settings.minX}, ${settings.minY}, ${settings.minZ}], max:[${settings.maxX}, ${settings.maxY}, ${settings.maxZ}]`;
			},

			// Reset to full dimensions
			reset: () => {
				this.resetRenderingBounds();
				// Update local settings to match
				settings.minX = 0;
				settings.maxX = width;
				settings.minY = 0;
				settings.maxY = height;
				settings.minZ = 0;
				settings.maxZ = depth;
				return `Reset rendering bounds to full dimensions: [${width}, ${height}, ${depth}]`;
			},

			// Toggle helper visibility
			toggleHelper: (visible = true) => {
				this.showRenderingBoundsHelper(visible);
				return `Rendering bounds helper ${visible ? "shown" : "hidden"}`;
			},

			// Get current bounds
			getCurrentBounds: () => {
				return {
					min: this.renderingBounds.min.toArray(),
					max: this.renderingBounds.max.toArray(),
				};
			},

			// Sync from current bounds
			syncFromCurrent: () => {
				settings.minX = this.renderingBounds.min.x;
				settings.maxX = this.renderingBounds.max.x;
				settings.minY = this.renderingBounds.min.y;
				settings.maxY = this.renderingBounds.max.y;
				settings.minZ = this.renderingBounds.min.z;
				settings.maxZ = this.renderingBounds.max.z;
				return "Settings synchronized with current bounds";
			},

			// Slice from one side (useful for slider UI)
			sliceX: (value: number) => {
				settings.maxX = value;
				return settings.applyX();
			},

			sliceY: (value: number) => {
				settings.maxY = value;
				return settings.applyY();
			},

			sliceZ: (value: number) => {
				settings.maxZ = value;
				return settings.applyZ();
			},
		};

		return settings;
	}
}
