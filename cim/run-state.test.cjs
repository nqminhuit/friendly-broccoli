const test = require('node:test');
const assert = require('node:assert/strict');
const { rerunBlockReason, canCancel } = require('./run-state.js');

const DAY = 86400000;
const NOW = Date.UTC(2026, 0, 31);
const completed = (overrides = {}) => ({ status: 'completed', conclusion: 'success', run_attempt: 1, created_at: new Date(NOW).toISOString(), ...overrides });

test('rerun allows a run exactly 30 days old and refuses one millisecond older', () => {
    const exact = completed({ created_at: new Date(NOW - 30 * DAY).toISOString() });
    assert.equal(rerunBlockReason(exact, { now: NOW }), '');
    const older = completed({ created_at: new Date(NOW - 30 * DAY - 1).toISOString() });
    assert.equal(rerunBlockReason(older, { now: NOW }), 'Runs older than 30 days cannot be rerun.');
});

test('rerun allows attempt 50 and refuses attempt 51', () => {
    assert.equal(rerunBlockReason(completed({ run_attempt: 50 }), { now: NOW }), '');
    assert.equal(rerunBlockReason(completed({ run_attempt: 51 }), { now: NOW }), 'GitHub allows at most 50 reruns.');
});

test('rerun refuses active runs and runs that are not completed', () => {
    assert.equal(rerunBlockReason(completed({ status: 'in_progress', conclusion: null }), { now: NOW }), 'This run is still active.');
    assert.equal(rerunBlockReason(completed({ status: 'stale' }), { now: NOW }), 'Only completed runs can be rerun.');
});

test('failed-only rerun needs a failed or timed-out job, or a failed run when no jobs are loaded', () => {
    const failedOnly = (run, jobs) => rerunBlockReason(run, { failedOnly: true, jobs, now: NOW });
    assert.equal(failedOnly(completed(), [{ conclusion: 'success' }]), 'No failed or timed-out jobs are available.');
    assert.equal(failedOnly(completed(), [{ conclusion: 'failure' }]), '');
    assert.equal(failedOnly(completed(), [{ conclusion: 'timed_out' }]), '');
    assert.equal(failedOnly(completed({ conclusion: 'failure' }), []), '');
    assert.equal(failedOnly(completed(), []), 'No failed or timed-out jobs are available.');
});

test('cancel is offered only for active runs', () => {
    assert.equal(canCancel({ status: 'in_progress' }, null, 0), true);
    assert.equal(canCancel({ status: 'completed' }, null, 0), false);
    assert.equal(canCancel(null, null, 0), false);
});

test('cancel is blocked while a cancel is in flight', () => {
    assert.equal(canCancel({ status: 'queued' }, { at: 0, inFlight: true }, 120000), false);
});

test('cancel is repeatable only at exactly 60 seconds after a sent cancel', () => {
    const sent = { at: 1000, inFlight: false };
    const run = { status: 'in_progress' };
    assert.equal(canCancel(run, sent, 1000 + 59999), false);
    assert.equal(canCancel(run, sent, 1000 + 60000), true);
});
