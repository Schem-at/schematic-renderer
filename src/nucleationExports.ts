// Re-export nucleation types and classes to provide a single WASM instance across consumers.
// Nucleation >= 0.3 uses Diplomat bindings that instantiate WASM automatically via top-level await.

export {
	BlockPos,
	BlockState,
	CircuitBuilder,
	DefinitionRegion,
	Diff,
	Dimensions,
	ExecutionMode,
	Fingerprint,
	IoLayout,
	IoLayoutBuilder,
	IoType,
	LayoutFunction,
	MchprsWorld,
	NucleationError,
	OutputCondition,
	RegionBounds,
	Schematic,
	SchematicBuilder,
	SchematicBytes,
	SchematicRegions,
	SchematicSplitResult,
	SortStrategy,
	TickSettleMode,
	TickSimulation,
	TypedCircuitExecutor,
	Value,
} from "nucleation";

/**
 * State mode constants for TypedCircuitExecutor / CircuitBuilder.
 */
export const StateModeConstants = {
	STATELESS: "stateless",
	STATEFUL: "stateful",
	MANUAL: "manual",
} as const;

/**
 * Compatibility helper for callers that previously awaited `initializeNucleationWasm()`.
 * Modern Diplomat-based `nucleation` initializes its WASM module automatically on import.
 */
export async function initializeNucleationWasm(): Promise<void> {
	// WASM is already instantiated when "nucleation" is imported via top-level await.
}
