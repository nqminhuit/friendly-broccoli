// Talks to the llama.cpp server for the tabs (pages never see it), relays the per-site toggle,
// and shows each tab's state on the badge.
importScripts('settings.js');
const { KEY: SETTINGS, DEFAULT_SETTINGS, isLoopbackUrl } = globalThis.bcoinSettings;
const TOGGLE_COMMAND = 'toggle-bcoin';
// Loading or waking a model takes seconds; only a newer request cuts an older one short.
const REQUEST_TIMEOUT_MS = 120000;
const ERROR_BADGE = '!';
const inflight = new Map();

async function settings() {
    const { [SETTINGS]: s } = await chrome.storage.local.get(SETTINGS);
    return { ...DEFAULT_SETTINGS, ...s };
}

function headers(s) {
    const h = { 'Content-Type': 'application/json' };
    if (s.key) h.Authorization = `Bearer ${s.key}`;
    return h;
}

function badge(tabId, text, color, title) {
    chrome.action.setBadgeText({ tabId, text });
    chrome.action.setBadgeBackgroundColor({ tabId, color });
    chrome.action.setTitle({ tabId, title });
}

function onBadge(tabId) {
    badge(tabId, 'AI', '#2e7d32', 'bcoin: on for this site');
}

// A late answer must not turn the badge back on: success only clears an error, an error only marks a site still on.
async function settleBadge(tabId, error) {
    const text = await chrome.action.getBadgeText({ tabId });
    if (error && text) badge(tabId, ERROR_BADGE, '#c62828', `bcoin: ${error}`);
    else if (!error && text === ERROR_BADGE) onBadge(tabId);
}

// The controller is registered before any await, so switching the site off also stops a request still being set up.
async function infill(tabId, ctx) {
    if (inflight.has(tabId)) inflight.get(tabId).abort();
    const controller = new AbortController();
    inflight.set(tabId, controller);
    try {
        return await fetchInfill(await settings(), ctx, controller.signal);
    } finally {
        if (inflight.get(tabId) === controller) inflight.delete(tabId);
    }
}

async function fetchInfill(s, ctx, signal) {
    if (!isLoopbackUrl(s.url)) throw new Error(`server URL must be http on 127.0.0.1 or localhost: ${s.url}`);
    const body = {
        input_prefix: ctx.prefix,
        input_suffix: ctx.suffix,
        prompt: ctx.middle,
        // llama.cpp puts these chunks before the code context, as it does for other files of a project.
        input_extra: ctx.extra ? [{ filename: 'page', text: ctx.extra }] : [],
        n_predict: s.nPredict,
        n_indent: ctx.nIndent,
        t_max_predict_ms: s.tMaxPredictMs,
        stream: false,
        cache_prompt: true,
        top_k: 40,
        top_p: 0.9,
        samplers: ['top_k', 'top_p', 'infill'],
        response_fields: ['content'],
    };
    if (s.model) body.model = s.model;
    const res = await fetch(s.url.replace(/\/$/, '') + '/infill', {
        method: 'POST',
        headers: headers(s),
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((json.error && json.error.message) || `HTTP ${res.status}`);
    const first = Array.isArray(json) ? json[0] : json;
    return typeof (first && first.content) === 'string' ? first.content : '';
}

// What the options page shows for "Test connection".
async function testConnection() {
    const s = await settings();
    if (!isLoopbackUrl(s.url)) return `URL must be http on 127.0.0.1 or localhost: ${s.url}`;
    const base = s.url.replace(/\/$/, '');
    try {
        const health = await fetch(base + '/health', { signal: AbortSignal.timeout(5000) });
        if (!health.ok) return `Server answered /health with HTTP ${health.status}`;
        const models = await fetch(base + '/models', { headers: headers(s), signal: AbortSignal.timeout(5000) });
        if (models.status === 401) return 'Server is up, but it rejected the API key';
        if (!models.ok) return 'Server is up';
        const list = ((await models.json()).data || []).map((m) => ({ id: m.id, status: m.status && m.status.value }));
        if (!s.model) return list.length > 1 ? `Server is up; it serves several models, so set one: ${list.map((m) => m.id).join(', ')}` : 'Server is up';
        const m = list.find((x) => x.id === s.model);
        if (!m) return `Server is up, but it has no model "${s.model}"; it has: ${list.map((x) => x.id).join(', ')}`;
        return `Server is up; ${s.model} is ${m.status || 'available'}${m.status === 'unloaded' ? ' (the first suggestion loads it)' : ''}`;
    } catch (e) {
        return `Cannot reach ${base}: ${e.message}`;
    }
}

async function toggle(tab) {
    if (!tab || tab.id === undefined) return;
    try {
        await chrome.tabs.sendMessage(tab.id, { type: 'toggle' }, { frameId: 0 });
    } catch {
        // No content script in this tab (brave:// pages).
    }
}

chrome.action.onClicked.addListener(toggle);
chrome.commands.onCommand.addListener(async (command, tab) => {
    if (command !== TOGGLE_COMMAND) return;
    toggle(tab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0]);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const tabId = sender.tab && sender.tab.id;
    if (msg.type === 'state' && tabId !== undefined) {
        if (msg.enabled) {
            onBadge(tabId);
        } else {
            if (inflight.has(tabId)) inflight.get(tabId).abort();
            badge(tabId, '', '#2e7d32', 'bcoin: off for this site');
        }
    } else if (msg.type === 'infill' && tabId !== undefined) {
        infill(tabId, msg.ctx).then(
            (content) => {
                settleBadge(tabId).catch(() => {});
                sendResponse({ content });
            },
            (e) => {
                if (e.name !== 'AbortError') settleBadge(tabId, e.message).catch(() => {});
                sendResponse({ error: e.message, aborted: e.name === 'AbortError' });
            });
        return true;
    } else if (msg.type === 'test') {
        testConnection().then(sendResponse);
        return true;
    }
});
