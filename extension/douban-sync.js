import { EvidenceBudget } from './resource-policy.js';
import { validate } from './schema.js';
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
export const MIN_CUSTOM_USERS = 5;
export const MAX_CUSTOM_USERS = 30;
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

/** Synchronize logged-in Douban contacts and music collections through EvidenceBudget. */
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

    const requestedAccount = String(options.account || '').trim();
    if (requestedAccount.length > 200)
        throw Error('工作区名称无效');

    const contactLimit = Number.isSafeInteger(options.contactLimit) && options.contactLimit >= 0 ? options.contactLimit : 10;
    const maxPagesPerStatus = Number.isSafeInteger(options.maxPagesPerStatus) && options.maxPagesPerStatus >= 0 ? options.maxPagesPerStatus : DEFAULT_RECENT_PAGES;
    const budgetLimit = Number.isSafeInteger(options.budgetLimit) && options.budgetLimit >= 1 ? options.budgetLimit : 400;
    const requestedDelay = Number.isFinite(options.delayMs) && options.delayMs >= 0 ? options.delayMs : DEFAULT_DELAY_MS;
    const delayMs = deps.fetch ? requestedDelay : Math.max(MIN_DELAY_MS, requestedDelay);
    const pageMode = options.pageMode === 'list' ? 'list' : 'grid';
    const includeSelfWishDo = options.includeSelfWishDo === true;
    const fullRoster = options.fullRoster === true;
    const isolatedRecent = options.isolatedRecent === true;
    const selectedUsers = explicitUsers(options.selectedUsers);
    const signal = options.signal;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

    let checkpoint = null;
    const budget = new EvidenceBudget({ limit: budgetLimit });
    let requestIndex = 0;
    let reusedPages = 0;
    let task;

    async function guardedGet(key, url) {
        if (signal?.aborted)
            throw Error('同步已取消');
        if (requestIndex > 0 && delayMs > 0)
            await sleep(delayMs, signal);
        requestIndex++;
        return budget.read(
            key,
            async () => {
                let res;
                try {
                    res = await fetchImpl(url, { credentials: 'include', cache: 'no-store', signal });
                }
                catch (err) {
                    if (err?.name === 'AbortError')
                        throw err;
                    throw Error(`请求失败（${err?.message || '网络/CSP 拦截'}）：请确认已在扩展管理页点「重新加载」、已在当前浏览器登录 douban.com，且未跳转到登录/安全验证页`);
                }
                const html = await res.text();
                const gate = detectDoubanGate(html, res.url || url, res.status);
                if (gate.blocked || res.status < 200 || res.status >= 300) {
                    const err = responseFailure(res, url, key, gate.blocked ? gate : null);
                    if (task)
                        await deps.state.pause(task, err.response.retryAt);
                    throw err;
                }
                return { status: res.status, url: res.url || url, html };
            },
            {
                authorized: true,
                persist: async cp => { checkpoint = cp; },
                validate: v => typeof v?.html === 'string',
            }
        );
    }

    async function parsedPage(key, url, parse, reuse) {
        if (signal?.aborted)
            throw Error('同步已暂停');
        if (task && reuse) {
            const saved = await deps.state.read(task, key);
            if (saved !== undefined) {
                reusedPages++;
                return saved;
            }
        }
        return parse(await guardedGet(key, url));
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
    const account = selectedUsers ? customDoubanAccount(selfId)
        : namedAccount || (scope === 'recent' && isolatedRecent ? recentDoubanAccount(selfId) : `douban-${selfId}`);
    if ((selectedUsers && namedAccount && namedAccount !== account) || (!selectedUsers && account.startsWith('douban:custom:')))
        throw Error('自选圈使用独立工作区。');
    if (account.startsWith('douban:recent:') && (!(scope === 'recent' && isolatedRecent) || (namedAccount && namedAccount !== account)))
        throw Error('最近关注圈使用独立工作区。');
    task = await deps.state?.start({
        account, selfId, resumeId: options.resumeId,
        settings: { contactLimit, maxPagesPerStatus, budgetLimit, delayMs, pageMode, includeSelfWishDo,
            fullRoster: needFullRoster, isolatedRecent: Boolean(scope === 'recent' && isolatedRecent),
            ...(selectedUsers ? { selectedUsers: selectedUsers.map(({ id, name }) => ({ id, name })) } : {}) },
    });
    if (options.resumeId && !task)
        throw Error('没有找到可继续的同步进度。');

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
    const contactsById = new Map(selectedUsers?.map(user => [user.id, user]));
    let contactStart = 0;
    let rosterTotal = selectedUsers?.length ?? null;
    let reachedEnd = Boolean(selectedUsers);
    let partialRosterByLimit = false;
    let rosterIssue = null;
    let contactsAborted = null;
    let needsSessionCheck = false;
    const uncheckedPages = new Map();
    const selfContactsPath = `/people/${encodeURIComponent(selfId)}/contacts`;

    try {
        while (!selectedUsers) {
            const url = `https://www.douban.com/contacts/list?tag=0&start=${contactStart}`;
            const key = `contacts:${contactStart}`;
            const parsed = await parsedPage(key, url, page => {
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
            if (!parsed.recognized)
                throw Error('没有识别到豆瓣关注列表，请检查当前账号的关注页。');
            if (!parsed.ownerId && !parsed.sessionVerified)
                needsSessionCheck = true;
            if (task && !parsed.unreadable && !parsed.nextInvalid) {
                if (parsed.ownerId || parsed.sessionVerified)
                    await deps.state.save(task, key, parsed);
                else
                    uncheckedPages.set(key, parsed);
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
    }

    if (needsSessionCheck) {
        if (contactsAborted)
            throw Error(`未能复核关注名册的登录账号：${contactsAborted.message}`, { cause: contactsAborted });
        const confirmed = await resolveSession('self:roster-check');
        assertSession(confirmed.id, selfId);
        for (const [key, parsed] of uncheckedPages)
            await deps.state.save(task, key, { ...parsed, sessionVerified: true });
    }
    const allContacts = [...contactsById.values()];
    const contacts = partialRosterByLimit ? allContacts.slice(0, contactLimit) : allContacts;
    const rosterIssueMessage = partialRosterByLimit ? null
        : (contactsAborted?.message ?? rosterIssue
            ?? (rosterTotal !== null && allContacts.length !== rosterTotal ? `豆瓣显示关注 ${rosterTotal} 人，读取到 ${allContacts.length} 人。` : null)
            ?? (!reachedEnd ? '关注页没有提供可核对的总人数或末页标记。' : null)
            ?? (!allContacts.length && rosterTotal !== 0 ? '关注列表没有可核对的账号。' : null));
    const rosterComplete = !partialRosterByLimit && rosterIssueMessage === null;
    if (!contacts.length && !rosterComplete)
        throw Error(rosterIssueMessage || '关注列表没有可核对的账号。');

    // Collect music records for self and the configured portion of the roster.
    const observedAt = new Date().toISOString();
    const maxMarkDay = new Date(Date.parse(observedAt) + 86400000).toISOString().slice(0, 10);
    const userMap = new Map();
    const albumMap = new Map();
    const collectionMap = new Map();

    userMap.set(selfId, { id: selfId, name: selfName, group: '', groups: [], coverage: {} });
    for (const c of contacts)
        userMap.set(c.id, { id: c.id, name: c.name, group: c.groups[0] || '', groups: c.groups, coverage: {} });

    const targets = [
        { user: userMap.get(selfId), statuses: includeSelfWishDo ? ['collect', 'wish', 'do'] : ['collect'] },
        ...(scope === 'recent' ? contacts.slice(0, contactLimit) : contacts)
            .map(c => ({ user: userMap.get(c.id), statuses: ['collect'] })),
    ];

    let haltReason = contactsAborted ? contactsAborted.message : null;
    let failure = contactsAborted?.response ?? null;
    let completedUsers = 0;

    outer: for (let ti = 0; !contactsAborted && ti < targets.length; ti++) {
        const { user, statuses } = targets[ti];
        for (const status of statuses) {
            const statusKey = `music:${user.id}:${status}`;
            const reuse = Boolean(task && options.resumeId && await deps.state.read(task, `done:${statusKey}`));
            let start = 0;
            let pagesFetched = 0;
            let gotAnyPage = false;
            let expectedTotal = null;
            const userStatusRecords = [];
            const seenItems = new Set();
            try {
                while (true) {
                    if (maxPagesPerStatus > 0 && pagesFetched >= maxPagesPerStatus) {
                        user.coverage[status] = 'partial';
                        break;
                    }
                    const url = `https://music.douban.com/people/${encodeURIComponent(user.id)}/${status}?start=${start}&sort=time&mode=${pageMode}`;
                    onProgress({
                        stage: 'collections',
                        message: `[${ti + 1}/${targets.length}] ${user.name} (${status}) 第 ${pagesFetched + 1} 页…`,
                        used: budget.used,
                        limit: budget.limit,
                        completedUsers,
                        totalUsers: targets.length,
                    });
                    const key = `${statusKey}:${start}`;
                    const parsed = await parsedPage(key, url, res => {
                        const ownerId = parseDoubanSessionId(res.html);
                        if (ownerId)
                            assertSession(ownerId, selfId);
                        return parseCollectionPageHtml(res.html, status);
                    }, reuse);
                    if (task && !reuse)
                        await deps.state.save(task, key, parsed);
                    gotAnyPage = true;
                    pagesFetched++;
                    if (parsed.total !== null)
                        expectedTotal = Math.max(expectedTotal ?? 0, parsed.total);
                    if (user.name === user.id && parsed.ownerName)
                        user.name = parsed.ownerName;
                    for (const item of parsed.items) {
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
                            if (!existingAlbum.cover && item.cover)
                                existingAlbum.cover = item.cover;
                            if (!existingAlbum.artist && item.artist)
                                existingAlbum.artist = item.artist;
                            if (existingAlbum.year == null && item.year != null)
                                existingAlbum.year = item.year;
                            if (!existingAlbum.releaseDate && item.releaseDate)
                                existingAlbum.releaseDate = item.releaseDate;
                            if (!existingAlbum.genre && item.genre)
                                existingAlbum.genre = item.genre;
                            if (!existingAlbum.type && item.type)
                                existingAlbum.type = item.type;
                        }
                        const markedOn = item.markedOn && item.markedOn <= maxMarkDay ? item.markedOn : null;
                        userStatusRecords.push({
                            user: user.id,
                            album: item.id,
                            status,
                            rating: status === 'collect' ? item.rating : null,
                            markedOn,
                        });
                    }
                    if (parsed.nextStart == null || !parsed.items.length || parsed.nextStart <= start) {
                        const complete = parsed.nextStart == null && (expectedTotal === null ? seenItems.size > 0 : seenItems.size === expectedTotal);
                        user.coverage[status] = complete ? 'complete' : 'partial';
                        break;
                    }
                    start = parsed.nextStart;
                }
                for (const rec of userStatusRecords)
                    collectionMap.set(JSON.stringify([rec.user, rec.album]), rec);
                if (task && !reuse)
                    await deps.state.save(task, `done:${statusKey}`, true);
            }
            catch (err) {
                if (err.code === 'douban-account-mismatch')
                    throw err;
                // Preserve any records successfully obtained before failure as partial;
                // schema.js forbids combining 'failed' coverage with positive records.
                if (gotAnyPage && userStatusRecords.length) {
                    user.coverage[status] = 'partial';
                    for (const rec of userStatusRecords)
                        collectionMap.set(JSON.stringify([rec.user, rec.album]), rec);
                }
                else if (!gotAnyPage) {
                    user.coverage[status] = 'failed';
                }
                else {
                    user.coverage[status] = 'partial';
                }
                haltReason = err.message || String(err);
                failure ??= err.response ?? null;
                break outer;
            }
        }
        completedUsers++;
    }

    const raw = {
        schema: 1,
        kind: 'real',
        account,
        self: selfId,
        observedAt,
        rosterComplete,
        source: `douban-mv3-sync (mode=${pageMode}, contacts=${contacts.length}, scope=${scope}${haltReason ? ', halted' : ''})`,
        users: [...userMap.values()],
        albums: [...albumMap.values()],
        collections: [...collectionMap.values()],
    };

    validate(raw);

    return {
        batch: raw,
        selfId,
        selfName,
        scope,
        contactsCount: contacts.length,
        contactsWithMusic: contacts.filter(contact => {
            const coverage = userMap.get(contact.id).coverage.collect;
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
        recentCircle: scope === 'recent' && !haltReason ? {
            ids: targets.slice(1).map(({ user }) => user.id),
            at: observedAt,
        } : null,
        checkpoint,
    };
}
