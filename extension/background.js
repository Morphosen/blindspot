export async function ensureScopedCoverRefererRule() {
    const dnr = globalThis.chrome?.declarativeNetRequest;
    const extId = globalThis.chrome?.runtime?.id;
    if (!dnr?.updateSessionRules || !extId)
        return;
    try {
        await dnr.updateSessionRules({
            removeRuleIds: [1],
            addRules: [{
                id: 1,
                priority: 1,
                action: {
                    type: 'modifyHeaders',
                    requestHeaders: [{ header: 'Referer', operation: 'set', value: 'https://music.douban.com/' }],
                },
                condition: {
                    requestDomains: ['doubanio.com'],
                    resourceTypes: ['image'],
                    initiatorDomains: [extId],
                },
            }],
        });
    }
    catch { }
}

if (typeof window === 'undefined') {
    if (globalThis.chrome?.action?.onClicked)
        chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: chrome.runtime.getURL('index.html') }));
    if (globalThis.chrome?.runtime?.onInstalled)
        chrome.runtime.onInstalled.addListener(() => { ensureScopedCoverRefererRule(); });
    if (globalThis.chrome?.runtime?.onStartup)
        chrome.runtime.onStartup.addListener(() => { ensureScopedCoverRefererRule(); });
    ensureScopedCoverRefererRule();
}
