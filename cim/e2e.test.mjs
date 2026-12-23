import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHROME = [process.env.CHROME, '/opt/google/chrome/chrome', '/usr/bin/google-chrome'].find((item) => item && fs.existsSync(item));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let chrome, ws, profile, pageSession, workerSession, extensionId, nextId = 0;
const pending = new Map();

function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
}
async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, pageSession);
    if (result.result.exceptionDetails) throw new Error(result.result.exceptionDetails.exception.description);
    return result.result.result.value;
}
async function clickNode(expression) {
    const point = await evaluate(`(() => { const node=${expression}; node.scrollIntoView({block:'center',inline:'center'}); const r=node.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    await send('Input.dispatchMouseEvent', {type:'mousePressed',button:'left',clickCount:1,...point}, pageSession);
    await send('Input.dispatchMouseEvent', {type:'mouseReleased',button:'left',clickCount:1,...point}, pageSession);
}
async function evaluateWorker(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, workerSession);
    if (result.result.exceptionDetails) throw new Error(result.result.exceptionDetails.exception.description);
    return result.result.result.value;
}
// Safe platform diagnostics for failures: versions and context counts only, never PATs.
async function platformInfo() {
    try {
        const ua = await evaluate(`navigator.userAgent`);
        const contexts = await evaluate(`chrome.runtime.getContexts({contextTypes:['TAB'], documentUrls:[chrome.runtime.getURL('dashboard.html')]}).then(list=>list.length).catch(error=>String(error && error.message || error))`);
        let product = 'unknown';
        try { product = (await send('Browser.getVersion')).result.product; } catch { /* Keep ua fallback. */ }
        return `node=${process.version} chrome=${product} ua=${ua} dashboardContexts=${contexts} extension=${extensionId}`;
    } catch (error) { return `diagnostic failed: ${error.message}`; }
}
const runtimeErrors = [];
const FILTERS_KEY = 'cim.filters';
const statusMenuScript = (mode, statuses) => `(() => { const menu = document.querySelector('#status-menu'); menu.querySelector('input[name=status-mode][value=${mode}]').checked = true; menu.querySelectorAll('input[type=checkbox]').forEach((i) => { i.checked = ${JSON.stringify(statuses)}.includes(i.value); }); menu.dispatchEvent(new Event('change', {bubbles: true})); })();`;
const setStatusMenu = (mode, statuses) => evaluate(statusMenuScript(mode, statuses));
const statusSummary = () => evaluate(`document.querySelector('#status-menu summary').textContent`);
const runListText = () => evaluate(`document.querySelector('#run-list').textContent`);
// Search is debounced; Enter flushes it at once, so the next assertion sees the result.
const setSearch = (value) => evaluate(`(() => { const input = document.querySelector('#search'); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input', {bubbles: true})); input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true})); })()`);
const pick = (selector, text) => evaluate(`(() => { const s = document.querySelector(${JSON.stringify(selector)}); s.value = [...s.options].find((o) => o.text === ${JSON.stringify(text)}).value; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
const visibleAgain = () => evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange'))`);
const hideDashboard = () => evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'}); document.dispatchEvent(new Event('visibilitychange'))`);
const countPosts = (path) => evaluate(`globalThis.__cimRequests.filter((x) => x.method === 'POST' && x.url.includes(${JSON.stringify(path)})).length`);
const countAuth = (auth) => evaluate(`globalThis.__cimRequests.filter((x) => x.auth === ${JSON.stringify(auth)}).length`);
const countUrl = (fragment) => evaluate(`globalThis.__cimRequests.filter((x) => x.method === 'GET' && x.url.includes(${JSON.stringify(fragment)})).length`);
// Repository fixtures: the mock answers GET requests for a repository from globalThis.__repos, keyed by lowercase owner/name.
const setFixture = (repo, fixture) => evaluate(`globalThis.__repos[${JSON.stringify(repo.toLowerCase())}] = ${JSON.stringify(fixture)}`);
const patchFixture = (repo, script) => evaluate(`(() => { const fixture = globalThis.__repos[${JSON.stringify(repo.toLowerCase())}]; ${script} })()`);
const clearFixture = (repo) => evaluate(`delete globalThis.__repos[${JSON.stringify(repo.toLowerCase())}]`);
// Recent timestamps keep reruns inside GitHub's 30-day window.
function fixtureRun(id, repo, extra = {}) {
    const created = new Date(Date.now() - 3_600_000).toISOString();
    return { id, name: 'Fixture CI', display_title: `Fixture run ${id}`, head_branch: 'main', status: 'completed', conclusion: 'success', run_number: id, run_attempt: 1, event: 'push', actor: { login: 'ci' }, created_at: created, updated_at: created, run_started_at: created, html_url: `https://github.com/${repo}/actions/runs/${id}`, ...extra };
}
// Saves a profile through Settings and waits until the dashboard lists it.
async function addProfile(name, repos, token) {
    await evaluate(`window.confirm = () => true; document.querySelector('#settings-open').click(); document.querySelector('#profile-new').click(); document.querySelector('#profile-name').value = ${JSON.stringify(name)}; document.querySelector('#repositories').value = ${JSON.stringify(repos)}; document.querySelector('#token').value = ${JSON.stringify(token)}; document.querySelector('#settings-form').requestSubmit()`);
    await waitFor(`!document.querySelector('#settings-dialog').open && [...document.querySelectorAll('#profile-filter option')].some((o) => o.text === ${JSON.stringify(name)})`);
}
// Removes a profile through Settings; its runs and errors leave the dashboard with it.
async function removeProfile(name) {
    await evaluate(`window.confirm = () => true; document.querySelector('#settings-open').click(); var select = document.querySelector('#profile-select'); select.value = [...select.options].find((o) => o.text.startsWith(${JSON.stringify(name + ' ·')})).value; select.dispatchEvent(new Event('change', {bubbles: true})); document.querySelector('#profile-delete').click()`);
    await waitFor(`![...document.querySelectorAll('#profile-filter option')].some((o) => o.text === ${JSON.stringify(name)})`);
    await evaluate(`if (document.querySelector('#settings-dialog').open) document.querySelector('#settings-close').click()`);
}
// Puts the dashboard back to unfiltered, visible state between tests.
async function resetView() {
    await visibleAgain();
    await setSearch('');
    for (const id of ['#profile-filter', '#repo-filter', '#workflow-filter', '#branch-filter']) await evaluate(`(() => { const s = document.querySelector('${id}'); s.value = 'all'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    await setStatusMenu('show', []);
}
// Resolves only once the reloaded document has run its deferred scripts; the old page never counts.
async function reload() {
    await evaluate(`globalThis.__beforeReload = true`);
    await send('Page.reload', {}, pageSession);
    const until = Date.now() + 7000;
    while (Date.now() < until) {
        if (await evaluate(`typeof globalThis.__beforeReload === 'undefined' && document.readyState === 'complete' && typeof CimSettingsDialog === 'object'`).catch(() => false)) return;
        await sleep(50);
    }
    throw new Error('Timed out waiting for the reloaded dashboard');
}

async function waitFor(expression, timeout = 7000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
        // Evaluation can fail while a document is still loading; keep polling until the deadline.
        if (await evaluate(expression).catch(() => false)) return;
        await sleep(50);
    }
    let diag = 'unavailable';
    try {
        diag = await evaluate(`(() => { const status = document.querySelector('#dispatch-status')?.textContent?.slice(0, 200) || ''; const ref = document.querySelector('#dispatch-ref')?.value || ''; const dialog = document.querySelector('#dispatch-dialog')?.open ? 'open' : 'closed'; const wf = document.querySelector('#dispatch-workflow'); const sel = wf?.selectedOptions?.[0]?.textContent?.slice(0, 120) || wf?.value || 'n/a'; const count = wf?.options?.length ?? -1; const recent = (globalThis.__cimRequests || []).slice(-5).map((x) => (x.method || 'GET') + ' ' + String(x.url).split('?')[0].replace('https://api.github.com', '')); return 'status=' + JSON.stringify(status) + ' ref=' + JSON.stringify(ref) + ' dialog=' + dialog + ' wf=' + JSON.stringify(sel) + ' wfcount=' + count + ' recent=' + JSON.stringify(recent); })()`);
    } catch { diag = 'diagnostic failed'; }
    const pageErrors = runtimeErrors.slice(-3).join(' | ') || 'none';
    throw new Error(`Timed out waiting for ${expression}; ${diag}; pageErrors=${pageErrors}`);
}

before(async () => {
    if (!CHROME) return;
    profile = fs.mkdtempSync(path.join('/tmp/opencode', 'cim-e2e-'));
    const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--enable-unsafe-extension-debugging'];
    if (process.env.CI) args.push('--no-sandbox');
    chrome = spawn(CHROME, [...args, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    chrome.stderr.on('data', (data) => { stderr = (stderr + data).slice(-4000); });
    let version;
    for (let i = 0; i < 150 && !version && chrome.exitCode === null; i++) {
        try {
            const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
            version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
        } catch { await sleep(200); }
    }
    if (!version) throw new Error(`Chrome did not start (exit ${chrome.exitCode}):\n${stderr}`);
    ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve) => { ws.onopen = resolve; });
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.method === 'Runtime.exceptionThrown') { const text = message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text || 'unknown page exception'; runtimeErrors.push(String(text).slice(0, 500)); console.error('CIM E2E page exception:', text); }
        if (pending.has(message.id)) {
            const item = pending.get(message.id); pending.delete(message.id);
            if (message.error) item.reject(new Error(message.error.message)); else item.resolve(message);
        }
    };
    extensionId = (await send('Extensions.loadUnpacked', { path: HERE })).result.id;
    await sleep(600);
    const target = (await send('Target.createTarget', { url: 'about:blank' })).result.targetId;
    pageSession = (await send('Target.attachToTarget', { targetId: target, flatten: true })).result.sessionId;
    await send('Page.enable', {}, pageSession);
    await send('Runtime.enable', {}, pageSession);
    const mock = `(() => {
      globalThis.__cimRequests = [];
      globalThis.__slowSignals = [];
      globalThis.__rerunAttempt = 1;
      globalThis.__workAttempt = 1;
      globalThis.__rerunHang = false;
      globalThis.__rerunDeny = false;
      globalThis.__cancelMode = 'ok';
      globalThis.__run2Done = false;
      globalThis.__dispatchHang = false;
      globalThis.__dispatchDenyContents = false;
      globalThis.__dispatchFlaky = false;
      globalThis.__dispatchFlakyUsed = false;
      globalThis.__dispatchRunId = 77;
      globalThis.__repos = {};
      const fixtureJson = (status, body, headers) => new Response(JSON.stringify(body), {status, headers: Object.assign({'content-type':'application/json'}, headers || {})});
      // Fixture fields: id, pages (page -> run ids), runs (id -> run), jobs (id -> jobs), status, failPage, retryAfter, delayMs, started, answered.
      const fixtureResponse = async (fx, url) => {
        const parsed = new URL(url), parts = parsed.pathname.split('/'), page = Number(parsed.searchParams.get('page') || '1');
        fx.started = (fx.started || 0) + 1;
        if (fx.delayMs) await new Promise((resolve) => setTimeout(resolve, fx.delayMs));
        fx.answered = (fx.answered || 0) + 1;
        if (fx.status && (!fx.failPage || fx.failPage === page)) return fixtureJson(fx.status, {message: fx.message || (fx.status === 404 ? 'Not Found' : 'Forbidden')}, fx.retryAfter ? {'Retry-After': String(fx.retryAfter)} : {});
        if (parts.length === 4) return fixtureJson(200, {default_branch: 'main'});
        if (parts[4] !== 'actions' || parts[5] !== 'runs') return fixtureJson(404, {message: 'Not Found'});
        if (parts.length === 6) {
          const headers = {};
          if (fx.pages && fx.pages[page + 1]) headers.Link = '<https://api.github.com/repositories/' + (fx.id || 1) + '/actions/runs?per_page=30&page=' + (page + 1) + '>; rel="next"';
          const runs = ((fx.pages && fx.pages[page]) || []).map((id) => fx.runs[id]).filter(Boolean);
          return fixtureJson(200, {total_count: runs.length, workflow_runs: runs}, headers);
        }
        if (parts.length === 7) return fx.runs[parts[6]] ? fixtureJson(200, fx.runs[parts[6]]) : fixtureJson(404, {message: 'Not Found'});
        if (parts[7] === 'jobs' || (parts[7] === 'attempts' && parts[9] === 'jobs')) {
          const jobs = (fx.jobs && fx.jobs[parts[6]]) || [];
          return fixtureJson(200, {total_count: jobs.length, jobs});
        }
        return fixtureJson(404, {message: 'Not Found'});
      };
      const allowedAuth = ['Bearer e2e-token','Bearer work-pat','Bearer expired-pat','Bearer e2e-rotated','Bearer work-rotated'];
      const isWorkAuth = (auth) => auth === 'Bearer work-pat' || auth === 'Bearer work-rotated';
      const isE2eAuth = (auth) => auth === 'Bearer e2e-token' || auth === 'Bearer e2e-rotated';
      globalThis.fetch = async function (input, options = {}) {
        if (this !== globalThis) throw new TypeError('Illegal invocation');
        const url = String(input), auth = options.headers?.Authorization;
        globalThis.__cimRequests.push({ url, auth, method: options.method || 'GET', body: options.body || '' });
        if (!url.startsWith('https://api.github.com/')) throw new Error('Blocked unexpected network URL');
        if (!allowedAuth.includes(auth) && !String(auth).startsWith('Bearer fx-')) throw new Error('Unexpected or missing token');
        const gate = globalThis.__detailsGate;
        if (gate?.match(url, options)) await gate.until;
        const fixture = (options.method || 'GET') === 'GET' && url.includes('/repos/') ? globalThis.__repos[url.split('/').slice(4, 6).join('/').toLowerCase()] : undefined;
        if (fixture) return fixtureResponse(fixture, url);
        if (auth === 'Bearer expired-pat') return new Response('{"message":"Bad credentials"}', {status:401});
        if (url.includes('/repos/acme/slow/')) { globalThis.__slowSignals.push(options.signal); await new Promise(resolve=>setTimeout(resolve,700)); return new Response(JSON.stringify({total_count:1,workflow_runs:[{id:90,name:'Slow',display_title:'Slow private result',status:'completed',conclusion:'success',created_at:'2025-01-01T00:00:00Z'}]}),{status:200,headers:{'content-type':'application/json'}}); }
        if (url.includes('/repos/acme/forbidden/')) return new Response('{"message":"Not Found"}', {status:404});
        if (url.endsWith('/cancel') && options.method === 'POST') {
          if (globalThis.__cancelMode === 'conflict') return new Response('{"message":"Cannot cancel a workflow run that is completed."}', {status:409,headers:{'content-type':'application/json'}});
          return new Response('{}', {status:202,headers:{'content-type':'application/json'}});
        }
        if (url.includes('/rerun') || url.includes('/rerun-failed-jobs')) {
          if (globalThis.__rerunDeny) return new Response('{"message":"Resource not accessible"}', {status:403,headers:{'content-type':'application/json'}});
          if (globalThis.__rerunHang) { globalThis.__slowSignals.push(options.signal); await new Promise((_,reject)=>{ if (options.signal?.aborted) reject(new Error('aborted after send')); else options.signal?.addEventListener('abort',()=>reject(new Error('aborted after send')),{once:true}); }); }
          if (url.includes('/actions/runs/20/')) { setTimeout(()=>globalThis.__workAttempt++,600); return new Response(null, {status:201}); }
          if (url.includes('/actions/runs/1/')) { setTimeout(()=>globalThis.__rerunAttempt++,600); return new Response(null, {status:201}); }
          setTimeout(()=>globalThis.__rerunAttempt++,600); return new Response(null, {status:201});
        }
        if (url.endsWith('/actions/runs/20') && !url.includes('/jobs')) return new Response(JSON.stringify({id:20,run_attempt:globalThis.__workAttempt,status:'completed',conclusion:globalThis.__workAttempt === 1 ? 'action_required' : 'success',name:'Work Build',head_branch:'work',head_sha:'def456',created_at:new Date(Date.now()-86400000).toISOString()}), {status:200,headers:{'content-type':'application/json','etag':'"run-20-'+globalThis.__workAttempt+'"'}});
        if (url.includes('/actions/runs/20/') && url.includes('/jobs')) return new Response(JSON.stringify({total_count:0,jobs:[]}), {status:200,headers:{'content-type':'application/json'}});
        if (url.endsWith('/actions/runs/1') && !url.includes('/jobs')) return new Response(JSON.stringify({id:1,run_attempt:globalThis.__rerunAttempt,status:'completed',conclusion:globalThis.__rerunAttempt === 1 ? 'failure' : 'success',name:'Build',head_branch:'main',head_sha:'abc123',created_at:new Date(Date.now()-86400000).toISOString()}), {status:200,headers:{'content-type':'application/json','etag':'"run-'+globalThis.__rerunAttempt+'"'}});
        if (url.includes('/actions/runs/1/attempts/') && url.includes('/jobs')) {
          const page = Number(new URL(url).searchParams.get('page') || '1'), headers = new Headers({'content-type':'application/json'});
          if (page === 1) headers.set('Link','<https://api.github.com/repositories/1/actions/runs/1/attempts/'+globalThis.__rerunAttempt+'/jobs?per_page=100&page=2>; rel="next"');
          const jobs = page === 1 ? [{id:100+globalThis.__rerunAttempt,name:'Compile <script>',status:'completed',conclusion:globalThis.__rerunAttempt === 1 ? 'failure' : 'success',started_at:'2025-02-01T00:00:00Z',completed_at:'2025-02-01T00:00:30Z',runner_name:'ubuntu-latest',html_url:'https://github.com/acme/app/actions/runs/1/job/101',steps:[{name:'Checkout',status:'completed',conclusion:'success',started_at:'2025-02-01T00:00:00Z',completed_at:'2025-02-01T00:00:05Z'},{name:'Build the deliberately long-named artifact',status:'completed',conclusion:'success'},{name:'Lint',status:'completed',conclusion:'skipped'}]}] : [{id:200+globalThis.__rerunAttempt,name:'Package checks',status:'completed',conclusion:'success',steps:[]}];
          return new Response(JSON.stringify({total_count:2,jobs}), {status:200,headers});
        }
        const dispatchYaml = ['name: CI','on:','  workflow_dispatch:','    inputs:','      greeting:','        description: Say hello <script>','        required: true','        type: string','        default: Hello','      flag:','        description: Enable thing','        required: true','        type: boolean','        default: false','      count:','        description: How many','        required: true','        type: number','        default: 0','      env_choice:','        description: Pick env','        type: choice','        options:','          - dev','          - prod','        default: dev','      target_env:','        description: Deploy target','        type: environment',''].join(String.fromCharCode(10));
        const otherYaml = ['name: Other','on:','  push:','    branches: [main]',''].join(String.fromCharCode(10));
        if (url.startsWith('https://api.github.com/repos/') && !url.includes('/actions') && !url.includes('/contents') && url.split('/').length === 6 && !url.includes('?')) return new Response(JSON.stringify({default_branch:'main'}), {status:200,headers:{'content-type':'application/json'}});
        if (url.includes('/actions/workflows') && (options.method || 'GET') === 'GET' && !url.includes('/dispatches')) {
          if (globalThis.__dispatchDenyContents) return new Response('{"message":"Resource not accessible"}', {status:403,headers:{'content-type':'application/json'}});
          const wpage = Number(new URL(url).searchParams.get('page') || '1');
          if (wpage === 1) { const h = new Headers({'content-type':'application/json'}); h.set('Link','<https://api.github.com/repositories/1/actions/workflows?per_page=100&page=2>; rel="next"'); return new Response(JSON.stringify({total_count:3,workflows:[{id:11,name:'CI',path:'.github/workflows/ci.yml',state:'active'},{id:12,name:'Disabled',path:'.github/workflows/disabled.yml',state:'disabled_active'}]}), {status:200,headers:h}); }
          return new Response(JSON.stringify({total_count:3,workflows:[{id:13,name:'Other',path:'.github/workflows/other.yml',state:'active'}]}), {status:200,headers:{'content-type':'application/json'}});
        }
        if (url.includes('/contents/.github/workflows/')) {
          if (globalThis.__dispatchDenyContents) return new Response('{"message":"Resource not accessible"}', {status:403,headers:{'content-type':'application/json'}});
          const ref = new URL(url).searchParams.get('ref') || 'main';
          if (ref === 'slow-branch') { globalThis.__slowSignals.push(options.signal); await new Promise(resolve=>setTimeout(resolve,700)); }
          const isOther = url.includes('/other.yml');
          const yaml = isOther ? otherYaml : dispatchYaml;
          const b64 = btoa(yaml);
          return new Response(JSON.stringify({type:'file',encoding:'base64',content:b64.slice(0,60)+String.fromCharCode(10)+b64.slice(60),size:yaml.length,path: isOther ? '.github/workflows/other.yml' : '.github/workflows/ci.yml'}), {status:200,headers:{'content-type':'application/json'}});
        }
        if (url.includes('/dispatches') && (options.method || 'GET') === 'POST') {
          if (globalThis.__dispatchGate) await new Promise(resolve => { globalThis.__releaseDispatch=resolve; });
          globalThis.__releaseDispatch=null;
          if (globalThis.__dispatchAmbiguous) return new Response('{"message":"server error"}', {status:500,headers:{'content-type':'application/json'}});
          if (globalThis.__dispatchHang) { globalThis.__slowSignals.push(options.signal); await new Promise((_,reject)=>{ if (options.signal?.aborted) reject(new Error('aborted after send')); else options.signal?.addEventListener('abort',()=>reject(new Error('aborted after send')),{once:true}); }); }
          const id = globalThis.__dispatchRunId;
          return new Response(JSON.stringify({workflow_run_id:id,run_url:'https://api.github.com/repos/acme/app/actions/runs/'+id,html_url:'https://github.com/acme/app/actions/runs/'+id}), {status:200,headers:{'content-type':'application/json'}});
        }
        if (url.endsWith('/actions/runs/77') && !url.includes('/jobs')) {
          if (globalThis.__dispatchRunId === 77 && globalThis.__dispatchFlaky && !globalThis.__dispatchFlakyUsed) { globalThis.__dispatchFlakyUsed = true; return new Response('{"message":"Not Found"}', {status:404,headers:{'content-type':'application/json'}}); }
          return new Response(JSON.stringify({id:77,run_attempt:1,status:'queued',conclusion:null,name:'CI',display_title:'Dispatched CI',head_branch:'main',head_sha:'abc123',event:'workflow_dispatch',actor:{login:'alice'},created_at:new Date().toISOString(),updated_at:new Date().toISOString(),html_url:'https://github.com/acme/app/actions/runs/77'}), {status:200,headers:{'content-type':'application/json','etag':'"dispatch-77"'}});
        }
        if (url.includes('/actions/runs/77/') && url.includes('/jobs')) return new Response(JSON.stringify({total_count:0,jobs:[]}), {status:200,headers:{'content-type':'application/json'}});
        const pinId = Number(globalThis.__dispatchRunId);
        if (pinId !== 77 && url.endsWith('/actions/runs/' + pinId) && !url.includes('/jobs')) {
          if (globalThis.__dispatchFlaky && !globalThis.__dispatchFlakyUsed) { globalThis.__dispatchFlakyUsed = true; return new Response('{"message":"Not Found"}', {status:404,headers:{'content-type':'application/json'}}); }
          return new Response(JSON.stringify({id:pinId,run_attempt:1,status:'queued',conclusion:null,name:'CI',display_title:'Dispatched CI',head_branch:'main',head_sha:'abc123',event:'workflow_dispatch',actor:{login:'alice'},created_at:new Date().toISOString(),updated_at:new Date().toISOString(),html_url:'https://github.com/acme/app/actions/runs/' + pinId}), {status:200,headers:{'content-type':'application/json','etag':'"dispatch-' + pinId + '"'}});
        }
        if (pinId !== 77 && url.includes('/actions/runs/' + pinId + '/') && url.includes('/jobs')) return new Response(JSON.stringify({total_count:0,jobs:[]}), {status:200,headers:{'content-type':'application/json'}});
         const page = Number(new URL(url).searchParams.get('page') || '1');
         if (page === 4) { globalThis.__slowSignals.push(options.signal); await new Promise(resolve=>setTimeout(resolve,700)); }
         const runId = isWorkAuth(auth) ? 20 : page + 2;
         const runs = page > 1 ? [{id:runId,name:'Deploy',display_title:'Older page '+page,head_branch:'main',status:'completed',conclusion:page===2?'success':'cancelled',run_number:runId,run_attempt:1,event:'push',actor:{login:'ci'},created_at:'2025-01-01T00:00:00Z',updated_at:'2025-01-01T00:01:00Z',html_url:'https://github.com/acme/app/actions/runs/'+runId}] : isWorkAuth(auth) ? [{id:20,name:'Work Build',display_title:'Work-only result',head_branch:'work',status:'completed',conclusion:'action_required',run_number:20,run_attempt:1,event:'push',actor:{login:'worker'},created_at:'2025-03-01T00:00:00Z',updated_at:'2025-03-01T00:01:00Z',html_url:'https://github.com/acme/app/actions/runs/20'}] : [
          {id:1,name:'Build',display_title:'Compile app',head_branch:'main',status:'completed',conclusion:'success',run_number:12,run_attempt:1,event:'push',actor:{login:'alice'},created_at:'2025-02-01T00:00:00Z',updated_at:'2025-02-01T00:02:00Z',run_started_at:'2025-02-01T00:00:00Z',html_url:'https://github.com/acme/app/actions/runs/1'},
          {id:2,name:'Deploy',display_title:'Deploy to preview',head_branch:'feature/demo',status:globalThis.__run2Done ? 'completed' : 'in_progress',conclusion:globalThis.__run2Done ? 'cancelled' : null,run_number:13,run_attempt:2,event:'workflow_dispatch',actor:{login:'bob'},created_at:'2025-02-02T00:00:00Z',updated_at:'2025-02-02T00:01:00Z',html_url:'https://evil.example/steal'}
        ];
        const headers = new Headers({'content-type':'application/json','etag':globalThis.__run2Done ? '"fixture-done"' : '"fixture"'});
         if (page < 4 && isE2eAuth(auth)) headers.set('Link', '<https://api.github.com/repositories/1/actions/runs?per_page=30&page='+(page+1)+'>; rel="next"');
        if (options.headers?.['If-None-Match'] && !globalThis.__run2Done) return new Response(null, {status:304,headers});
        return new Response(JSON.stringify({total_count:3,workflow_runs:runs}), {status:200,headers});
      };
    })()`;
    await send('Page.addScriptToEvaluateOnNewDocument', { source: mock }, pageSession);
    await send('Page.navigate', { url: `chrome-extension://${extensionId}/dashboard.html` }, pageSession);
    try {
        for (let attempt = 0; attempt < 20 && !workerSession; attempt++) {
            const targets = (await send('Target.getTargets')).result.targetInfos || [];
            const worker = targets.find((entry) => entry.type === 'service_worker' && String(entry.url || '').startsWith(`chrome-extension://${extensionId}/`));
            if (worker) {
                workerSession = (await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true })).result.sessionId;
                await send('Runtime.enable', {}, workerSession);
            } else await sleep(200);
        }
    } catch { workerSession = null; }
});

after(async () => {
    if (runtimeErrors.length) console.error('CIM E2E unexpected page exceptions:', runtimeErrors.slice(0, 5));
    if (!CHROME) { if (runtimeErrors.length) throw new Error('Unexpected page exceptions: ' + runtimeErrors.slice(0, 3).join(' | ')); return; }
    if (chrome && chrome.exitCode === null) {
        const exited = new Promise((resolve) => chrome.once('exit', resolve));
        if (ws?.readyState === WebSocket.OPEN) send('Browser.close'); else chrome.kill();
        const killer = setTimeout(() => chrome.kill('SIGKILL'), 5000);
        await exited; clearTimeout(killer);
    }
    ws?.close();
    if (runtimeErrors.length) throw new Error('Unexpected page exceptions: ' + runtimeErrors.slice(0, 3).join(' | '));
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Leave cleanup to the OS. */ }
});

test('dashboard favicon loads from the extension without external resources', { skip: !CHROME && 'Chrome not found' }, async () => {
    await waitFor(`document.readyState === 'complete'`);
    const icon = await evaluate(`(async () => {
        const link = document.querySelector('link[rel~="icon"]');
        if (!link) return null;
        const image = new Image(); image.src = link.href; await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let foregroundPixels = 0;
        for (let index = 0; index < pixels.length; index += 4) if (pixels[index] === 255 && pixels[index + 1] === 255 && pixels[index + 2] === 255 && pixels[index + 3] === 255) foregroundPixels++;
        return {url:link.href,expectedUrl:chrome.runtime.getURL('favicon.svg'),type:link.type,width:image.naturalWidth,height:image.naturalHeight,foregroundPixels};
    })()`);
    assert.ok(icon, 'dashboard declares a favicon');
    assert.equal(icon.url, icon.expectedUrl);
    assert.equal(icon.type, 'image/svg+xml');
    assert.deepEqual([icon.width, icon.height], [64, 64]);
    assert.ok(icon.foregroundPixels > 100, 'favicon renders a visible white glyph');
});

test('profiles route their own PATs, filter identity, paginate without rewind, and pause when hidden', { skip: !CHROME && 'Chrome not found' }, async () => {
    await waitFor(`document.querySelector('#setup-empty') && !document.querySelector('#setup-empty').hidden`);
    await evaluate(`document.querySelector('#setup-open').click()`);
    await evaluate(`document.querySelector('#profile-new').click(); document.querySelector('#profile-name').value='Personal'; document.querySelector('#repositories').value='acme/app\\nacme/forbidden'; document.querySelector('#token').value='e2e-token'; document.querySelector('#settings-form').requestSubmit()`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app')`);
    await waitFor(`document.querySelector('#repo-errors').textContent.includes('inaccessible')`);
    const firstAuthCount = await evaluate(`globalThis.__cimRequests.length`);
    await evaluate(`document.querySelector('#profile-new').click(); document.querySelector('#repositories').value='acme/app'; document.querySelector('#test-access').click()`);
    assert.equal(await evaluate(`document.querySelector('#settings-mode').textContent`), 'New connection');
    assert.equal(await evaluate(`document.querySelector('#profile-delete').disabled && document.querySelector('#forget-token').disabled`), true);
    assert.equal(await evaluate(`document.querySelector('#profile-id').value === '' && document.querySelector('#settings-message').textContent.includes('personal access token')`), true);
    assert.equal(await evaluate(`globalThis.__cimRequests.length`), firstAuthCount);
    await evaluate(`document.querySelector('#settings-close').click()`);
    assert.equal(await evaluate(`chrome.storage.session.get(null).then(x=>Object.values(x).includes('e2e-token'))`), true);
    assert.equal(await evaluate(`chrome.storage.local.get(null).then(x=>Object.entries(x).filter(([k])=>k.startsWith('cimProfile:')).every(([,v])=>!v.token))`), true);
    assert.equal(await evaluate(`document.querySelectorAll('#run-list a').length`), 1);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Running')`), true);
    assert.equal(await evaluate(`document.querySelector('#run-list a').href`), 'https://github.com/acme/app/actions/runs/1');
    await setSearch('Compile');
    assert.equal(await evaluate(`document.querySelectorAll('#run-list .run-card').length`), 1);
    await setSearch('no match');
    assert.equal(await evaluate(`!document.querySelector('#filtered-empty').hidden`), true);
    await setSearch('');
    await evaluate(`document.querySelector('#older').click()`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Older page 2')`);
    await evaluate(`document.querySelector('#refresh').click()`);
    await sleep(100);
    await evaluate(`document.querySelector('#older').click()`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Older page 3')`);
    await evaluate(`document.querySelector('#profile-new').click(); document.querySelector('#profile-name').value='Work'; document.querySelector('#repositories').value='acme/work'; document.querySelector('#token').value='work-pat'; document.querySelector('#settings-form').requestSubmit()`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Work-only result')`);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Work')`), true);
    assert.equal(await evaluate(`document.querySelector('#run-list .profile-badge').textContent`), 'Work');
    assert.equal(await evaluate(`globalThis.__cimRequests.some(x=>x.auth==='Bearer work-pat' && x.url.includes('/repos/acme/work/'))`), true);
    assert.equal(await evaluate(`document.querySelectorAll('#repo-filter option').length === new Set([...document.querySelectorAll('#repo-filter option')].map(o=>o.value)).size`), true);
    await evaluate(`document.querySelector('#repo-filter').value='acme/app'; document.querySelector('#repo-filter').dispatchEvent(new Event('change',{bubbles:true})); document.querySelector('#profile-filter').value=[...document.querySelector('#profile-filter').options].find(o=>o.text==='Work').value; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true}))`);
    assert.equal(await evaluate(`document.querySelector('#repo-filter').value === 'all' && document.querySelector('#run-list').textContent.includes('Work-only result')`), true);
    await evaluate(`document.querySelector('#profile-filter').value=[...document.querySelector('#profile-filter').options].find(o=>o.text==='Personal').value; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true}))`);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Work-only result')`), false);
    await evaluate(`document.querySelector('#profile-filter').value='all'; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true}))`);
    await setStatusMenu('show', ['action_required']);
    assert.equal(await evaluate(`(()=>{const t=document.querySelector('#run-list').textContent; return t.includes('Work-only result') && !t.includes('Compile app') && !t.includes('Deploy to preview')})()`), true);
    assert.equal(await statusSummary(), 'Show: Action required');
    await setStatusMenu('show', ['active', 'action_required']);
    assert.equal(await evaluate(`(()=>{const t=document.querySelector('#run-list').textContent; return t.includes('Work-only result') && t.includes('Deploy to preview') && !t.includes('Compile app')})()`), true);
    assert.equal(await statusSummary(), 'Show: Active, Action required');
    await setStatusMenu('hide', ['active', 'action_required']);
    assert.equal(await evaluate(`(()=>{const t=document.querySelector('#run-list').textContent; return !t.includes('Work-only result') && !t.includes('Deploy to preview') && t.includes('Compile app')})()`), true);
    assert.equal(await statusSummary(), 'Hide: Active, Action required');
    await setStatusMenu('hide', ['active', 'success', 'failure']);
    assert.equal(await statusSummary(), 'Hide 3 statuses');
    await setStatusMenu('show', ['success', 'failure', 'skipped']);
    assert.equal(await statusSummary(), 'Show 3 statuses');
    for (const mode of ['show', 'hide']) {
        await setStatusMenu(mode, []);
        assert.equal(await evaluate(`(()=>{const t=document.querySelector('#run-list').textContent; return t.includes('Work-only result') && t.includes('Deploy to preview') && t.includes('Compile app')})()`), true);
        assert.equal(await statusSummary(), 'All statuses');
    }
    await evaluate(`document.querySelector('#profile-new').click(); document.querySelector('#profile-name').value='Expired'; document.querySelector('#repositories').value='acme/app'; document.querySelector('#token').value='expired-pat'; document.querySelector('#settings-form').requestSubmit()`);
    await waitFor(`document.querySelector('#repo-errors').textContent.includes('invalid or expired')`);
    const expiredCount = await evaluate(`globalThis.__cimRequests.length`);
    await evaluate(`document.querySelector('#profile-select').value=[...document.querySelector('#profile-select').options].find(o=>o.text.startsWith('Expired')).value; document.querySelector('#profile-select').dispatchEvent(new Event('change',{bubbles:true})); document.querySelector('#test-access').click()`);
    await waitFor(`document.querySelector('#settings-message').textContent.includes('invalid or expired')`);
    assert.equal(await evaluate(`globalThis.__cimRequests.length`), expiredCount);
    await evaluate(`document.querySelector('#settings-close').click()`);
    const healthyCount = await evaluate(`globalThis.__cimRequests.filter(x=>x.auth==='Bearer work-pat').length`);
    await evaluate(`document.querySelector('#refresh').click()`);
    await sleep(100);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.auth==='Bearer work-pat').length > ${healthyCount}`), true);
    const personalId = await evaluate(`[...document.querySelector('#profile-filter').options].find(o=>o.text==='Personal').value`);
    await evaluate(`document.querySelector('#profile-filter').value='${personalId}'; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true})); document.querySelector('#older').click()`);
    await waitFor(`globalThis.__slowSignals.length > 0`);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await waitFor(`globalThis.__slowSignals.at(-1).aborted`);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Older page 4')`), false);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await evaluate(`document.querySelector('#profile-new').click(); document.querySelector('#profile-name').value='Slow'; document.querySelector('#repositories').value='acme/slow'; document.querySelector('#token').value='e2e-token'; document.querySelector('#settings-form').requestSubmit()`);
    await waitFor(`globalThis.__slowSignals.length > 1`);
    await waitFor(`document.querySelector('#history-note').textContent.includes('Slow · acme/slow: 1 loaded')`);
    await evaluate(`document.querySelector('#settings-open').click(); document.querySelector('#test-access').click()`);
    await waitFor(`globalThis.__slowSignals.length > 2`);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await waitFor(`globalThis.__slowSignals.at(-1).aborted`);
    await waitFor(`!document.querySelector('#test-access').disabled`);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await waitFor(`globalThis.__slowSignals.length > 3`);
    await evaluate(`window.confirm=()=>true; document.querySelector('#profile-delete').click()`);
    await waitFor(`globalThis.__slowSignals.at(-1).aborted`);
    await waitFor(`!document.querySelector('#run-list').textContent.includes('Slow private result')`);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'}); document.dispatchEvent(new Event('visibilitychange'))`);
    const hiddenCount = await evaluate(`globalThis.__cimRequests.length`);
    await sleep(200);
    assert.equal(await evaluate(`globalThis.__cimRequests.length`), hiddenCount);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await waitFor(`globalThis.__cimRequests.length > ${hiddenCount}`);
    assert.equal(await evaluate(`globalThis.__cimRequests.every(x=>x.url.startsWith('https://api.github.com/') && ['Bearer e2e-token','Bearer work-pat','Bearer expired-pat'].includes(x.auth))`), true);
});

