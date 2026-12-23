const test = require('node:test');
const assert = require('node:assert/strict');
const { RunStore, profileKey, runKey, parseKey } = require('./run-store.js');

const run = (id, attempt, status = 'in_progress', extra = {}) => ({ id, run_attempt: attempt, status, conclusion: null, ...extra });
const applyTo = (store, profileId, repo, value, options) => store.applyRun({ profileId, profileName: profileId.toUpperCase(), repo, run: value }, options);
const COLLECTIONS = (store) => ({
    runs: store.runs, details: store.details, pendingReruns: store.pendingReruns, pendingCancels: store.pendingCancels,
    pendingDispatches: store.pendingDispatches, checkedAt: store.checkedAt, errors: store.errors,
    historyLinks: store.historyLinks, historyStarted: store.historyStarted,
});

// Fills every collection with one entry for p1/acme/app run 5, plus same-named entries of other profiles or repos.
function populated() {
    const store = new RunStore();
    const key = applyTo(store, 'p1', 'acme/app', run(5, 1)).key;
    const other = applyTo(store, 'p1', 'acme/other', run(6, 1)).key;
    applyTo(store, 'p2', 'acme/app', run(5, 1));
    for (const map of [store.pendingReruns, store.pendingCancels, store.pendingDispatches, store.checkedAt, store.details]) {
        map.set(key, { keep: true });
        map.set(other, { keep: true });
    }
    for (const repo of ['acme/app', 'acme/other']) {
        store.errors.set(profileKey('p1', repo), 'boom');
        store.historyLinks.set(profileKey('p1', repo), 'https://api.github.com/repositories/1/actions/runs?page=2');
        store.historyStarted.add(profileKey('p1', repo));
    }
    return { store, key, other };
}

test('applyRun creates a missing run and reports no advance', () => {
    const store = new RunStore();
    const result = applyTo(store, 'p1', 'Acme/App', run(1, 1, 'queued'));
    assert.deepEqual([result.advanced, result.downgraded, result.finished], [false, false, false]);
    assert.equal(store.countFor('p1', 'acme/app'), 1);
    assert.equal(store.runs.get(result.key).run.status, 'queued');
});

test('applyRun merges fields of the same attempt', () => {
    const store = new RunStore();
    const { key } = applyTo(store, 'p1', 'acme/app', run(1, 1));
    const merged = applyTo(store, 'p1', 'acme/app', run(1, 1, 'in_progress', { name: 'CI' }));
    assert.equal(merged.advanced, false);
    assert.equal(store.runs.get(key).run.name, 'CI');
});

test('applyRun ignores an older attempt and reports it as downgraded', () => {
    const store = new RunStore();
    const { key } = applyTo(store, 'p1', 'acme/app', run(1, 2));
    const result = applyTo(store, 'p1', 'acme/app', run(1, 1, 'completed'));
    assert.equal(result.downgraded, true);
    assert.equal(store.runs.get(key).run.run_attempt, 2);
    assert.equal(store.runs.get(key).run.status, 'in_progress');
});

test('applyRun on a new attempt reports advanced and resets the jobs of every detail', () => {
    const store = new RunStore();
    const { key } = applyTo(store, 'p1', 'acme/app', run(1, 1));
    store.details.set(key, { expanded: true, jobs: [{ id: 1 }], total: 1, loaded: true, attempt: 1, stale: false });
    const result = applyTo(store, 'p1', 'acme/app', run(1, 2));
    assert.equal(result.advanced, true);
    const detail = store.details.get(key);
    assert.deepEqual([detail.jobs, detail.total, detail.loaded, detail.attempt], [[], 0, false, 2]);
    assert.equal(detail.refreshAfterAttempt, true);
});

test('applyRun asks for a job refetch only for expanded details', () => {
    const store = new RunStore();
    const { key } = applyTo(store, 'p1', 'acme/app', run(1, 1));
    store.details.set(key, { expanded: false, jobs: [], loaded: true, attempt: 1, stale: false });
    applyTo(store, 'p1', 'acme/app', run(1, 2));
    assert.equal(store.details.get(key).refreshAfterAttempt, false);
});

test('applyRun while loading jobs keeps the stale marker and does not ask for a refetch', () => {
    const store = new RunStore();
    const { key } = applyTo(store, 'p1', 'acme/app', run(1, 1));
    store.details.set(key, { expanded: true, jobs: [{ id: 1 }], total: 1, loaded: true, attempt: 1, stale: true });
    const result = applyTo(store, 'p1', 'acme/app', run(1, 2), { loadingJobs: true });
    assert.equal(result.advanced, true);
    const detail = store.details.get(key);
    assert.deepEqual([detail.jobs, detail.loaded, detail.attempt, detail.stale], [[], false, 2, true]);
    assert.notEqual(detail.refreshAfterAttempt, true);
});

test('applyRun reports finished when an active run completes and refetches expanded details', () => {
    const store = new RunStore();
    const { key } = applyTo(store, 'p1', 'acme/app', run(1, 1));
    store.details.set(key, { expanded: true, permissionDenied: false, jobs: [], loaded: true, attempt: 1, stale: false });
    const result = applyTo(store, 'p1', 'acme/app', run(1, 1, 'completed'));
    assert.equal(result.finished, true);
    assert.equal(store.details.get(key).refreshAfterAttempt, true);
});

