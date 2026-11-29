import { scopedOptions, matchesUser, normalizeTaskScope } from './scopes.js';
import { listWorkspacePeople, listWorkspaces, mutate, removeWorkspace } from './db.js';
import { discover, unseenUpper, confidence, ranking, certify, csvEncode, samplePlan, scopeFull } from './core.js';
import { inspectHTML } from './diagnostics.js';
import {
    DEFAULT_DELAY_MS, DEFAULT_RECENT_PAGES, MAX_CUSTOM_USERS, MIN_CUSTOM_USERS, MIN_DELAY_MS,
    customDoubanAccount, parseCustomDoubanUser, recentDoubanAccount, syncDoubanCircle, unifiedDoubanAccount,
} from './douban-sync.js';
import {
    deleteSavedCircle, doubanState, listSavedCircles, listUserCursors, pendingDoubanTasks,
    readCachedRoster, renameSavedCircle, saveCircle, savedDoubanCircle,
} from './douban-state.js';
import { detectDoubanGate, parseSubjectDetails } from './douban-parser.js';
import { ensureScopedCoverRefererRule } from './background.js';

const $ = id => document.getElementById(id);
const e = x => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const n = x => Number(x).toLocaleString('zh-CN');
const pct = x => x == null ? '—' : (x * 100).toFixed(1) + '%';
const dec = x => x == null ? '—' : x.toFixed(2);
const states = { collect: '听过', wish: '想听', do: '在听', none: '未标记' };
const isExtension = Boolean(globalThis.chrome?.runtime?.id);

const ICONS = {
    saved: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.2 1 5.8L12 17l-5.2 2.7 1-5.8-4.3-4.2 5.9-.9z"></path></svg>',
    explore: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><polygon points="16.2 7.8 14.1 14.1 7.8 16.2 9.9 9.9 16.2 7.8"></polygon></svg>',
    hidden: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.9 17.9A10.1 10.1 0 0 1 12 20c-7 0-11-8-11-8a18.5 18.5 0 0 1 5.1-5.9M9.9 4.2A9.1 9.1 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.2 3.2"></path><path d="M1 1l22 22"></path></svg>',
    uninterested: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M15 9l-6 6M9 9l6 6"></path></svg>',
    external: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><path d="M15 3h6v6M10 14L21 3"></path></svg>',
};

// Local cache for hydrated Douban cover URLs
const COVER_CACHE_KEY = 'blindspot-cover-cache-v1';
let coverCache = (() => {
    try {
        const parsed = JSON.parse(localStorage.getItem(COVER_CACHE_KEY) || '{}');
        return parsed && typeof parsed === 'object' ? parsed : {};
    }
    catch {
        return {};
    }
})();
function saveCoverCache() {
    try {
        const entries = Object.entries(coverCache);
        if (entries.length > 5000)
            coverCache = Object.fromEntries(entries.slice(-4000));
        localStorage.setItem(COVER_CACHE_KEY, JSON.stringify(coverCache));
    }
    catch { }
}
const normalizeRenderCover = url => typeof url === 'string' && url
    ? url.replace(/^https:\/\/img9\.doubanio\.com\//i, 'https://img3.doubanio.com/')
    : null;
const resolveCover = r => normalizeRenderCover(r?.cover || coverCache[r?.id] || null);
const clothTone = id => [...String(id || '')].reduce((acc, ch) => acc + ch.charCodeAt(0), 0) % 8;

function clothSleeveMarkup(r, compact = false) {
    const tone = clothTone(r.id);
    if (compact)
        return `<span class="cloth-sleeve compact c${tone}" aria-hidden="true"><span class="cloth-title">${e((r.title || '·').slice(0, 2))}</span></span>`;
    return `<span class="cloth-sleeve c${tone}" aria-hidden="true">
      <span class="cloth-artist">${e(r.artist || '本地档案')}</span>
      <span class="cloth-title">${e(r.title || r.id)}</span>
      <span class="cloth-year">${e(r.year || r.genre || 'BLINDSPOT')}</span>
    </span>`;
}
function coverFrame(r, large = false) {
    const url = resolveCover(r);
    const cls = large ? 'cover-frame lg' : 'cover-frame';
    return `<div class="${cls}" data-cover-id="${e(r.id)}" data-compact="${large ? '0' : '1'}">${url ? `<img class="cover-img" src="${e(url)}" alt="${e(r.title)}" loading="lazy" decoding="async">` : clothSleeveMarkup(r, !large)}</div>`;
}
function cardCoverMarkup(r) {
    const url = resolveCover(r);
    return url
        ? `<img class="cover-img" src="${e(url)}" alt="${e(r.title)}" loading="lazy" decoding="async">`
        : clothSleeveMarkup(r, false);
}
function patchCoverInDom(id, url) {
    const safeUrl = normalizeRenderCover(url);
    if (!safeUrl)
        return;
    document.querySelectorAll(`[data-cover-id="${CSS.escape(id)}"]`).forEach(el => {
        if (el.querySelector('img.cover-img'))
            return;
        const img = document.createElement('img');
        img.className = 'cover-img';
        img.src = safeUrl;
        img.alt = result?.rows?.find(x => x.id === id)?.title || '';
        img.loading = 'lazy';
        img.decoding = 'async';
        const cloth = el.querySelector('.cloth-sleeve');
        if (cloth)
            cloth.replaceWith(img);
        else
            el.prepend(img);
    });
}

// Gracefully retry alternate Douban CDN shard/size, then fall back to bookcloth sleeve (CSP safe).
document.addEventListener('error', ev => {
    const img = ev.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('cover-img'))
        return;
    const step = Number(img.dataset.retryStep || 0);
    if (step === 0 && /https:\/\/img[239]\.doubanio\.com\//i.test(img.src)) {
        img.dataset.retryStep = '1';
        img.src = img.src.replace(/^https:\/\/img\d+\.doubanio\.com\//i, 'https://img1.doubanio.com/');
        return;
    }
    if (step <= 1 && /\/view\/subject\/m\/public\//i.test(img.src)) {
        img.dataset.retryStep = '2';
        img.src = img.src.replace(/\/view\/subject\/m\/public\//i, '/view/subject/s/public/');
        return;
    }
    const holder = img.closest('[data-cover-id]');
    const id = holder?.dataset.coverId || '';
    const compact = holder?.dataset.compact === '1';
    const r = result?.rows?.find(x => x.id === id) || { id, title: img.alt || '' };
    const tpl = document.createElement('template');
    tpl.innerHTML = clothSleeveMarkup(r, compact);
    img.replaceWith(tpl.content.firstElementChild);
}, true);

async function hydrateSingleDetail(id, signal, { flushSingle = false } = {}) {
    if (!isExtension || result?.workspace?.kind !== 'real' || !/^\d+$/.test(id))
        return null;
    await doubanState.checkCooldown();
    const useTimeout = typeof AbortSignal?.timeout === 'function' && typeof AbortSignal?.any === 'function';
    const timeoutSignal = useTimeout ? AbortSignal.timeout(25000) : null;
    const reqSignal = timeoutSignal ? (signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal) : signal;
    const res = await fetch(`https://music.douban.com/subject/${id}/`, { credentials: 'include', signal: reqSignal });
    const html = await res.text();
    const gate = detectDoubanGate(html, res.url, res.status);
    if (gate.blocked || res.status < 200 || res.status >= 300) {
        const retryAt = res.status === 429 ? Date.now() + 60000 : null;
        await doubanState.recordCooldown(retryAt, gate.reason || `HTTP ${res.status}`);
        const err = Error(gate.reason || `豆瓣返回 HTTP ${res.status}`);
        err.gateBlocked = true;
        throw err;
    }
    const { cover, globalCount } = parseSubjectDetails(html);
    if (cover) {
        coverCache[id] = cover;
        saveCoverCache();
        patchCoverInDom(id, cover);
    }
    if (flushSingle && (cover || globalCount != null) && current) {
        await call('patch-albums', {
            w: current,
            updates: [{ id, cover, globalCount, at: new Date().toISOString() }],
        }).catch(() => {});
    }
    return { id, cover, globalCount };
}

// Worker RPC
let worker = null, seq = 0, pending = new Map();
function workerFailed(message) {
    const old = worker;
    worker = null;
    old?.terminate();
    for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(Error(message + '；若是导入，请重新加载批次确认是否已提交。'));
    }
    pending.clear();
}
function getWorker() {
    if (worker)
        return worker;
    const w = new Worker('./worker.js', { type: 'module' });
    worker = w;
    w.onmessage = ({ data: m }) => {
        if (worker !== w)
            return;
        const p = pending.get(m.id);
        if (!p)
            return;
        pending.delete(m.id);
        clearTimeout(p.timer);
        m.error ? p.reject(Error(m.error)) : p.resolve(m.result);
    };
    w.onerror = m => { if (worker === w) workerFailed(m.message || 'Worker 错误'); };
    w.onmessageerror = () => { if (worker === w) workerFailed('Worker 消息无法读取'); };
    return w;
}
const call = (op, args) => new Promise((resolve, reject) => {
    const w = getWorker(), id = ++seq, timer = setTimeout(() => workerFailed('Worker 操作超时'), 600000);
    pending.set(id, { resolve, reject, timer });
    try {
        w.postMessage({ id, op, args });
    }
    catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
    }
});
async function readInput(id, max = 128 * 1024 * 1024) {
    const input = $(id), f = input.files[0];
    if (!f)
        throw Error('请选择文件');
    try {
        if (f.size > max)
            throw Error('文件超过本地导入大小上限');
        return await f.text();
    }
    finally {
        input.value = '';
    }
}
function numericInput(id, min, max) {
    const v = $(id).value.trim(), val = Number(v);
    if (!v || !Number.isFinite(val) || val < min || val > max)
        throw Error('无效数值：' + id);
    return val;
}

// App State
let current = '', result = null, view = 'miss', sub = 'five', page = 0, visible = [], busy = false, refreshSerial = 0, points = [], hoveredPoint = null, selectedScatterId = null, scatterLogScale = false, committedOptions = null, workspaceList = [], doubanAbort = null, hydrateAbort = null, lastDoubanBatch = null;
let recentCircle = null, pendingSync = null, allPendingTasks = [], savedCirclesList = [], accountCursors = [], cachedRosterInfo = null;
let detailAlbumId = null, detailSerial = 0, detailMode = 'overview', detailListenersCache = null;
let layoutMode = localStorage.getItem('blindspot-layout') === 'list' ? 'list' : 'grid';
if (isExtension)
    ensureScopedCoverRefererRule();

const pages = {
    miss: ['漏听榜', '友邻听过，你尚未标记的作品', '全部候选'],
    high: ['高分榜', '综合圈内评分与评价人数的高口碑作品', '口碑目录'],
    rare: ['圈内宝藏', '圈内喜爱但全站相对冷门的作品', '宝藏目录'],
    period: ['近期新增', '指定时期内友邻新标记的听过作品', '时期记录'],
    consensus: ['共识与分歧', '共同五星、热门低评与听感差异观测', '作品列表'],
    coverage: ['个人覆盖', '你在当前圈层中的收听覆盖分布', '覆盖地图'],
    data: ['同步与数据', '豆瓣关注圈同步与本地工作区管理', '同步与数据'],
};


const VIEW_SORTS = {
    miss: [
        ['L', '听过最多（默认）'],
        ['targetQuality', '综合高分 (TSQR)'],
        ['avg', '原始均分'],
        ['five', '五星人数'],
    ],
    high: [
        ['targetQuality', '综合高分（TSQR · 默认）'],
        ['posterior', '贝叶斯收缩分 (Dirichlet)'],
        ['relativeShrunk', '听感苛刻度校准'],
        ['avg', '原始均分'],
        ['five', '五星人数'],
    ],
    rare: [
        ['L', '圈内听过最多（默认）'],
        ['targetQuality', '综合高分 (TSQR)'],
        ['globalCount', '全站人数从少到多'],
        ['share', '圈内占比'],
        ['avg', '原始均分'],
    ],
    period: [
        ['periodL', '时期听过最多（默认）'],
        ['periodAvg', '窗口内标记者均分'],
        ['targetQuality', '综合高分 (TSQR)'],
        ['avg', '全历史圈内均分'],
        ['periodU', '时期人数上界'],
    ],
};

function defaultSortForView(v = view) {
    if (v === 'period') return 'periodL';
    if (v === 'high') return 'targetQuality';
    if (v === 'consensus') return { five: 'five', low: 'lowAvg', polar: 'polar', gap: 'gap' }[sub] || 'five';
    return 'L';
}

function getSortOptionsForView(v = view) {
    if (v === 'consensus') {
        const base = {
            five: ['five', '共同五星（默认）'],
            low: ['lowAvg', '均分从低到高（默认）'],
            polar: ['polar', '两极分化度（默认）'],
            gap: ['gap', '个人评分差（默认）'],
        }[sub] || ['five', '共同五星（默认）'];
        return sub === 'polar' ? [base, ['sd', '评分标准差']] : [base];
    }
    const list = [...(VIEW_SORTS[v] || VIEW_SORTS.miss)];
    if (v === 'miss' && result?.canEstimate && result.s > result.discoveryN)
        list.push(['validatedEstimate', '独立验证估计']);
    return list;
}

function syncSortOptions(forceDefault = false) {
    const opts = getSortOptionsForView(view);
    const prev = $('sort').value;
    const valid = new Set(opts.map(([k]) => k));
    const next = !forceDefault && valid.has(prev) ? prev : defaultSortForView(view);
    $('sort').innerHTML = optHTML(opts);
    $('sort').value = next;
    $('sort').hidden = opts.length <= 1;
}

// 2-Theme System (Light default · Dark)
const THEMES = ['light', 'dark'];
function applyTheme(t) {
    const valid = THEMES.includes(t) ? t : 'light';
    document.documentElement.dataset.theme = valid;
    localStorage.setItem('blindspot-theme', valid);
    document.querySelectorAll('[data-theme-choice]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.themeChoice === valid);
    });
    if (result && view === 'consensus')
        renderScatter();
}
applyTheme(localStorage.getItem('blindspot-theme') || 'light');
document.querySelectorAll('[data-theme-choice]').forEach(btn => {
    btn.onclick = () => applyTheme(btn.dataset.themeChoice);
});
$('theme').onclick = () => {
    const cur = document.documentElement.dataset.theme || 'light';
    const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
    applyTheme(next);
};

function notice(text = '', error = false) {
    $('notice').textContent = text;
    $('notice').classList.toggle('error', error);
}

function setSyncBanner(active, text = '', value = 0, max = 100) {
    $('syncBarWrap').hidden = !active;
    $('doubanProgressWrap').hidden = !active;
    if (active) {
        $('syncBarText').textContent = text;
        $('syncBar').max = Math.max(1, max);
        $('syncBar').value = Math.min(max, Math.max(0, value));
        $('doubanProgressText').textContent = text;
        $('doubanProgressBar').max = Math.max(1, max);
        $('doubanProgressBar').value = Math.min(max, Math.max(0, value));
    }
}

function setBusy(on) {
    busy = on;
    for (const id of ['exportCSV', 'exportJSON', 'posteriorTop'])
        $(id).disabled = on || !result || view === 'coverage' || (id === 'posteriorTop' && (!visible.length || result.priorModel.strength <= 0));
    document.querySelectorAll('[data-view]').forEach(b => b.disabled = on);
    for (const id of ['workspace', 'scopeCircle', 'mode', 'group', 'sample', 'seed', 'wish', 'doing', 'moreSample', 'periodFrom', 'periodTo', 'halfYear', 'oneYear', 'rosterSnapshot', 'periodApply', 'scopeIDs', 'scopeGroups', 'scopeLogic', 'genreFilter', 'highTuneToggle', 'highResetBtn', 'targetRatio', 'referenceRating', 'prefixTargetRatio', 'prefixReferenceRating', 'sort', 'min', 'yearFrom', 'yearTo', 'minRated', 'type', 'flag', 'showHidden', 'globalMax', 'search', 'pageSize', 'releaseFilter', 'periodUnmarked'])
        $(id).disabled = on;
    for (const id of ['startDemo', 'quickSyncWelcome', 'headerSyncBtn', 'demoSmall', 'demoLarge', 'demoClassical', 'importBtn', 'deleteWorkspace', 'createTask', 'setGroup', 'setAlias', 'backup', 'setTags', 'prefixRun', 'classicalRun', 'boundaryRun', 'doubanSelf', 'doubanAccount', 'doubanContactLimit', 'doubanMaxPages', 'doubanAllPages', 'doubanSyncMode', 'doubanSortOrder', 'doubanSampleSize', 'doubanSamplePlus20', 'doubanSampleSeed', 'doubanSampleAll', 'doubanRefreshRoster', 'doubanPeopleQuery', 'doubanAddUser', 'doubanPageMode', 'doubanBudget', 'doubanDelay', 'doubanSelfWishDo', 'doubanSyncBtn', 'doubanResumeBtn', 'doubanViewCircle', 'hydrateCoversBtn', 'rareHydrateBtn', 'selfEvidenceBtn', 'extendCircleBtn', 'renameCircleBtn', 'deleteCircleBtn'])
        $(id).disabled = on;
    document.querySelectorAll('[data-preset], [data-high-mode], #doubanPeoplePicker button').forEach(button => { button.disabled = on; });
    $('doubanStopBtn').disabled = !doubanAbort;
    $('headerStopBtn').hidden = !doubanAbort;
    $('headerStopBtn').disabled = !doubanAbort;
    $('headerSyncBtn').hidden = Boolean(doubanAbort);
    $('doubanExportLast').disabled = on || !lastDoubanBatch;
}