test('filters except search are remembered across reloads and never leak into other tests', { skip: !CHROME && 'Chrome not found' }, async () => {
    const setSelect = (id, value) => evaluate(`(() => { const s = document.querySelector('${id}'); s.value = [...s.options].find((o) => o.value === ${JSON.stringify(value)} || o.text === ${JSON.stringify(value)}).value; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    const resetFilters = async () => {
        await evaluate(`document.querySelector('#search').value=''; document.querySelector('#search').dispatchEvent(new Event('input',{bubbles:true}))`);
        for (const id of ['#profile-filter', '#repo-filter', '#workflow-filter', '#branch-filter']) await setSelect(id, 'all');
        await setStatusMenu('show', []);
        await evaluate(`localStorage.removeItem(${JSON.stringify(FILTERS_KEY)})`);
    };
    try {
        await resetFilters();
        await setSelect('#profile-filter', 'Personal');
        await setSelect('#repo-filter', 'acme/app');
        await setSelect('#workflow-filter', 'Deploy');
        await setSelect('#branch-filter', 'feature/demo');
        await setStatusMenu('show', ['active', 'failure']);
        await setSearch('preview');
        const stored = JSON.parse(await evaluate(`localStorage.getItem(${JSON.stringify(FILTERS_KEY)})`));
        assert.equal(stored.repo, 'acme/app');
        assert.deepEqual(stored.statuses.sort(), ['active', 'failure']);
        assert.equal(JSON.stringify(stored).includes('preview'), false);
        await reload();
        await waitFor(`document.querySelector('#run-list').textContent.includes('Deploy to preview')`);
        assert.equal(await evaluate(`(() => { const v = (id) => document.querySelector(id).selectedOptions[0].text; return [v('#profile-filter'), v('#repo-filter'), v('#workflow-filter'), v('#branch-filter'), document.querySelector('#search').value].join('|'); })()`), 'Personal|acme/app|Deploy|feature/demo|');
        assert.equal(await statusSummary(), 'Show: Active, Failure');
        assert.equal(await evaluate(`document.querySelector('#status-menu input[value=show]').checked`), true);
        assert.equal(await evaluate(`document.querySelectorAll('#run-list .run-card').length`), 1);
        assert.equal((await runListText()).includes('Compile app'), false);
    } finally { await resetFilters(); }
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app')`);
    assert.equal(await statusSummary(), 'All statuses');
});

