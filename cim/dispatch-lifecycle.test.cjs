const test = require('node:test');
const assert = require('node:assert/strict');

globalThis.CimWorkflowSchema = require('./workflow-schema.js');
globalThis.Option = class Option {
    constructor(label, value) {
        this.label = label;
        this.textContent = label;
        this.value = value ?? '';
        this.dataset = {};
    }
};
if (typeof globalThis.confirm !== 'function') globalThis.confirm = () => true;

class FakeEl {
    constructor(tag, doc) {
        this.tagName = String(tag || 'div').toUpperCase();
        this.ownerDocument = doc;
        this.attributes = new Map();
        this.children = [];
        this.dataset = {};
        this.listeners = {};
        this._text = '';
        this._value = '';
        this.hidden = false;
        this.disabled = false;
        this.checked = false;
        this.type = '';
        this.name = '';
        this.placeholder = '';
        this.className = '';
        this.options = [];
        this.open = false;
    }
    get textContent() {
        if (this.children.length) return this.children.map((child) => child.textContent).join('');
        return this._text;
    }
    set textContent(value) { this._text = String(value ?? ''); }
    get value() {
        if (this.tagName === 'SELECT') {
            if (this.options.some((option) => option.value === this._value)) return this._value;
            return this.options[0]?.value ?? this._value;
        }
        return this._value;
    }
    set value(next) { this._value = String(next ?? ''); }
    get selectedOptions() {
        const found = this.options.find((option) => option.value === this.value);
        return found ? [found] : this.options.slice(0, 1);
    }
    append(...nodes) {
        for (const node of nodes) {
            this.children.push(node);
            if (this.tagName === 'SELECT' && node && 'value' in node) this.options.push(node);
        }
    }
    replaceChildren(...nodes) {
        this.children = [];
        this._text = '';
        if (this.tagName === 'SELECT') this.options = [];
        this.append(...nodes);
    }
    querySelectorAll(selector) {
        if (selector === 'button') return this.children.filter((child) => child.tagName === 'BUTTON');
        if (selector === '[data-input]') return this.children.filter((child) => child.dataset?.input !== undefined);
        if (selector === '[data-error-for]') return this.children.filter((child) => child.dataset?.errorFor !== undefined);
        return [];
    }
    querySelector(selector) {
        if (selector === '[name]') return this.children.find((child) => child.name) || null;
        if (selector === '[data-error-for]') return this.children.find((child) => child.dataset?.errorFor !== undefined) || null;
        return null;
    }
    get disabled() { return this._disabled; }
    set disabled(value) {
        this._disabled = Boolean(value);
        // Like a browser, a control disabled while focused drops focus to the page.
        const doc = this.ownerDocument;
        if (this._disabled && doc?.activeElement === this) doc.activeElement = doc.body;
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener() {}
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    removeAttribute(name) { this.attributes.delete(name); }
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
    remove() { this.removed = true; }
    showModal() { this.open = true; }
    close() {
        this.open = false;
        const fns = [...(this.listeners.close || [])];
        queueMicrotask(() => { for (const fn of fns) fn(); });
    }
    click() { for (const fn of this.listeners.click || []) fn(); }
    fire(type, event) { for (const fn of this.listeners[type] || []) fn(event); }
}

function fakeDocument() {
    const doc = {
        elements: new Map(),
        body: null,
        activeElement: null,
        getElementById(id) {
            if (!doc.elements.has(id)) {
                const tag = /dispatch-(profile|repo|workflow)$/.test(id) ? 'select' : 'div';
                doc.elements.set(id, new FakeEl(tag, doc));
            }
            return doc.elements.get(id);
        },
        createElement(tag) { return new FakeEl(tag, doc); },
    };
    doc.body = new FakeEl('body', doc);
    doc.activeElement = doc.body;
    return doc;
}

const flush = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)); };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup({ profiles, slow = {}, visible = true, workflows } = {}) {
    const doc = fakeDocument();
    const calls = { repos: 0, workflows: 0, files: 0, posts: 0, bodies: [] };
    const uncertainCalls = [];
    let list = workflows || [{ id: 11, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }];
    const releases = {};
    const gate = (name) => new Promise((resolve) => { releases[name] = resolve; });
    let yaml = 'on:\n  workflow_dispatch:\n    inputs:\n      greeting:\n        description: hi\n        required: true\n        type: string\n        default: Hello\n';
    const client = {
        getRepo: async (owner, repo, { signal } = {}) => {
            calls.repos++;
            if (slow.repo) await gate('repo');
            if (signal?.aborted) throw Object.assign(new Error('aborted'), { kind: 'cancelled' });
            return { default_branch: 'main' };
        },
        listWorkflows: async (owner, repo, { url, signal } = {}) => {
            calls.workflows++;
            if (slow.workflows) await gate('workflows');
            if (signal?.aborted) throw Object.assign(new Error('aborted'), { kind: 'cancelled' });
            if (slow.cycle) {
                const next = `https://api.github.com/repos/${owner}/${repo}/actions/workflows?per_page=100&page=2`;
                return { workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }], links: { next } };
            }
            return { workflows: list, links: {} };
        },
        getWorkflowFile: async (owner, repo, path, ref, { signal } = {}) => {
            calls.files++;
            if (slow.file) await gate('file');
            if (signal?.aborted) throw Object.assign(new Error('aborted'), { kind: 'cancelled' });
            return { text: yaml, path, ref };
        },
        dispatchWorkflow: async (owner, repo, id, { ref, inputs, signal } = {}) => {
            calls.posts++;
            calls.bodies.push({ ref, inputs });
            if (slow.post === 'hang') {
                await new Promise((_, reject) => {
                    if (signal?.aborted) reject(Object.assign(new Error('aborted after send'), { kind: 'cancelled', ambiguous: true }));
                    else signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted after send'), { kind: 'cancelled', ambiguous: true })), { once: true });
                });
            }
            if (slow.post === 'fail') throw Object.assign(new Error('Nope, GitHub said no'), { kind: 'http' });
            if (slow.post === 'uncertain') throw Object.assign(new Error('Connection lost'), { kind: 'network', ambiguous: true });
            if (slow.post === 'cancel') throw Object.assign(new Error('cancelled'), { kind: 'cancelled' });
            if (signal?.aborted) throw Object.assign(new Error('aborted'), { kind: 'cancelled' });
            return { runId: 77, htmlUrl: 'https://github.com/acme/app/actions/runs/77' };
        },
    };
    let current = profiles;
    const entries = new Map((profiles || []).map((profile) => [profile.id, { token: profile.token, client }]));
    const dispatched = [];
    const Dispatch = require('./dispatch.js');
    const controller = Dispatch.createDispatchController({
        document: doc,
        getProfiles: () => current,
        getClientEntry: (id) => entries.get(id) || null,
        onDispatched: async (info) => { dispatched.push(info); },
        onUncertain: (info) => { uncertainCalls.push(info); },
        isVisible: () => visible,
    });
    const el = (id) => doc.getElementById(id);
    return {
        doc, el, calls, releases, dispatched, uncertainCalls, controller, client, entries,
        setYaml(next) { yaml = next; },
        setWorkflows(next) { list = next; },
        setProfiles(next) { current = next; },
        setVisible(next) { visible = next; },
        setSlow(next) { Object.assign(slow, next); },
        profileId() { return el('dispatch-profile'); },
    };
}