async function run(fn) {
    if (busy)
        return;
    setBusy(true);
    try {
        await fn();
    }
    catch (err) {
        notice(err.message || String(err), true);
        if (String(err.message).includes('另一窗口更新'))
            await refresh().catch(() => { });
    }
    finally {
        setBusy(false);
    }
}

function optHTML(vals) {
    return vals.map(([v, label]) => `<option value="${e(v)}">${e(label)}</option>`).join('');
}
const split = v => v.split(/[,，]/).map(s => s.trim()).filter(Boolean);

function options() {
    const manualIds = split($('scopeIDs').value);
    const circleVal = $('scopeCircle').value;
    const saved = circleVal.startsWith('circle:')
        ? savedCirclesList.find(c => `circle:${c.id}` === circleVal)
        : null;
    return {
        userIds: manualIds.length ? manualIds : saved ? saved.userIds : circleVal === 'recent' ? recentCircle?.ids ?? null : null,
        groups: split($('scopeGroups').value),
        groupMode: $('scopeLogic').value,
        genre: $('genreFilter').value.trim(),
        qualityBudget: 0.5,
        targetRatio: numericInput('targetRatio', 1, 100) / 100,
        referenceRating: numericInput('referenceRating', 1, 5),
        priorStrength: 5,
        ...(view === 'period' ? { period: { from: $('periodFrom').value, to: $('periodTo').value }, rosterAt: $('rosterSnapshot').value || null } : {}),
        mode: $('mode').value,
        group: $('group').value,
        sample: Math.max(1, Math.min(100000, Math.floor(+$('sample').value || 1))),
        seed: Math.floor(+$('seed').value || 0),
        excludeWish: $('wish').checked,
        excludeDo: $('doing').checked,
    };
}

function updateFilterBadge() {
    let count = 0;
    if (Number($('min').value) > (view === 'period' ? 0 : 1)) count++;
    if ($('yearFrom').value.trim() || $('yearTo').value.trim()) count++;
    if ($('type').value) count++;
    if ($('genreFilter').value.trim()) count++;
    if ($('scopeIDs').value.trim()) count++;
    if ($('scopeGroups').value.trim()) count++;
    if ($('showHidden').checked) count++;
    $('filterBadge').textContent = String(count);
    $('filterBadge').hidden = count === 0;
}

function syncFlagTabs() {
    const val = $('flag').value;
    document.querySelectorAll('[data-flag-tab]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.flagTab === val);
    });
}

function clearProjection() {
    result = null;
    committedOptions = null;
    visible = [];
    points = [];
    hoveredPoint = null;
    selectedScatterId = null;
    if ($('detail').open)
        $('detail').close();
    $('spotlight').hidden = true;
    $('spotlight').replaceChildren();
    $('rows').replaceChildren();
    $('gridCards').replaceChildren();
    render();
}

function resetScope() {
    for (const id of ['rosterSnapshot', 'group', 'scopeIDs', 'scopeGroups', 'genreFilter', 'yearFrom', 'yearTo'])
        $(id).value = '';
    $('scopeCircle').value = 'all';
}

function syncCircleActions() {
    const val = $('scopeCircle').value;
    $('circleActions').hidden = !val.startsWith('circle:');
}

function updateSampleEstimate() {
    if (doubanPreset !== 'all-full') {
        $('doubanSampleEstimate').hidden = true;
        return;
    }
    $('doubanSampleEstimate').hidden = false;
    const N = cachedRosterInfo?.contacts?.length || result?.N || 700;
    const sampleAll = $('doubanSampleAll').checked;
    const sortOrder = $('doubanSortOrder').value;
    const rosterSource = cachedRosterInfo?.contacts?.length && !$('doubanRefreshRoster').checked
        ? `已缓存名册 ${n(cachedRosterInfo.contacts.length)} 人（0 请求跳过名册扫描）`
        : `名册 ${n(N)} 人`;
    const sortHint = sortOrder === 'rating-5' ? ' · 高星快扫仅抓 5★ 前缀（遇 4★ 即停）'
        : sortOrder === 'rating-4' ? ' · 高星快扫仅抓 4★+ 前缀（遇 3★ 即停）'
        : '';
    if (sampleAll) {
        $('doubanSampleEstimate').textContent = `${rosterSource} · 将同步全部 ${n(N)} 位友邻${sortHint}。`;
        return;
    }
    const s = Math.max(1, Math.min(N, Math.floor(+$('doubanSampleSize').value || 30)));
    const seed = Math.floor(+$('doubanSampleSeed').value || 42);
    const hitRate = discover(N, Math.max(1, Math.min(N, Math.round(N * 0.1))), s);
    const savedPct = Math.max(0, Math.round((1 - s / Math.max(1, N)) * 100));
    $('doubanSampleEstimate').textContent = `${rosterSource} · 随机抽样 ${n(s)} 人（种子 ${seed}）：全圈 ≥10% 共识专辑发现率 ${pct(hitRate)}，预计省去 ${savedPct}% 友邻流量${sortHint}；后续点「+20 人」无缝叠加，已抓友邻 0 请求复用。`;
}

function updateReusePreview() {
    const mode = $('doubanSyncMode').value;
    const allPages = doubanPreset === 'all-full' || $('doubanAllPages').checked;
    const maxPages = allPages ? 0 : Math.max(1, Math.floor(+$('doubanMaxPages').value || DEFAULT_RECENT_PAGES));
    const pageSize = $('doubanPageMode').value === 'list' ? 30 : 15;
    const targetItems = maxPages > 0 ? maxPages * pageSize : Infinity;
    const owner = workspaceList.find(w => w.id === current && w.kind === 'real')?.self || '';
    const selfCur = accountCursors.find(c => c.userId === owner && c.status === 'collect');
    const selfText = selfCur?.reachedEnd
        ? `本机已有本人完整记录（${n(selfCur.itemCount)} 条），${mode === 'full-refresh' ? '本次将从头重抓' : '仅需 1–2 页检查新增'}`
        : '本人默认全量用列表模式同步（30 条/页，跨圈自动共享）';
    if (mode === 'full-refresh') {
        $('doubanReuseHint').textContent = `${selfText}；当前选择「从头刷新」，将重新请求目标全部页面。`;
        return;
    }
    const targetIds = doubanPreset === 'custom' ? selectedDoubanPeople().map(u => u.id) : [];
    const relevant = targetIds.length
        ? targetIds.map(id => accountCursors.find(c => c.userId === id && c.status === 'collect')).filter(Boolean)
        : accountCursors.filter(c => c.userId !== owner && c.status === 'collect');
    if (relevant.length) {
        const covered = relevant.filter(c => c.reachedEnd || (targetItems < Infinity && c.nextStart >= targetItems)).length;
        const extendable = relevant.filter(c => !c.reachedEnd && (targetItems === Infinity || c.nextStart < targetItems)).length;
        $('doubanReuseHint').textContent = `${selfText}；本机已缓存 ${relevant.length} 位友邻游标（约 ${covered} 人可直接复用，${extendable} 人从断点接续加深）。`;
    }
    else {
        $('doubanReuseHint').textContent = `${selfText}；智能接续模式下，已抓页数会自动保存供下次从 20→50 页无缝加深。`;
    }
}

function taskPresetOf(task) {
    return task?.settings?.selectedUsers?.length ? 'custom'
        : (task?.settings?.contactLimit ?? 0) > 0 ? 'quick' : 'all-full';
}

function selectPendingTask(tasks, workspace) {
    const owner = workspace?.kind === 'real' ? workspace.self : '';
    const sameOwner = owner ? tasks.filter(task => task.selfId === owner) : tasks;
    return sameOwner.find(task => taskPresetOf(task) === doubanPreset)
        ?? sameOwner.find(task => task.workspace === current)
        ?? sameOwner[0]
        ?? tasks[0]
        ?? null;
}

async function loadDoubanControls(circleMode) {
    const workspace = workspaceList.find(w => w.id === current);
    let stateError = null;
    const tasks = await pendingDoubanTasks().catch(err => { stateError ??= err; return []; });
    allPendingTasks = tasks;
    pendingSync = selectPendingTask(tasks, workspace);
    if (!syncFormTouched && pendingSync)
        hydrateSyncFormFromSettings(pendingSync.settings);
    const wanted = circleMode ?? $('scopeCircle').value;
    const standalone = workspace?.account === customDoubanAccount(workspace?.self)
        || workspace?.account === recentDoubanAccount(workspace?.self);
    savedCirclesList = !stateError && workspace?.kind === 'real'
        ? await listSavedCircles(current).catch(err => { stateError ??= err; return []; })
        : [];
    const cursorWorkspace = workspace?.kind === 'real' ? current : '';
    accountCursors = !stateError && cursorWorkspace
        ? await listUserCursors(cursorWorkspace).catch(err => { stateError ??= err; return []; })
        : [];
    cachedRosterInfo = !stateError && cursorWorkspace
        ? await readCachedRoster(cursorWorkspace).catch(() => null)
        : null;
    recentCircle = !stateError && workspace?.kind === 'real' && !standalone && !savedCirclesList.length
        ? (await savedDoubanCircle(current).catch(err => { stateError ??= err; return null; })) ?? (await call('douban-circle', { w: current }).catch(() => null))
        : null;
    const circleOptions = [
        ['all', '全部关注'],
        ...savedCirclesList.map(c => [`circle:${c.id}`, c.name]),
        ...(recentCircle?.ids.length ? [['recent', recentCircle.legacy ? `上次同步留存的友邻 · ${n(recentCircle.ids.length)} 人` : `最近同步的圈子 · ${n(recentCircle.ids.length)} 人`]] : []),
    ];
    $('scopeCircle').innerHTML = optHTML(circleOptions);
    const validValues = new Set(circleOptions.map(([v]) => v));
    $('scopeCircle').value = validValues.has(wanted) ? wanted : 'all';
    syncCircleActions();
    $('scopeCircleWrap').hidden = circleOptions.length <= 1;
    $('doubanViewCircle').hidden = !savedCirclesList.length && !recentCircle?.ids.length;
    updateSyncActions();
    updateReusePreview();
    updateSampleEstimate();
    if (doubanPreset === 'custom')
        await loadDoubanPeople();
    if (stateError)
        notice(stateError.message || String(stateError), true);
}

async function workspaces(preferred = '', preserveScope = false, circleMode, forceAnalysisMode = '') {
    const ws = await listWorkspaces();
    workspaceList = ws;
    $('workspace').innerHTML = optHTML([['', '选择工作区'], ...ws.map(w => {
        const label = w.kind === 'demo' ? `演示 · ${w.account}`
            : w.account === customDoubanAccount(w.self) ? `自选圈 · ${w.self}`
            : w.account === recentDoubanAccount(w.self) ? `最近关注 · ${w.self}`
            : w.account === `douban-${w.self}` ? `豆瓣 · ${w.self}`
            : `${w.account} · ${w.self}`;
        return [w.id, label];
    })]);
    const next = preferred && ws.some(w => w.id === preferred) ? preferred : ws.some(w => w.id === current) ? current : ws[0]?.id || '';
    if (next !== current && !preserveScope)
        resetScope();
    current = next;
    $('workspace').value = current;
    localStorage.setItem('blindspot-workspace', current);
    if (ws.find(w => w.id === current)?.kind === 'real')
        $('mode').value = forceAnalysisMode || 'all';
    try {
        await loadDoubanControls(circleMode);
    }
    catch (err) {
        notice(err.message || String(err), true);
    }
    if (current)
        await refresh();
    else
        clearProjection();
}

function setPeriodPreset(months) {
    let end = result?.workspace.kind === 'demo' ? result.workspace.updated && result.timeRange[1]?.slice(0, 10) : new Date().toISOString().slice(0, 10);
    end = end || new Date().toISOString().slice(0, 10);
    let d = new Date(end + 'T00:00:00Z'), day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - months);
    let last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    $('periodFrom').value = d.toISOString().slice(0, 10);
    $('periodTo').value = end;
}

async function refresh() {
    let serial = ++refreshSerial;
    clearProjection();
    if (!current)
        return;
    let w = current, query = options();
    let data = await call('analyze', { w, options: query });
    if (serial !== refreshSerial || w !== current)
        return;
    result = data;
    committedOptions = query;
    try {
        let snap = $('rosterSnapshot').value;
        $('rosterSnapshot').innerHTML = optHTML([['', '当前名册'], ...(result.workspace.rosterHistory || []).map(r => [r.at, `${r.at.slice(0, 10)} · ${r.ids.length} 人`])]);
        if ((result.workspace.rosterHistory || []).some(r => r.at === snap))
            $('rosterSnapshot').value = snap;
        let group = $('group').value;
        $('group').innerHTML = optHTML([['', '全部友邻'], ...result.groups.map(g => [g, g])]);
        if (result.groups.includes(group))
            $('group').value = group;
        else if (group) {
            $('group').value = '';
            return refresh();
        }
        let types = [...new Set(result.rows.map(r => r.type).filter(Boolean))].sort(), type = $('type').value;
        $('type').innerHTML = optHTML([['', '全部类型'], ...types.map(t => [t, t])]);
        if (types.includes(type))
            $('type').value = type;
        render();
    }
    catch (err) {
        clearProjection();
        throw err;
    }
}

function triggerTitleReveal() {
    const el = $('title');
    el.classList.remove('animate-reveal');
    void el.offsetWidth;
    el.classList.add('animate-reveal');
}

function setView(v, skipRefresh = false) {
    let previous = view;
    view = v;
    page = 0;
    document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === v));
    let info = pages[v];
    $('title').textContent = info[0];
    $('subtitle').textContent = info[1];
    $('tableTitle').textContent = info[2];
    if (previous !== v)
        triggerTitleReveal();
    if (v === 'high' && previous !== 'high' && Number($('minRated').value) < 2) {
        $('minRated').value = '2';
        $('minRated').dataset.presetOwned = '1';
    }
    if (previous === 'high' && v !== 'high' && (Number($('minRated').value) === 2 || $('minRated').dataset.presetOwned === '1')) {
        $('minRated').value = '0';
        delete $('minRated').dataset.presetOwned;
    }
    syncSortOptions(true);
    if (skipRefresh)
        return;
    if (v === 'data')
        loadDoubanControls().catch(() => {});
    if (v === 'period') {
        if (previous !== 'period')
            setPeriodPreset(6);
        if (current) {
            run(async () => { await refresh(); });
            return;
        }
    }
    else if (v !== 'data' && result?.period && current) {
        $('rosterSnapshot').value = '';
        run(async () => { await refresh(); });
        return;
    }
    render();
}

function syncLayoutToggle() {
    $('viewModeList').classList.toggle('active', layoutMode === 'list');
    $('viewModeGrid').classList.toggle('active', layoutMode === 'grid');
    $('tableWrap').hidden = layoutMode !== 'list';
    $('gridWrap').hidden = layoutMode !== 'grid';
}

function popularMinRated(N) {
    if (!Number.isFinite(N) || N <= 0) return 5;
    if (N <= 5) return Math.max(1, N - 1);
    return Math.min(10, Math.max(3, Math.round(N * 0.1)));
}

function syncHighSummary() {
    const sortKey = $('sort').value;
    const ratio = numericInput('targetRatio', 1, 100);
    const ref = numericInput('referenceRating', 1, 5);
    const minRated = Math.max(0, Math.floor(+$('minRated').value || 0));
    const popMin = popularMinRated(result?.N);
    const isBalanced = sortKey === 'targetQuality' && Math.abs(ratio - 30) < 1e-6 && Math.abs(ref - 4) < 1e-6 && minRated === 2;
    const isPopular = sortKey === 'targetQuality' && Math.abs(ratio - 80) < 1e-6 && Math.abs(ref - 4) < 1e-6 && minRated === popMin;
    const isBayes = sortKey === 'posterior';
    const activeMode = isBalanced ? 'balanced' : isPopular ? 'popular' : isBayes ? 'bayes' : '';

    document.querySelectorAll('[data-high-mode]').forEach(btn => {
        const on = btn.dataset.highMode === activeMode;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-pressed', String(on));
    });
    document.querySelectorAll('#highTunePanel .tsqr-only-ctrl').forEach(el => {
        el.hidden = sortKey !== 'targetQuality';
    });
    $('tsqrRuler').hidden = sortKey !== 'targetQuality';
    $('highResetBtn').hidden = isBalanced;

    if (sortKey === 'targetQuality') {
        const T = result?.target?.targetCount;
        $('highLabel').textContent = isBalanced ? '默认推荐 · 口碑均衡 (TSQR)'
            : isPopular ? '大人数高分 · 综合高分 (TSQR)'
            : '自定义 · 综合高分 (TSQR)';
        $('highAutoDesc').textContent = `满支持 ${ratio}%${T ? ` (T=${T})` : ''} · 参考 ≥${ref}★ · 至少 ${minRated} 人评分`;
    }
    else if (isBayes) {
        const meanText = result?.priorModel ? dec(result.priorModel.mean) : '—';
        const kappa = result?.priorModel ? result.priorModel.strength : 5;
        $('highLabel').textContent = '贝叶斯收缩分 (Dirichlet)';
        $('highAutoDesc').textContent = `全圈先验均分 ${meanText}★（强度 κ=${kappa}）· 至少 ${minRated} 人评分，小样本向先验收缩`;
    }
    else {
        const modeTitle = {
            relativeShrunk: '听感苛刻度校准',
            avg: '原始均分',
            five: '五星人数',
        }[sortKey] || '高分排行';
        $('highLabel').textContent = modeTitle;
        $('highAutoDesc').textContent = `至少 ${minRated} 人评分`;
    }
}

