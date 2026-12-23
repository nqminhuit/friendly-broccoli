const test = require('node:test');
const assert = require('node:assert/strict');
const { GitHubClient, ApiError, API_VERSION } = require('./api.js');
const Schema = require('./workflow-schema.js');

function response(status, data, headers = {}) {
    const normalized = new Headers(headers);
    return { status, ok: status >= 200 && status < 300, headers: normalized, json: async () => data, clone() { return this; } };
}
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

// --- schema: trigger forms ---
test('unquoted on stays dispatchable under YAML 1.2 core schema', () => {
    assert.equal(Schema.parseWorkflowYaml('on: workflow_dispatch').dispatchable, true);
    assert.equal(Schema.parseWorkflowYaml('on: [push, workflow_dispatch]').dispatchable, true);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch: null').dispatchable, true);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      greeting:\n        description: hi').inputs[0].type, 'string');
    assert.equal(Schema.parseWorkflowYaml('on: push').dispatchable, false);
});

test('legacy omitted type defaults to string with description and required', () => {
    const parsed = Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      name:\n        description: Your name\n        required: true\n        default: world');
    assert.equal(parsed.dispatchable, true);
    assert.deepEqual(parsed.inputs[0], { name: 'name', type: 'string', description: 'Your name', required: true, default: 'world', options: undefined });
});

test('choice options validate defaults and reject bad option lists', () => {
    const good = Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      env:\n        type: choice\n        required: true\n        options:\n          - dev\n          - prod\n        default: prod');
    assert.equal(good.dispatchable, true);
    assert.deepEqual(good.inputs[0].options, ['dev', 'prod']);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      env:\n        type: choice\n        options:\n          - dev\n        default: other').dispatchable, false);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      env:\n        type: choice').dispatchable, false);
});

test('required boolean false and required zero are valid', () => {
    const inputs = [{ name: 'flag', type: 'boolean', required: true }, { name: 'count', type: 'number', required: true }];
    assert.equal(Schema.validateDispatchValues(inputs, { flag: false, count: 0 }).ok, true);
    assert.equal(Schema.validateDispatchValues(inputs, { flag: false }).ok, false);
    assert.equal(Schema.validateDispatchValues([{ name: 'n', type: 'number', required: true }], { n: 'oops' }).ok, false);
    assert.equal(Schema.validateDispatchValues([{ name: 'n', type: 'number', required: false }], { n: Infinity }).ok, false);
});

test('string whitespace UTF-8 and multiline are preserved', () => {
    const parsed = Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      msg:\n        type: string\n        default: hello');
    assert.equal(parsed.dispatchable, true);
    const checked = Schema.validateDispatchValues([{ name: 'msg', type: 'string', required: false }], { msg: '  hello \u2603\nsecond line  ' });
    assert.equal(checked.ok, true);
    assert.equal(checked.inputs.msg, '  hello \u2603\nsecond line  ');
    const block = Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      body:\n        type: string\n        description: text\n');
    assert.equal(block.dispatchable, true);
});

test('max 25 inputs and payload limits are enforced', () => {
    let many = 'on:\n  workflow_dispatch:\n    inputs:\n';
    for (let i = 0; i < 26; i++) many += `      f${i}:\n        type: string\n`;
    assert.match(Schema.parseWorkflowYaml(many).reason, /at most 25/);
    assert.equal(Schema.isPayloadTooLarge('main', { big: 'x'.repeat(70000) }), true);
    assert.equal(Schema.isPayloadTooLarge('main', { small: 'hi' }), false);
});

test('unknown fields and unsupported types are refused', () => {
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      a:\n        type: object').dispatchable, false);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      a:\n        type: string\n        bogus: 1').dispatchable, false);
    const checked = Schema.validateDispatchValues([{ name: 'a', type: 'string', required: false }], { a: 'x', extra: 'y' });
    assert.equal(checked.ok, false);
    assert.match(checked.errors.extra, /Unknown/);
});