const PERSONAL = { id: 'personal', name: 'Personal', token: 'personal-pat', repos: ['acme/app'] };
const WORK = { id: 'work', name: 'Work', token: 'work-pat', repos: ['acme/work'] };

test('hide during slow repo GET fires no workflow or file requests', async () => {
    const harness = setup({ profiles: [PERSONAL], slow: { repo: true } });
    harness.controller.open();
    await flush();
    assert.equal(harness.calls.repos, 1);
    harness.setVisible(false);
    harness.controller.handleHidden();
    harness.releases.repo();
    await flush();
    assert.equal(harness.calls.workflows, 0);
    assert.equal(harness.calls.files, 0);
    assert.equal(harness.el('dispatch-start').disabled, true);
});

test('close cancels reads and reopen requires a freshly loaded schema', async () => {
    const harness = setup({ profiles: [PERSONAL], slow: { file: true } });
    harness.controller.open();
    await flush();
    harness.el('dispatch-ref').value = 'main';
    harness.doc.getElementById('dispatch-workflow').fire('change');
    harness.controller.close();
    harness.releases.file();
    await flush();
    assert.equal(harness.calls.posts, 0);
    harness.controller.open();
    await flush();
    // Schema read was invalidated; submitting now sends nothing.
    harness.doc.getElementById('dispatch-form').fire('submit', { preventDefault() {} });
    await flush();
    assert.equal(harness.calls.posts, 0);
    assert.match(harness.el('dispatch-status').textContent, /Load inputs/);
});

