// Calendar dates are source-local civil dates, not ingestion timestamps.
export function day(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v))
        throw Error('日期必须为 YYYY-MM-DD');
    let d = new Date(v + 'T00:00:00Z');
    if (!Number.isFinite(+d) || d.toISOString().slice(0, 10) !== v)
        throw Error('无效日历日期 ' + v);
    return v;
}
export function releaseRange(v) {
    if (v == null || v === '')
        return null;
    if (typeof v !== 'string' || !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(v))
        throw Error('发行日期需 YYYY、YYYY-MM 或 YYYY-MM-DD');
    if (v.length === 10)
        return [day(v), v];
    let start = v.length === 4 ? v + '-01-01' : v + '-01';
    day(start);
    if (v.length === 4)
        return [start, v + '-12-31'];
    let d = new Date(start + 'T00:00:00Z');
    d.setUTCMonth(d.getUTCMonth() + 1, 0);
    return [start, d.toISOString().slice(0, 10)];
}
export function releaseClass(a, from, to) {
    let r = releaseRange(a.releaseDate ?? (a.year == null ? null : String(a.year)));
    if (!r)
        return 'unknown';
    let [l, u] = r;
    if (u < from)
        return 'old';
    if (l > to)
        return 'after';
    if (l >= from && u <= to)
        return 'new';
    return 'uncertain';
}
export function rosterUpdate(previous, oldUsers, d) {
    let history = [...(previous?.rosterHistory || [])];
    if (previous?.rosterComplete && previous.rosterAt && !history.length)
        history.push({ at: previous.rosterAt, ids: oldUsers.filter(u => u.active !== false && u.id !== d.self).map(u => u.id).sort() });
    if (!d.rosterComplete)
        return history;
    let ids = d.users.filter(u => u.id !== d.self).map(u => u.id).sort();
    let last = history.at(-1);
    if (last && last.at > d.at)
        throw Error('拒绝过期友邻名册');
    if (last?.at === d.at) {
        if (JSON.stringify(last.ids) !== JSON.stringify(ids))
            throw Error('同时间完整名册冲突');
        return history;
    }
    history.push({ at: d.at, ids });
    return history;
}
export function cohort(data, at) {
    if (!at)
        return data;
    let snap = (data.workspace.rosterHistory || []).find(s => s.at === at);
    if (!snap)
        throw Error('未找到指定名册快照');
    let ids = new Set(snap.ids);
    return { ...data, workspace: { ...data.workspace, rosterComplete: true }, users: data.users.filter(u => u.id === data.workspace.self || ids.has(u.id)) };
}
/** Changes are interval-censored observations, not a reconstructed event stream.
 * An unchanged pair of observations does not rule out follow/unfollow between them.
 */
export function rosterMembership(history, id) {
    const observations = history.map(s => ({ at: s.at, present: s.ids.includes(id) }));
    const changes = [];
    if (observations[0]?.present)
        changes.push({ kind: 'present-at-first-observation', after: null, by: observations[0].at });
    for (let i = 1; i < observations.length; i++) {
        const a = observations[i - 1], b = observations[i];
        if (a.present !== b.present)
            changes.push({ kind: b.present ? 'at-least-one-follow' : 'at-least-one-unfollow', after: a.at, by: b.at });
    }
    return { observations, changes };
}
