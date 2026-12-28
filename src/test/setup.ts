import { vi } from "vitest";

// Mock WebGL context for Three.js
const mockWebGLContext = {
	getParameter: vi.fn().mockReturnValue(16384),
	getExtension: vi.fn().mockReturnValue({}),
	createShader: vi.fn().mockReturnValue({}),
	shaderSource: vi.fn(),
	compileShader: vi.fn(),
	getShaderParameter: vi.fn().mockReturnValue(true),
	createProgram: vi.fn().mockReturnValue({}),
	attachShader: vi.fn(),
	linkProgram: vi.fn(),
	getProgramParameter: vi.fn().mockReturnValue(true),
	useProgram: vi.fn(),
	createBuffer: vi.fn().mockReturnValue({}),
	bindBuffer: vi.fn(),
	bufferData: vi.fn(),
	enable: vi.fn(),
	disable: vi.fn(),
	blendFunc: vi.fn(),
	clearColor: vi.fn(),
	clear: vi.fn(),
	viewport: vi.fn(),
	drawArrays: vi.fn(),
	drawElements: vi.fn(),
	createTexture: vi.fn().mockReturnValue({}),
	bindTexture: vi.fn(),
	texImage2D: vi.fn(),
	texParameteri: vi.fn(),
	activeTexture: vi.fn(),
	getUniformLocation: vi.fn().mockReturnValue({}),
	getAttribLocation: vi.fn().mockReturnValue(0),
	enableVertexAttribArray: vi.fn(),
	vertexAttribPointer: vi.fn(),
	uniform1i: vi.fn(),
	uniform1f: vi.fn(),
	uniform2f: vi.fn(),
	uniform3f: vi.fn(),
	uniform4f: vi.fn(),
	uniformMatrix4fv: vi.fn(),
	createFramebuffer: vi.fn().mockReturnValue({}),
	bindFramebuffer: vi.fn(),
	framebufferTexture2D: vi.fn(),
	checkFramebufferStatus: vi.fn().mockReturnValue(36053), // FRAMEBUFFER_COMPLETE
	deleteTexture: vi.fn(),
	deleteBuffer: vi.fn(),
	deleteProgram: vi.fn(),
	deleteShader: vi.fn(),
	deleteFramebuffer: vi.fn(),
	isContextLost: vi.fn().mockReturnValue(false),
	getShaderInfoLog: vi.fn().mockReturnValue(""),
	getProgramInfoLog: vi.fn().mockReturnValue(""),
	pixelStorei: vi.fn(),
	scissor: vi.fn(),
	depthFunc: vi.fn(),
	depthMask: vi.fn(),
	cullFace: vi.fn(),
	frontFace: vi.fn(),
	polygonOffset: vi.fn(),
	lineWidth: vi.fn(),
	generateMipmap: vi.fn(),
	getSupportedExtensions: vi.fn().mockReturnValue([]),
};

// Mock canvas getContext
HTMLCanvasElement.prototype.getContext = vi.fn().mockImplementation((contextType: string) => {
	if (contextType === "webgl" || contextType === "webgl2" || contextType === "experimental-webgl") {
		return mockWebGLContext;
	}
	return null;
});

// Mock requestAnimationFrame
global.requestAnimationFrame = vi.fn().mockImplementation((callback) => {
	return setTimeout(callback, 16);
});

global.cancelAnimationFrame = vi.fn().mockImplementation((id) => {
	clearTimeout(id);
});

// Mock ResizeObserver
global.ResizeObserver = vi.fn().mockImplementation(() => ({
	observe: vi.fn(),
	unobserve: vi.fn(),
	disconnect: vi.fn(),
}));

// Mock IntersectionObserver
global.IntersectionObserver = vi.fn().mockImplementation(() => ({
	observe: vi.fn(),
	unobserve: vi.fn(),
	disconnect: vi.fn(),
}));

// Mock Worker
class MockWorker {
	onmessage: ((event: MessageEvent) => void) | null = null;
	onerror: ((event: ErrorEvent) => void) | null = null;

	postMessage = vi.fn();
	terminate = vi.fn();
	addEventListener = vi.fn();
	removeEventListener = vi.fn();
}

global.Worker = MockWorker as unknown as typeof Worker;

