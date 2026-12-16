import esbuild from 'esbuild';

/** src/tools/codemode-worker.ts bundled on its own, QuickJS inside: the script a codemode worker runs. */
export async function buildCodemodeWorker(options = {}) {
	const result = await esbuild.build({
		entryPoints: ['src/tools/codemode-worker.ts'],
		bundle: true,
		platform: 'browser',
		format: 'iife',
		target: 'es2021',
		loader: { '.wasm': 'binary' },
		write: false,
		logLevel: 'silent',
		...options,
	});
	return result.outputFiles[0].text;
}

/**
 * `import source from 'codemode-worker-source'` is that script as text. A plugin ships one file of
 * code, so the worker's script travels inside main.js and is started from a Blob.
 */
export const codemodeWorker = {
	name: 'codemode-worker',
	setup(build) {
		build.onResolve({ filter: /^codemode-worker-source$/ }, (args) => ({
			path: args.path,
			namespace: 'codemode-worker',
		}));
		build.onLoad({ filter: /.*/, namespace: 'codemode-worker' }, async () => ({
			contents: await buildCodemodeWorker({
				absWorkingDir: build.initialOptions.absWorkingDir,
				// As main.js is written: its names are kept (issue #100).
				minify: build.initialOptions.minify,
				minifyWhitespace: build.initialOptions.minifyWhitespace,
				minifySyntax: build.initialOptions.minifySyntax,
			}),
			loader: 'text',
		}));
	},
};
