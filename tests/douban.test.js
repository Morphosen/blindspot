import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    decodeHtml,
    detectDoubanGate,
    normalizeDoubanCoverUrl,
    normalizeDoubanReleaseDate,
    parseCollectionPageHtml,
    parseContactsHtml,
    parseDoubanIntro,
    parsePeopleId,
    parseSelfFromHtml,
    parseSubjectCover,
    parseSubjectDetails,
} from '../extension/douban-parser.js';
import { customDoubanAccount, parseCustomDoubanUser, recentDoubanAccount, syncDoubanCircle, unifiedDoubanAccount } from '../extension/douban-sync.js';
import { legacyDoubanCircle } from '../extension/douban-state.js';
import { workspaceID } from '../extension/db.js';
import { validate } from '../extension/schema.js';
import { analyze, ranking, shuffle } from '../extension/core.js';
import { rosterUpdate } from '../extension/temporal.js';

const GRID_HTML = `<!doctype html><html><head><title>SampleListener听过的音乐(120)</title></head><body>
<div id="db-global-nav"><div class="top-nav-info"><a href="https://accounts.douban.com/passport/login?source=music" class="nav-login">登录/注册</a></div></div>
<div class="grid-view">
  <div class="item comment-item" data-cid="4998189524">
    <div class="pic"><a title="Symphony No. 6" href="https://music.douban.com/subject/26871265/" class="nbg"><img src="x.jpg"></a></div>
    <div class="info"><ul>
      <li class="title"><a href="https://music.douban.com/subject/26871265/"><em>Symphony No. 6 &amp; Rusalka Fantasy</em></a></li>
      <li class="intro">Pittsburgh Symphony Orchestra / 2016-04-29 / Hybrid SACD / SACD / Audio CD / 古典</li>
      <li><span class="rating3-t"></span><span class="date">2026-11-26</span></li>
    </ul></div>
  </div>
  <div class="item comment-item" data-cid="4997783869">
    <div class="pic"><a title="Mozart" href="https://music.douban.com/subject/34164909/" class="nbg"><img src="y.jpg"></a></div>
    <div class="info"><ul>
      <li class="title"><a href="https://music.douban.com/subject/34164909/"><em>Natural Born Losers &#39;Live&#39;</em></a></li>
      <li class="intro">Nicole Dollanganger / 2015-10-9 / 专辑 / CD / 流行</li>
      <li><span class="date">2026-11-25</span></li>
    </ul></div>
  </div>
</div>
<div class="paginator"><span class="next"><a href="?start=15&amp;sort=time&amp;mode=grid">后页&gt;</a></span></div>
</body></html>`;

const LIST_HTML = `<!doctype html><html><head><title>友邻甲听过的音乐(2)</title></head><body>
<ul class="list-view">
  <li id="list26871265" class="item">
    <div class="item-show">
      <div class="title"><a href="https://music.douban.com/subject/26871265/">Symphony No. 6</a></div>
      <div class="date"><span class="rating5-t"></span>&nbsp;&nbsp;2026-11-20</div>
    </div>
    <div id="grid26871265" class="hide comment-item"><span class="intro">Pittsburgh Symphony Orchestra / 2016-04-29 / 专辑 / 古典</span></div>
  </li>
  <li id="list99999999" class="item last">
    <div class="item-show">
      <div class="title"><a href="https://music.douban.com/subject/99999999/">Hidden Gem</a></div>
      <div class="date"><span class="rating4-t"></span>&nbsp;&nbsp;2026-11-21</div>
    </div>
    <div id="grid99999999" class="hide comment-item"><span class="intro">Artist B / 2020-2-30 / EP / 爵士</span></div>
  </li>
</ul>
<div class="paginator"><span class="next">后页&gt;</span></div>
</body></html>`;

test('parsePeopleId, decodeHtml, parseSelfFromHtml, and release date normalization handle real Douban quirks', () => {
    assert.equal(parsePeopleId('https://www.douban.com/people/1000001/'), '1000001');
    assert.equal(parsePeopleId('https://music.douban.com/people/listener_demo/collect'), 'listener_demo');
    assert.equal(parsePeopleId('1000001'), '1000001');
    assert.deepEqual(parseSelfFromHtml('<title>SampleListener</title><h1>SampleListener</h1>', 'https://www.douban.com/people/1000001/'), { id: '1000001', name: 'SampleListener' });
    assert.deepEqual(parseSelfFromHtml('<li class="nav-user-account"><a href="https://www.douban.com/people/abc123/">测试用户</a></li>', 'https://www.douban.com/mine/'), { id: 'abc123', name: 'abc123' });
    assert.equal(parseSelfFromHtml('<a href="/people/other/"> unrelated </a>', 'https://www.douban.com/mine/').id, '');
    assert.equal(decodeHtml('A &amp; B &#39;C&#39; &#x27;D&#x27;'), "A & B 'C' 'D'");
    assert.deepEqual(normalizeDoubanReleaseDate('2015-10-9'), { releaseDate: '2015-10-09', year: 2015 });
    assert.deepEqual(normalizeDoubanReleaseDate('2020-2-30'), { releaseDate: '2020-02', year: 2020 });
    assert.deepEqual(normalizeDoubanReleaseDate('2024'), { releaseDate: '2024', year: 2024 });
    assert.deepEqual(parseDoubanIntro('Nicole Dollanganger / 2015-10-9 / 专辑 / CD / 流行'), {
        artist: 'Nicole Dollanganger',
        releaseDate: '2015-10-09',
        year: 2015,
        type: '专辑',
        genre: '流行',
    });
});

test('detectDoubanGate catches 403/login/captcha without false-positive on public navbar', () => {
    assert.equal(detectDoubanGate(GRID_HTML, 'https://music.douban.com/people/1000001/collect', 200).blocked, false);
    assert.equal(detectDoubanGate('<title>没有访问权限</title><body>请 登录 后重试</body>', 'https://www.douban.com/people/1000001/contacts', 403).kind, 'forbidden');
    assert.equal(detectDoubanGate('<title>登录豆瓣</title><form action="https://accounts.douban.com/login"></form>', 'https://www.douban.com/mine/', 200).kind, 'login-required');
    assert.equal(detectDoubanGate('<title>Douban</title><body>有异常请求从你的 IP 发出</body>', 'https://sec.douban.com/a', 200).kind, 'restricted');
    assert.equal(detectDoubanGate('<script>const captchaEnabled = false</script><!-- captcha --><main>正常页面</main>').blocked, false);
    assert.equal(detectDoubanGate('<main>请求过于频繁</main>').kind, 'restricted');
    assert.equal(detectDoubanGate('<title>Douban</title>', '', 418).reason, 'HTTP 418');
});

