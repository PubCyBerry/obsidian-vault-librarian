/** When the bundle began to run: `main.ts` imports this module before any other. */
const bundleStarted = performance.now();

/**
 * How long each part of the start took, in ms, for the developer console (issue #100). Reading
 * `main.js` happens before any of this code runs, so it is not in here: it is what is left of the
 * time Obsidian's own start-up report gives the plugin.
 */
export class StartupLog {
	readonly phases: Record<string, number> = {};
	private last = bundleStarted;

	/** Closes the part that ran since the last mark, or since the bundle began to run. */
	mark(phase: string): void {
		const now = performance.now();
		this.phases[phase] = Math.round(now - this.last);
		this.last = now;
	}

	/** Times work that runs alongside other work. */
	async time<T>(phase: string, work: () => Promise<T>): Promise<T> {
		const from = performance.now();
		try {
			return await work();
		} finally {
			this.phases[phase] = Math.round(performance.now() - from);
		}
	}

	report(): void {
		console.debug('Vault Librarian start-up (ms)', { ...this.phases });
	}
}
