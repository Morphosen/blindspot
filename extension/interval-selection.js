// Minimize a conservative worst-case replacement gap over independent score intervals.
// Guaranteed candidates may be selected; possible but not guaranteed ones may only compete.
// Unknown unseen items enter via unseenUpper. This is an interval relaxation, not a joint posterior.
export function minimaxSelection(rows, k, unseenUpper = -Infinity) {
    if (!Number.isSafeInteger(k) || k < 1)
        throw Error('无效 Top K');
    const guaranteed = rows.filter(r => r.guaranteed && r.score !== null).sort((a, b) => b.lower - a.lower || a.id.localeCompare(b.id));
    if (guaranteed.length < k)
        return { top: guaranteed, optimalGap: null };
    const fixed = rows.filter(r => !r.guaranteed || r.score === null).reduce((m, r) => Math.max(m, r.upper), unseenUpper);
    const suf = Array(guaranteed.length + 1).fill(fixed);
    for (let i = guaranteed.length - 1; i >= 0; i--)
        suf[i] = Math.max(suf[i + 1], guaranteed[i].upper);
    // min heap retains K largest upper bounds; evicted upper bounds are permanently outside the retained set.
    const heap = [];
    let rejected = -Infinity;
    const less = (a, b) => a.upper < b.upper || a.upper === b.upper && a.id.localeCompare(b.id) > 0;
    function push(a) {
        let i = heap.length;
        heap.push(a);
        while (i) {
            const p = (i - 1) >> 1;
            if (!less(heap[i], heap[p]))
                break;
            [heap[i], heap[p]] = [heap[p], heap[i]];
            i = p;
        }
    }
    function replace(a) {
        const old = heap[0];
        heap[0] = a;
        let i = 0;
        while (true) {
            let l = 2 * i + 1, r = l + 1, j = i;
            if (l < heap.length && less(heap[l], heap[j]))
                j = l;
            if (r < heap.length && less(heap[r], heap[j]))
                j = r;
            if (j === i)
                break;
            [heap[i], heap[j]] = [heap[j], heap[i]];
            i = j;
        }
        return old;
    }
    let bestEnd = -1, bestGap = Infinity;
    for (let i = 0; i < guaranteed.length; i++) {
        const a = guaranteed[i];
        if (heap.length < k)
            push(a);
        else if (less(heap[0], a))
            rejected = Math.max(rejected, replace(a).upper);
        else
            rejected = Math.max(rejected, a.upper);
        if (heap.length === k && (i === guaranteed.length - 1 || guaranteed[i + 1].lower < a.lower)) {
            const gap = Math.max(rejected, suf[i + 1]) - a.lower;
            if (gap < bestGap) {
                bestGap = gap;
                bestEnd = i;
            }
        }
    }
    const top = guaranteed.slice(0, bestEnd + 1).sort((a, b) => b.upper - a.upper || a.id.localeCompare(b.id)).slice(0, k);
    top.sort((a, b) => b.lower - a.lower || b.score - a.score || a.id.localeCompare(b.id));
    return { top, optimalGap: Number.isFinite(bestGap) ? bestGap : null };
}