test('saved filters whose option never appears are dropped after the first load', { skip: !CHROME && 'Chrome not found' }, async () => {
    try {
        await evaluate(`localStorage.setItem(${JSON.stringify(FILTERS_KEY)}, JSON.stringify({ profile: 'all', repo: 'acme/app', workflow: 'all', branch: 'gone/branch', statusMode: 'show', statuses: [] }))`);
        await reload();
        await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app')`);
        await waitFor(`JSON.parse(localStorage.getItem(${JSON.stringify(FILTERS_KEY)})).branch === 'all'`);
        assert.equal(await evaluate(`(() => { const v = (id) => document.querySelector(id).selectedOptions[0].text; return [v('#repo-filter'), v('#branch-filter')].join('|'); })()`), 'acme/app|All branches');
        const stored = JSON.parse(await evaluate(`localStorage.getItem(${JSON.stringify(FILTERS_KEY)})`));
        assert.equal(stored.repo, 'acme/app');
        assert.equal(JSON.stringify(stored).includes('gone/branch'), false);
    } finally {
        await evaluate(`localStorage.removeItem(${JSON.stringify(FILTERS_KEY)})`);
        await reload();
        await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app')`);
    }
});

test('run summaries stay compact, truncate safely, and disclose details accessibly at narrow widths', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`if(document.querySelector('#settings-dialog').open) document.querySelector('#settings-close').click(); if(document.querySelector('#dispatch-dialog').open) document.querySelector('#dispatch-close').click()`);
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, pageSession);
    await evaluate(`document.querySelector('#search').value=''; document.querySelector('#search').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#profile-filter').value='all'; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#run-list .run-card')`);
    const desktop = await evaluate(`(() => { const card=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')); const row=card.getBoundingClientRect(); const fields=[card.querySelector('.profile-badge'),card.querySelector('.run-repo'),card.querySelector('.run-title'),card.querySelector('.run-branch')]; const values=['A profile name deliberately much longer than its column','example-owner/an-extremely-long-repository-name','A deliberately very long workflow title that should be clipped to one line without losing its original value','a/branch/name/that/is/longer/than/the/available/column']; const clipped=fields.map((node,index)=>{node.textContent=values[index];node.title=values[index];return node.scrollWidth>node.clientWidth && getComputedStyle(node).textOverflow==='ellipsis' && node.textContent===values[index] && node.title===values[index]}); const list=document.querySelector('.run-list-scroll'); return {height:row.height, clipped, columns:getComputedStyle(card).gridTemplateColumns, listOverflow:list.scrollWidth>list.clientWidth, actionsFit:[...document.querySelectorAll('#run-list .run-actions')].every(cell=>cell.scrollWidth<=cell.clientWidth), cancelShown:!!document.querySelector('#run-list .run-actions .cancel-run')}; })()`);
    assert.equal(desktop.listOverflow, false, 'a full-width desktop run list must not scroll horizontally');
    assert.ok(desktop.cancelShown && desktop.actionsFit, 'Cancel fits in the actions cell');
    assert.ok(desktop.height >= 38 && desktop.height <= 46, `collapsed run row was ${desktop.height}px tall`);
    assert.deepEqual(desktop.clipped, [true, true, true, true], 'long profile, repository, title and branch values ellipsize without losing text or titles');
    await evaluate(`var compileCard=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.querySelector('.run-title').title.startsWith('A deliberately')); for (const [selector,value] of [['.profile-badge','Personal'],['.run-repo','acme/app'],['.run-title','Compile app'],['.run-branch','main']]) { const node=compileCard.querySelector(selector); node.textContent=value; node.title=value; }`);
    await evaluate(`var compactToggle=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelector('.run-toggle'); compactToggle.focus()`);
    const focusedToggle = await evaluate(`document.activeElement?.className`);
    assert.equal(focusedToggle, 'run-title run-toggle');
    assert.equal(await evaluate(`compactToggle.tagName==='BUTTON' && compactToggle.tabIndex===0`), true, 'native button remains keyboard operable');
    await evaluate(`compactToggle.click()`);
    await waitFor(`document.querySelector('.run-toggle[aria-expanded="true"]')`);
    await waitFor(`document.activeElement?.matches('.run-toggle') && document.activeElement.getAttribute('aria-expanded')==='true'`);
    const expanded = await evaluate(`(() => { const card=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')); const row=card.querySelector('.run-toggle').getBoundingClientRect(); const panel=card.querySelector('.run-details').getBoundingClientRect(); return {below:panel.top>=row.bottom, label:card.querySelector('.run-toggle').getAttribute('aria-label'), metadata:card.querySelector('.detail-meta')?.textContent || '', expanded:card.querySelector('.run-toggle').getAttribute('aria-expanded')}; })()`);
    assert.equal(expanded.below, true);
    assert.match(expanded.label, /jobs and steps for Compile app/i);
    assert.match(expanded.metadata, /Event: push/);
    assert.equal(expanded.expanded, 'true');
    await evaluate(`document.activeElement.click()`);
    await waitFor(`document.querySelector('.run-toggle[aria-expanded="false"]')`);
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, pageSession);
    const narrow = await evaluate(`(() => { const list=document.querySelector('.run-list-scroll'); const card=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')); return {listOverflow:list.scrollWidth>list.clientWidth,pageOverflow:document.documentElement.scrollWidth>innerWidth+1,rowHeight:card.getBoundingClientRect().height,columns:getComputedStyle(card).gridTemplateColumns}; })()`);
    assert.equal(narrow.listOverflow, true, 'narrow viewport should scroll the run list horizontally');
    assert.equal(narrow.pageOverflow, false, 'run-list overflow must not widen the page');
    assert.ok(narrow.rowHeight >= 38 && narrow.rowHeight <= 46, 'narrow summaries remain on one compact line');
    assert.equal(narrow.columns.split(' ').length, 8, 'summary keeps all eight columns at narrow widths');
    await send('Emulation.clearDeviceMetricsOverride', {}, pageSession);
});

test('row clicks and native keyboard disclosure leave links and details controls independent', {skip: !CHROME && 'Chrome not found'}, async () => {
    await send('Emulation.setDeviceMetricsOverride', {width:1440,height:900,deviceScaleFactor:1,mobile:false}, pageSession);
    const row = `[...document.querySelectorAll('#run-list .run-card')].find(card=>card.querySelector('.run-title').textContent==='Compile app')`;
    const expanded = () => evaluate(`${row}.querySelector('.run-toggle').getAttribute('aria-expanded')`);
    assert.equal(await evaluate(`document.querySelector('.details-toggle')===null`), true, 'there is no separate Jobs button');
    await clickNode(`${row}.querySelector('.run-status')`);
    await waitFor(`${row}.querySelector('.job-card')`);
    assert.equal(await expanded(), 'true', 'summary text opens jobs');
    assert.equal(await evaluate(`document.activeElement===${row}.querySelector('.run-toggle') && document.getElementById(document.activeElement.getAttribute('aria-controls'))===${row}.querySelector('.run-details')`), true, 'native disclosure keeps focus and controls the right panel');
    await evaluate(`${row}.querySelector('.detail-meta').click(); ${row}.querySelector('.detail-heading button').click()`);
    await waitFor(`!${row}.querySelector('.detail-heading button').disabled`);
    assert.equal(await expanded(), 'true', 'details text and refresh do not collapse jobs');
    await evaluate(`document.addEventListener('click',event=>event.preventDefault(),{once:true}); ${row}.querySelector('.run-link a').click()`);
    assert.equal(await expanded(), 'true', 'GitHub is independent');
    await clickNode(`${row}.querySelector('.run-status')`);
    assert.equal(await expanded(), 'false', 'a second summary click collapses jobs');
    await evaluate(`(() => { const node=${row}.querySelector('.run-status'); node.dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true})); const range=document.createRange(); range.selectNodeContents(node); getSelection().removeAllRanges(); getSelection().addRange(range); node.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1})); getSelection().removeAllRanges(); })()`);
    assert.equal(await expanded(), 'false', 'modified clicks and text selection do not toggle');
    await evaluate(`${row}.querySelector('.run-toggle').focus()`);
    for (const [key,code,value,expected] of [['Enter','Enter',13,'true'],[' ','Space',32,'false']]) {
        await send('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode:value,text:key==='Enter'?'\r':key},pageSession);
        await send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:value},pageSession);
        assert.equal(await expanded(),expected,`${code} activates the native title disclosure`);
    }
    await evaluate(`window.__confirmBeforeRow=window.confirm; window.confirm=()=>false; document.querySelector('.cancel-run').click(); window.confirm=window.__confirmBeforeRow; delete window.__confirmBeforeRow`);
    assert.equal(await evaluate(`document.querySelector('.cancel-run').closest('.run-card').querySelector('.run-toggle').getAttribute('aria-expanded')`),'false','Cancel does not open jobs');
    await send('Emulation.clearDeviceMetricsOverride',{},pageSession);
});

test('run hover and focus highlights preserve layout in both themes and respect reduced motion', { skip: !CHROME && 'Chrome not found' }, async () => {
    const rowExpression = "document.querySelector('#run-list .run-card')";
    const movePointer = (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, pageSession);
    const settled = () => waitFor(`${rowExpression}.getAnimations().length === 0`);
    const appearance = () => evaluate(`(() => { const row=${rowExpression}, style=getComputedStyle(row), rect=row.getBoundingClientRect(); return {background:style.backgroundColor,border:style.borderTopColor,width:rect.width,height:rect.height,left:rect.left,top:rect.top,status:getComputedStyle(row.querySelector('.status-icon')).backgroundColor}; })()`);
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, pageSession);
    try {
        for (const theme of ['light', 'dark']) {
            await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] }, pageSession);
            await evaluate('document.activeElement?.blur()');
            await movePointer(0, 0);
            await settled();
            const normal = await appearance();
            await movePointer(normal.left + 100, normal.top + normal.height / 2);
            await settled();
            const hovered = await appearance();
            assert.notEqual(hovered.background, normal.background, `${theme} row background highlights on hover`);
            assert.notEqual(hovered.border, normal.border, `${theme} row border highlights on hover`);
            assert.deepEqual([hovered.width, hovered.height, hovered.status], [normal.width, normal.height, normal.status], 'highlight does not shift rows or recolor their status');
            await movePointer(0, 0);
            await evaluate(`${rowExpression}.querySelector('.run-toggle').focus()`);
            await settled();
            const focused = await appearance();
            assert.equal(focused.background, hovered.background, 'keyboard focus receives the same row highlight');
            assert.equal(focused.border, hovered.border);
        }
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, pageSession);
        assert.equal(await evaluate(`getComputedStyle(${rowExpression}).transitionDuration`), '0s', 'reduced motion disables row transitions');
    } finally {
        await evaluate('document.activeElement?.blur()');
        await movePointer(0, 0);
        await send('Emulation.setEmulatedMedia', { features: [] }, pageSession);
        await send('Emulation.clearDeviceMetricsOverride', {}, pageSession);
    }
});

// Browser tests share one dashboard page: later tests reuse the Personal/Work
// profiles and rotated PATs created above. Toolbar discovery stays independent
// of that profile state and never reads tab URLs.
test('toolbar discovers only its own dashboard context and reuses the open page', { skip: !CHROME && 'Chrome not found' }, async () => {
    const contexts = await evaluate(`chrome.runtime.getContexts({contextTypes:['TAB'], documentUrls:[chrome.runtime.getURL('dashboard.html')]}).then(list=>list.filter(entry=>entry.documentUrl===chrome.runtime.getURL('dashboard.html') && Number.isInteger(entry.tabId) && Number.isInteger(entry.windowId)).map(entry=>({tabId:entry.tabId, windowId:entry.windowId, documentUrl:entry.documentUrl})))`);
    assert.ok(contexts.length >= 1, `expected own dashboard context (${await platformInfo()})`);
    assert.ok(contexts.every((entry) => entry.documentUrl === `chrome-extension://${extensionId}/dashboard.html`), await platformInfo());
    assert.ok(workerSession, 'the toolbar service worker attached');
    const before = await evaluateWorker(`chrome.runtime.getContexts({contextTypes:['TAB'], documentUrls:[chrome.runtime.getURL('dashboard.html')]}).then(list=>list.filter(entry=>Number.isInteger(entry.tabId)).length)`);
    const first = await evaluateWorker(`openDashboard().then(tab=>tab.id)`);
    const second = await evaluateWorker(`openDashboard().then(tab=>tab.id)`);
    assert.equal(second, first, await platformInfo());
    const after = await evaluateWorker(`chrome.runtime.getContexts({contextTypes:['TAB'], documentUrls:[chrome.runtime.getURL('dashboard.html')]}).then(list=>list.filter(entry=>Number.isInteger(entry.tabId)).length)`);
    assert.equal(after, before, await platformInfo());
    assert.ok(contexts.some((entry) => entry.tabId === first), await platformInfo());
});

