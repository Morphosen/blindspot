// Only local or explicitly authorized adapter data. No fetch, URLs, credentials or network access.
// Page indices zero based. Contract: complete, frozen snapshot, globally descending 5..0.
const validInt = x => Number.isSafeInteger(x) && x >= 0;
const goodID = x => typeof x === 'string' && x.trim() === x && x.length > 0 && x.length <= 200;
export function validateProfile(p) {
    if (!p || !goodID(p.userId) || !goodID(p.snapshot) || !['real', 'demo'].includes(p.kind) || !goodID(p.account) || !goodID(p.scope) || !Number.isFinite(Date.parse(p.observedAt)) || !validInt(p.total) || !Array.isArray(p.histogram) || p.histogram.length !== 5 || p.histogram.some(x => !validInt(x)) || !validInt(p.unrated) || p.histogram.reduce((a, b) => a + b, 0) + p.unrated !== p.total || p.complete !== true)
        throw Error('评分画像不完整或计数不一致');
    return { userId: p.userId, snapshot: p.snapshot, kind: p.kind, account: p.account, scope: p.scope, observedAt: p.observedAt, total: p.total, histogram: [...p.histogram], unrated: p.unrated, complete: true, rated: p.total - p.unrated };
}
// Derive coverage only when explicit same-snapshot trusted counts have been supplied.
// Equal counts with unique IDs exhaust the corresponding category; not a proof of source authenticity.
export function profilePrefix(raw) {
    if (raw?.format !== 'blindspot-count-evidence-v1' || !['demo', 'real'].includes(raw.kind) || !goodID(raw.account) || !goodID(raw.scope) || !goodID(raw.snapshot) || !Number.isFinite(Date.parse(raw.observedAt)) || !Array.isArray(raw.users))
        throw Error('评分计数证据格式无效');
    const ids = new Set();
    const users = raw.users.map(u => {
        if (!goodID(u.id) || ids.has(u.id) || !Array.isArray(u.records))
            throw Error('重复或无效用户');
        ids.add(u.id);
        const p = validateProfile(u.profile);
        if (p.userId !== u.id || p.account !== raw.account || p.kind !== raw.kind || p.scope !== raw.scope || p.snapshot !== raw.snapshot || Date.parse(p.observedAt) !== Date.parse(raw.observedAt))
            throw Error('画像与收藏证据范围或快照不一致');
        const counts = Array(6).fill(0), seen = new Set();
        for (const r of u.records) {
            if (!goodID(r.album) || seen.has(r.album) || !(r.rating === null || Number.isInteger(r.rating) && r.rating >= 1 && r.rating <= 5))
                throw Error('无效或重复收藏');
            seen.add(r.album);
            counts[r.rating ?? 0]++;
        }
        const totals = [p.unrated, ...p.histogram];
        if (counts.some((n, i) => n > totals[i]))
            throw Error('收藏数量超过画像计数');
        let threshold = 6;
        for (let s = 5; s >= 1; s--) {
            if (counts[s] !== totals[s])
                break;
            threshold = s;
        }
        return { id: u.id, threshold, fullCollect: counts.every((n, i) => n === totals[i]), records: u.records, profile: p, counts };
    });
    return { ...raw, format: 'blindspot-rating-prefix-v1', users, source: 'same-snapshot-count-evidence' };
}
// Shared threshold search. Each fetched page simultaneously bounds ALL five thresholds.
// For a threshold t, count of ratings >= t lies in [lo,hi] (record counts).
// Each probe is a genuine page read and cached. If a provider fails, reject, never infer zeros.
export async function ratingBoundaries(meta, readPage, { strategy = 'shared', thresholds = [1, 2, 3, 4, 5], maxProbes = 1000, signal, hints = {} } = {}) {
    if (!meta || !validInt(meta.total) || !Number.isSafeInteger(meta.pageSize) || meta.pageSize < 1 || !goodID(meta.snapshot) || meta.sortedDescending !== true || meta.frozen !== true || !['shared', 'binary', 'gallop', 'hinted'].includes(strategy) || !Number.isSafeInteger(maxProbes) || maxProbes < 0 || !Array.isArray(thresholds) || !thresholds.length || thresholds.some(t => !Number.isInteger(t) || t < 1 || t > 5))
        throw Error('需要已确认的稳定有序快照');
    const { total, pageSize, snapshot } = meta, P = Math.ceil(total / pageSize), ts = [...new Set(thresholds)].sort((a, b) => b - a), bounds = new Map(ts.map(t => [t, [0, total]])), cache = new Map(), seen = new Map(), trace = [];
    async function probe(i) {
        if (signal?.aborted)
            throw Error('已取消');
        if (cache.has(i))
            return cache.get(i);
        if (i < 0 || i >= P || trace.length >= maxProbes)
            throw Error('查询预算耗尽或页码异常');
        const page = await readPage(i);
        if (signal?.aborted)
            throw Error('已取消');
        if (page?.snapshot !== snapshot || page.index !== i || page.total !== total || !Array.isArray(page.records) || page.records.length !== Math.min(pageSize, total - i * pageSize))
            throw Error('快照变化、访问失败或页面不完整');
        let prev = 6;
        for (const r of page.records) {
            const v = r.rating ?? 0;
            if (!goodID(r.album) || !(r.rating === null || Number.isInteger(r.rating) && r.rating >= 1 && r.rating <= 5) || v > prev || seen.has(r.album))
                throw Error('评分顺序或条目唯一性异常');
            prev = v;
            seen.set(r.album, i);
        }
        const vals = page.records.map(r => r.rating ?? 0), offset = i * pageSize;
        for (const t of ts) {
            const b = bounds.get(t), n = vals.filter(v => v >= t).length;
            if (n === 0)
                b[1] = Math.min(b[1], offset);
            else if (n === vals.length)
                b[0] = Math.max(b[0], offset + n);
            else {
                b[0] = Math.max(b[0], offset + n);
                b[1] = Math.min(b[1], offset + n);
            }
            if (b[0] > b[1])
                throw Error('跨页评分排序不一致');
        }
        for (const [j, p] of cache) {
            if ((j < i && p.last < vals[0]) || (j > i && p.first > vals.at(-1)))
                throw Error('跨页评分排序异常');
        }
        const out = { first: vals[0], last: vals.at(-1), records: page.records };
        cache.set(i, out);
        trace.push(i);
        return out;
    }
    const midPage = ([lo, hi]) => Math.floor((lo + Math.floor((hi - lo - 1) / 2)) / pageSize);
    // Prior snapshot counts are search hints ONLY. A fresh snapshot must independently bracket every boundary.
    if (strategy === 'hinted' && P) {
        for (const t of ts) {
            const hint = hints[t];
            if (!validInt(hint))
                continue;
            let [lo, hi] = bounds.get(t);
            if (lo === hi)
                continue;
            const anchor = Math.min(P - 1, Math.floor(Math.max(lo, Math.min(hi, hint)) / pageSize));
            await probe(anchor);
            // Exponential search from the hinted page in the direction of the still-open boundary.
            for (let d = 1; bounds.get(t)[0] < bounds.get(t)[1]; d *= 2) {
                const [a, b] = bounds.get(t), start = anchor * pageSize, end = Math.min(total, start + pageSize);
                const direction = a >= end ? 1 : b <= start ? -1 : 0;
                if (!direction)
                    break;
                const i = anchor + d * direction;
                if (i < 0 || i >= P)
                    break;
                const p = await probe(i);
                if (direction === 1 && p.last < t || direction === -1 && p.first >= t)
                    break;
            }
        }
    }
    if (strategy === 'gallop' && P) {
        const t = ts[0];
        for (let i = 0; i < P && bounds.get(t)[0] < bounds.get(t)[1]; i = i === 0 ? 1 : i * 2) {
            const p = await probe(i);
            if (p.last < t)
                break;
        }
    }
    if (strategy === 'binary') {
        // Independent threshold binary searches share cached pages, but no adaptive threshold selection.
        for (const t of ts)
            while (bounds.get(t)[0] < bounds.get(t)[1])
                await probe(midPage(bounds.get(t)));
    }
    else {
        while ([...bounds.values()].some(([l, h]) => l < h)) {
            const pending = [...bounds.values()].filter(([l, h]) => l < h);
            // Candidate midpoints; favor probes intersecting the most unresolved ranges; tie by balanced width.
            const candidates = [...new Set(pending.map(midPage))];
            let best = null, bestV = -1;
            for (const p of candidates) {
                let v = 0;
                const l = p * pageSize, h = Math.min(total, l + pageSize);
                for (const [a, b] of pending)
                    if (a < h && b > l) {
                        const span = b - a;
                        v += 1 + Math.min(Math.max(0, l - a), Math.max(0, b - h)) / span;
                    }
                if (v > bestV) {
                    best = p;
                    bestV = v;
                }
            }
            await probe(best);
        }
    }
    const counts = Object.fromEntries(ts.map(t => [t, bounds.get(t)[0]]));
    const histogram = ts.length === 5 ? [counts[1] - counts[2], counts[2] - counts[3], counts[3] - counts[4], counts[4] - counts[5], counts[5]] : null;
    return { snapshot, total, thresholdCounts: counts, histogram, unrated: histogram ? total - counts[1] : null, probes: trace.length, trace, observedRecords: [...cache.values()].flatMap(p => p.records), conditional: true, note: '仅在已确认的冻结全局单调快照下成立；边界计数不是完整唱片名单。' };
}
// Offline page export: complete pages only; no network. Unprovided pages cause a hard failure.
export async function boundariesFromFile(raw, opts = {}) {
    if (raw?.format !== 'blindspot-sorted-pages-v1' || !['demo', 'real'].includes(raw.kind) || !Array.isArray(raw.pages))
        throw Error('无效排序页文件');
    const pages = new Map();
    for (const p of raw.pages) {
        if (!validInt(p.index) || pages.has(p.index))
            throw Error('重复或无效页');
        pages.set(p.index, p);
    }
    return ratingBoundaries(raw.meta, i => {
        if (!pages.has(i))
            throw Error('缺少所需页 ' + i);
        return pages.get(i);
    }, opts);
}
// Plan exact sorted-list page intersections for selected star layers. The profile must
// describe the identical frozen, globally sorted snapshot; counts alone do not reveal IDs.
// Return reusable/probe page numbers, not network URLs or an automatic scan.
export function ratingLayerPlan(profile, { pageSize = 15, stars = [5], snapshot, sortedDescending = false, frozen = false, cachedPages = [] } = {}) {
    const p = validateProfile(profile);
    if (snapshot !== p.snapshot || sortedDescending !== true || frozen !== true || !Number.isSafeInteger(pageSize) || pageSize < 1 || !Array.isArray(stars) || !stars.length || stars.some(x => !Number.isInteger(x) || x < 0 || x > 5) || !Array.isArray(cachedPages) || cachedPages.some(x => !validInt(x) || x >= Math.ceil(p.total / pageSize)))
        throw Error('需要同一冻结有序快照及有效页码');
    const wanted = new Set(stars), cache = new Set(cachedPages), pages = new Set(), ranges = [];
    let start = 0;
    for (let s = 5; s >= 0; s--) {
        const n = s ? p.histogram[s - 1] : p.unrated, end = start + n;
        if (wanted.has(s) && n) {
            ranges.push({ star: s, start, end, count: n });
            for (let i = Math.floor(start / pageSize); i <= Math.floor((end - 1) / pageSize); i++)
                pages.add(i);
        }
        start = end;
    }
    const all = [...pages].sort((a, b) => a - b), missing = all.filter(i => !cache.has(i));
    return { snapshot, scope: p.scope, account: p.account, userId: p.userId, stars: [...wanted].sort((a, b) => b - a), ranges, pages: all, missingPages: missing, reusablePages: all.filter(i => cache.has(i)), fullPages: Math.ceil(p.total / pageSize), expectedRecords: ranges.reduce((n, r) => n + r.count, 0), conditional: true, note: '计数与页顺序均需同快照；缓存页编号仅用于规划，执行时必须验证实际页及条目。' };
}
