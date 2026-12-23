// Loads bcoin (and vtelex, which users run alongside it) into headless Chrome over CDP, against a fake
// /infill server. Run: node --test bcoin/e2e.test.mjs (skips when Chrome is missing; set CHROME to its path).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VTELEX = path.join(HERE, '..', 'vtelex');
const CHROME = [process.env.CHROME, '/opt/google/chrome/chrome', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));
const KEY = 'test-key';
const MODEL = 'test-model';
const PAGE = '<!doctype html><body>'
    + '<div id=chat><p><b>Alice</b>: lunch at noon?</p><p>Bob: sure</p><p style="display:none">SECRET</p><p style="visibility:hidden">HIDDEN-TEXT</p><p style="opacity:0">FADED-TEXT</p></div>'
    + '<textarea id=t rows=6 cols=60></textarea><input id=i><input id=p type=password>'
    + '<div id=r contenteditable style="width:420px;min-height:60px;border:1px solid #888;font:15px sans-serif"></div>'
    // Like CKEditor 5: it inserts typed text itself from beforeinput, so no input event ever fires.
    + '<div id=m contenteditable style="width:420px;min-height:60px;border:1px solid #888;white-space:pre-wrap"></div>'
    + '<script>m.addEventListener("beforeinput", (e) => {'
    + '  if (e.inputType !== "insertText") return;'
    + '  e.preventDefault();'
    + '  const sel = getSelection(), r = sel.getRangeAt(0), t = document.createTextNode(e.data);'
    + '  r.deleteContents(); r.insertNode(t); r.setStartAfter(t); r.collapse(true);'
    + '  sel.removeAllRanges(); sel.addRange(r);'
    + '});</script>'
    // Like Teams' editor while idle: an invisible word joiner at the end of the caret's line comes and goes, and a
    // line below keeps changing.
    + '<div id=c contenteditable style="width:420px;min-height:60px;border:1px solid #888"></div>'
    + '<script>let n = 0; setInterval(() => {'
    + '  let tick = c.querySelector("i");'
    + '  if (!tick) { c.append(document.createElement("br"), document.createElement("i")); tick = c.querySelector("i"); }'
    + '  tick.textContent = String(n++);'
    + '  const f = c.querySelector("b");'
    + '  if (f) f.remove(); else { const b = document.createElement("b"); b.textContent = "\\u2060"; c.querySelector("br").before(b); }'
    + '}, 120);</script>'
    // Read-only, disabled, a code editor's contenteditable, a scrolled box holding a rich editor, and a rich editor
    // far longer than the context limits.
    + '<textarea id=ro readonly></textarea><textarea id=dis disabled></textarea>'
    + '<div class="cm-editor"><div id=cm contenteditable style="width:420px;min-height:40px;border:1px solid #888"></div></div>'
    + '<div id=s style="width:420px;height:100px;overflow:auto;border:1px solid #888"><div id=sr contenteditable style="white-space:pre-wrap"></div></div>'
    + '<div id=long contenteditable style="width:420px;min-height:40px;border:1px solid #888"></div>'
    + '<p>AFTER-TEXT</p></body>';
// Fake model answers by the current line before the caret.
const ANSWERS = { 'x = ': '1 + 2', 'y = ': 'x * 2', 'z = ': 'first\nsecond', 'tiếng ': 'Việt', 'cache me = ': '42', 'pick = ': 'late', 'take = ': 'first\nsecond' };
// The fake server fails for FAIL_PROMPT and answers SLOW_PROMPT only after SLOW_MS. The prompts avoid letters that
// vtelex, which is on in these tests, turns into Vietnamese.
const FAIL_PROMPT = 'hack = ';
const SLOW_PROMPT = 'pick = ';
const SLOW_MS = 1500;
const PAUSE_MS = 700;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Polls check until it returns a truthy value, so no test relies on a fixed wait for something that should happen.
async function until(check, what, ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await check();
        if (v) return v;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
}

const requests = [];
let answered = 0;
// The fake server answers /models with one model, or with several when this is 'several'.
let modelsMode = 'one';
let bcoinId;
let chrome, server, ws, profile, site, bcoinWorker, vtelexWorker, page;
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

