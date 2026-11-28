import { analyze } from './core.js';
/** Compare two civil-date windows over exactly the same frozen cohort and evidence.
 * Differences are conservative deterministic intervals, not confidence intervals.
 * A work's first/second period counts are distinct users, not listening plays.
 */
export function comparePeriods(data, first, second, opts = {}) {
    const a = analyze(data, { ...opts, period: first, includeListeners: false });
    const b = analyze(data, { ...opts, period: second, includeListeners: false });
    const by = new Map(a.rows.map(r => [r.id, r]));
    const rows = b.rows.map(r => { const p = by.get(r.id); return { id: r.id, title: r.title, artist: r.artist, firstL: p.periodL, firstU: p.periodU, secondL: r.periodL, secondU: r.periodU, deltaL: r.periodL - p.periodU, deltaU: r.periodU - p.periodL, confirmedIncrease: r.periodL > p.periodU, confirmedDecrease: r.periodU < p.periodL, excluded: r.excluded }; });
    return { N: a.N, s: a.s, full: a.full, rosterComplete: a.rosterComplete, rosterAt: opts.rosterAt ?? null, first: a.period, second: b.period, rows };
}
