import { prefixRank } from './acquisition.js';
import { profilePrefix } from './boundaries.js';
import { qualityScore, targetQualityScore } from './quality.js';
import { relativeRating } from './ratings.js';
// A complete per-album response is a distinct capability, NOT a review page.
// Local fixtures / explicitly authorized sources only. No network implementation.
const eq = (a, b) => a === b;
const eps = 1e-10;
export function refinementPlan(raw, checks = [], options = {}) {
    const opts = { goal: 'quality', k: 50, minRated: 2, epsilon: .05, ...options, selection: 'observed' };
    if (!['quality', 'avg', 'bayes', 'targetQuality'].includes(opts.goal) || !Array.isArray(checks))
        throw Error('仅支持评分目标及有效核验数组');
    const p = profilePrefix(raw), base = prefixRank(raw, opts), byId = new Map(base.rows.map(r => [r.id, { ...r }]));
    const users = new Map(p.users.map(u => [u.id, { records: new Map(u.records.map(r => [r.album, r.rating])), counts: [...u.counts], totals: [u.profile.unrated, ...u.profile.histogram] }]));
    const full = u => u.counts.every((n, i) => n === u.totals[i]);
    const missingUsers = album => [...users].filter(([id, u]) => !full(u) && !u.records.has(album)).map(([id]) => id);
    const checked = new Set(), excluded = new Set(raw.excludeIds || []);
    for (const c of checks) {
        if (c?.format !== 'blindspot-album-check-v1' || c.kind !== raw.kind || c.account !== raw.account || c.scope !== raw.scope || c.snapshot !== raw.snapshot || Date.parse(c.observedAt) !== Date.parse(raw.observedAt) || c.complete !== true || !byId.has(c.album) || excluded.has(c.album) || checked.has(c.album) || !Array.isArray(c.states) || c.states.length > users.size)
            throw Error('核验范围、快照、候选或完整性不一致');
        const seen = new Set(), hist = [0, 0, 0, 0, 0];
        let L = 0, n = 0, sum = 0, relativeSum = 0, relativeN = 0;
        const given = new Set(c.states.map(s => s?.userId));
        if (missingUsers(c.album).some(id => !given.has(id)))
            throw Error('缺少仍未知的友邻状态');
        const completed = [...c.states];
        for (const [id, u] of users) {
            if (given.has(id))
                continue;
            const r = u.records.get(c.album);
            completed.push({ userId: id, state: !u.records.has(c.album) ? 'absent' : r === null ? 'unrated' : 'rated', rating: r ?? null });
        }
        for (const s of completed) {
            const u = users.get(s?.userId);
            if (!u || seen.has(s.userId) || !['absent', 'unrated', 'rated'].includes(s.state) || (s.state === 'rated' ? !(Number.isInteger(s.rating) && s.rating >= 1 && s.rating <= 5) : s.rating !== null))
                throw Error('必须明确给出每位友邻的状态');
            seen.add(s.userId);
            const old = u.records.has(c.album), r = s.state === 'rated' ? s.rating : null;
            if (old && (s.state === 'absent' || !eq(u.records.get(c.album), r)))
                throw Error('核验与已有正向证据冲突');
            if (!old && full(u) && s.state !== 'absent')
                throw Error('核验与完整收藏冲突');
            if (!old && s.state !== 'absent') {
                const j = r ?? 0;
                if (++u.counts[j] > u.totals[j])
                    throw Error('核验超过同快照画像计数');
                u.records.set(c.album, r);
            }
            if (s.state !== 'absent')
                L++;
            if (s.state === 'rated') {
                n++;
                sum += r;
                hist[r - 1]++;
                const v = relativeRating(u.totals.slice(1), r);
                if (v !== null) {
                    relativeSum += v;
                    relativeN++;
                }
            }
        }
        const row = byId.get(c.album), eligible = n >= Math.max(1, base.minRated) && L >= base.minListened;
        const score = eligible ? (opts.goal === 'targetQuality' ? targetQualityScore(n, sum, base.N, base.target.targetRatio, base.target.referenceRating) : opts.goal === 'quality' ? qualityScore(n, sum, base.qualityBudget) : (sum + base.priorStrength * base.priorMean) / (n + base.priorStrength)) : null;
        if (eligible && (score < row.lower - eps || score > row.upper + eps))
            throw Error('核验结果超出原有边界');
        if (!eligible && row.guaranteed)
            throw Error('核验与已有资格冲突');
        checked.add(c.album);
        if (!eligible) {
            byId.delete(c.album);
            continue;
        }
        byId.set(c.album, { ...row, L, U: L, rated: n, ratedMax: n, hist, five: hist[4], fiveMax: hist[4], score, lower: score, upper: score, guaranteed: true, exactMetric: true, verified: true, relative: relativeN ? relativeSum / relativeN : null, relativeN });
    }
    // New positives consume finite histogram capacity. Rebuild all competitor bounds,
    // but keep exact negative states of explicitly checked albums, not just their positives.
    const titles = new Map(base.rows.map(r => [r.id, r.title]));
    const updated = { ...raw, users: raw.users.map(u => ({ ...u, records: [...users.get(u.id).records].map(([album, rating]) => ({ album, rating, title: titles.get(album) ?? album })) })) };
    const tightened = checked.size ? prefixRank(updated, opts) : base;
    const rows = tightened.rows.filter(r => !checked.has(r.id));
    for (const id of checked) {
        const row = byId.get(id);
        if (row)
            rows.push(row);
    }
    const unseenUpper = tightened.unseenUpper;
    // Choosing largest guaranteed lower bounds maximizes the cutoff, not necessarily minimax gap.
    const top = rows.filter(r => r.guaranteed && r.score !== null).sort((a, b) => b.lower - a.lower || b.score - a.score || a.id.localeCompare(b.id)).slice(0, base.k);
    const ids = new Set(top.map(x => x.id)), cutoff = top.length === base.k ? top.at(-1).lower : null;
    let outside = unseenUpper ?? -Infinity;
    for (const r of rows)
        if (!ids.has(r.id))
            outside = Math.max(outside, r.upper);
    const certified = base.scopeCertified && cutoff !== null && cutoff + base.epsilon >= outside - eps;
    const strict = base.scopeCertified && cutoff !== null && cutoff > outside + eps;
    // A candidate with upper <= cutoff+epsilon cannot violate this particular guarantee.
    // The top's low bounds may still prevent stopping; prioritize unresolved candidates whose upper is high.
    const targets = certified ? [] : rows.filter(r => !checked.has(r.id) && (!r.exactMetric || !r.guaranteed) && (cutoff === null || ids.has(r.id) || r.upper > cutoff + base.epsilon + eps)).sort((a, b) => b.upper - a.upper || b.lower - a.lower || a.id.localeCompare(b.id)).map(r => ({ album: r.id, lower: r.lower, upper: r.upper, guaranteed: r.guaranteed, missingUserIds: missingUsers(r.id) }));
    // Do not represent an unseen competitor as a point query. Only expanded discovery can resolve it.
    const needDiscovery = cutoff === null ? unseenUpper !== null : unseenUpper !== null && unseenUpper > cutoff + base.epsilon + eps;
    return { format: 'blindspot-refinement-plan-v1', account: base.account, kind: base.kind, snapshot: raw.snapshot, goal: base.goal, ...(base.target ? { target: base.target } : {}), k: base.k, epsilon: base.epsilon, scopeCertified: base.scopeCertified, top: top.map(r => r.id), topRows: top, cutoff, competitor: Number.isFinite(outside) ? outside : null, gap: cutoff === null || !Number.isFinite(outside) ? null : Math.max(0, outside - cutoff), strict, certified, needDiscovery, targets, checked: checked.size, unseenUpper, certificate: base.certificate, remainingCandidates: rows.length, note: '同期、完整、逐友邻核验的条件性计划；不进行远程访问，不保证榜内顺序。' };
}
// A request count estimate only; caller supplies independently verified adapter capabilities and costs.
export function chooseEvidenceRoute(plan, { layerPages, pointCost, pointSupported = false, pointBudget = 0, pilotSize = 20, allowPilot = false } = {}) {
    if (!Number.isSafeInteger(layerPages) || layerPages < 0 || !Number.isSafeInteger(pointBudget) || pointBudget < 0 || !Number.isSafeInteger(pointCost) || pointCost < 1 || !Number.isSafeInteger(pilotSize) || pilotSize < 1)
        throw Error('成本参数无效');
    if (plan.certified)
        return { route: 'local', estimatedRequests: 0 };
    if (plan.scopeCertified !== true)
        return { route: 'scope-or-defer', estimatedRequests: 0, note: '先确认名册及本人排除范围；不能通过补充候选评分修复范围缺失。' };
    const worst = plan.targets.length * pointCost;
    if (pointSupported === true && !plan.needDiscovery && plan.targets.length && worst < layerPages && worst <= pointBudget)
        return { route: 'candidate', estimatedRequests: worst, conditional: true };
    // A bounded pilot can improve the cutoff even before global discovery is certified.
    // Never imply guaranteed savings; re-evaluate after each batch, don't spend both full budgets.
    const useful = plan.targets.filter(t => !plan.needDiscovery || plan.unseenUpper === null || t.upper + plan.epsilon >= plan.unseenUpper);
    const count = Math.min(pilotSize, useful.length, Math.floor(pointBudget / pointCost), Math.floor(Math.max(0, layerPages - 1) / pointCost));
    if (pointSupported === true && allowPilot === true && count > 0)
        return { route: 'candidate-pilot', targets: useful.slice(0, count), estimatedRequests: count * pointCost, conditional: true, note: '试探不保证节省；需重新比较剩余预算，不能自动叠加全量扫描。' };
    return { route: 'layer-or-defer', estimatedRequests: layerPages, conditional: true, note: '不能证明单唱片接口完整时，不执行候选核验。' };
}
