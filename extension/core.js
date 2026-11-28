import { qualityScore, qualityBounds, targetSettings, targetQualityScore, targetQualityBounds } from './quality.js';
import { ratingBounds } from './acquisition.js';
import { ratingPrior, ratingMetrics, relativeRating, aboveTargetLower, fitPriorStrength } from './ratings.js';
import { matchesUser, scopedOptions, matchesGenre } from './scopes.js';
import { cohort, day, releaseClass } from './temporal.js';
export const STATES = ['collect', 'wish', 'do'];
export const key = (...v) => JSON.stringify(v);
export function rng(seed = 42) { let x = Number(seed) >>> 0; return () => { x = (x + 0x6D2B79F5) >>> 0; let t = x; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export function shuffle(a, seed) {
    a = [...a];
    const r = rng(seed);
    for (let i = a.length - 1; i > 0; i--) {
        let j = Math.floor(r() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}
export function discover(N, m, s) {
    if (![N, m, s].every(Number.isSafeInteger) || N < 0 || N > 1000000 || m < 0 || s < 0 || m > N || s > N)
        throw Error('无效抽样参数');
    if (!m || !s)
        return 0;
    if (s > N - m)
        return 1;
    let l = 0;
    for (let i = 0; i < s; i++)
        l += Math.log1p(-m / (N - i));
    return -Math.expm1(l);
}
export function unseenRisk(N, m, s, T) {
    if (![N, m, s, T].every(Number.isSafeInteger) || N < 0 || N > 1000000 || m < 1 || m > N || s < 0 || s > N || T < 0)
        throw Error('无效抽样参数');
    if (s > N - m)
        return 0;
    let l = 0;
    for (let i = 0; i < s; i++)
        l += Math.log1p(-m / (N - i));
    return Math.min(1, Math.floor(T / m) * Math.exp(l));
}
export function unseenUpper(N, s, T, alpha = .05) {
    if (![N, s].every(Number.isSafeInteger) || N < 0 || s < 0 || s > N || N > 1000000 || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1)
        throw Error('无效抽样参数');
    if (T == null)
        return N - s;
    if (!Number.isSafeInteger(T) || T < 0)
        throw Error('T 必须是非负整数');
    let lo = 1, hi = N + 1;
    while (lo < hi) {
        let mid = lo + Math.floor((hi - lo) / 2);
        if (mid > N || unseenRisk(N, mid, s, T) <= alpha)
            hi = mid;
        else
            lo = mid + 1;
    }
    return Math.min(N - s, lo - 1);
}
const logs = [0];
function lf(n) {
    for (let i = logs.length; i <= n; i++)
        logs[i] = logs[i - 1] + Math.log(i);
    return logs[n];
}
function lc(n, k) { return k < 0 || k > n ? -Infinity : lf(n) - lf(k) - lf(n - k); }
export function logHyper(N, m, s, x) { return lc(m, x) + lc(N - m, s - x) - lc(N, s); }
// Uniform prior over total successes: beta-binomial predictive, Ville's inequality.
export function confidence(N, s, x, alpha = .05) {
    if (![N, s, x].every(Number.isSafeInteger) || N < 0 || N > 1000000 || s < 0 || s > N || x < 0 || x > s || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1)
        throw Error('无效置信区间参数');
    if (!s)
        return [0, N];
    if (s === N)
        return [x, x];
    let lower = null, upper = null;
    const threshold = Math.log(alpha) - Math.log(s + 1);
    for (let m = x; m <= N - s + x; m++) {
        if (logHyper(N, m, s, x) > threshold - 1e-10) {
            lower ??= m;
            upper = m;
        }
    }
    return [lower ?? x, upper ?? N - s + x];
}
export function samplePlan(users, self, group, seed) { return shuffle(users.filter(u => u.id !== self && matchesUser(u, { group })).map(u => u.id).sort(), seed); }
export function scopeFull(u, status) { return u?.coverage?.[status] === 'complete'; }
export function canonical(id, aliases = {}) {
    let seen = new Set();
    while (Object.hasOwn(aliases, id) && aliases[id] !== id) {
        if (seen.has(id))
            throw Error('版本归并出现循环');
        seen.add(id);
        id = aliases[id];
    }
    return id;
}
export function analyze(data, opts = {}) {
    data = opts.rosterAt ? cohort(data, opts.rosterAt) : {
        ...data,
        users: data.users.filter(u => u.active !== false || (opts.userIds?.length && opts.userIds.includes(u.id))),
    };
    const { workspace: w, users, albums, collections, prefs = [] } = data;
    const alias = Object.fromEntries(prefs.filter(p => p.alias).map(p => [p.album, p.alias]));
    const scoped = scopedOptions(opts), all = users.filter(u => u.id !== w.self && matchesUser(u, scoped));
    if (opts.userIds?.some(id => !users.some(u => u.id === id && u.id !== w.self)))
        throw Error('指定友邻不在名册中');
    if (opts.mode != null && !['sample', 'all'].includes(opts.mode) || opts.mode === 'sample' && (!Number.isSafeInteger(opts.sample ?? 30) || (opts.sample ?? 30) < 0))
        throw Error('无效抽样模式或人数');
    const N = all.length, target = targetSettings(N, opts.targetRatio, opts.referenceRating), sampled = opts.mode === 'sample';
    const order = sampled ? shuffle(all.map(u => u.id).sort(), opts.seed ?? 42) : all.map(u => u.id);
    const requested = sampled ? order.slice(0, Math.max(0, opts.sample ?? 30)) : order;
    const requestedSet = new Set(requested), byUser = new Map(users.map(u => [u.id, u]));
    const full = new Set(requested.filter(id => scopeFull(byUser.get(id), 'collect')));
    const s = requested.length, failures = requested.filter(id => !full.has(id));
    const scopeComplete = !!w.rosterComplete || !!opts.userIds?.length;
    const canEstimate = sampled && s > 0 && !failures.length && scopeComplete;
    const roots = new Map(albums.map(a => [a.id, canonical(a.id, alias)]));
    const root = id => roots.get(id) ?? canonical(id, alias);
    const meta = new Map(albums.map(a => [a.id, a]));
    const own = new Map(), rows = new Map();
    const profiles = new Map(), priorHist = [0, 0, 0, 0, 0];
    // Scope-specific reference profiles: only complete user collections; no extrapolation from prefixes.
    if (opts.calibrate !== false)
        for (const c of collections) {
            if (!full.has(c.user) || c.status !== 'collect' || c.rating == null || !matchesGenre(meta.get(root(c.album)), opts.genre))
                continue;
            let h = profiles.get(c.user);
            if (!h) {
                h = [0, 0, 0, 0, 0];
                profiles.set(c.user, h);
            }
            h[c.rating - 1]++;
        }
    const preference = new Map(prefs.map(p => [p.album, p]));
    const versions = new Map();
    for (const a of albums) {
        let id = root(a.id);
        if (id !== a.id) {
            if (!versions.has(id))
                versions.set(id, [id]);
            versions.get(id).push(a.id);
        }
    }
    // Input contract: one normalized record per (user, original album), enforced by schema/IDB.
    // Unmerged albums need only counters; allocate per-user maps solely for explicit edition unions.
    const discoveryN = sampled ? Math.min(10, s) : 0, discoverySet = new Set(requested.slice(0, discoveryN));
    const temporal = opts.period ? { from: day(opts.period.from), to: day(opts.period.to), dated: 0, unknownDates: 0 } : null;
    if (temporal && temporal.from > temporal.to)
        throw Error('起始日期晚于结束日期');
    const keepListeners = opts.includeListeners !== false;
    function get(id) {
        let a = rows.get(id);
        if (!a) {
            a = { id, album: meta.get(id) || { id, title: id }, versions: versions.get(id) || [id], merged: versions.has(id) ? new Map() : null, L: 0, extra: 0, stalePositive: 0, neg: 0, rated: 0, sum: 0, sq: 0, hist: [0, 0, 0, 0, 0], discovery: 0, periodL: 0, periodExtra: 0, periodFullUnknown: 0, periodUnknownDates: 0, periodRated: 0, periodSum: 0, periodHist: [0, 0, 0, 0, 0], relativeSum: 0, relativeN: 0, rareFiveSum: 0, listeners: keepListeners ? [] : null };
            rows.set(id, a);
        }
        return a;
    }
    function mark(a, c, yes, unknown) {
        a.L++;
        let isFull = full.has(c.user);
        if (!isFull)
            a.extra++;
        const uLastAt = byUser.get(c.user)?.lastAt;
        if (!isFull && c.at && uLastAt && c.at < uLastAt)
            a.stalePositive++;
        if (discoverySet.has(c.user))
            a.discovery++;
        if (a.listeners)
            a.listeners.push(c.user);
        if (c.rating != null) {
            a.rated++;
            a.sum += c.rating;
            a.sq += c.rating * c.rating;
            a.hist[c.rating - 1]++;
            if (a.versions.length === 1 && profiles.has(c.user)) {
                let v = relativeRating(profiles.get(c.user), c.rating);
                if (v != null) {
                    a.relativeSum += v;
                    a.relativeN++;
                    if (c.rating === 5)
                        a.rareFiveSum += v;
                }
            }
        }
        if (temporal) {
            if (yes) {
                a.periodL++;
                if (!isFull)
                    a.periodExtra++;
                if (c.rating != null) {
                    a.periodRated++;
                    a.periodSum += c.rating;
                    a.periodHist[c.rating - 1]++;
                }
            }
            else if (unknown) {
                a.periodUnknownDates++;
                if (isFull)
                    a.periodFullUnknown++;
            }
        }
    }
    for (const c of collections) {
        if (c.user !== w.self && !requestedSet.has(c.user))
            continue;
        const id = root(c.album);
        if (!matchesGenre(meta.get(id), opts.genre))
            continue;
        if (c.user === w.self) {
            let o = own.get(id);
            if (!o) {
                o = { states: new Set(), ratings: [] };
                own.set(id, o);
            }
            o.states.add(c.status);
            if (c.status === 'collect' && c.rating != null)
                o.ratings.push(c);
            continue;
        }
        const a = get(id);
        if (c.status !== 'collect') {
            if (!a.merged && !full.has(c.user) && (!byUser.get(c.user)?.lastAt || c.at === byUser.get(c.user).lastAt))
                a.neg++;
            continue;
        }
        let yes = false, unknown = false;
        if (temporal) {
            if (!c.markedOn) {
                unknown = true;
                temporal.unknownDates++;
            }
            else {
                temporal.dated++;
                yes = c.markedOn >= temporal.from && c.markedOn <= temporal.to;
            }
        }
        if (a.merged) {
            let old = a.merged.get(c.user);
            let best = old?.c;
            if (!best || c.at > best.at || (c.at === best.at && c.album < best.album))
                best = c;
            a.merged.set(c.user, { c: best, yes: yes || !!old?.yes, unknown: unknown || !!old?.unknown });
        }
        else
            mark(a, c, yes, unknown);
    }
    const self = byUser.get(w.self);
    const exclude = ['collect', ...(opts.excludeWish === false ? [] : ['wish']), ...(opts.excludeDo === false ? [] : ['do'])];
    const selfComplete = exclude.every(t => scopeFull(self, t));
    let priorSum = 0, priorCount = 0;
    for (const a of rows.values()) {
        if (a.merged) {
            for (const v of a.merged.values())
                mark(a, v.c, v.yes, v.unknown);
            a.merged = null;
        }
        priorSum += a.sum;
        priorCount += a.rated;
        for (let i = 0; i < 5; i++)
            priorHist[i] += a.hist[i];
    }
    const prior = priorCount ? priorSum / priorCount : 3;
    const fitted = opts.priorStrength === 'auto' ? (full.size === s && s > 0 ? fitPriorStrength([...rows.values()].filter(a => a.rated > 0).map(a => a.hist)) : { strength: 5, fitted: false, reason: '所选用户的收藏范围不完整' }) : null;
    const modelPrior = ratingPrior(priorHist, fitted?.strength ?? opts.priorStrength ?? 5);
    const out = [];
    let candidateCount = 0;
    for (const a of rows.values()) {
        const { L, rated, sum, sq, hist } = a;
        if (!L)
            continue;
        const known = full.size + a.extra + a.neg, U = L + N - known, five = hist[4], low = hist[0] + hist[1], high = hist[3] + hist[4];
        const o = own.get(a.id);
        let ownState = o?.states.has('collect') ? 'collect' : o?.states.has('wish') ? 'wish' : o?.states.has('do') ? 'do' : 'none';
        const avg = rated ? sum / rated : null;
        const personalRating = o?.ratings.sort((a, b) => b.at.localeCompare(a.at) || a.album.localeCompare(b.album))[0]?.rating ?? null;
        const global = a.versions.length === 1 ? a.album.globalCount ?? null : null, pr = preference.get(a.id) || {};
        const excluded = !!o && exclude.some(t => o.states.has(t));
        const ownEvidence = excluded ? 'known_excluded' : selfComplete ? 'confirmed_unmarked' : 'unverified';
        const row = { id: a.id, ...a.album, ...(temporal ? { periodL: a.periodL, periodU: Math.min(U, a.periodL + N - full.size - a.periodExtra + a.periodFullUnknown), periodUnknownDates: a.periodUnknownDates, periodRated: a.periodRated, periodAvg: a.periodRated ? a.periodSum / a.periodRated : null, periodHist: a.periodHist, releaseClass: releaseClass(a.album, temporal.from, temporal.to) } : {}), versions: a.versions, L, U, known, stalePositive: a.stalePositive, rated, avg, five, fiveRatio: rated ? five / rated : null, bayes: rated ? (sum + 5 * prior) / (rated + 5) : null, sd: rated ? Math.sqrt(Math.max(0, sq / rated - avg * avg)) : null, polar: rated ? Math.min(low, high) / rated : null, hist, personalRating, gap: personalRating != null && avg != null ? Math.abs(personalRating - avg) : null, ownState, ownEvidence, excluded, globalCount: global, ...((Object.hasOwn(a.album, 'globalCountAt') || a.album.at) ? { globalCountAt: global == null ? null : a.album.globalCountAt ?? a.album.at ?? null } : {}), share: global > 0 && L <= global ? L / global : null, globalInconsistent: global != null && global < L, coverage: N ? L / N : 0, estimate: canEstimate ? N * L / s : null, flags: pr.flags || {} };
        Object.assign(row, ratingMetrics(hist, modelPrior));
        row.quality = qualityScore(rated, sum, opts.qualityBudget ?? .5);
        row.targetQuality = targetQualityScore(rated, sum, N, target.targetRatio, target.referenceRating);
        row.ratingCoverage = N ? rated / N : 0;
        row.targetSupport = target.targetCount ? Math.min(1, rated / target.targetCount) : null;
        row.relativeN = a.relativeN;
        row.relative = a.relativeN ? a.relativeSum / a.relativeN : null;
        row.relativeShrunk = a.relativeN ? (a.relativeSum + 2.5) / (a.relativeN + 5) : null;
        row.rareFive = a.relativeN ? a.rareFiveSum : null;
        row.above45 = aboveTargetLower(row.posterior, row.posteriorSD, 4.5);
        // Deterministic bounds for original releases. A missing merged edition can change the chosen rating; do not certify it.
        const unknown = N - known;
        const caps = [0, 0, 0, 0, 0, unknown];
        if (a.versions.length === 1 || full.size === N) {
            let raw = ratingBounds(rated, sum, caps, 3, 0, 1), adj = ratingBounds(rated, sum, caps, modelPrior.mean, modelPrior.strength, 1);
            let qual = qualityBounds(rated, sum, caps, opts.qualityBudget ?? .5);
            let tq = targetQualityBounds(rated, sum, caps, N, target.targetRatio, target.referenceRating);
            Object.assign(row, { targetQualityLower: tq?.lower ?? null, targetQualityUpper: tq?.upper ?? null, qualityLower: qual?.lower ?? null, qualityUpper: qual?.upper ?? null, ratedMax: rated + unknown, fiveMax: five + unknown, avgLower: raw?.lower ?? null, avgUpper: raw?.upper ?? null, posteriorMin: adj?.lower ?? null, posteriorMax: adj?.upper ?? null });
        }
        else
            Object.assign(row, { targetQualityLower: null, targetQualityUpper: null, qualityLower: null, qualityUpper: null, ratedMax: null, fiveMax: null, avgLower: null, avgUpper: null, posteriorMin: null, posteriorMax: null });
        if (keepListeners)
            row.listeners = a.listeners;
        if (canEstimate && s > discoveryN) {
            row.discovery = a.discovery;
            if (row.discovery) {
                candidateCount++;
                row.validatedEstimate = row.discovery + (N - discoveryN) * (L - row.discovery) / (s - discoveryN);
            }
        }
        out.push(row);
    }
    const eligible = out.filter(a => !a.excluded), observedTop = out.slice().sort((a, b) => b.L - a.L || a.id.localeCompare(b.id));
    const ownCounts = { collect: 0, wish: 0, do: 0 };
    for (const o of own.values())
        for (const t of STATES)
            if (o.states.has(t))
                ownCounts[t]++;
    const selfEvidence = {
        complete: selfComplete,
        exclude,
        missing: exclude.filter(t => !scopeFull(self, t)),
        states: Object.fromEntries(STATES.map(t => [t, {
            coverage: self?.coverage?.[t] ?? 'unknown',
            at: self?.coverageAt?.[t] ?? null,
            count: ownCounts[t],
        }])),
    };
    const times = [...new Set(users.flatMap(u => Object.values(u.coverageAt || {})))].filter(Boolean).sort();
    return { rows: out, period: temporal ? { from: temporal.from, to: temporal.to, dated: temporal.dated, unknownDates: temporal.unknownDates, rosterAt: opts.rosterAt || null } : null, N, s, selectedIds: requested, completeIds: [...full], discoveryN, candidateCount, full: full.size, failures, canEstimate, selfComplete, selfEvidence, rosterComplete: scopeComplete, qualityBudget: opts.qualityBudget ?? .5, target, priorModel: modelPrior, priorFit: fitted, scope: { userIds: opts.userIds ?? null, groups: opts.groups ?? null, group: opts.group || null, genre: opts.genre || null }, ownCounts, ownSize: own.size, unseen: N - full.size, prior, observedTop: observedTop.slice(0, 100).map(r => ({ id: r.id, L: r.L, ownState: r.ownState })), timeRange: [times[0] || null, times.at(-1) || null], eligible: eligible.length };
}
export function ranking(rows, { view = 'miss', sort = view === 'period' ? 'periodL' : 'L', min = 1, minRated = 0, search = '', type = '', showHidden = false, flags = '', globalMax = 10000, release = '', onlyUnmarked = false, yearFrom = null, yearTo = null } = {}) {
    let q = search.toLocaleLowerCase().trim();
    let a = rows.filter(r => (view === 'period' ? !onlyUnmarked || !r.excluded : view === 'coverage' || view === 'gap' || !r.excluded) && (showHidden || (!r.flags.hidden && !r.flags.uninterested)) && (view === 'period' ? r.periodL >= min && r.periodU > 0 : r.L >= min) && r.rated >= minRated && (!q || `${r.title} ${r.artist || ''} ${r.year || ''} ${r.id} ${r.genre || ''}`.toLocaleLowerCase().includes(q)) && (!type || r.type === type) && (!flags || r.flags[flags]) && (!release || r.releaseClass === release) && (yearFrom == null || r.year != null && r.year >= yearFrom) && (yearTo == null || r.year != null && r.year <= yearTo));
    if (view === 'high')
        a = a.filter(r => r.rated > 0);
    if (view === 'rare')
        a = a.filter(r => r.globalCount == null || r.globalCount <= globalMax);
    if (view === 'gap')
        a = a.filter(r => r.gap != null);
    if (['five', 'low', 'polar'].includes(view))
        a = a.filter(r => r.rated > 0);
    const direction = sort === 'lowAvg' || sort === 'globalCount' ? 1 : -1, k = sort === 'lowAvg' ? 'avg' : sort;
    return a.sort((x, y) => {
        let vx = x[k], vy = y[k];
        if (vx == null && vy != null)
            return 1;
        if (vy == null && vx != null)
            return -1;
        return (vx == null ? 0 : direction * (vx - vy)) || (k === 'targetQuality' || k === 'periodAvg' ? (y.avg ?? 0) - (x.avg ?? 0) : view === 'period' ? y.periodL - x.periodL : y.L - x.L) || x.id.localeCompare(y.id);
    });
}
export function certify(rows, k, unseen) {
    let sorted = rows.slice().sort((a, b) => b.L - a.L || a.id.localeCompare(b.id));
    if (sorted.length < k)
        return false;
    let cutoff = sorted[k - 1].L, max = unseen;
    for (let i = k; i < sorted.length; i++)
        max = Math.max(max, sorted[i].U);
    return cutoff > max;
}
export function csvEncode(rows, keys) { const esc = v => '"' + String(v ?? '').replace(/^[\s]*[=+\-@]/, m => "'" + m).replaceAll('"', '""') + '"'; return [keys.map(esc).join(','), ...rows.map(r => keys.map(k => esc(r[k])).join(','))].join('\r\n'); }
export function parseCSV(text) {
    if (typeof text !== 'string')
        throw Error('CSV 必须为文本');
    text = text.replace(/^\uFEFF/, '');
    let rows = [], row = [], v = '', quoted = false, closed = false;
    for (let i = 0; i < text.length; i++) {
        let c = text[i];
        if (quoted) {
            if (c === '"') {
                if (text[i + 1] === '"') {
                    v += '"';
                    i++;
                }
                else {
                    quoted = false;
                    closed = true;
                }
            }
            else
                v += c;
            continue;
        }
        if (c === '"' && !v && !closed) {
            quoted = true;
            continue;
        }
        if (c === ',' || c === '\n' || c === '\r') {
            row.push(v);
            v = '';
            closed = false;
            if (c !== ',') {
                if (c === '\r' && text[i + 1] === '\n')
                    i++;
                if (row.some(Boolean))
                    rows.push(row);
                row = [];
            }
            continue;
        }
        if (closed || c === '"')
            throw Error('CSV 引号格式错误');
        v += c;
    }
    if (quoted)
        throw Error('CSV 引号未闭合');
    row.push(v);
    if (row.some(Boolean))
        rows.push(row);
    let header = rows.shift();
    if (!header)
        return [];
    header[0] = header[0].replace(/^\uFEFF/, '');
    if (new Set(header).size !== header.length)
        throw Error('CSV 重复列名');
    return rows.map(r => {
        if (r.length !== header.length)
            throw Error('CSV 列数不一致');
        return Object.fromEntries(header.map((h, i) => [h, r[i]]));
    });
}
