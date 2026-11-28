import { normalizeGroups, normalizeTaskScope } from './scopes.js';
import { rosterUpdate } from './temporal.js';
import { validate } from './schema.js';
import { key, canonical } from './core.js';
import { planUser } from './merge.js';
const NAME = 'blindspot-v1';
const req = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const done = t => new Promise((ok, no) => { t.oncomplete = () => ok(); t.onabort = () => no(t.error || Error('事务已回滚')); t.onerror = () => { }; });
const STORES = ['workspaces', 'users', 'albums', 'collections', 'batches', 'prefs', 'tasks'];
let pending;
export function openDB() {
    return pending ??= new Promise((ok, no) => {
        let rejected = false;
        let r = indexedDB.open(NAME, 2);
        r.onblocked = () => { rejected = true; pending = undefined; no(Error('数据库升级被旧窗口阻塞；请关闭其他 Blindspot 窗口后重新打开')); };
        r.onupgradeneeded = e => {
            let d = r.result;
            if (rejected) {
                r.transaction.abort();
                return;
            }
            if (e.oldVersion === 1) {
                r.transaction.objectStore('collections').createIndex('album', ['w', 'album']);
                const q = r.transaction.objectStore('workspaces').openCursor();
                q.onsuccess = () => {
                    const c = q.result;
                    if (c) {
                        c.update({ ...c.value, generation: crypto.randomUUID() });
                        c.continue();
                    }
                };
                return;
            }
            d.createObjectStore('workspaces', { keyPath: 'id' });
            for (const [n, k] of [['users', ['w', 'id']], ['albums', ['w', 'id']], ['collections', ['w', 'user', 'album']], ['batches', ['w', 'id']], ['prefs', ['w', 'album']], ['tasks', ['w', 'id']]]) {
                let s = d.createObjectStore(n, { keyPath: k });
                s.createIndex('workspace', 'w');
                if (n === 'collections') {
                    s.createIndex('user', ['w', 'user']);
                    s.createIndex('album', ['w', 'album']);
                }
            }
        };
        r.onsuccess = () => {
            const db = r.result;
            if (rejected) {
                db.close();
                return;
            }
            db.onversionchange = () => { db.close(); pending = undefined; };
            db.onclose = () => { pending = undefined; };
            ok(db);
        };
        r.onerror = () => {
            if (!rejected) {
                pending = undefined;
                no(r.error);
            }
        };
    });
}
async function hash(text) { let a = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)); return [...new Uint8Array(a)].map(n => n.toString(16).padStart(2, '0')).join(''); }
export const workspaceID = (kind, account) => key(kind, account);
export async function importData(raw, { sourceText = null, expectedWorkspace = undefined } = {}) {
    let d = validate(raw);
    let digest = await hash(sourceText ?? JSON.stringify(raw));
    let w = workspaceID(d.kind, d.account);
    let db = await openDB();
    let t = db.transaction(STORES, 'readwrite');
    let finish = done(t);
    let store = n => t.objectStore(n);
    let result;
    try {
        const [previous, duplicate, oldUsers] = await Promise.all([req(store('workspaces').get(w)), req(store('batches').get([w, digest])), req(store('users').index('workspace').getAll(w))]);
        assertImportTarget(previous, expectedWorkspace);
        if (previous && previous.self !== d.self)
            throw Error('账户隔离：本人 ID 不匹配');
        if (duplicate) {
            result = { w, duplicate: true, records: 0 };
        }
        else {
            let oldBy = new Map(oldUsers.map(u => [u.id, u]));
            let nowUsers = new Set(d.users.map(u => u.id));
            let rosterHistory = rosterUpdate(previous, oldUsers, d);
            if (previous?.rosterAt && d.rosterComplete && previous.rosterAt > d.at)
                throw Error('拒绝过期友邻名册');
            if (!d.allowExternalUsers && previous?.rosterComplete && !d.rosterComplete && d.users.some(u => !oldBy.has(u.id) || oldBy.get(u.id).active === false))
                throw Error('完整名册之外的用户：先导入新的完整名册');
            const grouped = new Map();
            for (const c of d.collections) {
                if (!grouped.has(c.user))
                    grouped.set(c.user, new Map());
                grouped.get(c.user).set(c.album, c);
            }
            for (const u of d.users) {
                let old = oldBy.get(u.id), incoming = grouped.get(u.id) || new Map();
                let touched = Object.keys(u.coverage);
                let existing = touched.length ? await req(store('collections').index('user').getAll([w, u.id])) : [];
                let plan = planUser(old, u, existing, incoming, d.at);
                for (const album of plan.remove)
                    store('collections').delete([w, u.id, album]);
                for (const c of plan.put)
                    store('collections').put({ ...c, w, batch: digest });
                store('users').put({ ...plan.user, w });
            }
            if (d.rosterComplete)
                for (const old of oldUsers)
                    if (!nowUsers.has(old.id))
                        store('users').put({ ...old, active: false });
            const oldAlbums = previous ? new Map((await req(store('albums').index('workspace').getAll(w))).map(a => [a.id, a])) : new Map();
            for (const a of d.albums) {
                let old = oldAlbums.get(a.id);
                if (!old || !old.at || old.at <= d.at) {
                    let next = mergeAlbumMetadata(old, a, w, d.at);
                    store('albums').put(next);
                }
            }
            store('workspaces').put({ id: w, kind: d.kind, account: d.account, self: d.self, rosterComplete: d.rosterComplete || !!previous?.rosterComplete, rosterAt: d.rosterComplete ? d.at : previous?.rosterAt || null, rosterHistory, updated: new Date().toISOString(), generation: previous?.generation ?? crypto.randomUUID(), revision: (previous?.revision || 0) + 1 });
            store('batches').add({ w, id: digest, at: d.at, source: d.source, count: d.collections.length, users: d.users.length, created: new Date().toISOString() });
            result = { w, duplicate: false, records: d.collections.length };
        }
    }
    catch (e) {
        try {
            t.abort();
        }
        catch { }
        await finish.catch(() => { });
        throw e;
    }
    await finish;
    return result;
}
export async function listWorkspaces() { let d = await openDB(); return req(d.transaction('workspaces').objectStore('workspaces').getAll()); }
export async function listWorkspacePeople(w) {
    const db = await openDB();
    const rows = await req(db.transaction('users').objectStore('users').index('workspace').getAll(w));
    return rows.filter(user => user.active !== false).map(({ id, name }) => ({ id, name: name || id }));
}
export async function load(w, { includeInactive = false } = {}) {
    let d = await openDB(), t = d.transaction(STORES), s = n => t.objectStore(n);
    let [workspace, ...rest] = await Promise.all([req(s('workspaces').get(w)), ...STORES.slice(1).map(n => req(s(n).index('workspace').getAll(w)))]);
    let [users, albums, collections, batches, prefs, tasks] = rest;
    if (workspace?.rosterComplete && workspace.rosterAt && !workspace.rosterHistory?.length)
        workspace.rosterHistory = rosterUpdate(workspace, users, { self: workspace.self, rosterComplete: false });
    return { workspace, users: includeInactive ? users : users.filter(u => u.active !== false), albums, collections, batches, prefs, tasks };
}
export async function mutate(w, store, id, patch, expectedRevision = null, expectedGeneration = null) {
    if (!['users', 'prefs', 'tasks'].includes(store))
        throw Error('不允许直接修改证据库');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch))
        throw Error('修改必须为对象');
    const allowed = { users: ['group', 'groupOverride', 'groups', 'groupsOverride'], prefs: ['flags', 'alias'], tasks: ['seed', 'group', 'scope', 'order', 'target', 'state', 'errors', 'created', 'id', 'w'] }[store];
    if (Object.keys(patch).some(k => !allowed.includes(k)))
        throw Error('禁止修改只读证据字段');
    if (store === 'users') {
        for (const [k, v] of Object.entries(patch)) {
            if (k === 'groups' || k === 'groupsOverride')
                patch[k] = normalizeGroups(v);
            else if (typeof v !== 'string' || v.length > 100)
                throw Error('分组名无效');
        }
    }
    if (store === 'prefs' && Object.hasOwn(patch, 'flags') && (!patch.flags || typeof patch.flags !== 'object' || Array.isArray(patch.flags) || Object.entries(patch.flags).some(([k, v]) => !['saved', 'explore', 'hidden', 'uninterested'].includes(k) || typeof v !== 'boolean')))
        throw Error('本地标记无效');
    if (store === 'prefs' && Object.hasOwn(patch, 'alias') && patch.alias !== null && (typeof patch.alias !== 'string' || !patch.alias || patch.alias.trim() !== patch.alias))
        throw Error('归并目标无效');
    let d = await openDB(), t = d.transaction([...new Set([store, 'workspaces', ...(store === 'prefs' ? ['albums'] : store === 'tasks' ? ['users'] : [])])], 'readwrite'), p = done(t);
    try {
        let ws = t.objectStore('workspaces'), workspace = await req(ws.get(w));
        if (!workspace)
            throw Error('工作区不存在');
        assertWorkspaceVersion(workspace, expectedRevision, expectedGeneration);
        let s = t.objectStore(store), old = await req(s.get([w, id]));
        if (store === 'users' && !old)
            throw Error('用户不存在');
        let value = { ...old, ...patch, w, [store === 'prefs' ? 'album' : 'id']: id };
        if (store === 'prefs') {
            const albums = t.objectStore('albums');
            if (!await req(albums.get([w, id])))
                throw Error('未知专辑');
            if (value.alias && !await req(albums.get([w, value.alias])))
                throw Error('未知归并目标');
        }
        if (store === 'tasks') {
            value.scope = normalizeTaskScope(value.scope);
            if (id !== 'plan' || typeof value.group !== 'string' || value.group.length > 100 || !Array.isArray(value.order) || new Set(value.order).size !== value.order.length || !Number.isSafeInteger(value.target) || value.target < 0 || value.target > value.order.length || !Number.isSafeInteger(value.seed) || !['active', 'paused', 'canceled'].includes(value.state) || !Number.isFinite(Date.parse(value.created)) || value.errors == null || typeof value.errors !== 'object' || Array.isArray(value.errors))
                throw Error('无效导入任务');
            const us = await req(t.objectStore('users').index('workspace').getAll(w));
            const ids = new Set(us.filter(u => u.id !== workspace.self).map(u => u.id));
            if (value.scope && (value.scope.group !== value.group || value.scope.userIds !== null && (value.scope.userIds.some(id => !ids.has(id)) || value.order.some(id => !value.scope.userIds.includes(id)))))
                throw Error('任务名单与冻结范围不一致');
            if (value.order.some(id => !ids.has(id)) || Object.entries(value.errors).some(([id, e]) => !value.order.includes(id) || !e || !Number.isFinite(Date.parse(e.at)) || typeof e.reason !== 'string'))
                throw Error('无效任务用户或错误记录');
        }
        if (store === 'prefs' && value.alias) {
            if (id === value.alias)
                throw Error('禁止自归并');
            let ps = await req(s.index('workspace').getAll(w));
            let aliases = Object.fromEntries(ps.filter(p => p.alias).map(p => [p.album, p.alias]));
            Object.defineProperty(aliases, id, { value: value.alias, enumerable: true, writable: true, configurable: true });
            canonical(id, aliases);
        }
        s.put(value);
        ws.put({ ...workspace, revision: workspace.revision + 1 });
    }
    catch (e) {
        try {
            t.abort();
        }
        catch { }
        await p.catch(() => { });
        throw e;
    }
    await p;
}
export function assertWorkspaceVersion(workspace, revision, generation) {
    if (!workspace || !Number.isSafeInteger(revision) || typeof generation !== 'string' || workspace.revision !== revision || workspace.generation !== generation)
        throw Error('工作区已在另一窗口更新或重建，请重新加载后重试');
}
export async function removeWorkspace(w, revision, generation) {
    const d = await openDB(), t = d.transaction(STORES, 'readwrite'), p = done(t);
    try {
        const ws = t.objectStore('workspaces');
        assertWorkspaceVersion(await req(ws.get(w)), revision, generation);
        ws.delete(w);
        for (const n of STORES.slice(1)) {
            let s = t.objectStore(n);
            let ks = await req(s.index('workspace').getAllKeys(w));
            for (const k of ks)
                s.delete(k);
        }
    }
    catch (e) {
        try {
            t.abort();
        }
        catch { }
        await p.catch(() => { });
        throw e;
    }
    await p;
}
// Importing an archive is atomic and refuses to overwrite an existing account.
export async function restoreArchive(raw) {
    const { validateArchive } = await import('./archive.js');
    const data = validateArchive(raw), w = data.workspace.id;
    let db = await openDB(), t = db.transaction(STORES, 'readwrite'), p = done(t);
    try {
        if (await req(t.objectStore('workspaces').get(w)))
            throw Error('档案恢复拒绝覆盖现有工作区；请先导出并明确删除该工作区');
        t.objectStore('workspaces').add({ ...data.workspace, generation: crypto.randomUUID() });
        for (const name of STORES.slice(1)) {
            let s = t.objectStore(name);
            for (const row of data[name])
                s.add(row);
        }
    }
    catch (e) {
        try {
            t.abort();
        }
        catch { }
        await p.catch(() => { });
        throw e;
    }
    await p;
    return { w, duplicate: false, records: data.collections.length, archive: true };
}
// One read-only transaction binds the drill-down to the committed ranking generation/revision.
export async function albumListeners(w, { versions, selectedIds, revision, generation }) {
    if (!Array.isArray(versions) || !versions.length || versions.some(x => typeof x !== 'string') || !Array.isArray(selectedIds))
        throw Error('无效详情范围');
    const db = await openDB(), t = db.transaction(['workspaces', 'users', 'collections']), p = done(t);
    try {
        assertWorkspaceVersion(await req(t.objectStore('workspaces').get(w)), revision, generation);
        const selected = new Set(selectedIds), index = t.objectStore('collections').index('album');
        const [users, ...parts] = await Promise.all([req(t.objectStore('users').index('workspace').getAll(w)), ...[...new Set(versions)].map(id => req(index.getAll([w, id])))]);
        const names = new Map(users.map(u => [u.id, u.name]));
        const rows = parts.flat().filter(c => selected.has(c.user) && c.status === 'collect').map(c => ({ user: c.user, name: names.get(c.user) || c.user, album: c.album, rating: c.rating, markedOn: c.markedOn ?? null, observedAt: c.at }));
        rows.sort((a, b) => a.user.localeCompare(b.user) || b.observedAt.localeCompare(a.observedAt) || a.album.localeCompare(b.album));
        await p;
        return rows;
    }
    catch (e) {
        await p.catch(() => { });
        throw e;
    }
}
export function mergeAlbumMetadata(old, a, w, at) {
    let next = { ...old, ...a, w, at: at };
    if (a.globalCount == null) {
        next.globalCount = old?.globalCount ?? null;
        next.globalCountAt = old?.globalCountAt ?? (old?.globalCount != null ? old.at : null);
    }
    else
        next.globalCountAt = at;
    for (let k of ['artist', 'genre', 'type', 'year', 'cover', 'releaseDate'])
        if (a[k] == null || a[k] === '')
            next[k] = old?.[k] ?? a[k];
    if (a.title === a.id && old?.title)
        next.title = old.title;
    if (next.releaseDate && Number(next.releaseDate.slice(0, 4)) !== next.year)
        next.releaseDate = null;
    return next;
}
export function assertImportTarget(previous, expected) {
    if (expected === undefined)
        return; // explicitly targeted programmatic imports, not stale UI state
    if (expected === null) {
        if (previous)
            throw Error('工作区已在另一窗口更新或建立，请重新选择导入');
        return;
    }
    assertWorkspaceVersion(previous, expected.revision, expected.generation);
}