test('expanded details stay text-safe and a failed-only rerun waits for a fresh attempt', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); document.querySelector('#search').value=''; document.querySelector('#search').dispatchEvent(new Event('input',{bubbles:true})); ${statusMenuScript('show', [])} document.querySelector('#profile-filter').value='all'; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app')`);
    await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(card=>card.textContent.includes('Compile app')).querySelector('.run-toggle').click()`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile <script>')`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('2 of 2 jobs loaded') && document.querySelector('#run-list').textContent.includes('Package checks')`);
    assert.equal(await evaluate(`document.querySelector('#run-list script') === null`), true);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Runner: ubuntu-latest') && document.querySelector('#run-list').textContent.includes('Checkout')`), true);
    const steps = await evaluate(`(() => { const rows=[...document.querySelectorAll('#run-list .step-list li')]; return {cells:rows.map(row=>row.children.length), lefts:[...new Set(rows.map(row=>Math.round(row.querySelector('.step-status').getBoundingClientRect().left)))], tones:rows.map(row=>row.querySelector('.step-status').className)}; })()`);
    assert.ok(steps.cells.length >= 3 && steps.cells.every((count) => count === 3), 'every step row has name, status and duration cells');
    assert.equal(steps.lefts.length, 1, 'step statuses line up in one column');
    assert.ok(steps.tones.includes('step-status step-success') && steps.tones.includes('step-status step-skipped'), 'step statuses carry a tone class');
    await evaluate(`window.confirm=()=>false; [...document.querySelectorAll('#run-list .run-card')].find(card=>card.textContent.includes('Compile app')).querySelector('.rerun-controls button:nth-child(2)').click()`);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`), 0);
    await evaluate(`window.confirm=()=>true`);
    await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(card=>card.textContent.includes('Compile app')).querySelector('.rerun-controls button:nth-child(2)').click(); [...document.querySelectorAll('#run-list .run-card')].find(card=>card.textContent.includes('Compile app')).querySelector('.rerun-controls button:nth-child(2)').click()`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Rerun requested')`);
    await sleep(700);
    await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(card=>card.textContent.includes('Compile app')).querySelector('.run-details .detail-heading button').click()`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Attempt: 2') && document.querySelector('#run-list').textContent.includes('Compile <script>')`);
    assert.equal(await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(card=>card.textContent.includes('Compile app')).textContent.includes('failure')`), false);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.endsWith('/rerun-failed-jobs')).length`), 1);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Rerun requested')`), false);
});

// A cached refresh keeps the shown jobs; its status text lives in the heading so
// a held metadata request cannot reflow the jobs and cards below it.
test('refreshing expanded details never moves the heading, jobs or following cards', { skip: !CHROME && 'Chrome not found' }, async () => {
    const card = `[...document.querySelectorAll('#run-list .run-card')].find((node)=>node.textContent.includes('Compile app'))`;
    const refreshButton = `${card}.querySelector('.detail-heading button')`;
    const layout = () => evaluate(`(() => {
        const card = ${card};
        const panel = card.querySelector('.run-details');
        const heading = card.querySelector('.detail-heading');
        // Measure the heading's status node structurally, not by its class.
        const status = heading.firstElementChild;
        const box = (node) => { if (!node) return null; const rect = node.getBoundingClientRect(); return {top:+rect.top.toFixed(2),left:+rect.left.toFixed(2),width:+rect.width.toFixed(2),height:+rect.height.toFixed(2)}; };
        return {
            status: status.textContent, statusClass: status.className, statusTitle: status.title,
            heading: box(heading), button: box(heading.querySelector('button')), buttonDisabled: heading.querySelector('button').disabled,
            jobCount: card.querySelectorAll('.job-card').length, firstJob: box(card.querySelector('.job-card')), firstStep: box(card.querySelector('.step-list li')),
            panel: box(panel), panelChildren: panel.children.length, nextCard: box(card.nextElementSibling), pageWidth: document.documentElement.scrollWidth,
        };
    })()`);
    const near = (label, before, after, tolerance = 1) => assert.ok(Math.abs(before - after) <= tolerance, `${label} moved from ${before} to ${after}`);
    const stable = (label, before, after) => {
        for (const [name, key] of [['heading', 'heading'], ['refresh button', 'button'], ['first job', 'firstJob'], ['first step', 'firstStep'], ['details panel', 'panel'], ['following card', 'nextCard']]) {
            for (const field of ['top', 'left', 'width', 'height']) near(`${label} ${name} ${field}`, before[key][field], after[key][field]);
        }
        assert.equal(after.panelChildren, before.panelChildren, `${label}: the details panel gained or lost a transient node`);
        assert.equal(after.pageWidth, before.pageWidth, `${label}: page width changed from ${before.pageWidth} to ${after.pageWidth}`);
    };
    const refresh = async (label, width) => {
        const loaded = await layout();
        assert.match(loaded.status, /^2 of 2 jobs loaded$/, `${label}: expected already loaded details`);
        assert.equal(loaded.buttonDisabled, false, `${label}: Refresh details starts enabled`);
        // Hold the run metadata request so the loading state is measurable.
        await evaluate(`(() => { let release; globalThis.__detailsGate = { match: (url, options) => (options.method || 'GET') === 'GET' && url.endsWith('/actions/runs/1') && !url.includes('/jobs'), until: new Promise((resolve) => { release = resolve; }), release: () => release() }; })()`);
        await evaluate(`${refreshButton}.click()`);
        await waitFor(`${refreshButton}.disabled`);
        const loading = await layout();
        assert.equal(loading.buttonDisabled, true, `${label}: Refresh details is disabled while loading`);
        assert.equal(loading.jobCount, loaded.jobCount, `${label}: previous jobs stay visible during the refresh`);
        stable(label, loaded, loading);
        assert.match(loading.status, /^Loading jobs…/, `${label}: loading status stays visible`);
        assert.match(loading.status, /previous details may be stale/i, `${label}: a cached refresh flags possibly stale details`);
        assert.equal(loading.statusClass, 'detail-job-status', `${label}: the status node keeps an explicit class`);
        assert.equal(loading.statusTitle, loading.status, `${label}: the full status is reachable as a title`);
        assert.ok(loading.heading.height <= 44, `${label}: the heading stays on one line`);
        assert.ok(loading.pageWidth <= width + 1, `${label}: the loading status does not widen the page (${loading.pageWidth} > ${width + 1})`);
        await evaluate(`globalThis.__detailsGate.release()`);
        await waitFor(`!${refreshButton}.disabled && ${card}.textContent.includes('2 of 2 jobs loaded')`);
        const settled = await layout();
        assert.equal(settled.status, loaded.status, `${label}: the resting status text is unchanged after the refresh`);
        assert.equal(settled.buttonDisabled, false, `${label}: Refresh details is re-enabled when the refresh finishes`);
        stable(label, loaded, settled);
        await evaluate(`delete globalThis.__detailsGate`);
    };
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); document.querySelector('#search').value=''; document.querySelector('#search').dispatchEvent(new Event('input',{bubbles:true})); ${statusMenuScript('show', [])} document.querySelector('#profile-filter').value='all'; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('2 of 2 jobs loaded')`);
    try {
        for (const [label, width, height, mobile] of [['desktop', 1440, 900, false], ['narrow', 390, 844, true]]) {
            await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, pageSession);
            await refresh(label, width);
        }
    } finally {
        await evaluate(`(() => { if (globalThis.__detailsGate) { globalThis.__detailsGate.release(); delete globalThis.__detailsGate; } })()`);
        try { await waitFor(`!${refreshButton}.disabled`, 3000); } catch { /* Cleanup only; real failures surface above. */ }
        await send('Emulation.clearDeviceMetricsOverride', {}, pageSession);
    }
});

// The cached-refresh rule also covers an already-loaded empty result: the empty
// notice must persist, or the panel and rerun controls jump as it disappears.
test('refreshing cached empty details keeps the empty notice and panel fixed', { skip: !CHROME && 'Chrome not found' }, async () => {
    const EMPTY_NOTICE = 'No jobs were returned for this run attempt.';
    const card = `[...document.querySelectorAll('#run-list .run-card')].find((node)=>node.textContent.includes('Work-only result'))`;
    const toggle = `${card}.querySelector('.run-toggle')`;
    const refreshButton = `${card}.querySelector('.detail-heading button')`;
    const layout = () => evaluate(`(() => {
        const card = ${card};
        const panel = card.querySelector('.run-details');
        const heading = card.querySelector('.detail-heading');
        const status = heading.firstElementChild;
        const empty = card.querySelector('.detail-empty');
        const box = (node) => { if (!node) return null; const rect = node.getBoundingClientRect(); return {top:+rect.top.toFixed(2),left:+rect.left.toFixed(2),width:+rect.width.toFixed(2),height:+rect.height.toFixed(2)}; };
        return {
            status: status.textContent, statusTitle: status.title, buttonDisabled: heading.querySelector('button').disabled,
            emptyText: empty ? empty.textContent : null, jobCount: card.querySelectorAll('.job-card').length,
            heading: box(heading), empty: box(empty), controls: box(card.querySelector('.rerun-controls')), panel: box(panel), nextCard: box(card.nextElementSibling),
            panelChildren: panel.children.length, pageWidth: document.documentElement.scrollWidth,
        };
    })()`);
    const stable = (label, before, after) => {
        for (const [name, key] of [['detail heading', 'heading'], ['empty notice', 'empty'], ['rerun controls', 'controls'], ['details panel', 'panel'], ['following card', 'nextCard']]) {
            if (before[key] === null || after[key] === null) { assert.deepEqual(after[key], before[key], `${label}: the ${name} appeared or disappeared`); continue; }
            for (const field of ['top', 'left', 'width', 'height']) assert.ok(Math.abs(before[key][field] - after[key][field]) <= 1, `${label}: the ${name} ${field} moved from ${before[key][field]} to ${after[key][field]}`);
        }
        assert.equal(after.panelChildren, before.panelChildren, `${label}: the details panel gained or lost a transient node`);
        assert.equal(after.pageWidth, before.pageWidth, `${label}: page width changed from ${before.pageWidth} to ${after.pageWidth}`);
    };
    // Hold the run metadata so the loading state is measurable without any real network.
    const gate = () => evaluate(`(() => { let release; globalThis.__detailsGate = { match: (url, options) => (options.method || 'GET') === 'GET' && url.endsWith('/actions/runs/20') && !url.includes('/jobs'), until: new Promise((resolve) => { release = resolve; }), release: () => release() }; })()`);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); document.querySelector('#search').value=''; document.querySelector('#search').dispatchEvent(new Event('input',{bubbles:true})); ${statusMenuScript('show', [])} document.querySelector('#profile-filter').value='all'; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Work-only result')`);
    assert.equal(await evaluate(`${toggle}.getAttribute('aria-expanded')`), 'false', 'the zero-job run starts collapsed with no snapshot');
    try {
        await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, pageSession);
        // An unresolved first load must not claim the run has no jobs yet.
        await gate();
        await evaluate(`${toggle}.click()`);
        await waitFor(`${refreshButton}.disabled`);
        const initial = await layout();
        assert.equal(initial.emptyText, null, 'an unresolved first load shows no empty notice');
        assert.equal(initial.jobCount, 0, 'the first load has no jobs to show yet');
        assert.match(initial.status, /^Loading jobs…/);
        assert.doesNotMatch(initial.status, /stale/i, 'a first load has no cached details to call stale');
        await evaluate(`globalThis.__detailsGate.release()`);
        await waitFor(`!${refreshButton}.disabled && ${card}.textContent.includes('0 of 0 jobs loaded')`);
        const firstLoaded = await layout();
        assert.equal(firstLoaded.emptyText, EMPTY_NOTICE, 'the empty notice reports the loaded snapshot');
        for (const [label, width, height, mobile] of [['desktop', 1440, 900, false], ['narrow', 390, 844, true]]) {
            await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, pageSession);
            const loaded = await layout();
            assert.equal(loaded.emptyText, EMPTY_NOTICE, `${label}: the cached empty snapshot is on screen`);
            assert.equal(loaded.buttonDisabled, false, `${label}: Refresh details starts enabled`);
            await gate();
            await evaluate(`${refreshButton}.click()`);
            await waitFor(`${refreshButton}.disabled`);
            const loading = await layout();
            assert.equal(loading.buttonDisabled, true, `${label}: Refresh details is disabled while loading`);
            assert.equal(loading.emptyText, EMPTY_NOTICE, `${label}: the cached empty notice stays visible during the refresh`);
            assert.equal(loading.jobCount, loaded.jobCount, `${label}: no jobs appear during the refresh`);
            stable(label, loaded, loading);
            assert.match(loading.status, /^Loading jobs…/, `${label}: loading status stays visible`);
            assert.match(loading.status, /previous details may be stale/i, `${label}: a cached refresh flags possibly stale details`);
            assert.equal(loading.statusTitle, loading.status, `${label}: the full status is reachable as a title`);
            assert.ok(loading.pageWidth <= width + 1, `${label}: the loading status does not widen the page (${loading.pageWidth} > ${width + 1})`);
            await evaluate(`globalThis.__detailsGate.release()`);
            await waitFor(`!${refreshButton}.disabled && ${card}.textContent.includes('0 of 0 jobs loaded')`);
            const settled = await layout();
            assert.equal(settled.status, loaded.status, `${label}: the resting status text is unchanged after the refresh`);
            assert.equal(settled.buttonDisabled, false, `${label}: Refresh details is re-enabled when the refresh finishes`);
            stable(label, loaded, settled);
            // The empty refresh must not drift the controls away from the first load either.
            if (label === 'desktop') assert.ok(Math.abs(loaded.controls.top - firstLoaded.controls.top) <= 1, `the rerun controls drifted from ${firstLoaded.controls.top} to ${loaded.controls.top}`);
            await evaluate(`delete globalThis.__detailsGate`);
        }
    } finally {
        await evaluate(`(() => { if (globalThis.__detailsGate) { globalThis.__detailsGate.release(); delete globalThis.__detailsGate; } })()`);
        await send('Emulation.clearDeviceMetricsOverride', {}, pageSession);
        // Leave the shared rerun tests a collapsed Work card with no held request.
        await evaluate(`(() => { const node = ${card}; const button = node?.querySelector('.run-toggle'); if (button?.getAttribute('aria-expanded') === 'true') button.click(); })()`);
    }
});

test('cancel is offered only on active runs, confirms first, and clears once the run finishes', { skip: !CHROME && 'Chrome not found' }, async () => {
    const card = (title) => `[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('${title}'))`;
    const posts = `globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.endsWith('/cancel'))`;
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); document.querySelector('#search').value=''; document.querySelector('#search').dispatchEvent(new Event('input',{bubbles:true})); ${statusMenuScript('show', [])} document.querySelector('#profile-filter').value='all'; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Deploy to preview')`);
    assert.equal(await evaluate(`${card('Deploy to preview')}.querySelector('.cancel-run').disabled`), false);
    assert.equal(await evaluate(`${card('Compile app')}.querySelector('.cancel-run') === null`), true);
    await evaluate(`window.confirm=()=>false; ${card('Deploy to preview')}.querySelector('.cancel-run').click()`);
    assert.equal(await evaluate(`${posts}.length`), 0);
    await evaluate(`globalThis.__cancelMode='conflict'; window.confirm=()=>true; ${card('Deploy to preview')}.querySelector('.cancel-run').click()`);
    await waitFor(`document.querySelector('#feedback')?.textContent.includes('may have already finished') || document.body.textContent.includes('may have already finished')`);
    assert.equal(await evaluate(`${card('Deploy to preview')}.querySelector('.cancel-run').disabled`), false);
    await evaluate(`globalThis.__cancelMode='ok'; ${card('Deploy to preview')}.querySelector('.cancel-run').click()`);
    await waitFor(`${card('Deploy to preview')}.textContent.includes('Cancel requested')`);
    assert.equal(await evaluate(`${posts}.length`), 2);
    assert.equal(await evaluate(`${posts}.every(x=>x.url.endsWith('/actions/runs/2/cancel'))`), true);
    assert.equal(await evaluate(`${card('Deploy to preview')}.querySelector('.cancel-run').disabled`), true);
    await evaluate(`${card('Deploy to preview')}.querySelector('.cancel-run').click()`);
    assert.equal(await evaluate(`${posts}.length`), 2);
    await evaluate(`globalThis.__run2Done=true; document.querySelector('#refresh').click()`);
    await waitFor(`!${card('Deploy to preview')}.textContent.includes('Cancel requested') && ${card('Deploy to preview')}.querySelector('.cancel-run') === null`);
    await evaluate(`globalThis.__run2Done=false`);
});

test('aborted sent POST stays uncertain with a single request until acknowledged', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); document.querySelector('#search').value=''; document.querySelector('#search').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#profile-filter').value='all'; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true})); window.confirm=()=>true; globalThis.__rerunHang=false; globalThis.__rerunDeny=false;`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app')`);
    await evaluate(`var cardA=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')); var tA=cardA?.querySelector('.run-toggle'); if(tA?.getAttribute('aria-expanded')==='false') tA.click();`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile <script>')`);
    const before = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`);
    await evaluate(`globalThis.__rerunHang=true; window.confirm=()=>true; [...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelector('.rerun-controls button').click();`);
    await waitFor(`globalThis.__cimRequests.filter(x=>x.method==='POST').length > ${before}`);
    const during = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('may have been accepted')`);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Rerun uncertain')`), true);
    assert.equal(await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelectorAll('.rerun-controls button')[0].disabled && [...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelectorAll('.rerun-controls button')[1].disabled`), true);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`), during);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await sleep(500);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`), during);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('may have been accepted')`), true);
    await evaluate(`globalThis.__rerunHang=false; [...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelectorAll('.rerun-controls button'); [...document.querySelectorAll('.rerun-controls button')].find(b=>b.textContent.includes('I checked GitHub')).click();`);
    await waitFor(`!document.querySelector('#run-list').textContent.includes('may have been accepted')`);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`), during);
    assert.equal(await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelector('.rerun-controls button').disabled`), false);
});