function renderTsqrRuler(a) {
    const T = Math.max(1, a.target.targetCount || 1);
    const N = Math.max(1, a.N || 1);
    const ratio = Math.min(1, T / N);
    const W = 320, padL = 8, padR = 8, span = W - padL - padR;
    const tX = Math.round(padL + ratio * span);
    $('tsqrRuler').innerHTML = `
      <svg viewBox="0 0 ${W} 36" aria-hidden="true">
        <line x1="${padL}" y1="16" x2="${W - padR}" y2="16" stroke="var(--line-soft)" stroke-width="2" stroke-linecap="round"></line>
        <line class="svg-draw-line" x1="${padL}" y1="16" x2="${tX}" y2="16" stroke="var(--accent-primary)" stroke-width="3" stroke-linecap="round"></line>
        <circle cx="${tX}" cy="16" r="4.5" fill="var(--accent-primary)"></circle>
        <text x="${padL}" y="32" fill="var(--text-subtle)" font-size="10">0 人</text>
        <text x="${Math.min(W - 44, Math.max(padL + 26, tX - 18))}" y="9" fill="var(--accent-text)" font-size="10" font-weight="600">满支持 T=${T}</text>
        <text x="${W - padR}" y="32" text-anchor="end" fill="var(--text-subtle)" font-size="10">圈层 N=${N}</text>
      </svg>
      <div class="tsqr-caption">至少 <strong>${T}</strong> 人评分后不再折损；不足人数的高分按实际评分比例温和校准。</div>
    `;
}

function miniHistogramSvg(hist) {
    const max = Math.max(1, ...hist);
    const bars = [0, 1, 2, 3, 4].map(i => {
        const h = hist[i] ? Math.max(3, Math.round((hist[i] / max) * 24)) : 2;
        const y = 26 - h;
        const x = i * 19 + 2;
        const fill = i === 4 ? 'var(--hl-amber)' : i >= 3 ? 'var(--accent-primary)' : 'var(--line-soft)';
        return `<rect x="${x}" y="${y}" width="13" height="${h}" rx="2" fill="${fill}"></rect>`;
    }).join('');
    return `<svg class="mini-hist-svg" viewBox="0 0 96 28" aria-label="1至5星评分分布">${bars}</svg>`;
}

function renderSpotlight() {
    const showSpot = ['miss', 'high', 'rare', 'period'].includes(view)
        && page === 0
        && visible.length > 0
        && !$('search').value.trim()
        && !$('flag').value;
    if (!showSpot) {
        $('spotlight').hidden = true;
        $('spotlight').replaceChildren();
        return false;
    }
    const r = visible[0];
    const countText = view === 'period'
        ? (r.periodL === r.periodU ? `${n(r.periodL)} 人` : `${n(r.periodL)}–${n(r.periodU)} 人`)
        : (r.L === r.U ? `${n(r.L)} / ${n(result.N)} 人` : `${n(r.L)}–${n(r.U)} / ${n(result.N)} 人`);
    const sortKey = $('sort').value;
    const scoreStat = view !== 'high' ? ''
        : sortKey === 'posterior' ? `<div class="spot-stat"><span>贝叶斯收缩分</span><b>${dec(r.posterior)}</b></div>`
        : sortKey === 'relativeShrunk' ? `<div class="spot-stat"><span>听感苛刻度校准</span><b>${dec(r.relativeShrunk)}</b></div>`
        : sortKey === 'targetQuality' ? `<div class="spot-stat"><span>综合高分 (TSQR)</span><b>${dec(r.targetQuality)}</b></div>`
        : '';
    $('spotlight').hidden = false;
    $('spotlight').innerHTML = `
      <article class="spotlight-card">
        <div class="spotlight-cover-wrap" data-album="${e(r.id)}" data-cover-id="${e(r.id)}">
          ${cardCoverMarkup(r)}
        </div>
        <div class="spotlight-info">
          <div>
            <h2 class="spotlight-title" data-album="${e(r.id)}">${e(r.title)}</h2>
            <p class="spotlight-artist">${e(albumMetaText(r))}</p>
          </div>
          <div class="spotlight-evidence">
            <div class="spot-stat"><span>${view === 'period' ? '时期听过' : '友邻听过'}</span><b>${countText}</b></div>
            <div class="spot-stat"><span>圈内均分</span><b>${r.avg == null ? '暂无评分' : `<span class="star-glyph">★</span>${dec(r.avg)}`}</b></div>
            ${scoreStat}
            <div class="spot-stat"><span>五星占比</span><b>${r.five > 0 ? `${r.five} · ${pct(r.fiveRatio)}` : '—'}</b></div>
            ${r.rated > 0 ? miniHistogramSvg(r.hist) : ''}
          </div>
          <div class="spotlight-foot">
            <button type="button" class="seal-btn sm" data-album="${e(r.id)}">查看详情</button>
            <button type="button" class="${r.flags.saved ? 'bm-action-btn' : 'quiet-btn sm'}" data-flag="saved" data-id="${e(r.id)}">${r.flags.saved ? '已收藏' : '收藏'}</button>
            <button type="button" class="${r.flags.explore ? 'bm-action-btn' : 'quiet-btn sm'}" data-flag="explore" data-id="${e(r.id)}">${r.flags.explore ? '待探索中' : '待探索'}</button>
          </div>
        </div>
      </article>
    `;
    return true;
}

function render() {
    let has = !!result;
    $('welcome').hidden = has || view === 'data';
    $('dashboard').hidden = view === 'data' || (!has && !current);
    $('dataPanel').hidden = view !== 'data';
    $('sourceBadge').hidden = has && result.workspace.kind !== 'demo';
    $('sourceBadge').textContent = has ? '示例数据' : '尚未同步';
    $('sourceBadge').classList.toggle('warning', has && result.workspace.kind === 'demo');
    updateFilterBadge();
    syncFlagTabs();
    syncSortOptions(false);
    if (view === 'high')
        syncHighSummary();

    if (view === 'data') {
        $('headerCount').hidden = true;
        renderData();
        calc();
        return;
    }
    if (!has) {
        $('headerCount').hidden = true;
        $('metrics').replaceChildren();
        $('quality').textContent = '尚无有效查询结果；请同步或导入数据。';
        $('qualitySummary').textContent = '等待数据';
        $('spotlight').hidden = true;
        $('rows').replaceChildren();
        $('gridCards').replaceChildren();
        $('resultCount').textContent = '';
        $('coveragePanel').hidden = true;
        $('consensus').hidden = true;
        $('tablePanel').hidden = true;
        $('selfEvidenceBanner').hidden = true;
        $('rareNoticeBanner').hidden = true;
        $('periodControls').hidden = view !== 'period';
        $('highParamsBar').hidden = view !== 'high';
        $('exportCSV').disabled = $('exportJSON').disabled = $('posteriorTop').disabled = true;
        return;
    }

    const a = result, o = committedOptions;
    $('periodControls').hidden = view !== 'period';
    $('highParamsBar').hidden = view !== 'high';
    $('min').min = view === 'period' ? 0 : 1;
    $('countHeader').textContent = view === 'period' ? '时期听过' : '友邻听过';
    $('sampleLabel').hidden = $('seedLabel').hidden = $('moreSample').hidden = o.mode !== 'sample';
    $('rareLimit').hidden = view !== 'rare';
    $('posteriorTop').hidden = view !== 'high';
    $('posteriorTop').title = a.priorModel.strength <= 0 ? '候选后验概率需要正先验' : '';
    $('posteriorTop').disabled = busy || a.priorModel.strength <= 0;
    $('consensus').hidden = view !== 'consensus';
    $('coveragePanel').hidden = view !== 'coverage';
    $('tablePanel').hidden = view === 'coverage';
    $('controls').classList.toggle('coverage-mode', view === 'coverage');
    $('exportCSV').disabled = $('exportJSON').disabled = busy || view === 'coverage';

    $('metrics').innerHTML = [
        ['友邻', n(a.N)],
        ['记录已读完', `${n(a.full)} / ${n(a.s)}`],
        ['未标记作品', n(a.eligible)],
        ['我的收藏', n(a.ownSize)],
    ].map(([l, v]) => `<span class="em-item"><span>${e(l)}</span><b>${e(v)}</b></span>`).join('<span class="em-sep" aria-hidden="true">/</span>');

    const isExact = a.rosterComplete && a.full === a.N && a.selfComplete;
    $('qualityDisclosure').classList.toggle('complete', isExact);
    $('qualityDisclosure').classList.toggle('partial', !isExact);

    $('qualitySummary').textContent = isExact ? '同步范围' : '同步范围有限';

    let q = [
        !a.rosterComplete && '关注名册尚未读完。',
        !a.selfComplete && '自己的标记尚未读完，漏听榜可能出现你标记过的作品。',
        a.full < a.s && `已读完 ${a.full} 位友邻的听过记录，本次查看 ${a.s} 位。`,
        a.timeRange[0] && `记录更新时间为 ${a.timeRange[0].slice(0, 10)} 至 ${a.timeRange[1].slice(0, 10)}。`,
    ].filter(Boolean);
    if (o.mode === 'sample')
        q.push(a.canEstimate ? '作品详情里可查看抽样估计。' : '补齐名册后可估计整个圈子的人数。');
    else if (isExact)
        q.push('当前圈子已有完整计数。');
    else
        q.push('人数以范围显示，包含记录尚未读完的友邻。');
    if (view === 'period' && a.period)
        q.push(`时期 ${a.period.from} 至 ${a.period.to}；现存标记中日期已知 ${a.period.dated} 条、未知 ${a.period.unknownDates} 条。`);
    $('quality').textContent = q.join(' · ');

    const se = a.selfEvidence;
    const showSelfBanner = a.workspace.kind === 'real' && (view === 'miss' || !a.selfComplete) && view !== 'coverage';
    $('selfEvidenceBanner').hidden = !showSelfBanner;
    if (showSelfBanner && se) {
        $('selfEvidenceBanner').classList.toggle('warning', !se.complete);
        if (se.complete) {
            const c = se.states;
            $('selfEvidenceText').textContent = `本人排除库已完整（听过 ${n(c.collect.count)} · 想听 ${n(c.wish.count)} · 在听 ${n(c.do.count)}），以下均为本人未标记作品。`;
            $('selfEvidenceBtn').hidden = true;
        }
        else {
            const labelOf = { collect: '听过', wish: '想听', do: '在听' };
            const missingText = se.missing.map(t => `${labelOf[t]}(${se.states[t].coverage === 'partial' ? '部分' : '未读取'})`).join('、');
            $('selfEvidenceText').textContent = `本人排除证据尚不完整（缺少：${missingText}），以下结果为待核对候选，可能包含你更早标记过的作品。`;
            $('selfEvidenceBtn').hidden = false;
        }
    }

    if (view === 'high' && $('sort').value === 'targetQuality')
        renderTsqrRuler(a);

    if (view === 'coverage') {
        $('spotlight').hidden = true;
        $('rareNoticeBanner').hidden = true;
        $('headerCount').hidden = true;
        renderCoverage();
        return;
    }

    let v = view === 'consensus' ? sub : view;
    let minRated = Math.max(0, +$('minRated').value || 0);
    if (v === 'low' || v === 'polar')
        minRated = Math.max(2, minRated);
    let flag = $('flag').value;
    const parseYear = id => {
        const raw = $(id).value.trim();
        const num = Number(raw);
        return raw && Number.isInteger(num) && num >= 1000 && num <= 2200 ? num : null;
    };
    const yearFrom = parseYear('yearFrom');
    const yearTo = parseYear('yearTo');
    visible = ranking(a.rows, {
        view: v,
        sort: $('sort').value || 'L',
        min: Math.max(view === 'period' ? 0 : 1, Number($('min').value) || 0),
        minRated,
        search: $('search').value,
        type: $('type').value,
        showHidden: $('showHidden').checked || flag === 'hidden' || flag === 'uninterested',
        flags: flag,
        globalMax: Math.max(0, +$('globalMax').value || 0),
        release: view === 'period' ? $('releaseFilter').value : '',
        onlyUnmarked: $('periodUnmarked').checked,
        yearFrom,
        yearTo,
    });

    const staleCount = visible.filter(r => r.stalePositive > 0).length;
    if (staleCount > 0)
        $('quality').textContent += ` · 含 ${n(staleCount)} 张依赖历史留存正例的作品（非全部同期完整下界）。`;

    if (view === 'high') {
        $('quality').textContent += ` · 目标支持：${pct(a.target.targetRatio)}（${a.target.targetCount}/${a.N} 人实际评分达到满支持），参考 ${a.target.referenceRating} 星。`;
        if (a.priorFit)
            $('quality').textContent += ' · 自动先验：' + (a.priorFit.fitted ? '拟合强度 ' + a.priorFit.strength : '回退 5（' + a.priorFit.reason + '）');
    }
    const isUnfilteredCountRank = view === 'miss'
        && ($('sort').value || 'L') === 'L'
        && !$('search').value.trim()
        && !$('type').value
        && !flag
        && !yearFrom && !yearTo
        && !$('genreFilter').value.trim()
        && (Number($('min').value) || 1) <= 1
        && minRated === 0
        && !$('showHidden').checked;
    if (isUnfilteredCountRank && a.rosterComplete && a.selfComplete) {
        let all = a.rows.filter(r => !r.excluded);
        if (all.length >= 50 && certify(all, 50, a.unseen))
            $('quality').textContent += ' 未筛选的听过人数榜前 50 成员集合已确认。';
    }
    if (view === 'rare') {
        const hasGlobal = visible.some(r => r.globalCount != null);
        const allHaveGlobal = visible.length > 0 && visible.every(r => r.globalCount != null);
        $('rareNoticeBanner').hidden = false;
        $('rareNoticeBanner').classList.toggle('warning', !hasGlobal);
        if (!hasGlobal) {
            $('rareNoticeText').textContent = '当前作品缺少全站评价人数（常规列表仅含圈内人数），暂未验证全站冷门；点击右侧按钮按页补全详情与全站人数。';
        }
        else if (!allHaveGlobal) {
            $('rareNoticeText').textContent = '已展示已确认全站人数与待验证作品；标注「全站人数未知」的作品尚未确认全站热度。';
        }
        else {
            $('rareNoticeText').textContent = `已按全站评价人数 ≤ ${n(+$('globalMax').value || 0)} 筛选出已确认冷门作品。`;
        }
        $('rareHydrateBtn').hidden = !(isExtension && a.workspace.kind === 'real' && !allHaveGlobal && visible.length > 0);
        $('quality').textContent += ' · 圈内宝藏已区分已确认冷门与全站热度未知作品。';
    }
    else {
        $('rareNoticeBanner').hidden = true;
    }

    $('posteriorTop').disabled = busy || !visible.length || a.priorModel.strength <= 0;
    $('headerCount').textContent = `${n(visible.length)} 张`;
    $('headerCount').hidden = false;

    if (view === 'consensus') {
        renderScatter();
        const initialFocus = visible.find(r => r.id === selectedScatterId) || visible[0] || null;
        renderScatterInspector(initialFocus);
    }
    renderTable();
}

function albumMetaText(r) {
    return [r.artist, r.year, r.genre || r.type].filter(Boolean).join(' · ') || '暂无元数据';
}

function actionButtonsHTML(r) {
    return [
        ['saved', '收藏'],
        ['explore', '待探索'],
        ['hidden', '隐藏'],
        ['uninterested', '不感兴趣'],
    ].map(([f, label]) => `<button type="button" data-flag="${f}" data-id="${e(r.id)}" class="${r.flags[f] ? 'on' : ''}" aria-label="${label}" title="${label}" aria-pressed="${!!r.flags[f]}">${ICONS[f]}</button>`).join('');
}