test('parseCollectionPageHtml extracts ratings, dates, and pagination on both real grid and list HTML', () => {
    const grid = parseCollectionPageHtml(GRID_HTML, 'collect');
    assert.equal(grid.mode, 'grid');
    assert.equal(grid.ownerName, 'SampleListener');
    assert.equal(grid.total, 120);
    assert.equal(grid.nextStart, 15);
    assert.equal(grid.items.length, 2);
    assert.deepEqual(grid.items[0], {
        id: '26871265',
        title: 'Symphony No. 6 & Rusalka Fantasy',
        artist: 'Pittsburgh Symphony Orchestra',
        releaseDate: '2016-04-29',
        year: 2016,
        type: 'Hybrid SACD',
        genre: '古典',
        rating: 3,
        markedOn: '2026-11-26',
    });
    assert.equal(grid.items[1].rating, null);
    assert.equal(grid.items[1].releaseDate, '2015-10-09');

    const list = parseCollectionPageHtml(LIST_HTML, 'collect');
    assert.equal(list.mode, 'list');
    assert.equal(list.ownerName, '友邻甲');
    assert.equal(list.nextStart, null);
    assert.equal(list.items.length, 2);
    assert.equal(list.items[0].rating, 5);
    assert.equal(list.items[1].rating, 4);
    assert.equal(list.items[1].releaseDate, '2020-02');
});

test('parseContactsHtml handles .user-list and .obu layouts, excludes self, and preserves tags', () => {
    const userListHtml = `
      <ul class="user-list">
        <li><h3><a href="https://www.douban.com/people/1000001/">SampleListener</a></h3></li>
        <li><h3><a href="https://www.douban.com/people/f1/">友邻一</a></h3><span class="tag">古典</span></li>
        <li><h3><a href="https://www.douban.com/people/f2/">友邻二</a></h3><span class="group">爵士</span></li>
      </ul>
      <div class="paginator"><span class="next"><a href="?tag=0&start=20">后页</a></span></div>`;
    const c1 = parseContactsHtml(userListHtml, { selfId: '1000001' });
    assert.deepEqual(c1.users, [
        { id: 'f1', name: '友邻一', groups: ['古典'] },
        { id: 'f2', name: '友邻二', groups: ['爵士'] },
    ]);
    assert.equal(c1.nextStart, 20);

    const obuHtml = `<dl class="obu"><dt></dt><dd><a href="https://www.douban.com/people/f3/">友邻三</a></dd></dl>`;
    const c2 = parseContactsHtml(obuHtml, { selfId: '1000001' });
    assert.deepEqual(c2.users, [{ id: 'f3', name: '友邻三', groups: [] }]);
});

test('contacts parser keeps sibling cards after nested lists and reads escaped pagination', () => {
    const html = `<ul id="contacts" class="grid user-list">
      <li><h3><a href="/people/f1/">First</a></h3><ul><li><a href="/people/unrelated/">Menu</a></li></ul></li>
      <li><h3><a href='/people/f2?from=contacts'>Second</a></h3></li>
      <li><h3><a href="//www.douban.com/people/f3/">Third</a></h3></li>
    </ul><div class="contacts paginator"><div class="page-info"><span class="count">共 700 人</span></div>
      <span class="next"><a href="?tag=0&amp;start=20">后页</a></span></div>`;
    const parsed = parseContactsHtml(html);
    assert.deepEqual(parsed.users.map(user => user.id), ['f1', 'f2', 'f3']);
    assert.equal(parsed.unreadable, 0);
    assert.equal(parsed.nextStart, 20);
    assert.equal(parsed.total, 700);
});

test('diagnostics.js uses outer card selector before generic li fallback and index.html CSP matches manifest', () => {
    const src = readFileSync(new URL('../extension/diagnostics.js', import.meta.url), 'utf8');
    assert.ok(src.includes("a.closest('.item,.grid-view-item,.list-view-item') || a.closest('li')"));
    const html = readFileSync(new URL('../extension/index.html', import.meta.url), 'utf8');
    assert.ok(html.includes("connect-src 'self' https://www.douban.com https://music.douban.com"));
});

test('syncDoubanCircle orchestrates login resolution, contacts, pagination, completeness, and halts cleanly on 429', async () => {
    const contactsPage0 = `<ul class="user-list">
      <li><h3><a href="https://www.douban.com/people/f1/">友邻一</a></h3></li>
      <li><h3><a href="https://www.douban.com/people/f2/">友邻二</a></h3></li>
    </ul><div class="paginator"><span class="next"></span></div>`;
    const emptyWishDo = `<title>SampleListener想听的音乐(0)</title><ul class="list-view"></ul>`;
    const friend2Page0 = `<title>友邻二听过的音乐(2)</title><ul class="list-view">
      <li id="list1" class="item"><div class="title"><a href="https://music.douban.com/subject/26871265/">S6</a></div><div class="date"><span class="rating5-t"></span> 2026-11-20</div></li>
    </ul><div class="paginator"><span class="next"><a href="?start=30">后页</a></span></div>`;

    const routes = new Map([
        ['https://www.douban.com/mine/', { status: 200, url: 'https://www.douban.com/people/1000001/', html: '<title>SampleListener</title><h1>SampleListener</h1>' }],
        ['https://www.douban.com/contacts/list?tag=0&start=0', { status: 200, url: 'https://www.douban.com/contacts/list?tag=0&start=0', html: contactsPage0 }],
        ['https://music.douban.com/people/1000001/collect?start=0&sort=time&mode=list', { status: 200, url: '', html: LIST_HTML.replace('友邻甲', 'SampleListener') }],
        ['https://music.douban.com/people/1000001/wish?start=0&sort=time&mode=list', { status: 200, url: '', html: emptyWishDo }],
        ['https://music.douban.com/people/1000001/do?start=0&sort=time&mode=list', { status: 200, url: '', html: emptyWishDo }],
        ['https://music.douban.com/people/f1/collect?start=0&sort=time&mode=list', { status: 200, url: '', html: LIST_HTML }],
        ['https://music.douban.com/people/f2/collect?start=0&sort=time&mode=list', { status: 200, url: '', html: friend2Page0 }],
        ['https://music.douban.com/people/f2/collect?start=30&sort=time&mode=list', { status: 429, url: '', html: '<title>429</title>' }],
    ]);

    let calls = 0;
    const mockFetch = async url => {
        calls++;
        const hit = routes.get(url);
        if (!hit)
            throw Error('Unexpected URL: ' + url);
        return { status: hit.status, url: hit.url || url, text: async () => hit.html };
    };

    const res = await syncDoubanCircle(
        { authorized: true, account: 'real-test', contactLimit: 10, maxPagesPerStatus: 0, pageMode: 'list', budgetLimit: 50, delayMs: 0, includeSelfWishDo: true },
        { fetch: mockFetch }
    );
    assert.equal(calls, 9);
    assert.equal(res.selfId, '1000001');
    assert.equal(res.rosterComplete, true);
    assert.equal(res.halted, true);
    assert.equal(res.batch.users.find(u => u.id === 'f1').coverage.collect, 'complete');
    // Friend 2 failed on page 2 after delivering page 1 -> must stay 'partial', never 'failed'
    assert.equal(res.batch.users.find(u => u.id === 'f2').coverage.collect, 'partial');

    const validated = validate(res.batch);
    const analysis = analyze({ workspace: { self: validated.self, rosterComplete: validated.rosterComplete }, users: validated.users, albums: validated.albums, collections: validated.collections, prefs: [] }, { mode: 'all' });
    const miss = ranking(analysis.rows, { view: 'miss' });
    // Self listened to 26871265 and 99999999, so both are excluded from miss list!
    assert.equal(miss.length, 0);
    // With excludeWish/do/collect disabled or checking raw rows, 26871265 has L=2 (f1 + f2)
    assert.equal(analysis.rows.find(r => r.id === '26871265').L, 2);
});

