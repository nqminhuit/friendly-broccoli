// Loads the real extension into headless Chrome over CDP and types into a local page.
// Run: node --test vtelex/e2e.test.mjs (skips when Chrome is missing; set CHROME to its path).
import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME, it, launchChrome, sleep, until } from '../test/chrome.mjs';

const EXT = path.dirname(fileURLToPath(import.meta.url));
const PAGE = '<!doctype html><body><input id=i><textarea id=t></textarea><div id=d contenteditable></div>'
    + '<input id=p type=password><input id=e type=email><input id=ro value=ko readonly>'
    + '<iframe id=f src="/frame"></iframe></body>';
const FRAME = '<!doctype html><body><input id=fi></body>';
const FIELDS = ['#i', '#t', '#d'];

let browser, send, evaluate, attach, navigate, server, site, otherSite, sw, page, extId;

const ACTIVE_TAB = '(await chrome.tabs.query({}))[0]';
const toggle = () => evaluate(sw, `(async () => { await chrome.tabs.sendMessage(${ACTIVE_TAB}.id, { type: 'toggle' }, { frameId: 0 }); })()`);
const badge = () => evaluate(sw, `(async () => chrome.action.getBadgeText({ tabId: ${ACTIVE_TAB}.id }))()`);
const flashCount = () => evaluate(page, `[...document.body.children].filter((e) => !e.id).length`);
const open = (url) => navigate(page, url);

// Types text into the field; \b is Backspace. root is the document the field is in (an iframe's, say).
// Returns the field's text with non-breaking spaces as spaces.
async function type(selector, text, session = page, root = 'document') {
    const el = `${root}.querySelector('${selector}')`;
    await evaluate(session, `${el}.focus()`);
    for (const ch of text) {
        if (ch === '\b') {
            await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, session);
            await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, session);
            continue;
        }
        const code = { ' ': 'Space', '?': 'Slash', '.': 'Period' }[ch] || `Key${ch.toUpperCase()}`;
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, code, windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0) }, session);
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code }, session);
    }
    const value = await evaluate(session, `(e => e.tagName === 'DIV' ? e.innerText : e.value)(${el})`);
    return value.replace(/\u00a0/g, ' ');
}

before(async () => {
    if (!CHROME) return;
    server = http.createServer((req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end(req.url === '/frame' ? FRAME : PAGE);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    site = `http://127.0.0.1:${port}/`;
    otherSite = `http://localhost:${port}/`;
    browser = await launchChrome({ extensions: [EXT] });
    ({ send, evaluate, attach, navigate } = browser);
    extId = browser.extensionIds[0];
    sw = await browser.attachWorker(extId);
    page = await attach((t) => t.type === 'page');
    await open(site);
});

after(async () => {
    if (!CHROME) return;
    if (server) server.close();
    if (browser) await browser.close();
});

it('a new site starts in English', async () => {
    assert.equal(await badge(), 'EN');
    assert.equal(await type('#i', 'tieengs'), 'tieengs');
});

it('toggling switches the site to Vietnamese and flashes the mode', async () => {
    await toggle();
    await until(async () => (await flashCount()) === 1, 'the mode flash');
    assert.equal(await badge(), 'VI');
    await until(async () => (await flashCount()) === 0, 'the mode flash to end');
});

for (const selector of FIELDS) {
    it(`${selector}: repeated mark escape with late marks and shortcuts`, async () => {
        await evaluate(page, `(e => { e.value = ''; e.textContent = ''; })(document.querySelector('${selector}'))`);
        assert.equal(await type(selector, 'dataa Dataa DATAA genee homoo, tieengs ko?'), 'data Data DATA gene homo, tiếng không?');
    });

    it(`${selector}: telex, shortcuts and Backspace undo`, async () => {
        await evaluate(page, `(e => { e.value = ''; e.textContent = ''; })(document.querySelector('${selector}'))`);
        assert.equal(await type(selector, 'tieengs ko?'), 'tiếng không?');
        assert.equal(await type(selector, ' ko \b'), 'tiếng không? ko ');
        assert.equal(await type(selector, '\b'), 'tiếng không? ko');
        assert.equal(await type(selector, '. tieengs\b'), 'tiếng không? không. tiến');
    });
}

it('the mode is per site and remembered', async () => {
    await open(site + 'again');
    assert.equal(await badge(), 'VI');
    await open(otherSite);
    assert.equal(await badge(), 'EN');
    assert.equal(await type('#i', 'tieengs'), 'tieengs');
});

it('shortcuts saved on the options page apply', async () => {
    await open(`chrome-extension://${extId}/options.html`);
    assert.match(await evaluate(page, `document.getElementById('macros').value`), /ko = không/);
    await evaluate(page, `document.getElementById('macros').value += 'xyz = xin chào\\n'; document.getElementById('save').click()`);
    await until(async () => /^Saved/.test(await evaluate(page, `document.getElementById('status').textContent`)), 'the save');
    await open(site);
    assert.equal(await type('#i', 'xyz '), 'xin chào ');
});

async function superSpace(modifiers, session = page) {
    const key = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, modifiers };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }, session);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, session);
}

