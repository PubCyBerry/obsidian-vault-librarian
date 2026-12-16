import type { ScriptWorker } from './codemode';

/**
 * A worker for one script, started from the text of its script inside main.js: a plugin ships one
 * file of code, so the worker has none of its own to load. Where the app has no workers, or will
 * not start one from a Blob, this throws and the script does not run: on the app's own thread a
 * script that computes would stop the app.
 */
export async function spawnScriptWorker(): Promise<ScriptWorker> {
	if (typeof Worker === 'undefined')
		throw new Error('Scripts need a Web Worker, and this app has none.');
	// Read with the first script, not with the plugin (issue #100).
	const { default: source } = await import('codemode-worker-source');
	const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
	let worker: Worker;
	try {
		worker = new Worker(url);
	} catch (error) {
		URL.revokeObjectURL(url);
		throw error;
	}
	return {
		postMessage: (message) => worker.postMessage(message),
		set onmessage(handler: ScriptWorker['onmessage']) {
			worker.onmessage = handler;
		},
		set onerror(handler: ScriptWorker['onerror']) {
			worker.onerror = handler;
		},
		terminate() {
			worker.terminate();
			URL.revokeObjectURL(url);
		},
	};
}
