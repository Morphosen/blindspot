const MAX_TASK_AGE = 24 * 60 * 60 * 1000;
const workspaceKey = account => JSON.stringify(['real', account]);
const request = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
});
let opening;

function open() {
    return opening ??= new Promise((resolve, reject) => {
        const req = indexedDB.open('blindspot-douban-sync', 1);
        req.onupgradeneeded = () => {
            req.result.createObjectStore('tasks', { keyPath: 'workspace' });
            req.result.createObjectStore('circles', { keyPath: 'workspace' });
            req.result.createObjectStore('pages', { keyPath: ['task', 'key'] }).createIndex('task', 'task');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { opening = undefined; reject(req.error); };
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

export const doubanState = {
    async start({ account, selfId, settings, resumeId }) {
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
            if (Object.entries(settings).some(([key, value]) => key === 'selectedUsers'
                ? JSON.stringify(old.settings[key]) !== JSON.stringify(value)
                : old.settings[key] !== value))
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
    async pause(task, retryAt) {
        if (retryAt)
            await write(['tasks'], tx => { tx.objectStore('tasks').put({ ...task, retryAt }); });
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
        await write(['circles'], tx => { tx.objectStore('circles').delete(workspace); });
    },
};
