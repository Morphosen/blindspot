import { analyze } from './core.js';
// Mapping describes a release's contents, not a verified listening event for each track.
// Separate work, recording and release IDs. Never transfer release ratings to works.
export function classicalCoverage(data, map, opts = {}) {
    if (map?.format !== 'blindspot-classical-map-v1' || map.account !== data.workspace.account || map.kind !== data.workspace.kind || !Array.isArray(map.links))
        throw Error('作品关系文件与当前工作区不匹配');
    const albumIDs = new Set(data.albums.map(a => a.id)), seen = new Set(), links = new Map();
    const valid = x => typeof x === 'string' && x.trim() === x && x.length > 0 && x.length <= 200;
    for (const link of map.links) {
        if (!albumIDs.has(link.album) || !valid(link.work) || link.recording != null && !valid(link.recording))
            throw Error('无效作品 / 录音关系');
        let k = JSON.stringify([link.album, link.work, link.recording ?? null]);
        if (seen.has(k))
            continue;
        seen.add(k);
        let l = links.get(link.album);
        if (!l) {
            l = [];
            links.set(link.album, l);
        }
        l.push(link);
    }
    const a = analyze({ ...data, prefs: (data.prefs || []).map(({ alias, ...p }) => p) }, { ...opts, genre: '', includeListeners: true });
    const own = new Set(data.collections.filter(c => c.user === data.workspace.self && c.status === 'collect').map(c => c.album));
    const full = new Set(a.completeIds), works = new Map(), recordings = new Map(), byAlbum = new Map(a.rows.map(r => [r.id, r]));
    function add(index, id, link, r, title) {
        let x = index.get(id);
        if (!x) {
            x = { id, title: typeof title === 'string' ? title : id, albums: new Set(), listeners: new Set(), own: false };
            index.set(id, x);
        }
        x.albums.add(link.album);
        x.own ||= own.has(link.album);
        if (r)
            for (const u of r.listeners)
                x.listeners.add(u);
    }
    for (const [id, list] of links) {
        let r = byAlbum.get(id);
        for (const l of list) {
            add(works, l.work, l, r, l.workTitle);
            if (l.recording)
                add(recordings, l.recording, l, r, l.recordingTitle);
        }
    }
    const finish = index => [...index.values()].map(x => { let L = x.listeners.size, knownFull = [...x.listeners].filter(u => full.has(u)).length; return { id: x.id, title: x.title, L, U: Math.min(a.N, knownFull + a.N - full.size), ownObservedOnMappedRelease: x.own, releaseIds: [...x.albums], releaseRatings: [...x.albums].flatMap(id => { let r = byAlbum.get(id); return r ? [{ id, title: r.title, avg: r.avg, rated: r.rated, L: r.L, posterior: r.posterior, ratingScope: 'release-only' }] : []; }) }; }).sort((a, b) => b.L - a.L || a.id.localeCompare(b.id));
    return { N: a.N, s: a.s, full: a.full, rosterComplete: a.rosterComplete, works: finish(works), recordings: finish(recordings), mappedReleases: links.size, semantics: '仅统计包含该作品/录音的已映射发行条目的收藏；不推断单曲收听，不计算作品或录音评分；未映射唱片不在该范围。忽略普通流派过滤，以显式关系为准。' };
}
