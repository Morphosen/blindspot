const MAX_TASK_AGE = 24 * 60 * 60 * 1000;
const workspaceKey = account => JSON.stringify(['real', account]);
const request = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
});
let opening;

function open() {
    return opening ??= new Promise((resolve, reject) => {
        let settled = false;
        const fail = err => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opening = undefined;
            reject(err);
        };
        const timer = setTimeout(() => {
            fail(Error('同步状态库响应超时，如有旧 Blindspot 标签页未关闭，请关闭旧标签页后刷新。'));
        }, 3000);
        const req = indexedDB.open('blindspot-douban-sync', 2);
        req.onblocked = () => {
            fail(Error('同步状态库升级被其他旧 Blindspot 标签页阻塞，请关闭其他旧标签页后刷新本页。'));
        };
        req.onupgradeneeded = e => {
            const db = req.result;
            if (e.oldVersion < 1) {
                if (!db.objectStoreNames.contains('tasks'))
                    db.createObjectStore('tasks', { keyPath: 'workspace' });
                if (!db.objectStoreNames.contains('circles'))
                    db.createObjectStore('circles', { keyPath: 'workspace' });
                if (!db.objectStoreNames.contains('pages'))
                    db.createObjectStore('pages', { keyPath: ['task', 'key'] }).createIndex('task', 'task');
            }
            if (e.oldVersion < 2) {
                if (!db.objectStoreNames.contains('cursors'))
                    db.createObjectStore('cursors', { keyPath: ['workspace', 'userId', 'status'] }).createIndex('workspace', 'workspace');
                if (!db.objectStoreNames.contains('savedCircles'))
                    db.createObjectStore('savedCircles', { keyPath: ['workspace', 'id'] }).createIndex('workspace', 'workspace');
                if (!db.objectStoreNames.contains('meta'))
                    db.createObjectStore('meta', { keyPath: 'key' });
            }
        };
        req.onsuccess = () => {
            const db = req.result;
            if (settled) {
                db.close();
                return;
            }
            settled = true;
            clearTimeout(timer);
            db.onversionchange = () => { db.close(); opening = undefined; };
            db.onclose = () => { opening = undefined; };
            resolve(db);
        };
        req.onerror = () => { fail(req.error || Error('无法打开本机同步状态库')); };
    });
}

async function write(stores, update) {
    const db = await open();
    const tx = db.transaction(stores, 'readwrite');
    const saved = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error ?? Error('同步进度未写入本机'));
    });
    await Promise.all([saved, Promise.resolve().then(() => update(tx)).catch(err => {
        try { tx.abort(); } catch { }
        throw err;
    })]);
}

function removeByWorkspaceIndex(store, workspace) {
    return new Promise((resolve, reject) => {
        const req = store.index('workspace').openKeyCursor(IDBKeyRange.only(workspace));
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) { resolve(); return; }
            store.delete(cursor.primaryKey);
            cursor.continue();
        };
    });
}

function removePages(store, id) {
    return new Promise((resolve, reject) => {
        const req = store.index('task').openKeyCursor(IDBKeyRange.only(id));
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) { resolve(); return; }
            store.delete(cursor.primaryKey);
            cursor.continue();
        };
    });
}

export async function pendingDoubanTasks() {
    const db = await open();
    const rows = await request(db.transaction('tasks').objectStore('tasks').getAll());
    return rows.filter(task => Date.now() - task.startedAt <= MAX_TASK_AGE).sort((a, b) => b.startedAt - a.startedAt);
}

export async function savedDoubanCircle(workspace) {
    const db = await open();
    return request(db.transaction('circles').objectStore('circles').get(workspace));
}

