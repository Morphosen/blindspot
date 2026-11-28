import { validate } from './schema.js';
// Prepare independent batches from voluntarily supplied normalized self-only files.
// A selected analysis cohort is NOT a claim about the entire followed-user roster.
export function prepareCohort(files, { account, self, kind = 'real', authorized = false } = {}) {
    if (authorized !== true || !Array.isArray(files) || !files.length || files.length > 100)
        throw Error('需要明确授权及 1–100 份规范化个人档案');
    const batches = [], members = new Set();
    for (const raw of files) {
        const source = validate(raw);
        if (source.kind !== kind || source.users.length !== 1 || source.users[0].id !== source.self || source.collections.some(c => c.user !== source.self))
            throw Error('仅支持同类型、本人单用户的规范化 schema:1 档案；不接受未知官方格式或第三方收藏');
        if (members.has(source.self))
            throw Error('重复的个人档案 ' + source.self);
        members.add(source.self);
        const used = new Set(source.collections.map(c => c.album));
        const batch = { schema: 1, kind, account, self, observedAt: source.at, source: '授权个人档案 / ' + source.self, rosterComplete: false,
            users: source.users, albums: source.albums.filter(a => used.has(a.id)), collections: source.collections.map(({ at, ...c }) => c) };
        validate(batch);
        batches.push(batch);
    }
    batches.sort((a, b) => a.observedAt.localeCompare(b.observedAt));
    return { batches, userIds: [...members].filter(id => id !== self).sort(), selfIncluded: members.has(self), note: '每份档案保留其自己的观察时间和声明覆盖；非实时、非同一冻结快照，不推断全部友邻。' };
}
