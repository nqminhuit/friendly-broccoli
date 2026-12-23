// Loads the real extension into headless Chrome over CDP and types into a local page.
// Run: node --test vtelex/e2e.test.mjs (skips when Chrome is missing; set CHROME to its path).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT = path.dirname(fileURLToPath(import.meta.url));
const CHROME = [process.env.CHROME, '/opt/google/chrome/chrome', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));
const CDP_PORT = 19432;
const WEB_PORT = 19433;
const SITE = `http://127.0.0.1:${WEB_PORT}/`;
const OTHER_SITE = `http://localhost:${WEB_PORT}/`;
const PAGE = '<!doctype html><body><input id=i><textarea id=t></textarea><div id=d contenteditable></div>'
    + '<input id=p type=password><input id=e type=email><input id=ro value=ko readonly>'
    + '<iframe id=f src="/frame"></iframe></body>';
const FRAME = '<!doctype html><body><input id=fi></body>';
const FIELDS = ['#i', '#t', '#d'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Polls a check every 100 ms, up to 3 s, and returns its last result.
async function poll(check, tries = 30) {
    for (let i = 0; i < tries && !(await check()); i++) await sleep(100);
    return check();
}

let chrome, server, ws, profile, extId, sw, page;
let nextId = 0;
const pending = new Map();

function send(method, params = {}, sessionId) {
    return new Promise((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
}

async function evaluate(sessionId, expression) {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception.description);
    return r.result.result.value;
}

async function attach(match) {
    const { targetInfos } = (await send('Target.getTargets')).result;
    const target = targetInfos.find(match);
    return (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).result.sessionId;
}

const ACTIVE_TAB = '(await chrome.tabs.query({}))[0]';
const toggle = () => evaluate(sw, `(async () => { await chrome.tabs.sendMessage(${ACTIVE_TAB}.id, { type: 'toggle' }, { frameId: 0 }); })()`);
const badge = () => evaluate(sw, `(async () => chrome.action.getBadgeText({ tabId: ${ACTIVE_TAB}.id }))()`);

async function open(url) {
    await send('Page.navigate', { url }, page);
    await sleep(800);
}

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
    }).listen(WEB_PORT);
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vtelex-e2e-'));
    // Some runner images block Chrome's sandbox (AppArmor user namespaces), so CI runs without it.
    const sandbox = process.env.CI ? ['--no-sandbox'] : [];
    chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
                            '--no-first-run', '--enable-unsafe-extension-debugging', ...sandbox, 'about:blank'],
                   { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    chrome.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    let version;
    for (let i = 0; i < 150 && !version && chrome.exitCode === null; i++) {
        try { version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(); } catch { await sleep(200); }
    }
    if (!version) throw new Error(`Chrome did not start (exit ${chrome.exitCode}):\n${stderr}`);
    ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((r) => { ws.onopen = r; });
    ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
    };
    extId = (await send('Extensions.loadUnpacked', { path: EXT })).result.id;
    await sleep(1000);
    sw = await attach((t) => t.type === 'service_worker' && t.url.includes(extId));
    page = await attach((t) => t.type === 'page');
    await open(SITE);
});

after(async () => {
    if (!CHROME) return;
    if (server) server.close();
    if (chrome && chrome.exitCode === null) {
        const exited = new Promise((r) => chrome.once('exit', r));
        // Not awaited: a wedged Chrome may never answer, and the kill below covers that.
        if (ws && ws.readyState === WebSocket.OPEN) send('Browser.close');
        else chrome.kill();
        const killer = setTimeout(() => chrome.kill('SIGKILL'), 5000);
        await exited;
        clearTimeout(killer);
    }
    if (ws) ws.close();
    // Helper processes can still be writing the profile; it is only a temp dir.
    try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
        // Left for the OS to clean.
    }
});

const it = (name, fn) => test(name, { skip: !CHROME && 'Chrome not found' }, fn);

it('a new site starts in English', async () => {
    assert.equal(await badge(), 'EN');
    assert.equal(await type('#i', 'tieengs'), 'tieengs');
});

it('toggling switches the site to Vietnamese and flashes the mode', async () => {
    await toggle();
    await sleep(100);
    assert.equal(await evaluate(page, `[...document.body.children].filter((e) => !e.id).length`), 1);
    assert.equal(await badge(), 'VI');
    await sleep(1500);
    assert.equal(await evaluate(page, `[...document.body.children].filter((e) => !e.id).length`), 0);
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
    await open(SITE + 'again');
    assert.equal(await badge(), 'VI');
    await open(OTHER_SITE);
    assert.equal(await badge(), 'EN');
    assert.equal(await type('#i', 'tieengs'), 'tieengs');
});

it('shortcuts saved on the options page apply', async () => {
    await open(`chrome-extension://${extId}/options.html`);
    assert.match(await evaluate(page, `document.getElementById('macros').value`), /ko = không/);
    await evaluate(page, `document.getElementById('macros').value += 'xyz = xin chào\\n'; document.getElementById('save').click()`);
    await sleep(300);
    assert.match(await evaluate(page, `document.getElementById('status').textContent`), /^Saved/);
    await open(SITE);
    assert.equal(await type('#i', 'xyz '), 'xin chào ');
});

async function superSpace(modifiers, session = page) {
    const key = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, modifiers };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }, session);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, session);
    await sleep(200);
}

const META = 4;
const META_SHIFT = 12;
const padTargets = async () => (await send('Target.getTargets')).result.targetInfos.filter((t) => t.type === 'page' && t.url.endsWith('/pad.html'));