test('bad YAML duplicate keys executable tags depth and aliases are refused safely', () => {
    assert.equal(Schema.parseWorkflowYaml('a: [unclosed').dispatchable, false);
    assert.equal(Schema.parseWorkflowYaml('a: 1\na: 2').dispatchable, false);
    assert.equal(Schema.parseWorkflowYaml('on: workflow_dispatch\nx: !!js/function foo').dispatchable, false);
    let deep = 'x: ';
    for (let i = 0; i < 60; i++) deep += '{k: ';
    deep += '1';
    for (let i = 0; i < 60; i++) deep += '}';
    assert.equal(Schema.parseWorkflowYaml(deep).dispatchable, false);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      __proto__:\n        type: string').dispatchable, false);
    assert.equal({}.polluted, undefined);
    assert.equal(Schema.parseWorkflowYaml('a'.repeat(1100000)).dispatchable, false);
});

test('environment behaves as labelled text and choice default must match options', () => {
    const parsed = Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      target:\n        type: environment\n        description: Deploy target\n        required: true');
    assert.equal(parsed.dispatchable, true);
    assert.equal(parsed.inputs[0].type, 'environment');
    assert.equal(Schema.validateDispatchValues(parsed.inputs, { target: 'production' }).ok, true);
    assert.equal(Schema.validateDispatchValues(parsed.inputs, {}).ok, false);
});