const META = 4;
const META_SHIFT = 12;
const padTargets = async () => (await send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page' && t.url.endsWith('/pad.html'));
const padReady = (pad) => until(() => evaluate(pad, `document.readyState === 'complete' && !!document.getElementById('pad')`).catch(() => false),
                                'the pad to load');

it('Super+Space flips the mode without typing a space', async () => {
    await open(site + 'super');
    await toggle();
    await until(async () => (await badge()) === 'EN', 'the English badge');
    await evaluate(page, `document.querySelector('#i').value = ''; document.querySelector('#i').focus()`);
    await superSpace(META);
    await until(async () => (await badge()) === 'VI', 'the Vietnamese badge');
    assert.equal(await evaluate(page, `document.querySelector('#i').value`), '');
    await superSpace(META);
    await until(async () => (await badge()) === 'EN', 'the English badge again');
});

it('Shift+Super+Space opens the pad, which types Vietnamese and copies on Enter', async () => {
    const before = badge();
    await evaluate(page, `document.querySelector('#i').focus()`);
    await superSpace(META_SHIFT);
    assert.equal(await before, 'EN');
    assert.equal(await badge(), 'EN');
    await until(async () => (await padTargets()).length === 1, 'the pad window');

    const pad = await attach((t) => t.type === 'page' && t.url.endsWith('/pad.html'));
    await padReady(pad);
    // The shortcut expands when Enter ends the word, so it is only in the copied text.
    assert.equal(await type('#pad', 'tieengs ko', pad), 'tiếng ko');
    // Headless clipboard access is unreliable, so the write is captured in storage instead.
    await evaluate(pad, `navigator.clipboard.writeText = async (text) => chrome.storage.local.set({ padTest: text })`);
    // Enter closes the pad, so these may never be answered: they are not awaited.
    send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, pad).catch(() => {});
    send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, pad).catch(() => {});
    await until(async () => (await padTargets()).length === 0, 'the pad to close');
    assert.equal(await evaluate(sw, `(async () => (await chrome.storage.local.get('padTest')).padTest)()`), 'tiếng không');
});

async function setMode(vi) {
    const want = vi ? 'VI' : 'EN';
    if ((await badge()) !== want) await toggle();
    await until(async () => (await badge()) === want, `the ${want} badge`);
}

async function openPad() {
    await superSpace(META_SHIFT);
    await until(async () => (await padTargets()).length === 1, 'the pad window');
    const pad = await attach((t) => t.type === 'page' && t.url.endsWith('/pad.html'));
    await padReady(pad);
    return pad;
}

async function closePad(pad) {
    // No keyUp, and not awaited: the keydown closes the window, so its answer may never come.
    send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, pad).catch(() => {});
    await until(async () => (await padTargets()).length === 0, 'the pad to close');
}

const padMode = (pad) => evaluate(pad, `document.getElementById('mode').textContent`);

it('password and email fields are left alone in VI mode, text fields convert', async () => {
    await open(site + 'fields');
    await setMode(true);
    assert.equal(await type('#p', 'tieengs'), 'tieengs');
    assert.equal(await type('#e', 'tieengs'), 'tieengs');
    assert.equal(await type('#i', 'tieengs'), 'tiếng');
});

