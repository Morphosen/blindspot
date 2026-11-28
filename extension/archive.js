import { normalizeGroups, normalizeTaskScope } from './scopes.js';
import { validate } from './schema.js';
import { STATES, key, canonical } from './core.js';
const arr = (v, n) => {
    if (!Array.isArray(v))
        throw Error('档案缺少 ' + n);
    return v;
};
function iso(v) {
    if (typeof v !== 'string' || !Number.isFinite(Date.parse(v)))
        throw Error('档案时间无效');
    return new Date(v).toISOString();
}
// Restore is not a synchronization operation: only a nonexistent workspace may receive an archive.
export function validateArchive(raw) {
    if (raw.format !== 'blindspot-archive-v1' || !raw.workspace)
        throw Error('未知档案格式');
    let ws = raw.workspace, w = key(ws.kind, ws.account);
    if (ws.id !== w || typeof ws.account !== 'string' || ws.account.trim() !== ws.account || typeof ws.self !== 'string' || ws.self.trim() !== ws.self || typeof ws.rosterComplete !== 'boolean')
        throw Error('档案工作区 ID 或完整性不匹配');
    if (ws.rosterComplete && !ws.rosterAt || !ws.rosterComplete && (ws.rosterAt != null || ws.rosterHistory?.length))
        throw Error('档案名册完整性与观察时间冲突');
    const users = arr(raw.users, 'users'), albums = arr(raw.albums, 'albums'), records = arr(raw.collections, 'collections'), batches = arr(raw.batches, 'batches'), prefs = arr(raw.prefs, 'prefs'), tasks = arr(raw.tasks, 'tasks');
    const basic = validate({ schema: 1, kind: ws.kind, account: ws.account, self: ws.self, observedAt: raw.exportedAt, rosterComplete: ws.rosterComplete, users: users.map(u => ({ id: u.id, name: u.name, group: u.group, groups: u.groups ?? [] })), albums, collections: records });
    if (basic.users.length !== users.length || basic.collections.length !== records.length)
        throw Error('档案存在重复或缺失关系');
    for (const set of [users, albums, records, batches, prefs, tasks])
        if (set.some(r => r.w !== w))
            throw Error('档案包含跨账户记录');
    if (users.some(u => typeof u.id !== 'string' || u.id.trim() !== u.id) || albums.some(a => typeof a.id !== 'string' || a.id.trim() !== a.id) || records.some(c => typeof c.user !== 'string' || c.user.trim() !== c.user || typeof c.album !== 'string' || c.album.trim() !== c.album))
        throw Error('档案 ID 必须规范化');
    const userBy = new Map(users.map(u => [u.id, u])), albumBy = new Map(albums.map(a => [a.id, a])), recordBy = new Map(records.map(c => [key(c.user, c.album), c]));
    const us = basic.users.map(u => {
        let a = userBy.get(u.id);
        if (a.active != null && typeof a.active !== 'boolean')
            throw Error('档案 active 无效');
        let coverage = {}, coverageAt = {};
        for (const state of STATES) {
            let v = a.coverage?.[state];
            if (v == null)
                continue;
            if (!['complete', 'partial', 'failed'].includes(v))
                throw Error('档案覆盖状态无效');
            coverage[state] = v;
            coverageAt[state] = iso(a.coverageAt?.[state]);
        }
        return {
            ...u,
            w,
            coverage,
            coverageAt,
            lastAt: a.lastAt ? iso(a.lastAt) : null,
            active: u.id === ws.self || (a.active !== false && !a.external),
            ...(a.external === true ? { external: true } : {}),
            groupsOverride: a.groupsOverride == null ? null : normalizeGroups(a.groupsOverride),
            groupOverride: typeof a.groupOverride === 'string' ? a.groupOverride.slice(0, 100) : null,
        };
    });
    let batchIDs = new Set();
    const bs = batches.map(b => {
        if (typeof b.id !== 'string' || !/^[a-f0-9]{64}$/.test(b.id) || batchIDs.has(b.id))
            throw Error('档案批次 ID 无效');
        batchIDs.add(b.id);
        if (!Number.isSafeInteger(b.count) || b.count < 0 || !Number.isSafeInteger(b.users) || b.users < 0)
            throw Error('档案批次计数无效');
        return { w, id: b.id, at: iso(b.at), created: iso(b.created), source: String(b.source || 'archive').slice(0, 500), count: b.count, users: b.users };
    });
    const cs = basic.collections.map(c => {
        let a = recordBy.get(key(c.user, c.album));
        if (!batchIDs.has(a.batch))
            throw Error('档案收藏缺少批次');
        let at = iso(a.at);
        if (c.markedOn && c.markedOn > new Date(Date.parse(at) + 86400000).toISOString().slice(0, 10))
            throw Error('档案标记日期晚于原始观察时间');
        return { ...c, w, at, batch: a.batch };
    });
    const restoredUsers = new Map(us.map(u => [u.id, u])), restoredBatches = new Map(bs.map(b => [b.id, b]));
    for (const u of us) {
        for (const t of STATES) {
            if (u.coverage[t] && (!u.lastAt || u.coverageAt[t] > u.lastAt || u.coverage[t] === 'complete' && u.coverageAt[t] !== u.lastAt))
                throw Error('档案覆盖时间与用户观察时间冲突');
        }
    }
    const countsByBatch = new Map();
    for (const c of cs) {
        countsByBatch.set(c.batch, (countsByBatch.get(c.batch) || 0) + 1);
        const u = restoredUsers.get(c.user);
        const batch = restoredBatches.get(c.batch);
        if (!u.lastAt || c.at > u.lastAt || !u.coverage[c.status] || c.at > u.coverageAt[c.status] || u.coverage[c.status] === 'complete' && c.at !== u.coverageAt[c.status] || u.coverage[c.status] === 'failed' && c.at === u.coverageAt[c.status] || c.at > batch.at)
            throw Error('档案收藏、覆盖或批次观察时间冲突');
    }
    for (const [id, n] of countsByBatch)
        if (n > restoredBatches.get(id).count)
            throw Error('档案现存记录超过批次计数');
    const as = basic.albums.map(a => ({ ...a, w, at: iso(albumBy.get(a.id).at), globalCountAt: a.globalCount == null ? null : iso(albumBy.get(a.id).globalCountAt ?? albumBy.get(a.id).at) }));
    if (as.some(a => a.globalCountAt && a.globalCountAt > a.at))
        throw Error('全站人数观察时间晚于专辑元数据时间');
    let ps = [], seen = new Set();
    for (const p of prefs) {
        if (seen.has(p.album) || !albumBy.has(p.album) || p.alias != null && (!albumBy.has(p.alias) || p.album === p.alias))
            throw Error('档案版本或标记无效');
        seen.add(p.album);
        let flags = {};
        for (let k of ['saved', 'explore', 'hidden', 'uninterested'])
            if (typeof p.flags?.[k] === 'boolean')
                flags[k] = p.flags[k];
        ps.push({ w, album: p.album, alias: p.alias ?? null, flags });
    }
    let aliases = Object.fromEntries(ps.filter(p => p.alias).map(p => [p.album, p.alias]));
    for (const p of ps)
        canonical(p.album, aliases);
    let ts = [];
    for (const t of tasks) {
        if (t.group != null && (typeof t.group !== 'string' || t.group.length > 100))
            throw Error('档案任务分组无效');
        if (t.id !== 'plan' || ts.length || !Array.isArray(t.order) || new Set(t.order).size !== t.order.length || t.order.some(id => !userBy.has(id) || id === ws.self) || !Number.isInteger(t.target) || t.target < 0 || t.target > t.order.length || !['active', 'paused', 'canceled'].includes(t.state) || !Number.isSafeInteger(t.seed))
            throw Error('档案任务无效');
        let errors = Object.fromEntries(Object.entries(t.errors || {}).filter(([id]) => t.order.includes(id)).map(([id, x]) => [id, { at: iso(x.at), reason: String(x.reason || '').slice(0, 500) }]));
        const scope = normalizeTaskScope(t.scope);
        if (scope && (scope.group !== (t.group || '') || scope.userIds !== null && (scope.userIds.some(id => !userBy.has(id) || id === ws.self) || t.order.some(id => !scope.userIds.includes(id)))))
            throw Error('档案任务名单与冻结范围不一致');
        ts.push({ w, id: 'plan', seed: t.seed, group: String(t.group || '').slice(0, 100), scope, order: t.order, target: t.target, state: t.state, errors, created: iso(t.created) });
    }
    if (ws.rosterHistory != null && !Array.isArray(ws.rosterHistory))
        throw Error('档案历史名册无效');
    let rosterHistory = (ws.rosterHistory || []).map(s => {
        if (!Array.isArray(s.ids) || new Set(s.ids).size !== s.ids.length || s.ids.some(id => id === ws.self || !userBy.has(id)))
            throw Error('无效历史名册');
        return { at: iso(s.at), ids: [...s.ids].sort() };
    });
    if (!rosterHistory.length && ws.rosterComplete && ws.rosterAt)
        rosterHistory.push({ at: iso(ws.rosterAt), ids: us.filter(u => u.active && u.id !== ws.self).map(u => u.id).sort() });
    if (rosterHistory.some((s, i) => i && s.at <= rosterHistory[i - 1].at))
        throw Error('名册时间非递增');
    if (rosterHistory.length) {
        let last = rosterHistory.at(-1);
        if (!ws.rosterComplete || last.at !== iso(ws.rosterAt) || JSON.stringify(last.ids) !== JSON.stringify(us.filter(u => u.active && u.id !== ws.self).map(u => u.id).sort()))
            throw Error('历史名册与当前名册冲突');
    }
    return { workspace: { id: w, kind: basic.kind, account: basic.account, self: basic.self, rosterComplete: !!ws.rosterComplete, rosterAt: ws.rosterAt ? iso(ws.rosterAt) : null, rosterHistory, updated: iso(ws.updated), revision: Number.isSafeInteger(ws.revision) && ws.revision > 0 ? ws.revision : 1 }, users: us, albums: as, collections: cs, batches: bs, prefs: ps, tasks: ts };
}