test('contactLimit caps music reads and maxPagesPerStatus marks capped music coverage partial', async () => {
    const contactsPage0 = `<ul class="user-list">
      <li><h3><a href="https://www.douban.com/people/f1/">友邻一</a></h3></li>
      <li><h3><a href="https://www.douban.com/people/f2/">友邻二</a></h3></li>
    </ul><div class="paginator"><span class="next">后页</span></div>`;
    const f1Page0 = `<title>友邻一听过的音乐(60)</title><ul class="list-view">
      <li id="list10" class="item"><div class="title"><a href="https://music.douban.com/subject/10/">Album 10</a></div><div class="date"><span class="rating5-t"></span> 2026-11-01</div></li>
    </ul><div class="paginator"><span class="next"><a href="?start=30">后页</a></span></div>`;

    const routes = new Map([
        ['https://www.douban.com/mine/', { status: 200, url: 'https://www.douban.com/people/me1/', html: '<h1>Me</h1>' }],
        ['https://www.douban.com/contacts/list?tag=0&start=0', { status: 200, html: contactsPage0 }],
        ['https://music.douban.com/people/me1/collect?start=0&sort=time&mode=list', { status: 200, html: `<title>我听过的音乐(0)</title><ul class="list-view"></ul>` }],
        ['https://music.douban.com/people/f1/collect?start=0&sort=time&mode=list', { status: 200, html: f1Page0 }],
    ]);

    const res = await syncDoubanCircle(
        { authorized: true, selfId: 'me1', contactLimit: 1, maxPagesPerStatus: 1, includeSelfWishDo: false, pageMode: 'list', delayMs: 0 },
        { fetch: async url => ({ ...routes.get(url), url: routes.get(url).url || url, text: async () => routes.get(url).html }) }
    );
    assert.equal(res.contactsCount, 2);
    assert.equal(res.contactsWithMusic, 1);
    assert.equal(res.rosterComplete, true);
    assert.equal(res.halted, false);
    assert.equal(res.batch.account, 'douban-me1');
    assert.equal(res.batch.users.find(u => u.id === 'f1').coverage.collect, 'partial');
    assert.deepEqual(res.batch.users.find(u => u.id === 'f2').coverage, {});
    assert.equal(res.batch.collections.length, 1);
});

const profileUrl = id => `https://www.douban.com/people/${id}/`;
const accountNav = id => `<li class="user nav-user-account"><a href="${profileUrl(id)}">Account</a></li>`;
const contactCard = id => `<li><h3><a href="${profileUrl(id)}">${id}</a></h3></li>`;

test('recent sync stops scanning contacts once contactLimit is reached instead of crawling all 700 contacts', async () => {
    const progresses = [];
    const pageStarts = [];
    const collectionUsers = [];
    const total = 700;
    const mockFetch = async address => {
        const page = new URL(address);
        let html;
        if (page.pathname === '/mine/') {
            address = profileUrl('owner700');
            html = '<h1>Owner</h1>';
        }
        else if (page.pathname === '/contacts/list') {
            const start = Number(page.searchParams.get('start'));
            pageStarts.push(start);
            const cards = Array.from({ length: Math.min(20, total - start) }, (_, i) => contactCard(`f${start + i}`));
            const next = start + 20 < total ? `<a href="?tag=0&amp;start=${start + 20}">后页</a>` : '后页';
            html = `${accountNav('owner700')}<h1>我关注的人（${total}）</h1><ul class="user-list">${cards.join('')}</ul><div class="paginator"><span class="next">${next}</span></div>`;
        }
        else {
            collectionUsers.push(page.pathname.split('/')[2]);
            html = '<title>听过的音乐(0)</title><div class="grid-view"></div>';
        }
        return { status: 200, url: address, text: async () => html };
    };

    // 10 contacts fit on the first page (20/page): must stop after start=0 and isolate recent workspace.
    const r10 = await syncDoubanCircle({
        authorized: true,
        selfId: 'owner700',
        contactLimit: 10,
        maxPagesPerStatus: 5,
        includeSelfWishDo: false,
        isolatedRecent: true,
        delayMs: 0,
        onProgress: p => progresses.push(p),
    }, { fetch: mockFetch });
    assert.deepEqual(pageStarts, [0]);
    assert.equal(r10.contactsCount, 10);
    assert.equal(r10.rosterTotal, 700);
    assert.equal(r10.rosterComplete, false);
    assert.equal(r10.batch.account, recentDoubanAccount('owner700'));
    assert.equal(r10.batch.users.length, 11);
    assert.equal(r10.recentCircle?.ids.length, 10);
    assert.deepEqual(collectionUsers, ['owner700', ...Array.from({ length: 10 }, (_, i) => `f${i}`)]);
    assert.ok(progresses.some(p => p.message.includes('10 / 10')));
    assert.ok(!progresses.some(p => p.message.includes('/ 700')));

    // 25 contacts require exactly 2 pages (start=0, start=20), not all 35 pages.
    pageStarts.length = 0;
    collectionUsers.length = 0;
    const r25 = await syncDoubanCircle({
        authorized: true,
        selfId: 'owner700',
        contactLimit: 25,
        maxPagesPerStatus: 1,
        includeSelfWishDo: false,
        isolatedRecent: true,
        delayMs: 0,
    }, { fetch: mockFetch });
    assert.deepEqual(pageStarts, [0, 20]);
    assert.equal(r25.contactsCount, 25);
    assert.equal(r25.batch.users.length, 26);
    assert.equal(r25.recentCircle?.ids.length, 25);
});

test('sync keeps both account workspaces separate and can read a 700-person roster when fullRoster is requested', async () => {
    async function sync(id, total) {
        const pageStarts = [], collectionsUsers = [];
        const result = await syncDoubanCircle({ authorized: true, selfId: id, contactLimit: 10, fullRoster: true, maxPagesPerStatus: 5, includeSelfWishDo: false, delayMs: 0 }, {
            fetch: async (url, options) => {
                assert.equal(options.cache, 'no-store');
                const page = new URL(url);
                let html;
                if (page.pathname === '/mine/') {
                    url = profileUrl(id);
                    html = '<h1>Current account</h1>';
                }
                else if (page.pathname === '/contacts/list') {
                    const start = Number(page.searchParams.get('start'));
                    pageStarts.push(start);
                    const cards = Array.from({ length: Math.min(20, total - start) }, (_, i) => contactCard(`${id}-f${start + i}`));
                    const next = start + 20 < total ? `<a href="?tag=0&amp;start=${start + 20}">后页</a>` : '后页';
                    html = `${accountNav(id)}<h1>我关注的人（${total}）</h1><ul class="user-list">${cards.join('')}</ul><div class="paginator"><span class="next">${next}</span></div>`;
                }
                else {
                    collectionsUsers.push(page.pathname.split('/')[2]);
                    html = '<title>听过的音乐(0)</title><div class="grid-view"></div>';
                }
                return { status: 200, url, text: async () => html };
            },
        });
        return { result, pageStarts, collectionsUsers };
    }
    const small = await sync('small', 1);
    const large = await sync('large', 700);
    assert.equal(small.result.contactsCount, 1);
    assert.equal(large.result.contactsCount, 700);
    assert.equal(large.result.contactsWithMusic, 10);
    assert.equal(large.result.rosterTotal, 700);
    assert.equal(large.result.rosterComplete, true);
    assert.deepEqual(large.pageStarts, Array.from({ length: 35 }, (_, i) => i * 20));
    assert.deepEqual(large.collectionsUsers, ['large', ...Array.from({ length: 10 }, (_, i) => `large-f${i}`)]);
    assert.equal(large.result.batch.users.length, 701);
    for (const { result } of [small, large]) {
        const batch = result.batch;
        assert.equal(batch.account, `douban-${batch.self}`);
        assert.equal(workspaceID(batch.kind, batch.account), JSON.stringify(['real', `douban-${batch.self}`]));
    }
    const newRoster = validate(large.result.batch);
    const oldRoster = { rosterComplete: true, rosterAt: new Date(Date.parse(newRoster.at) - 86400000).toISOString(), rosterHistory: [] };
    const history = rosterUpdate(oldRoster, [{ id: 'large' }, { id: 'large-f0' }], newRoster);
    assert.deepEqual(history.map(snapshot => snapshot.ids.length), [1, 700]);
});

