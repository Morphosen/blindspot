import { STATES } from './core.js';
// Pure transaction planning: all checks run before the caller queues changes for this user.
// A complete scope is a declaration about a single observation time, never inferred from count=0.
export function planUser(old, u, existing, incoming, at) {
    let touched = Object.keys(u.coverage || {});
    if (touched.length && old?.lastAt > at)
        throw Error('拒绝过期用户快照 ' + u.id);
    let coverage = { ...old?.coverage }, coverageAt = { ...old?.coverageAt };
    if (touched.length && old?.lastAt && old.lastAt < at)
        for (const state of STATES)
            if (coverage[state] === 'complete' && !touched.includes(state))
                coverage[state] = 'partial';
    for (const state of touched) {
        if (coverageAt[state] === at && (coverage[state] === 'complete' || coverage[state] === 'partial' && u.coverage[state] === 'failed'))
            continue;
        coverage[state] = u.coverage[state];
        coverageAt[state] = at;
    }
    let remove = [], existingIDs = new Set();
    for (const c of existing) {
        existingIDs.add(JSON.stringify([c.album, c.status]));
        let next = incoming.get(c.album);
        if (next && c.at === at && (c.rating !== next.rating || c.status !== next.status || (c.markedOn && next.markedOn && c.markedOn !== next.markedOn)))
            throw Error('同时间快照冲突 ' + u.id + '/' + c.album);
        if (next && c.at === at && c.markedOn && !next.markedOn)
            next.markedOn = c.markedOn;
        if (!next && u.coverage[c.status] === 'complete' && u.appendMerge !== true) {
            if (c.at === at)
                throw Error('同时间完整快照缺少此前记录 ' + u.id + '/' + c.album);
            remove.push(c.album);
        }
    }
    for (const c of incoming.values())
        if (!existingIDs.has(JSON.stringify([c.album, c.status])) && old?.coverage?.[c.status] === 'complete' && old.coverageAt[c.status] === at && u.appendMerge !== true)
            throw Error('同时间快照与既有完整范围冲突 ' + u.id + '/' + c.album);
    const isExternalOnly = u.rosterMember === false && (!old || old.external === true);
    const active = isExternalOnly ? false : true;
    const userOut = {
        id: u.id,
        name: u.name && u.name !== u.id ? u.name : old?.name || u.name || u.id,
        group: old?.groupOverride ?? (u.group || old?.group || ''),
        groupOverride: old?.groupOverride ?? null,
        groups: old?.groupsOverride ?? (u.groups?.length ? u.groups : old?.groups ?? []),
        groupsOverride: old?.groupsOverride ?? null,
        coverage,
        coverageAt,
        lastAt: touched.length ? at : old?.lastAt || null,
        active,
        ...(isExternalOnly ? { external: true } : {}),
    };
    return { remove, put: [...incoming.values()], user: userOut };
}
