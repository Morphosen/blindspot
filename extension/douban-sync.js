import { EvidenceBudget } from './resource-policy.js';
import { validate } from './schema.js';
import { shuffle } from './core.js';
import {
    detectDoubanGate,
    parseContactsHtml,
    parseCollectionPageHtml,
    parseDoubanSessionId,
    parsePeopleId,
    parseSelfFromHtml,
} from './douban-parser.js';

const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (ms <= 0)
        return resolve();
    if (signal?.aborted)
        return reject(Error('同步已取消'));
    const t = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
    }, ms);
    const onAbort = () => {
        clearTimeout(t);
        reject(Error('同步已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
});

export const DEFAULT_DELAY_MS = 850;
export const MIN_DELAY_MS = 650;
export const DEFAULT_RECENT_PAGES = 10;
export const MIN_CUSTOM_USERS = 1;
export const MAX_CUSTOM_USERS = 30;
export const unifiedDoubanAccount = selfId => `douban-${selfId}`;
export const customDoubanAccount = selfId => `douban:custom:${selfId}`;
export const recentDoubanAccount = selfId => `douban:recent:${selfId}`;

export function parseCustomDoubanUser(value) {
    const text = String(value ?? '').trim();
    const profile = text.match(/^(?:https?:\/\/(?:www|music)\.douban\.com)?\/people\/([A-Za-z0-9][A-Za-z0-9._-]{0,199})(?:[/?#]|$)/i);
    const id = profile?.[1] ?? text;
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id) ? id : '';
}

function explicitUsers(selectedUsers) {
    if (selectedUsers == null)
        return null;
    if (!Array.isArray(selectedUsers) || selectedUsers.length < MIN_CUSTOM_USERS || selectedUsers.length > MAX_CUSTOM_USERS)
        throw Error(`请选择 ${MIN_CUSTOM_USERS}–${MAX_CUSTOM_USERS} 位豆瓣用户。`);
    const users = new Map();
    for (const user of selectedUsers) {
        const id = parseCustomDoubanUser(user?.id);
        if (!id || users.has(id))
            throw Error('自选用户里有无效或重复的豆瓣 ID。');
        const name = typeof user.name === 'string' ? user.name.trim().slice(0, 500) : '';
        users.set(id, { id, name: name || id, groups: [] });
    }
    return [...users.values()];
}

const routeOf = url => {
    const { host, pathname } = new URL(url);
    return host + pathname.replace(/\/people\/[^/]+/i, '/people/{id}');
};

const normalizedPath = url => decodeURIComponent(new URL(url).pathname).replace(/\/+$/, '');

function responseFailure(res, url, key, gate) {
    const error = Error(gate
        ? `豆瓣访问中止（HTTP ${res.status}）：${gate.reason?.startsWith('https://') ? routeOf(gate.reason) : gate.reason}`
        : `豆瓣返回 HTTP ${res.status}`);
    const after = res.headers?.get?.('Retry-After');
    const now = Date.now();
    const hinted = after ? (/^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after)) : 0;
    const retryAt = Number.isFinite(hinted) && hinted > now ? hinted : res.status === 429 ? now + 60000 : null;
    error.response = {
        stage: key.split(':')[0], status: res.status, kind: gate?.kind ?? 'http-error',
        request: routeOf(url), response: routeOf(res.url || url), start: new URL(url).searchParams.get('start'),
        retryAt,
    };
    return error;
}

/** Synchronize logged-in Douban contacts and music collections through EvidenceBudget & persistent cursors. */
export async function syncDoubanCircle(options = {}, deps = {}) {
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function')
        throw Error('当前环境不支持网络请求');
    if (!deps.fetch && !globalThis.chrome?.runtime?.id)
        throw Error('自动同步仅可在已加载的 Chrome / Edge 扩展中使用；普通网页因浏览器跨站限制无法携带豆瓣登录态。');
    if (options.authorized !== true)
        throw Error('请先确认仅用于个人授权的本地分析');
    if (!deps.fetch && typeof globalThis.chrome?.permissions?.contains === 'function') {
        const origins = ['https://www.douban.com/*', 'https://music.douban.com/*', 'https://*.doubanio.com/*'];
        const granted = await globalThis.chrome.permissions.contains({ origins }).catch(() => true);
        if (!granted) {
            const ok = await globalThis.chrome.permissions.request({ origins }).catch(() => false);
            if (!ok)
                throw Error('扩展尚未获得豆瓣及封面 CDN 访问权限；请在扩展管理页点「重新加载」或允许访问。');
        }
    }

    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const budgetLimit = Number.isSafeInteger(options.budgetLimit) && options.budgetLimit >= 1 ? options.budgetLimit : 400;
    onProgress({ stage: 'self', message: '正在检查同步状态与冷却窗口…', used: 0, limit: budgetLimit });
    await deps.state?.checkCooldown?.();

    const requestedAccount = String(options.account || '').trim();
    if (requestedAccount.length > 200)
        throw Error('工作区名称无效');

    const contactLimit = Number.isSafeInteger(options.contactLimit) && options.contactLimit >= 0 ? options.contactLimit : 10;
    const maxPagesPerStatus = Number.isSafeInteger(options.maxPagesPerStatus) && options.maxPagesPerStatus >= 0 ? options.maxPagesPerStatus : DEFAULT_RECENT_PAGES;
    const requestedDelay = Number.isFinite(options.delayMs) && options.delayMs >= 0 ? options.delayMs : DEFAULT_DELAY_MS;
    const delayMs = deps.fetch ? requestedDelay : Math.max(MIN_DELAY_MS, requestedDelay);
    const pageMode = options.pageMode === 'list' ? 'list' : 'grid';
    const selfFull = options.selfFull !== false;
    const selfPageMode = options.selfPageMode === 'grid' ? 'grid' : 'list';
    const syncMode = ['smart', 'incremental', 'full-refresh'].includes(options.syncMode) ? options.syncMode : 'smart';
    const sortOrder = ['rating-5', 'rating-4'].includes(options.sortOrder) ? options.sortOrder : 'time';
    const sampleSize = Number.isSafeInteger(options.sampleSize) && options.sampleSize > 0 ? options.sampleSize : 0;
    const sampleSeed = Number.isSafeInteger(options.sampleSeed) ? options.sampleSeed : 42;
    const refreshRoster = options.refreshRoster === true;
    const includeSelfWishDo = options.includeSelfWishDo === true;
    const fullRoster = options.fullRoster === true;
    const isolatedRecent = options.isolatedRecent === true;
    const isolatedCustom = options.isolatedCustom === true;
    const useUnified = options.unified === true;
    const selectedUsers = explicitUsers(options.selectedUsers);
    const signal = options.signal;

    let checkpoint = null;
    const budget = new EvidenceBudget({ limit: budgetLimit });
    let requestIndex = 0;
    let reusedPages = 0;
    let reusedUsers = 0;
    let task;

    async function guardedGet(key, url) {
        if (signal?.aborted)
            throw Error('同步已取消');
        if (budget.used >= budget.limit)
            throw Error(`已达到本次最大请求数上限（${budget.limit} 次），并非豆瓣风控；已保存当前进度，可点「继续上次同步」接着读取。`);
        if (requestIndex > 0 && delayMs > 0)
            await sleep(delayMs, signal);
        requestIndex++;
        return budget.read(
            key,
            async () => {
                const useTimeout = !deps.fetch && typeof AbortSignal?.timeout === 'function' && typeof AbortSignal?.any === 'function';
                const timeoutSignal = useTimeout ? AbortSignal.timeout(25000) : null;
                const reqSignal = timeoutSignal ? (signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal) : signal;
                let res;
                try {
                    res = await fetchImpl(url, { credentials: 'include', cache: 'no-store', signal: reqSignal });
                }
                catch (err) {
                    if (timeoutSignal?.aborted && !signal?.aborted)
                        throw Error('请求豆瓣超时（25 秒未响应），已暂停并保存当前进度，可点「继续上次同步」重试。');
                    if (err?.name === 'AbortError')
                        throw err;
                    throw Error(`请求失败（${err?.message || '网络/CSP 拦截'}）：请确认已在扩展管理页点「重新加载」、已在当前浏览器登录 douban.com，且未跳转到登录/安全验证页`);
                }
                const html = await res.text();
                const gate = detectDoubanGate(html, res.url || url, res.status);
                if (gate.blocked || res.status < 200 || res.status >= 300) {
                    const err = responseFailure(res, url, key, gate.blocked ? gate : null);
                    await deps.state?.recordCooldown?.(err.response.retryAt, err.message);
                    if (task) {
                        await deps.state?.pause?.(task, err.response.retryAt, err.message);
                        err._pauseRecorded = true;
                    }
                    throw err;
                }
                return { status: res.status, url: res.url || url, html, fetchedAt: new Date().toISOString() };
            },
            {
                authorized: true,
                persist: async cp => {
                    checkpoint = cp;
                    await deps.state?.saveBudget?.(cp);
                },
                validate: v => typeof v?.html === 'string',
            }
        );
    }

    async function parsedPage(key, url, parse, allowTaskCache) {
        if (signal?.aborted)
            throw Error('同步已暂停');
        if (task && allowTaskCache) {
            const saved = await deps.state?.read?.(task, key);
            if (saved !== undefined) {
                reusedPages++;
                if (saved && typeof saved === 'object' && 'parsed' in saved)
                    return saved;
                return { parsed: saved, fetchedAt: task.startedAt ? new Date(task.startedAt).toISOString() : new Date().toISOString() };
            }
        }
        const raw = await guardedGet(key, url);
        const parsed = await parse(raw);
        const fetchedAt = raw.fetchedAt || new Date().toISOString();
        return { parsed, fetchedAt };
    }

    async function resolveSession(key) {
        const mine = await guardedGet(key, 'https://www.douban.com/mine/');
        const resolved = parseSelfFromHtml(mine.html, mine.url);
        if (!resolved.id)
            throw Error('无法确认当前登录的豆瓣账号，请在同一浏览器登录后重试。');
        return resolved;
    }

    function assertSession(id, expected) {
        if (id !== expected) {
            const err = Error(`当前豆瓣登录账号是 ${id}，本次同步账号是 ${expected}。请切换豆瓣账号后重试。`);
            err.code = 'douban-account-mismatch';
            throw err;
        }
    }

    const expectedSelfId = parsePeopleId(options.selfId || '');
    onProgress({ stage: 'self', message: '正在识别当前豆瓣登录账号…', used: budget.used, limit: budget.limit });
    const { id: selfId, name: selfName } = await resolveSession('self:mine');
    if (expectedSelfId)
        assertSession(selfId, expectedSelfId);
    if (selectedUsers?.some(user => user.id === selfId))
        throw Error('自选用户里请移除你自己的账号。');
    const scope = selectedUsers ? 'custom' : contactLimit > 0 ? 'recent' : 'all';
    const needFullRoster = !selectedUsers && (scope === 'all' || fullRoster);
    const namedAccount = requestedAccount && requestedAccount !== 'auto' ? requestedAccount : '';
    const account = useUnified
        ? (namedAccount || unifiedDoubanAccount(selfId))
        : selectedUsers
            ? (namedAccount || customDoubanAccount(selfId))
            : (namedAccount || (scope === 'recent' && isolatedRecent ? recentDoubanAccount(selfId) : unifiedDoubanAccount(selfId)));

    if (!useUnified && !isolatedCustom && selectedUsers && namedAccount && namedAccount !== customDoubanAccount(selfId))
        throw Error('自选圈使用独立工作区。');
    if (!selectedUsers && account.startsWith('douban:custom:'))
        throw Error('自选圈使用独立工作区。');
    if (account.startsWith('douban:recent:') && (!(scope === 'recent' && isolatedRecent) || (namedAccount && namedAccount !== account)))
        throw Error('最近关注圈使用独立工作区。');

    const workspaceKey = JSON.stringify(['real', account]);
    const isIsolatedCustom = account.startsWith('douban:custom:');

    task = await deps.state?.start({
        account, selfId, resumeId: options.resumeId,
        settings: {
            contactLimit, maxPagesPerStatus, budgetLimit, delayMs, pageMode, includeSelfWishDo,
            selfFull, selfPageMode, syncMode, unified: useUnified,
            sampleSize, sampleSeed, sortOrder,
            fullRoster: needFullRoster, isolatedRecent: Boolean(scope === 'recent' && isolatedRecent && !useUnified),
            ...(selectedUsers ? { selectedUsers: selectedUsers.map(({ id, name }) => ({ id, name })) } : {}),
        },
    });
    if (options.resumeId && !task)
        throw Error('没有找到可继续的同步进度。');

    const contactsById = new Map(selectedUsers?.map(user => [user.id, user]));
    let contactStart = 0;
    let rosterTotal = selectedUsers?.length ?? null;
    let reachedEnd = Boolean(selectedUsers);
    let partialRosterByLimit = false;
    let rosterIssue = null;
    let contactsAborted = null;
    let needsSessionCheck = false;
    let reusedRoster = false;
    const uncheckedPages = new Map();
    const selfContactsPath = `/people/${encodeURIComponent(selfId)}/contacts`;

    const cachedRoster = needFullRoster && !refreshRoster && !options.resumeId && syncMode !== 'full-refresh'
        ? await deps.state?.readRoster?.(workspaceKey)
        : null;
    if (cachedRoster?.selfId === selfId && cachedRoster.contacts?.length) {
        for (const u of cachedRoster.contacts)
            contactsById.set(u.id, u);
        rosterTotal = cachedRoster.rosterTotal ?? cachedRoster.contacts.length;
        reachedEnd = true;
        reusedRoster = true;
        onProgress({
            stage: 'contacts',
            message: `已复用本机缓存名册 ${contactsById.size} 位友邻…`,
            used: budget.used,
            limit: budget.limit,
            completedUsers: contactsById.size,
            totalUsers: contactsById.size,
        });
    }
    else {
        // Only scan as many roster pages as needed unless full-roster coverage is requested.
        onProgress({
            stage: 'contacts',
            message: selectedUsers
                ? `准备同步已选的 ${selectedUsers.length} 位用户…`
                : !needFullRoster
                    ? `正在读取最近关注的前 ${contactLimit} 位友邻（约 ${Math.max(1, Math.ceil(contactLimit / 20))} 页）…`
                    : `正在获取 ${selfName} 的关注友邻…`,
            used: budget.used,
            limit: budget.limit,
            completedUsers: 0,
            totalUsers: selectedUsers ? selectedUsers.length : needFullRoster ? 0 : contactLimit,
        });
    }

    try {
        while (!selectedUsers && !reusedRoster) {
            const url = `https://www.douban.com/contacts/list?tag=0&start=${contactStart}`;
            const key = `contacts:${contactStart}`;
            const envelope = await parsedPage(key, url, page => {
                const responseUrl = new URL(page.url);
                const pageStart = responseUrl.searchParams.get('start');
                const tag = responseUrl.searchParams.get('tag');
                if (responseUrl.origin !== 'https://www.douban.com'
                    || !['/contacts/list', selfContactsPath].includes(responseUrl.pathname.replace(/\/$/, ''))
                    || (pageStart ?? '0') !== String(contactStart) || (tag != null && tag !== '0'))
                    throw Error('豆瓣关注请求返回了其他页面或页码。');
                const ownerId = parseDoubanSessionId(page.html);
                if (ownerId)
                    assertSession(ownerId, selfId);
                return { ...parseContactsHtml(page.html, { selfId }), ownerId };
            }, Boolean(options.resumeId));
            const parsed = envelope.parsed;
            if (!parsed.recognized)
                throw Error('没有识别到豆瓣关注列表，请检查当前账号的关注页。');
            if (!parsed.ownerId && !parsed.sessionVerified)
                needsSessionCheck = true;
            if (task && !parsed.unreadable && !parsed.nextInvalid) {
                if (parsed.ownerId || parsed.sessionVerified)
                    await deps.state.save(task, key, envelope);
                else
                    uncheckedPages.set(key, envelope);
            }
            if (parsed.total !== null) {
                if (rosterTotal !== null && rosterTotal !== parsed.total)
                    rosterIssue ??= '不同关注页显示的总人数不一致。';
                rosterTotal = parsed.total;
            }
            if (parsed.unreadable)
                rosterIssue ??= `有 ${parsed.unreadable} 条关注卡片无法核对。`;
            const previousCount = contactsById.size;
            for (const user of parsed.users) {
                if (contactsById.has(user.id))
                    rosterIssue ??= '关注分页重复出现同一账号。';
                else
                    contactsById.set(user.id, user);
            }
            if (needFullRoster) {
                const count = rosterTotal === null ? contactsById.size : `${contactsById.size} / ${rosterTotal}`;
                onProgress({ stage: 'contacts', message: `已获取关注友邻 ${count} 人…`, used: budget.used, limit: budget.limit, completedUsers: contactsById.size, totalUsers: rosterTotal ?? 0 });
            }
            else {
                const shown = Math.min(contactsById.size, contactLimit);
                onProgress({ stage: 'contacts', message: `已获取最近关注 ${shown} / ${contactLimit} 位友邻…`, used: budget.used, limit: budget.limit, completedUsers: shown, totalUsers: contactLimit });
            }
            if (parsed.nextInvalid) {
                rosterIssue ??= '豆瓣关注页有下一页，但未能读取页码。';
                break;
            }
            if (parsed.nextStart === null) {
                reachedEnd = parsed.terminal || (rosterTotal !== null && contactsById.size === rosterTotal);
                break;
            }
            if (!needFullRoster && contactsById.size >= contactLimit) {
                partialRosterByLimit = true;
                break;
            }
            if (parsed.nextStart <= contactStart || contactsById.size === previousCount) {
                rosterIssue ??= '豆瓣关注分页没有前进。';
                break;
            }
            contactStart = parsed.nextStart;
        }
    }
    catch (err) {
        if (err.code === 'douban-account-mismatch' || !contactsById.size)
            throw err;
        contactsAborted = err;
        if (task && !err._pauseRecorded)
            await deps.state?.pause?.(task, err.response?.retryAt ?? null, err.message || String(err));
    }

    if (needsSessionCheck) {
        if (contactsAborted)
            throw Error(`未能复核关注名册的登录账号：${contactsAborted.message}`, { cause: contactsAborted });
        const confirmed = await resolveSession('self:roster-check');
        assertSession(confirmed.id, selfId);
        for (const [key, envelope] of uncheckedPages)
            await deps.state.save(task, key, { ...envelope, parsed: { ...envelope.parsed, sessionVerified: true } });
    }
    const allContacts = [...contactsById.values()];
    const contacts = partialRosterByLimit ? allContacts.slice(0, contactLimit) : allContacts;
    // BS-025: keep rosterIssue visible even when partialRosterByLimit truncated early.
    const rosterIssueMessage = partialRosterByLimit
        ? (contactsAborted?.message ?? rosterIssue ?? null)
        : (contactsAborted?.message ?? rosterIssue
            ?? (rosterTotal !== null && allContacts.length !== rosterTotal ? `豆瓣显示关注 ${rosterTotal} 人，读取到 ${allContacts.length} 人。` : null)
            ?? (!reachedEnd ? '关注页没有提供可核对的总人数或末页标记。' : null)
            ?? (!allContacts.length && rosterTotal !== 0 ? '关注列表没有可核对的账号。' : null));
    const rosterComplete = reusedRoster
        || !partialRosterByLimit && !selectedUsers && rosterIssueMessage === null
        || (Boolean(selectedUsers) && isIsolatedCustom);
    if (!contacts.length && !rosterComplete && !selectedUsers)
        throw Error(rosterIssueMessage || '关注列表没有可核对的账号。');
    if (needFullRoster && rosterComplete && !reusedRoster && !selectedUsers && contacts.length)
        await deps.state?.saveRoster?.(workspaceKey, { selfId, contacts, rosterTotal });

    const syncStartedAt = new Date().toISOString();
    let latestObservedMs = Date.parse(syncStartedAt);
    const noteTimestamp = iso => {
        const ms = Date.parse(iso);
        if (Number.isFinite(ms) && ms > latestObservedMs)
            latestObservedMs = ms;
    };

    const userMap = new Map();
    const albumMap = new Map();
    const collectionMap = new Map();
    const conflictRecords = [];

    userMap.set(selfId, { id: selfId, name: selfName, group: '', groups: [], coverage: {} });
    for (const c of contacts) {
        const externalCustom = Boolean(selectedUsers && !isIsolatedCustom);
        userMap.set(c.id, {
            id: c.id,
            name: c.name,
            group: c.groups[0] || '',
            groups: c.groups,
            coverage: {},
            ...(externalCustom ? { rosterMember: false } : {}),
        });
    }

    let selectedFriends = scope === 'recent' ? contacts.slice(0, contactLimit) : contacts;
    if (scope === 'all' && sampleSize > 0 && contacts.length > 0) {
        const pickedIds = shuffle(contacts.map(c => c.id).sort(), sampleSeed).slice(0, Math.min(sampleSize, contacts.length));
        selectedFriends = pickedIds.map(id => contactsById.get(id)).filter(Boolean);
    }

    const targets = [
        { user: userMap.get(selfId), isSelf: true, statuses: includeSelfWishDo ? ['collect', 'wish', 'do'] : ['collect'] },
        ...selectedFriends.map(c => ({ user: userMap.get(c.id), isSelf: false, statuses: ['collect'] })),
    ];

    let haltReason = contactsAborted ? contactsAborted.message : null;
    let failure = contactsAborted?.response ?? null;
    let completedUsers = 0;

    outer: for (let ti = 0; !contactsAborted && ti < targets.length; ti++) {
        const { user, isSelf, statuses } = targets[ti];
        const effectiveMode = isSelf ? selfPageMode : pageMode;
        const effectiveSort = isSelf || sortOrder === 'time' ? 'time' : 'rating';
        const minStar = !isSelf && sortOrder === 'rating-5' ? 5 : !isSelf && sortOrder === 'rating-4' ? 4 : null;
        const pageSize = effectiveMode === 'list' ? 30 : 15;
        const effectiveMaxPages = isSelf && selfFull ? 0 : (minStar != null ? 0 : maxPagesPerStatus);
        const targetItems = effectiveMaxPages > 0 ? effectiveMaxPages * pageSize : Infinity;
        let statusConflict = false;

        for (const status of statuses) {
            const statusKey = `music:${user.id}:${status}`;
            const statusDone = Boolean(task && options.resumeId && await deps.state?.read?.(task, `done:${statusKey}`));
            const allowTaskCache = Boolean(task && options.resumeId);
            const hasTaskPage0 = allowTaskCache && (await deps.state?.read?.(task, `${statusKey}:0`)) !== undefined;
            const existingCursor = syncMode !== 'full-refresh' && !statusDone && !hasTaskPage0
                ? await deps.state?.readCursor?.(workspaceKey, user.id, status)
                : null;

            const cursorSort = existingCursor?.sortMode || 'time';
            // 1) Smart zero-request reuse when cursor already covers full history or target depth/star tier.
            const cursorSatisfiesFriend = existingCursor && !isSelf && (
                existingCursor.reachedEnd
                || (effectiveSort === 'time' && cursorSort === 'time' && effectiveMaxPages > 0 && existingCursor.nextStart >= targetItems)
                || (effectiveSort === 'rating' && cursorSort === 'rating' && (existingCursor.minStar ?? 9) <= minStar)
            );
            if (syncMode === 'smart' && cursorSatisfiesFriend) {
                reusedUsers++;
                onProgress({
                    stage: 'collections',
                    message: `[${ti + 1}/${targets.length}] ${user.name} (${status}) 复用本机已抓进度…`,
                    used: budget.used,
                    limit: budget.limit,
                    completedUsers,
                    totalUsers: targets.length,
                });
                continue;
            }

            let strategy = 'fresh';
            let start = 0;
            let anchorBackoffChecked = false;
            let anchorMatched = false;
            let anchorDrifted = false;
            let splicedFromCursor = false;
            let spliceBaseOffset = 0;
            let anchorIds = null;

            if (existingCursor && !statusDone && !hasTaskPage0 && effectiveSort === 'time' && cursorSort === 'time') {
                if (syncMode === 'incremental' && existingCursor.headIds?.length) {
                    strategy = 'head-refresh';
                    anchorIds = new Set(existingCursor.headIds);
                    splicedFromCursor = true;
                }
                else if (syncMode === 'smart' && isSelf && existingCursor.reachedEnd && existingCursor.headIds?.length) {
                    strategy = 'self-head-refresh';
                    anchorIds = new Set(existingCursor.headIds);
                    splicedFromCursor = true;
                }
                else if (syncMode === 'smart' && !existingCursor.reachedEnd && existingCursor.nextStart > 0 && existingCursor.tailIds?.length && (effectiveMaxPages === 0 || existingCursor.nextStart < targetItems)) {
                    strategy = 'tail-extend';
                    anchorIds = new Set(existingCursor.tailIds);
                    start = Math.max(0, existingCursor.nextStart - pageSize);
                    spliceBaseOffset = start;
                    splicedFromCursor = true;
                }
            }

            let pagesFetched = 0;
            let gotAnyPage = false;
            let expectedTotal = null;
            let totalUnreadable = 0;
            let headIds = existingCursor?.headIds ? [...existingCursor.headIds] : [];
            let headFetchedAt = existingCursor?.headFetchedAt || null;
            let tailIds = existingCursor?.tailIds ? [...existingCursor.tailIds] : [];
            let tailFetchedAt = existingCursor?.tailFetchedAt || null;
            const userStatusRecords = [];
            const seenItems = new Set();

            try {
                while (true) {
                    if (strategy !== 'head-refresh' && strategy !== 'self-head-refresh' && effectiveMaxPages > 0 && (spliceBaseOffset + pagesFetched * pageSize) >= targetItems) {
                        user.coverage[status] = 'partial';
                        break;
                    }
                    const url = `https://music.douban.com/people/${encodeURIComponent(user.id)}/${status}?start=${start}&sort=${effectiveSort}&mode=${effectiveMode}`;
                    onProgress({
                        stage: 'collections',
                        message: `[${ti + 1}/${targets.length}] ${user.name} (${status}${minStar != null ? ` · ${minStar}★+` : ''}) 第 ${Math.floor(start / pageSize) + 1} 页…`,
                        used: budget.used,
                        limit: budget.limit,
                        completedUsers,
                        totalUsers: targets.length,
                    });
                    const key = `${statusKey}:${start}`;
                    const envelope = await parsedPage(key, url, res => {
                        // BS-003: validate target origin, path (/people/{id}/{status}), start, sort, mode, and session owner.
                        const responseUrl = new URL(res.url || url);
                        const expectedPath = `/people/${user.id}/${status}`.toLowerCase();
                        const respPath = normalizedPath(responseUrl.toString()).toLowerCase();
                        const respStart = responseUrl.searchParams.get('start');
                        const respMode = responseUrl.searchParams.get('mode');
                        const respSort = responseUrl.searchParams.get('sort');
                        if (responseUrl.origin !== 'https://music.douban.com'
                            || respPath !== expectedPath
                            || (respStart != null && respStart !== String(start))
                            || (respMode != null && respMode !== effectiveMode)
                            || (respSort != null && respSort !== effectiveSort))
                            throw Error(`豆瓣收藏响应与请求目标不匹配（${respPath}）`);
                        const ownerId = parseDoubanSessionId(res.html);
                        if (ownerId)
                            assertSession(ownerId, selfId);
                        return parseCollectionPageHtml(res.html, status);
                    }, allowTaskCache);

                    const parsed = envelope.parsed;
                    const pageFetchedAt = envelope.fetchedAt || syncStartedAt;
                    noteTimestamp(pageFetchedAt);

                    if (!parsed.recognized)
                        throw Error(`未能识别 ${user.name} (${status}) 的豆瓣音乐页面结构`);

                    if (task && (!allowTaskCache || !statusDone))
                        await deps.state?.save?.(task, key, envelope);

                    gotAnyPage = true;
                    pagesFetched++;
                    totalUnreadable += parsed.unreadable || 0;
                    if (parsed.total !== null)
                        expectedTotal = expectedTotal == null ? parsed.total : Math.max(expectedTotal, parsed.total);
                    if (user.name === user.id && parsed.ownerName)
                        user.name = parsed.ownerName;

                    // Verify anchor on tail-extend first page, backing up once if items were deleted above it.
                    if (strategy === 'tail-extend' && !anchorMatched) {
                        const hit = parsed.items.some(item => anchorIds.has(item.id));
                        if (hit) {
                            anchorMatched = true;
                        }
                        else if (!anchorBackoffChecked && parsed.total != null && existingCursor.expectedTotal != null && parsed.total < existingCursor.expectedTotal && start > 0) {
                            anchorBackoffChecked = true;
                            const deleted = existingCursor.expectedTotal - parsed.total;
                            const shift = Math.min(3 * pageSize, Math.max(pageSize, Math.ceil(deleted / pageSize) * pageSize));
                            start = Math.max(0, start - shift);
                            spliceBaseOffset = start;
                            continue;
                        }
                        else if (parsed.total != null && existingCursor.expectedTotal != null && parsed.total > existingCursor.expectedTotal) {
                            anchorDrifted = true;
                        }
                        else if (parsed.items.length > 0) {
                            anchorDrifted = true;
                        }
                    }

                    // If self's total shrank since last full snapshot, deletions occurred -> switch to full scan cleanly.
                    if (strategy === 'self-head-refresh' && parsed.total != null && existingCursor.expectedTotal != null && parsed.total < existingCursor.expectedTotal) {
                        strategy = 'fresh';
                        splicedFromCursor = false;
                    }

                    if (start === 0 && parsed.items.length) {
                        headIds = parsed.items.slice(0, 5).map(i => i.id);
                        headFetchedAt = pageFetchedAt;
                    }
                    if (parsed.items.length) {
                        tailIds = parsed.items.slice(-5).map(i => i.id);
                        tailFetchedAt = pageFetchedAt;
                    }

                    const pageMaxMarkDay = new Date(Date.parse(pageFetchedAt) + 86400000).toISOString().slice(0, 10);
                    let hitHeadAnchor = false;
                    let hitRatingCutoff = false;
                    for (const item of parsed.items) {
                        if ((strategy === 'head-refresh' || strategy === 'self-head-refresh') && anchorIds?.has(item.id))
                            hitHeadAnchor = true;
                        if (minStar != null && (item.rating == null || item.rating < minStar))
                            hitRatingCutoff = true;
                        seenItems.add(item.id);
                        const existingAlbum = albumMap.get(item.id);
                        if (!existingAlbum) {
                            albumMap.set(item.id, {
                                id: item.id,
                                title: item.title || item.id,
                                artist: item.artist || '',
                                year: item.year ?? null,
                                releaseDate: item.releaseDate ?? null,
                                genre: item.genre || '',
                                type: item.type || '',
                                globalCount: null,
                                cover: item.cover || null,
                            });
                        }
                        else {
                            if (!existingAlbum.cover && item.cover) existingAlbum.cover = item.cover;
                            if (!existingAlbum.artist && item.artist) existingAlbum.artist = item.artist;
                            if (existingAlbum.year == null && item.year != null) existingAlbum.year = item.year;
                            if (!existingAlbum.releaseDate && item.releaseDate) existingAlbum.releaseDate = item.releaseDate;
                            if (!existingAlbum.genre && item.genre) existingAlbum.genre = item.genre;
                            if (!existingAlbum.type && item.type) existingAlbum.type = item.type;
                        }
                        const markedOn = item.markedOn && item.markedOn <= pageMaxMarkDay ? item.markedOn : null;
                        userStatusRecords.push({
                            user: user.id,
                            album: item.id,
                            status,
                            rating: status === 'collect' ? item.rating : null,
                            markedOn,
                            at: pageFetchedAt,
                        });
                    }

                    // Persist live user cursor per page (not overwriting tail progress during head-refresh or high-star partial scan).
                    const nextOffset = parsed.nextStart ?? (start + parsed.items.length);
                    if (deps.state?.saveCursor) {
                        const isHeadOnly = strategy === 'head-refresh' || strategy === 'self-head-refresh';
                        const cursorReachedEnd = Boolean(parsed.nextStart == null && !parsed.nextInvalid && parsed.recognized && !hitRatingCutoff);
                        if (!(effectiveSort === 'rating' && cursorSort === 'time' && (existingCursor?.nextStart || 0) > 0)) {
                            await deps.state.saveCursor({
                                workspace: workspaceKey,
                                userId: user.id,
                                status,
                                pageMode: isHeadOnly ? (existingCursor.pageMode || effectiveMode) : effectiveMode,
                                sortMode: isHeadOnly ? (existingCursor.sortMode || 'time') : effectiveSort,
                                ...(minStar != null && !isHeadOnly ? { minStar } : {}),
                                nextStart: isHeadOnly ? existingCursor.nextStart : Math.max(cursorSort === effectiveSort ? (existingCursor?.nextStart || 0) : 0, nextOffset),
                                itemCount: isHeadOnly ? existingCursor.itemCount : (spliceBaseOffset + seenItems.size),
                                expectedTotal: expectedTotal ?? existingCursor?.expectedTotal ?? null,
                                reachedEnd: isHeadOnly ? Boolean(existingCursor.reachedEnd) : cursorReachedEnd,
                                headIds: isHeadOnly || effectiveSort === 'time' ? (headIds.length ? headIds : (existingCursor?.headIds || [])) : [],
                                tailIds: isHeadOnly ? (existingCursor?.tailIds || []) : tailIds,
                                headFetchedAt: headFetchedAt || existingCursor?.headFetchedAt || pageFetchedAt,
                                tailFetchedAt: isHeadOnly ? (existingCursor?.tailFetchedAt || pageFetchedAt) : pageFetchedAt,
                                lastSyncedAt: pageFetchedAt,
                            });
                        }
                    }

                    if ((strategy === 'self-head-refresh' || strategy === 'head-refresh') && hitHeadAnchor) {
                        if (strategy === 'self-head-refresh' && !parsed.nextInvalid && totalUnreadable === 0) {
                            user.coverage[status] = 'complete';
                            user.appendMerge = true;
                        }
                        else {
                            user.coverage[status] = 'partial';
                        }
                        break;
                    }

                    if (hitRatingCutoff && parsed.nextStart != null) {
                        user.coverage[status] = 'partial';
                        break;
                    }

                    if (parsed.nextInvalid) {
                        user.coverage[status] = 'partial';
                        break;
                    }
                    if (parsed.nextStart == null || !parsed.items.length || parsed.nextStart <= start) {
                        const effectiveCount = spliceBaseOffset + seenItems.size;
                        let complete = parsed.nextStart == null && parsed.recognized && totalUnreadable === 0 && !anchorDrifted;
                        if (complete) {
                            if (expectedTotal === 0) {
                                complete = effectiveCount === 0;
                            }
                            else if (expectedTotal != null && expectedTotal > 0) {
                                const ghostGap = expectedTotal - effectiveCount;
                                const maxAllowedGhost = Math.max(5, Math.ceil(expectedTotal * 0.03));
                                complete = (parsed.terminal || pagesFetched === 1 || effectiveCount >= expectedTotal || splicedFromCursor)
                                    && effectiveCount > 0
                                    && ghostGap <= maxAllowedGhost;
                            }
                            else {
                                complete = Boolean(parsed.terminal && effectiveCount > 0);
                            }
                        }
                        user.coverage[status] = complete ? 'complete' : 'partial';
                        if (splicedFromCursor || effectiveSort === 'rating')
                            user.appendMerge = complete || Boolean(splicedFromCursor);
                        if (complete && deps.state?.saveCursor && strategy !== 'head-refresh' && strategy !== 'self-head-refresh') {
                            await deps.state.saveCursor({
                                workspace: workspaceKey,
                                userId: user.id,
                                status,
                                pageMode: effectiveMode,
                                sortMode: effectiveSort,
                                nextStart: spliceBaseOffset + seenItems.size,
                                itemCount: spliceBaseOffset + seenItems.size,
                                expectedTotal,
                                reachedEnd: true,
                                headIds,
                                tailIds,
                                headFetchedAt: headFetchedAt || pageFetchedAt,
                                tailFetchedAt: pageFetchedAt,
                                lastSyncedAt: pageFetchedAt,
                            });
                        }
                        break;
                    }
                    start = parsed.nextStart;
                }

                for (const rec of userStatusRecords) {
                    const colKey = JSON.stringify([rec.user, rec.album]);
                    const prev = collectionMap.get(colKey);
                    if (prev && prev.status !== rec.status) {
                        statusConflict = true;
                        conflictRecords.push({ user: rec.user, album: rec.album, statuses: [prev.status, rec.status] });
                        user.coverage[prev.status] = 'partial';
                        user.coverage[rec.status] = 'partial';
                        continue;
                    }
                    collectionMap.set(colKey, rec);
                }
                if (statusConflict)
                    user.coverage[status] = 'partial';
                if (task && !statusDone)
                    await deps.state?.save?.(task, `done:${statusKey}`, true);
            }
            catch (err) {
                if (err.code === 'douban-account-mismatch')
                    throw err;
                if (gotAnyPage && userStatusRecords.length) {
                    user.coverage[status] = 'partial';
                    for (const rec of userStatusRecords) {
                        const colKey = JSON.stringify([rec.user, rec.album]);
                        const prev = collectionMap.get(colKey);
                        if (prev && prev.status !== rec.status) {
                            statusConflict = true;
                            user.coverage[prev.status] = 'partial';
                            user.coverage[status] = 'partial';
                            continue;
                        }
                        collectionMap.set(colKey, rec);
                    }
                }
                else if (!gotAnyPage) {
                    user.coverage[status] = 'failed';
                }
                else {
                    user.coverage[status] = 'partial';
                }
                haltReason = err.message || String(err);
                failure ??= err.response ?? null;
                if (task && !err._pauseRecorded)
                    await deps.state?.pause?.(task, failure?.retryAt ?? null, haltReason);
                break outer;
            }
        }
        completedUsers++;
    }

    const observedAt = new Date(latestObservedMs).toISOString();
    const raw = {
        schema: 1,
        kind: 'real',
        account,
        self: selfId,
        observedAt,
        rosterComplete,
        ...(selectedUsers && !isIsolatedCustom ? { allowExternalUsers: true } : {}),
        source: `douban-mv3-sync (mode=${pageMode}, contacts=${contacts.length}, scope=${scope}${haltReason ? ', halted' : ''})`,
        users: [...userMap.values()],
        albums: [...albumMap.values()],
        collections: [...collectionMap.values()],
    };

    validate(raw);

    const circleIds = targets.slice(1).map(({ user }) => user.id);
    return {
        batch: raw,
        selfId,
        selfName,
        scope,
        contactsCount: contacts.length,
        contactsWithMusic: targets.slice(1).filter(({ user }) => {
            const coverage = user.coverage.collect;
            return coverage === 'partial' || coverage === 'complete';
        }).length,
        rosterTotal,
        rosterComplete,
        rosterIssue: rosterIssueMessage,
        requestsUsed: budget.used,
        budgetLimit: budget.limit,
        halted: Boolean(haltReason),
        haltReason,
        failure,
        task,
        reusedPages,
        reusedUsers,
        reusedRoster,
        sampleSize: scope === 'all' ? sampleSize : 0,
        sampleSeed: scope === 'all' ? sampleSeed : null,
        sortOrder,
        sampledIds: scope === 'all' && sampleSize > 0 ? circleIds : null,
        conflicts: conflictRecords,
        recentCircle: scope === 'recent' && !haltReason ? {
            ids: circleIds,
            at: observedAt,
        } : null,
        savedCircle: !haltReason && circleIds.length ? {
            kind: scope,
            userIds: circleIds,
            targetPages: maxPagesPerStatus,
            pageMode,
            at: observedAt,
        } : null,
        checkpoint,
    };
}
