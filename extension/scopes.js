export function normalizeGroups(v) {
    if (!Array.isArray(v) || v.length > 100 || v.some(x => typeof x !== 'string' || !x.trim() || x.length > 100))
        throw Error('圈层标签无效');
    return [...new Set(v.map(x => x.trim()))].sort();
}
export function labels(u) { return [...new Set([u.group, ...(u.groups || [])].filter(Boolean))]; }
export function matchesUser(u, opts = {}) { const ls = labels(u); return (!opts.group || ls.includes(opts.group)) && (!opts.groups?.length || (opts.groupMode === 'all' ? opts.groups.every(g => ls.includes(g)) : opts.groups.some(g => ls.includes(g)))) && (!opts.userSet || opts.userSet.has(u.id)); }
export function scopedOptions(opts = {}) {
    if (opts.userIds != null && (!Array.isArray(opts.userIds) || opts.userIds.some(x => typeof x !== 'string')))
        throw Error('友邻范围无效');
    const groups = opts.groups == null ? [] : normalizeGroups(opts.groups);
    if (opts.groupMode != null && !['all', 'any'].includes(opts.groupMode))
        throw Error('无效圈层匹配方式');
    if (opts.genre != null && typeof opts.genre !== 'string')
        throw Error('无效流派');
    return { ...opts, groups, userSet: opts.userIds == null ? null : new Set(opts.userIds) };
}
export function matchesGenre(a, genre) { return !genre || String(a?.genre || '').split(/[;,，、|]/).map(x => x.trim().toLocaleLowerCase()).includes(genre.trim().toLocaleLowerCase()); }
// Null denotes a legacy plan whose exact scope was not recorded.
export function normalizeTaskScope(scope) {
    if (scope == null)
        return null;
    if (typeof scope !== 'object' || Array.isArray(scope) || typeof scope.group !== 'string' || scope.group.length > 100 || !['all', 'any'].includes(scope.groupMode) || !Array.isArray(scope.groups) || scope.userIds !== null && (!Array.isArray(scope.userIds) || scope.userIds.some(x => typeof x !== 'string' || !x || x.trim() !== x || x.length > 200)))
        throw Error('无效任务范围');
    return { group: scope.group, groups: normalizeGroups(scope.groups), groupMode: scope.groupMode, userIds: scope.userIds === null ? null : [...new Set(scope.userIds)].sort() };
}