test('queued rerun hidden before send leaves no request and no pending', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); window.confirm=()=>true; globalThis.__rerunHang=false; globalThis.__rerunDeny=true;`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app')`);
    await evaluate(`var cardB=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')); var tB=cardB?.querySelector('.run-toggle'); if(tB?.getAttribute('aria-expanded')==='false') tB.click();`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Re-run all jobs')`);
    await evaluate(`window.confirm=()=>true; [...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelector('.rerun-controls button').click();`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Actions: write')`);
    const afterDeny = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`);
    await evaluate(`globalThis.__rerunDeny=false; window.confirm=()=>true; var cardC=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')); cardC.querySelector('.rerun-controls button').click(); Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'}); document.dispatchEvent(new Event('visibilitychange'));`);
    await sleep(500);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`), afterDeny);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('may have been accepted')`), false);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Rerun requested')`), false);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await sleep(400);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`), afterDeny);
    assert.equal(await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelector('.rerun-controls button').disabled`), false);
});

test('replacing a PAT clears only that profile pending and allows a fresh rerun', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); document.querySelector('#search').value=''; document.querySelector('#search').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#profile-filter').value='all'; document.querySelector('#profile-filter').dispatchEvent(new Event('change',{bubbles:true})); window.confirm=()=>true; globalThis.__rerunHang=false; globalThis.__rerunDeny=false;`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app') && document.querySelector('#run-list').textContent.includes('Work-only result')`);
    await evaluate(`for (var textD of ['Compile app','Work-only result']) { var cardD=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes(textD)); var tD=cardD?.querySelector('.run-toggle'); if(tD?.getAttribute('aria-expanded')==='false') tD.click(); }`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Re-run all jobs')`);
    const postBase = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`);
    await evaluate(`window.confirm=()=>true; [...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelector('.rerun-controls button').click();`);
    await waitFor(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).textContent.includes('Rerun requested')`);
    await evaluate(`window.confirm=()=>true; [...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Work-only result')).querySelector('.rerun-controls button').click();`);
    await waitFor(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Work-only result')).textContent.includes('Rerun requested')`);
    const bothPending = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`);
    assert.equal(bothPending, postBase + 2);
    const personalId = await evaluate(`[...document.querySelector('#profile-filter').options].find(o=>o.text==='Personal').value`);
    await evaluate(`document.querySelector('#settings-open').click(); document.querySelector('#profile-select').value='${personalId}'; document.querySelector('#profile-select').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#settings-dialog').open && document.querySelector('#profile-name').value.includes('Personal')`);
    await evaluate(`document.querySelector('#token').value='e2e-rotated'; document.querySelector('#settings-form').requestSubmit()`);
    await waitFor(`globalThis.__cimRequests.some(x=>x.auth==='Bearer e2e-rotated')`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app')`);
    await evaluate(`var cardE=[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')); var tE=cardE?.querySelector('.run-toggle'); if(tE?.getAttribute('aria-expanded')==='false') tE.click();`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile <script>') || document.querySelector('#run-list').textContent.includes('2 of 2 jobs loaded') || document.querySelector('#run-list').textContent.includes('No jobs') || document.querySelector('#run-list').textContent.includes('Re-run all jobs')`);
    assert.equal(await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).textContent.includes('Rerun requested')`), false);
    assert.equal(await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelector('.rerun-controls button').disabled`), false);
    assert.equal(await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Work-only result')).textContent.includes('Rerun requested')`), true);
    const beforeFresh = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`);
    await evaluate(`window.confirm=()=>true; [...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).querySelector('.rerun-controls button').click();`);
    await waitFor(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.auth==='Bearer e2e-rotated').length > 0`);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST').length`), beforeFresh + 1);
    assert.equal(await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Compile app')).textContent.includes('Rerun requested')`), true);
    assert.equal(await evaluate(`[...document.querySelectorAll('#run-list .run-card')].find(c=>c.textContent.includes('Work-only result')).textContent.includes('Rerun requested')`), true);
});

test('new run loads schema defaults validates and pins the exact returned run', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); window.confirm=()=>true; globalThis.__dispatchHang=false; globalThis.__dispatchDenyContents=false;`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Compile app')`);
    await evaluate(`document.querySelector('#new-run').click()`);
    await waitFor(`document.querySelector('#dispatch-dialog').open`);
    await evaluate(`document.querySelector('#dispatch-profile').value=[...document.querySelector('#dispatch-profile').options].find(o=>o.text.startsWith('Personal')).value; document.querySelector('#dispatch-profile').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#dispatch-workflow').options.length >= 3`);
    assert.equal(await evaluate(`document.querySelector('#dispatch-ref').value`), 'main');
    assert.equal(await evaluate(`[...document.querySelector('#dispatch-workflow').options].some(o=>o.text.includes('cannot start'))`), true);
    await waitFor(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`);
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs [name=greeting]').value`), 'Hello');
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs [name=greeting]').tagName`), 'TEXTAREA');
    // The close button stays inside the dialog's visible rect after scrolling.
    assert.equal(await evaluate(`(()=>{const d=document.querySelector('#dispatch-dialog'); const body=d.querySelector('.dispatch-body'); const pad=document.createElement('div'); pad.style.height='2000px'; body.append(pad); body.scrollTop=1500; const c=document.querySelector('#dispatch-close').getBoundingClientRect(), r=d.getBoundingClientRect(); const ok=body.scrollTop>0 && d.scrollTop===0 && c.top>=r.top && c.bottom<=r.bottom; pad.remove(); body.scrollTop=0; return ok})()`), true);
    assert.equal(await evaluate(`document.querySelector('.dialog-notes').open`), false);
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs input[name=flag]').checked`), false);
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs input[name=count]').value`), '0');
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs select[name=env_choice]').value`), 'dev');
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs').textContent.includes('<script>')`), true);
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs script') === null`), true);
    const postBase = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`);
    await evaluate(`document.querySelector('#dispatch-inputs [name=greeting]').value=''; document.querySelector('#dispatch-form').requestSubmit()`);
    await waitFor(`document.querySelector('#dispatch-status').textContent.includes('Fix the highlighted')`);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), postBase);
    await evaluate(`document.querySelector('#dispatch-inputs [name=greeting]').value='hi'; document.querySelector('#dispatch-inputs input[name=count]').value='not-a-number'; document.querySelector('#dispatch-form').requestSubmit()`);
    await waitFor(`document.querySelector('#dispatch-status').textContent.includes('Fix the highlighted')`);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), postBase);
    await evaluate(`document.querySelector('#dispatch-inputs [name=greeting]').value='hi'+String.fromCharCode(10)+'there'; document.querySelector('#dispatch-inputs input[name=count]').value='2'; window.confirm=()=>{throw new Error('should not confirm')}; document.querySelector('#dispatch-form').requestSubmit(); document.querySelector('#dispatch-form').requestSubmit()`);
    await waitFor(`document.querySelector('#dispatch-result').textContent.includes('Open run 77')`);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), postBase + 1);
    assert.equal(await evaluate(`JSON.parse(globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).at(-1).body).inputs.greeting`), 'hi\nthere');
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).every(x=>x.auth==='Bearer e2e-rotated')`), true);
    assert.equal(await evaluate(`document.querySelector('#dispatch-result a').href`), 'https://github.com/acme/app/actions/runs/77');
    await waitFor(`document.querySelector('#run-list').textContent.includes('Dispatched CI')`);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Dispatched CI')`), true);
    const fire = (type, x, y) => `document.querySelector('#dispatch-dialog').dispatchEvent(new PointerEvent('${type}',{bubbles:true,clientX:${x},clientY:${y}}))`;
    const click = (x, y) => `document.querySelector('#dispatch-dialog').dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:${x},clientY:${y}}))`;
    const inPadding = `(()=>{const r=document.querySelector('#dispatch-dialog').getBoundingClientRect(); return [r.left+5, r.top+5]})()`;
    const [px, py] = await evaluate(inPadding);
    // Press and release in the padding: target is the dialog but inside its box.
    await evaluate(`${fire('pointerdown', px, py)}; ${click(px, py)}`);
    assert.equal(await evaluate(`document.querySelector('#dispatch-dialog').open`), true);
    // Press inside the box, release outside (drag-select): stays open.
    await evaluate(`document.querySelector('#dispatch-inputs [name=greeting]').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:${px},clientY:${py}})); ${click(2, 2)}`);
    assert.equal(await evaluate(`document.querySelector('#dispatch-dialog').open`), true);
    // Press and release on the backdrop closes it.
    await evaluate(`${fire('pointerdown', 2, 2)}; ${click(2, 2)}`);
    assert.equal(await evaluate(`document.querySelector('#dispatch-dialog').open`), false);
});

