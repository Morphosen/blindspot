// Scores are descriptive/model-based. No imputation of absent ratings.
export function ratingPrior(hist, strength = 5) {
    if (!Array.isArray(hist) || hist.length !== 5 || hist.some(x => !Number.isFinite(x) || x < 0) || !Number.isFinite(strength) || strength < 0 || strength > 1000)
        throw Error('无效评分先验');
    // Half a count per category keeps a proper prior even with a highly skewed reference.
    const total = hist.reduce((a, b) => a + b, 0) + 2.5;
    return { strength, prob: hist.map(x => (x + .5) / total), mean: hist.reduce((s, x, i) => s + (i + 1) * (x + .5), 0) / total, referenceCount: total - 2.5 };
}
export function ratingMetrics(hist, prior) {
    const n = hist.reduce((a, b) => a + b, 0);
    if (!n)
        return { posterior: null, posteriorSD: null, stable: null, posteriorLower90: null };
    const a = hist.map((x, i) => x + prior.strength * prior.prob[i]), t = n + prior.strength;
    const mean = a.reduce((s, x, i) => s + x * (i + 1), 0) / t;
    const variance = Math.max(0, a.reduce((s, x, i) => s + x * (i + 1 - mean) ** 2, 0) / t / (t + 1));
    const sd = Math.sqrt(variance);
    // Cantelli: conditional posterior probability below mean-3 SD is at most .1.
    // A zero-strength prior is a raw-ranking option, not a proper Dirichlet model.
    return { posterior: mean, posteriorSD: prior.strength ? sd : null, stable: prior.strength ? Math.max(1, mean - 1.281551565545 * sd) : null, posteriorLower90: prior.strength ? Math.max(1, mean - 3 * sd) : null };
}
// Leave one target rating out. Midrank handles discrete ties, then shrinks toward neutral.
// Only use profiles with an explicitly complete collection in the selected scope.
export function relativeRating(hist, rating, { minProfile = 20, shrink = 20 } = {}) {
    const total = hist.reduce((a, b) => a + b, 0) - 1;
    if (!Number.isInteger(rating) || rating < 1 || rating > 5 || hist[rating - 1] < 1 || total < minProfile)
        return null;
    const lower = hist.slice(0, rating - 1).reduce((a, b) => a + b, 0), same = hist[rating - 1] - 1;
    return (lower + .5 * same + .5 * shrink) / (total + shrink);
}
// The objective is expected hit count above a FIXED target, not exact Top-K rank.
// Dirichlet posterior probability lower bound via one-sided Cantelli.
export function aboveTargetLower(mean, sd, target) {
    if (mean == null || sd == null || mean <= target)
        return 0;
    let d = mean - target;
    return d * d / (d * d + sd * sd);
}
// Fit a shared concentration by leave-one-rating-out log loss, with the reference
// distribution learned from OTHER albums. This optimizes predictive loss, not Top-K.
export function fitPriorStrength(hists) {
    const eligible = hists.filter(h => h.reduce((a, b) => a + b, 0) >= 2);
    const pooled = [0, 0, 0, 0, 0];
    for (const h of hists)
        for (let j = 0; j < 5; j++)
            pooled[j] += h[j];
    const count = eligible.reduce((s, h) => s + h.reduce((a, b) => a + b, 0), 0);
    if (eligible.length < 20 || count < 100)
        return { strength: 5, fitted: false, reason: '需要至少20个多评分条目及100条评分', albums: eligible.length, ratings: count };
    const grid = [.25, .5, 1, 2, 3, 5, 8, 12, 20, 32, 50, 80, 128], losses = grid.map(strength => ({ strength, loss: 0 }));
    for (const h of eligible) {
        const n = h.reduce((a, b) => a + b, 0), p = ratingPrior(pooled.map((v, j) => v - h[j]), 5).prob;
        for (let j = 0; j < 5; j++) {
            if (!h[j])
                continue;
            for (const g of losses)
                g.loss -= h[j] * Math.log((h[j] - 1 + g.strength * p[j]) / (n - 1 + g.strength));
        }
    }
    for (const g of losses)
        g.loss /= count;
    let best = losses.reduce((a, b) => b.loss < a.loss ? b : a);
    return { strength: best.strength, fitted: true, loss: best.loss, albums: eligible.length, ratings: count, losses };
}
// Monte Carlo posterior top-K inclusion probabilities. No dependence on a network,
// and no claim that unobserved albums are in the modeled candidate set.
export function posteriorTopK(rows, prior, { k = 50, draws = 512, seed = 42 } = {}) {
    if (!Array.isArray(rows) || rows.length > 2000 || !Number.isSafeInteger(k) || k < 1 || !Number.isSafeInteger(draws) || draws < 64 || draws > 4096 || !Number.isSafeInteger(seed) || !Number.isFinite(prior?.strength) || prior.strength <= 0 || prior.strength > 1000 || !Array.isArray(prior.prob) || prior.prob.length !== 5 || prior.prob.some(x => !Number.isFinite(x) || x <= 0) || Math.abs(prior.prob.reduce((a, b) => a + b, 0) - 1) > 1e-8)
        throw Error('需要正先验、最多2000个明确候选、64–4096次抽样');
    const ids = new Set();
    const items = [];
    for (const r of rows) {
        if (typeof r.id !== 'string' || ids.has(r.id) || !Array.isArray(r.hist) || r.hist.length !== 5 || r.hist.some(x => !Number.isSafeInteger(x) || x < 0))
            throw Error('候选评分无效');
        ids.add(r.id);
        if (!r.hist.some(Boolean))
            continue;
        items.push({ id: r.id, alpha: r.hist.map((x, i) => x + prior.strength * prior.prob[i]), hits: 0 });
    }
    if (k > items.length)
        k = items.length;
    let x = seed >>> 0;
    const rand = () => { x = (x + 0x6D2B79F5) >>> 0; let t = x; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (((t ^ (t >>> 14)) >>> 0) + .5) / 4294967296; };
    const normal = () => Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
    function logGammaSample(a) {
        if (a < 1)
            return logGammaSample(a + 1) + Math.log(rand()) / a;
        let d = a - 1 / 3, c = 1 / Math.sqrt(9 * d);
        while (true) {
            let z = normal(), v = 1 + c * z;
            if (v <= 0)
                continue;
            v = v * v * v;
            let u = rand();
            if (u < 1 - .0331 * z * z * z * z || Math.log(u) < .5 * z * z + d * (1 - v + Math.log(v)))
                return Math.log(d) + Math.log(v);
        }
    }
    if (items.some(a => a.alpha.some(v => !Number.isFinite(v) || v < 1e-12)))
        throw Error('后验先验分量过小；请提高先验强度');
    const scores = items.map((a, i) => ({ i, v: 0 }));
    for (let t = 0; t < draws; t++) {
        for (const a of scores) {
            let p = 0, s = 0, alpha = items[a.i].alpha;
            const logs = alpha.map(logGammaSample), max = Math.max(...logs);
            for (let j = 0; j < 5; j++) {
                let g = Math.exp(logs[j] - max);
                p += g;
                s += g * (j + 1);
            }
            if (!(p > 0) || !Number.isFinite(s) || !Number.isFinite(p))
                throw Error('后验抽样数值不稳定；请使用合理正先验');
            a.v = s / p;
        }
        scores.sort((a, b) => b.v - a.v || a.i - b.i);
        for (let j = 0; j < k; j++)
            items[scores[j].i].hits++;
    }
    return { k, draws, seed, candidateCount: items.length, model: 'independent-dirichlet-given-fixed-prior', conditional: true, rows: items.map(a => ({ id: a.id, probability: a.hits / draws, mcSE: Math.sqrt(a.hits / draws * (1 - a.hits / draws) / draws) })).sort((a, b) => b.probability - a.probability || a.id.localeCompare(b.id)) };
}
