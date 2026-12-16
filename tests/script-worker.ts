import { Worker } from 'node:worker_threads';
import source from 'codemode-worker-source';
import type { ScriptWorker } from '../src/tools/codemode';

// What a Web Worker's script finds around it, made of what a Node thread has.
const PRELUDE = `const { parentPort } = require('node:worker_threads');
globalThis.self = globalThis;
globalThis.postMessage = (message) => parentPort.postMessage(message);
parentPort.on('message', (data) => globalThis.onmessage({ data }));
`;

/** The worker's script as main.js carries it, on a Node thread that stands in for a Web Worker. */
export function nodeScriptWorker(): Promise<ScriptWorker> {
	const worker = new Worker(PRELUDE + source, { eval: true });
	const out: ScriptWorker = {
		postMessage: (message) => worker.postMessage(message),
		onmessage: null,
		onerror: null,
		terminate: () => void worker.terminate(),
	};
	worker.on('message', (data) => out.onmessage?.({ data }));
	worker.on('error', (error) => out.onerror?.({ message: error.message }));
	return Promise.resolve(out);
}
