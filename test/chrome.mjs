// Shared by the browser suites: starts headless Chrome with unpacked extensions and talks CDP to it.
// Nothing here ships: the release zips take only each extension's folder.
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CHROME = [process.env.CHROME, '/opt/google/chrome/chrome', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls check every 50 ms until it is truthy and returns that value; a check that throws fails at once.
export async function until(check, what, ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
}

// Skips the test when Chrome is missing, so the suites stay green on machines without it.
export const it = (name, fn) => test(name, { skip: !CHROME && 'Chrome not found' }, fn);

function removeProfile(dir) {
    try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
        // Helper processes can still be writing to it; it is only a temp dir.
    }
}

// A process ended by a signal keeps exitCode null, so both are checked.
const running = (proc) => proc.exitCode === null && proc.signalCode === null;

// Chrome writes its port to DevToolsActivePort in the profile, because --remote-debugging-port=0 picks a free one.
async function readVersion(profile, proc) {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 150 && running(proc); i++) {
        try {
            const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
            return await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
        } catch {
            await sleep(200);
        }
    }
    return null;
}

export async function launchChrome({ extensions = [], onEvent = () => {} } = {}) {
    if (!CHROME) throw new Error('Chrome not found');
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-test-'));
    // Some runner images block Chrome's sandbox (AppArmor user namespaces), so CI runs without it.
    const sandbox = process.env.CI ? ['--no-sandbox'] : [];
    const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
        '--no-first-run', '--enable-unsafe-extension-debugging', ...sandbox, 'about:blank'],
                       { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    let ws;
    const abort = (message) => {
        if (running(proc)) proc.kill('SIGKILL');
        ws?.close();
        removeProfile(profile);
        return new Error(message);
    };

    const version = await readVersion(profile, proc);
    if (!version) throw abort(`Chrome did not start (exit ${proc.exitCode ?? proc.signalCode}):\n${stderr}`);

    const pending = new Map();
    let nextId = 0;
    const failPending = (reason) => {
        for (const { reject } of pending.values()) reject(new Error(reason));
        pending.clear();
    };
    ws = new WebSocket(version.webSocketDebuggerUrl);
    try {
        await new Promise((resolve, reject) => {
            ws.onopen = resolve;
            ws.onerror = () => reject(new Error('the DevTools socket did not open'));
        });
    } catch (error) {
        throw abort(error.message);
    }
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id === undefined) {
            onEvent(message);
            return;
        }
        const call = pending.get(message.id);
        if (!call) return;
        pending.delete(message.id);
        if (message.error) call.reject(new Error(`${call.method}: ${message.error.message}`));
        else call.resolve(message.result);
    };
    ws.onclose = () => failPending('the DevTools socket closed');
    proc.once('exit', (code, signal) => failPending(`Chrome exited (${code ?? signal})`));

    // Rejects at once when Chrome or the socket is gone, so a dead browser fails a test instead of hanging it.
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN || !running(proc)) {
            reject(new Error(`${method}: Chrome is not running`));
            return;
        }
        const id = ++nextId;
        pending.set(id, { method, resolve, reject });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
    });

    const evaluate = async (sessionId, expression) => {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
    };

    const attach = async (match) => {
        const targetId = await until(async () => (await send('Target.getTargets')).targetInfos.find(match)?.targetId,
                                     'a matching Chrome target');
        return (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    };

    // The target can be listed before its script has set up the chrome.* APIs, so wait for them too.
    const attachWorker = async (extensionId) => {
        const session = await attach((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extensionId}/`));
        await until(() => evaluate(session, `typeof chrome !== 'undefined' && !!chrome.storage`).catch(() => false), 'the extension worker');
        return session;
    };

    // Waits for the new document, not the old one: the marker is set on the old page before it navigates away.
    const navigate = async (sessionId, url) => {
        await evaluate(sessionId, 'window.__navigatedAway = true').catch(() => {});
        const result = await send('Page.navigate', { url }, sessionId);
        if (result.errorText) throw new Error(`navigate to ${url}: ${result.errorText}`);
        const href = JSON.stringify(new URL(url).href);
        await until(() => evaluate(sessionId, `document.readyState === 'complete' && !window.__navigatedAway && location.href === ${href}`)
            .catch(() => false), `${url} to load`);
        // Content scripts read their settings from storage after load, and the page shows no sign of that.
        await sleep(300);
    };

    const close = async () => {
        if (running(proc)) {
            const exited = new Promise((resolve) => proc.once('exit', resolve));
            // Not awaited: a wedged Chrome may never answer, and the kill below covers that.
            send('Browser.close').catch(() => {});
            const killer = setTimeout(() => proc.kill('SIGKILL'), 5000);
            await exited;
            clearTimeout(killer);
        }
        ws.close();
        removeProfile(profile);
    };

    try {
        const extensionIds = [];
        for (const dir of extensions) extensionIds.push((await send('Extensions.loadUnpacked', { path: dir })).id);
        return { extensionIds, send, evaluate, attach, attachWorker, navigate, close };
    } catch (error) {
        await close();
        throw error;
    }
}