const settingsJs = (pageContext) => `chrome.storage.local.set({ settings: { url: '${site}', key: '${KEY}', model: '${MODEL}', nPredict: 64, tMaxPredictMs: 250, pageContext: ${pageContext} } })`;
const toggle = (worker) => evaluate(worker, `(async () => {
    const [tab] = await chrome.tabs.query({});
    await chrome.tabs.sendMessage(tab.id, { type: 'toggle' }, { frameId: 0 });
})()`);
const badge = () => evaluate(bcoinWorker, `(async () => chrome.action.getBadgeText({ tabId: (await chrome.tabs.query({}))[0].id }))()`);
const ghostText = () => evaluate(page, `(() => {
    const host = document.querySelector('[data-bcoin]');
    const ghost = host && host.shadowRoot.querySelector('[data-ghost]');
    return ghost ? ghost.textContent : null;
})()`);
// A textarea's value, or a rich editor's text with non-breaking spaces as spaces.
const value = (selector) => evaluate(page, `(e => e.tagName === 'TEXTAREA' ? e.value : e.innerText.replace(/\\u00a0/g, ' '))(document.querySelector('${selector}'))`);

async function key(k, { code = k, vk = 0, text, modifiers = 0 } = {}) {
    await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, text, windowsVirtualKeyCode: vk, modifiers }, page);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers }, page);
}

async function type(selector, text) {
    await evaluate(page, `document.querySelector('${selector}').focus()`);
    for (const ch of text) {
        if (ch === '\n') await key('Enter', { vk: 13, text: '\r' });
        else await key(ch, { code: ch === ' ' ? 'Space' : `Key${ch.toUpperCase()}`, vk: ch.toUpperCase().charCodeAt(0), text: ch });
    }
}

async function reset(selector) {
    await evaluate(page, `(e => {
        if (e.tagName === 'TEXTAREA') e.value = ''; else e.replaceChildren();
        e.focus();
        e.removeAttribute('aria-expanded');
    })(document.querySelector('${selector}'))`);
    await key('Escape', { vk: 27 });
}

before(async () => {
    if (!CHROME) return;
    server = http.createServer((req, res) => {
        // No CORS headers on purpose: the host permission alone must let the extension in.
        const json = (status, value) => {
            res.statusCode = status;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify(value));
        };
        if (req.url === '/health') return json(200, { status: 'ok' });
        if (req.url === '/models') {
            if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, { error: { message: 'bad key' } });
            const data = modelsMode === 'several' ? [{ id: 'alpha' }, { id: 'beta' }] : [{ id: MODEL, status: { value: 'loaded' } }];
            return json(200, { data });
        }
        if (req.url !== '/infill') {
            res.setHeader('content-type', 'text/html; charset=utf-8');
            res.end(PAGE);
            return;
        }
        let raw = '';
        req.on('data', (d) => { raw += d; });
        req.on('end', () => {
            const body = JSON.parse(raw);
            requests.push({ auth: req.headers.authorization, body });
            if (body.prompt === FAIL_PROMPT) return json(500, { error: { message: 'model crashed' } });
            const reply = () => { answered++; json(200, { content: ANSWERS[body.prompt] ?? '' }); };
            if (body.prompt === SLOW_PROMPT) setTimeout(reply, SLOW_MS);
            else reply();
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    site = `http://127.0.0.1:${server.address().port}`;
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bcoin-e2e-'));
    // Some runner images block Chrome's sandbox (AppArmor user namespaces), so CI runs without it.
    const sandbox = process.env.CI ? ['--no-sandbox'] : [];
    chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
                            '--no-first-run', '--enable-unsafe-extension-debugging', ...sandbox, 'about:blank'],
                   { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    chrome.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const portFile = path.join(profile, 'DevToolsActivePort');
    let version;
    for (let i = 0; i < 150 && !version && chrome.exitCode === null; i++) {
        try {
            const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
            version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
        } catch {
            await sleep(200);
        }
    }
    if (!version) throw new Error(`Chrome did not start (exit ${chrome.exitCode}):\n${stderr}`);
    ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((r) => { ws.onopen = r; });
    ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
    };
    bcoinId = (await send('Extensions.loadUnpacked', { path: HERE })).result.id;
    const vtelexId = (await send('Extensions.loadUnpacked', { path: VTELEX })).result.id;
    await sleep(1000);
    bcoinWorker = await attach((t) => t.type === 'service_worker' && t.url.includes(bcoinId));
    vtelexWorker = await attach((t) => t.type === 'service_worker' && t.url.includes(vtelexId));
    await evaluate(bcoinWorker, settingsJs(false));
    page = await attach((t) => t.type === 'page');
    await send('Page.navigate', { url: site + '/' }, page);
    await sleep(800);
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
    try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
        // Left for the OS to clean.
    }
});