test('ref keystrokes invalidate without network and stale submit sends nothing', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.controller.open();
    await flush(20);
    assert.equal(harness.el('dispatch-start').disabled, false);
    harness.el('dispatch-ref').fire('input');
    assert.equal(harness.el('dispatch-start').disabled, true);
    assert.equal(harness.calls.files, 1);
    harness.doc.getElementById('dispatch-form').fire('submit', { preventDefault() {} });
    await flush();
    assert.equal(harness.calls.posts, 0);
});

test('uncertain dispatch survives close and gates only its exact target', async () => {
    const harness = setup({ profiles: [PERSONAL, WORK], slow: { post: 'hang' } });
    harness.controller.open();
    await flush(20);
    const form = harness.doc.getElementById('dispatch-form');
    const submit = form.fire.bind(form, 'submit', { preventDefault() {} });
    submit();
    await flush();
    assert.equal(harness.calls.posts, 1);
    harness.setVisible(false);
    harness.controller.handleHidden();
    await flush();
    assert.equal(harness.controller._state.uncertain.size, 1);
    harness.controller.close();
    harness.setVisible(true);
    harness.controller.open();
    await flush(20);
    const result = harness.el('dispatch-result').textContent;
    assert.match(result + harness.el('dispatch-status').textContent, /may have been accepted/);
    const before = harness.calls.posts;
    submit();
    await flush();
    assert.equal(harness.calls.posts, before);
    const ack = harness.el('dispatch-result').querySelectorAll('button').find((node) => node.textContent.includes('I checked GitHub'));
    assert.ok(ack);
    ack.click();
    assert.equal(harness.controller._state.uncertain.size, 0);
});

test('a successful dispatch leaves other targets uncertain', async () => {
    const harness = setup({ profiles: [PERSONAL, WORK] });
    harness.controller.open();
    await flush(20);
    harness.controller._state.uncertain.set('personal|acme/app|11|main|{"greeting":"hi"}', { profileId: 'personal', token: 'personal-pat', repo: 'acme/app', workflowId: '11', ref: 'main', inputs: { greeting: 'hi' }, workflowUrl: 'https://github.com/acme/app/actions/workflows/ci.yml' });
    // Switch UI to the healthy profile and dispatch there.
    harness.el('dispatch-profile').value = 'work';
    harness.doc.getElementById('dispatch-profile').fire('change');
    await flush(20);
    harness.doc.getElementById('dispatch-form').fire('submit', { preventDefault() {} });
    await flush();
    assert.equal(harness.calls.posts, 1);
    assert.equal(harness.controller._state.uncertain.size, 1);
    assert.equal(harness.dispatched.length, 1);
});

test('credential change during file read never restores the old form', async () => {
    const harness = setup({ profiles: [PERSONAL], slow: { file: true } });
    harness.controller.open();
    await flush();
    harness.el('dispatch-ref').value = 'main';
    harness.doc.getElementById('dispatch-workflow').fire('change');
    await flush(3);
    harness.setProfiles([]);
    harness.entries.delete('personal');
    harness.controller.handleProfileChange('personal');
    harness.releases.file();
    await flush();
    assert.equal(harness.el('dispatch-start').disabled, true);
    assert.equal(harness.controller._state.schemaReady, false);
});

test('cyclic workflow links fail visibly without repeated requests', async () => {
    const harness = setup({ profiles: [PERSONAL], slow: { cycle: true } });
    harness.controller.open();
    await flush(20);
    assert.equal(harness.calls.workflows, 2);
    assert.equal(harness.controller._state.workflowsTruncated, true);
    assert.match(harness.el('dispatch-schema-note').textContent, /truncated/);
});