// Mock WASM modules
vi.mock("nucleation", () => {
	class MockSchematic {
		static create = vi.fn().mockImplementation(() => new MockSchematic());
		static fromData = vi.fn().mockImplementation(() => new MockSchematic());
		dimensions = vi.fn().mockReturnValue({ x: 16, y: 16, z: 16 });
		tightDimensions = vi.fn().mockReturnValue({ x: 16, y: 16, z: 16 });
		tightBoundsMin = vi.fn().mockReturnValue({ x: 0, y: 0, z: 0 });
		tightBoundsMax = vi.fn().mockReturnValue({ x: 15, y: 15, z: 15 });
		getBlockName = vi.fn().mockReturnValue("minecraft:air");
		getBlockString = vi.fn().mockReturnValue("minecraft:air");
		setBlock = vi.fn().mockReturnValue(true);
		renderRegionsJson = vi.fn().mockReturnValue("[]");
		regionBlockIndices = vi.fn().mockReturnValue(new Uint32Array(0));
		getAllBlockEntitiesJson = vi.fn().mockReturnValue("[]");
		clearContents = vi.fn();
	}
	return {
		Schematic: MockSchematic,
		SchematicRegions: { namesJson: vi.fn().mockReturnValue("[]"), get: vi.fn() },
		DefinitionRegion: { fromBounds: vi.fn(), create: vi.fn() },
		MchprsWorld: { create: vi.fn(), createWithOptions: vi.fn(), createWithCustomIo: vi.fn() },
		TickSettleMode: { InWorld: "InWorld", Placement: "Placement", Quiet: "Quiet" },
		TickSimulation: {
			blockEntityAuditJson: vi
				.fn()
				.mockReturnValue('{"present":0,"missing_total":0,"missing":[],"summary":""}'),
			lastErrorDetail: vi.fn().mockReturnValue(""),
			fromSchematic: vi.fn().mockReturnValue({
				checkpoint: vi.fn().mockReturnValue(0),
				restore: vi.fn(),
				run: vi.fn(),
				step: vi.fn(),
				runUntilQuiescent: vi.fn().mockReturnValue(true),
				isQuiescent: vi.fn().mockReturnValue(true),
				bakeTo: vi.fn().mockReturnValue(0),
				useBlock: vi.fn(),
				placeBlock: vi.fn(),
				getBlock: vi.fn().mockReturnValue("minecraft:air"),
				conductionTrace: vi.fn().mockReturnValue('{"power":0}'),
				machineGraphJson: vi.fn().mockReturnValue("{}"),
				setRngSeed: vi.fn(),
				changesCount: vi.fn().mockReturnValue(0),
				changesJsonFrom: vi.fn().mockReturnValue("[]"),
				clearChanges: vi.fn().mockReturnValue(true),
				movingBlocksJson: vi.fn().mockReturnValue("[]"),
				itemEntitiesJson: vi.fn().mockReturnValue('{"items":[],"minecarts":[]}'),
				recordUpdates: vi.fn(),
				clearUpdates: vi.fn(),
				updatesHeatJson: vi.fn().mockReturnValue('{"phases":[],"ticks":[]}'),
				updatesWaveJson: vi.fn().mockReturnValue("{}"),
				recordTimeline: vi.fn(),
				stopTimeline: vi.fn(),
				timelineActivityJson: vi.fn().mockReturnValue('{"start":0,"end":0,"ticks":[]}'),
				timelineCyclesJson: vi.fn().mockReturnValue('{"exact":null,"translated":null}'),
				animationTimelineJson: vi.fn().mockReturnValue("{}"),
				tickCount: vi.fn().mockReturnValue(0),
			}),
		},
		Diff: { compute: vi.fn() },
		Fingerprint: { compute: vi.fn() },
		CircuitBuilder: { create: vi.fn() },
		TypedCircuitExecutor: { fromInsign: vi.fn() },
		ExecutionMode: { fixedTicks: vi.fn(), untilStable: vi.fn() },
		IoType: { signedInt: vi.fn(), unsignedInt: vi.fn() },
		LayoutFunction: { packed4: vi.fn() },
		SortStrategy: { fromString: vi.fn() },
	};
});
