import { readFile } from 'node:fs/promises';

let compiled: Promise<WebAssembly.Module> | undefined;

/** QuickJS as the plugin runs it, read from the package: the bundle's import is esbuild's to make. */
export function quickjs(): Promise<WebAssembly.Module> {
	compiled ??= readFile('node_modules/quickjs-wasi/quickjs.wasm').then((bytes) =>
		WebAssembly.compile(bytes),
	);
	return compiled;
}