function renderTable() {
    syncLayoutToggle();
    let size = +$('pageSize').value || 25;
    let max = Math.max(0, Math.ceil(visible.length / size) - 1);
    page = Math.min(page, max);
    const hasSpotlight = renderSpotlight();
    const slice = visible.slice(page * size, (page + 1) * size);
    const sortKey = $('sort').value;
    const secondaryMetric = ['targetQuality', 'posterior', 'relativeShrunk', 'periodAvg'].includes(sortKey);
    const showGlobalCol = view === 'rare' || slice.some(r => r.globalCount != null);

    $('globalColHeader').hidden = !showGlobalCol;
    $('resultCount').textContent = `${n(visible.length)} 张作品`;

    const missingDetails = isExtension && result?.workspace?.kind === 'real'
        ? slice.filter(r => /^\d+$/.test(r.id) && (!resolveCover(r) || (view === 'rare' && r.globalCount == null))).length
        : 0;
    $('hydrateCoversBtn').hidden = missingDetails === 0;
    if (missingDetails > 0 && !hydrateAbort)
        $('hydrateCoversBtn').textContent = view === 'rare' ? `补全本页详情与人数 (${missingDetails})` : `补全本页封面与人数 (${missingDetails})`;

    const colSpan = showGlobalCol ? 7 : 6;
    if (layoutMode === 'list') {
        $('gridCards').replaceChildren();
        $('rows').innerHTML = slice.map((r, i) => {
            const rank = page * size + i + 1;
            const countText = view === 'period'
                ? (r.periodL === r.periodU ? n(r.periodL) : `${n(r.periodL)}–${n(r.periodU)}`)
                : (r.L === r.U ? n(r.L) : `${n(r.L)}–${n(r.U)}`);
            const countSub = view !== 'period' && r.estimate != null && r.L !== r.U
                ? `估 ${Math.round(r.estimate)} · ${pct(r.coverage)}`
                : pct(r.coverage);
            const ratingHtml = view === 'period' && sortKey === 'periodAvg'
                ? (r.periodAvg == null
                    ? `<span class="muted">窗口内未评分</span>`
                    : `<span class="star-val"><span class="star-glyph">★</span>${dec(r.periodAvg)}</span><span class="cell-sub">窗口 ${r.periodRated} 人${r.avg != null ? ` · 全史 ${dec(r.avg)}` : ''}</span>`)
                : (r.avg == null
                    ? `<span class="muted">—</span>`
                    : `<span class="star-val"><span class="star-glyph">★</span>${dec(r.avg)}</span><span class="cell-sub">${r.rated} 人${secondaryMetric && r[sortKey] != null ? ` · 排序分 ${dec(r[sortKey])}` : ''}</span>`);
            const fiveHtml = r.five > 0
                ? `<span class="cell-primary">${n(r.five)}</span><span class="cell-sub">${pct(r.fiveRatio)}</span>`
                : `<span class="muted">—</span>`;
            const globalHtml = showGlobalCol
                ? `<td class="col-num">${r.globalCount == null ? '<span class="muted">全站未知</span>' : `<span class="cell-primary">${n(r.globalCount)}${r.globalInconsistent ? ' ⚠' : ''}</span>${r.share != null ? `<span class="cell-sub">${pct(r.share)} 圈内</span>` : ''}`}</td>`
                : '';

            return `<tr>
              <td class="col-rank">${String(rank).padStart(2, '0')}</td>
              <td>
                <div class="albumcell">
                  <button type="button" class="cover-btn" data-album="${e(r.id)}" aria-label="查看 ${e(r.title)}">${coverFrame(r)}</button>
                  <div class="albumtext">
                    <button type="button" class="album-title-btn" data-album="${e(r.id)}">${e(r.title)}${r.versions.length > 1 ? `<span class="ver-pill">${r.versions.length} 版本</span>` : ''}</button>
                    <span class="album-meta">${e(albumMetaText(r))}</span>
                  </div>
                </div>
              </td>
              <td class="col-num"><span class="cell-primary">${countText}</span><span class="cell-sub">${countSub}</span></td>
              <td class="col-num">${ratingHtml}</td>
              <td class="col-num">${fiveHtml}</td>
              ${globalHtml}
              <td class="col-actions"><div class="row-actions">${actionButtonsHTML(r)}</div></td>
            </tr>`;
        }).join('') || `<tr><td class="empty-row" colspan="${colSpan}">没有匹配的作品，试试放宽筛选条件或同步更多友邻。</td></tr>`;
    }
    else {
        $('rows').replaceChildren();
        // When spotlight already features #1 on page 1, start the floating gallery at #2 to avoid duplicate artwork.
        const gallerySlice = hasSpotlight ? slice.slice(1) : slice;
        const startRank = page * size + (hasSpotlight ? 2 : 1);
        $('gridCards').innerHTML = gallerySlice.map((r, i) => {
            const rank = startRank + i;
            const countLabel = view === 'period' ? `${n(r.periodL)}人` : `${n(r.L)}人`;
            return `<article class="album-card" data-album="${e(r.id)}">
              <div class="card-cover-wrap" data-cover-id="${e(r.id)}" data-compact="0">
                ${cardCoverMarkup(r)}
                <span class="card-rank">${String(rank).padStart(2, '0')}</span>
                <button type="button" class="card-flag-btn${r.flags.saved ? ' on' : ''}" data-flag="saved" data-id="${e(r.id)}" aria-label="收藏" title="收藏" aria-pressed="${!!r.flags.saved}">${ICONS.saved}</button>
              </div>
              <div class="card-body">
                <button type="button" class="card-title" data-album="${e(r.id)}">${e(r.title)}</button>
                <div class="card-meta-row">
                  <span class="card-artist">${e(r.artist || (r.year ? String(r.year) : '—'))}</span>
                  <span class="card-stats">
                    ${r.avg != null ? `<span class="card-rating">★ ${dec(r.avg)}</span>` : ''}
                    <span>${countLabel}</span>
                  </span>
                </div>
              </div>
            </article>`;
        }).join('') || (hasSpotlight ? '' : `<p class="muted">没有匹配的作品。</p>`);
    }

    $('pageInfo').textContent = `${page + 1} / ${max + 1}`;
    $('prev').disabled = page === 0;
    $('next').disabled = page >= max;
}

function renderCoverage() {
    const a = result;
    let r = a.observedTop.slice(0, 50), d = r.length, counts = { collect: 0, wish: 0, do: 0, none: 0 };
    for (const x of r)
        counts[x.ownState]++;
    const available = a.rows.length;
    const ownHeard = a.rows.filter(x => x.ownState === 'collect').length;

    function bars(rows, key, drillKind) {
        let map = new Map();
        for (const x of rows) {
            let name = key(x);
            if (!name)
                continue;
            let v = map.get(name) || [0, 0];
            v[1]++;
            if (x.ownState === 'collect')
                v[0]++;
            map.set(name, v);
        }
        return [...map].sort((x, y) => y[1][1] - x[1][1]).slice(0, 10).map(([k, [c, t]]) =>
            `<div class="barrow clickable" data-drill="${drillKind}" data-drill-val="${e(k)}" title="点击下钻查看 ${e(k)} 的作品">
              <span class="barrow-label">${e(k)}</span>
              <progress value="${c}" max="${t}"></progress>
              <span class="barrow-val">${c}/${t} · ${pct(c / t)}</span>
            </div>`
        ).join('') || '<p class="muted">暂无数据</p>';
    }

    $('coveragePanel').innerHTML = `<div class="coverage-grid">
      <article class="cov-card">
        <h3>我的标记分布</h3>
        <p class="cov-sub">分母为当前工作区本人已知作品（${n(a.ownSize)} 张）</p>
        ${Object.entries(a.ownCounts).map(([k, v]) => `<div class="barrow"><span class="barrow-label">${states[k]}</span><progress max="${Math.max(1, a.ownSize)}" value="${v}"></progress><span class="barrow-val">${n(v)} / ${n(a.ownSize)}</span></div>`).join('')}
      </article>
      <article class="cov-card">
        <h3>圈内热门 Top ${d} 覆盖</h3>
        <p class="cov-sub">分母为当前圈层听过人数前 ${d} 张作品</p>
        ${Object.entries(counts).map(([k, v]) => `<div class="barrow"><span class="barrow-label">${states[k]}</span><progress max="${Math.max(1, d)}" value="${v}"></progress><span class="barrow-val">${v}/${d} · ${d ? pct(v / d) : '—'}</span></div>`).join('')}
      </article>
      <article class="cov-card">
        <h3>圈层总览</h3>
        <p class="cov-sub">已知名册 ${n(a.N)} 人，完整记录 ${n(a.full)} 人</p>
        <div class="barrow"><span class="barrow-label">已听覆盖</span><progress max="${Math.max(1, available)}" value="${ownHeard}"></progress><span class="barrow-val">${n(ownHeard)}/${n(available)} · ${available ? pct(ownHeard / available) : '—'}</span></div>
        <p class="cov-sub">点击下方艺术家、年代或流派条目，可直接跳转漏听榜下钻查看。</p>
      </article>
      <article class="cov-card"><h3>按艺术家</h3><p class="cov-sub">分母为该艺术家在圈内被听过的作品数</p>${bars(a.rows, x => x.artist, 'search')}</article>
      <article class="cov-card"><h3>按年代</h3><p class="cov-sub">分母为该年代在圈内被听过的作品数</p>${bars(a.rows, x => x.year ? Math.floor(x.year / 10) * 10 + 's' : '', 'decade')}</article>
      <article class="cov-card"><h3>按流派</h3><p class="cov-sub">分母为该流派在圈内被听过的作品数</p>${bars(a.rows, x => x.genre, 'genre')}</article>
    </div>`;
}

// Linked Consensus Scatter + Live Inspector
function renderScatterInspector(r) {
    if (!r) {
        $('scatterInspector').innerHTML = '<div class="si-empty">选择图中的作品，查看评分分布。</div>';
        return;
    }
    selectedScatterId = r.id;
    $('scatterInspector').innerHTML = `
      <div>
        <div class="si-head">
          <div class="si-cover" data-cover-id="${e(r.id)}" data-compact="1">${cardCoverMarkup(r)}</div>
          <div>
            <h3 class="si-title">${e(r.title)}</h3>
            <div class="si-meta">${e(albumMetaText(r))}</div>
          </div>
        </div>
      </div>
      <div class="si-kpis">
        <div class="si-kpi"><span>友邻听过</span><b>${r.L === r.U ? n(r.L) : `${n(r.L)}–${n(r.U)}`}</b></div>
        <div class="si-kpi"><span>圈内均分</span><b>${r.avg == null ? '—' : `★ ${dec(r.avg)}`}</b></div>
        <div class="si-kpi"><span>五星占比</span><b>${pct(r.fiveRatio)}</b></div>
        <div class="si-kpi"><span>标准差 / 分歧</span><b>${dec(r.sd)}</b></div>
      </div>
      <div>${r.rated > 0 ? miniHistogramSvg(r.hist) : ''}</div>
      <button type="button" class="seal-btn sm" data-album="${e(r.id)}">展开完整友邻记录</button>
    `;
}

function renderScatter() {
    let canvas = $('scatter');
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(420, Math.round(rect.width || 800));
    const H = 270;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const css = getComputedStyle(document.documentElement);
    const muted = css.getPropertyValue('--text-subtle').trim() || '#8e8c84';
    const gridLine = css.getPropertyValue('--line-soft').trim() || '#e2ddd2';
    const amber = css.getPropertyValue('--hl-amber').trim() || '#c9962e';
    const sky = css.getPropertyValue('--hl-sky').trim() || '#5a87b5';
    const terracotta = css.getPropertyValue('--accent-primary').trim() || '#da7756';

    ctx.clearRect(0, 0, W, H);
    ctx.font = '11px "Plus Jakarta Sans", system-ui, sans-serif';

    const data = visible.filter(r => r.avg != null);
    const maxL = data.reduce((v, r) => Math.max(v, r.L), 1);
    const maxRated = data.reduce((v, r) => Math.max(v, r.rated), 1);
    const padL = 42, padR = 22, padT = 18, padB = 30;
    const scaleX = v => scatterLogScale ? Math.log1p(v) / Math.log1p(maxL) : v / maxL;
    const X = v => padL + scaleX(v) * (W - padL - padR);
    const Y = v => H - padB - ((v - 1) / 4) * (H - padT - padB);

    ctx.strokeStyle = gridLine;
    ctx.fillStyle = muted;
    ctx.lineWidth = 1;
    for (let i = 1; i <= 5; i++) {
        const y = Math.round(Y(i)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(W - padR, y);
        ctx.stroke();
        ctx.fillText(`${i}★`, 10, y + 4);
    }
    const ticks = scatterLogScale ? [0, 1, 2, 5, 10, 25, 50, 100, maxL].filter((v, idx, arr) => v <= maxL && arr.indexOf(v) === idx) : Array.from({ length: 6 }, (_, j) => Math.round((maxL * j) / 5));
    for (const v of ticks)
        ctx.fillText(String(v), X(v) - 4, H - 10);

    points = [];
    for (const r of data) {
        let x = X(r.L), y = Y(r.avg);
        let rad = 3 + 3.2 * Math.sqrt(r.rated / maxRated);
        const isHigh = r.avg >= 4.2;
        ctx.fillStyle = isHigh ? amber : sky;
        ctx.globalAlpha = isHigh ? 0.78 : 0.52;
        ctx.beginPath();
        ctx.arc(x, y, rad, 0, Math.PI * 2);
        ctx.fill();
        points.push({ x, y, rad, r });
    }

    const activePt = hoveredPoint || points.find(p => p.r.id === selectedScatterId);
    if (activePt) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = terracotta;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(activePt.x, activePt.y, activePt.rad + 3.5, 0, Math.PI * 2);
        ctx.stroke();
    }
    ctx.globalAlpha = 1;
}

// Cabinet-Style Slide-Over Specimen Inspector
function starString(rating) {
    if (rating == null)
        return '<span class="muted">未评分</span>';
    return `<span class="listener-stars" aria-label="${rating} 星">${'★'.repeat(rating)}${'☆'.repeat(5 - rating)}</span>`;
}

function evidenceDiagramSvg(r) {
    const W = 440, padL = 24, padR = 24, span = W - padL - padR;
    const xPos = v => padL + ((Math.max(1, Math.min(5, v)) - 1) / 4) * span;
    const lo = r.avgLower != null ? xPos(r.avgLower) : null;
    const hi = r.avgUpper != null ? xPos(r.avgUpper) : null;
    const avgX = r.avg != null ? xPos(r.avg) : null;
    const tqX = r.targetQuality != null ? xPos(r.targetQuality) : null;
    const ticks = [1, 2, 3, 4, 5].map(s => {
        const x = xPos(s);
        return `<line x1="${x}" y1="26" x2="${x}" y2="34" stroke="var(--line-soft)" stroke-width="1"></line>
                <text x="${x}" y="48" text-anchor="middle" fill="var(--text-subtle)" font-size="10">${s}★</text>`;
    }).join('');
    return `<div class="evidence-svg-box">
      <svg viewBox="0 0 ${W} 72" aria-label="评分证据区间标尺">
        <line x1="${padL}" y1="30" x2="${W - padR}" y2="30" stroke="var(--line-soft)" stroke-width="2" stroke-linecap="round"></line>
        ${ticks}
        ${lo != null && hi != null ? `<line class="svg-draw-line" x1="${lo}" y1="30" x2="${hi}" y2="30" stroke="var(--hl-sky)" stroke-width="5" stroke-linecap="round" opacity="0.55"></line>` : ''}
        ${tqX != null ? `<circle cx="${tqX}" cy="30" r="4.5" fill="var(--accent-primary)"></circle><text x="${tqX}" y="15" text-anchor="middle" fill="var(--accent-text)" font-size="10" font-weight="600">TSQR ${dec(r.targetQuality)}</text>` : ''}
        ${avgX != null ? `<circle cx="${avgX}" cy="30" r="4" fill="var(--hl-amber)" stroke="var(--bg-card)" stroke-width="1.5"></circle><text x="${avgX}" y="66" text-anchor="middle" fill="var(--text-main)" font-size="10" font-weight="600">观察均分 ${dec(r.avg)}</text>` : ''}
      </svg>
    </div>`;
}