test('recent defaults select the first ten friends and cap their collections at ten pages', async () => {
    const calls = [];
    const owner = 'me';
    const empty = '<title>听过的音乐(0)</title><div class="grid-view"></div>';
    const contacts = Array.from({ length: 11 }, (_, i) => contactCard(`f${i}`)).join('');
    const fetch = async address => {
        const url = new URL(address);
        const start = Number(url.searchParams.get('start'));
        calls.push([url.pathname, start]);
        let html = empty;
        if (url.pathname === '/mine/')
            address = profileUrl(owner);
        if (url.pathname === '/contacts/list')
            html = `${accountNav(owner)}<h1>我的关注（11）</h1><ul class="user-list">${contacts}</ul>`;
        if (url.pathname === '/people/f0/collect')
            html = GRID_HTML.replace('?start=15', `?start=${start + 15}`);
        return { status: 200, url: address, text: async () => html };
    };
    const result = await syncDoubanCircle({ authorized: true, delayMs: 0 }, { fetch });
    assert.equal(result.scope, 'recent');
    assert.equal(result.contactsCount, 11);
    assert.equal(result.contactsWithMusic, 10);
    assert.deepEqual(result.recentCircle.ids, Array.from({ length: 10 }, (_, i) => `f${i}`));
    assert.deepEqual(calls.filter(([path]) => path === '/people/f0/collect').map(([, start]) => start), Array.from({ length: 10 }, (_, i) => i * 15));
    assert.equal(calls.some(([path]) => path === '/people/f10/collect'), false);
});

test('syncDoubanCircle reports clear budget-cap message cleanly instead of generic error', async () => {
    const empty = '<title>听过的音乐(0)</title><div class="grid-view"></div>';
    const fetch = async address => {
        const url = new URL(address);
        const start = Number(url.searchParams.get('start') || '0');
        let html = empty;
        if (url.pathname === '/mine/') address = profileUrl('capuser');
        else if (url.pathname === '/contacts/list') html = `${accountNav('capuser')}<ul class="user-list">${contactCard('f1')}</ul>`;
        else if (url.pathname === '/people/f1/collect') html = GRID_HTML.replace('?start=15', `?start=${start + 15}`);
        return { status: 200, url: address, text: async () => html };
    };
    let pausedReason = '';
    const res = await syncDoubanCircle(
        { authorized: true, contactLimit: 1, maxPagesPerStatus: 10, budgetLimit: 5, includeSelfWishDo: false, delayMs: 0 },
        {
            fetch,
            state: {
                async start(input) { return { id: 'cap-task', ...input }; },
                async read() {},
                async save() {},
                async pause(_task, _retryAt, reason) { pausedReason = reason; },
            },
        }
    );
    assert.equal(res.halted, true);
    assert.match(res.haltReason, /最大请求数上限（5 次）/);
    assert.match(pausedReason, /最大请求数上限（5 次）/);
});

test('custom sync accepts profile IDs and links, uses its own workspace, and supports limited or full history', async () => {
    assert.equal(parseCustomDoubanUser('https://www.douban.com/people/manual-1/?from=profile'), 'manual-1');
    assert.equal(parseCustomDoubanUser('https://example.com/people/manual-1/'), '');
    assert.equal(parseCustomDoubanUser('豆瓣昵称'), '');
    const selection = Array.from({ length: 5 }, (_, i) => ({ id: i === 0 ? profileUrl('manual-0') : `manual-${i}`, name: `自选 ${i}` }));
    const calls = [];
    const fetch = async address => {
        const { pathname, searchParams } = new URL(address);
        const start = Number(searchParams.get('start'));
        calls.push([pathname, start]);
        let html = '<title>听过的音乐(0)</title><ul class="list-view"></ul>';
        if (pathname === '/mine/')
            address = profileUrl('owner');
        if (pathname === '/people/manual-0/collect' && start === 0)
            html = LIST_HTML.replace('<span class="next">后页&gt;</span>', '<span class="next"><a href="?start=30">后页</a></span>');
        return { status: 200, url: address, text: async () => html };
    };
    const options = { authorized: true, delayMs: 0, selectedUsers: selection, pageMode: 'list', contactLimit: 1 };
    for (const maxPagesPerStatus of [1, 0]) {
        calls.length = 0;
        const result = await syncDoubanCircle({ ...options, maxPagesPerStatus }, { fetch });
        assert.equal(result.scope, 'custom');
        assert.equal(result.batch.account, customDoubanAccount('owner'));
        assert.equal(result.batch.self, 'owner');
        assert.equal(result.contactsCount, 5);
        assert.equal(result.rosterComplete, true);
        assert.equal(result.recentCircle, null);
        assert.deepEqual(result.batch.users.slice(1).map(user => user.id), selection.map(user => parseCustomDoubanUser(user.id)));
        assert.equal(calls.some(([path]) => path === '/contacts/list'), false);
        assert.equal(calls.some(([path, start]) => path === '/people/manual-0/collect' && start === 30), maxPagesPerStatus === 0);
    }
    await assert.rejects(syncDoubanCircle({ ...options, selectedUsers: [] }, { fetch }), /1–30/);
    const oneRes = await syncDoubanCircle({ ...options, selectedUsers: selection.slice(0, 1), unified: true }, { fetch });
    assert.equal(oneRes.batch.account, unifiedDoubanAccount('owner'));
    assert.equal(oneRes.batch.allowExternalUsers, true);
    assert.equal(oneRes.rosterComplete, false);
    assert.equal(oneRes.batch.users.find(u => u.id === 'manual-0').rosterMember, false);
    await assert.rejects(syncDoubanCircle({ ...options, account: 'douban-owner' }, { fetch }), /独立工作区/);
    await assert.rejects(syncDoubanCircle({ ...options, selectedUsers: [...selection.slice(1), { id: 'owner' }] }, { fetch }), /移除你自己的/);
});

