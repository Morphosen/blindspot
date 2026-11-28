// A preference utility, not a rating estimate. Evidence penalty is bounded by budget.
export function qualityScore(n, points, budget = .5) {
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(points) || points < n || points > 5 * n || !Number.isFinite(budget) || budget < 0 || budget > 2)
        throw Error('质量排序参数无效');
    return n ? points / n - budget / n : null;
}
// Exact extrema over feasible positive ratings, optional absence/unrated, and a minimum rating count.
export function qualityBounds(n, points, caps, budget = .5, minRated = 1, minCaps = null) {
    qualityScore(n, points, budget);
    const mins = validateBounds(n, caps, minRated, minCaps);
    return scoreExtrema(n, points, caps, mins, (k, s) => qualityScore(k, s, budget), minRated);
}
function validateBounds(n, caps, minRated, minCaps) {
    if (!Array.isArray(caps) || caps.length !== 6 || caps.some(x => !Number.isSafeInteger(x) || x < 0) || !Number.isSafeInteger(minRated) || minRated < 0)
        throw Error('评分边界无效');
    const possible = caps.slice(1).reduce((a, b) => a + b, 0);
    const mins = minCaps ?? [caps[0], possible, 0, 0, 0, 0];
    if (!Array.isArray(mins) || mins.length !== 6 || mins.some(x => !Number.isSafeInteger(x) || x < 0) || mins.slice(1).reduce((a, b) => a + b, 0) !== possible)
        throw Error('最小评分边界无效');
    if (mins[0] !== caps[0] || !Number.isSafeInteger(n + possible) || n + possible > Math.floor(Number.MAX_SAFE_INTEGER / 5))
        throw Error('评分边界不可行');
    for (let t = 1; t <= 5; t++)
        if (mins.slice(t).reduce((a, b) => a + b, 0) > caps.slice(t).reduce((a, b) => a + b, 0))
            throw Error('评分边界不可行');
    return mins;
}
// For a fixed number of additional ratings, take the lowest feasible minima or highest maxima.
// Fractional-linear score on each constant-rating block is monotone or constant;
// evaluate block endpoints and the eligibility boundary, not every possible count.
export function scoreExtrema(n, points, caps, mins, score, minRated, breakpoint = null) {
    let lower = Infinity, upper = -Infinity;
    for (const [hist, descending] of [[mins, false], [caps, true]]) {
        let k = n, s = points;
        const take = () => {
            if (k >= Math.max(1, minRated)) {
                const v = score(k, s);
                if (descending)
                    upper = Math.max(upper, v);
                else
                    lower = Math.min(lower, v);
            }
        };
        take();
        for (let j = 1; j <= 5; j++) {
            const r = descending ? 6 - j : j;
            const count = hist[r], need = Math.max(1, minRated) - k;
            if (need > 0 && need < count) {
                k += need;
                s += need * r;
                take();
                k -= need;
                s -= need * r;
            }
            const split = breakpoint === null ? 0 : breakpoint - k;
            if (split > 0 && split < count) {
                k += split;
                s += split * r;
                take();
                k -= split;
                s -= split * r;
            }
            k += count;
            s += count * r;
            take();
        }
    }
    const possible = caps.slice(1).reduce((a, b) => a + b, 0);
    return Number.isFinite(lower) ? { lower, upper, ratedMin: n, ratedMax: n + possible } : null;
}
// Skyline: only nondominated points (mean and count both maximized). Exact rational comparison.
export function qualityFrontier(rows, { minRated = 1, minMean = 1 } = {}) {
    if (!Number.isSafeInteger(minRated) || minRated < 1 || !Number.isFinite(minMean) || minMean < 1 || minMean > 5)
        throw Error('筛选参数无效');
    const a = rows.filter(r => r.rated >= minRated && r.avg >= minMean).map(r => ({ id: r.id, rated: r.rated, points: r.hist.reduce((s, x, i) => s + x * (i + 1), 0), avg: r.avg }));
    a.sort((x, y) => y.rated - x.rated || y.points * x.rated - x.points * y.rated || x.id.localeCompare(y.id));
    let best = null, front = [];
    for (const r of a) {
        const d = best ? r.points * best.rated - best.points * r.rated : 1;
        if (d > 0) {
            best = r;
            front.push(r);
        }
        else if (d === 0 && r.rated === best.rated)
            front.push(r);
    }
    return front;
}

// TSQR: explicit preference, not an estimate. The denominator is the selected
// population, never the number sampled or the number with observed ratings.
export function targetSettings(population, targetRatio = .3, referenceRating = 4) {
    if (!Number.isSafeInteger(population) || population < 0 || population > 100000 || !Number.isFinite(targetRatio) || targetRatio <= 0 || targetRatio > 1 || !Number.isFinite(referenceRating) || referenceRating < 1 || referenceRating > 5)
        throw Error('目标支持度参数无效');
    const x = population * targetRatio;
    // Decimal UI ratios such as 7/100 can multiply to 7.000000000000001.
    const nearest = Math.round(x);
    const targetCount = population ? Math.max(1, Math.abs(x - nearest) <= 4 * Number.EPSILON * Math.max(1, x) ? nearest : Math.ceil(x)) : 0;
    return { population, targetRatio, referenceRating, targetCount };
}
function targetValue(n, points, config) {
    if (!n) return null;
    const mean = points / n;
    return n >= config.targetCount || mean <= config.referenceRating ? mean : config.referenceRating + (points - config.referenceRating * n) / config.targetCount;
}
export function targetQualityScore(n, points, population, targetRatio = .3, referenceRating = 4) {
    const config = targetSettings(population, targetRatio, referenceRating);
    qualityScore(n, points, 0);
    if (n > population) throw Error('评分人数超过目标总体');
    return targetValue(n, points, config);
}
// For fixed k, the score is nondecreasing in points. For each constant-rating
// block and n<T, the two branches are R and b+(S-b*n)/T. If they cross,
// both have the same derivative sign at the crossing. Each side of T is
// therefore monotone (possibly constant); T must be considered explicitly.
export function targetQualityBounds(n, points, caps, population, targetRatio = .3, referenceRating = 4, minRated = 1, minCaps = null) {
    const config = targetSettings(population, targetRatio, referenceRating);
    qualityScore(n, points, 0);
    const mins = validateBounds(n, caps, minRated, minCaps);
    if (n + caps.reduce((a,b)=>a+b,0) > population) throw Error('评分边界超过目标总体');
    return scoreExtrema(n, points, caps, mins, (k,s)=>targetValue(k,s,config), minRated, config.targetCount);
}