// --- api: dispatch routes ---
test('workflow routes encode segments and decode UTF-8 base64 without following URLs', async () => {
    const seen = [];
    const yaml = 'on:\n  workflow_dispatch:\n    inputs:\n      msg:\n        type: string\n';
    const content = Buffer.from('hello \u2603', 'utf8').toString('base64');
    const client = new GitHubClient({ fetchImpl: async (url, options) => {
        seen.push({ url, method: options.method, auth: options.headers.Authorization });
        if (url.includes('/actions/workflows?') || url.includes('/actions/workflows?per_page')) return response(200, { total_count: 1, workflows: [{ id: 7, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] }, { 'content-type': 'application/json' });
        if (url.includes('/contents/')) {
            assert.ok(!url.includes('download_url'));
            return response(200, { type: 'file', encoding: 'base64', content, size: 9, path: '.github/workflows/ci.yml' }, { 'content-type': 'application/json' });
        }
        if (url.endsWith('/dispatches')) {
            assert.equal(options.headers['Content-Type'], 'application/json');
            const body = JSON.parse(options.body);
            assert.equal(body.ref, 'main');
            return response(200, { workflow_run_id: 99, run_url: 'https://api.github.com/repos/o/r/actions/runs/99', html_url: 'https://github.com/o/r/actions/runs/99' }, { 'content-type': 'application/json' });
        }
        if (url === 'https://api.github.com/repos/o/r') return response(200, { default_branch: 'main' }, { 'content-type': 'application/json' });
        throw new Error(`unexpected ${url}`);
    } });
    client.reset('pat');
    const repo = await client.getRepo('o', 'r');
    assert.equal(repo.default_branch, 'main');
    const listed = await client.listWorkflows('space owner', 'repo/name');
    assert.ok(seen[1].url.includes('space%20owner/repo%2Fname/actions/workflows'));
    assert.equal(listed.workflows[0].id, 7);
    const file = await client.getWorkflowFile('o', 'r', '.github/workflows/ci.yml', 'main');
    assert.equal(file.text, 'hello \u2603');
    const out = await client.dispatchWorkflow('o', 'r', 7, { ref: 'main', inputs: { msg: 'hi' } });
    assert.equal(out.runId, 99);
    assert.equal(out.htmlUrl, 'https://github.com/o/r/actions/runs/99');
    assert.equal(seen.filter((item) => item.method === 'POST').length, 1);
});

test('unsafe workflow path ref id and html urls are rejected', async () => {
    const client = new GitHubClient({ fetchImpl: async () => { throw new Error('must not fetch'); } });
    client.reset('pat');
    await assert.rejects(client.getWorkflowFile('o', 'r', '.github/other/evil.yml', 'main'), /unsafe workflow file path/);
    await assert.rejects(client.getWorkflowFile('o', 'r', '.github/workflows/ci.yml', '../main'), /valid branch or tag/);
    await assert.rejects(client.getWorkflowFile('o', 'r', '.github/workflows/ci.yml', 'main?x=1'), /valid branch or tag/);
    await assert.rejects(client.dispatchWorkflow('o', 'r', '../evil', { ref: 'main', inputs: {} }), /unsafe workflow identifier/);
    await assert.rejects(client.dispatchWorkflow('o', 'r', 1, { ref: '', inputs: {} }), /valid branch or tag/);
    await assert.rejects(client.dispatchWorkflow('o', 'r', 1, { ref: 'main', inputs: JSON.parse('{"__proto__":"x"}') }), /Unknown workflow input/);
    const badHtml = new GitHubClient({ fetchImpl: async () => response(200, { workflow_run_id: 5, html_url: 'https://evil.example/run' }, { 'content-type': 'application/json' }) });
    badHtml.reset('pat');
    await assert.rejects(badHtml.dispatchWorkflow('o', 'r', 1, { ref: 'main', inputs: {} }), /did not return a usable run/);
    const missing = new GitHubClient({ fetchImpl: async () => response(200, {}, { 'content-type': 'application/json' }) });
    missing.reset('pat');
    await assert.rejects(missing.dispatchWorkflow('o', 'r', 1, { ref: 'main', inputs: {} }), (error) => error.ambiguous === true);
});

test('malformed base64 non-file and oversized workflow files are rejected', async () => {
    for (const payload of [{ type: 'dir', encoding: 'base64', content: b64('x') }, { type: 'file', encoding: 'utf-8', content: b64('x') }, { type: 'file', encoding: 'base64', content: '!!!' }]) {
        const client = new GitHubClient({ fetchImpl: async () => response(200, payload, { 'content-type': 'application/json' }) });
        client.reset('pat');
        await assert.rejects(client.getWorkflowFile('o', 'r', '.github/workflows/ci.yml', 'main'), /malformed workflow file/);
    }
});

test('workflow files above 1 MiB are refused by decoded content or declared size, and exactly 1 MiB is accepted', async () => {
    const MIB = 1048576;
    const fileClient = (data) => new GitHubClient({ fetchImpl: async () => response(200, { type: 'file', encoding: 'base64', path: '.github/workflows/ci.yml', ...data }, { 'content-type': 'application/json' }) });
    const oversizedContent = Buffer.alloc(MIB + 1, 'a').toString('base64');
    const undeclared = fileClient({ content: oversizedContent });
    undeclared.reset('pat');
    await assert.rejects(undeclared.getWorkflowFile('o', 'r', '.github/workflows/ci.yml', 'main'), /malformed workflow file/);
    const declared = fileClient({ content: b64('small'), size: MIB + 1 });
    declared.reset('pat');
    await assert.rejects(declared.getWorkflowFile('o', 'r', '.github/workflows/ci.yml', 'main'), /malformed workflow file/);
    const exact = fileClient({ content: Buffer.alloc(MIB, 'a').toString('base64'), size: MIB });
    exact.reset('pat');
    const file = await exact.getWorkflowFile('o', 'r', '.github/workflows/ci.yml', 'main');
    assert.equal(file.text.length, MIB);
    assert.equal(file.size, MIB);
});

test('workflow file 404 names the ref while other 404s keep the repository message', async () => {
    const notFound = new GitHubClient({ fetchImpl: async () => response(404, { message: 'Not Found' }, { 'content-type': 'application/json' }) });
    notFound.reset('pat');
    await assert.rejects(notFound.getWorkflowFile('o', 'r', '.github/workflows/ci.yml', 'release-1'), (error) => error.kind === 'not-found' && error.message === 'Workflow file or ref not found (ref release-1).');
    await assert.rejects(notFound.listRuns('o', 'r'), (error) => error.kind === 'not-found' && error.message === 'Repository is absent or inaccessible to this token.');
});

test('dispatch denials name Actions: write and quote GitHub, while 422 details are collapsed and cut', async () => {
    const dispatchWith = (status, message) => {
        const client = new GitHubClient({ fetchImpl: async () => response(status, { message }, { 'content-type': 'application/json' }) });
        client.reset('pat');
        return client.dispatchWorkflow('o', 'r', 3, { ref: 'main', inputs: {} });
    };
    await assert.rejects(dispatchWith(403, 'Resource not accessible by personal access token'), (error) => error.kind === 'permission' && error.message.includes('Actions: write') && error.message.endsWith('GitHub says: Resource not accessible by personal access token'));
    await assert.rejects(dispatchWith(422, 'Ref   does\n not   exist'), (error) => error.message === 'GitHub returned an unexpected error (422). GitHub says: Ref does not exist' && error.ambiguous === false);
    await assert.rejects(dispatchWith(422, 'x'.repeat(250)), (error) => error.message === `GitHub returned an unexpected error (422). GitHub says: ${'x'.repeat(200)}…`);
});

test('optional string inputs left empty are sent as empty text; required ones are refused', () => {
    const optional = Schema.validateDispatchValues([{ name: 'note', type: 'string', required: false }], { note: '' });
    assert.equal(optional.ok, true);
    assert.equal(optional.inputs.note, '');
    const required = Schema.validateDispatchValues([{ name: 'note', type: 'string', required: true }], { note: '' });
    assert.equal(required.ok, false);
    assert.equal(required.errors.note, 'This input is required.');
});

test('missing Contents permission surfaces without suspending run reads', async () => {
    const client = new GitHubClient({ fetchImpl: async (url) => {
        if (url.includes('/contents/')) return response(403, { message: 'Resource not accessible' }, { 'content-type': 'application/json' });
        return response(200, { total_count: 0, workflow_runs: [] }, { 'content-type': 'application/json' });
    } });
    client.reset('pat');
    await assert.rejects(client.getWorkflowFile('o', 'r', '.github/workflows/ci.yml', 'main'), (error) => error.kind === 'permission' && error.status === 403);
    assert.equal(client.authInvalid, false);
    const runs = await client.listRuns('o', 'r');
    assert.equal(runs.runs.length, 0);
});

test('dispatch POST is paced serialized single-shot with JSON body and uncertain failures', async () => {
    let calls = 0;
    let now = 1000;
    let scheduled = null;
    const client = new GitHubClient({ now: () => now, setTimer: (fn, delay) => { scheduled = { fn, delay }; return 1; }, clearTimer: () => {}, fetchImpl: async (url, options) => {
        calls++;
        assert.equal(options.method, 'POST');
        assert.equal(options.headers['Content-Type'], 'application/json');
        assert.ok(options.body.includes('"ref":"main"'));
        return response(200, { workflow_run_id: 11, html_url: 'https://github.com/o/r/actions/runs/11' }, { 'content-type': 'application/json' });
    } });
    client.reset('pat');
    await client.dispatchWorkflow('o', 'r', 3, { ref: 'main', inputs: {} });
    const second = client.dispatchWorkflow('o', 'r', 3, { ref: 'main', inputs: {} });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduled.delay, 1000);
    assert.equal(calls, 1);
    now += 1000; scheduled.fn(); await second;
    assert.equal(calls, 2);
    const failing = new GitHubClient({ fetchImpl: async () => response(500, { message: 'boom' }) });
    failing.reset('pat');
    await assert.rejects(failing.dispatchWorkflow('o', 'r', 3, { ref: 'main', inputs: {} }), (error) => error.ambiguous === true);
    const denied = new GitHubClient({ fetchImpl: async () => response(403, { message: 'nope' }) });
    denied.reset('pat');
    await assert.rejects(denied.dispatchWorkflow('o', 'r', 3, { ref: 'main', inputs: {} }), (error) => error.kind === 'permission' && error.message === 'GitHub denied this action. GitHub says: nope' && denied.authInvalid === false);
});