const it = (name, fn) => test(name, { skip: !CHROME && 'Chrome not found' }, fn);

it('a site that is off sends nothing', async () => {
    assert.equal(await badge(), '');
    await type('#t', 'x = ');
    await sleep(PAUSE_MS);
    assert.equal(requests.length, 0);
});

it('after a pause the suggestion shows as a ghost', async () => {
    await toggle(bcoinWorker);
    await sleep(200);
    assert.equal(await badge(), 'AI');
    await reset('#t');
    await type('#t', 'x = ');
    await sleep(PAUSE_MS);
    assert.equal(requests.length, 1);
    const { auth, body } = requests[0];
    assert.equal(auth, `Bearer ${KEY}`);
    assert.equal(body.model, MODEL);
    assert.equal(body.prompt, 'x = ');
    assert.equal(body.input_prefix, '');
    assert.equal(body.input_suffix, '\n');
    assert.equal(body.n_predict, 64);
    assert.deepEqual(body.input_extra, []);
    assert.equal(await ghostText(), '1 + 2');
});

it('typing the ghost shrinks it without a request', async () => {
    await type('#t', '1');
    assert.equal(await ghostText(), ' + 2');
    await sleep(PAUSE_MS);
    assert.equal(requests.length, 1);
});

it('Ctrl+Right accepts a word and Tab the rest', async () => {
    await key('ArrowRight', { vk: 39, modifiers: 2 });
    assert.equal(await value('#t'), 'x = 1 +');
    assert.equal(await ghostText(), ' 2');
    await key('Tab', { vk: 9 });
    assert.equal(await value('#t'), 'x = 1 + 2');
    assert.equal(await ghostText(), null);
});

it('Esc dismisses and leaves the text alone', async () => {
    await type('#t', '\ny = ');
    await sleep(PAUSE_MS);
    assert.equal(await ghostText(), 'x * 2');
    await key('Escape', { vk: 27 });
    assert.equal(await ghostText(), null);
    assert.equal(await value('#t'), 'x = 1 + 2\ny = ');
});

it('no request in the middle of a line', async () => {
    await reset('#t');
    await type('#t', 'f()');
    await sleep(PAUSE_MS);
    const before = requests.length;
    await key('ArrowLeft', { vk: 37 });
    await type('#t', 'a');
    await sleep(PAUSE_MS);
    assert.equal(requests.length, before);
});

it('inputs and password fields never send anything', async () => {
    const before = requests.length;
    await type('#i', 'x = ');
    await type('#p', 'x = ');
    await sleep(PAUSE_MS);
    assert.equal(requests.length, before);
});

it('Tab goes to an open autocomplete list instead', async () => {
    await reset('#t');
    await type('#t', 'x = ');
    await sleep(PAUSE_MS);
    assert.equal(await ghostText(), '1 + 2');
    await evaluate(page, `document.querySelector('#t').setAttribute('aria-expanded', 'true')`);
    await key('Tab', { vk: 9 });
    assert.equal(await value('#t'), 'x = ');
    assert.equal(await ghostText(), null);
});

it('works alongside vtelex telex typing', async () => {
    await toggle(vtelexWorker);
    await sleep(200);
    await reset('#t');
    await type('#t', 'tieengs ');
    await sleep(PAUSE_MS);
    assert.equal(await value('#t'), 'tiếng ');
    assert.equal(requests.at(-1).body.prompt, 'tiếng ');
    assert.equal(await ghostText(), 'Việt');
    await key('Tab', { vk: 9 });
    assert.equal(await value('#t'), 'tiếng Việt');
});

