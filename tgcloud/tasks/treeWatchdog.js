import { sweepImportWatchdog } from '../lib/import-watchdog.js';
import { sweepExportWatchdog } from '../lib/export-watchdog.js';
import { sweepDailyToday } from './dailyToday.js';

export default async function treeWatchdog() {
    const started = Date.now();
    const journal = {
        step: name => console.log(`tgcloud watchdog ${name}`),
        error: (name, error) => console.error(`tgcloud watchdog ${name}: ${Number.isInteger(error?.code) ? error.code : 'error'}`),
    };
    // Reserve separate slices so a backlog in one sweep cannot starve the others.
    const sweeps = [
        ['import', () => sweepImportWatchdog(journal, Math.min(Date.now() + 3000, started + 9000))],
        ['export', () => sweepExportWatchdog(journal, Math.min(Date.now() + 3000, started + 9000))],
        ['daily', () => sweepDailyToday(Math.min(Date.now() + 3000, started + 9000))],
    ];
    for (const [name, sweep] of sweeps) {
        if (Date.now() >= started + 9000) break;
        try { await sweep(); }
        catch (error) { journal.error(name, error); }
    }
}