test('dispatch clears run-feed caches for its repository only', async () => {
    const client = new GitHubClient({ fetchImpl: async (url, options) => {
        if (options.method === 'GET') return response(200, { total_count: 0, workflow_runs: [] }, { ETag: 'e1', 'content-type': 'application/json' });
        return response(200, { workflow_run_id: 21, html_url: 'https://github.com/a/b/actions/runs/21' }, { 'content-type': 'application/json' });
    } });
    client.reset('pat');
    await client.listRuns('a', 'b');
    await client.listRuns('a', 'other');
    assert.equal(client.cache.size, 2);
    await client.dispatchWorkflow('a', 'b', 9, { ref: 'main', inputs: {} });
    const remaining = [...client.cache.keys()];
    assert.equal(remaining.length, 1);
    assert.ok(remaining[0].includes('/repos/a/other/'));
});

test('legacy numeric, quoted, integer, and tag defaults are accepted as text', () => {
    const yaml = [
        'on:',
        '  workflow_dispatch:',
        '    inputs:',
        '      emacs_version:',
        '        default: 31.1',
        '      debian_version:',
        '        default: 13',
        '      quoted_version:',
        '        default: "26.04"',
        '      tree_sitter_version:',
        '        description: tag',
        '        default: v0.26.13',
        '      tmux_version:',
        '        type: choice',
        '        required: true',
        '        options:',
        '          - 3.7c',
        '          - 13',
        '        default: 13',
    ].join('\n');
    const parsed = Schema.parseWorkflowYaml(yaml);
    assert.equal(parsed.dispatchable, true, parsed.reason);
    assert.deepEqual(parsed.inputs.map((item) => [item.name, item.type, item.default]), [
        ['emacs_version', 'string', '31.1'],
        ['debian_version', 'string', '13'],
        ['quoted_version', 'string', '26.04'],
        ['tree_sitter_version', 'string', 'v0.26.13'],
        ['tmux_version', 'choice', '13'],
    ]);
    assert.deepEqual(parsed.inputs[4].options, ['3.7c', '13']);
});