it('rich editor: a ghost at the caret, typing through it and Tab', async () => {
    await reset('#r');
    await type('#r', 'x = ');
    await sleep(PAUSE_MS);
    assert.equal(await ghostText(), '1 + 2');
    const before = requests.length;
    await type('#r', '1');
    assert.equal(await ghostText(), ' + 2');
    await key('Tab', { vk: 9 });
    assert.equal(await value('#r'), 'x = 1 + 2');
    assert.equal(requests.length, before);
});

it('rich editor: only the first line of a suggestion, and context across paragraphs', async () => {
    await reset('#r');
    await type('#r', 'line one\nz = ');
    await sleep(PAUSE_MS);
    const { body } = requests.at(-1);
    assert.equal(body.input_prefix, 'line one\n');
    assert.equal(body.prompt, 'z = ');
    assert.equal(await ghostText(), 'first');
    await key('Escape', { vk: 27 });
    assert.equal(await ghostText(), null);
});

it('rich editor that types itself without input events, as CKEditor 5 does', async () => {
    await reset('#m');
    await type('#m', 'x = ');
    await sleep(PAUSE_MS);
    assert.equal(await ghostText(), '1 + 2');
    await type('#m', '1');
    assert.equal(await ghostText(), ' + 2');
    await key('Tab', { vk: 9 });
    assert.equal(await value('#m'), 'x = 1 + 2');
});

it('rich editor that keeps re-rendering while idle, as Teams does', async () => {
    await reset('#c');
    await type('#c', 'x = ');
    await sleep(PAUSE_MS);
    assert.equal(await ghostText(), '1 + 2');
    await sleep(PAUSE_MS);
    assert.equal(await ghostText(), '1 + 2');
    await key('Tab', { vk: 9 });
    assert.ok((await value('#c')).startsWith('x = 1 + 2'));
});

it('page context sends the visible text above the field, only when switched on', async () => {
    await evaluate(bcoinWorker, settingsJs(true));
    await sleep(200);
    await reset('#t');
    await type('#t', 'y = ');
    await sleep(PAUSE_MS);
    const extra = requests.at(-1).body.input_extra;
    assert.equal(extra.length, 1);
    assert.equal(extra[0].filename, 'page');
    assert.match(extra[0].text, /Alice: lunch at noon\?\nBob: sure$/);
    assert.doesNotMatch(extra[0].text, /SECRET|AFTER-TEXT/);
    assert.equal(await ghostText(), 'x * 2');
    await evaluate(bcoinWorker, settingsJs(false));
});

const ghostVisibility = () => evaluate(page, `(h => h ? h.shadowRoot.firstElementChild.style.visibility : null)(document.querySelector('[data-bcoin="ghost"]'))`);
const liveText = () => evaluate(page, `document.querySelector('[data-bcoin="live"]').shadowRoot.querySelector('[role="status"]').textContent`);

// A rich editor holding the paragraphs, then an empty one with the caret in it.
async function fillRich(selector, paragraphs) {
    await evaluate(page, `(e => {
        e.replaceChildren(...${JSON.stringify([...paragraphs, ''])}.map((t) => {
            const p = document.createElement('p');
            if (t) p.append(document.createTextNode(t));
            else p.append(document.createElement('br'));
            return p;
        }));
        e.focus();
        const r = document.createRange();
        r.setStart(e.lastElementChild, 0);
        r.collapse(true);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
    })(document.querySelector('${selector}'))`);
}

it('read-only, disabled and code-editor fields send nothing', async () => {
    const n0 = requests.length;
    await type('#ro', 'x = ');
    await evaluate(page, `document.getElementById('ro').dispatchEvent(new InputEvent('input', { bubbles: true }))`);
    await evaluate(page, `document.getElementById('dis').dispatchEvent(new InputEvent('input', { bubbles: true }))`);
    await type('#cm', 'x = ');
    await sleep(PAUSE_MS);
    assert.equal(await value('#cm'), 'x = ');
    assert.equal(await value('#ro'), '');
    assert.equal(requests.length, n0);
});