test('a stale submit finally never enables or clobbers a newer submission', async () => {
    const harness = setup({ profiles: [PERSONAL, WORK], slow: { post: 'hang' } });
    harness.controller.open();
    await flush(20);
    const form = harness.doc.getElementById('dispatch-form');
    form.fire('submit', { preventDefault() {} });
    await flush();
    assert.equal(harness.calls.posts, 1);
    // Credential rotation aborts the stale POST and starts a fresh operation epoch.
    harness.setSlow({ post: false });
    harness.controller.handleProfileChange('personal');
    harness.el('dispatch-profile').value = 'work';
    harness.doc.getElementById('dispatch-profile').fire('change');
    await flush(20);
    form.fire('submit', { preventDefault() {} });
    await flush();
    assert.equal(harness.calls.posts, 2);
    assert.match(harness.el('dispatch-result').textContent, /Open run 77/);
    await flush();
    // The stale ambiguous settlement must not wipe the newer result.
    assert.match(harness.el('dispatch-result').textContent, /Open run 77/);
    assert.equal(harness.controller._state.submitBusy, false);
});

test('reopening re-enables controls an aborted submission disabled', async () => {
    const harness = setup({ profiles: [PERSONAL], slow: { post: 'hang' } });
    harness.controller.open();
    await flush(20);
    harness.doc.getElementById('dispatch-form').fire('submit', { preventDefault() {} });
    await flush();
    assert.equal(harness.el('dispatch-profile').disabled, true);
    harness.controller.close();
    await flush();
    harness.controller.open();
    await flush(20);
    assert.equal(harness.el('dispatch-profile').disabled, false);
    assert.equal(harness.el('dispatch-repo').disabled, false);
    assert.equal(harness.el('dispatch-load').disabled, false);
});

test('unrelated profile changes keep the current form and operation', async () => {
    const harness = setup({ profiles: [PERSONAL, WORK], slow: { post: 'hang' } });
    harness.controller.open();
    await flush(20);
    harness.doc.getElementById('dispatch-form').fire('submit', { preventDefault() {} });
    await flush();
    assert.equal(harness.calls.posts, 1);
    harness.controller.handleProfileChange('work');
    assert.equal(harness.controller._state.schemaReady, true);
    assert.ok(harness.controller._state.target);
    assert.equal(harness.controller._state.submitBusy, true);
    assert.equal(harness.calls.posts, 1);
});

test('queued close event never invalidates a reopened dialog', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.controller.open();
    await flush(20);
    assert.equal(harness.el('dispatch-start').disabled, false);
    harness.controller.close();
    harness.controller.open();
    await flush(20);
    assert.match(harness.el('dispatch-inputs').textContent, /greeting/);
    assert.equal(harness.el('dispatch-start').disabled, false);
});

test('close and reopen while POST aborts preserves uncertainty', async () => {
    const harness = setup({ profiles: [PERSONAL], slow: { post: 'hang' } });
    harness.controller.open();
    await flush(20);
    harness.doc.getElementById('dispatch-form').fire('submit', { preventDefault() {} });
    await flush();
    assert.equal(harness.calls.posts, 1);
    harness.controller.close();
    harness.controller.open();
    await flush(20);
    assert.equal(harness.controller._state.uncertain.size, 1);
    assert.match(harness.el('dispatch-status').textContent, /may have been accepted/);
    assert.equal(harness.el('dispatch-start').disabled, true);
});