function renderInspectorBody(r, a, listeners) {
    const idx = visible.findIndex(x => x.id === r.id);
    $('inspectorIndex').textContent = idx >= 0 ? `${idx + 1} / ${visible.length}` : '作品详情';
    $('inspectorPrev').disabled = idx <= 0;
    $('inspectorNext').disabled = idx < 0 || idx >= visible.length - 1;
    document.querySelectorAll('[data-imode]').forEach(btn => btn.classList.toggle('active', btn.dataset.imode === detailMode));

    const extLink = a.workspace.kind === 'real' && /^\d+$/.test(r.id)
        ? `<a class="detail-ext-link" href="https://music.douban.com/subject/${r.id}/" target="_blank" rel="noreferrer">在豆瓣打开 ${ICONS.external}</a>`
        : '';

    const heroHtml = `
      <div class="detail-hero">
        ${coverFrame(r, true)}
        <div class="detail-hero-info">
          <h2>${e(r.title)}</h2>
          <p class="detail-meta">${e(albumMetaText(r))}</p>
          <div class="detail-actions">
            ${extLink}
            <div class="row-actions">${actionButtonsHTML(r)}</div>
          </div>
        </div>
      </div>`;

    if (detailMode === 'overview') {
        const maxHist = Math.max(1, ...r.hist);
        const histHtml = [5, 4, 3, 2, 1].map(star => {
            const cnt = r.hist[star - 1];
            return `<div class="hist-row"><span class="hist-label">${star} 星</span><progress value="${cnt}" max="${maxHist}"></progress><span class="hist-count">${cnt}</span></div>`;
        }).join('');
        // BS-019: Deduplicate merged-edition rows per unique friend while surfacing edition details cleanly.
        let listenersHtml = '<p class="muted">正在读取友邻记录…</p>';
        let uniqueListenerCount = 0;
        if (listeners != null) {
            const grouped = new Map();
            for (const x of listeners) {
                const prev = grouped.get(x.user);
                if (!prev) {
                    grouped.set(x.user, { ...x, editions: [x] });
                }
                else {
                    prev.editions.push(x);
                    if (prev.observedAt < x.observedAt || (prev.observedAt === x.observedAt && x.album < prev.album)) {
                        prev.rating = x.rating;
                        prev.markedOn = x.markedOn;
                        prev.observedAt = x.observedAt;
                        prev.album = x.album;
                    }
                }
            }
            const uniqueList = [...grouped.values()].sort((x, y) => (y.rating ?? -1) - (x.rating ?? -1)
                || String(y.markedOn || '').localeCompare(String(x.markedOn || ''))
                || x.name.localeCompare(y.name));
            uniqueListenerCount = uniqueList.length;
            listenersHtml = uniqueList.length
                ? `<div class="listener-list">${uniqueList.map(x => `
                    <div class="listener-row">
                      <div>
                        <span class="listener-name">${e(x.name)}</span>
                        ${x.name !== x.user ? `<span class="listener-id">${e(x.user)}</span>` : ''}
                        ${x.editions.length > 1 ? `<span class="listener-editions">归并 ${x.editions.length} 个版本：${e(x.editions.map(ed => `${ed.album}${ed.rating ? `(${ed.rating}★)` : ''}`).join('、'))}</span>` : ''}
                      </div>
                      <div class="listener-right">
                        ${starString(x.rating)}
                        <span class="listener-date">${e(x.markedOn ?? '日期未知')}</span>
                      </div>
                    </div>`).join('')}</div>`
                : '<p class="muted">当前范围内暂无听过记录。</p>';
        }

        $('detailContent').innerHTML = `${heroHtml}
          <div class="detail-kpis">
            <div class="detail-kpi"><span>友邻听过</span><b>${r.L === r.U ? n(r.L) : `${n(r.L)}–${n(r.U)}`}</b></div>
            <div class="detail-kpi"><span>圈内均分</span><b>${r.avg == null ? '—' : `★ ${dec(r.avg)}`}</b></div>
            <div class="detail-kpi"><span>五星人数</span><b>${r.five} (${pct(r.fiveRatio)})</b></div>
            <div class="detail-kpi"><span>我的状态</span><b>${states[r.ownState]}${r.personalRating != null ? ` · ${r.personalRating}★` : ''}</b></div>
          </div>
          ${r.rated > 0 ? `<section class="detail-section"><h3>评分分布（${r.rated} 人已评分）</h3><div class="hist-list">${histHtml}</div></section>` : ''}
          <section class="detail-section" id="detailListenersSection">
            <h3>已观察唯一友邻${listeners ? `（${uniqueListenerCount} 人${uniqueListenerCount !== listeners.length ? ` · ${listeners.length} 条版本记录` : ''}）` : ''}</h3>
            ${listenersHtml}
          </section>`;
    }
    else {
        let ci = '';
        if (r.discovery && a.canEstimate && a.s > a.discoveryN) {
            let c = confidence(a.N - a.discoveryN, a.s - a.discoveryN, r.L - r.discovery, 0.05 / a.candidateCount);
            ci = `${r.discovery + c[0]}–${r.discovery + c[1]} 人（发现 ${a.discoveryN} / 验证 ${a.s - a.discoveryN}，95% 序贯保证）`;
        }
        const estimateText = r.validatedEstimate != null
            ? `${dec(r.validatedEstimate)}（独立验证）`
            : r.estimate != null ? dec(r.estimate) : '';
        const tsqrText = dec(r.targetQualityLower) === dec(r.targetQualityUpper)
            ? `${dec(r.targetQuality)}（支持度 ${pct(r.targetSupport)}）`
            : `${dec(r.targetQuality)}（支持度 ${pct(r.targetSupport)} · 区间 ${dec(r.targetQualityLower)}–${dec(r.targetQualityUpper)}）`;
        const postText = dec(r.posteriorMin) === dec(r.posteriorMax)
            ? dec(r.posterior)
            : `${dec(r.posterior)}（区间 ${dec(r.posteriorMin)}–${dec(r.posteriorMax)}）`;
        const avgText = dec(r.avgLower) === dec(r.avgUpper)
            ? `${dec(r.avg)}（${r.rated} 人评分）`
            : `${dec(r.avgLower)}–${dec(r.avgUpper)}（最多 ${r.ratedMax ?? '未知'} 人评分）`;
        $('detailContent').innerHTML = `${heroHtml}
          ${evidenceDiagramSvg(r)}
          <div class="detail-grid">
            <dl>
              <dt>条目 ID / 归并版本</dt><dd>${e(r.versions.join(', '))}</dd>
              <dt>已确认 / 确定性上界</dt><dd>${r.L}–${r.U}（名册 ${n(a.N)}）</dd>
              <dt>综合高分 (TSQR)</dt><dd>${tsqrText}</dd>
              <dt>贝叶斯收缩分 (Dirichlet)</dt><dd>${postText}</dd>
            </dl>
            <dl>
              <dt>原始均分区间</dt><dd>${avgText}</dd>
              <dt>听感苛刻度校准</dt><dd>${dec(r.relativeShrunk)}（原始相对分 ${pct(r.relative)} · ${r.relativeN} 人）</dd>
              <dt>全站人数 / 观察时间</dt><dd>${e(r.globalCount ?? '未知')} / ${e(r.globalCountAt ? r.globalCountAt.slice(0, 10) : '—')}</dd>
              ${(estimateText || ci) ? `<dt>抽样估计 / 置信序列</dt><dd>${e([estimateText, ci].filter(Boolean).join(' · '))}</dd>` : ''}
            </dl>
          </div>
          ${a.period ? `<p class="muted">时期人数 ${r.periodL}–${r.periodU}；日期不明 ${r.periodUnknownDates} 人；发行分类 ${e(r.releaseClass)}。</p>` : ''}`;
    }
}

async function detail(id) {
    let r = result?.rows.find(a => a.id === id);
    if (!r)
        return;
    const mySerial = ++detailSerial;
    detailAlbumId = id;
    detailListenersCache = null;
    const a = result;
    renderInspectorBody(r, a, null);
    if (!$('detail').open)
        $('detail').showModal();
    if (!resolveCover(r) || (view === 'rare' && r.globalCount == null))
        hydrateSingleDetail(r.id, undefined, { flushSingle: true }).then(info => {
            if (info?.globalCount != null && r.globalCount == null && result === a)
                refresh().catch(() => {});
        }).catch(() => {});

    const listeners = await call('album-listeners', {
        w: a.workspace.id,
        revision: a.workspace.revision,
        generation: a.workspace.generation,
        versions: r.versions,
        selectedIds: a.selectedIds,
    });
    if (mySerial !== detailSerial || result !== a || detailAlbumId !== id)
        return;
    listeners.sort((x, y) => (y.rating ?? -1) - (x.rating ?? -1) || String(y.markedOn || '').localeCompare(String(x.markedOn || '')) || x.name.localeCompare(y.name));
    detailListenersCache = listeners;
    if (detailMode === 'overview')
        renderInspectorBody(r, a, listeners);
}

function stepInspector(delta) {
    if (!detailAlbumId || !visible.length)
        return;
    const idx = visible.findIndex(x => x.id === detailAlbumId);
    const next = visible[idx + delta];
    if (next)
        run(() => detail(next.id));
}

function renderData() {
    let a = result;
    const batches = [...(a?.batches ?? [])].sort((left, right) => right.at.localeCompare(left.at)).slice(0, 4);
    $('batchList').innerHTML = a
        ? `<p><strong>${e($('workspace').selectedOptions[0]?.textContent || a.workspace.account)}</strong></p>${batches.map(b => {
            const label = b.source?.startsWith('douban-mv3-sync') ? b.source.includes('halted') ? '同步部分完成' : '豆瓣同步' : '导入';
            const date = new Date(b.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
            return `<p>${e(date)} · ${label} · ${n(b.count)} 条</p>`;
        }).join('')}`
        : '<p class="muted">当前尚无本地工作区。</p>';
    $('aliasList').innerHTML = a?.prefs.filter(p => p.alias).map(p => `<p class="muted">${e(p.album)} → ${e(p.alias)}</p>`).join('') || '<p class="muted">暂无手动归并</p>';
    const task = a?.tasks.find(t => t.id === 'plan');
    if (!task) {
        $('taskPanel').innerHTML = '<p class="muted">尚未创建计划。</p>';
        return;
    }
    let by = new Map(a.users.map(u => [u.id, u]));
    let ids = task.order.slice(0, task.target), complete = ids.filter(id => scopeFull(by.get(id), 'collect')).length, remaining = ids.filter(id => !scopeFull(by.get(id), 'collect'));
    $('taskPanel').innerHTML = `<p>${e(task.state)} · ${complete}/${ids.length} 已完整 · 失败标记 ${Object.keys(task.errors || {}).length}</p><progress max="${Math.max(1, ids.length)}" value="${complete}"></progress><p class="muted">种子 ${task.seed} · 下一批：${e(remaining.slice(0, 10).join(', ') || '无')}</p><div class="btn-row"><button type="button" class="quiet-btn sm" data-task="paused">暂停</button><button type="button" class="quiet-btn sm" data-task="active">恢复</button><button type="button" class="quiet-btn sm" data-task="canceled">取消</button></div><label><span>失败 / 重试用户 ID</span><input id="failedUser" class="leaf-input"></label><div class="btn-row"><button type="button" class="quiet-btn sm" data-task="fail">记录失败</button><button type="button" class="quiet-btn sm" data-task="retry">清除失败，重试</button></div>`;
}

function calc() {
    try {
        let N = +$('calcN').value, m = +$('calcM').value, s = +$('calcS').value, T = $('calcT').value === '' ? null : +$('calcT').value;
        if (N > 100000 || N < 1)
            throw Error('N 需为 1–100000');
        let p = discover(N, m, s);
        $('calcOutput').innerHTML = `<p><strong>${pct(p)} 发现概率</strong> · 遗漏 ${pct(1 - p)}${T == null ? '' : ` · 95% 未发现上界 ≤ ${unseenUpper(N, s, T)} 人`}</p>`;
    }
    catch (err) {
        $('calcOutput').textContent = err.message;
    }
}

