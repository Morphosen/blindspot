import { rng } from './core.js';
const artists = ['Glass Current', 'Moss Archive', 'Velvet Signal', 'Atlas of Rain', 'The Slow Hours', 'Kite Ensemble', 'Static Orchard', 'Blue Meridian', 'Echo Assembly', 'Night Library', 'Aster Unit', 'Salt Radio', 'Pale Index', 'Mirror Coast', 'Paper Satellites', 'Juniper Tape'];
const words = ['After', 'Memory', 'North', 'Lunar', 'A Quiet', 'Between', 'Silver', 'Parallel', 'Field', 'Nocturnal', 'Unfolding', 'Late', 'Soft', 'Invisible', 'Fragments of', 'Other'];
const nouns = ['Light', 'Rooms', 'Water', 'Signals', 'Weather', 'Lines', 'Voices', 'Forms', 'Cities', 'Waves', 'Letters', 'Islands', 'Dust', 'Maps', 'Hours', 'Horizon'];
const groups = ['独立摇滚', '电子 / Ambient', '爵士', '古典 / 现代作曲', '嘻哈', '实验 / 噪音', '民谣', '全球音乐'];
export function synthetic({ N = 100, total = 25000, catalog = 5000, seed = 42, account = 'demo-studio-v02' } = {}) {
    if (!Number.isSafeInteger(N) || N < 1 || N > 10000 || !Number.isSafeInteger(total) || total < 0 || total > 2000000 || !Number.isSafeInteger(catalog) || catalog < 1 || catalog > 200000 || total > N * catalog || !Number.isSafeInteger(seed))
        throw Error('无效合成数据规模或种子');
    const random = rng(seed);
    const users = [{ id: 'me', name: '我的演示收藏', coverage: { collect: 'complete', wish: 'complete', do: 'complete' } }], albums = [], collections = [];
    const cdf = [];
    let sum = 0;
    for (let i = 0; i < catalog; i++) {
        sum += 1 / Math.pow(i + 8, .73);
        cdf.push(sum);
        albums.push({ id: 's' + i, title: words[i % 16] + ' ' + nouns[Math.floor(i / 16) % 16] + (i >= 256 ? ' / ' + (1 + Math.floor(i / 256)) : ''), artist: artists[(i * 7 + Math.floor(i / 16)) % 16], year: 1960 + i % 66, releaseDate: i % 3 === 0 ? `${1960 + i % 66}-${String(1 + i % 12).padStart(2, '0')}-15` : null, genre: groups[i % 8], type: i % 13 === 0 ? 'EP' : i % 17 === 0 ? 'Single' : 'Album', globalCount: i % 11 === 0 ? null : Math.max(N, Math.round(180000 / Math.pow(i + 1, .83) + N * 2)), });
    }
    function pick(group) {
        if (random() < .38) {
            const j = Math.floor(Math.pow(random(), 1.8) * Math.ceil(catalog / 8)) * 8 + group;
            return j % catalog;
        }
        let x = random() * sum, lo = 0, hi = catalog - 1;
        while (lo < hi) {
            let mid = (lo + hi) >> 1;
            if (cdf[mid] >= x)
                hi = mid;
            else
                lo = mid + 1;
        }
        return lo;
    }
    const weights = Array.from({ length: N }, () => .4 + random() * 1.2);
    let wsum = weights.reduce((a, b) => a + b, 0), sizes = weights.map(w => Math.floor(total * w / wsum));
    sizes = sizes.map(v => Math.min(catalog, v));
    for (let i = 0, left = total - sizes.reduce((a, b) => a + b, 0); left; i = (i + 1) % N) {
        if (sizes[i] < catalog) {
            sizes[i]++;
            left--;
        }
    }
    for (let i = 0; i < N; i++) {
        let uid = 'f' + i, g = i % 8;
        users.push({ id: uid, name: '友邻 ' + String(i + 1).padStart(3, '0'), group: groups[g], coverage: { collect: 'complete' } });
        let seen = new Set();
        let tries = 0;
        while (seen.size < sizes[i] && tries++ < Math.max(100, sizes[i] * 30))
            seen.add(pick(g));
        if (seen.size < sizes[i]) {
            const start = Math.floor(random() * catalog);
            for (let j = 0; seen.size < sizes[i]; j++)
                seen.add((start + j) % catalog);
        }
        for (const a of seen) {
            let r = random();
            let rating = r < .23 ? null : Math.max(1, Math.min(5, Math.round(2.7 + random() * 2 + (a % 8 === g ? .5 : 0) - (a % 17 === 0 ? 1.5 : 0))));
            let stamp = (Math.imul(i + 1, 2654435761) ^ Math.imul(a + 1, 1597334677)) >>> 0;
            let earliest = Date.UTC(1960 + a % 66, a % 3 === 0 ? a % 12 : 0, a % 3 === 0 ? 15 : 1);
            let markedOn = stamp % 19 === 0 ? null : new Date(Math.max(earliest, Date.UTC(2025, 11, 31) - (stamp % 1100) * 86400000)).toISOString().slice(0, 10);
            collections.push({ user: uid, album: 's' + a, status: 'collect', rating, markedOn });
        }
    }
    let seen = new Set();
    const ownTarget = Math.min(catalog, Math.floor(total / N * .6));
    let tries = 0;
    while (seen.size < ownTarget && tries++ < Math.max(100, ownTarget * 30))
        seen.add(pick(0));
    for (let j = 0; seen.size < ownTarget; j++)
        seen.add(j);
    let j = 0;
    for (const a of seen) {
        let status = j++ % 10 < 7 ? 'collect' : j % 2 ? 'wish' : 'do';
        collections.push({ user: 'me', album: 's' + a, status, rating: status === 'collect' ? 4 : null });
    }
    return { schema: 1, kind: 'demo', account, self: 'me', observedAt: '2026-01-01T00:00:00Z', rosterComplete: true, source: 'seed ' + seed + ' / synthetic', users, albums, collections };
}
