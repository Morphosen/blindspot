import { normalizeGroups } from './scopes.js';
import { day, releaseRange } from './temporal.js';
import { STATES, key, parseCSV } from './core.js';
const id = (v, label) => {
    if (typeof v !== 'string' || !v.trim() || v.length > 200 || /[\x00-\x1f]/.test(v))
        throw Error(`${label} ID 无效`);
    return v.trim();
};
const str = (v, n = 500) => typeof v === 'string' ? v.slice(0, n) : '';
const date = v => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(v) || !Number.isFinite(Date.parse(v)))
        throw Error('observedAt 需要 ISO 日期或带时区的时间');
    day(v.slice(0, 10));
    return new Date(v).toISOString();
};
export function validate(raw) {
    if (raw?.schema !== 1)
        throw Error('需要 schema: 1');
    if (!['users', 'albums', 'collections'].every(k => Array.isArray(raw[k])))
        throw Error('导入必须明确包含 users、albums、collections 数组；缺失不等于空');
    if (raw.users.length > 100000 || raw.albums.length > 200000 || raw.collections.length > 2000000)
        throw Error('导入超过本地数据规模上限');
    if (raw.albums.reduce((n, a) => n + (typeof a?.cover === 'string' ? a.cover.length : 0), 0) > 32 * 1024 * 1024)
        throw Error('导入封面超过总大小上限');
    if (raw.rosterComplete != null && typeof raw.rosterComplete !== 'boolean')
        throw Error('名册完整性必须为布尔值');
    const account = id(raw.account, '账户');
    const kind = raw.kind;
    if (!['real', 'demo'].includes(kind))
        throw Error('kind 必须是 real 或 demo');
    const at = date(raw.observedAt);
    const self = id(raw.self, '本人');
    const maxMarkDay = new Date(Date.parse(at) + 86400000).toISOString().slice(0, 10);
    const users = new Map(), albums = new Map(), collections = new Map();
    for (const u of raw.users || []) {
        let uid = id(u.id, '用户');
        if (users.has(uid))
            throw Error('重复用户 ID');
        let coverage = {};
        for (const t of STATES) {
            if (u.coverage?.[t] != null) {
                if (!['complete', 'partial', 'failed'].includes(u.coverage[t]))
                    throw Error('无效覆盖状态');
                coverage[t] = u.coverage[t];
            }
        }
        users.set(uid, {
            id: uid,
            name: str(u.name) || uid,
            group: str(u.group, 100),
            groups: normalizeGroups(u.groups ?? []),
            coverage,
            ...(u.rosterMember === false ? { rosterMember: false } : {}),
            ...(u.appendMerge === true ? { appendMerge: true } : {}),
        });
    }
    if (!users.has(self))
        users.set(self, { id: self, name: self, group: '', groups: [], coverage: {} });
    for (const a of raw.albums || []) {
        let aid = id(a.id, '专辑');
        if (albums.has(aid))
            throw Error('重复专辑 ID');
        let g = a.globalCount;
        if (g != null && (!Number.isSafeInteger(g) || g < 0))
            throw Error('globalCount 必须是非负整数或 null');
        let y = a.year;
        if (y != null && (!Number.isInteger(y) || y < 1000 || y > 2200))
            throw Error('年份无效');
        let releaseDate = a.releaseDate || null;
        if (releaseDate != null) {
            releaseRange(releaseDate);
            if (y != null && Number(releaseDate.slice(0, 4)) !== y)
                throw Error('发行日期与年份冲突');
            y = Number(releaseDate.slice(0, 4));
            if (y < 1000 || y > 2200)
                throw Error('年份无效');
        }
        const validDataCover = typeof a.cover === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(a.cover) && a.cover.length < 1500000;
        const validDoubanCover = typeof a.cover === 'string' && /^https:\/\/img\d*\.doubanio\.com\/[A-Za-z0-9/._-]+\.(?:jpg|jpeg|png|webp|gif)(?:\?[A-Za-z0-9=&._%-]+)?$/i.test(a.cover) && a.cover.length < 1000;
        let cover = validDataCover || validDoubanCover ? a.cover : null;
        albums.set(aid, { id: aid, title: str(a.title) || aid, artist: str(a.artist), year: y ?? null, releaseDate, genre: str(a.genre), type: str(a.type, 100), globalCount: g ?? null, cover });
    }
    for (const c of raw.collections || []) {
        let uid = id(c.user, '用户'), aid = id(c.album, '专辑');
        if (!users.has(uid))
            throw Error('收藏引用未声明用户 ' + uid);
        if (!albums.has(aid))
            throw Error('收藏引用未声明专辑 ' + aid);
        if (!STATES.includes(c.status))
            throw Error('无效收藏状态');
        let rating = c.rating ?? null;
        if (rating != null && (!Number.isInteger(rating) || rating < 1 || rating > 5))
            throw Error('评分必须 1–5 或 null');
        if (c.status !== 'collect' && rating != null)
            throw Error('仅听过状态允许评分');
        let recAt = c.at != null ? date(c.at) : at;
        if (Date.parse(recAt) > Date.parse(at) + 60000)
            throw Error('单条观察时间晚于批次观察时间');
        let k = key(uid, aid), r = { user: uid, album: aid, status: c.status, rating, at: recAt, markedOn: c.markedOn == null || c.markedOn === '' ? null : day(c.markedOn) };
        if (r.markedOn && r.markedOn > maxMarkDay)
            throw Error('标记日期晚于观察日（含时区容差）');
        let old = collections.get(k);
        if (old && (old.status !== r.status || old.rating !== r.rating || (old.markedOn && r.markedOn && old.markedOn !== r.markedOn)))
            throw Error('同一批次出现冲突收藏关系 ' + k);
        if (old?.markedOn && !r.markedOn)
            r.markedOn = old.markedOn;
        collections.set(k, r);
        if (users.get(uid).coverage[c.status] === 'failed')
            throw Error('失败范围不能同时声明有效记录');
        users.get(uid).coverage[c.status] ??= 'partial';
    }
    return { schema: 1, account, kind, self, at, rosterComplete: raw.rosterComplete === true, allowExternalUsers: raw.allowExternalUsers === true, users: [...users.values()], albums: [...albums.values()], collections: [...collections.values()], source: str(raw.source) || 'local-file' };
}
export function fromCSV(text, { account, self, at }) {
    const rows = parseCSV(text), us = new Map(), as = new Map(), collections = [];
    const clean = v => typeof v === 'string' ? v.trim() : '';
    const numeric = v => clean(v) === '' ? null : Number(clean(v));
    function merge(map, uid, fields, row) {
        const old = map.get(uid) || { id: uid };
        for (const [k, v] of Object.entries(fields)) {
            if (v == null || v === '')
                continue;
            if (old[k] != null && old[k] !== '' && old[k] !== v)
                throw Error(`CSV 第 ${row} 条数据：${uid} 的 ${k} 元数据冲突`);
            old[k] = v;
        }
        map.set(uid, old);
    }
    for (const [i, r] of rows.entries()) {
        const uid = id(clean(r.user_id), '用户'), aid = id(clean(r.album_id), '专辑');
        if (!Object.hasOwn(r, 'status') || !clean(r.status))
            throw Error('CSV 需要 user_id,album_id,status 列');
        merge(us, uid, { name: clean(r.user_name), group: clean(r.group) }, i + 1);
        merge(as, aid, { title: clean(r.title), artist: clean(r.artist), year: numeric(r.year), releaseDate: clean(r.release_date) || null, genre: clean(r.genre), type: clean(r.type), globalCount: numeric(r.global_count) }, i + 1);
        collections.push({ user: uid, album: aid, status: clean(r.status), rating: numeric(r.rating), markedOn: clean(r.marked_on) || null });
    }
    if (!rows.length)
        throw Error('CSV 无有效数据行');
    return { schema: 1, kind: 'real', account, self, observedAt: at, source: 'CSV（仅正向证据）', rosterComplete: false, users: [...us.values()], albums: [...as.values()], collections };
}
