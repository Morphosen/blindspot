import { minimaxSelection } from './interval-selection.js';
import { qualityScore, qualityBounds, scoreExtrema, targetSettings, targetQualityScore, targetQualityBounds } from './quality.js';
import { relativeRating } from './ratings.js';
import { profilePrefix } from './boundaries.js';
// Independent evidence query. Never import this projection as a complete collection.
// A user-declared complete rating prefix t means ALL ratings >= t are included.
// t=6: no completeness; t=1: all explicit ratings, NOT all listened records.
const isID = x => typeof x === 'string' && x.trim() === x && x.length > 0 && x.length <= 200;
const sum = a => a.reduce((s, x) => s + x, 0);
export function ratingBounds(n, points, caps, priorMean = 3, strength = 5, minRated = 1) {
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(points) || points < n || points > 5 * n || !Array.isArray(caps) || caps.length !== 6 || caps.some(x => !Number.isSafeInteger(x) || x < 0) || !Number.isFinite(priorMean) || priorMean < 1 || priorMean > 5 || !Number.isFinite(strength) || strength < 0 || strength > 1000 || !Number.isSafeInteger(minRated) || minRated < 0)
        throw Error('无效评分边界参数');
    const possible = sum(caps.slice(1)), total = n + possible;
    if (!Number.isSafeInteger(total) || total > Math.floor(Number.MAX_SAFE_INTEGER / 5))
        throw Error('评分人数超过安全范围');
    if (total < Math.max(1, minRated))
        return null;
    const p = strength * priorMean, score = (s, k) => (s + p) / (k + strength);
    // Lower: all possible missing ratings are 1; upper: take largest caps first,
    // evaluate every feasible number of additional ratings (including zero).
    let lower = score(points + possible, total), upper = -Infinity, k = 0, s = points;
    if (n >= Math.max(1, minRated))
        upper = score(s, n);
    for (let cap = 5; cap >= 1; cap--) {
        const count = caps[cap], need = Math.max(1, minRated) - n - k;
        if (need > 0 && need <= count)
            upper = Math.max(upper, score(s + need * cap, n + k + need));
        s += count * cap;
        k += count;
        if (n + k >= Math.max(1, minRated))
            upper = Math.max(upper, score(s, n + k));
    }
    return { lower, upper, ratedMin: n, ratedMax: total };
}
export function prefixRank(raw, opts = {}) {
    if (Array.isArray(raw?.users) && (raw.users.length > 100000 || raw.users.reduce((n, u) => n + (Array.isArray(u?.records) ? u.records.length : 0), 0) > 2000000))
        throw Error('评分证据超过本地规模上限');
    const countMode = raw?.format === 'blindspot-count-evidence-v1';
    if (countMode)
        raw = profilePrefix(raw);
    if (raw?.format !== 'blindspot-rating-prefix-v1' || !['real', 'demo'].includes(raw.kind) || !isID(raw.account) || !Array.isArray(raw.users) || !Number.isFinite(Date.parse(raw.observedAt)))
        throw Error('需要有效评分证据文件及观察时间');
    const goal = opts.goal ?? 'five', k = opts.k ?? 50, epsilon = opts.epsilon ?? 0, minRated = opts.minRated ?? (goal === 'targetQuality' ? 2 : ['avg', 'bayes', 'quality'].includes(goal) ? 3 : 0), minListened = opts.minListened ?? 1;
    const strength = goal === 'avg' ? 0 : opts.priorStrength ?? 5, mean = opts.priorMean ?? 3.8, budget = opts.qualityBudget ?? .5;
    qualityScore(1, 1, budget);
    if (opts.selection != null && !['observed', 'lower', 'minimax'].includes(opts.selection))
        throw Error('无效候选选择');
    if (!['five', 'listen', 'avg', 'bayes', 'quality', 'targetQuality'].includes(goal) || ![k, minRated, minListened].every(Number.isSafeInteger) || k < 1 || k > 200000 || minRated < 0 || minListened < 1 || !Number.isFinite(epsilon) || epsilon < 0 || !Number.isFinite(strength) || strength < 0 || strength > 1000 || !Number.isFinite(mean) || mean < 1 || mean > 5)
        throw Error('无效榜单参数');
    const ids = new Set(), rows = new Map(), globalCaps = Array(6).fill(0), globalMins = Array(6).fill(0);
    let nonFull = 0, records = 0;
    if (!Array.isArray(raw.excludeIds ?? []) || (raw.excludeIds ?? []).some(x => !isID(x)))
        throw Error('排除 ID 无效');
    const excluded = new Set(raw.excludeIds ?? []);
    for (const u of raw.users) {
        if (!isID(u.id) || ids.has(u.id) || !Number.isInteger(u.threshold) || u.threshold < 1 || u.threshold > 6 || !Array.isArray(u.records) || typeof u.fullCollect !== 'boolean')
            throw Error('无效或重复的用户证据');
        ids.add(u.id);
        let cap = u.fullCollect ? 0 : u.threshold - 1, min = cap ? 1 : 0;
        if (countMode) {
            const rem = u.profile.histogram.map((v, i) => v - u.counts[i + 1]);
            cap = 0;
            min = 0;
            for (let j = 0; j < 5; j++)
                if (rem[j]) {
                    min ||= j + 1;
                    cap = j + 1;
                }
        }
        globalCaps[cap]++;
        globalMins[min]++;
        if (!u.fullCollect)
            nonFull++;
        const seen = new Set();
        for (const c of u.records) {
            if (!isID(c.album) || seen.has(c.album) || !(c.rating === null || Number.isInteger(c.rating) && c.rating >= 1 && c.rating <= 5))
                throw Error('无效或重复的评分关系');
            seen.add(c.album);
            records++;
            if (excluded.has(c.album))
                continue;
            let r = rows.get(c.album);
            if (!r) {
                r = { id: c.album, title: typeof c.title === 'string' ? c.title : c.album, L: 0, rated: 0, sum: 0, five: 0, hist: [0, 0, 0, 0, 0], usedCaps: Array(6).fill(0), usedMins: Array(6).fill(0), usedNonFull: 0, relativeSum: 0, relativeN: 0 };
                rows.set(c.album, r);
            }
            r.L++;
            r.usedCaps[cap]++;
            r.usedMins[min]++;
            if (!u.fullCollect)
                r.usedNonFull++;
            if (c.rating !== null) {
                r.rated++;
                r.sum += c.rating;
                r.five += Number(c.rating === 5);
                r.hist[c.rating - 1]++;
                if (countMode) {
                    const v = relativeRating(u.profile.histogram, c.rating);
                    if (v !== null) {
                        r.relativeSum += v;
                        r.relativeN++;
                    }
                }
            }
        }
    }
    const target = targetSettings(ids.size, opts.targetRatio, opts.referenceRating);
    function bounds(r) {
        const caps = globalCaps.map((v, i) => v - r.usedCaps[i]), mins = globalMins.map((v, i) => v - r.usedMins[i]);
        const ratedMax = r.rated + sum(caps.slice(1)), listenMax = r.L + nonFull - r.usedNonFull;
        if (ratedMax < minRated || listenMax < minListened)
            return null;
        let b = goal === 'targetQuality' ? targetQualityBounds(r.rated, r.sum, caps, target.population, target.targetRatio, target.referenceRating, minRated, mins) : goal === 'quality' ? qualityBounds(r.rated, r.sum, caps, budget, minRated, mins) : countMode ? scoreExtrema(r.rated, r.sum, caps, mins, (n, s) => (s + strength * mean) / (n + strength), minRated) : ratingBounds(r.rated, r.sum, caps, mean, strength, minRated), lower, upper, score;
        if (goal === 'five') {
            lower = r.five;
            upper = r.five + caps[5];
            score = r.five;
        }
        else if (goal === 'listen') {
            lower = r.L;
            upper = listenMax;
            score = r.L;
        }
        else {
            if (!b)
                return null;
            ({ lower, upper } = b);
            score = goal === 'targetQuality' ? targetQualityScore(r.rated, r.sum, target.population, target.targetRatio, target.referenceRating) : goal === 'quality' ? qualityScore(r.rated, r.sum, budget) : r.rated ? (r.sum + strength * mean) / (r.rated + strength) : null;
        }
        return { id: r.id, title: r.title, L: r.L, U: listenMax, rated: r.rated, ratedMax, five: r.five, fiveMax: r.five + caps[5], hist: r.hist, relative: countMode && r.relativeN ? r.relativeSum / r.relativeN : null, relativeN: r.relativeN ?? 0, score, lower, upper, guaranteed: r.rated >= minRated && r.L >= minListened && (!['avg', 'bayes', 'quality', 'targetQuality'].includes(goal) || r.rated > 0), exactMetric: Math.abs(upper - lower) < 1e-12 };
    }
    const unseen = bounds({ id: null, L: 0, rated: 0, sum: 0, five: 0, hist: [0, 0, 0, 0, 0], usedCaps: [0, 0, 0, 0, 0, 0], usedMins: [0, 0, 0, 0, 0, 0], usedNonFull: 0 });
    const result = [...rows.values()].map(bounds).filter(Boolean).sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || a.id.localeCompare(b.id));
    const candidates = result.filter(r => r.guaranteed && r.score !== null);
    if (opts.selection === 'lower')
        candidates.sort((a, b) => b.lower - a.lower || b.score - a.score || a.id.localeCompare(b.id));
    const optimal = opts.selection === 'minimax' ? minimaxSelection(result, k, unseen?.upper ?? -Infinity) : null;
    const top = optimal?.top ?? candidates.slice(0, k), chosen = new Set(top.map(r => r.id));
    let competitor = unseen?.upper ?? -Infinity;
    for (const r of result)
        if (!chosen.has(r.id))
            competitor = Math.max(competitor, r.upper);
    const cutoff = top.length === k ? top.reduce((v, r) => Math.min(v, r.lower), Infinity) : null;
    const queryKind = opts.queryKind ?? (opts.onlyUnmarked ? 'unmarked' : 'explicit-exclusion');
    if (!['unmarked', 'explicit-exclusion'].includes(queryKind) || opts.onlyUnmarked === true && queryKind !== 'unmarked')
        throw Error('查询口径无效');
    const selfEvidence = raw.selfEvidence;
    const selfVerified = raw.selfComplete === true && Array.isArray(raw.excludeIds) && !!selfEvidence && selfEvidence.complete === true && selfEvidence.kind === raw.kind && isID(raw.self) && !ids.has(raw.self) && selfEvidence.userId === raw.self && Array.isArray(selfEvidence.excludeIds) && JSON.stringify([...new Set(selfEvidence.excludeIds)].sort()) === JSON.stringify([...excluded].sort()) && selfEvidence.account === raw.account && selfEvidence.scope === raw.scope && typeof raw.scope === 'string' && selfEvidence.snapshot === raw.snapshot && typeof raw.snapshot === 'string' && Date.parse(selfEvidence.observedAt) === Date.parse(raw.observedAt) && Array.isArray(selfEvidence.statuses) && ['collect', 'wish', 'do'].every(s => selfEvidence.statuses.includes(s));
    const scopeCertified = raw.rosterComplete === true && (queryKind === 'explicit-exclusion' || selfVerified);
    const certificate = { version: goal === 'targetQuality' ? 3 : 2, ...(goal === 'targetQuality' ? { target } : {}), queryKind, selfComplete: raw.selfComplete === true, selfVerified, selfEvidence: selfVerified ? { kind: selfEvidence.kind, userId: selfEvidence.userId, account: selfEvidence.account, scope: selfEvidence.scope, snapshot: selfEvidence.snapshot, observedAt: selfEvidence.observedAt, statuses: ['collect', 'wish', 'do'] } : null, excludeIds: [...excluded].sort(), snapshot: raw.snapshot ?? null, scope: raw.scope ?? null, observedAt: raw.observedAt, goal, k, minRated, minListened, epsilon, qualityBudget: budget, priorMean: mean, priorStrength: strength, scopeCertified };
    // Strict certificate is for membership, not order or exact counts; ties are not strict.
    const strict = scopeCertified && cutoff !== null && cutoff > competitor + 1e-10;
    const withinTolerance = scopeCertified && cutoff !== null && cutoff + epsilon >= competitor - 1e-10;
    return { format: 'blindspot-prefix-ranking-v1', kind: raw.kind, account: raw.account, source: typeof raw.source === 'string' ? raw.source.slice(0, 500) : 'local-file', observedAt: raw.observedAt, N: ids.size, records, goal, k, minRated, minListened, ...(goal === 'targetQuality' ? { target } : {}), priorMean: mean, priorStrength: strength, qualityBudget: budget, selection: opts.selection ?? 'observed', optimalGap: optimal?.optimalGap ?? null, countEvidence: countMode, certificate, queryKind, epsilon, scopeCertified, exactTopK: strict, withinTolerance: strict || withinTolerance, cutoff, competitor: Number.isFinite(competitor) ? competitor : null, unseenUpper: unseen?.upper ?? null, top: top.map(r => r.id), rows: result, coverage: { caps: globalCaps, fullCollect: ids.size - nonFull }, note: '仅根据声明的同期评分范围；不是实时平台数据或概率置信区间。' };
}
// The acquisition plan is a cost model, never a network executor.
export function acquisitionPlan(users, { goal = 'listen', pageSize = 15 } = {}) {
    if (!['five', 'listen', 'avg', 'bayes', 'quality', 'targetQuality', 'period'].includes(goal) || !Number.isSafeInteger(pageSize) || pageSize < 1)
        throw Error('无效获取计划');
    const field = goal === 'five' ? 'five' : goal === 'period' ? 'period' : goal === 'listen' ? 'total' : 'rated';
    let fullPages = 0, projectionPages = 0, unknown = 0;
    for (const u of users) {
        if (!Number.isSafeInteger(u.total) || u.total < 0)
            throw Error('无效收藏规模');
        fullPages += Math.max(1, Math.ceil(u.total / pageSize));
        const v = u[field];
        if (v == null) {
            unknown++;
            continue;
        }
        if (!Number.isSafeInteger(v) || v < 0 || v > u.total)
            throw Error('无效投影规模');
        // at least one boundary probe for an empty projection; if projection equals total no extra page.
        projectionPages += Math.min(Math.max(1, Math.ceil(u.total / pageSize)), Math.ceil(v / pageSize) + (v < u.total || v === 0 ? 1 : 0));
    }
    return { goal, field, fullPages, projectionPages: unknown ? null : projectionPages, unknown, conditional: field !== 'total', note: '理论页数；须验证完整性、稳定排序、边界及授权。平均分只能从完整评分或严格上下界得到。' };
}
export function verifyPrefixCertificate(raw, claimed) {
    const c = claimed?.certificate;
    if (![2,3].includes(c?.version) || (c.version === 3) !== (c.goal === 'targetQuality'))
        throw Error('需要有效 v2/v3 查询证书');
    const actual = prefixRank(raw, { queryKind: c.queryKind, goal: c.goal, k: c.k, minRated: c.minRated, minListened: c.minListened, epsilon: c.epsilon, priorMean: c.priorMean, priorStrength: c.priorStrength, qualityBudget: c.qualityBudget, targetRatio: c.target?.targetRatio, referenceRating: c.target?.referenceRating, selection: claimed.selection });
    const fields = ['certificate', 'target', 'top', 'exactTopK', 'withinTolerance', 'cutoff', 'competitor', 'unseenUpper', 'scopeCertified', 'account', 'kind', 'observedAt', 'N', 'records'];
    return { matches: fields.every(k => JSON.stringify(actual[k]) === JSON.stringify(claimed[k])) && Array.isArray(claimed.rows) && actual.rows.length === claimed.rows.length && actual.rows.every((r, i) => JSON.stringify(r) === JSON.stringify(claimed.rows[i])), actual, note: '仅对指定原始证据重算；不认证外部数据来源、授权或当前状态。' };
}