test('sync rejects a mismatched manual ID and a session switch during the roster', async () => {
    const calls = [];
    const fetch = async url => {
        const page = new URL(url);
        calls.push(page.pathname);
        const html = page.pathname === '/mine/' ? '<h1>Large</h1>' : `${accountNav('small')}<ul class="user-list">${contactCard('small-f0')}</ul>`;
        return { status: 200, url: page.pathname === '/mine/' ? profileUrl('large') : url, text: async () => html };
    };
    const options = { authorized: true, delayMs: 0 };
    await assert.rejects(syncDoubanCircle({ ...options, selfId: 'small' }, { fetch }), { code: 'douban-account-mismatch' });
    assert.deepEqual(calls, ['/mine/']);
    calls.length = 0;
    await assert.rejects(syncDoubanCircle({ ...options, selfId: 'large' }, { fetch }), { code: 'douban-account-mismatch' });
    assert.deepEqual(calls, ['/mine/', '/contacts/list']);

    let identityReads = 0;
    const anonymousRoster = async url => {
        const profile = new URL(url).pathname === '/mine/';
        const html = profile ? '<h1>Account</h1>' : `<ul class="user-list">${contactCard('f1')}</ul>`;
        return { status: 200, url: profile ? profileUrl(++identityReads === 1 ? 'large' : 'small') : url, text: async () => html };
    };
    await assert.rejects(syncDoubanCircle(options, { fetch: anonymousRoster }), { code: 'douban-account-mismatch' });
    assert.equal(identityReads, 2);
});

test('resume reuses the roster and finished people, honours rate-limit metadata, and retries only the unfinished person', async () => {
    const owner = 'resume';
    const saved = new Map();
    let task, denied = true, cooldown;
    const state = {
        async start(input) {
            if (input.resumeId) {
                assert.equal(input.resumeId, task.id);
                assert.equal(input.selfId, task.selfId);
                assert.deepEqual(input.settings, task.settings);
            }
            return task ??= { ...input, id: 'task' };
        },
        async read(task, key) { return saved.get(key); },
        async save(task, key, value) { saved.set(key, value); },
        async pause(task, retryAt) { cooldown = retryAt; },
    };
    const calls = [];
    const empty = '<title>听过的音乐(0)</title><ul class="list-view"></ul>';
    const firstRecords = LIST_HTML.replace(
        '<span class="next">后页&gt;</span>',
        '<span class="next"><a href="?start=30">后页</a></span>',
    );
    const fetch = async address => {
        const url = new URL(address);
        const start = url.searchParams.get('start');
        calls.push(url.pathname + (start === null ? '' : ':' + start));
        let html = empty, status = 200;
        if (url.pathname === '/mine/')
            address = profileUrl(owner);
        else if (url.pathname === '/contacts/list')
            html = `${accountNav(owner)}<h1>我的关注（2）</h1><ul class="user-list">${contactCard('f1')}${contactCard('f2')}</ul>`;
        else if (url.pathname === '/people/f2/collect' && start === '0')
            html = firstRecords;
        else if (url.pathname === '/people/f2/collect' && denied) {
            status = 429;
            html = '<title>Too many requests</title>';
        }
        return { status, url: address, text: async () => html, headers: new Headers(status === 429 ? { 'Retry-After': '120' } : {}) };
    };
    const options = { authorized: true, contactLimit: 2, pageMode: 'list', delayMs: 0 };
    const interrupted = await syncDoubanCircle(options, { state, fetch });
    assert.equal(interrupted.halted, true);
    assert.equal(interrupted.recentCircle, null);
    assert.equal(interrupted.failure.status, 429);
    assert.equal(interrupted.failure.request, 'music.douban.com/people/{id}/collect');
    assert.equal(interrupted.failure.start, '30');
    assert.ok(cooldown >= Date.now() + 118000);
    assert.equal(interrupted.batch.users.find(user => user.id === 'f2').coverage.collect, 'partial');
    assert.ok(!calls.some(path => /\/(wish|do)(:|$)/.test(path)));
    assert.ok([...saved.values()].every(value => !value.html));

    denied = false;
    calls.length = 0;
    const completed = await syncDoubanCircle({ ...options, resumeId: task.id }, { state, fetch });
    assert.deepEqual(calls, ['/mine/', '/people/f2/collect:30']);
    assert.equal(completed.reusedPages, 4);
    assert.equal(completed.halted, false);
    assert.deepEqual(completed.recentCircle.ids, ['f1', 'f2']);
});

test('old workspaces can recover a recent circle from saved batch provenance', () => {
    const old = { id: 'old', at: '2026-01-01', source: 'douban-mv3-sync (mode=grid, contacts=700)' };
    const full = { id: 'full', at: '2026-01-02', source: 'douban-mv3-sync (mode=grid, contacts=700, scope=all)' };
    const halted = { id: 'halted', at: '2026-01-03', source: 'douban-mv3-sync (mode=grid, contacts=700, halted)' };
    const circle = legacyDoubanCircle({
        workspace: { kind: 'real', self: 'me' },
        batches: [old, full, halted],
        users: [{ id: 'me' }, { id: 'f1' }, { id: 'f2' }, { id: 'inactive', active: false }],
        collections: [
            { user: 'me', batch: old.id, status: 'collect' },
            { user: 'f1', batch: old.id, status: 'collect' },
            { user: 'f2', batch: full.id, status: 'collect' },
            { user: 'f2', batch: halted.id, status: 'collect' },
            { user: 'inactive', batch: old.id, status: 'collect' },
        ],
    });
    assert.deepEqual(circle, { ids: ['f1'], at: old.at, legacy: true });
});

test('sync does not certify a one-person roster on a truncated or unrecognized response', async () => {
    const one = `<ul class="user-list">${contactCard('f1')}</ul>`;
    const options = { authorized: true, selfId: 'me1', includeSelfWishDo: false, delayMs: 0 };
    function run(source) {
        return syncDoubanCircle(options, {
            fetch: async url => {
                const page = new URL(url);
                const html = page.pathname === '/contacts/list' ? `${accountNav('me1')}${source}` : '<title>听过的音乐(0)</title>';
                return { status: 200, url: page.pathname === '/mine/' ? profileUrl('me1') : url, text: async () => html };
            },
        });
    }
    for (const [html, issue] of [
        [one, /没有提供可核对/],
        [`<h1>我的关注（700）</h1>${one}<div class="paginator"><span class="next">后页</span></div>`, /700 人，读取到 1 人/],
        [`${one}<div class="paginator"><span class="next"><a href="?tag=0">后页</a></span></div>`, /未能读取页码/],
    ]) {
        const result = await run(html);
        assert.equal(result.contactsCount, 1);
        assert.equal(result.rosterComplete, false);
        assert.match(result.rosterIssue, issue);
    }
    await assert.rejects(run('<main>其他页面</main>'), /没有识别到豆瓣关注列表/);
    const empty = await run('<h1>我关注的人（0）</h1>');
    assert.equal(empty.contactsCount, 0);
    assert.equal(empty.rosterComplete, true);
});

