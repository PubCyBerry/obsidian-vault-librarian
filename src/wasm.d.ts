// esbuild's binary loader puts the file into the bundle and hands out its bytes.
declare module 'quickjs-wasi/quickjs.wasm' {
	const bytes: Uint8Array<ArrayBuffer>;
	export default bytes;
}

// The bundled text of src/tools/codemode-worker.ts (scripts/codemode-worker-plugin.mjs).
declare module 'codemode-worker-source' {
	const source: string;
	export default source;
}