const CI = { id: 11, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' };
const DEPLOY = { id: 12, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' };
const TWO_REPOS = { id: 'personal', name: 'Personal', token: 'personal-pat', repos: ['acme/app', 'acme/tools'] };
const CONTROL_IDS = ['dispatch-profile', 'dispatch-repo', 'dispatch-workflow', 'dispatch-ref', 'dispatch-load'];
const inputsYaml = (body) => `on:\n  workflow_dispatch:\n    inputs:\n${body}`;
const fieldOf = (harness, name) => harness.el('dispatch-inputs').querySelectorAll('[data-input]').find((wrap) => wrap.dataset.input === name).querySelector('[name]');
const typeInto = (harness, name, value) => {
    const field = fieldOf(harness, name);
    field.value = value;
    harness.el('dispatch-inputs').fire('input', { target: field });
    return field;
};
const submitForm = (harness) => harness.doc.getElementById('dispatch-form').fire('submit', { preventDefault() {} });
const pickProfile = (harness, id) => { harness.el('dispatch-profile').value = id; harness.doc.getElementById('dispatch-profile').fire('change'); };

test('hiding with a loaded form keeps it usable: Start sends the typed values after the page is visible again', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.controller.open();
    await flush(20);
    harness.setVisible(false);
    harness.controller.handleHidden();
    harness.setVisible(true);
    assert.equal(harness.el('dispatch-start').disabled, false);
    typeInto(harness, 'greeting', 'Howdy');
    submitForm(harness);
    await flush();
    assert.equal(harness.calls.posts, 1);
    assert.equal(harness.calls.bodies[0].inputs.greeting, 'Howdy');
});

test('hiding while inputs load requests them again on visible; without an interrupted load nothing is requested', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.controller.open();
    await flush(20);
    harness.setSlow({ file: true });
    harness.el('dispatch-ref').fire('input');
    harness.doc.getElementById('dispatch-load').click();
    await flush(3);
    assert.equal(harness.calls.files, 2);
    harness.setVisible(false);
    harness.controller.handleHidden();
    harness.releases.file();
    await flush();
    harness.setSlow({ file: false });
    harness.setVisible(true);
    harness.controller.handleVisible();
    await flush(20);
    assert.equal(harness.calls.files, 3);
    assert.match(harness.el('dispatch-inputs').textContent, /greeting/);
    const requests = [harness.calls.repos, harness.calls.workflows, harness.calls.files];
    harness.setVisible(false);
    harness.controller.handleHidden();
    harness.setVisible(true);
    harness.controller.handleVisible();
    await flush(20);
    assert.deepEqual([harness.calls.repos, harness.calls.workflows, harness.calls.files], requests);
});

test('after a request ends, every control is enabled again and Start is enabled unless the result is uncertain', async () => {
    for (const mode of [false, 'fail', 'cancel', 'uncertain']) {
        const harness = setup({ profiles: [PERSONAL], slow: { post: mode } });
        harness.controller.open();
        await flush(20);
        submitForm(harness);
        await flush(20);
        assert.equal(harness.calls.posts, 1, String(mode));
        for (const id of CONTROL_IDS) assert.equal(harness.el(id).disabled, false, `${mode} ${id}`);
        assert.equal(harness.el('dispatch-start').disabled, mode === 'uncertain', String(mode));
    }
});

test('a typed value comes back after close and reopen', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.controller.open();
    await flush(20);
    typeInto(harness, 'greeting', 'typed');
    harness.controller.close();
    await flush();
    harness.controller.open();
    await flush(20);
    assert.equal(fieldOf(harness, 'greeting').value, 'typed');
});

test('a typed value survives a ref change and Load inputs, while an untouched field takes the new default', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.setYaml(inputsYaml('      greeting:\n        type: string\n        default: Hello\n      other:\n        type: string\n        default: Old\n'));
    harness.controller.open();
    await flush(20);
    typeInto(harness, 'greeting', 'typed');
    harness.el('dispatch-ref').value = 'dev';
    harness.el('dispatch-ref').fire('input');
    harness.setYaml(inputsYaml('      greeting:\n        type: string\n        default: Hello again\n      other:\n        type: string\n        default: New\n'));
    harness.doc.getElementById('dispatch-load').click();
    await flush(20);
    assert.equal(fieldOf(harness, 'greeting').value, 'typed');
    assert.equal(fieldOf(harness, 'other').value, 'New');
});

