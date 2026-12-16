import { afterEach, describe, expect, it, vi } from 'vitest';
import { StartupLog } from '../src/startup-log';

afterEach(() => vi.restoreAllMocks());

describe('start-up log (issue #100)', () => {
	it('gives each part the time since the part before it, and work its own time', async () => {
		const now = vi.spyOn(performance, 'now');
		const log = new StartupLog();
		now.mockReturnValue(1000);
		log.mark('evaluate');
		now.mockReturnValue(1025.4);
		log.mark('loadData');
		expect(log.phases.loadData).toBe(25);

		now.mockReturnValueOnce(2000).mockReturnValueOnce(2300);
		expect(await log.time('unlock', async () => 'done')).toBe('done');
		now.mockReturnValueOnce(3000).mockReturnValueOnce(3007);
		await expect(
			log.time('skills', async () => {
				throw new Error('unreadable');
			}),
		).rejects.toThrow('unreadable');
		expect(log.phases).toMatchObject({ loadData: 25, unlock: 300, skills: 7 });

		const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
		log.report();
		expect(debug).toHaveBeenCalledWith('Vault Librarian start-up (ms)', log.phases);
	});
});