test('cover normalization, grid cover extraction, subject cover parsing, and schema validation work end-to-end', async () => {
    assert.equal(
        normalizeDoubanCoverUrl('http://img3.doubanio.com/view/subject/s/public/s29323477.jpg'),
        'https://img3.doubanio.com/view/subject/m/public/s29323477.jpg'
    );
    assert.equal(
        normalizeDoubanCoverUrl('https://img9.doubanio.com/view/subject/s/public/s3692155.jpg'),
        'https://img3.doubanio.com/view/subject/m/public/s3692155.jpg'
    );
    assert.equal(normalizeDoubanCoverUrl('https://img9.doubanio.com/icon/u1000001-1.jpg'), null);
    assert.equal(normalizeDoubanCoverUrl('https://evil.example/cover.jpg'), null);

    const gridWithCover = `<!doctype html><html><head><title>友邻甲听过的音乐(1)</title></head><body>
    <div class="grid-view">
      <div class="item comment-item">
        <div class="pic"><a href="https://music.douban.com/subject/26871265/"><img src="https://img3.doubanio.com/view/subject/s/public/s29323477.jpg"></a></div>
        <div class="info"><ul>
          <li class="title"><a href="https://music.douban.com/subject/26871265/"><em>Symphony No. 6</em></a></li>
          <li class="intro">Pittsburgh Symphony Orchestra / 2016-04-29 / 专辑 / 古典</li>
          <li><span class="rating5-t"></span><span class="date">2026-11-26</span></li>
        </ul></div>
      </div>
    </div></body></html>`;
    const parsed = parseCollectionPageHtml(gridWithCover, 'collect');
    assert.equal(parsed.items[0].cover, 'https://img3.doubanio.com/view/subject/m/public/s29323477.jpg');

    const subjectHtml = `<meta property="og:image" content="https://img2.doubanio.com/view/subject/m/public/s2742951.jpg">`;
    assert.equal(parseSubjectCover(subjectHtml), 'https://img2.doubanio.com/view/subject/m/public/s2742951.jpg');

    // Schema allows trusted doubanio cover URLs and strips untrusted origins.
    const validated = validate({
        schema: 1,
        kind: 'real',
        account: 'cover-test',
        self: 'me',
        observedAt: '2026-11-28T00:00:00Z',
        users: [{ id: 'me' }, { id: 'f1', coverage: { collect: 'complete' } }],
        albums: [
            { id: '26871265', title: 'S6', cover: 'https://img3.doubanio.com/view/subject/m/public/s29323477.jpg' },
            { id: '26871266', title: 'Untrusted', cover: 'https://attacker.invalid/x.jpg' },
        ],
        collections: [{ user: 'f1', album: '26871265', status: 'collect', rating: 5 }],
    });
    assert.equal(validated.albums.find(a => a.id === '26871265').cover, 'https://img3.doubanio.com/view/subject/m/public/s29323477.jpg');
    assert.equal(validated.albums.find(a => a.id === '26871266').cover, null);

    // Default syncDoubanCircle uses list mode for self and grid mode (preserving covers) for friends.
    const routes = new Map([
        ['https://www.douban.com/mine/', { status: 200, url: profileUrl('me1'), html: '<h1>Me</h1>' }],
        ['https://www.douban.com/contacts/list?tag=0&start=0', { status: 200, html: '<ul class="user-list"><li><h3><a href="https://www.douban.com/people/f1/">友邻一</a></h3></li></ul>' }],
        ['https://music.douban.com/people/me1/collect?start=0&sort=time&mode=list', { status: 200, html: '<title>我听过的音乐(0)</title><ul class="list-view"></ul>' }],
        ['https://music.douban.com/people/f1/collect?start=0&sort=time&mode=grid', { status: 200, html: gridWithCover }],
    ]);
    const synced = await syncDoubanCircle(
        { authorized: true, selfId: 'me1', contactLimit: 10, maxPagesPerStatus: 1, includeSelfWishDo: false, delayMs: 0 },
        { fetch: async url => ({ ...routes.get(url), url: routes.get(url).url || url, text: async () => routes.get(url).html }) }
    );
    assert.equal(synced.batch.albums[0].cover, 'https://img3.doubanio.com/view/subject/m/public/s29323477.jpg');
});

test('index.html has zero duplicate IDs, matches every app.js DOM reference, and rules_covers.json is valid', () => {
    const html = readFileSync(new URL('../extension/index.html', import.meta.url), 'utf8');
    const js = readFileSync(new URL('../extension/app.js', import.meta.url), 'utf8');
    const rules = JSON.parse(readFileSync(new URL('../extension/rules_covers.json', import.meta.url), 'utf8'));
    const htmlIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
    const dupes = htmlIds.filter((x, i) => htmlIds.indexOf(x) !== i);
    const jsIds = [...new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]))];
    const dynamicIds = new Set(['failedUser', 'detailListenersSection']);
    const missing = jsIds.filter(id => !htmlIds.includes(id) && !dynamicIds.has(id));
    assert.deepEqual(dupes, []);
    assert.deepEqual(missing, []);
    assert.ok(html.includes("img-src 'self' data: blob: https://*.doubanio.com"));
    assert.ok(html.includes("font-src 'self'"));
    assert.ok(html.includes('href="fonts.css"'));
    assert.equal(rules[0].action.type, 'modifyHeaders');
    assert.equal(rules[0].action.requestHeaders[0].header, 'Referer');
    assert.equal(rules[0].action.requestHeaders[0].value, 'https://music.douban.com/');
    assert.deepEqual(rules[0].condition.requestDomains, ['doubanio.com']);
});