test('a draft is dropped when the input type changed or its choice no longer exists', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.setYaml(inputsYaml('      env:\n        type: choice\n        required: true\n        options:\n          - dev\n          - prod\n        default: prod\n      flag:\n        type: boolean\n        default: false\n'));
    harness.controller.open();
    await flush(20);
    const env = fieldOf(harness, 'env');
    env.value = 'dev';
    harness.el('dispatch-inputs').fire('change', { target: env });
    const flag = fieldOf(harness, 'flag');
    flag.checked = true;
    harness.el('dispatch-inputs').fire('change', { target: flag });
    harness.setYaml(inputsYaml('      env:\n        type: choice\n        required: true\n        options:\n          - stg\n          - prod\n        default: prod\n      flag:\n        type: string\n        default: on\n'));
    harness.controller.close();
    await flush();
    harness.controller.open();
    await flush(20);
    assert.equal(fieldOf(harness, 'env').value, 'prod');
    assert.equal(fieldOf(harness, 'flag').value, 'on');
});

test('a successful start clears the draft', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.controller.open();
    await flush(20);
    typeInto(harness, 'greeting', 'typed');
    submitForm(harness);
    await flush();
    assert.equal(harness.calls.bodies[0].inputs.greeting, 'typed');
    harness.controller.close();
    await flush();
    harness.controller.open();
    await flush(20);
    assert.equal(fieldOf(harness, 'greeting').value, 'Hello');
});

test('a draft never reaches another profile, repository, or workflow', async () => {
    const byProfile = setup({ profiles: [PERSONAL, WORK] });
    byProfile.controller.open();
    await flush(20);
    typeInto(byProfile, 'greeting', 'typed');
    pickProfile(byProfile, 'work');
    await flush(20);
    assert.equal(fieldOf(byProfile, 'greeting').value, 'Hello');
    pickProfile(byProfile, 'personal');
    await flush(20);
    assert.equal(fieldOf(byProfile, 'greeting').value, 'typed');

    const byRepo = setup({ profiles: [TWO_REPOS] });
    byRepo.controller.open();
    await flush(20);
    typeInto(byRepo, 'greeting', 'typed');
    byRepo.el('dispatch-repo').value = 'acme/tools';
    byRepo.doc.getElementById('dispatch-repo').fire('change');
    await flush(20);
    assert.equal(fieldOf(byRepo, 'greeting').value, 'Hello');

    const byWorkflow = setup({ profiles: [PERSONAL], workflows: [CI, DEPLOY] });
    byWorkflow.controller.open();
    await flush(20);
    typeInto(byWorkflow, 'greeting', 'typed');
    byWorkflow.el('dispatch-workflow').value = '12';
    byWorkflow.doc.getElementById('dispatch-workflow').fire('change');
    await flush(20);
    assert.equal(fieldOf(byWorkflow, 'greeting').value, 'Hello');
});

test('forgetDrafts drops only the named profile drafts', async () => {
    const harness = setup({ profiles: [PERSONAL, WORK] });
    harness.controller.open();
    await flush(20);
    typeInto(harness, 'greeting', 'personal-typed');
    pickProfile(harness, 'work');
    await flush(20);
    typeInto(harness, 'greeting', 'work-typed');
    harness.controller.forgetDrafts('personal');
    pickProfile(harness, 'personal');
    await flush(20);
    assert.equal(fieldOf(harness, 'greeting').value, 'Hello');
    pickProfile(harness, 'work');
    await flush(20);
    assert.equal(fieldOf(harness, 'greeting').value, 'work-typed');
});

test('handleProfileChange keeps drafts for the same profile', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.controller.open();
    await flush(20);
    typeInto(harness, 'greeting', 'typed');
    harness.controller.handleProfileChange('personal');
    harness.doc.getElementById('dispatch-profile').fire('change');
    await flush(20);
    assert.equal(fieldOf(harness, 'greeting').value, 'typed');
});

test('onUncertain fires once when a sent request turns uncertain after closing, and the gate survives reopening', async () => {
    const harness = setup({ profiles: [PERSONAL], slow: { post: 'hang' } });
    harness.controller.open();
    await flush(20);
    submitForm(harness);
    await flush();
    assert.equal(harness.calls.posts, 1);
    assert.equal(harness.uncertainCalls.length, 0);
    harness.controller.close();
    await flush(20);
    assert.deepEqual(harness.uncertainCalls, [{ profileId: 'personal', repo: 'acme/app', workflowName: 'CI', ref: 'main', workflowUrl: 'https://github.com/acme/app/actions/workflows/ci.yml' }]);
    harness.controller.open();
    await flush(20);
    assert.equal(harness.uncertainCalls.length, 1);
    assert.equal(harness.el('dispatch-start').disabled, true);
    submitForm(harness);
    await flush();
    assert.equal(harness.calls.posts, 1);
});

