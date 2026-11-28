import { day } from './temporal.js';
// Inspect an authorized saved HTML file without inserting it into the live document.
// Parse only into inert template contents, then remove resource/active nodes. Never adopt them.
export function inspectHTML(html) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const doc = template.content;
    for (const node of doc.querySelectorAll('script,style,iframe,object,embed,video,audio,svg,math,template,noscript,img,link,base,meta,source'))
        node.remove();
    let body = doc.textContent || '', title = doc.querySelector('title')?.textContent || '';
    const restricted = /访问受限|请求过于频繁|异常请求|验证码|captcha|too many requests|access denied|\b403 forbidden\b|\b429\b/i.test(title + ' ' + body.slice(0, 3000));
    const login = !!doc.querySelector('form[action*="login"],input[type="password"]') || /登录豆瓣|登录后查看|请先登录/.test(title + ' ' + body.slice(0, 1000));
    const rows = new Map();
    for (const a of doc.querySelectorAll('a[href*="/subject/"]')) {
        let url = a.getAttribute('href') || '', m = url.match(/^(?:https?:\/\/music\.douban\.com)?\/subject\/(\d+)\/?(?:[?#].*)?$/);
        if (!m)
            continue;
        let card = a.closest('.item,.grid-view-item,.list-view-item') || a.closest('li');
        let name = a.textContent.trim();
        if (!name)
            continue;
        let star = card?.querySelector('[class*="rating"][class*="-t"]');
        let rating = star?.className.match(/(?:^|\s)rating([1-5])-t(?:\s|$)/)?.[1];
        let markedOn = null;
        let dateText = card?.querySelector('.date')?.textContent?.trim();
        let dateMatch = dateText?.match(/\b(\d{4}-\d{2}-\d{2})\b/);
        if (dateMatch) {
            try {
                markedOn = day(dateMatch[1]);
            }
            catch { }
        }
        rows.set(m[1], { id: m[1], title: name, rating: rating ? Number(rating) : null, markedOn, dateEvidence: markedOn ? 'candidate .date; verify collection status and meaning' : null });
    }
    let pages = [...doc.querySelectorAll('a[href*="start="]')].map(a => Number((a.getAttribute('href') || '').match(/[?&]start=(\d+)/)?.[1])).filter(Number.isFinite);
    const explicitStars = [...rows.values()].map(r => r.rating).filter(r => r != null);
    let orderEvidence = { explicitStars: explicitStars.length, unknownOrUnrated: rows.size - explicitStars.length, nonIncreasing: explicitStars.length >= 2 ? explicitStars.every((r, i) => i === 0 || explicitStars[i - 1] >= r) : null, completePrefix: false };
    return { title, restricted, login, orderEvidence, classification: restricted ? 'restricted' : login ? 'login-required' : rows.size ? 'collection-candidate' : 'unverified', records: [...rows.values()], pageOffsets: [...new Set(pages)].sort((a, b) => a - b), complete: false, note: '仅本地结构诊断。未验证页面归属、全集、空集合、分页连续性与好友听过语义；任何结果都不自动宣称完整。' };
}