export async function listSavedCircles(workspace) {
    if (!workspace)
        return [];
    const db = await open();
    const rows = await request(db.transaction('savedCircles').objectStore('savedCircles').index('workspace').getAll(workspace));
    return rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

export async function saveCircle(workspace, circle) {
    if (!workspace || !circle?.id)
        return null;
    const row = { ...circle, workspace, updatedAt: circle.updatedAt || new Date().toISOString() };
    await write(['savedCircles'], tx => { tx.objectStore('savedCircles').put(row); });
    return row;
}

export async function renameSavedCircle(workspace, id, name) {
    const clean = String(name ?? '').trim().slice(0, 80);
    if (!workspace || !id || !clean)
        throw Error('请输入有效的圈子名称');
    await write(['savedCircles'], async tx => {
        const store = tx.objectStore('savedCircles');
        const old = await request(store.get([workspace, id]));
        if (!old)
            throw Error('未找到指定圈子');
        store.put({ ...old, name: clean, customName: true });
    });
}

export async function deleteSavedCircle(workspace, id) {
    if (!workspace || !id)
        return;
    await write(['savedCircles'], tx => { tx.objectStore('savedCircles').delete([workspace, id]); });
}

export async function listUserCursors(workspace) {
    if (!workspace)
        return [];
    const db = await open();
    return request(db.transaction('cursors').objectStore('cursors').index('workspace').getAll(workspace));
}

export async function readUserCursor(workspace, userId, status) {
    if (!workspace || !userId || !status)
        return null;
    const db = await open();
    return (await request(db.transaction('cursors').objectStore('cursors').get([workspace, userId, status]))) || null;
}

const DEFAULT_ROSTER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function readCachedRoster(workspace, maxAgeMs = DEFAULT_ROSTER_TTL_MS) {
    if (!workspace)
        return null;
    const db = await open();
    const row = await request(db.transaction('meta').objectStore('meta').get(`roster:${workspace}`));
    if (!row || !Array.isArray(row.contacts) || (Date.now() - (row.fetchedAt || 0) > maxAgeMs))
        return null;
    return row;
}

export async function saveCachedRoster(workspace, data) {
    if (!workspace || !Array.isArray(data?.contacts))
        return;
    await write(['meta'], tx => {
        tx.objectStore('meta').put({
            key: `roster:${workspace}`,
            selfId: data.selfId,
            contacts: data.contacts,
            rosterTotal: data.rosterTotal ?? data.contacts.length,
            fetchedAt: Date.now(),
        });
    });
}

export async function checkSiteCooldown() {
    const db = await open();
    const row = await request(db.transaction('meta').objectStore('meta').get('cooldown'));
    if (row?.retryAt > Date.now()) {
        const reason = row.reason ? `（${row.reason}）` : '';
        throw Error(`豆瓣访问冷却中${reason}，请在 ${new Date(row.retryAt).toLocaleTimeString('zh-CN')} 后重试。`);
    }
    return row || null;
}

export async function recordSiteCooldown(retryAt, reason = '') {
    if (!retryAt && !reason)
        return;
    const until = Number.isFinite(retryAt) && retryAt > Date.now() ? retryAt : Date.now() + 60000;
    await write(['meta'], tx => {
        tx.objectStore('meta').put({ key: 'cooldown', retryAt: until, reason: String(reason || '').slice(0, 300), at: new Date().toISOString() });
    });
}

export function legacyDoubanCircle({ workspace, batches, users, collections }) {
    if (workspace?.kind !== 'real')
        return null;
    const active = new Set(users.filter(user => user.active !== false && user.id !== workspace.self).map(user => user.id));
    const eligible = batches.filter(batch => batch.source?.startsWith('douban-mv3-sync (')
        && !batch.source.includes('halted') && !/scope=(?:all|custom)/.test(batch.source))
        .sort((a, b) => b.at.localeCompare(a.at));
    const byBatch = new Map(eligible.map(batch => [batch.id, new Set()]));
    for (const record of collections) {
        if (record.status === 'collect' && active.has(record.user))
            byBatch.get(record.batch)?.add(record.user);
    }
    const latest = eligible.find(batch => byBatch.get(batch.id).size);
    return latest ? { ids: [...byBatch.get(latest.id)], at: latest.at, legacy: true } : null;
}

const RESUME_FLEXIBLE_KEYS = new Set(['budgetLimit', 'delayMs', 'syncMode', 'selfFull', 'selfPageMode', 'isolatedCustom', 'isolatedRecent', 'unified', 'sampleSize', 'sampleSeed', 'sortOrder', 'refreshRoster']);

export const doubanState = {
    checkCooldown: checkSiteCooldown,
    recordCooldown: recordSiteCooldown,
    readRoster: readCachedRoster,
    saveRoster: saveCachedRoster,
    async saveBudget(checkpoint) {
        if (!checkpoint)
            return;
        await write(['meta'], tx => {
            tx.objectStore('meta').put({ key: 'budget', ...checkpoint, savedAt: new Date().toISOString() });
        });
    },
    async readCursor(workspace, userId, status) {
        return readUserCursor(workspace, userId, status);
    },
    async saveCursor(cursor) {
        if (!cursor?.workspace || !cursor?.userId || !cursor?.status)
            return;
        await write(['cursors'], tx => { tx.objectStore('cursors').put(cursor); });
    },
    async start({ account, selfId, settings, resumeId }) {
        await checkSiteCooldown();
        const workspace = workspaceKey(account);
        const db = await open();
        const old = await request(db.transaction('tasks').objectStore('tasks').get(workspace));
        if (old && old.selfId !== selfId)
            throw Error('该工作区的暂停任务属于另一个豆瓣账号。');
        if (old?.retryAt > Date.now())
            throw Error(`豆瓣要求暂缓请求，请在 ${new Date(old.retryAt).toLocaleTimeString('zh-CN')} 后再继续。`);
        if (resumeId) {
            if (old?.id !== resumeId || old.selfId !== selfId || Date.now() - old.startedAt > MAX_TASK_AGE)
                throw Error('找不到该账号可继续的同步，请开始新的同步。');
            if (Object.entries(settings).some(([key, value]) => {
                if (RESUME_FLEXIBLE_KEYS.has(key)) return false;
                return key === 'selectedUsers'
                    ? JSON.stringify(old.settings[key]) !== JSON.stringify(value)
                    : old.settings[key] !== value;
            }))
                throw Error('继续同步需要沿用原任务的范围和设置。');
            return old;
        }
        const task = { workspace, id: crypto.randomUUID(), selfId, account, settings, startedAt: Date.now() };
        await write(['tasks', 'pages'], async tx => {
            tx.objectStore('tasks').put(task);
            if (old)
                await removePages(tx.objectStore('pages'), old.id);
        });
        return task;
    },
    async read(task, key) {
        const db = await open();
        const row = await request(db.transaction('pages').objectStore('pages').get([task.id, key]));
        return row?.value;
    },
    async save(task, key, value) {
        await write(['pages'], tx => { tx.objectStore('pages').put({ task: task.id, key, value }); });
    },
    async pause(task, retryAt, haltReason = '') {
        if (!retryAt && !haltReason)
            return;
        const next = { ...task };
        if (retryAt) next.retryAt = retryAt;
        if (haltReason) next.haltReason = haltReason;
        await write(['tasks'], tx => { tx.objectStore('tasks').put(next); });
    },
    async finish(task, circle) {
        await write(['tasks', 'pages', 'circles'], async tx => {
            tx.objectStore('tasks').delete(task.workspace);
            if (circle?.ids.length)
                tx.objectStore('circles').put({ workspace: task.workspace, ...circle });
            await removePages(tx.objectStore('pages'), task.id);
        });
    },
    async remove(workspace) {
        const db = await open();
        const task = await request(db.transaction('tasks').objectStore('tasks').get(workspace));
        if (task)
            await this.finish(task);
        await write(['circles', 'cursors', 'savedCircles', 'meta'], async tx => {
            tx.objectStore('circles').delete(workspace);
            tx.objectStore('meta').delete(`roster:${workspace}`);
            await removeByWorkspaceIndex(tx.objectStore('cursors'), workspace);
            await removeByWorkspaceIndex(tx.objectStore('savedCircles'), workspace);
        });
    },
};