it('Super+Space flips the mode without typing a space', async () => {
    await open(SITE + 'super');
    await toggle();
    await sleep(100);
    assert.equal(await badge(), 'EN');
    await evaluate(page, `document.querySelector('#i').value = ''; document.querySelector('#i').focus()`);
    await superSpace(META);
    assert.equal(await badge(), 'VI');
    assert.equal(await evaluate(page, `document.querySelector('#i').value`), '');
    await superSpace(META);
    assert.equal(await badge(), 'EN');
});

it('Shift+Super+Space opens the pad, which types Vietnamese and copies on Enter', async () => {
    const before = badge();
    await evaluate(page, `document.querySelector('#i').focus()`);
    await superSpace(META_SHIFT);
    assert.equal(await before, 'EN');
    assert.equal(await badge(), 'EN');
    for (let i = 0; i < 20 && !(await padTargets()).length; i++) await sleep(100);
    assert.equal((await padTargets()).length, 1);

    const pad = await attach((t) => t.type === 'page' && t.url.endsWith('/pad.html'));
    await sleep(300);
    // The shortcut expands when Enter ends the word, so it is only in the copied text.
    assert.equal(await type('#pad', 'tieengs ko', pad), 'tiếng ko');
    // Headless clipboard access is unreliable, so the write is captured in storage instead.
    await evaluate(pad, `navigator.clipboard.writeText = async (text) => chrome.storage.local.set({ padTest: text })`);
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, pad);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, pad);
    for (let i = 0; i < 30 && (await padTargets()).length; i++) await sleep(100);
    assert.equal((await padTargets()).length, 0);
    assert.equal(await evaluate(sw, `(async () => (await chrome.storage.local.get('padTest')).padTest)()`), 'tiếng không');
});

async function setMode(vi) {
    const want = vi ? 'VI' : 'EN';
    if ((await badge()) !== want) await toggle();
    assert.equal(await poll(async () => (await badge()) === want), true);
}

async function openPad() {
    await superSpace(META_SHIFT);
    assert.equal(await poll(async () => (await padTargets()).length === 1), true);
    const pad = await attach((t) => t.type === 'page' && t.url.endsWith('/pad.html'));
    await sleep(300);
    return pad;
}

async function closePad(pad) {
    // No keyUp: the keydown closes the window, so a keyUp sent to it never gets an answer.
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, pad);
    assert.equal(await poll(async () => (await padTargets()).length === 0), true);
}

const padMode = (pad) => evaluate(pad, `document.getElementById('mode').textContent`);

it('password and email fields are left alone in VI mode, text fields convert', async () => {
    await open(SITE + 'fields');
    await setMode(true);
    assert.equal(await type('#p', 'tieengs'), 'tieengs');
    assert.equal(await type('#e', 'tieengs'), 'tieengs');
    assert.equal(await type('#i', 'tieengs'), 'tiếng');
});

it('read-only fields keep their text in VI mode', async () => {
    await open(SITE + 'fields');
    await setMode(true);
    await evaluate(page, `(e => { e.focus(); e.setSelectionRange(e.value.length, e.value.length); })(document.querySelector('#ro'))`);
    assert.equal(await type('#ro', 's '), 'ko');
});

it('Super+Space in a frame flips the site, and the pad keeps its own mode', async () => {
    await open(SITE + 'with-frame');
    await setMode(false);
    const pad = await openPad();
    await superSpace(META, pad);
    assert.equal(await poll(async () => (await padMode(pad)) === 'EN'), true);
    await evaluate(page, `(() => { const f = document.getElementById('f'); f.contentWindow.focus(); f.contentDocument.querySelector('#fi').focus(); })()`);
    await superSpace(META);
    assert.equal(await poll(async () => (await badge()) === 'VI'), true);
    assert.equal(await type('#fi', 'tieengs', page, `document.getElementById('f').contentDocument`), 'tiếng');
    assert.equal(await padMode(pad), 'EN');
    await closePad(pad);
});

it('scripted key events neither flip the mode nor open the pad', async () => {
    await open(SITE + 'fields');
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
    assert.equal(await poll(async () => /ignored k8/.test(await status())), true);
    await sleep(2500);
    assert.match(await status(), /ignored k8/);
    const saved = await stored();
    assert.match(saved, /k8 = x/);

    await evaluate(page, `document.getElementById('reset').click()`);
    assert.equal(await evaluate(page, `document.getElementById('macros').value === vtelexMacros.DEFAULT_MACROS`), true);
    assert.equal(await stored(), saved);

    await evaluate(page, `document.getElementById('save').click()`);
    assert.equal(await poll(async () => (await stored()) === null), true);
});

it('pad shows its mode, and Esc closes it without copying', async () => {
    await open(SITE + 'fields');
    const pad = await openPad();
    assert.equal(await padMode(pad), 'VI');
    await superSpace(META, pad);
    assert.equal(await poll(async () => (await padMode(pad)) === 'EN'), true);
    await evaluate(sw, `chrome.storage.local.remove('padCopy')`);
    await evaluate(pad, `navigator.clipboard.writeText = async (t) => chrome.storage.local.set({ padCopy: t })`);
    await type('#pad', 'abc', pad);
    await closePad(pad);
    assert.equal(await evaluate(sw, `(async () => (await chrome.storage.local.get('padCopy')).padCopy ?? null)()`), null);
});

it('a failed copy keeps the pad open with its text and says so', async () => {
    await open(SITE + 'fields');
    const pad = await openPad();
    await evaluate(pad, `navigator.clipboard.writeText = async () => { throw new Error('denied'); }`);
    assert.equal(await type('#pad', 'tieengs', pad), 'tiếng');
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, pad);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, pad);
    assert.equal(await poll(async () => /Copy failed/.test(await evaluate(pad, `document.getElementById('copy-status').textContent`))), true);
    assert.equal((await padTargets()).length, 1);
    assert.equal(await evaluate(pad, `document.getElementById('pad').value`), 'tiếng');
    await closePad(pad);
});
