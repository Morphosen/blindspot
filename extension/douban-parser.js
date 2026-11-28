import { day, releaseRange } from './temporal.js';

const NAMED_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
};

/** Decode standard HTML named and numeric character references safely. */
export function decodeHtml(text) {
    if (typeof text !== 'string' || !text.includes('&'))
        return typeof text === 'string' ? text : '';
    return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, entity) => {
        if (entity[0] === '#') {
            const cp = entity[1] === 'x' || entity[1] === 'X'
                ? Number.parseInt(entity.slice(2), 16)
                : Number.parseInt(entity.slice(1), 10);
            if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff))
                return String.fromCodePoint(cp);
            return m;
        }
        return Object.hasOwn(NAMED_ENTITIES, entity) ? NAMED_ENTITIES[entity] : m;
    });
}

const stripTags = html => decodeHtml(String(html ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Extract canonical Douban people ID from a user ID or profile URL. */
export function parsePeopleId(input) {
    const raw = String(input ?? '').trim();
    if (!raw)
        return '';
    const m = raw.match(/(?:https?:\/\/(?:www|music)\.douban\.com)?\/people\/([^/?#]+)\/?/i);
    if (m)
        return decodeURIComponent(m[1]).trim();
    if (/^[^\s/?#]{1,200}$/.test(raw))
        return raw;
    throw Error('无效的豆瓣用户 ID 或主页链接');
}

/** Detect Douban login walls, 403/429 blocks, and anti-bot/CAPTCHA gates without false-positives on navbar links. */
export function detectDoubanGate(html, url = '', status = 200) {
    const u = String(url || '');
    if ([403, 418, 429].includes(status) || status >= 500)
        return { blocked: true, kind: status === 429 ? 'rate-limit' : status === 403 ? 'forbidden' : status === 418 ? 'restricted' : 'server-error', reason: `HTTP ${status}` };
    if (/accounts\.douban\.com\/passport\/login|sec\.douban\.com/i.test(u))
        return { blocked: true, kind: u.includes('sec.douban.com') ? 'restricted' : 'login-required', reason: u };
    const text = stripNonContent(String(html ?? ''));
    const title = stripTags(text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    if (/没有访问权限|登录豆瓣|访问受限|异常请求|验证码|too many requests|access denied|\b403\b|\b429\b/i.test(title))
        return { blocked: true, kind: /没有访问权限|登录豆瓣/.test(title) ? 'login-required' : 'restricted', reason: title };
    if (/<form[^>]+action="[^"]*login|<input[^>]+type=["']password["']/i.test(text))
        return { blocked: true, kind: 'login-required', reason: '检测到登录表单' };
    // Strip global navbar so public pages' "登录/注册" link never triggers a false block.
    const bodyWithoutNav = text.replace(/<div id="db-global-nav"[\s\S]*?<\/div>\s*<\/div>/i, '');
    const plain = stripTags(bodyWithoutNav.slice(0, 8000));
    if (/你没有权限访问这个页面|请\s*登录\s*后重试|登录后查看|请先登录/.test(plain))
        return { blocked: true, kind: 'login-required', reason: '需要登录豆瓣账号' };
    const restriction = plain.match(/访问受限|请求过于频繁|异常请求|\bcaptcha\b|too many requests|access denied/i)?.[0];
    if (restriction)
        return { blocked: true, kind: 'restricted', reason: `页面提示「${restriction}」` };
    return { blocked: false, kind: null, reason: null };
}

/** Resolve logged-in self user ID and display name from /mine/ redirect URL or page HTML. */
export function parseSelfFromHtml(html, finalUrl = '') {
    const text = String(html ?? '');
    const urlId = peopleLinkId(finalUrl);
    const sessionId = parseDoubanSessionId(text);
    if (urlId && sessionId && urlId !== sessionId)
        return { id: '', name: '' };
    const id = urlId || sessionId;
    const title = stripTags(text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    const h1 = stripTags(text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '');
    const name = (h1 && !/豆瓣/.test(h1) ? h1 : title.replace(/的音乐.*$/, '').trim()) || id;
    return { id, name };
}

/** Normalize Douban release date (including unpadded YYYY-M-D) safely against schema.js rules. */
export function normalizeDoubanReleaseDate(rawDate) {
    if (typeof rawDate !== 'string')
        return { releaseDate: null, year: null };
    const s = rawDate.trim();
    const m = s.match(/^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/);
    if (!m)
        return { releaseDate: null, year: null };
    const yNum = Number(m[1]);
    if (!Number.isInteger(yNum) || yNum < 1000 || yNum > 2200)
        return { releaseDate: null, year: null };
    const candidates = [];
    if (m[2] && m[3])
        candidates.push(`${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`);
    if (m[2])
        candidates.push(`${m[1]}-${m[2].padStart(2, '0')}`);
    candidates.push(m[1]);
    for (const c of candidates) {
        try {
            releaseRange(c);
            return { releaseDate: c, year: yNum };
        }
        catch { }
    }
    return { releaseDate: null, year: yNum };
}

const RELEASE_TYPES = new Set(['专辑', 'EP', '单曲', '选集', '合辑', '现场', 'Demo', 'Box set', 'Bootleg', 'Mixtape', 'Album', 'Single', 'Compilation', 'Live']);
const MEDIA_FORMATS = new Set(['CD', 'Audio CD', '数字(Digital)', '数字', 'Digital', '黑胶', 'Vinyl', 'LP', '磁带', 'Cassette', 'SACD', 'Hybrid SACD', 'DVD', 'Blu-ray', 'HQCD', 'SHM-CD', 'XRCD', 'Video']);

/** Parse Douban music .intro text such as "Artist / 2015-10-9 / 专辑 / CD / 流行". */
export function parseDoubanIntro(introText) {
    const parts = stripTags(introText).split('/').map(s => s.trim()).filter(Boolean);
    if (!parts.length)
        return { artist: '', releaseDate: null, year: null, type: '', genre: '' };
    const dateIdx = parts.findIndex(p => /^\d{4}(?:-\d{1,2}(?:-\d{1,2})?)?$/.test(p));
    const artist = dateIdx === -1 ? (parts.length > 1 ? parts[0] : '') : parts.slice(0, dateIdx).join(' / ');
    const { releaseDate, year } = dateIdx === -1 ? { releaseDate: null, year: null } : normalizeDoubanReleaseDate(parts[dateIdx]);
    const tail = dateIdx === -1 ? parts.slice(artist ? 1 : 0) : parts.slice(dateIdx + 1);
    let type = '', genre = '';
    for (const token of tail) {
        if (!type && (RELEASE_TYPES.has(token) || MEDIA_FORMATS.has(token))) {
            if (RELEASE_TYPES.has(token))
                type = token;
            continue;
        }
        if (RELEASE_TYPES.has(token)) {
            type ||= token;
            continue;
        }
        if (MEDIA_FORMATS.has(token))
            continue;
        genre = token;
    }
    if (!type)
        type = tail.find(t => MEDIA_FORMATS.has(t)) || '';
    return { artist, releaseDate, year, type, genre };
}

function safeMarkedOn(text) {
    const m = String(text ?? '').match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (!m)
        return null;
    try {
        return day(m[1]);
    }
    catch {
        return null;
    }
}

function stripNonContent(html) {
    return html.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
}

function attribute(attrs, name) {
    const match = [...attrs.matchAll(/([^\s"'=<>\x60]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g)]
        .find(part => part[1].toLowerCase() === name);
    return decodeHtml(match?.[2] ?? match?.[3] ?? match?.[4] ?? '');
}

const hasToken = (attrs, name, token) => attribute(attrs, name).toLowerCase().split(/\s+/).includes(token);
const hasClass = (element, name) => hasToken(element.attrs, 'class', name);

// Match closing tags by nesting depth so sublists and nested controls stay inside their card.
function elements(html, tag) {
    const stack = [], blocks = [];
    const tags = new RegExp(`<(\\/?)${tag}\\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>`, 'gi');
    for (const match of html.matchAll(tags)) {
        if (!match[1]) {
            const block = { attrs: match[2], start: match.index + match[0].length, depth: stack.length };
            stack.push(block);
            blocks.push(block);
        }
        else {
            const block = stack.pop();
            if (block)
                block.html = html.slice(block.start, match.index);
        }
    }
    return blocks.filter(block => block.html !== undefined);
}

function peopleLinkId(href) {
    try {
        const url = new URL(href, 'https://www.douban.com');
        if (!['https:', 'http:'].includes(url.protocol) || url.hostname !== 'www.douban.com' || url.port || url.username || url.password)
            return '';
        const pathId = url.pathname.match(/^\/people\/([^/]+)\/?$/i)?.[1];
        const id = pathId ? decodeURIComponent(pathId).trim() : '';
        return /^[^\s/?#\x00-\x1f]{1,200}$/.test(id) ? id : '';
    }
    catch {
        return '';
    }
}

function peopleLink(html) {
    for (const link of elements(html, 'a')) {
        const id = peopleLinkId(attribute(link.attrs, 'href'));
        if (id)
            return { id, name: stripTags(link.html) || attribute(link.attrs, 'title') || id };
    }
    return null;
}

export function parseDoubanSessionId(html) {
    const nav = elements(stripNonContent(String(html ?? '')), 'li').find(item => hasClass(item, 'nav-user-account'));
    return nav ? peopleLink(nav.html)?.id || '' : '';
}

function parsePagination(html) {
    const paginator = elements(html, 'div').find(element => hasClass(element, 'paginator'));
    const pagerHtml = paginator?.html || '';
    const next = elements(pagerHtml, 'span').find(element => hasClass(element, 'next'));
    const links = elements(pagerHtml, 'a');
    const link = links.find(a => hasToken(a.attrs, 'rel', 'next') || hasClass(a, 'next'))
        ?? elements(next?.html || '', 'a')[0];
    const headLink = [...html.matchAll(/<link\b([^>]+)>/gi)].find(m => hasToken(m[1], 'rel', 'next'));
    const attrs = link?.attrs ?? headLink?.[1];
    const count = elements(pagerHtml, 'span').find(element => hasClass(element, 'count'));
    const countText = count ? stripTags(count.html) : '';
    const total = countText.match(/共\s*([\d,，]+)\s*(?:人|位|个成员|条)/)?.[1];
    if (!attrs || attribute(attrs, 'aria-disabled') === 'true')
        return { nextStart: null, nextInvalid: false, terminal: Boolean(next || attrs), total };
    let start = null;
    try {
        const href = new URL(attribute(attrs, 'href'), 'https://www.douban.com');
        if (['www.douban.com', 'music.douban.com'].includes(href.host) && href.protocol === 'https:' && !href.username && !href.password)
            start = href.searchParams.get('start');
    }
    catch { }
    const nextStart = /^\d+$/.test(start ?? '') && Number.isSafeInteger(Number(start)) ? Number(start) : null;
    return { nextStart, nextInvalid: nextStart === null, terminal: false, total };
}

function parsePaginatorNextStart(html) {
    return parsePagination(stripNonContent(html)).nextStart;
}

/** Parse Douban contacts/following list HTML (.user-list or .obu fallback). */
export function parseContactsHtml(html, { selfId = '' } = {}) {
    const text = stripNonContent(String(html ?? ''));
    const users = [];
    const seen = new Set();
    let unreadable = 0;
    const push = (user, groups = []) => {
        if (!user) {
            unreadable++;
            return;
        }
        if (user.id === selfId)
            return;
        if (seen.has(user.id)) {
            unreadable++;
            return;
        }
        seen.add(user.id);
        users.push({ ...user, groups });
    };

    const lists = elements(text, 'ul').filter(list => hasClass(list, 'user-list'));
    const cards = elements(text, 'dl').filter(card => hasClass(card, 'obu'));
    for (const list of lists) {
        const items = elements(list.html, 'li').filter(item => item.depth === 0);
        for (const item of items) {
            const heading = elements(item.html, 'h3')[0];
            const user = peopleLink(heading?.html ?? item.html);
            const tags = [...item.html.matchAll(/class=["'](?:tag|group)[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/gi)]
                .map(m => stripTags(m[1]))
                .filter(Boolean);
            push(user, [...new Set(tags)]);
        }
    }

    if (!lists.length) {
        for (const card of cards)
            push(elements(card.html, 'dd').map(item => peopleLink(item.html)).find(Boolean) ?? peopleLink(card.html));
    }

    const { total: pagerTotal, ...pagination } = parsePagination(text);
    const headingTotal = [...elements(text, 'h1'), ...elements(text, 'h2')]
        .map(item => stripTags(item.html).match(/^(?:我的关注|(?:(?:我)?关注的(?:成员|人|友邻))|全部关注(?:成员)?|关注友邻)\s*[:：]?\s*[(（]?\s*([\d,，]+)\s*(?:人|位|个成员)?\s*[)）]?$/)?.[1])
        .find(value => value != null);
    const count = Number((headingTotal ?? pagerTotal)?.replace(/[,，]/g, ''));
    const total = Number.isSafeInteger(count) ? count : null;
    const recognized = lists.length > 0 || cards.length > 0 || (headingTotal != null && total === 0);
    return { users, ...pagination, total, unreadable, recognized };
}

/** Normalize a Douban album cover URL to HTTPS and medium resolution when possible. */
export function normalizeDoubanCoverUrl(rawUrl) {
    if (typeof rawUrl !== 'string')
        return null;
    const trimmed = decodeHtml(rawUrl).trim();
    if (!trimmed)
        return null;
    const httpsUrl = trimmed.replace(/^http:\/\//i, 'https://').replace(/^\/\//, 'https://');
    if (!/^https:\/\/img\d*\.doubanio\.com\/[A-Za-z0-9/._-]+\.(?:jpg|jpeg|png|webp|gif)(?:\?[A-Za-z0-9=&._%-]+)?$/i.test(httpsUrl))
        return null;
    // Skip default placeholder images or user avatars
    if (/\/icon\/u\d+|music-default-(?:small|medium|large)/i.test(httpsUrl))
        return null;
    // img9's edge server rejects extension-originated image fetches with HTTP 418;
    // img3 serves identical subject cover assets cleanly with the Referer DNR rule.
    return httpsUrl
        .replace(/^https:\/\/img9\.doubanio\.com\//i, 'https://img3.doubanio.com/')
        .replace(/\/view\/subject\/s\/public\//i, '/view/subject/m/public/');
}

/** Extract album cover URL and global rating/listener count from a Douban music subject page HTML. */
export function parseSubjectDetails(html) {
    const text = String(html ?? '');
    const og = text.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1]
        || text.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)?.[1];
    const mainPic = text.match(/id=["']mainpic["'][\s\S]*?<img[^>]+src=["']([^"']+)["']/i)?.[1];
    const cover = normalizeDoubanCoverUrl(og || mainPic || '');
    const plain = stripNonContent(text);
    const votesRaw = plain.match(/<span[^>]+property=["']v:votes["'][^>]*>\s*([\d,]+)\s*<\/span>/i)?.[1]
        || stripTags(plain).match(/([\d,]+)\s*人评价/)?.[1]
        || stripTags(plain).match(/([\d,]+)\s*人听过/)?.[1];
    const parsedVotes = votesRaw ? Number(votesRaw.replaceAll(',', '')) : null;
    const globalCount = Number.isSafeInteger(parsedVotes) && parsedVotes >= 0 ? parsedVotes : null;
    return { cover, globalCount };
}

/** Extract album cover URL from a Douban music subject page HTML. */
export function parseSubjectCover(html) {
    return parseSubjectDetails(html).cover;
}

/** Parse one Douban Music collect/wish/do page (mode=list or mode=grid). */
export function parseCollectionPageHtml(html, status = 'collect') {
    const text = String(html ?? '');
    const clean = stripNonContent(text);
    const titleText = stripTags(clean.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    const totalMatch = titleText.match(/\(([\d,]+)\)\s*$/);
    const total = totalMatch ? Number(totalMatch[1].replaceAll(',', '')) : null;
    const ownerName = titleText.replace(/(?:听过|想听|在听)的音乐(?:\([\d,]+\))?\s*$/, '').trim() || null;
    const pagination = parsePagination(clean);
    const hasListView = /<ul\b[^>]*class=["'][^"']*\blist-view\b/i.test(clean);
    const hasGridView = /<div\b[^>]*class=["'][^"']*\bgrid-view\b/i.test(clean);
    const explicitEmptyTitle = /(?:听过|想听|在听)的音乐\(\s*0\s*\)\s*$/.test(titleText);

    const items = [];
    const seen = new Set();
    let unreadable = 0;

    // Detect mode=list (<ul class="list-view"><li id="list123" class="item ...">)
    if (hasListView) {
        const blocks = clean.split(/<li id="list\d+" class="item(?:\s+[^"]*)?"[^>]*>/i).slice(1);
        for (const block of blocks) {
            const titleBlock = block.match(/<div class="title">([\s\S]*?)<\/div>/i)?.[1] || block;
            const link = titleBlock.match(/href="(?:https?:\/\/music\.douban\.com)?\/subject\/(\d+)\/[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
            if (!link) {
                unreadable++;
                continue;
            }
            if (seen.has(link[1]))
                continue;
            seen.add(link[1]);
            const id = link[1];
            const title = stripTags(link[2]) || id;
            const dateBlock = block.match(/<div class="date">([\s\S]*?)<\/div>/i)?.[1] || '';
            const ratingMatch = status === 'collect' ? dateBlock.match(/class="[^"]*\brating([1-5])-t\b[^"]*"/i) : null;
            const rating = ratingMatch ? Number(ratingMatch[1]) : null;
            const markedOn = safeMarkedOn(stripTags(dateBlock));
            const introRaw = block.match(/<span class="intro">([\s\S]*?)<\/span>/i)?.[1] || '';
            const meta = parseDoubanIntro(introRaw);
            const cover = normalizeDoubanCoverUrl(block.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1] || '');
            items.push({ id, title, ...meta, rating, markedOn, ...(cover ? { cover } : {}) });
        }
        return {
            mode: 'list',
            ownerName,
            total,
            items,
            unreadable,
            recognized: true,
            nextStart: pagination.nextStart,
            nextInvalid: pagination.nextInvalid,
            terminal: pagination.terminal,
        };
    }

    // Default mode=grid (<div class="item comment-item" ...>)
    const blocks = clean.split(/<div class="item comment-item"[^>]*>/i).slice(1);
    for (const block of blocks) {
        const titleBlock = block.match(/<li class="title">([\s\S]*?)<\/li>/i)?.[1] || '';
        const link = titleBlock.match(/href="(?:https?:\/\/music\.douban\.com)?\/subject\/(\d+)\/[^"]*"[^>]*>([\s\S]*?)<\/a>/i)
            || block.match(/href="(?:https?:\/\/music\.douban\.com)?\/subject\/(\d+)\/[^"]*"[^>]*title="([^"]+)"/i);
        if (!link) {
            unreadable++;
            continue;
        }
        if (seen.has(link[1]))
            continue;
        seen.add(link[1]);
        const id = link[1];
        const title = stripTags(link[2]) || id;
        const introRaw = block.match(/<li class="intro">([\s\S]*?)<\/li>/i)?.[1] || '';
        const meta = parseDoubanIntro(introRaw);
        const ratingMatch = status === 'collect' ? block.match(/class="[^"]*\brating([1-5])-t\b[^"]*"/i) : null;
        const rating = ratingMatch ? Number(ratingMatch[1]) : null;
        const dateRaw = block.match(/<span class="date">([\s\S]*?)<\/span>/i)?.[1] || '';
        const markedOn = safeMarkedOn(stripTags(dateRaw));
        const picBlock = block.match(/<div class="pic">([\s\S]*?)<\/div>/i)?.[1] || block;
        const coverRaw = picBlock.match(/<img[^>]+(?:src|data-original)=["']([^"']+)["']/i)?.[1] || '';
        const cover = normalizeDoubanCoverUrl(coverRaw);
        items.push({ id, title, ...meta, rating, markedOn, ...(cover ? { cover } : {}) });
    }
    const recognized = hasGridView || blocks.length > 0 || explicitEmptyTitle;
    return {
        mode: 'grid',
        ownerName,
        total,
        items,
        unreadable,
        recognized,
        nextStart: pagination.nextStart,
        nextInvalid: pagination.nextInvalid,
        terminal: pagination.terminal || explicitEmptyTitle,
    };
}