function download(name, text, type) {
    let url = URL.createObjectURL(new Blob([text], { type }));
    let a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const exportKeys = ['id', 'title', 'artist', 'year', 'genre', 'type', 'L', 'U', 'known', 'coverage', 'rated', 'avg', 'targetQuality', 'targetQualityLower', 'targetQualityUpper', 'ratingCoverage', 'targetSupport', 'quality', 'qualityLower', 'qualityUpper', 'five', 'fiveRatio', 'bayes', 'posterior', 'posteriorSD', 'stable', 'posteriorLower90', 'relative', 'relativeN', 'relativeShrunk', 'rareFive', 'above45', 'ratedMax', 'fiveMax', 'avgLower', 'avgUpper', 'posteriorMin', 'posteriorMax', 'globalCount', 'globalCountAt', 'share', 'estimate', 'validatedEstimate', 'ownState', 'periodL', 'periodU', 'periodUnknownDates', 'releaseClass', 'releaseDate'];

function exportRows(format) {
    if (busy || !result || !committedOptions)
        return;
    let rows = visible.map(r => Object.fromEntries(exportKeys.map(k => [k, r[k] ?? null])));
    let context = { workspace: result.workspace.account, kind: result.workspace.kind, rosterComplete: result.rosterComplete, selfComplete: result.selfComplete, N: result.N, target: result.target, s: result.s, full: result.full, nonresponse: result.failures.length, options: { ...committedOptions, ...(result.period ? { period: { from: result.period.from, to: result.period.to }, rosterAt: result.period.rosterAt } : {}) }, generation: result.workspace.generation, revision: result.workspace.revision, filters: { sort: $('sort').value, min: $('min').value, minRated: $('minRated').value, type: $('type').value, search: $('search').value, flag: $('flag').value, showHidden: $('showHidden').checked, globalMax: $('globalMax').value }, view, sub, timeRange: result.timeRange, period: result.period, releaseFilter: view === 'period' ? $('releaseFilter').value : null, periodOnlyUnmarked: $('periodUnmarked').checked };
    if (format === 'json')
        download('blindspot_ranking.json', JSON.stringify({ context, rows }, null, 2), 'application/json');
    else
        download('blindspot_ranking.csv', csvEncode(rows.map(r => ({ ...r, source_kind: context.kind, roster_N: context.N, sample_s: context.s, complete_s: context.full, roster_complete: context.rosterComplete, self_complete: context.selfComplete, target_ratio: context.target.targetRatio, target_count: context.target.targetCount, reference_rating: context.target.referenceRating, mode: context.options.mode, group: context.options.group, seed: context.options.seed, period_from: context.period?.from, period_to: context.period?.to, roster_at: context.period?.rosterAt, period_scope: context.period ? 'surviving-markers' : null })), [...exportKeys, 'source_kind', 'roster_N', 'sample_s', 'complete_s', 'roster_complete', 'self_complete', 'target_ratio', 'target_count', 'reference_rating', 'mode', 'group', 'seed', 'period_from', 'period_to', 'roster_at', 'period_scope']), 'text/csv');
}

async function demo(big = false) {
    await run(async () => {
        notice('正在生成合成演示音乐库…');
        let out = await call('demo', big ? { N: 700, total: 700000, catalog: 40000, account: 'demo-700-v02' } : { account: 'demo-studio-v02' });
        $('group').value = '';
        $('scopeIDs').value = '';
        $('scopeGroups').value = '';
        $('genreFilter').value = '';
        $('mode').value = 'sample';
        setView('miss', true);
        await workspaces(out.w);
        notice(out.duplicate ? '演示库已存在，已加载本地数据。' : '演示音乐库已创建：' + n(out.records) + ' 条记录。');
    });
}

// Topbar .leaf-field Search & Keyboard Shortcuts
function syncSearchUI() {
    const hasVal = Boolean($('search').value.trim());
    $('searchWrap').classList.toggle('has-value', hasVal);
    $('searchClear').hidden = !hasVal;
}
$('search').oninput = () => {
    syncSearchUI();
    page = 0;
    if (view === 'data' || view === 'coverage')
        setView('miss', true);
    render();
};
$('searchClear').onclick = () => {
    $('search').value = '';
    syncSearchUI();
    $('search').focus();
    page = 0;
    render();
};
document.addEventListener('keydown', ev => {
    const tag = document.activeElement?.tagName;
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (ev.key === '/' && !typing && !$('detail').open) {
        ev.preventDefault();
        $('search').focus();
        $('search').select();
    }
    else if ($('detail').open && !typing) {
        if (ev.key === 'ArrowLeft') { ev.preventDefault(); stepInspector(-1); }
        else if (ev.key === 'ArrowRight') { ev.preventDefault(); stepInspector(1); }
    }
});

// Flag underline tabs, Filter drawer & Layout toggle
$('flagTabs').onclick = ev => {
    const btn = ev.target.closest('[data-flag-tab]');
    if (!btn || busy)
        return;
    $('flag').value = btn.dataset.flagTab;
    page = 0;
    render();
};
$('filterToggle').onclick = () => {
    const open = $('filterDrawer').hidden;
    $('filterDrawer').hidden = !open;
    $('filterToggle').setAttribute('aria-expanded', String(open));
};
$('viewModeList').onclick = () => {
    layoutMode = 'list';
    localStorage.setItem('blindspot-layout', 'list');
    renderTable();
};
$('viewModeGrid').onclick = () => {
    layoutMode = 'grid';
    localStorage.setItem('blindspot-layout', 'grid');
    renderTable();
};

// Coverage drill-down (BS-020: strict yearFrom/yearTo range for decades)
$('coveragePanel').onclick = ev => {
    const row = ev.target.closest('[data-drill]');
    if (!row || busy)
        return;
    const kind = row.dataset.drill, val = row.dataset.drillVal;
    if (kind === 'genre') {
        $('genreFilter').value = val;
        setView('miss', true);
        run(refresh);
    }
    else if (kind === 'decade') {
        const y = Number.parseInt(val, 10);
        if (Number.isInteger(y)) {
            $('yearFrom').value = String(y);
            $('yearTo').value = String(y + 9);
            $('search').value = '';
            syncSearchUI();
            setView('miss');
        }
    }
    else {
        $('yearFrom').value = '';
        $('yearTo').value = '';
        $('search').value = val;
        syncSearchUI();
        setView('miss');
    }
};

// Backfill page covers and global listener counts using unified cooldown, timeout, and gate abort
async function hydrateCurrentPageDetails() {
    if (!result || result.workspace.kind !== 'real')
        return;
    await doubanState.checkCooldown();
    let size = +$('pageSize').value || 25;
    const targets = visible.slice(page * size, (page + 1) * size)
        .filter(r => /^\d+$/.test(r.id) && (!resolveCover(r) || (view === 'rare' && r.globalCount == null)));
    if (!targets.length)
        return;
    hydrateAbort = new AbortController();
    let done = 0, loaded = 0, haltedErr = null;
    const updates = [];
    setSyncBanner(true, `正在补全本页详情 0 / ${targets.length}…`, 0, targets.length);
    try {
        for (const r of targets) {
            if (hydrateAbort.signal.aborted)
                break;
            if (done > 0)
                await new Promise(ok => setTimeout(ok, Math.max(MIN_DELAY_MS, 700)));
            try {
                const info = await hydrateSingleDetail(r.id, hydrateAbort.signal);
                done++;
                if (info && (info.cover || info.globalCount != null)) {
                    loaded++;
                    updates.push({ id: info.id, cover: info.cover, globalCount: info.globalCount, at: new Date().toISOString() });
                }
            }
            catch (err) {
                if (err.gateBlocked) {
                    haltedErr = err;
                    break;
                }
                done++;
            }
            setSyncBanner(true, `正在补全本页详情 ${done} / ${targets.length}…`, done, targets.length);
        }
        if (updates.length && current)
            await call('patch-albums', { w: current, updates });
    }
    finally {
        hydrateAbort = null;
        setSyncBanner(false);
    }
    if (updates.length)
        await refresh();
    else
        renderTable();
    if (haltedErr)
        throw haltedErr;
    notice(loaded ? `已补全并保存 ${loaded} 张作品的封面与全站人数。` : '未能获取到新详情，请确认已在当前浏览器登录豆瓣。');
}
$('hydrateCoversBtn').onclick = () => run(hydrateCurrentPageDetails);
$('rareHydrateBtn').onclick = () => run(hydrateCurrentPageDetails);

// Inspector controls
$('inspectorPrev').onclick = () => stepInspector(-1);
$('inspectorNext').onclick = () => stepInspector(1);
$('inspectorModes').onclick = ev => {
    const btn = ev.target.closest('[data-imode]');
    if (!btn || !detailAlbumId || !result)
        return;
    detailMode = btn.dataset.imode;
    const r = result.rows.find(x => x.id === detailAlbumId);
    if (r)
        renderInspectorBody(r, result, detailListenersCache);
};

// Period, navigation, filters
$('halfYear').onclick = () => { setPeriodPreset(6); run(refresh); };
$('oneYear').onclick = () => { setPeriodPreset(12); run(refresh); };
$('periodApply').onclick = () => run(refresh);
$('rosterSnapshot').onchange = () => run(refresh);
$('releaseFilter').onchange = $('periodUnmarked').onchange = () => { page = 0; render(); };
setPeriodPreset(6);
syncSortOptions(true);
$('importTime').value = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

document.querySelectorAll('[data-view]').forEach(b => b.onclick = () => setView(b.dataset.view));
$('goData').onclick = () => setView('data');
$('startDemo').onclick = $('demoSmall').onclick = () => demo(false);
$('demoLarge').onclick = () => demo(true);

$('workspace').onchange = () => run(async () => {
    current = $('workspace').value;
    clearProjection();
    resetScope();
    localStorage.setItem('blindspot-workspace', current);
    if (workspaceList.find(w => w.id === current)?.kind === 'real')
        $('mode').value = 'all';
    let controlsErr = null;
    try {
        await loadDoubanControls('all');
    }
    catch (err) {
        controlsErr = err;
    }
    if (current)
        await refresh();
    notice(controlsErr ? (controlsErr.message || String(controlsErr)) : '', Boolean(controlsErr));
});

$('scopeCircle').onchange = () => run(async () => {
    for (const id of ['group', 'scopeIDs', 'scopeGroups', 'rosterSnapshot'])
        $(id).value = '';
    $('mode').value = 'all';
    syncCircleActions();
    page = 0;
    await refresh();
});
$('doubanViewCircle').onclick = () => run(async () => {
    resetScope();
    const firstCircle = savedCirclesList[0];
    $('scopeCircle').value = firstCircle ? `circle:${firstCircle.id}` : (recentCircle?.ids.length ? 'recent' : 'all');
    syncCircleActions();
    $('mode').value = 'all';
    setView('miss', true);
    await refresh();
});
$('selfEvidenceBtn').onclick = () => {
    $('doubanSelfWishDo').checked = true;
    $('doubanSyncMode').value = 'smart';
    setView('data');
    updateReusePreview();
    notice('已准备好为本人全量补全听过/想听/在听记录（默认使用列表模式），点「开始同步」即可。');
};
$('extendCircleBtn').onclick = () => {
    const val = $('scopeCircle').value;
    const circle = savedCirclesList.find(c => `circle:${c.id}` === val);
    if (!circle)
        return;
    const preset = circle.kind === 'custom' ? 'custom' : circle.kind === 'all' ? 'all-full' : 'quick';
    applyDoubanPreset(preset);
    if (circle.kind === 'custom') {
        const ws = workspaceList.find(w => w.id === current && w.kind === 'real');
        if (ws?.self) {
            const byId = new Map((result?.users || []).map(u => [u.id, u.name || u.id]));
            customDrafts.set(ws.self, circle.userIds.map(id => ({ id, name: byId.get(id) || id })));
            pickerOwner = ws.self;
            renderDoubanPeople();
        }
    }
    else if (circle.kind === 'quick' || circle.kind === 'recent') {
        $('doubanContactLimit').value = String(circle.userIds.length || 10);
    }
    if (circle.targetPages > 0) {
        $('doubanAllPages').checked = false;
        $('doubanMaxPages').value = String(circle.targetPages);
    }
    else if (circle.kind !== 'all') {
        $('doubanAllPages').checked = true;
    }
    $('doubanSyncMode').value = 'smart';
    updateDoubanPlan();
    syncDoubanBudgetField();
    updateReusePreview();
    setView('data');
    notice(`已载入圈子「${circle.name}」，调大页数（如 20→50）后点「开始同步」即可从断点接续加深。`);
};
$('renameCircleBtn').onclick = () => run(async () => {
    const val = $('scopeCircle').value;
    const circle = savedCirclesList.find(c => `circle:${c.id}` === val);
    if (!circle || !current)
        return;
    const nextName = prompt('为这个圈子设置新名称：', circle.name);
    if (!nextName || !nextName.trim())
        return;
    await renameSavedCircle(current, circle.id, nextName);
    await loadDoubanControls(val);
    notice('圈子名称已更新。');
});
$('deleteCircleBtn').onclick = () => run(async () => {
    const val = $('scopeCircle').value;
    const circle = savedCirclesList.find(c => `circle:${c.id}` === val);
    if (!circle || !current)
        return;
    await deleteSavedCircle(current, circle.id);
    $('scopeCircle').value = 'all';
    await loadDoubanControls('all');
    await refresh();
    notice(`已移除圈子视图「${circle.name}」（底层已同步音乐记录保留在主库中）。`);
});

for (const id of ['mode', 'group', 'sample', 'seed', 'wish', 'doing', 'scopeIDs', 'scopeGroups', 'scopeLogic', 'genreFilter', 'targetRatio', 'referenceRating'])
    $(id).onchange = () => run(async () => { page = 0; await refresh(); });
$('highTuneToggle').onclick = () => {
    const nextOpen = $('highTunePanel').hidden;
    $('highTunePanel').hidden = !nextOpen;
    $('highTuneToggle').setAttribute('aria-expanded', String(nextOpen));
    $('highTuneToggle').textContent = nextOpen ? '收起参数' : '微调参数';
};
document.querySelectorAll('[data-high-mode]').forEach(btn => {
    btn.onclick = () => run(async () => {
        const mode = btn.dataset.highMode;
        if (mode === 'balanced') {
            $('targetRatio').value = '30';
            $('referenceRating').value = '4';
            $('minRated').value = '2';
            $('minRated').dataset.presetOwned = '1';
            $('sort').value = 'targetQuality';
            page = 0;
            await refresh();
        }
        else if (mode === 'popular') {
            $('targetRatio').value = '80';
            $('referenceRating').value = '4';
            $('minRated').value = String(popularMinRated(result?.N));
            $('minRated').dataset.presetOwned = '1';
            $('sort').value = 'targetQuality';
            page = 0;
            await refresh();
        }
        else if (mode === 'bayes') {
            $('sort').value = 'posterior';
            if ($('minRated').dataset.presetOwned === '1' || Number($('minRated').value) === 0) {
                $('minRated').value = '2';
                $('minRated').dataset.presetOwned = '1';
            }
            page = 0;
            render();
        }
    });
});
$('highResetBtn').onclick = () => run(async () => {
    $('targetRatio').value = '30';
    $('referenceRating').value = '4';
    $('minRated').value = '2';
    $('minRated').dataset.presetOwned = '1';
    $('sort').value = 'targetQuality';
    page = 0;
    await refresh();
});
$('moreSample').onclick = () => { $('sample').value = Math.min(result?.N || 100000, (+$('sample').value || 0) + 20); run(async () => { page = 0; await refresh(); }); };
for (const id of ['sort', 'min', 'yearFrom', 'yearTo', 'minRated', 'type', 'flag', 'showHidden', 'globalMax'])
    $(id).onchange = () => {
        if (id === 'minRated')
            delete $('minRated').dataset.presetOwned;
        page = 0;
        render();
    };
$('pageSize').onchange = () => { page = 0; renderTable(); };
$('prev').onclick = () => { if (!busy && result) { page = Math.max(0, page - 1); renderTable(); } };
$('next').onclick = () => { if (!busy && result) { page++; renderTable(); } };
$('exportCSV').onclick = () => exportRows('csv');
$('exportJSON').onclick = () => exportRows('json');

async function toggleFlag(id, flagName) {
    let r = result.rows.find(a => a.id === id);
    if (!r)
        return;
    let flags = { ...r.flags, [flagName]: !r.flags[flagName] };
    await mutate(current, 'prefs', r.id, { flags }, result.workspace.revision, result.workspace.generation);
    await refresh();
    if ($('detail').open && detailAlbumId === id) {
        const updated = result?.rows.find(a => a.id === id);
        if (updated)
            renderInspectorBody(updated, result, detailListenersCache);
    }
}

function handleInteractiveClick(ev) {
    if (busy || !result)
        return;
    let flagBtn = ev.target.closest('button[data-flag]');
    if (flagBtn) {
        ev.stopPropagation();
        run(() => toggleFlag(flagBtn.dataset.id, flagBtn.dataset.flag));
        return;
    }
    let albumTarget = ev.target.closest('[data-album]');
    if (albumTarget)
        run(() => detail(albumTarget.dataset.album));
}
$('spotlight').onclick = handleInteractiveClick;
$('rows').onclick = handleInteractiveClick;
$('gridCards').onclick = handleInteractiveClick;
$('scatterInspector').onclick = handleInteractiveClick;
$('detailContent').onclick = ev => {
    if (busy || !result)
        return;
    let flagBtn = ev.target.closest('button[data-flag]');
    if (flagBtn)
        run(() => toggleFlag(flagBtn.dataset.id, flagBtn.dataset.flag));
};
$('detail').addEventListener('close', () => { detailAlbumId = null; detailListenersCache = null; });
$('detail').addEventListener('click', ev => { if (ev.target === $('detail')) $('detail').close(); });

// Consensus scatter interaction
$('tabs').onclick = ev => {
    if (busy || !result)
        return;
    let b = ev.target.closest('button[data-sub]');
    if (!b)
        return;
    sub = b.dataset.sub;
    if (sub === 'low' && +$('min').value < 5)
        $('min').value = 5;
    document.querySelectorAll('[data-sub]').forEach(a => a.classList.toggle('active', a === b));
    syncSortOptions(true);
    page = 0;
    render();
};
$('scatterScaleBtn').onclick = () => {
    scatterLogScale = !scatterLogScale;
    $('scatterScaleBtn').textContent = scatterLogScale ? '对数横轴' : '线性横轴';
    if (result && view === 'consensus')
        renderScatter();
};

function nearestPoint(ev) {
    let c = $('scatter'), rect = c.getBoundingClientRect();
    let x = ev.clientX - rect.left, y = ev.clientY - rect.top;
    let best = null, dist = 16;
    for (const p of points) {
        let d = Math.hypot(x - p.x, y - p.y);
        if (d < dist) { best = p; dist = d; }
    }
    return best;
}
$('scatter').onmousemove = ev => {
    if (!result || view !== 'consensus')
        return;
    const best = nearestPoint(ev);
    if (best !== hoveredPoint) {
        hoveredPoint = best;
        renderScatter();
        if (best)
            renderScatterInspector(best.r);
    }
    $('scatterInfo').textContent = best
        ? `${best.r.title} · ${best.r.L} 人 · ★ ${dec(best.r.avg)}`
        : '悬停或点击散点聚焦作品';
};
$('scatter').onmouseleave = () => {
    if (hoveredPoint) {
        hoveredPoint = null;
        renderScatter();
        $('scatterInfo').textContent = '悬停或点击散点聚焦作品';
    }
};
$('scatter').onclick = ev => {
    if (busy || !result)
        return;
    const best = nearestPoint(ev);
    if (best) {
        selectedScatterId = best.r.id;
        renderScatter();
        renderScatterInspector(best.r);
        run(() => detail(best.r.id));
    }
};

// Import / Backup / Workspace / Advanced tools
$('importBtn').onclick = () => run(async () => {
    let f = $('importFile').files[0];
    if (!f)
        throw Error('请选择文件');
    if (!$('authorized').checked)
        throw Error('需要确认数据使用权限');
    let format = f.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
    let opts = {};
    if (format === 'csv') {
        opts = {
            account: $('account').value.trim(),
            self: $('selfID').value.trim(),
            at: (() => {
                const t = new Date($('importTime').value);
                if (!Number.isFinite(t.getTime()))
                    throw Error('请填写有效观察时间');
                return t.toISOString();
            })(),
        };
        if (!opts.account || !opts.self)
            throw Error('CSV 需填写账户和本人 ID');
    }
    notice('正在验证并导入…');
    const expectedWorkspaces = (await listWorkspaces()).map(({ id, revision, generation }) => ({ id, revision, generation }));
    let out = await call('import', { format, text: await readInput('importFile'), options: opts, expectedWorkspaces });
    $('group').value = '';
    $('scopeIDs').value = '';
    $('scopeGroups').value = '';
    $('genreFilter').value = '';
    $('mode').value = 'all';
    await workspaces(out.w);
    notice(out.duplicate ? '同一批次已导入，未重复写入。' : `已提交 ${n(out.records)} 条关系。`);
});

$('diagnose').onclick = () => run(async () => {
    let f = $('htmlFile').files[0];
    if (!f)
        throw Error('请选择本地 HTML 文件');
    if (!$('authorized').checked)
        throw Error('请先确认有权使用该数据');
    let r = inspectHTML(await readInput('htmlFile', 8 * 1024 * 1024));
    $('diagOutput').textContent = JSON.stringify({ ...r, records: r.records.slice(0, 15), matched: r.records.length }, null, 2);
});
for (const id of ['calcN', 'calcM', 'calcS', 'calcT'])
    $(id).oninput = calc;

$('backup').onclick = () => run(async () => {
    if (!result)
        throw Error('无工作区');
    let raw = await call('export', { w: result.workspace.id, revision: result.workspace.revision, generation: result.workspace.generation });
    download('blindspot_archive.json', JSON.stringify(raw), 'application/json');
});

$('deleteWorkspace').onclick = () => run(async () => {
    if (!result)
        throw Error('无工作区');
    if (!confirm('永久删除 ' + result.workspace.account + '（版本 ' + result.workspace.revision + '）的数据？建议先备份。'))
        return;
    await withDoubanLock(async () => {
        await removeWorkspace(result.workspace.id, result.workspace.revision, result.workspace.generation);
        await doubanState.remove(result.workspace.id);
    });
    clearProjection();
    current = '';
    resetScope();
    await workspaces();
    notice('工作区已删除。');
});

$('setGroup').onclick = () => run(async () => {
    if (!result)
        throw Error('无工作区');
    let id = $('groupUser').value.trim();
    if (!result.users.some(u => u.id === id && u.id !== result.workspace.self))
        throw Error('未找到友邻 ID');
    await mutate(current, 'users', id, { group: $('groupName').value.trim(), groupOverride: $('groupName').value.trim() }, result.workspace.revision, result.workspace.generation);
    await refresh();
    notice('圈层已更新。');
});

$('setTags').onclick = () => run(async () => {
    if (!result)
        throw Error('无工作区');
    let id = $('groupUser').value.trim();
    if (!result.users.some(u => u.id === id && id !== result.workspace.self))
        throw Error('未找到友邻');
    let tags = split($('groupTags').value);
    await mutate(current, 'users', id, { groups: tags, groupsOverride: tags }, result.workspace.revision, result.workspace.generation);
    await refresh();
    notice('附加圈层已保存。');
});

$('setAlias').onclick = () => run(async () => {
    if (!result)
        throw Error('无工作区');
    let from = $('aliasFrom').value.trim(), to = $('aliasTo').value.trim();
    if (!result.albumOptions.some(a => a.id === from) || (to && (!result.albumOptions.some(a => a.id === to) || from === to)))
        throw Error('版本 ID 不存在或相同');
    await mutate(current, 'prefs', from, { alias: to || null }, result.workspace.revision, result.workspace.generation);
    await refresh();
    notice('版本归并已更新。');
});

$('createTask').onclick = () => run(async () => {
    if (!result)
        throw Error('无工作区');
    let old = result.tasks.find(t => t.id === 'plan'), o = committedOptions;
    if (o.rosterAt)
        throw Error('请切换回当前名册后再创建计划');
    let scope = normalizeTaskScope({ group: o.group, groups: o.groups, groupMode: o.groupMode, userIds: o.userIds });
    let target = Math.max(1, Math.floor(+$('taskSize').value || 1)), plan;
    if (old && old.state !== 'canceled') {
        if (JSON.stringify(old.scope) !== JSON.stringify(scope) || old.seed !== o.seed)
            throw Error('现有计划范围或种子不同；请先取消旧计划再创建');
        plan = { ...old, target: Math.min(old.order.length, Math.max(old.target, target)) };
    }
    else {
        let scoped = scopedOptions(o);
        let order = samplePlan(result.users.filter(u => matchesUser(u, scoped)), result.workspace.self, '', o.seed).filter(id => !scopeFull(result.users.find(u => u.id === id), 'collect'));
        plan = { seed: o.seed, group: o.group, scope, order, target: Math.min(target, order.length), state: 'active', errors: {}, created: new Date().toISOString() };
    }
    await mutate(current, 'tasks', 'plan', plan, result.workspace.revision, result.workspace.generation);
    await refresh();
    notice('导入计划已保存。');
});

$('taskPanel').onclick = ev => {
    let b = ev.target.closest('[data-task]');
    if (!b)
        return;
    run(async () => {
        let task = result.tasks.find(t => t.id === 'plan'), action = b.dataset.task, patch = {};
        if (action === 'fail' || action === 'retry') {
            let id = $('failedUser').value.trim();
            if (!task.order.includes(id))
                throw Error('该 ID 不在计划内');
            let errors = { ...task.errors };
            if (action === 'fail')
                Object.defineProperty(errors, id, { value: { at: new Date().toISOString(), reason: '用户记录的访问/导入失败' }, enumerable: true, configurable: true, writable: true });
            else
                delete errors[id];
            patch = { errors };
        }
        else {
            if (task.state === 'canceled' && action !== 'canceled')
                throw Error('计划已取消；请创建新计划');
            patch = { state: action };
        }
        await mutate(current, 'tasks', 'plan', patch, result.workspace.revision, result.workspace.generation);
        await refresh();
    });
};

let prefixResult = null;
$('prefixRun').onclick = () => run(async () => {
    const f = $('prefixFile').files[0];
    if (!f)
        throw Error('请选择评分证据文件');
    if (!$('authorized').checked)
        throw Error('需要确认数据使用权限');
    prefixResult = null;
    $('prefixExport').disabled = true;
    const raw = JSON.parse(await readInput('prefixFile'));
    prefixResult = await call('prefix-rank', { raw, options: { queryKind: $('prefixKind').value, goal: $('prefixGoal').value, targetRatio: numericInput('prefixTargetRatio', 1, 100) / 100, referenceRating: numericInput('prefixReferenceRating', 1, 5), k: Number($('prefixK').value), minRated: Number($('prefixMinRated').value), qualityBudget: 0.5, selection: $('prefixSelection').value, epsilon: Number($('prefixEpsilon').value) } });
    const p = prefixResult;
    $('prefixOutput').textContent = JSON.stringify({ kind: p.kind, queryKind: p.queryKind, certificate: p.certificate, goal: p.goal, N: p.N, records: p.records, exactTopK: p.exactTopK, withinTolerance: p.withinTolerance, cutoff: p.cutoff, competitor: p.competitor, unseenUpper: p.unseenUpper, selection: p.selection, optimalGap: p.optimalGap, top: p.top.slice(0, 30).map(id => p.rows.find(r => r.id === id)).map(r => ({ id: r.id, title: r.title, score: r.score, lower: r.lower, upper: r.upper, rated: r.rated, ratedMax: r.ratedMax, L: r.L, U: r.U })) }, null, 2);
    $('prefixExport').disabled = false;
});
$('prefixExport').onclick = () => { if (prefixResult) download('blindspot_prefix_ranking.json', JSON.stringify(prefixResult, null, 2), 'application/json'); };
$('posteriorTop').onclick = () => run(async () => {
    if (!result || !visible.length)
        throw Error('无候选');
    if (result.priorModel.strength <= 0)
        throw Error('候选后验概率需要正先验');
    if (visible.length > 2000)
        throw Error('请先筛选至最多 2000 个候选');
    const p = await call('posterior-top-k', { rows: visible.map(r => ({ id: r.id, hist: r.hist })), prior: result.priorModel, options: { k: Math.min(50, visible.length), draws: 512, seed: 42 } });
    download('blindspot_posterior_topk.json', JSON.stringify({ context: { scope: result.scope, N: result.N, s: result.s, kind: result.workspace.kind, account: result.workspace.account, prior: result.priorModel }, ...p }, null, 2), 'application/json');
    notice('已导出当前筛选候选的 Top-K 后验概率。');
});
$('classicalRun').onclick = () => run(async () => {
    if (!current)
        throw Error('请先选择工作区');
    if (!$('authorized').checked)
        throw Error('需要确认数据使用权限');
    const f = $('classicalFile').files[0];
    if (!f)
        throw Error('请选择作品关系文件');
    let data = await call('classical-coverage', { w: current, mapping: JSON.parse(await readInput('classicalFile')), options: committedOptions ?? options() });
    download('blindspot_classical_coverage.json', JSON.stringify(data, null, 2), 'application/json');
    notice('已导出古典作品覆盖关系。');
});
$('boundaryRun').onclick = () => run(async () => {
    const f = $('boundaryFile').files[0];
    if (!f || !$('authorized').checked)
        throw Error('请选择文件并确认授权');
    const raw = JSON.parse(await readInput('boundaryFile'));
    const r = await call('rating-boundaries', { raw, options: { strategy: $('boundaryStrategy').value, hints: raw.hints || {} } });
    const { observedRecords, ...summary } = r;
    $('boundaryOutput').textContent = JSON.stringify({ ...summary, observedRecordCount: observedRecords.length }, null, 2);
});
$('demoClassical').onclick = () => run(async () => {
    const out = await call('demo', { N: 10, total: 50000, catalog: 20000, account: 'demo-ten-v04' });
    $('group').value = '';
    $('scopeGroups').value = '';
    $('genreFilter').value = '';
    $('scopeIDs').value = Array.from({ length: 10 }, (_, i) => 'f' + i).join(',');
    $('mode').value = 'all';
    $('minRated').value = 2;
    setView('high', true);
    await workspaces(out.w, true);
    notice('已创建 10 位合成友邻小圈层演示。');
});

// Douban sync settings and locally saved progress.
const doubanPresets = {
    quick: { budget: 400, delay: DEFAULT_DELAY_MS },
    custom: { budget: 3000, delay: DEFAULT_DELAY_MS },
    'all-full': { budget: 10000, delay: 1100 },
};
let doubanPreset = 'quick';
let syncFormTouched = false;
let manualDoubanBudget = false;
const doubanRanges = new Map();
const customDrafts = new Map();
let pickerOwner = '', pickerPeople = [], pickerSerial = 0;
const selectedDoubanPeople = () => customDrafts.get(pickerOwner) ?? [];

function showPickerMessage(message = '') {
    $('doubanPeopleMessage').hidden = !message;
    $('doubanPeopleMessage').textContent = message;
}

function renderDoubanPeople() {
    const chosen = selectedDoubanPeople();
    const included = new Set(chosen.map(user => user.id));
    const names = new Map();
    for (const user of chosen)
        names.set(user.name, (names.get(user.name) ?? 0) + 1);
    const query = $('doubanPeopleQuery').value.trim().toLowerCase();
    const matches = query ? pickerPeople.filter(user => !included.has(user.id)
        && (user.id.toLowerCase().includes(query) || user.name.toLowerCase().includes(query))).slice(0, 8) : [];
    const limitHint = chosen.length < MIN_CUSTOM_USERS ? `，至少选 ${MIN_CUSTOM_USERS} 位` : '';
    $('doubanPeopleCount').textContent = `已选 ${chosen.length} / ${MAX_CUSTOM_USERS}${limitHint}`;
    $('doubanPeopleMatches').hidden = !matches.length;
    $('doubanPeopleMatches').innerHTML = matches.map(user => `<button type="button" class="quiet-btn sm" data-pick-user="${e(user.id)}"${busy ? ' disabled' : ''}><span>${e(user.name)}</span>${user.name === user.id ? '' : `<small>${e(user.id)}</small>`}</button>`).join('');
    $('doubanPeopleChosen').hidden = !chosen.length;
    $('doubanPeopleChosen').innerHTML = chosen.map(user => {
        const label = names.get(user.name) > 1 ? `${user.name} · ${user.id}` : user.name;
        return `<button type="button" class="bm-pill active" data-remove-user="${e(user.id)}" title="${e(user.id)}" aria-label="移除 ${e(user.name)}（${e(user.id)}）"${busy ? ' disabled' : ''}>${e(label)} ×</button>`;
    }).join('');
}

async function loadDoubanPeople() {
    const serial = ++pickerSerial;
    const workspace = workspaceList.find(w => w.id === current && w.kind === 'real');
    const owner = workspace?.self ?? '';
    if (owner !== pickerOwner) {
        pickerOwner = owner;
        pickerPeople = [];
        $('doubanPeopleQuery').value = '';
        showPickerMessage();
    }
    renderDoubanPeople();
    const workspaces = workspaceList.filter(w => w.kind === 'real' && w.self === owner);
    const custom = workspaces.find(w => w.account === customDoubanAccount(owner));
    const recentWs = recentDoubanAccount(owner);
    const following = workspaces.find(w => w.account === `douban-${owner}`)
        ?? workspaces.find(w => w.rosterComplete && w !== custom && w.account !== recentWs)
        ?? workspaces.find(w => w.account === recentWs)
        ?? workspaces.find(w => w !== custom);
    const [contacts, saved] = await Promise.all([
        following ? listWorkspacePeople(following.id).catch(() => []) : [],
        custom && !customDrafts.has(owner) ? listWorkspacePeople(custom.id).catch(() => []) : [],
    ]);
    if (serial !== pickerSerial)
        return;
    pickerPeople = contacts.filter(user => user.id !== owner);
    if (!customDrafts.has(owner))
        customDrafts.set(owner, saved.filter(user => user.id !== owner).slice(0, MAX_CUSTOM_USERS));
    renderDoubanPeople();
}

function addDoubanPerson(user) {
    const selected = selectedDoubanPeople();
    if (user.id === pickerOwner)
        return showPickerMessage('请选择其他豆瓣用户。');
    if (selected.some(person => person.id === user.id))
        return showPickerMessage('这位用户已经加入。');
    if (selected.length >= MAX_CUSTOM_USERS)
        return showPickerMessage(`最多选 ${MAX_CUSTOM_USERS} 位用户。`);
    customDrafts.set(pickerOwner, [...selected, user]);
    $('doubanPeopleQuery').value = '';
    showPickerMessage();
    renderDoubanPeople();
    $('doubanPeopleQuery').focus();
}

function addEnteredDoubanPerson() {
    const text = $('doubanPeopleQuery').value.trim();
    if (!text)
        return showPickerMessage('输入昵称、豆瓣 ID 或主页链接。');
    const id = parseCustomDoubanUser(text);
    const exact = pickerPeople.find(user => user.id === id);
    const names = pickerPeople.filter(user => user.name.toLowerCase() === text.toLowerCase());
    if (!exact && names.length > 1)
        return showPickerMessage('有同名用户，请从搜索结果里选一位。');
    if (!exact && !names.length && !id)
        return showPickerMessage('关注名单里没找到这个昵称，可以用豆瓣 ID 或主页链接加入。');
    addDoubanPerson(exact ?? names[0] ?? { id, name: id });
}

$('doubanPeopleQuery').oninput = () => { showPickerMessage(); renderDoubanPeople(); };
$('doubanPeopleQuery').onkeydown = event => {
    if (event.key === 'Enter') {
        event.preventDefault();
        addEnteredDoubanPerson();
    }
};
$('doubanAddUser').onclick = addEnteredDoubanPerson;
$('doubanPeopleMatches').onclick = event => {
    const id = event.target.closest('button[data-pick-user]')?.dataset.pickUser;
    const user = pickerPeople.find(person => person.id === id);
    if (user)
        addDoubanPerson(user);
};
$('doubanPeopleChosen').onclick = event => {
    const id = event.target.closest('button[data-remove-user]')?.dataset.removeUser;
    if (!id)
        return;
    customDrafts.set(pickerOwner, selectedDoubanPeople().filter(user => user.id !== id));
    showPickerMessage();
    renderDoubanPeople();
    $('doubanPeopleQuery').focus();
};

function updateDoubanPlan() {
    const all = doubanPreset === 'all-full';
    const custom = doubanPreset === 'custom';
    const ratingPrefix = $('doubanSortOrder').value !== 'time';
    const sampleAll = $('doubanSampleAll').checked;
    const allPages = ratingPrefix || $('doubanAllPages').checked;
    $('doubanSampleSetup').hidden = !all;
    $('doubanSampleSizeWrap').hidden = $('doubanSampleSeedWrap').hidden = sampleAll;
    $('doubanContactLimitWrap').hidden = all || custom;
    $('doubanAccountWrap').hidden = custom;
    $('doubanPeoplePicker').hidden = !custom;
    $('doubanRangeSetup').hidden = false;
    $('doubanAllPagesWrap').hidden = ratingPrefix;
    $('doubanMaxPagesWrap').hidden = allPages;
}
function recommendedDoubanBudget(settings = null) {
    const preset = settings
        ? (settings.selectedUsers?.length ? 'custom' : (settings.contactLimit ?? 0) > 0 ? 'quick' : 'all-full')
        : doubanPreset;
    const sortOrder = settings?.sortOrder ?? $('doubanSortOrder').value;
    const selfReserve = 120;
    const starPages = sortOrder === 'rating-5' ? 6 : sortOrder === 'rating-4' ? 15 : 0;
    if (preset === 'all-full') {
        const sampleAll = settings ? !(settings.sampleSize > 0) : $('doubanSampleAll').checked;
        if (sampleAll && !starPages)
            return 10000;
        if (sampleAll && starPages)
            return Math.min(10000, 700 * starPages + selfReserve);
        const s = settings?.sampleSize ?? Math.max(1, Math.min(2000, Math.floor(+$('doubanSampleSize').value || 30)));
        const allPages = settings ? settings.maxPagesPerStatus === 0 : $('doubanAllPages').checked;
        const perFriend = starPages || (allPages ? 40 : Math.max(1, Math.min(2000, Math.floor(+$('doubanMaxPages').value || DEFAULT_RECENT_PAGES))));
        return Math.max(600, Math.min(10000, s * perFriend + selfReserve));
    }
    const allPages = settings ? settings.maxPagesPerStatus === 0 : $('doubanAllPages').checked;
    const maxPages = starPages || (settings
        ? (settings.maxPagesPerStatus || 120)
        : (allPages ? 120 : Math.max(1, Math.min(2000, Math.floor(+$('doubanMaxPages').value || DEFAULT_RECENT_PAGES)))));
    if (preset === 'custom') {
        const count = settings?.selectedUsers?.length ?? Math.max(MIN_CUSTOM_USERS, selectedDoubanPeople().length);
        return Math.max(600, Math.min(10000, count * maxPages + selfReserve));
    }
    const contacts = settings?.contactLimit ?? Math.max(1, Math.min(2000, Math.floor(+$('doubanContactLimit').value || 10)));
    const needed = Math.ceil(contacts / 20) + 1 + contacts * maxPages + selfReserve;
    return Math.max(500, Math.min(10000, needed));
}

function syncDoubanBudgetField(force = false) {
    if (!force && manualDoubanBudget)
        return;
    $('doubanBudget').value = String(recommendedDoubanBudget());
}

function persistDoubanPreferences() {
    const count = Number($('doubanContactLimit').value);
    if (Number.isSafeInteger(count) && count >= 1 && count <= 2000)
        localStorage.setItem('blindspot-douban-contact-count', String(count));
    const pages = Number($('doubanMaxPages').value);
    if (Number.isSafeInteger(pages) && pages >= 1 && pages <= 2000)
        localStorage.setItem('blindspot-douban-max-pages', String(pages));
    localStorage.setItem('blindspot-douban-all-pages', $('doubanAllPages').checked ? '1' : '0');
}

function hydrateSyncFormFromSettings(settings = {}) {
    const preset = settings.selectedUsers?.length ? 'custom'
        : (settings.contactLimit ?? 0) > 0 ? 'quick' : 'all-full';
    if (preset !== doubanPreset) {
        doubanPreset = preset;
        document.querySelectorAll('[data-preset]').forEach(button => {
            const active = button.dataset.preset === preset;
            button.classList.toggle('active', active);
            button.setAttribute('aria-pressed', String(active));
        });
    }
    if (preset === 'quick' && settings.contactLimit > 0)
        $('doubanContactLimit').value = String(settings.contactLimit);
    if (preset === 'all-full') {
        const sampleAll = !(settings.sampleSize > 0);
        $('doubanSampleAll').checked = sampleAll;
        if (settings.sampleSize > 0)
            $('doubanSampleSize').value = String(settings.sampleSize);
        if (Number.isSafeInteger(settings.sampleSeed))
            $('doubanSampleSeed').value = String(settings.sampleSeed);
    }
    $('doubanAllPages').checked = settings.maxPagesPerStatus === 0;
    if (settings.maxPagesPerStatus > 0)
        $('doubanMaxPages').value = String(settings.maxPagesPerStatus);
    if (settings.sortOrder)
        $('doubanSortOrder').value = settings.sortOrder;
    $('doubanBudget').value = String(Math.max(settings.budgetLimit || 400, recommendedDoubanBudget(settings)));
    if (Number.isFinite(settings.delayMs))
        $('doubanDelay').value = String(Math.max(MIN_DELAY_MS, settings.delayMs));
    if (settings.pageMode)
        $('doubanPageMode').value = settings.pageMode;
    if (settings.syncMode)
        $('doubanSyncMode').value = settings.syncMode;
    $('doubanSelfWishDo').checked = settings.includeSelfWishDo !== false;
    updateDoubanPlan();
    updateReusePreview();
    updateSampleEstimate();
}

function applyDoubanPreset(key) {
    syncFormTouched = true;
    if (key === doubanPreset)
        return;
    doubanRanges.set(doubanPreset, { pages: $('doubanMaxPages').value, all: $('doubanAllPages').checked });
    doubanPreset = key;
    document.querySelectorAll('[data-preset]').forEach(button => {
        const active = button.dataset.preset === key;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
    });
    const p = doubanPresets[key];
    const range = doubanRanges.get(key) ?? {
        pages: key === 'quick' ? ($('doubanMaxPages').value || DEFAULT_RECENT_PAGES) : DEFAULT_RECENT_PAGES,
        all: key === 'all-full',
    };
    $('doubanMaxPages').value = range.pages;
    $('doubanAllPages').checked = range.all;
    manualDoubanBudget = false;
    $('doubanBudget').value = String(Math.max(p.budget, recommendedDoubanBudget()));
    $('doubanDelay').value = p.delay;
    updateDoubanPlan();
    updateSampleEstimate();
    pendingSync = selectPendingTask(allPendingTasks, workspaceList.find(w => w.id === current));
    updateSyncActions();
    if (key === 'custom')
        loadDoubanPeople().catch(() => {});
}
document.querySelectorAll('[data-preset]').forEach(button => { button.onclick = () => applyDoubanPreset(button.dataset.preset); });
$('doubanAllPages').onchange = () => {
    syncFormTouched = true;
    persistDoubanPreferences();
    updateDoubanPlan();
    syncDoubanBudgetField();
    updateSyncActions();
    updateReusePreview();
    updateSampleEstimate();
};
$('doubanMaxPages').onchange = () => {
    syncFormTouched = true;
    persistDoubanPreferences();
    syncDoubanBudgetField();
    updateSyncActions();
    updateReusePreview();
};
$('doubanSortOrder').onchange = () => {
    syncFormTouched = true;
    updateDoubanPlan();
    syncDoubanBudgetField();
    updateSampleEstimate();
};
$('doubanSampleSize').onchange = $('doubanSampleSeed').onchange = $('doubanSampleAll').onchange = $('doubanRefreshRoster').onchange = () => {
    syncFormTouched = true;
    updateDoubanPlan();
    syncDoubanBudgetField();
    updateSampleEstimate();
};
$('doubanSamplePlus20').onclick = () => {
    syncFormTouched = true;
    const cur = Math.max(0, Math.floor(+$('doubanSampleSize').value || 30));
    $('doubanSampleAll').checked = false;
    $('doubanSampleSize').value = String(Math.min(2000, cur + 20));
    updateDoubanPlan();
    syncDoubanBudgetField();
    updateSampleEstimate();
};
$('doubanSyncMode').onchange = $('doubanPageMode').onchange = () => {
    syncFormTouched = true;
    updateReusePreview();
};
$('doubanSelfWishDo').onchange = () => { syncFormTouched = true; syncDoubanBudgetField(); };
$('doubanBudget').onchange = () => { manualDoubanBudget = true; };
const savedContactCount = Number(localStorage.getItem('blindspot-douban-contact-count'));
if (Number.isSafeInteger(savedContactCount) && savedContactCount >= 1 && savedContactCount <= 2000)
    $('doubanContactLimit').value = savedContactCount;
const savedMaxPages = Number(localStorage.getItem('blindspot-douban-max-pages'));
if (Number.isSafeInteger(savedMaxPages) && savedMaxPages >= 1 && savedMaxPages <= 2000)
    $('doubanMaxPages').value = savedMaxPages;
if (localStorage.getItem('blindspot-douban-all-pages') === '1')
    $('doubanAllPages').checked = true;
syncDoubanBudgetField(true);
$('doubanContactLimit').onchange = () => {
    syncFormTouched = true;
    persistDoubanPreferences();
    syncDoubanBudgetField();
    updateSyncActions();
    updateReusePreview();
};
updateDoubanPlan();

function syncPlanSummary(settings = {}) {
    const scopeText = settings.selectedUsers?.length ? `自选 ${settings.selectedUsers.length} 位用户`
        : (settings.contactLimit ?? 0) > 0 ? `最近 ${settings.contactLimit} 位友邻`
        : settings.sampleSize > 0 ? `全圈抽样 ${settings.sampleSize} 人`
        : '全圈全部友邻';
    const sortText = settings.sortOrder === 'rating-5' ? '5★快扫'
        : settings.sortOrder === 'rating-4' ? '4★+快扫'
        : settings.maxPagesPerStatus === 0 ? '全部历史' : `每位最近 ${settings.maxPagesPerStatus} 页`;
    return `${scopeText} · ${sortText}`;
}

function currentSyncMatchesTask(task) {
    if (!task) return false;
    const preset = taskPresetOf(task);
    if (preset !== doubanPreset || preset === 'custom') return false;
    if (preset === 'quick' && Number($('doubanContactLimit').value) !== task.settings.contactLimit) return false;
    const curPages = doubanPreset === 'all-full' || $('doubanAllPages').checked ? 0 : Number($('doubanMaxPages').value);
    return curPages === task.settings.maxPagesPerStatus;
}

function updateSyncActions() {
    const active = Boolean(doubanAbort);
    const resumable = !active && Boolean(pendingSync);
    const samePlan = resumable && currentSyncMatchesTask(pendingSync);
    $('doubanResumeBtn').hidden = !resumable;
    $('doubanResumeHint').hidden = !resumable;
    $('doubanSyncBtn').hidden = active;
    $('doubanStopBtn').hidden = !active;
    if (!resumable) {
        $('doubanSyncBtn').textContent = '开始同步';
        $('doubanSyncBtn').classList.add('seal-btn');
        $('doubanSyncBtn').classList.remove('quiet-btn');
        return;
    }
    const savedSummary = syncPlanSummary(pendingSync.settings);
    const presetLabel = taskPresetOf(pendingSync) === 'all-full' ? '全圈完整'
        : taskPresetOf(pendingSync) === 'custom' ? '自选用户' : `最近 ${pendingSync.settings.contactLimit} 人`;
    $('doubanSyncBtn').textContent = '开始新同步';
    $('doubanSyncBtn').classList.toggle('seal-btn', !samePlan);
    $('doubanSyncBtn').classList.toggle('quiet-btn', samePlan);
    $('doubanResumeBtn').textContent = samePlan ? '继续上次同步' : `继续旧任务（${presetLabel}）`;
    $('doubanResumeBtn').classList.toggle('seal-btn', samePlan);
    $('doubanResumeBtn').classList.toggle('quiet-btn', !samePlan);
    const haltNote = pendingSync.haltReason ? ` · 上次停止原因：${pendingSync.haltReason}` : '';
    const retry = pendingSync.retryAt > Date.now()
        ? `豆瓣要求暂缓请求，${new Date(pendingSync.retryAt).toLocaleTimeString('zh-CN')} 后可继续。`
        : samePlan
            ? `已保留进度（${savedSummary}${haltNote}），可点「继续上次同步」接着读取。`
            : `账号 ${pendingSync.selfId} 另有暂停中的旧任务「${savedSummary}」，与当前选择不同；若按当前设置读取，请直接点「开始新同步」。`;
    $('doubanResumeHint').textContent = samePlan ? `账号 ${pendingSync.selfId} · ${retry}` : retry;
}

function stopDoubanSync() {
    if (!doubanAbort)
        return;
    $('doubanStopBtn').disabled = true;
    $('headerStopBtn').disabled = true;
    doubanAbort.abort();
    notice('正在暂停，同步进度保留在本机…');
}
$('doubanStopBtn').onclick = stopDoubanSync;
$('headerStopBtn').onclick = stopDoubanSync;
$('doubanExportLast').onclick = () => { if (lastDoubanBatch) download('douban_sync_snapshot.json', JSON.stringify(lastDoubanBatch, null, 2), 'application/json'); };

function withDoubanLock(start) {
    return navigator.locks ? navigator.locks.request('blindspot-douban-sync', { ifAvailable: true }, lock => {
        if (!lock)
            throw Error('另一个窗口正在同步豆瓣。');
        return start();
    }) : start();
}

function runDoubanSync(resume) {
    if (!resume && doubanPreset === 'custom' && selectedDoubanPeople().length < MIN_CUSTOM_USERS) {
        showPickerMessage(`请先选择至少 ${MIN_CUSTOM_USERS} 位豆瓣用户。`);
        $('doubanPeopleQuery').focus();
        return;
    }
    return run(() => withDoubanLock(() => performDoubanSync(resume)));
}

async function performDoubanSync(resume) {
    try {
        const int = (id, min, max) => Math.trunc(numericInput(id, min, max));
        let opts;
        try {
            if (resume)
                hydrateSyncFormFromSettings(resume.settings);
            else
                persistDoubanPreferences();
            const custom = !resume && doubanPreset === 'custom';
            const allPreset = !resume && doubanPreset === 'all-full';
            const selectedUsers = custom ? selectedDoubanPeople() : null;
            const explicitAccount = $('doubanAccount').value.trim();
            const sortOrder = $('doubanSortOrder').value;
            const effectiveFriendPageMode = sortOrder === 'time' ? $('doubanPageMode').value : 'list';
            const sampleSize = allPreset && !$('doubanSampleAll').checked ? int('doubanSampleSize', 1, 2000) : 0;
            const sampleSeed = allPreset && sampleSize > 0 ? int('doubanSampleSeed', -2147483647, 2147483647) : 42;
            opts = resume ? {
                ...resume.settings,
                budgetLimit: Math.max(resume.settings.budgetLimit || 500, recommendedDoubanBudget(resume.settings), int('doubanBudget', 2, 10000)),
                authorized: true,
                resumeId: resume.id,
                selfId: resume.selfId,
                account: resume.account,
                syncMode: $('doubanSyncMode').value,
            } : {
                authorized: true,
                unified: !explicitAccount,
                selfId: $('doubanSelf').value.trim() || (custom ? pickerOwner : ''),
                account: explicitAccount || 'auto',
                contactLimit: custom || allPreset ? 0 : int('doubanContactLimit', 1, 2000),
                maxPagesPerStatus: sortOrder !== 'time' || $('doubanAllPages').checked ? 0 : int('doubanMaxPages', 1, 2000),
                fullRoster: allPreset,
                sampleSize,
                sampleSeed,
                refreshRoster: allPreset && $('doubanRefreshRoster').checked,
                sortOrder,
                selfFull: true,
                selfPageMode: 'list',
                syncMode: $('doubanSyncMode').value,
                ...(selectedUsers ? { selectedUsers } : {}),
                pageMode: effectiveFriendPageMode,
                budgetLimit: int('doubanBudget', 2, 10000),
                delayMs: int('doubanDelay', MIN_DELAY_MS, 10000),
                includeSelfWishDo: $('doubanSelfWishDo').checked,
            };
            if (resume?.retryAt > Date.now())
                throw Error(`请在 ${new Date(resume.retryAt).toLocaleTimeString('zh-CN')} 后再继续同步。`);
        }
        catch (err) {
            $('doubanSyncOutput').textContent = '同步未启动：' + (err.message || String(err));
            throw err;
        }
        doubanAbort = new AbortController();
        updateSyncActions();
        $('doubanStopBtn').disabled = false;
        $('headerStopBtn').hidden = false;
        $('headerStopBtn').disabled = false;
        $('headerSyncBtn').hidden = true;
        setSyncBanner(true, '正在识别当前登录的豆瓣账号…', 2, 100);
        $('doubanSyncOutput').textContent = '准备同步豆瓣关注圈…';
        notice();

        let syncOut;
        try {
            syncOut = await syncDoubanCircle({
                ...opts,
                signal: doubanAbort.signal,
                onProgress: p => {
                    const text = `${p.message}（本次请求 ${p.used}/${p.limit}）`;
                    const progressVal = p.stage === 'contacts'
                        ? (p.totalUsers ? Math.min(p.completedUsers || 0, p.totalUsers) : Math.min(p.used, p.limit))
                        : (p.totalUsers ? (p.completedUsers || 0) + 0.5 : Math.min(p.used, p.limit));
                    const progressMax = p.totalUsers ? p.totalUsers : Math.max(1, p.limit);
                    setSyncBanner(true, text, progressVal, progressMax);
                    $('doubanSyncOutput').textContent = text;
                },
            }, { state: doubanState });
        }
        catch (err) {
            const response = err.response ?? err.cause?.response;
            $('doubanSyncOutput').textContent = response
                ? JSON.stringify({ error: err.message, response }, null, 2)
                : '同步未完成：' + (err.message || String(err));
            if (doubanAbort.signal.aborted) {
                notice('同步已暂停。');
                return;
            }
            throw err;
        }
        finally {
            doubanAbort = null;
            $('doubanStopBtn').disabled = true;
            $('headerStopBtn').hidden = true;
            $('headerStopBtn').disabled = true;
            $('headerSyncBtn').hidden = false;
            updateSyncActions();
        }

        lastDoubanBatch = syncOut.batch;
        $('doubanExportLast').disabled = false;
        const summary = {
            account: syncOut.batch.account,
            scope: syncOut.scope,
            selfId: syncOut.selfId,
            selfName: syncOut.selfName,
            rosterContacts: syncOut.contactsCount,
            rosterTotal: syncOut.rosterTotal,
            rosterComplete: syncOut.rosterComplete,
            rosterIssue: syncOut.rosterIssue,
            contactsWithMusic: syncOut.contactsWithMusic,
            albums: syncOut.batch.albums.length,
            covers: syncOut.batch.albums.filter(a => a.cover).length,
            collections: syncOut.batch.collections.length,
            requestsUsed: syncOut.requestsUsed,
            budgetLimit: syncOut.budgetLimit,
            halted: syncOut.halted,
            haltReason: syncOut.haltReason,
            reusedPages: syncOut.reusedPages,
            response: syncOut.failure,
        };
        setSyncBanner(true, '抓取完成，正在写入本地数据库…', 98, 100);
        $('doubanSyncOutput').textContent = JSON.stringify(summary, null, 2);

        try {
            if (syncOut.halted && !syncOut.rosterComplete && !syncOut.batch.collections.length) {
                notice(`同步已暂停，名册进度已保留。${syncOut.haltReason}`);
                return;
            }
            const expectedWorkspaces = (await listWorkspaces()).map(({ id, revision, generation }) => ({ id, revision, generation }));
            const imported = await call('import', { format: 'json', text: JSON.stringify(syncOut.batch), options: {}, expectedWorkspaces });
            if (!syncOut.halted)
                await doubanState.finish(syncOut.task, syncOut.recentCircle);

            let activeCircleMode = 'all';
            const isSampledAll = syncOut.scope === 'all' && syncOut.sampleSize > 0;
            if (syncOut.savedCircle && (syncOut.scope !== 'all' || syncOut.sortOrder !== 'time')) {
                const depthLabel = syncOut.sortOrder === 'rating-5' ? '5★快扫'
                    : syncOut.sortOrder === 'rating-4' ? '4★+快扫'
                    : syncOut.savedCircle.targetPages > 0 ? `${syncOut.savedCircle.targetPages} 页` : '全部历史';
                const kindLabel = syncOut.scope === 'custom' ? '自选' : syncOut.scope === 'all' ? '全圈抽样' : '最近关注';
                const circleId = `${syncOut.scope}:${syncOut.sortOrder}:${[...syncOut.savedCircle.userIds].sort().join(',')}`;
                const existing = (await listSavedCircles(imported.w).catch(() => [])).find(c => c.id === circleId);
                await saveCircle(imported.w, {
                    id: circleId,
                    name: existing?.customName ? existing.name : `${kindLabel} · ${syncOut.savedCircle.userIds.length} 人 (${depthLabel})`,
                    customName: Boolean(existing?.customName),
                    kind: syncOut.scope,
                    userIds: syncOut.savedCircle.userIds,
                    targetPages: syncOut.savedCircle.targetPages,
                    pageMode: syncOut.savedCircle.pageMode,
                    updatedAt: syncOut.savedCircle.at,
                });
                activeCircleMode = `circle:${circleId}`;
            }

            resetScope();
            const activateSampleMode = isSampledAll && syncOut.sortOrder === 'time' && !syncOut.halted;
            if (activateSampleMode) {
                $('sample').value = String(syncOut.sampleSize);
                $('seed').value = String(syncOut.sampleSeed ?? 42);
            }
            if (!syncOut.halted)
                setView('miss', true);
            await workspaces(imported.w, false, activeCircleMode, activateSampleMode ? 'sample' : 'all');
            $('doubanSyncOutput').textContent = JSON.stringify({ ...summary, reusedUsers: syncOut.reusedUsers, reusedRoster: syncOut.reusedRoster, sampleSize: syncOut.sampleSize, sortOrder: syncOut.sortOrder, importedRecords: imported.records, duplicate: imported.duplicate }, null, 2);
            const reuseNote = `${syncOut.reusedRoster ? '已复用本机缓存名册；' : ''}${syncOut.reusedUsers ? `已复用 ${n(syncOut.reusedUsers)} 位友邻本机进度；` : ''}`;
            const counts = syncOut.scope === 'custom'
                ? `自选用户 ${n(syncOut.contactsCount)} 人，本次读取 ${n(syncOut.contactsWithMusic)} 人的听过记录。`
                : isSampledAll
                    ? `全圈名册 ${n(syncOut.contactsCount)} 人，随机抽样 ${n(syncOut.sampleSize)} 人，本次读取 ${n(syncOut.contactsWithMusic)} 人的听过记录。`
                    : syncOut.scope === 'recent' && syncOut.rosterTotal && syncOut.contactsCount < syncOut.rosterTotal
                        ? `最近关注圈 ${n(syncOut.contactsCount)} 位友邻（共关注 ${n(syncOut.rosterTotal)} 人），本次读取 ${n(syncOut.contactsWithMusic)} 人。`
                        : `关注名册 ${n(syncOut.contactsCount)} 人，本次读取 ${n(syncOut.contactsWithMusic)} 人的听过记录。`;
            const issue = syncOut.haltReason || syncOut.rosterIssue;
            const scope = activateSampleMode ? '已切到全圈随机抽样估计模式。' : activeCircleMode.startsWith('circle:') ? '已保存并切换到该圈子视图。' : '';
            notice(issue ? `已保存部分同步结果。${reuseNote}${counts}${issue}` : `同步完成。${reuseNote}${counts}${scope}`);
        }
        catch (err) {
            $('doubanSyncOutput').textContent = JSON.stringify({ ...summary, importError: err.message || String(err) }, null, 2);
            throw err;
        }
    }
    finally {
        setSyncBanner(false);
        await loadDoubanControls().catch(() => {});
    }
}
$('doubanSyncBtn').onclick = () => runDoubanSync();
$('doubanResumeBtn').onclick = () => { if (pendingSync) runDoubanSync(pendingSync); };
$('quickSyncWelcome').onclick = $('headerSyncBtn').onclick = () => setView('data');

// Boot
(async () => {
    try {
        current = localStorage.getItem('blindspot-workspace') || '';
        await workspaces();
        setView('miss');
    }
    catch (err) {
        notice(err.message, true);
    }
})();