/** Persist hydrated cover/globalCount details atomically on existing workspace albums and bump revision. */
export async function patchAlbumDetails(w, updates = [], expectedRevision = null, expectedGeneration = null) {
    if (!Array.isArray(updates) || !updates.length)
        return null;
    const db = await openDB(), t = db.transaction(['workspaces', 'albums'], 'readwrite'), p = done(t);
    let nextWorkspace = null;
    try {
        const ws = t.objectStore('workspaces');
        const workspace = await req(ws.get(w));
        if (!workspace)
            throw Error('工作区不存在');
        if (expectedRevision != null)
            assertWorkspaceVersion(workspace, expectedRevision, expectedGeneration);
        const albums = t.objectStore('albums');
        for (const item of updates) {
            if (!item || typeof item.id !== 'string')
                continue;
            const old = await req(albums.get([w, item.id]));
            if (!old)
                continue;
            const at = item.at || new Date().toISOString();
            const merged = mergeAlbumMetadata(old, {
                id: old.id,
                cover: item.cover ?? old.cover ?? null,
                globalCount: item.globalCount ?? old.globalCount ?? null,
            }, w, old.at && old.at > at ? old.at : at);
            if (item.globalCount != null)
                merged.globalCountAt = at;
            albums.put(merged);
        }
        nextWorkspace = { ...workspace, revision: (workspace.revision || 0) + 1, updated: new Date().toISOString() };
        ws.put(nextWorkspace);
    }
    catch (e) {
        try { t.abort(); } catch { }
        await p.catch(() => { });
        throw e;
    }
    await p;
    return nextWorkspace;
}