it('a text answered before comes back from the cache, without a request', async () => {
    await reset('#t');
    const n0 = requests.length;
    await type('#t', 'cache me = ');
    await until(async () => (await ghostText()) === '42', 'the first suggestion');
    assert.equal(requests.length, n0 + 1);
    await type('#t', '4');
    assert.equal(await ghostText(), '2');
    await key('Backspace', { vk: 8 });
    await until(async () => (await ghostText()) === '42', 'the cached suggestion');
    await sleep(PAUSE_MS);
    assert.equal(requests.length, n0 + 1);
});

it('page context leaves out hidden and transparent text', async () => {
    await evaluate(bcoinWorker, settingsJs(true));
    await sleep(200);
    await reset('#t');
    const n0 = requests.length;
    await type('#t', 'z = ');
    await until(async () => (await ghostText()) === 'first\nsecond', 'the suggestion');
    assert.equal(requests.length, n0 + 1);
    const { text } = requests[n0].body.input_extra[0];
    assert.match(text, /Alice: lunch at noon\?/);
    assert.match(text, /Bob: sure/);
    assert.doesNotMatch(text, /HIDDEN-TEXT|FADED-TEXT|SECRET/);
    await evaluate(bcoinWorker, settingsJs(false));
});

it('a textarea with text below the caret gets one line, and Tab takes only that line', async () => {
    await reset('#t');
    await evaluate(page, `(t => { t.value = 'take =\\nkeep'; t.setSelectionRange(6, 6); })(document.querySelector('#t'))`);
    await type('#t', ' ');
    await until(async () => (await ghostText()) === 'first', 'the one-line suggestion');
    assert.equal(requests.at(-1).body.input_suffix, '\nkeep\n');
    await key('Tab', { vk: 9 });
    assert.equal(await value('#t'), 'take = first\nkeep');
    await reset('#t');
    await type('#t', 'take = ');
    await until(async () => (await ghostText()) === 'first\nsecond', 'the two-line suggestion');
    await key('Tab', { vk: 9 });
    assert.equal(await value('#t'), 'take = first\nsecond');
});

it('a rich editor scrolled out of view: the ghost hides and Tab leaves it out', async () => {
    await fillRich('#sr', Array.from({ length: 40 }, (_, i) => `row ${i}`));
    await evaluate(page, `document.getElementById('s').scrollTop = 1e6`);
    await type('#sr', 'x = ');
    await until(async () => (await ghostText()) === '1 + 2', 'the ghost');
    assert.equal(await ghostVisibility(), 'visible');
    await evaluate(page, `document.getElementById('s').scrollTop = 0`);
    await until(async () => (await ghostVisibility()) === 'hidden', 'the ghost to hide');
    await key('Tab', { vk: 9 });
    await sleep(PAUSE_MS);
    assert.doesNotMatch(await value('#sr'), /1 \+ 2/);
});

it('the ghost is hidden from assistive tech, and the live region announces it until Esc', async () => {
    await reset('#t');
    await type('#t', 'x = ');
    await until(async () => (await ghostText()) === '1 + 2', 'the ghost');
    assert.equal(await evaluate(page, `document.querySelector('[data-bcoin="ghost"]').getAttribute('aria-hidden')`), 'true');
    await until(async () => (await liveText()) === '1 + 2', 'the announcement');
    await key('Escape', { vk: 27 });
    await until(async () => (await liveText()) === '', 'the announcement to clear');
});

it('a rich editor longer than the limits: the ghost, typing through it, and Tab', async () => {
    await fillRich('#long', Array.from({ length: 400 }, (_, i) => `paragraph ${i}`));
    await type('#long', 'x = ');
    await until(async () => (await ghostText()) === '1 + 2', 'the ghost');
    await type('#long', '1');
    assert.equal(await ghostText(), ' + 2');
    await key('Tab', { vk: 9 });
    await until(async () => (await value('#long')).trimEnd().endsWith('x = 1 + 2'), 'the accepted text');
});

