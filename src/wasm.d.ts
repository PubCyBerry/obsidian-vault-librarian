// esbuild's binary loader puts the file into main.js and hands out its bytes.
declare module 'quickjs-wasi/quickjs.wasm' {
	const bytes: Uint8Array<ArrayBuffer>;
	export default bytes;
}