test('new run dialog grows long prompt fields while dashboard and Settings stay compact', { skip: !CHROME && 'Chrome not found' }, async () => {
    const longText = Array.from({ length: 24 }, (_, index) => `paragraph ${index} ` + 'wrapping words '.repeat(9).trim()).join('\n\n');
    const wrappedText = 'A single long paragraph without explicit line breaks that must wrap into more lines as the viewport narrows. '.repeat(3);
    const metrics = (width, height, mobile) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, pageSession);
    const greetingLines = `((field) => { const style=getComputedStyle(field); return (field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / parseFloat(style.lineHeight); })(document.querySelector('#dispatch-inputs [name=greeting]'))`;
    let startupBodyFont = null;
    try {
        await metrics(1440, 900, false);
        // Earlier mobile-emulated tests can leave Chrome's text autosizing active,
        // so Settings is compared against the dashboard's own current base size.
        startupBodyFont = await evaluate(`parseFloat(getComputedStyle(document.body).fontSize)`);
        const rowHeight = await evaluate(`document.querySelector('#run-list .run-card').getBoundingClientRect().height`);
        assert.ok(rowHeight >= 38 && rowHeight <= 46, `dashboard run rows stay compact (${rowHeight}px)`);
        await evaluate(`document.querySelector('#new-run').click()`);
        await waitFor(`document.querySelector('#dispatch-dialog').open`);
        await evaluate(`document.querySelector('#dispatch-profile').value=[...document.querySelector('#dispatch-profile').options].find(o=>o.text.startsWith('Personal')).value; document.querySelector('#dispatch-profile').dispatchEvent(new Event('change',{bubbles:true}))`);
        await waitFor(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`);
        const desktop = await evaluate(`(() => {
            const dialog = document.querySelector('#dispatch-dialog');
            const field = dialog.querySelector('[name=greeting]');
            const style = getComputedStyle(field);
            return {
                width: dialog.getBoundingClientRect().width,
                dialogFont: parseFloat(getComputedStyle(dialog).fontSize),
                inputFont: parseFloat(style.fontSize),
                labelFont: parseFloat(getComputedStyle(dialog.querySelector('.field-label')).fontSize),
                helpFont: parseFloat(getComputedStyle(dialog.querySelector('.dispatch-help')).fontSize),
                shortLines: (field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / parseFloat(style.lineHeight),
                pageOverflow: document.documentElement.scrollWidth > innerWidth + 1,
                dialogOverflow: dialog.scrollWidth > dialog.clientWidth + 1
            };
        })()`);
        assert.ok(desktop.width >= 940 && desktop.width <= 970, `desktop dialog is about 960px wide (${desktop.width})`);
        assert.equal(desktop.dialogFont, 16, 'dialog text is 16px');
        assert.equal(desktop.inputFont, 16, 'form controls are 16px');
        assert.equal(desktop.labelFont, 14, 'field labels are 14px');
        assert.equal(desktop.helpFont, 14, 'descriptions are 14px');
        assert.ok(desktop.shortLines >= 1.8 && desktop.shortLines <= 2.6, `short values stay compact (${desktop.shortLines} lines)`);
        assert.equal(desktop.pageOverflow, false, 'a wide dialog never widens the page');
        assert.equal(desktop.dialogOverflow, false, 'desktop dialog has no internal horizontal overflow');
        assert.equal(await evaluate(`(() => { const dialog=document.querySelector('#dispatch-dialog'); const body=dialog.querySelector('.dispatch-body'); const pad=document.createElement('div'); pad.style.height='2000px'; body.append(pad); body.scrollTop=1500; const close=document.querySelector('#dispatch-close').getBoundingClientRect(); const rect=dialog.getBoundingClientRect(); const ok=body.scrollTop>0 && dialog.scrollTop===0 && close.top>=rect.top-1 && close.bottom<=rect.bottom+1; pad.remove(); body.scrollTop=0; return ok; })()`), true, 'the close button stays visible after scrolling');
        const surfaces = {};
        for (const theme of ['light', 'dark']) {
            await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] }, pageSession);
            const appearance = await evaluate(`(() => { const dialog=document.querySelector('#dispatch-dialog'); return {surface:getComputedStyle(dialog).backgroundColor, inputFont:parseFloat(getComputedStyle(dialog.querySelector('[name=greeting]')).fontSize), helpFont:parseFloat(getComputedStyle(dialog.querySelector('.dispatch-help')).fontSize)}; })()`);
            assert.equal(appearance.inputFont, 16, `${theme} theme keeps 16px inputs`);
            assert.equal(appearance.helpFont, 14, `${theme} theme keeps 14px descriptions`);
            surfaces[theme] = appearance.surface;
        }
        await send('Emulation.setEmulatedMedia', { features: [] }, pageSession);
        assert.notEqual(surfaces.light, surfaces.dark, 'dialog surface follows the color scheme');
        // A long multiline default must be sized when the form renders, before any typing.
        const defaulted = await evaluate(`(async () => {
            const NL = String.fromCharCode(10);
            const text = Array.from({length: 15}, (_, index) => 'default paragraph ' + index + ' ' + 'wrapping words '.repeat(9).trim()).join(NL);
            const original = CimWorkflowSchema.parseWorkflowYaml;
            CimWorkflowSchema.parseWorkflowYaml = (yaml) => {
                const parsed = original(yaml);
                if (Array.isArray(parsed.inputs)) parsed.inputs = parsed.inputs.map((input) => (input.name === 'greeting' ? Object.assign({}, input, {default: text}) : input));
                return parsed;
            };
            document.querySelector('#dispatch-load').click();
            const until = Date.now() + 5000;
            let field = null;
            while (Date.now() < until) {
                field = document.querySelector('#dispatch-inputs [name=greeting]');
                if (field && field.value === text) break;
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
            if (!field) { CimWorkflowSchema.parseWorkflowYaml = original; return {preserved:false, lines:0}; }
            const style = getComputedStyle(field);
            const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
            const result = {preserved:Boolean(field) && field.value === text, lines:(field.clientHeight - padding)/parseFloat(style.lineHeight)};
            CimWorkflowSchema.parseWorkflowYaml = original;
            return result;
        })()`);
        assert.equal(defaulted.preserved, true, 'a long multiline default loads intact');
        assert.ok(defaulted.lines >= 9.5 && defaulted.lines <= 10.05, `a long default grows on load (${defaulted.lines} lines)`);
        const grown = await evaluate(`(() => {
            const field = document.querySelector('#dispatch-inputs [name=greeting]');
            field.value = ${JSON.stringify(longText)};
            field.dispatchEvent(new Event('input',{bubbles:true}));
            const style = getComputedStyle(field);
            const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
            return {preserved:field.value === ${JSON.stringify(longText)}, lines:(field.clientHeight - padding)/parseFloat(style.lineHeight), scrollable:field.scrollHeight > field.clientHeight + 1, maxHeight:style.maxHeight};
        })()`);
        assert.equal(grown.preserved, true, 'the long value is preserved exactly');
        assert.ok(grown.lines >= 9.5 && grown.lines <= 10.05, `long content grows to about ten lines (${grown.lines})`);
        assert.equal(grown.scrollable, true, 'a capped field scrolls internally instead of losing text');
        assert.equal(grown.maxHeight, 'none', 'no CSS maximum blocks a manual resize');
        const manual = await evaluate(`(() => {
            const field = document.querySelector('#dispatch-inputs [name=greeting]');
            field.style.height = '640px';
            const before = field.getBoundingClientRect().height;
            field.dispatchEvent(new Event('input',{bubbles:true}));
            return {before, after: field.getBoundingClientRect().height};
        })()`);
        assert.ok(manual.before > 500 && Math.abs(manual.after - manual.before) < 1, 'an unchanged value and width keep a manual resize');
        await evaluate(`(() => {
            const field = document.querySelector('#dispatch-inputs [name=greeting]');
            field.value += String.fromCharCode(10) + 'an edited line';
            field.dispatchEvent(new Event('input',{bubbles:true}));
        })()`);
        assert.ok(await evaluate(`${greetingLines} >= 9.5 && ${greetingLines} <= 10.05`), 'editing re-fits the field instead of keeping a manual height');
        const beforeReflow = await evaluate(`(() => { const field=document.querySelector('#dispatch-inputs [name=greeting]'); field.value=${JSON.stringify(wrappedText)}; field.dispatchEvent(new Event('input',{bubbles:true})); return ${greetingLines}; })()`);
        assert.ok(beforeReflow >= 1.8 && beforeReflow <= 10.05, `wrapped paragraph starts within the range (${beforeReflow})`);
        await metrics(390, 844, false);
        await waitFor(`${greetingLines} > ${beforeReflow + 0.5}`);
        const narrow = await evaluate(`(() => {
            const dialog = document.querySelector('#dispatch-dialog');
            const rect = dialog.getBoundingClientRect();
            const children = [...dialog.querySelectorAll('.dispatch-ref-row input, .dispatch-ref-row button, .dispatch-field > *')];
            return {
                width: rect.width,
                left: rect.left,
                right: rect.right,
                viewport: innerWidth,
                pageOverflow: document.documentElement.scrollWidth > innerWidth + 1,
                dialogOverflow: dialog.scrollWidth > dialog.clientWidth + 1,
                inside: children.every((node) => { const box = node.getBoundingClientRect(); return box.width === 0 || (box.left >= rect.left - 1 && box.right <= rect.right + 1); }),
                offenders: children.filter((node) => { const box = node.getBoundingClientRect(); return box.width > 0 && (box.left < rect.left - 1 || box.right > rect.right + 1); }).map((node) => node.tagName + '#' + (node.id || node.name) + ' ' + Math.round(node.getBoundingClientRect().left) + '..' + Math.round(node.getBoundingClientRect().right) + ' vs ' + Math.round(rect.left) + '..' + Math.round(rect.right))
            };
        })()`);
        assert.ok(narrow.width >= 300 && narrow.width <= narrow.viewport - 20, `narrow dialog fits the viewport (${narrow.width} of ${narrow.viewport})`);
        assert.ok(narrow.left >= 4 && narrow.right <= narrow.viewport - 4, `narrow dialog keeps a margin (${narrow.left}..${narrow.right})`);
        assert.equal(narrow.pageOverflow, false, 'the dialog never widens a narrow page');
        assert.equal(narrow.dialogOverflow, false, 'narrow dialog controls wrap instead of scrolling sideways');
        assert.equal(narrow.inside, true, `narrow ref row and controls stay inside the dialog (${JSON.stringify(narrow.offenders)})`);
        assert.ok(await evaluate(`${greetingLines} >= ${beforeReflow + 0.5} && ${greetingLines} <= 10.05`), 'narrow reflow keeps the grown height within the ten-line bound');
    } finally {
        await evaluate(`if(document.querySelector('#dispatch-dialog').open) document.querySelector('#dispatch-close').click(); if(document.querySelector('#settings-dialog').open) document.querySelector('#settings-close').click()`);
        await send('Emulation.setEmulatedMedia', { features: [] }, pageSession);
        await send('Emulation.clearDeviceMetricsOverride', {}, pageSession);
    }
    await metrics(1440, 900, false);
    try {
        await evaluate(`document.querySelector('#settings-open').click()`);
        await waitFor(`document.querySelector('#settings-dialog').open`);
        const settings = await evaluate(`(() => { const dialog=document.querySelector('#settings-dialog'); return {width:dialog.getBoundingClientRect().width, label:parseFloat(getComputedStyle(dialog.querySelector('.field-label')).fontSize), textarea:parseFloat(getComputedStyle(dialog.querySelector('#repositories')).fontSize), body:parseFloat(getComputedStyle(document.body).fontSize)}; })()`);
        assert.ok(settings.width >= 670 && settings.width <= 690, `Settings keeps its 680px dialog (${settings.width})`);
        assert.equal(settings.label, 12, `Settings labels keep their size (${JSON.stringify(settings)})`);
        assert.equal(settings.textarea, startupBodyFont, `Settings text inherits the dashboard default size (${JSON.stringify({ settings, startupBodyFont })})`);
    } finally {
        await evaluate(`if(document.querySelector('#settings-dialog').open) document.querySelector('#settings-close').click()`);
        await send('Emulation.clearDeviceMetricsOverride', {}, pageSession);
    }
    const finalRow = await evaluate(`document.querySelector('#run-list .run-card').getBoundingClientRect().height`);
    assert.ok(finalRow >= 38 && finalRow <= 46, `dashboard rows stay compact after the dialog (${finalRow}px)`);
});

test('Start workflow stays still across repeated requests, scrolling and wrapped uncertainty', {skip: !CHROME && 'Chrome not found'}, async () => {
    const rect = () => evaluate(`(() => { const r=document.querySelector('#dispatch-start').getBoundingClientRect(), box=document.querySelector('#dispatch-dialog').getBoundingClientRect(); return {x:r.x,y:r.y,width:r.width,height:r.height,inside:r.top>=box.top && r.bottom<=box.bottom && r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight}; })()`);
    const stable = async (before,label) => {
        const after=await rect();
        assert.equal(after.inside,true,`${label}: submit is visible`);
        for(const key of ['x','y','width','height']) assert.ok(Math.abs(after[key]-before[key])<=1,`${label}: ${key} moved (${before[key]} -> ${after[key]})`);
        // The status, result link and acknowledge button live in the strip above Start.
        const strip = await evaluate(`(() => { const d=document.querySelector('#dispatch-dialog'), s=d.querySelector('.dispatch-strip'), box=d.getBoundingClientRect(), r=s.getBoundingClientRect(); const pieces=[...s.querySelectorAll('#dispatch-status:not([hidden]), .dispatch-result a, .dispatch-result button')].map((n)=>n.getBoundingClientRect()); return {overflowX:s.scrollWidth>s.clientWidth+1, inside:r.left>=box.left-1 && r.right<=box.right+1 && r.bottom<=box.bottom+1, pieces:pieces.every((p)=>p.width>0 && p.left>=box.left-1 && p.right<=box.right+1)}; })()`);
        assert.equal(strip.overflowX,false,`${label}: the status strip does not overflow sideways`);
        assert.equal(strip.inside,true,`${label}: the status strip stays inside the dialog`);
        assert.equal(strip.pieces,true,`${label}: status, link and acknowledge stay inside the dialog`);
    };
    try {
        for(const [width,height,noInputs] of [[1440,900,false],[390,844,false],[667,375,true],[320,568,true]]) {
            await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false},pageSession);
            await evaluate(`globalThis.__dispatchHang=false; document.querySelector('#new-run').click()`);
            await waitFor(`!document.querySelector('#dispatch-start').disabled`);
            if(noInputs) {
                await evaluate(`globalThis.__schemaBeforeLayout=CimWorkflowSchema.parseWorkflowYaml; CimWorkflowSchema.parseWorkflowYaml=()=>({dispatchable:true,inputs:[]}); document.querySelector('#dispatch-load').click()`);
                await waitFor(`!document.querySelector('#dispatch-start').disabled && !document.querySelector('#dispatch-inputs [name]')`);
                await evaluate(`CimWorkflowSchema.parseWorkflowYaml=globalThis.__schemaBeforeLayout; delete globalThis.__schemaBeforeLayout`);
            } else await evaluate(`(() => { const field=document.querySelector('#dispatch-inputs [name=greeting]'); field.value='long prompt '.repeat(200); field.dispatchEvent(new Event('input',{bubbles:true})); })()`);
            const before=await rect();
            await evaluate(`(() => { const body=document.querySelector('#dispatch-dialog .dispatch-body'), field=document.querySelector('#dispatch-inputs textarea'); if(field) field.style.height='640px'; body.scrollTop=body.scrollHeight; })()`);
            await stable(before,`${width}px scrolling/resizing`);
            for(let attempt=0;attempt<2;attempt++) {
                await evaluate(`globalThis.__dispatchGate=true`);
                await clickNode(`document.querySelector('#dispatch-start')`);
                await waitFor(`typeof globalThis.__releaseDispatch==='function'`);
                await stable(before,`${width}px request ${attempt} pending`);
                assert.equal(await evaluate(`document.querySelector('#dispatch-start').disabled`),true,'pending submit is disabled');
                await evaluate(`globalThis.__releaseDispatch()`);
                await waitFor(`!document.querySelector('#dispatch-start').disabled && document.querySelector('#dispatch-result a')`);
                await stable(before,`${width}px request ${attempt} accepted`);
            }
            await evaluate(`globalThis.__dispatchGate=false; globalThis.__dispatchAmbiguous=true`);
            await clickNode(`document.querySelector('#dispatch-start')`);
            await waitFor(`document.querySelector('#dispatch-result button')`);
            await evaluate(`document.querySelector('#dispatch-status').textContent+=' long-feedback-without-spaces'.repeat(60); document.querySelector('#dispatch-result button').scrollIntoView({block:'end'})`);
            await stable(before,`${width}px wrapped uncertainty`);
            assert.equal(await evaluate(`(() => { const strip=document.querySelector('#dispatch-dialog .dispatch-strip'), ack=strip.querySelector('.dispatch-result button').getBoundingClientRect(), r=strip.getBoundingClientRect(); return ack.top>=r.top-1 && ack.bottom<=r.bottom+1 && strip.scrollWidth<=strip.clientWidth+1; })()`),true,'uncertainty acknowledgement remains reachable in the strip without horizontal overflow');
            await evaluate(`document.querySelector('#dispatch-result button').click(); document.querySelector('#dispatch-dialog .dispatch-body').scrollTop=0; globalThis.__dispatchAmbiguous=false`);
            await stable(before,`${width}px acknowledgement`);
            await evaluate(`document.querySelector('#dispatch-close').click()`);
        }
    } finally {
        await evaluate(`globalThis.__dispatchGate=false; globalThis.__dispatchAmbiguous=false; if(document.querySelector('#dispatch-dialog').open) document.querySelector('#dispatch-close').click()`);
        await send('Emulation.clearDeviceMetricsOverride',{},pageSession);
    }
});

test('stale workflow loads never restore and non-dispatchable workflows cannot start', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); window.confirm=()=>true; document.querySelector('#new-run').click()`);
    await waitFor(`document.querySelector('#dispatch-dialog').open`);
    await evaluate(`document.querySelector('#dispatch-profile').value=[...document.querySelector('#dispatch-profile').options].find(o=>o.text.startsWith('Personal')).value; document.querySelector('#dispatch-profile').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#dispatch-workflow').options.length >= 3`);
    await evaluate(`document.querySelector('#dispatch-ref').value='slow-branch'; document.querySelector('#dispatch-load').click()`);
    await evaluate(`document.querySelector('#dispatch-workflow').value=[...document.querySelector('#dispatch-workflow').options].find(o=>o.text.startsWith('Other')).value; document.querySelector('#dispatch-workflow').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#dispatch-status').textContent.includes('does not run manually')`);
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs').children.length`), 0);
    assert.equal(await evaluate(`document.querySelector('#dispatch-start').disabled`), true);
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`), false);
    await evaluate(`document.querySelector('#dispatch-close').click()`);
});

test('uncertain dispatch gates retry until acknowledged and unrelated profiles stay usable', { skip: !CHROME && 'Chrome not found' }, async () => {
    const workBefore = await countAuth('Bearer work-pat');
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); window.confirm=()=>true; globalThis.__dispatchHang=true; document.querySelector('#new-run').click()`);
    await waitFor(`document.querySelector('#dispatch-dialog').open`);
    await evaluate(`document.querySelector('#dispatch-profile').value=[...document.querySelector('#dispatch-profile').options].find(o=>o.text.startsWith('Personal')).value; document.querySelector('#dispatch-profile').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`);
    const before = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`);
    await evaluate(`window.confirm=()=>true; document.querySelector('#dispatch-form').requestSubmit()`);
    await waitFor(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length > ${before}`);
    const during = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await waitFor(`document.querySelector('#dispatch-status').textContent.includes('may have been accepted')`);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), during);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await sleep(400);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), during);
    await evaluate(`globalThis.__dispatchHang=false; document.querySelector('#dispatch-form').requestSubmit()`);
    await sleep(300);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), during);
    await evaluate(`[...document.querySelectorAll('#dispatch-result button')].find(b=>b.textContent.includes('I checked GitHub')).click()`);
    await waitFor(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`);
    await evaluate(`window.confirm=()=>true; document.querySelector('#dispatch-form').requestSubmit()`);
    await waitFor(`document.querySelector('#dispatch-result').textContent.includes('Open run 77')`);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), during + 1);
    await evaluate(`document.querySelector('#dispatch-close').click()`);
    // The Work profile keeps polling while Personal's dispatch gate is held.
    await evaluate(`document.querySelector('#refresh').click()`);
    await waitFor(`globalThis.__cimRequests.filter(x=>x.auth==='Bearer work-pat').length > ${workBefore}`);
});

test('uncertain dispatch survives dialog close and reopen with ack gate', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); window.confirm=()=>true; globalThis.__dispatchHang=true; globalThis.__dispatchFlaky=false; document.querySelector('#new-run').click()`);
    await waitFor(`document.querySelector('#dispatch-dialog').open`);
    await evaluate(`document.querySelector('#dispatch-profile').value=[...document.querySelector('#dispatch-profile').options].find(o=>o.text.startsWith('Personal')).value; document.querySelector('#dispatch-profile').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`);
    const before = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`);
    await evaluate(`window.confirm=()=>true; document.querySelector('#dispatch-form').requestSubmit()`);
    await waitFor(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length > ${before}`);
    const during = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await waitFor(`document.querySelector('#dispatch-status').textContent.includes('may have been accepted')`);
    await evaluate(`document.querySelector('#dispatch-close').click()`);
    await waitFor(`!document.querySelector('#dispatch-dialog').open`);
    await evaluate(`globalThis.__dispatchHang=false; Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); document.querySelector('#new-run').click()`);
    await waitFor(`document.querySelector('#dispatch-dialog').open`);
    await waitFor(`document.querySelector('#dispatch-workflow').options.length >= 3`);
    await evaluate(`document.querySelector('#dispatch-load').click()`);
    await waitFor(`document.querySelector('#dispatch-status').textContent.includes('may have been accepted')`);
    assert.equal(await evaluate(`[...document.querySelectorAll('#dispatch-result button')].some(b=>b.textContent.includes('I checked GitHub'))`), true);
    assert.equal(await evaluate(`document.querySelector('#dispatch-start').disabled`), true);
    await evaluate(`window.confirm=()=>true; document.querySelector('#dispatch-form').requestSubmit()`);
    await sleep(300);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), during);
    await evaluate(`[...document.querySelectorAll('#dispatch-result button')].find(b=>b.textContent.includes('I checked GitHub')).click()`);
    await waitFor(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`);
    await evaluate(`window.confirm=()=>true; document.querySelector('#dispatch-form').requestSubmit()`);
    await waitFor(`document.querySelector('#dispatch-result').textContent.includes('Open run 77')`);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), during + 1);
    await evaluate(`document.querySelector('#dispatch-close').click()`);
});

test('dialog close and immediate reopen keeps loading alive', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); window.confirm=()=>true; globalThis.__dispatchHang=false; globalThis.__dispatchFlaky=false; document.querySelector('#new-run').click()`);
    await waitFor(`document.querySelector('#dispatch-dialog').open`);
    await evaluate(`document.querySelector('#dispatch-profile').value=[...document.querySelector('#dispatch-profile').options].find(o=>o.text.startsWith('Personal')).value; document.querySelector('#dispatch-profile').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#dispatch-workflow').options.length >= 3`);
    await evaluate(`document.querySelector('#dispatch-close').click(); document.querySelector('#new-run').click();`);
    await waitFor(`document.querySelector('#dispatch-dialog').open`);
    await waitFor(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`);
    assert.equal(await evaluate(`document.querySelector('#dispatch-start').disabled`), false);
    assert.equal(runtimeErrors.length, 0);
    await evaluate(`document.querySelector('#dispatch-close').click()`);
});

test('fresh pin 404 stays transient queued without suspending the repository', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); window.confirm=()=>true; globalThis.__dispatchHang=false; globalThis.__dispatchRunId=79; globalThis.__dispatchFlaky=true; globalThis.__dispatchFlakyUsed=false; document.querySelector('#new-run').click()`);
    await waitFor(`document.querySelector('#dispatch-dialog').open`);
    await evaluate(`document.querySelector('#dispatch-profile').value=[...document.querySelector('#dispatch-profile').options].find(o=>o.text.startsWith('Personal')).value; document.querySelector('#dispatch-profile').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#dispatch-workflow').options.length >= 3`);
    await evaluate(`document.querySelector('#dispatch-load').click()`);
    await waitFor(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`);
    await evaluate(`window.confirm=()=>true; document.querySelector('#dispatch-form').requestSubmit()`);
    await waitFor(`document.querySelector('#dispatch-result').textContent.includes('Open run 79')`);
    await waitFor(`document.querySelector('#run-list').textContent.includes('Dispatched CI')`, 10000);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Compile app')`), true);
    await sleep(1200);
    assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Dispatched CI')`), true);
    assert.equal(await evaluate(`globalThis.__dispatchFlakyUsed`), true);
    assert.equal(await evaluate(`globalThis.__cimRequests.some(x=>x.url.endsWith('/actions/runs/79') && x.method==='GET')`), true);
    await evaluate(`globalThis.__dispatchFlaky=false; globalThis.__dispatchRunId=77; document.querySelector('#dispatch-close').click()`);
});