it('switching the site off while a request is in flight leaves no ghost', async () => {
    await reset('#t');
    const n0 = requests.length;
    const a0 = answered;
    await type('#t', SLOW_PROMPT);
    await until(() => requests.length > n0, 'the request');
    assert.equal(requests.at(-1).body.prompt, SLOW_PROMPT);
    await toggle(bcoinWorker);
    await until(async () => (await badge()) === '', 'the badge to clear');
    await until(() => answered > a0, 'the late answer');
    await sleep(300);
    assert.equal(await ghostText(), null);
    assert.equal(await badge(), '');
    await toggle(bcoinWorker);
    await until(async () => (await badge()) === 'AI', 'the badge to come back');
});

// Last of the page tests: a server error pauses requests for 10 s, which would starve the tests after it.
it('a server error shows ! on the badge and pauses requests', async () => {
    await reset('#t');
    const n0 = requests.length;
    await type('#t', FAIL_PROMPT);
    await until(() => requests.length > n0, 'the failing request');
    assert.equal(requests.at(-1).body.prompt, FAIL_PROMPT);
    await until(async () => (await badge()) === '!', 'the error badge');
    const n1 = requests.length;
    await type('#t', '1 + ');
    await sleep(1200);
    assert.equal(requests.length, n1);
    assert.equal(await badge(), '!');
});

let options;
async function openOptions() {
    if (options) return options;
    const { targetId } = (await send('Target.createTarget', { url: `chrome-extension://${bcoinId}/options.html` })).result;
    options = (await send('Target.attachToTarget', { targetId, flatten: true })).result.sessionId;
    await until(() => evaluate(options, `document.getElementById('url').value !== ''`).catch(() => false), 'the options page to load');
    return options;
}
const optionsEval = (expression) => evaluate(options, expression);
const setField = (name, v) => optionsEval(`document.getElementById('${name}').value = ${JSON.stringify(v)}`);
const clickOption = (id) => optionsEval(`document.getElementById('${id}').click()`);
const statusText = () => optionsEval(`document.getElementById('status').textContent`);
const invalidAttr = (name) => optionsEval(`document.getElementById('${name}').getAttribute('aria-invalid')`);
const storedSettings = () => evaluate(bcoinWorker, `(async () => (await chrome.storage.local.get('settings')).settings)()`);

async function testConnection(url, model, key) {
    await setField('url', url);
    await setField('model', model);
    await setField('key', key);
    await optionsEval(`document.getElementById('status').textContent = ''`);
    await clickOption('test');
    return until(async () => {
        const s = await statusText();
        return s && s !== 'Saved' && s !== 'Testing...' ? s : '';
    }, 'the connection test');
}

it('options: an empty max tokens is not saved, and the status names the range', async () => {
    await openOptions();
    const stored = await storedSettings();
    await setField('nPredict', '');
    await clickOption('save');
    await until(async () => (await statusText()) !== '', 'the status');
    assert.equal(await statusText(), 'Max tokens must be a whole number from 1 to 1024');
    assert.equal(await invalidAttr('nPredict'), 'true');
    assert.deepEqual(await storedSettings(), stored);
    await setField('nPredict', '256');
    await clickOption('save');
    await until(async () => (await statusText()) === 'Saved', 'the save');
    assert.equal(await invalidAttr('nPredict'), null);
    assert.equal((await storedSettings()).nPredict, 256);
});

it('options: test connection reports a server with one model', async () => {
    await openOptions();
    modelsMode = 'one';
    assert.equal(await testConnection(site, MODEL, KEY), 'Server is up; test-model is loaded');
});

it('options: test connection asks for a model when the server has several', async () => {
    await openOptions();
    modelsMode = 'several';
    assert.equal(await testConnection(site, '', KEY), 'Server is up; it serves several models, so set one: alpha, beta');
    modelsMode = 'one';
});

it('options: test connection reports a rejected API key', async () => {
    await openOptions();
    assert.equal(await testConnection(site, MODEL, 'wrong-key'), 'Server is up, but it rejected the API key');
});

it('options: test connection reports an unreachable server', async () => {
    await openOptions();
    const dead = http.createServer();
    await new Promise((r) => dead.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${dead.address().port}`;
    await new Promise((r) => dead.close(r));
    const message = await testConnection(url, MODEL, KEY);
    assert.match(message, new RegExp(`^Cannot reach ${url}: `));
});