test('applyRun reports finished without a job refetch when permission was denied', () => {
    const store = new RunStore();
    const { key } = applyTo(store, 'p1', 'acme/app', run(1, 1));
    store.details.set(key, { expanded: true, permissionDenied: true, jobs: [], loaded: false, attempt: 1, stale: false });
    const result = applyTo(store, 'p1', 'acme/app', run(1, 1, 'completed'));
    assert.equal(result.finished, true);
    assert.notEqual(store.details.get(key).refreshAfterAttempt, true);
});

test('applyRun drops the pending cancel once the run is no longer active', () => {
    const store = new RunStore();
    const { key } = applyTo(store, 'p1', 'acme/app', run(1, 1));
    store.pendingCancels.set(key, { at: 1, inFlight: false });
    applyTo(store, 'p1', 'acme/app', run(1, 1, 'completed'));
    assert.equal(store.pendingCancels.has(key), false);
});

test('applyRun relabels name and repository spelling only when asked', () => {
    const store = new RunStore();
    const first = applyTo(store, 'p1', 'Acme/App', run(1, 1));
    store.applyRun({ profileId: 'p1', profileName: 'Renamed', repo: 'acme/app', run: run(1, 1) });
    assert.deepEqual([store.runs.get(first.key).profileName, store.runs.get(first.key).repo], ['P1', 'Acme/App']);
    store.applyRun({ profileId: 'p1', profileName: 'Renamed', repo: 'acme/app', run: run(1, 1) }, { relabel: true });
    assert.deepEqual([store.runs.get(first.key).profileName, store.runs.get(first.key).repo], ['Renamed', 'acme/app']);
});

test('keepRepos forgets only the unlisted repositories of that profile, ignoring case', () => {
    const { store, key, other } = populated();
    store.keepRepos('p1', ['ACME/APP']);
    for (const [name, map] of Object.entries(COLLECTIONS(store))) {
        assert.equal([...map.keys()].some((k) => parseKey(k).profileId === 'p1' && parseKey(k).repo === 'acme/other'), false, name);
    }
    assert.equal(store.runs.has(key), true);
    assert.equal(store.runs.has(other), false);
    assert.equal(store.errors.has(profileKey('p1', 'acme/app')), true);
    assert.equal(store.historyStarted.has(profileKey('p1', 'acme/app')), true);
    assert.equal(store.countFor('p2', 'acme/app'), 1);
});

test('dropProfile clears every collection for that profile and leaves another profile on the same repository', () => {
    const { store, key } = populated();
    store.dropProfile('p1');
    for (const [name, map] of Object.entries(COLLECTIONS(store))) {
        assert.equal([...map.keys()].some((k) => parseKey(k).profileId === 'p1'), false, name);
    }
    assert.equal(store.countFor('p2', 'acme/app'), 1);
    assert.equal(store.runs.has(key), false);
});

test('removeRun clears every map for that run only', () => {
    const { store, key } = populated();
    store.removeRun(key);
    for (const map of [store.runs, store.details, store.pendingReruns, store.pendingCancels, store.pendingDispatches, store.checkedAt]) {
        assert.equal(map.has(key), false);
    }
    assert.equal(store.countFor('p1', 'acme/other'), 1);
    assert.equal(store.countFor('p2', 'acme/app'), 1);
});

test('countFor counts only the named repository, not a longer name sharing its prefix', () => {
    const store = new RunStore();
    applyTo(store, 'p1', 'acme/app', run(1, 1));
    applyTo(store, 'p1', 'acme/app', run(2, 1));
    applyTo(store, 'p1', 'acme/application', run(3, 1));
    applyTo(store, 'p2', 'acme/app', run(4, 1));
    assert.equal(store.countFor('p1', 'acme/app'), 2);
    assert.equal(store.countFor('p1', 'ACME/APP'), 2);
    assert.equal(store.countFor('p1', 'acme/application'), 1);
    assert.equal(store.countFor('p1', 'acme/appl'), 0);
});

test('historyTargets skips finished repositories and filters by profile', () => {
    const store = new RunStore();
    store.historyLinks.set(profileKey('p1', 'acme/app'), 'https://api.github.com/repositories/1/actions/runs?page=2');
    store.historyLinks.set(profileKey('p1', 'acme/done'), null);
    store.historyLinks.set(profileKey('p2', 'acme/app'), 'https://api.github.com/repositories/1/actions/runs?page=2');
    assert.deepEqual(store.historyTargets('p1').map(([key]) => parseKey(key).repo), ['acme/app']);
    assert.deepEqual(store.historyTargets().map(([key]) => parseKey(key).profileId).sort(), ['p1', 'p2']);
});

test('runKey and profileKey keep profile, repository, and run apart', () => {
    assert.notEqual(runKey('p1', 'a/b', { id: 1 }), runKey('p1', 'a/b', { id: 2 }));
    assert.equal(runKey('p1', 'A/B', { id: 1 }), runKey('p1', 'a/b', { id: 1 }));
    assert.notEqual(profileKey('p1', 'a/b'), profileKey('p2', 'a/b'));
});

test('retryDispatch counts attempts, keeps the entry for 30 attempts and drops it on the 31st', () => {
    const store = new RunStore();
    const key = runKey('p1', 'acme/app', { id: 79 });
    let tracked = { runId: 79, at: 1 };
    for (let attempt = 1; attempt <= 30; attempt++) {
        store.retryDispatch(key, tracked);
        tracked = store.pendingDispatches.get(key);
        assert.deepEqual(tracked, { runId: 79, at: 1, attempts: attempt }, `attempt ${attempt}`);
    }
    store.retryDispatch(key, tracked);
    assert.equal(store.pendingDispatches.has(key), false);
});