test('string defaults coerce finite scalars and typed meanings are preserved', () => {
    const legacy = (def) => Schema.parseWorkflowYaml(`on:\n  workflow_dispatch:\n    inputs:\n      v:\n        description: x\n        default: ${def}`).inputs[0];
    assert.equal(legacy('13').default, '13');
    assert.equal(legacy('26.04').default, '26.04');
    assert.equal(legacy('true').default, 'true');
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      v:\n        type: boolean\n        default: true').inputs[0].default, true);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      v:\n        type: number\n        default: 0').inputs[0].default, 0);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      v:\n        type: boolean\n        default: "true"').dispatchable, false);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      v:\n        type: number\n        default: "12"').dispatchable, false);
    assert.equal(Schema.parseWorkflowYaml('on:\n  workflow_dispatch:\n    inputs:\n      v:\n        type: string\n        default: {a: 1}').dispatchable, false);
});

test('choice accepts harmless option strings and numeric scalars uniformly', () => {
    const yaml = (options, def) => ['on:', '  workflow_dispatch:', '    inputs:', '      v:', '        type: choice', '        options:', ...options.map((o) => `          - ${o}`), `        default: ${def}`].join('\n');
    assert.equal(Schema.parseWorkflowYaml(yaml(['constructor', 'prod'], 'constructor')).dispatchable, true);
    const numeric = Schema.parseWorkflowYaml(yaml(['12', '13'], '12'));
    assert.equal(numeric.dispatchable, true);
    assert.deepEqual(numeric.inputs[0].options, ['12', '13']);
    assert.equal(Schema.parseWorkflowYaml(yaml(['a'], 'b')).dispatchable, false);
});

test('required numbers reject whitespace booleans and objects without coercing zero', () => {
    const schema = [{ name: 'n', type: 'number', required: true }];
    assert.equal(Schema.validateDispatchValues(schema, { n: 0 }).ok, true);
    for (const bad of ['   ', true, false, {}, [], 'oops']) {
        assert.equal(Schema.validateDispatchValues(schema, { n: bad }).ok, false, JSON.stringify(bad));
    }
    assert.equal(Schema.validateDispatchValues([{ name: 'n', type: 'number', required: false }], { n: '   ' }).ok, true);
    assert.equal(Schema.validateDispatchValues([{ name: 'm', type: 'string', required: false }], { m: 'a\nb  ' }).inputs.m, 'a\nb  ');
});

test('non-choice inputs reject options instead of silently accepting them', () => {
    for (const type of ['string', 'boolean', 'number', 'environment']) {
        const yaml = `on:\n  workflow_dispatch:\n    inputs:\n      v:\n        type: ${type}\n        options:\n          - a\n`;
        assert.equal(Schema.parseWorkflowYaml(yaml).dispatchable, false, type);
    }
    const legacy = 'on:\n  workflow_dispatch:\n    inputs:\n      v:\n        options:\n          - a\n';
    assert.equal(Schema.parseWorkflowYaml(legacy).dispatchable, false);
});
