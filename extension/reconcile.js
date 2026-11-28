// RBSR-inspired OFFLINE manifest comparison. Immutable content IDs only, no transport,
// no source authenticity or access-control inference. The caller must supply allowed manifests.
const validHash = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const enc = new TextEncoder();
async function digest(items) { const b = await crypto.subtle.digest('SHA-256', enc.encode(items.join(''))); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }
function validate(m) {
    if (m?.format !== 'blindspot-pack-manifest-v1' || typeof m.namespace !== 'string' || !m.namespace || !['real', 'demo'].includes(m.kind) || !Array.isArray(m.ids) || m.ids.length > 250000 || m.ids.some(x => !validHash(x)) || new Set(m.ids).size !== m.ids.length)
        throw Error('无效内容寻址清单');
    return [...m.ids].sort();
}
function lower(a, x) {
    let l = 0, r = a.length;
    while (l < r) {
        let m = (l + r) >> 1;
        if (a[m] < x)
            l = m + 1;
        else
            r = m;
    }
    return l;
}
export async function reconcileManifests(left, right, { authorized = false, leafSize = 16, maxRounds = 64, overheadFraction = null } = {}) {
    if (authorized !== true || left?.namespace !== right?.namespace || left?.kind !== right?.kind || !Number.isSafeInteger(leafSize) || leafSize < 2 || leafSize > 128 || !Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 64 || overheadFraction !== null && (!Number.isFinite(overheadFraction) || overheadFraction < 0 || overheadFraction > 1))
        throw Error('需要明确授权、相同命名空间及有效限制');
    const A = validate(left), B = validate(right), onlyLeft = [], onlyRight = [];
    let ranges = 0, leaves = 0, rounds = 0, bytes = 0;
    const fullListBytes = 32 * (A.length + B.length) + 8;
    const cap = overheadFraction === null ? Infinity : Math.floor(fullListBytes * overheadFraction);
    const fallback = () => { const sa = new Set(A), sb = new Set(B); return { onlyLeft: A.filter(id => !sb.has(id)), onlyRight: B.filter(id => !sa.has(id)), ranges, leaves, rounds, modeledBytes: bytes + fullListBytes, fullListBytes, preferred: 'full-list', fallback: true, note: '模型中的预算触发全清单交换；不含传输框架，不代表来源认证。' }; };
    // Modeled binary messages: 2 counts+2 digests=72 bytes/range; split delimiter 32;
    // terminal ID exchange 32 bytes per ID. No transport framing or compression included.
    function leaf(a, b) {
        leaves++;
        bytes += 32 * (a.length + b.length);
        const sa = new Set(a), sb = new Set(b);
        for (const id of a)
            if (!sb.has(id))
                onlyLeft.push(id);
        for (const id of b)
            if (!sa.has(id))
                onlyRight.push(id);
    }
    let todo = [[A, B]];
    while (todo.length) {
        rounds++;
        const next = [];
        for (const [a, b] of todo) {
            if (bytes + 72 > cap)
                return fallback();
            ranges++;
            bytes += 72;
            const [ha, hb] = await Promise.all([digest(a), digest(b)]);
            if (a.length === b.length && ha === hb)
                continue;
            if (!a.length || !b.length || Math.max(a.length, b.length) <= leafSize || rounds >= maxRounds) {
                if (bytes + 32 * (a.length + b.length) > cap)
                    return fallback();
                leaf(a, b);
                continue;
            }
            const pivot = (a.length >= b.length ? a : b)[Math.floor(Math.max(a.length, b.length) / 2)], i = lower(a, pivot), j = lower(b, pivot);
            if (bytes + 32 > cap)
                return fallback();
            bytes += 32;
            next.push([a.slice(0, i), b.slice(0, j)], [a.slice(i), b.slice(j)]);
        }
        todo = next;
    }
    return { onlyLeft: onlyLeft.sort(), onlyRight: onlyRight.sort(), ranges, leaves, rounds, modeledBytes: bytes, fullListBytes, fallback: false, preferred: bytes < fullListBytes ? 'range' : 'full-list', note: '离线双清单对照；不自动合并/删除收藏，不证明来源/权限/新鲜度；通信量为模型。' };
}