test('regression suite for self-full decoupling, pagination proofs, response validation, cursor 20->50 splice, cooldown/budget, periodAvg, year filter, and conflicts', async () => {
    // BS-001 & BS-007: self runs full history in list mode while friends cap at maxPagesPerStatus; incomplete self marks unverified.
    const selfUrls = [];
    const friendUrls = [];
    const pageOf = (owner, total, ids, nextStart, mode = 'list', terminal = false) => `<title>${owner}听过的音乐(${total})</title><${mode === 'list' ? 'ul class="list-view"' : 'div class="grid-view"'}>
      ${ids.map(id => mode === 'list'
        ? `<li id="list${id}" class="item"><div class="title"><a href="https://music.douban.com/subject/${id}/">Album ${id}</a></div><div class="date"><span class="rating5-t"></span> 2026-11-01</div></li>`
        : `<div class="item comment-item"><li class="title"><a href="https://music.douban.com/subject/${id}/">Album ${id}</a></li><span class="date">2026-11-01</span></div>`).join('')}
    </${mode === 'list' ? 'ul' : 'div'}><div class="paginator"><span class="next">${nextStart != null ? `<a href="?start=${nextStart}">后页</a>` : (terminal ? '后页' : '')}</span></div>`;
    const syncRes = await syncDoubanCircle(
        { authorized: true, contactLimit: 1, maxPagesPerStatus: 1, includeSelfWishDo: true, delayMs: 0, unified: true },
        {
            fetch: async u => {
                const url = new URL(u);
                if (url.pathname === '/mine/') return { status: 200, url: profileUrl('me9'), text: async () => '<h1>Me9</h1>' };
                if (url.pathname === '/contacts/list') return { status: 200, url: u, text: async () => `${accountNav('me9')}<h1>我的关注（2）</h1><ul class="user-list">${contactCard('f1')}${contactCard('f2')}</ul>` };
                if (url.pathname.startsWith('/people/me9/')) {
                    selfUrls.push(u);
                    const st = url.pathname.split('/')[3];
                    const s = Number(url.searchParams.get('start'));
                    if (st === 'collect' && s === 0) return { status: 200, url: u, text: async () => pageOf('me9', 2, ['101'], 30, 'list') };
                    if (st === 'collect' && s === 30) return { status: 200, url: u, text: async () => pageOf('me9', 2, ['102'], null, 'list', true) };
                    return { status: 200, url: u, text: async () => '<title>空想听的音乐(0)</title><ul class="list-view"></ul>' };
                }
                friendUrls.push(u);
                return { status: 200, url: u, text: async () => pageOf('f1', 30, ['201'], 15, 'grid') };
            },
        }
    );
    assert.ok(selfUrls.every(u => u.includes('mode=list')));
    assert.ok(selfUrls.some(u => u.includes('/collect?start=30')));
    assert.equal(syncRes.batch.users.find(u => u.id === 'me9').coverage.collect, 'complete');
    assert.equal(syncRes.batch.users.find(u => u.id === 'f1').coverage.collect, 'partial');
    assert.ok(friendUrls.every(u => u.includes('mode=grid')));
    assert.equal(syncRes.rosterIssue, null);

    // BS-002 + Bug 2: malformed/missing-total/nextInvalid page never complete; small ghost gap on terminal page IS complete.
    const invalidNext = parseCollectionPageHtml('<div class="grid-view"><div class="item comment-item"><li class="title"><a href="https://music.douban.com/subject/1/">A</a></li></div></div><div class="paginator"><span class="next"><a href="?sort=time">后页</a></span></div>');
    assert.equal(invalidNext.nextInvalid, true);
    const ghostComplete = await syncDoubanCircle(
        { authorized: true, selectedUsers: [{ id: 'ghost1', name: 'Ghost' }], includeSelfWishDo: false, maxPagesPerStatus: 0, delayMs: 0 },
        {
            fetch: async u => {
                const url = new URL(u);
                if (url.pathname === '/mine/') return { status: 200, url: profileUrl('me9'), text: async () => '<h1>Me9</h1>' };
                if (url.pathname.startsWith('/people/me9/')) return { status: 200, url: u, text: async () => '<title>空(0)</title><ul class="list-view"></ul>' };
                return { status: 200, url: u, text: async () => pageOf('ghost1', 4, ['301', '302'], null, 'grid', true) };
            },
        }
    );
    assert.equal(ghostComplete.batch.users.find(u => u.id === 'ghost1').coverage.collect, 'complete');

    // BS-003: wrong target user/status on HTTP 200 rejected safely.
    const mismatch = await syncDoubanCircle(
        { authorized: true, selectedUsers: [{ id: 'target1', name: 'Target' }], includeSelfWishDo: false, delayMs: 0 },
        {
            fetch: async u => {
                const url = new URL(u);
                if (url.pathname === '/mine/') return { status: 200, url: profileUrl('me9'), text: async () => '<h1>Me9</h1>' };
                if (url.pathname.startsWith('/people/me9/')) return { status: 200, url: u, text: async () => '<title>空(0)</title><ul class="list-view"></ul>' };
                return { status: 200, url: 'https://music.douban.com/people/someone_else/collect?start=0', text: async () => pageOf('else', 1, ['999'], null, 'grid', true) };
            },
        }
    );
    assert.equal(mismatch.halted, true);
    assert.match(mismatch.haltReason, /不匹配/);

    // BS-008: parseSubjectDetails extracts both cover and globalCount.
    const details = parseSubjectDetails('<meta property="og:image" content="https://img9.doubanio.com/view/subject/s/public/s123.jpg"><span property="v:votes">1,234</span>');
    assert.equal(details.cover, 'https://img3.doubanio.com/view/subject/m/public/s123.jpg');
    assert.equal(details.globalCount, 1234);

    // BS-010 + 1->2 pages persistent cursor splice & incremental reuse + BS-011/012 cooldown & budget persist.
    const cursors = new Map();
    const persistedCps = [];
    let cooldownUntil = 0;
    const cursorState = {
        async checkCooldown() { if (cooldownUntil > Date.now()) throw Error('冷却中'); },
        async recordCooldown(at) { if (at) cooldownUntil = at; },
        async saveBudget(cp) { persistedCps.push(cp); },
        async readCursor(w, uid, st) { return cursors.get(`${w}:${uid}:${st}`) ?? null; },
        async saveCursor(c) { cursors.set(`${c.workspace}:${c.userId}:${c.status}`, c); },
        async start(input) { return { id: 't1', ...input }; },
        async read() {},
        async save() {},
        async pause() {},
    };
    const friendStartsRun1 = [];
    const friendStartsRun2 = [];
    const runWithDepth = (pages, logStarts) => syncDoubanCircle(
        { authorized: true, selectedUsers: [{ id: 'c1', name: 'C1' }], maxPagesPerStatus: pages, includeSelfWishDo: false, pageMode: 'grid', delayMs: 0, unified: true },
        {
            state: cursorState,
            fetch: async u => {
                const url = new URL(u);
                if (url.pathname === '/mine/') return { status: 200, url: profileUrl('me9'), text: async () => '<h1>Me9</h1>' };
                if (url.pathname.startsWith('/people/me9/')) return { status: 200, url: u, text: async () => '<title>空(0)</title><ul class="list-view"></ul>' };
                const s = Number(url.searchParams.get('start'));
                logStarts.push(s);
                if (s === 0) return { status: 200, url: u, text: async () => pageOf('c1', 60, ['4001', '4002'], 15, 'grid') };
                if (s === 15) return { status: 200, url: u, text: async () => pageOf('c1', 60, ['4003', '4004'], 30, 'grid') };
                return { status: 200, url: u, text: async () => pageOf('c1', 60, ['4005', '4006'], 45, 'grid') };
            },
        }
    );
    await runWithDepth(1, friendStartsRun1);
    assert.deepEqual(friendStartsRun1, [0]);
    assert.ok(persistedCps.length > 0);
    const expanded = await runWithDepth(2, friendStartsRun2);
    assert.ok(expanded.batch.albums.some(a => a.id === '4004'));
    // Expanding 2 -> 3 skips start=0 completely, starting at 1-page anchor overlap (start=15) then start=30!
    const friendStartsRun2to3 = [];
    const expanded3 = await runWithDepth(3, friendStartsRun2to3);
    assert.deepEqual(friendStartsRun2to3, [15, 30]);
    assert.ok(expanded3.batch.albums.some(a => a.id === '4006'));
    // Re-running at <=3 pages reuses completely with 0 friend requests!
    const friendStartsRun3 = [];
    const skipped = await runWithDepth(3, friendStartsRun3);
    assert.deepEqual(friendStartsRun3, []);
    assert.equal(skipped.reusedUsers, 1);

    cooldownUntil = Date.now() + 30000;
    await assert.rejects(syncDoubanCircle({ authorized: true }, { state: cursorState, fetch: async () => ({}) }), /冷却中/);

    // BS-015 (periodAvg) & BS-020 (strict yearFrom/yearTo) & BS-004 (stalePositive) & BS-001 (selfEvidence).
    const testData = {
        workspace: { self: 'me', rosterComplete: true },
        users: [
            { id: 'me', coverage: { collect: 'partial' } },
            { id: 'f1', coverage: { collect: 'complete' }, lastAt: '2026-11-28T00:00:00.000Z' },
            { id: 'f2', coverage: { collect: 'partial' }, lastAt: '2026-11-28T00:00:00.000Z' },
        ],
        albums: [{ id: '1', title: '1999 Best Of', year: 2020 }],
        collections: [
            { user: 'f1', album: '1', status: 'collect', rating: 5, markedOn: '2020-01-01', at: '2026-11-28T00:00:00.000Z' },
            { user: 'f2', album: '1', status: 'collect', rating: 1, markedOn: '2026-11-15', at: '2026-11-01T00:00:00.000Z' },
        ],
        prefs: [],
    };
    const analyzed = analyze(testData, { period: { from: '2026-11-01', to: '2026-11-28' } });
    assert.equal(analyzed.selfEvidence.complete, false);
    assert.equal(analyzed.rows[0].ownEvidence, 'unverified');
    assert.equal(analyzed.rows[0].stalePositive, 1);
    assert.equal(analyzed.rows[0].avg, 3);
    assert.equal(analyzed.rows[0].periodAvg, 1);
    assert.equal(analyzed.rows[0].periodRated, 1);
    assert.equal(ranking(analyzed.rows, { view: 'miss', yearFrom: 1990, yearTo: 1999 }).length, 0);

    // Upgrade resilience: background.js guards SW listeners, douban-state.js guards onblocked/onversionchange/unified resume.
    const bgSrc = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
    const stSrc = readFileSync(new URL('../extension/douban-state.js', import.meta.url), 'utf8');
    assert.ok(bgSrc.includes("typeof window === 'undefined'"));
    assert.ok(stSrc.includes('req.onblocked'));
    assert.ok(stSrc.includes('db.onversionchange'));
    assert.ok(stSrc.includes("'unified'"));
});

