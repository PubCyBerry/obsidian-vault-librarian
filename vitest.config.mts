import { defineConfig } from 'vitest/config';
import { buildCodemodeWorker } from './scripts/codemode-worker-plugin.mjs';

export default defineConfig({
	plugins: [
		{
			// The codemode worker's script as text, as the build hands it to main.js.
			name: 'codemode-worker',
			resolveId: (id) =>
				id === 'codemode-worker-source' ? '\0codemode-worker-source' : null,
			load: async (id) =>
				id === '\0codemode-worker-source'
					? `export default ${JSON.stringify(await buildCodemodeWorker())};`
					: null,
		},
	],
	resolve: {
		alias: {
			obsidian: new URL('./tests/obsidian-stub.ts', import.meta.url).pathname,
		},
	},
	test: {
		include: ['tests/**/*.test.ts'],
	},
});
