import { profilePrefix } from './boundaries.js';
// Reuse previously obtained rating-layer evidence across local queries.
// This is NOT a merge of different observations, users' private workspaces, or source permissions.
const cleanRecord = r => ({ album: r.album, rating: r.rating, ...(typeof r.title === 'string' ? { title: r.title.slice(0, 500) } : {}) });
export function mergeCountEvidence(parts, { authorized = false } = {}) {
    if (authorized !== true || !Array.isArray(parts) || !parts.length)
        throw Error('需要明确允许合并的同期证据');
    const validExclusions = raw => Array.isArray(raw.excludeIds ?? []) && (raw.excludeIds ?? []).every(id => typeof id === 'string' && id.length > 0 && id.length <= 200 && id.trim() === id) && new Set(raw.excludeIds ?? []).size === (raw.excludeIds ?? []).length;
    if (parts.some(raw => !raw || !validExclusions(raw)))
        throw Error('排除名单无效');
    const first = parts[0], base = profilePrefix(first), users = new Map(base.users.map(u => [u.id, { profile: u.profile, records: new Map(u.records.map(r => [r.album, cleanRecord(r)])) }]));
    const excluded = JSON.stringify([...(first.excludeIds || [])].sort());
    let inputRecords = 0;
    for (const raw of parts) {
        const p = profilePrefix(raw);
        if (['kind', 'account', 'scope', 'snapshot'].some(k => raw[k] !== first[k]) || Date.parse(raw.observedAt) !== Date.parse(first.observedAt) || raw.rosterComplete !== first.rosterComplete || raw.selfComplete !== first.selfComplete || JSON.stringify([...(raw.excludeIds || [])].sort()) !== excluded || p.users.length !== users.size)
            throw Error('不能把不同快照、名册、权限范围或排除条件混作同一完整证据');
        for (const u of p.users) {
            const old = users.get(u.id);
            if (!old || old.profile.total !== u.profile.total || old.profile.unrated !== u.profile.unrated || old.profile.histogram.some((v, i) => v !== u.profile.histogram[i]))
                throw Error('评分画像或用户不一致');
            for (const r of u.records) {
                inputRecords++;
                const prev = old.records.get(r.album);
                if (prev && prev.rating !== r.rating)
                    throw Error('同快照评分冲突');
                if (!prev)
                    old.records.set(r.album, cleanRecord(r));
            }
        }
    }
    // Only known fields from the count-evidence contract, no arbitrary pack metadata.
    const merged = { format: 'blindspot-count-evidence-v1', kind: first.kind, account: first.account, scope: first.scope, snapshot: first.snapshot, observedAt: first.observedAt, rosterComplete: first.rosterComplete === true, selfComplete: first.selfComplete === true, excludeIds: [...(first.excludeIds || [])], users: [...users].map(([id, u]) => ({ id, profile: u.profile, records: [...u.records.values()] })) };
    if (parts.every(r => Array.isArray(r.excludeIds) && r.self === first.self) && first.selfEvidence && parts.every(r => JSON.stringify(r.selfEvidence) === JSON.stringify(first.selfEvidence))) {
        const s = first.selfEvidence;
        if (['kind', 'userId', 'account', 'scope', 'snapshot', 'observedAt'].every(k => typeof s[k] === 'string') && typeof first.self === 'string' && typeof s.complete === 'boolean' && Array.isArray(s.statuses) && s.statuses.every(x => typeof x === 'string') && Array.isArray(s.excludeIds) && s.excludeIds.every(x => typeof x === 'string')) {
            merged.self = first.self;
            merged.selfEvidence = { kind: s.kind, userId: s.userId, account: s.account, scope: s.scope, snapshot: s.snapshot, observedAt: s.observedAt, complete: s.complete, statuses: Array.isArray(s.statuses) ? [...s.statuses] : [], excludeIds: Array.isArray(s.excludeIds) ? [...s.excludeIds] : [] };
        }
    }
    else if (parts.some(r => !Array.isArray(r.excludeIds)))
        delete merged.excludeIds;
    profilePrefix(merged);
    const uniqueRecords = merged.users.reduce((n, u) => n + u.records.length, 0);
    return { merged, inputRecords, uniqueRecords, reusedRecords: inputRecords - uniqueRecords, note: '仅合并获授权的同快照数据；不证明数据来源或当前新鲜度。' };
}