test('storage repo removal during schema load never restores stale dispatch data', { skip: !CHROME && 'Chrome not found' }, async () => {
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'}); document.dispatchEvent(new Event('visibilitychange')); window.confirm=()=>true; globalThis.__dispatchHang=false; globalThis.__dispatchFlaky=false; document.querySelector('#new-run').click()`);
    await waitFor(`document.querySelector('#dispatch-dialog').open`);
    await evaluate(`document.querySelector('#dispatch-profile').value=[...document.querySelector('#dispatch-profile').options].find(o=>o.text.startsWith('Personal')).value; document.querySelector('#dispatch-profile').dispatchEvent(new Event('change',{bubbles:true}))`);
    await waitFor(`document.querySelector('#dispatch-workflow').options.length >= 3`);
    const postBase = await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`);
    await evaluate(`document.querySelector('#dispatch-ref').value='slow-branch'; document.querySelector('#dispatch-load').click()`);
    await evaluate(`(async () => { const id=[...document.querySelector('#dispatch-profile').options].find(o=>o.text.startsWith('Personal')).value; const key='cimProfile:'+id; const stored=(await chrome.storage.local.get(key))[key]; await chrome.storage.local.set({[key]:{...stored,repos:['acme/forbidden']}}); })()`);
    await sleep(1200);
    assert.equal(await evaluate(`globalThis.__cimRequests.filter(x=>x.method==='POST' && x.url.includes('/dispatches')).length`), postBase);
    assert.equal(await evaluate(`document.querySelector('#dispatch-inputs').children.length`), 0);
    assert.equal(await evaluate(`document.querySelector('#dispatch-start').disabled`), true);
    assert.equal(await evaluate(`[...document.querySelector('#dispatch-profile').options].some(o=>o.text.startsWith('Work'))`), true);
    await evaluate(`document.querySelector('#dispatch-close').click()`);
});

// Added cases below. Each owns its profiles, fixture repositories and run IDs, and removes them again.
// The last test removes the profiles every earlier test left behind, so it must stay last.
async function openSettingsFor(name) {
    await evaluate(`document.querySelector('#settings-open').click(); var select = document.querySelector('#profile-select'); select.value = [...select.options].find((o) => o.text.startsWith(${JSON.stringify(name + ' ·')})).value; select.dispatchEvent(new Event('change', {bubbles: true}))`);
    await waitFor(`document.querySelector('#settings-dialog').open && document.querySelector('#profile-name').value === ${JSON.stringify(name)}`);
}
const rowFor = (title) => `[...document.querySelectorAll('#run-list .run-card')].find((card) => card.textContent.includes(${JSON.stringify(title)}))`;
const expandRow = (title) => evaluate(`${rowFor(title)}.querySelector('.run-toggle').click()`);
const dismissNotices = () => evaluate(`document.querySelectorAll('#notices .notice button').forEach((button) => button.click())`);
// Refresh shows Refreshing… at once; the next Refresh label means the cycle has finished.
async function pressRefresh() {
    await evaluate(`document.querySelector('#refresh').click()`);
    await waitFor(`document.querySelector('#refresh').textContent === 'Refresh'`);
}
const repoErrorLine = (prefix) => evaluate(`([...document.querySelectorAll('#repo-errors > div')].map((node) => node.textContent).find((text) => text.startsWith(${JSON.stringify(prefix)})) || '')`);
const rowsLoaded = (...titles) => `[${titles.map((title) => `Boolean(${rowFor(title)})`).join(', ')}].every(Boolean)`;

test('load older runs works for a repository written with capitals in Settings', { skip: !CHROME && 'Chrome not found' }, async () => {
    await setFixture('Acme/Caps', { id: 9001, runs: { 8001: fixtureRun(8001, 'Acme/Caps', { display_title: 'Caps newest' }), 8002: fixtureRun(8002, 'Acme/Caps', { display_title: 'Caps older page' }) }, pages: { 1: [8001], 2: [8002] } });
    try {
        await resetView();
        await addProfile('Caps', 'Acme/Caps', 'fx-caps');
        await pick('#profile-filter', 'Caps');
        await waitFor(`document.querySelector('#run-list').textContent.includes('Caps newest')`);
        await evaluate(`document.querySelector('#older').click()`);
        await waitFor(`document.querySelector('#run-list').textContent.includes('Caps older page')`);
        await waitFor(`document.querySelector('#older').disabled`);
        assert.equal(await evaluate(`globalThis.__cimRequests.some((x) => x.url.startsWith('https://api.github.com/repos/Acme/Caps/actions/runs') && x.url.includes('page=2'))`), true, 'the older page request keeps the spelling from Settings');
        assert.deepEqual(await evaluate(`[...document.querySelectorAll('#run-list .run-repo')].map((node) => node.textContent)`), ['Acme/Caps', 'Acme/Caps']);
        assert.deepEqual(await evaluate(`[...document.querySelectorAll('#repo-filter option')].map((o) => o.text).filter((text) => text.toLowerCase() === 'acme/caps')`), ['Acme/Caps']);
    } finally {
        await resetView();
        await removeProfile('Caps');
        await clearFixture('Acme/Caps');
    }
});

test('an expanded active run that completes shows its final jobs after the next poll', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/live';
    await setFixture(repo, { id: 9002, runs: { 8101: fixtureRun(8101, repo, { display_title: 'Live build', status: 'in_progress', conclusion: null }) }, pages: { 1: [8101] }, jobs: { 8101: [{ id: 8201, name: 'Live job', status: 'in_progress', conclusion: null, steps: [] }] } });
    try {
        await resetView();
        await addProfile('Live', repo, 'fx-live');
        await waitFor(`Boolean(${rowFor('Live build')})`);
        await expandRow('Live build');
        await waitFor(`${rowFor('Live build')}.querySelector('.job-status')?.textContent === 'in_progress'`);
        await patchFixture(repo, `fixture.runs[8101].status = 'completed'; fixture.runs[8101].conclusion = 'success'; fixture.jobs[8101][0].status = 'completed'; fixture.jobs[8101][0].conclusion = 'success';`);
        // A visible-again poll is not a forced refresh, so only the regular poll can reveal the completion.
        await hideDashboard();
        await visibleAgain();
        await waitFor(`${rowFor('Live build')}.querySelector('.job-status')?.textContent === 'success' && ${rowFor('Live build')}.textContent.includes('Success')`);
    } finally {
        await removeProfile('Live');
        await clearFixture(repo);
    }
});

test('an active run missing from the latest list is fetched by ID, and a 404 removes it without pausing the repository', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/dropped';
    await setFixture(repo, { id: 9003, runs: { 8301: fixtureRun(8301, repo, { display_title: 'Dropped active', status: 'in_progress', conclusion: null }), 8302: fixtureRun(8302, repo, { display_title: 'Vanished active', status: 'in_progress', conclusion: null }) }, pages: { 1: [8301, 8302] } });
    try {
        await resetView();
        await addProfile('Dropped', repo, 'fx-dropped');
        await waitFor(rowsLoaded('Dropped active', 'Vanished active'));
        await patchFixture(repo, `fixture.pages[1] = []; fixture.runs[8301].status = 'completed'; fixture.runs[8301].conclusion = 'success'; delete fixture.runs[8302];`);
        await pressRefresh();
        await waitFor(`${rowFor('Dropped active')}.textContent.includes('Success') && !document.querySelector('#run-list').textContent.includes('Vanished active')`);
        assert.equal(await evaluate(`document.querySelector('#repo-errors').textContent.includes('Dropped')`), false, 'a 404 by ID does not pause the repository');
        await patchFixture(repo, `fixture.pages[1] = [8303]; fixture.runs[8303] = ${JSON.stringify(fixtureRun(8303, repo, { display_title: 'After drop' }))};`);
        await pressRefresh();
        await waitFor(`document.querySelector('#run-list').textContent.includes('After drop')`);
    } finally {
        await removeProfile('Dropped');
        await clearFixture(repo);
    }
});

test('a repository paused after 404 says how to resume and polls again after a successful Test access', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/paused';
    await setFixture(repo, { id: 9004, status: 404, runs: { 8401: fixtureRun(8401, repo, { display_title: 'Paused run' }) }, pages: { 1: [8401] } });
    try {
        await resetView();
        await addProfile('Paused', repo, 'fx-paused');
        await waitFor(`[...document.querySelectorAll('#repo-errors > div')].some((node) => node.textContent.startsWith('Paused · acme/paused') && node.textContent.includes('Paused; press Refresh to retry.'))`);
        const whilePaused = await countUrl('/repos/acme/paused/actions/runs');
        await sleep(300);
        assert.equal(await countUrl('/repos/acme/paused/actions/runs'), whilePaused, 'a paused repository is not polled');
        await patchFixture(repo, `delete fixture.status`);
        await openSettingsFor('Paused');
        await evaluate(`document.querySelector('#test-access').click()`);
        await waitFor(`document.querySelector('#settings-message').textContent.includes('access confirmed')`);
        await evaluate(`document.querySelector('#settings-close').click()`);
        await waitFor(`Boolean(${rowFor('Paused run')})`);
        assert.equal(await countUrl('/repos/acme/paused/actions/runs') > whilePaused, true, 'a successful Test access polls the repository again');
        assert.equal(await repoErrorLine('Paused · acme/paused'), '', 'a successful test clears the pause line');
    } finally {
        await removeProfile('Paused');
        await clearFixture(repo);
    }
});

test('expanding a run whose token expired or is rate limited says why, not that no jobs were returned', { skip: !CHROME && 'Chrome not found' }, async () => {
    const expired = 'acme/stale', limited = 'acme/throttled';
    await setFixture(expired, { id: 9005, runs: { 8501: fixtureRun(8501, expired, { display_title: 'Stale run' }) }, pages: { 1: [8501] } });
    await setFixture(limited, { id: 9006, runs: { 8502: fixtureRun(8502, limited, { display_title: 'Throttled run' }) }, pages: { 1: [8502] } });
    try {
        await resetView();
        await addProfile('Stale', expired, 'fx-stale');
        await addProfile('Throttled', limited, 'fx-throttled');
        await waitFor(rowsLoaded('Stale run', 'Throttled run'));
        await patchFixture(expired, `fixture.status = 401; fixture.message = 'Bad credentials';`);
        await patchFixture(limited, `fixture.status = 429; fixture.retryAfter = 600;`);
        await pressRefresh();
        await waitFor(`document.querySelector('#repo-errors').textContent.includes('invalid or expired') && document.querySelector('#repo-errors').textContent.includes('rate limit')`);
        await expandRow('Stale run');
        await expandRow('Throttled run');
        await waitFor(`${rowFor('Stale run')}.querySelector('.detail-error')?.textContent.includes('invalid or expired')`);
        await waitFor(`${rowFor('Throttled run')}.querySelector('.detail-error')?.textContent.includes('rate limit')`);
        assert.equal(await evaluate(`${rowFor('Stale run')}.textContent.includes('No jobs were returned')`), false);
        assert.equal(await evaluate(`${rowFor('Throttled run')}.textContent.includes('No jobs were returned')`), false);
    } finally {
        await removeProfile('Stale');
        await removeProfile('Throttled');
        await clearFixture(expired);
        await clearFixture(limited);
    }
});

test('a rate-limited profile stops requesting until its resume time while the other profile keeps polling', { skip: !CHROME && 'Chrome not found' }, async () => {
    const limited = 'acme/ratea', healthy = 'acme/rateb';
    await setFixture(limited, { id: 9007, runs: { 8601: fixtureRun(8601, limited, { display_title: 'Limited run' }) }, pages: { 1: [8601] } });
    await setFixture(healthy, { id: 9008, runs: { 8602: fixtureRun(8602, healthy, { display_title: 'Healthy run' }) }, pages: { 1: [8602] } });
    try {
        await resetView();
        await addProfile('RateA', limited, 'fx-ratea');
        await addProfile('RateB', healthy, 'fx-rateb');
        await waitFor(rowsLoaded('Limited run', 'Healthy run'));
        await patchFixture(limited, `fixture.status = 429; fixture.retryAfter = 600;`);
        await pressRefresh();
        await waitFor(`document.querySelector('#repo-errors').textContent.includes('acme/ratea') && document.querySelector('#repo-errors').textContent.includes('refresh resumes at')`);
        const limitedAfterFirst = await countAuth('Bearer fx-ratea');
        const healthyBefore = await countAuth('Bearer fx-rateb');
        await pressRefresh();
        await pressRefresh();
        assert.equal(await countAuth('Bearer fx-rateb') > healthyBefore, true, 'the healthy profile keeps polling');
        assert.equal(await countAuth('Bearer fx-ratea'), limitedAfterFirst, 'the rate-limited profile sends nothing until it resumes');
    } finally {
        await removeProfile('RateA');
        await removeProfile('RateB');
        await clearFixture(limited);
        await clearFixture(healthy);
    }
});

test('rows of one profile appear while another profile is still waiting for a slow repository', { skip: !CHROME && 'Chrome not found' }, async () => {
    const slow = 'acme/slowone', fast = 'acme/fastone';
    await setFixture(slow, { id: 9009, runs: { 8701: fixtureRun(8701, slow, { display_title: 'Slow repo run' }) }, pages: { 1: [8701] } });
    await setFixture(fast, { id: 9010, runs: { 8702: fixtureRun(8702, fast, { display_title: 'Fast repo run' }) }, pages: { 1: [8702] } });
    try {
        await resetView();
        await addProfile('SlowOne', slow, 'fx-slowone');
        await addProfile('FastOne', fast, 'fx-fastone');
        await waitFor(rowsLoaded('Slow repo run', 'Fast repo run'));
        await patchFixture(slow, `fixture.delayMs = 2500; fixture.started = 0; fixture.answered = 0;`);
        await patchFixture(fast, `fixture.runs[8703] = ${JSON.stringify(fixtureRun(8703, fast, { display_title: 'Fresh fast run' }))}; fixture.pages[1] = [8702, 8703];`);
        await evaluate(`document.querySelector('#refresh').click()`);
        await waitFor(`Boolean(${rowFor('Fresh fast run')})`);
        assert.equal(await evaluate(`globalThis.__repos['acme/slowone'].started > 0 && globalThis.__repos['acme/slowone'].answered === 0`), true, 'the fast profile showed rows while the slow repository had not answered');
        await waitFor(`Boolean(${rowFor('Slow repo run')}) && document.querySelector('#refresh').textContent === 'Refresh'`);
    } finally {
        await removeProfile('SlowOne');
        await removeProfile('FastOne');
        await clearFixture(slow);
        await clearFixture(fast);
    }
});

test('an unchanged refresh keeps the card node, the text selection and the summary, error and filter DOM untouched', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/steady';
    await setFixture(repo, { id: 9011, runs: { 8801: fixtureRun(8801, repo, { display_title: 'Steady run' }) }, pages: { 1: [8801] }, jobs: { 8801: [{ id: 8901, name: 'Steady job', status: 'completed', conclusion: 'success', steps: [] }] } });
    try {
        await resetView();
        await addProfile('Steady', repo, 'fx-steady');
        await waitFor(`Boolean(${rowFor('Steady run')})`);
        await expandRow('Steady run');
        await waitFor(`${rowFor('Steady run')}.textContent.includes('Steady job')`);
        await evaluate(`(() => { window.__steadyCard = ${rowFor('Steady run')}; const range = document.createRange(); range.selectNodeContents(window.__steadyCard.querySelector('.detail-meta')); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); })()`);
        await evaluate(`globalThis.__churn = []; globalThis.__observers = ['summary', 'repo-errors', 'repo-filter'].map((id) => { const observer = new MutationObserver((records) => globalThis.__churn.push(...records.map((record) => id + ':' + record.type))); observer.observe(document.getElementById(id), { childList: true, subtree: true, characterData: true, attributes: true }); return observer; })`);
        await pressRefresh();
        assert.equal(await evaluate(`${rowFor('Steady run')} === window.__steadyCard`), true, 'an unchanged refresh keeps the same card node');
        assert.equal(await evaluate(`getSelection().toString().length > 0 && window.__steadyCard.contains(getSelection().anchorNode)`), true, 'the text selection in the expanded card survives a refresh');
        const churn = await evaluate(`(() => { const pending = globalThis.__observers.flatMap((observer) => observer.takeRecords()).length; globalThis.__observers.forEach((observer) => observer.disconnect()); return globalThis.__churn.concat(pending ? ['pending'] : []); })()`);
        assert.deepEqual(churn, [], 'nothing changed in #summary, #repo-errors or the repository filter');
    } finally {
        await evaluate(`getSelection().removeAllRanges(); delete window.__steadyCard; delete globalThis.__churn; delete globalThis.__observers`);
        await removeProfile('Steady');
        await clearFixture(repo);
    }
});

test('a refused cancel stays in the notices through refreshes, stays visible when scrolled and goes away on Dismiss', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/cancelrefused';
    await setFixture(repo, { id: 9012, runs: { 8951: fixtureRun(8951, repo, { display_title: 'Refused cancel', status: 'in_progress', conclusion: null }) }, pages: { 1: [8951] } });
    const notice = 'GitHub could not cancel this run';
    try {
        await resetView();
        await addProfile('Refused', repo, 'fx-refused');
        await waitFor(`Boolean(${rowFor('Refused cancel')})`);
        await evaluate(`globalThis.__cancelMode = 'conflict'; window.confirm = () => true; ${rowFor('Refused cancel')}.querySelector('.cancel-run').click()`);
        await waitFor(`document.querySelector('#notices').textContent.includes(${JSON.stringify(notice)})`);
        await pressRefresh();
        await pressRefresh();
        assert.equal(await evaluate(`document.querySelector('#notices').textContent.includes(${JSON.stringify(notice)})`), true, 'the notice survives two refreshes');
        await evaluate(`document.querySelector('main').style.minHeight = '3000px'; window.scrollTo(0, 1500)`);
        await waitFor(`window.scrollY > 0`);
        assert.equal(await evaluate(`(() => { const r = document.querySelector('#notices .notice').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`), true, 'the notice is visible while the page is scrolled down');
        await evaluate(`document.querySelector('main').style.minHeight = ''; window.scrollTo(0, 0)`);
        await evaluate(`window.confirm = () => true; ${rowFor('Refused cancel')}.querySelector('.cancel-run').click()`);
        await waitFor(`document.querySelector('#notices').textContent.includes(${JSON.stringify(notice)})`);
        assert.equal(await evaluate(`document.querySelectorAll('#notices .notice').length`), 1, 'cancelling again replaces the notice');
        await evaluate(`document.querySelector('#notices .notice button').click()`);
        assert.equal(await evaluate(`document.querySelectorAll('#notices .notice').length`), 0, 'Dismiss removes the notice');
        assert.equal(await evaluate(`document.activeElement !== document.body && document.activeElement.tagName === 'BUTTON'`), true, 'Dismiss moves focus to a control');
    } finally {
        await evaluate(`globalThis.__cancelMode = 'ok'; window.scrollTo(0, 0); document.querySelector('main').style.minHeight = ''`);
        await dismissNotices();
        await removeProfile('Refused');
        await clearFixture(repo);
    }
});

test('a profile without a token shows token needed with a way to Settings while other profiles keep polling', { skip: !CHROME && 'Chrome not found' }, async () => {
    await setFixture('acme/needa', { id: 9013, runs: { 9001: fixtureRun(9001, 'acme/needa', { display_title: 'Need A run' }) }, pages: { 1: [9001] } });
    await setFixture('acme/needb', { id: 9014, runs: { 9002: fixtureRun(9002, 'acme/needb', { display_title: 'Need B run' }) }, pages: { 1: [9002] } });
    try {
        await resetView();
        await addProfile('NeedA', 'acme/needa', 'fx-needa');
        await addProfile('NeedB', 'acme/needb', 'fx-needb');
        await waitFor(rowsLoaded('Need A run', 'Need B run'));
        await openSettingsFor('NeedA');
        await evaluate(`window.confirm = () => true; document.querySelector('#forget-token').click()`);
        await waitFor(`document.querySelector('#token-needed').textContent.includes('NeedA: token needed')`);
        await evaluate(`document.querySelector('#settings-close').click()`);
        const healthyBefore = await countAuth('Bearer fx-needb');
        await pressRefresh();
        assert.equal(await countAuth('Bearer fx-needb') > healthyBefore, true, 'the other profile keeps polling');
        await evaluate(`[...document.querySelectorAll('#token-needed button')].find((button) => button.textContent === 'Open Settings').click()`);
        await waitFor(`document.querySelector('#settings-dialog').open && document.activeElement?.id === 'token'`);
        assert.equal(await evaluate(`document.querySelector('#profile-name').value`), 'NeedA', 'Open Settings opens that profile');
        await evaluate(`document.querySelector('#settings-close').click()`);
    } finally {
        await removeProfile('NeedA');
        await removeProfile('NeedB');
        await clearFixture('acme/needa');
        await clearFixture('acme/needb');
    }
});

test('a denied rerun shows its error in the rerun controls until the next rerun starts', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/rerunfail';
    await setFixture(repo, { id: 9015, runs: { 9101: fixtureRun(9101, repo, { display_title: 'Rerun denied run', conclusion: 'failure' }) }, pages: { 1: [9101] }, jobs: { 9101: [{ id: 9201, name: 'Only job', status: 'completed', conclusion: 'failure', steps: [] }] } });
    const controls = `${rowFor('Rerun denied run')}.querySelector('.rerun-controls')`;
    try {
        await resetView();
        await addProfile('Rerun', repo, 'fx-rerun');
        await waitFor(`Boolean(${rowFor('Rerun denied run')})`);
        await expandRow('Rerun denied run');
        await waitFor(`${rowFor('Rerun denied run')}.textContent.includes('Only job')`);
        await evaluate(`globalThis.__rerunDeny = true; window.confirm = () => true; ${controls}.querySelector('button').click()`);
        await waitFor(`${controls}.querySelector('.rerun-error')?.textContent.includes('needs Actions: write permission')`);
        await pressRefresh();
        assert.equal(await evaluate(`${controls}.querySelector('.rerun-error')?.textContent.includes('needs Actions: write permission')`), true, 'the denied reason is still there after a refresh');
        await evaluate(`globalThis.__rerunDeny = false; window.confirm = () => true; ${controls}.querySelector('button').click()`);
        assert.equal(await evaluate(`${controls}.querySelector('.rerun-error') === null`), true, 'the next rerun clears the denied reason');
    } finally {
        await evaluate(`globalThis.__rerunDeny = false`);
        await removeProfile('Rerun');
        await clearFixture(repo);
    }
});

test('closing New run while a start is in flight leaves a notice with the workflow link, and Dismiss keeps the gate', { skip: !CHROME && 'Chrome not found' }, async () => {
    try {
        await resetView();
        await dismissNotices();
        await evaluate(`window.confirm = () => true; globalThis.__dispatchHang = true; globalThis.__dispatchFlaky = false; document.querySelector('#new-run').click()`);
        await waitFor(`document.querySelector('#dispatch-dialog').open`);
        await evaluate(`var s = document.querySelector('#dispatch-profile'); s.value = [...s.options].find((o) => o.text.startsWith('Work')).value; s.dispatchEvent(new Event('change', {bubbles: true}))`);
        await waitFor(`document.querySelector('#dispatch-inputs').textContent.includes('greeting')`);
        const posts = await countPosts('/dispatches');
        await evaluate(`document.querySelector('#dispatch-form').requestSubmit()`);
        await waitFor(`globalThis.__cimRequests.filter((x) => x.method === 'POST' && x.url.includes('/dispatches')).length > ${posts}`);
        await evaluate(`document.querySelector('#dispatch-close').click()`);
        await waitFor(`document.querySelector('#notices').textContent.includes('may have been started')`);
        assert.equal(await evaluate(`[...document.querySelectorAll('#notices .notice')].find((n) => n.textContent.includes('may have been started')).querySelector('a').getAttribute('href')`), 'https://github.com/acme/work/actions/workflows/ci.yml');
        await evaluate(`document.querySelector('#notices .notice button').click()`);
        assert.equal(await evaluate(`document.querySelectorAll('#notices .notice').length`), 0, 'Dismiss removes the notice');
        await evaluate(`globalThis.__dispatchHang = false; document.querySelector('#new-run').click()`);
        await waitFor(`document.querySelector('#dispatch-dialog').open`);
        await evaluate(`var s = document.querySelector('#dispatch-profile'); s.value = [...s.options].find((o) => o.text.startsWith('Work')).value; s.dispatchEvent(new Event('change', {bubbles: true}))`);
        await waitFor(`document.querySelector('#dispatch-workflow').options.length >= 3`);
        await evaluate(`document.querySelector('#dispatch-load').click()`);
        await waitFor(`document.querySelector('#dispatch-status').textContent.includes('may have been accepted')`);
        assert.equal(await evaluate(`document.querySelector('#dispatch-start').disabled`), true, 'the gate in the form survives the dismissed notice');
        await evaluate(`[...document.querySelectorAll('#dispatch-result button')].find((b) => b.textContent.includes('I checked GitHub')).click()`);
    } finally {
        await evaluate(`globalThis.__dispatchHang = false; if (document.querySelector('#dispatch-dialog').open) document.querySelector('#dispatch-close').click()`);
        await dismissNotices();
    }
});

test('a repository paused by Load older runs says how to resume', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/olderfail';
    await setFixture(repo, { id: 9016, failPage: 2, status: 404, runs: { 9301: fixtureRun(9301, repo, { display_title: 'Older first' }), 9302: fixtureRun(9302, repo, { display_title: 'Older never' }) }, pages: { 1: [9301], 2: [9302] } });
    try {
        await resetView();
        await addProfile('OlderFail', repo, 'fx-olderfail');
        await pick('#profile-filter', 'OlderFail');
        await waitFor(`Boolean(${rowFor('Older first')})`);
        await evaluate(`document.querySelector('#older').click()`);
        await waitFor(`[...document.querySelectorAll('#repo-errors > div')].some((node) => node.textContent.startsWith('OlderFail · acme/olderfail') && node.textContent.includes('Paused; press Refresh to retry.'))`);
        assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Older never')`), false);
    } finally {
        await dismissNotices();
        await resetView();
        await removeProfile('OlderFail');
        await clearFixture(repo);
    }
});

