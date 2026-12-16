// The script a codemode worker runs (LIB-FEAT-333): QuickJS and one script in it, on a thread of
// its own, so the app goes on while the script computes and ending the thread ends the script.
// scripts/codemode-worker-plugin.mjs bundles this file apart and hands main.js its text.
import {
	type CodemodeRemoteReply,
	serveCodemodeRemote,
} from '@earendil-works/pi-codemode/portable';
import quickjs from 'quickjs-wasi/quickjs.wasm';
import type { FromScriptWorker, ToScriptWorker } from './codemode';

const send = (message: FromScriptWorker) => (postMessage as (message: unknown) => void)(message);
const replies = new Map<number, (reply: CodemodeRemoteReply) => void>();
let exchanges = 0;

self.onmessage = (event: MessageEvent<ToScriptWorker>) => {
	const message = event.data;
	if (message.type === 'reply') {
		replies.get(message.id)?.(message.reply);
		replies.delete(message.id);
		// The script runs on from the reply within this task; the next task finds it waiting again.
		self.setTimeout(() => send({ type: 'idle' }), 0);
		return;
	}
	void WebAssembly.compile(quickjs)
		.then((wasm) => {
			// From here on the thread is the script's: the tool counts its computing from this.
			send({ type: 'ready' });
			return serveCodemodeRemote(
				message.request,
				(messages) =>
					new Promise((resolve) => {
						const id = exchanges++;
						replies.set(id, resolve);
						send({ type: 'exchange', id, messages });
					}),
				// The tool ends this thread when the script has computed for too long, which a
				// count of interrupt polls cannot do: a built-in at work polls nothing.
				{ wasm, maxInterruptBudget: Number.MAX_SAFE_INTEGER },
			);
		})
		.then(
			() => send({ type: 'done' }),
			(error: unknown) =>
				send({
					type: 'failed',
					message: error instanceof Error ? error.message : String(error),
				}),
		);
};