test('progressive full-circle random sampling, cached roster + expansion, and sort=rating high-star prefix fast scan', async () => {
    const cursors = new Map();
    const rosters = new Map();
    const state = {
        async checkCooldown() {},
        async recordCooldown() {},
        async saveBudget() {},
        async readRoster(w) { return rosters.get(w) ?? null; },
        async saveRoster(w, data) { rosters.set(w, data); },
        async readCursor(w, uid, st) { return cursors.get(`${w}:${uid}:${st}`) ?? null; },
        async saveCursor(c) { cursors.set(`${c.workspace}:${c.userId}:${c.status}`, c); },
        async start(input) { return { id: 'p4', ...input }; },
        async read() {},
        async save() {},
        async pause() {},
    };
    const total = 10;
    const allIds = Array.from({ length: total }, (_, i) => `f${i}`);
    const expectedOrder = shuffle([...allIds].sort(), 42);
    const contactsHtml = `${accountNav('s1')}<h1>我关注的人（${total}）</h1><ul class="user-list">${allIds.map(id => contactCard(id)).join('')}</ul><div class="paginator"><span class="next">后页</span></div>`;
    const fullFriendPage = (id, albumId, stars = 5, nextStart = null) => `<title>${id}听过的音乐(${nextStart != null ? 2 : 1})</title><ul class="list-view">
      <li id="list${albumId}" class="item"><div class="title"><a href="https://music.douban.com/subject/${albumId}/">Album ${albumId}</a></div><div class="date"><span class="rating${stars}-t"></span> 2026-11-20</div></li>
    </ul><div class="paginator"><span class="next">${nextStart != null ? `<a href="?start=${nextStart}">后页</a>` : '后页'}</span></div>`;

    let contactFetches = 0;
    const fetchedFriends = [];
    const mockFetch = async u => {
        const url = new URL(u);
        if (url.pathname === '/mine/') return { status: 200, url: profileUrl('s1'), text: async () => '<h1>S1</h1>' };
        if (url.pathname === '/contacts/list') {
            contactFetches++;
            return { status: 200, url: u, text: async () => contactsHtml };
        }
        if (url.pathname.startsWith('/people/s1/'))
            return { status: 200, url: u, text: async () => '<title>我听过的音乐(0)</title><ul class="list-view"></ul>' };
        const fid = url.pathname.split('/')[2];
        fetchedFriends.push(`${fid}:${url.searchParams.get('sort')}:${url.searchParams.get('start')}`);
        return { status: 200, url: u, text: async () => fullFriendPage(fid, String(8000 + Number(fid.slice(1)))) };
    };

    // 1) Initial full-circle random sample s=3: fetches full roster + ONLY 3 sampled friends, giving canEstimate === true!
    const run1 = await syncDoubanCircle(
        { authorized: true, contactLimit: 0, fullRoster: true, maxPagesPerStatus: 0, sampleSize: 3, sampleSeed: 42, includeSelfWishDo: false, pageMode: 'list', delayMs: 0, unified: true },
        { state, fetch: mockFetch }
    );
    assert.equal(contactFetches, 1);
    assert.equal(run1.reusedRoster, false);
    assert.equal(run1.rosterComplete, true);
    assert.equal(run1.batch.users.length, 11);
    assert.deepEqual(run1.sampledIds, expectedOrder.slice(0, 3));
    assert.deepEqual(fetchedFriends.map(x => x.split(':')[0]), expectedOrder.slice(0, 3));

    const v1 = validate(run1.batch);
    const a1 = analyze({ workspace: { self: v1.self, rosterComplete: v1.rosterComplete }, users: v1.users, albums: v1.albums, collections: v1.collections, prefs: [] }, { mode: 'sample', sample: 3, seed: 42 });
    assert.equal(a1.N, 10);
    assert.equal(a1.s, 3);
    assert.equal(a1.canEstimate, true);
    assert.equal(a1.failures.length, 0);

    // 2) Expand sample 3 -> 5: 0 roster requests (cached!), skips first 3 friends via cursors, fetches ONLY #4 and #5!
    fetchedFriends.length = 0;
    const run2 = await syncDoubanCircle(
        { authorized: true, contactLimit: 0, fullRoster: true, maxPagesPerStatus: 0, sampleSize: 5, sampleSeed: 42, includeSelfWishDo: false, pageMode: 'list', delayMs: 0, unified: true },
        { state, fetch: mockFetch }
    );
    assert.equal(contactFetches, 1);
    assert.equal(run2.reusedRoster, true);
    assert.equal(run2.reusedUsers, 3);
    assert.deepEqual(fetchedFriends.map(x => x.split(':')[0]), expectedOrder.slice(3, 5));

    // 3) sortOrder='rating-5' stops immediately on page containing a 4★ item and marks partial without breaking sort=time.
    const starCalls = [];
    const starRes = await syncDoubanCircle(
        { authorized: true, selectedUsers: [{ id: 'star_user', name: 'Star' }], sortOrder: 'rating-5', includeSelfWishDo: false, pageMode: 'list', delayMs: 0, unified: true },
        {
            state,
            fetch: async u => {
                const url = new URL(u);
                if (url.pathname === '/mine/') return { status: 200, url: profileUrl('s1'), text: async () => '<h1>S1</h1>' };
                if (url.pathname.startsWith('/people/s1/')) return { status: 200, url: u, text: async () => '<title>空(0)</title><ul class="list-view"></ul>' };
                starCalls.push(`${url.searchParams.get('sort')}:${url.searchParams.get('start')}`);
                return {
                    status: 200, url: u,
                    text: async () => `<title>Star听过的音乐(60)</title><ul class="list-view">
                      <li id="list9101" class="item"><div class="title"><a href="https://music.douban.com/subject/9101/">Five</a></div><div class="date"><span class="rating5-t"></span> 2026-11-01</div></li>
                      <li id="list9102" class="item"><div class="title"><a href="https://music.douban.com/subject/9102/">Four</a></div><div class="date"><span class="rating4-t"></span> 2026-11-01</div></li>
                    </ul><div class="paginator"><span class="next"><a href="?start=30">后页</a></span></div>`,
                };
            },
        }
    );
    assert.deepEqual(starCalls, ['rating:0']);
    assert.equal(starRes.batch.users.find(u => u.id === 'star_user').coverage.collect, 'partial');
});