it('read-only fields keep their text in VI mode', async () => {
    await open(site + 'fields');
    await setMode(true);
    await evaluate(page, `(e => { e.focus(); e.setSelectionRange(e.value.length, e.value.length); })(document.querySelector('#ro'))`);
    assert.equal(await type('#ro', 's '), 'ko');
});

it('Super+Space in a frame flips the site, and the pad keeps its own mode', async () => {
    await open(site + 'with-frame');
    await setMode(false);
    const pad = await openPad();
    await superSpace(META, pad);
    await until(async () => (await padMode(pad)) === 'EN', 'the pad to show EN');
    await evaluate(page, `(() => { const f = document.getElementById('f'); f.contentWindow.focus(); f.contentDocument.querySelector('#fi').focus(); })()`);
    await superSpace(META);
    await until(async () => (await badge()) === 'VI', 'the Vietnamese badge');
    assert.equal(await type('#fi', 'tieengs', page, `document.getElementById('f').contentDocument`), 'tiếng');
    assert.equal(await padMode(pad), 'EN');
    await closePad(pad);
});

it('scripted key events neither flip the mode nor open the pad', async () => {
    await open(site + 'fields');
    await setMode(false);
    const fire = (init) => evaluate(page, `document.querySelector('#i').dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key: ' ', code: 'Space', bubbles: true, cancelable: true, ...init })}))`);
    await fire({ metaKey: true });
    await fire({ metaKey: true, shiftKey: true });
    await sleep(500);
    assert.equal(await badge(), 'EN');
    assert.equal((await padTargets()).length, 0);
});

it('options: ignored shortcuts stay in the status, and reset only waits for Save', async () => {
    await open(`chrome-extension://${extId}/options.html`);
    const status = () => evaluate(page, `document.getElementById('status').textContent`);
    const stored = () => evaluate(sw, `(async () => (await chrome.storage.local.get('macros')).macros ?? null)()`);
    await evaluate(page, `document.getElementById('macros').value += 'k8 = x\\n'; document.getElementById('save').click()`);
    await until(async () => /ignored k8/.test(await status()), 'the ignored-shortcut message');
    await sleep(2500);
    assert.match(await status(), /ignored k8/);
    const saved = await stored();
    assert.match(saved, /k8 = x/);

    await evaluate(page, `document.getElementById('reset').click()`);
    assert.equal(await evaluate(page, `document.getElementById('macros').value === vtelexMacros.DEFAULT_MACROS`), true);
    assert.equal(await stored(), saved);

    await evaluate(page, `document.getElementById('save').click()`);
    await until(async () => (await stored()) === null, 'the defaults to be saved');
});

it('pad shows its mode, and Esc closes it without copying', async () => {
    await open(site + 'fields');
    const pad = await openPad();
    assert.equal(await padMode(pad), 'VI');
    await superSpace(META, pad);
    await until(async () => (await padMode(pad)) === 'EN', 'the pad to show EN');
    await evaluate(sw, `chrome.storage.local.remove('padCopy')`);
    await evaluate(pad, `navigator.clipboard.writeText = async (t) => chrome.storage.local.set({ padCopy: t })`);
    await type('#pad', 'abc', pad);
    await closePad(pad);
    assert.equal(await evaluate(sw, `(async () => (await chrome.storage.local.get('padCopy')).padCopy ?? null)()`), null);
});

it('a failed copy keeps the pad open with its text and says so', async () => {
    await open(site + 'fields');
    const pad = await openPad();
    await evaluate(pad, `navigator.clipboard.writeText = async () => { throw new Error('denied'); }`);
    assert.equal(await type('#pad', 'tieengs', pad), 'tiếng');
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, pad);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, pad);
    await until(() => evaluate(pad, `document.getElementById('copy-status').textContent`).then((t) => /Copy failed/.test(t)), 'the copy failure');
    assert.equal((await padTargets()).length, 1);
    assert.equal(await evaluate(pad, `document.getElementById('pad').value`), 'tiếng');
    await closePad(pad);
});