test('onUncertain is not called while the dialog is open', async () => {
    const harness = setup({ profiles: [PERSONAL], slow: { post: 'uncertain' } });
    harness.controller.open();
    await flush(20);
    submitForm(harness);
    await flush(20);
    assert.equal(harness.calls.posts, 1);
    assert.equal(harness.uncertainCalls.length, 0);
    assert.equal(harness.controller._state.uncertain.size, 1);
    assert.match(harness.el('dispatch-status').textContent, /may have been accepted/);
});

test('failed validation marks each invalid field, focuses the first, and clears a field once it is valid', async () => {
    const harness = setup({ profiles: [PERSONAL] });
    harness.setYaml(inputsYaml('      first:\n        type: string\n        required: true\n      second:\n        type: string\n        required: true\n'));
    harness.controller.open();
    await flush(20);
    submitForm(harness);
    await flush();
    assert.equal(harness.calls.posts, 0);
    const first = fieldOf(harness, 'first');
    const second = fieldOf(harness, 'second');
    assert.equal(first.getAttribute('aria-invalid'), 'true');
    assert.equal(first.getAttribute('aria-describedby'), 'dispatch-error-0');
    assert.equal(second.getAttribute('aria-invalid'), 'true');
    assert.equal(second.getAttribute('aria-describedby'), 'dispatch-error-1');
    assert.equal(harness.doc.activeElement, first);
    typeInto(harness, 'first', 'ok');
    assert.equal(first.getAttribute('aria-invalid'), null);
    assert.equal(first.getAttribute('aria-describedby'), null);
    assert.equal(second.getAttribute('aria-invalid'), 'true');
});

test('changing the ref clears the Loaded status, Enter loads inputs without sending, and a disabled workflow clears the status', async () => {
    const harness = setup({ profiles: [PERSONAL], workflows: [CI, { id: 12, name: 'Old', path: '.github/workflows/old.yml', state: 'disabled_manually' }] });
    harness.controller.open();
    await flush(20);
    assert.match(harness.el('dispatch-status').textContent, /Loaded 1 input from main/);
    harness.el('dispatch-ref').value = 'dev';
    harness.el('dispatch-ref').fire('input');
    assert.equal(harness.el('dispatch-status').textContent, '');
    const filesBefore = harness.calls.files;
    harness.el('dispatch-ref').fire('keydown', { key: 'Enter', preventDefault() {} });
    await flush(20);
    assert.equal(harness.calls.files, filesBefore + 1);
    assert.equal(harness.calls.posts, 0);
    assert.equal(harness.el('dispatch-start').disabled, false);
    assert.match(harness.el('dispatch-status').textContent, /Loaded 1 input from dev/);
    harness.el('dispatch-workflow').value = '12';
    harness.doc.getElementById('dispatch-workflow').fire('change');
    await flush(20);
    assert.equal(harness.el('dispatch-status').textContent, '');
    assert.equal(harness.el('dispatch-start').disabled, true);
    assert.match(harness.el('dispatch-schema-note').textContent, /disabled and cannot be started/);
});

test('Start regains focus it lost to disabling after an error, but not focus the user moved elsewhere', async () => {
    const harness = setup({ profiles: [PERSONAL], slow: { post: 'fail' } });
    harness.controller.open();
    await flush(20);
    const start = harness.el('dispatch-start');
    start.focus();
    submitForm(harness);
    await flush();
    assert.equal(harness.calls.posts, 1);
    assert.equal(harness.doc.activeElement, start);
    const close = harness.doc.getElementById('dispatch-close');
    close.focus();
    submitForm(harness);
    await flush();
    assert.equal(harness.calls.posts, 2);
    assert.equal(harness.doc.activeElement, close);
});