test('switching profile asks before dropping a typed token, Forget token asks first, and Test access reports progress', { skip: !CHROME && 'Chrome not found' }, async () => {
    await setFixture('acme/typed', { id: 9017, runs: { 9401: fixtureRun(9401, 'acme/typed', { display_title: 'Typed run' }) }, pages: { 1: [9401] } });
    await setFixture('acme/testslow', { id: 9018, delayMs: 1500, runs: { 9402: fixtureRun(9402, 'acme/testslow', { display_title: 'Test slow run' }) }, pages: { 1: [9402] } });
    await setFixture('acme/testfast', { id: 9019, runs: { 9403: fixtureRun(9403, 'acme/testfast', { display_title: 'Test fast run' }) }, pages: { 1: [9403] } });
    try {
        await resetView();
        await addProfile('Typed', 'acme/typed', 'fx-typed');
        await openSettingsFor('Typed');
        await evaluate(`var token = document.querySelector('#token'); token.value = 'typed-unsaved'; token.dispatchEvent(new Event('input', {bubbles: true}))`);
        await evaluate(`globalThis.__asked = []; window.confirm = (message) => { globalThis.__asked.push(String(message)); return false; }; var select = document.querySelector('#profile-select'); select.value = [...select.options].find((o) => o.text.startsWith('Personal ·')).value; select.dispatchEvent(new Event('change', {bubbles: true}))`);
        assert.equal(await evaluate(`globalThis.__asked.length`), 1, 'switching away from typed values asks first');
        assert.equal(await evaluate(`document.querySelector('#profile-name').value`), 'Typed', 'answering no keeps the form');
        assert.equal(await evaluate(`document.querySelector('#token').value`), 'typed-unsaved', 'answering no keeps the typed token');
        assert.equal(await evaluate(`document.querySelector('#profile-select').selectedOptions[0].text.startsWith('Typed ·')`), true, 'answering no keeps the selected profile');
        await evaluate(`window.confirm = (message) => { globalThis.__asked.push(String(message)); return false; }; document.querySelector('#forget-token').click()`);
        assert.equal(await evaluate(`globalThis.__asked.length`), 2, 'Forget token asks first');
        assert.equal(await evaluate(`document.querySelector('#token-needed').textContent.includes('Typed: token needed')`), false, 'answering no keeps the token');
        await evaluate(`window.confirm = () => true; document.querySelector('#forget-token').click()`);
        await waitFor(`document.querySelector('#token-needed').textContent.includes('Typed: token needed')`);
        await evaluate(`document.querySelector('#settings-close').click()`);
        await addProfile('Testers', 'acme/testslow\nacme/testfast', 'fx-testers');
        await openSettingsFor('Testers');
        await evaluate(`document.querySelector('#test-access').click()`);
        await waitFor(`document.querySelector('#settings-message').textContent.includes('Testing 1 of 2: acme/testslow')`);
        await waitFor(`document.querySelector('#settings-message').textContent.includes('acme/testfast: access confirmed')`);
        assert.equal(await evaluate(`document.querySelector('#settings-message').textContent.includes('acme/testslow: access confirmed')`), true);
    } finally {
        await evaluate(`delete globalThis.__asked; if (document.querySelector('#settings-dialog').open) document.querySelector('#settings-close').click()`);
        await removeProfile('Testers');
        await removeProfile('Typed');
        for (const repo of ['acme/typed', 'acme/testslow', 'acme/testfast']) await clearFixture(repo);
    }
});

test('Refresh shows Refreshing while a request is open, and Updated appears after a successful poll', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/busy';
    await setFixture(repo, { id: 9020, runs: { 9501: fixtureRun(9501, repo, { display_title: 'Busy run' }) }, pages: { 1: [9501] } });
    try {
        await resetView();
        await addProfile('Busy', repo, 'fx-busy');
        await waitFor(`Boolean(${rowFor('Busy run')})`);
        await patchFixture(repo, `fixture.delayMs = 1200;`);
        await evaluate(`document.querySelector('#updated-at').textContent = ''; document.querySelector('#refresh').click()`);
        assert.deepEqual(await evaluate(`(() => ({ label: document.querySelector('#refresh').textContent, busy: document.querySelector('#refresh').getAttribute('aria-busy') }))()`), { label: 'Refreshing…', busy: 'true' });
        await waitFor(`document.querySelector('#refresh').textContent === 'Refresh'`);
        assert.equal(await evaluate(`document.querySelector('#refresh').getAttribute('aria-busy')`), 'false');
        await waitFor(`document.querySelector('#updated-at').textContent.startsWith('Updated')`);
    } finally {
        await removeProfile('Busy');
        await clearFixture(repo);
    }
});

test('Cancel requested explains itself in its title until GitHub reports the run finished', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/cancelok';
    await setFixture(repo, { id: 9021, runs: { 9601: fixtureRun(9601, repo, { display_title: 'Cancel ok run', status: 'in_progress', conclusion: null }) }, pages: { 1: [9601] } });
    try {
        await resetView();
        await addProfile('CancelOk', repo, 'fx-cancelok');
        await waitFor(`Boolean(${rowFor('Cancel ok run')})`);
        await evaluate(`globalThis.__cancelMode = 'ok'; window.confirm = () => true; ${rowFor('Cancel ok run')}.querySelector('.cancel-run').click()`);
        await waitFor(`${rowFor('Cancel ok run')}.textContent.includes('Cancel requested')`);
        assert.equal(await evaluate(`[...${rowFor('Cancel ok run')}.querySelectorAll('.run-status span')].some((node) => node.textContent === 'Cancel requested' && node.title.startsWith('Cancel requested:'))`), true);
    } finally {
        await removeProfile('CancelOk');
        await clearFixture(repo);
    }
});

test('No matching runs names the active filters, and Clear filters resets them in the page and storage', { skip: !CHROME && 'Chrome not found' }, async () => {
    const repo = 'acme/filters';
    await setFixture(repo, { id: 9022, runs: { 9701: fixtureRun(9701, repo, { display_title: 'Filter failing', conclusion: 'failure' }) }, pages: { 1: [9701] } });
    try {
        await resetView();
        await addProfile('Filters', repo, 'fx-filters');
        await pick('#profile-filter', 'Filters');
        await waitFor(`Boolean(${rowFor('Filter failing')})`);
        await setSearch('zz-none');
        await pick('#repo-filter', repo);
        await setStatusMenu('show', ['failure']);
        const reason = () => evaluate(`document.querySelector('#filtered-reason').textContent`);
        await waitFor(`!document.querySelector('#filtered-empty').hidden`);
        const text = await reason();
        for (const part of ['profile Filters', `repository ${repo}`, 'showing only status Failure', 'search “zz-none”']) assert.ok(text.includes(part), `"${text}" names ${part}`);
        await evaluate(`document.querySelector('#clear-filters').click()`);
        assert.equal(await evaluate(`document.querySelector('#search').value`), '');
        assert.equal(await evaluate(`document.querySelector('#profile-filter').value`), 'all');
        assert.equal(await evaluate(`document.querySelector('#repo-filter').value`), 'all');
        assert.equal(await statusSummary(), 'All statuses');
        assert.equal(await evaluate(`document.querySelector('#filtered-empty').hidden`), true);
        const stored = JSON.parse(await evaluate(`localStorage.getItem(${JSON.stringify(FILTERS_KEY)})`));
        assert.deepEqual([stored.profile, stored.repo, stored.workflow, stored.branch, stored.statusMode, stored.statuses], ['all', 'all', 'all', 'all', 'show', []]);
    } finally {
        await resetView();
        await removeProfile('Filters');
        await clearFixture(repo);
    }
});

test('the header actions stay inside a 320 px viewport without horizontal page overflow', { skip: !CHROME && 'Chrome not found' }, async () => {
    try {
        await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true }, pageSession);
        await waitFor(`innerWidth === 320`);
        const layout = await evaluate(`(() => { const inside = (node) => { const r = node.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1; }; return { pageOverflow: document.documentElement.scrollWidth > innerWidth + 1, newRun: inside(document.querySelector('#new-run')), refresh: inside(document.querySelector('#refresh')), settings: inside(document.querySelector('#settings-open')) }; })()`);
        assert.deepEqual(layout, { pageOverflow: false, newRun: true, refresh: true, settings: true });
    } finally {
        await send('Emulation.clearDeviceMetricsOverride', {}, pageSession);
    }
});

test('a denied workflow listing names the missing permission in the form while run polling goes on', { skip: !CHROME && 'Chrome not found' }, async () => {
    try {
        await resetView();
        await evaluate(`globalThis.__dispatchDenyContents = true; window.confirm = () => true; document.querySelector('#new-run').click()`);
        await waitFor(`document.querySelector('#dispatch-dialog').open`);
        await evaluate(`var s = document.querySelector('#dispatch-profile'); s.value = [...s.options].find((o) => o.text.startsWith('Work')).value; s.dispatchEvent(new Event('change', {bubbles: true}))`);
        await waitFor(`document.querySelector('#dispatch-status').textContent.includes('Could not list workflows')`);
        assert.equal(await evaluate(`document.querySelector('#dispatch-status').textContent.includes('GitHub denied access')`), true, 'the missing permission is named in the form');
        const runsBefore = await countUrl('/repos/acme/work/actions/runs');
        await evaluate(`document.querySelector('#dispatch-close').click()`);
        await pressRefresh();
        assert.equal(await countUrl('/repos/acme/work/actions/runs') > runsBefore, true, 'run polling goes on');
        assert.equal(await evaluate(`document.querySelector('#run-list').textContent.includes('Work-only result')`), true);
    } finally {
        await evaluate(`globalThis.__dispatchDenyContents = false; if (document.querySelector('#dispatch-dialog').open) document.querySelector('#dispatch-close').click()`);
    }
});

// Must stay last: it removes the profiles earlier tests left, then checks a lone profile without a token.
test('a single profile without a token shows token needed, not the first-time setup page', { skip: !CHROME && 'Chrome not found' }, async () => {
    await setFixture('acme/lonely', { id: 9023, runs: { 9801: fixtureRun(9801, 'acme/lonely', { display_title: 'Lonely run' }) }, pages: { 1: [9801] } });
    try {
        await resetView();
        for (const name of ['Personal', 'Work', 'Expired']) await removeProfile(name);
        await addProfile('Lonely', 'acme/lonely', 'fx-lonely');
        await openSettingsFor('Lonely');
        await evaluate(`window.confirm = () => true; document.querySelector('#forget-token').click()`);
        await waitFor(`document.querySelector('#token-needed').textContent.includes('Lonely: token needed')`);
        await evaluate(`document.querySelector('#settings-close').click()`);
        assert.equal(await evaluate(`document.querySelector('#setup-empty').hidden`), true, 'the first-time setup page stays hidden');
        assert.equal(await evaluate(`document.querySelector('#dashboard-content').hidden`), false);
    } finally {
        await removeProfile('Lonely');
        await clearFixture('acme/lonely');
    }
});
