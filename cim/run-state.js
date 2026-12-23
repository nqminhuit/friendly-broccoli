(function (root, factory) {
    const node = typeof module !== 'undefined' && module.exports;
    const state = factory(node ? require('./github-rules.js') : root.CimGitHubRules);
    if (typeof module !== 'undefined' && module.exports) module.exports = state;
    root.CimRunState = state;
})(typeof globalThis !== 'undefined' ? globalThis : this, function ({ ACTIVE_RUN_STATUSES }) {
    const CANCEL_COOLDOWN_MS = 60000;
    const RERUN_WINDOW_MS = 30 * 86400000;
    // The first run plus GitHub's 50 reruns.
    const MAX_RUN_ATTEMPT = 51;
    const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out']);
    function attemptNumber(value) {
        if (value === null || value === undefined) return null;
        if (typeof value === 'string' && value.trim() === '') return null;
        const next = Number(value);
        if (!Number.isInteger(next) || next <= 0) return null;
        return next;
    }
    function isAttemptAdvance(previous, next) {
        const current = attemptNumber(previous);
        const incoming = attemptNumber(next);
        if (incoming === null) return false;
        if (current === null) return true;
        return incoming > current;
    }
    // Never downgrade a known higher attempt when delayed metadata returns lower.
    function mergeRunMetadata(current, incoming) {
        const previous = attemptNumber(current?.run_attempt);
        const next = attemptNumber(incoming?.run_attempt);
        if (previous !== null && next !== null && next < previous) return { run: current, advanced: false, downgraded: true };
        // Unknown incoming attempt must not wipe a known attempt, but other fields still merge.
        if (previous !== null && next === null && incoming && typeof incoming === 'object') {
            const rest = { ...incoming };
            delete rest.run_attempt;
            return { run: { ...current, ...rest, run_attempt: previous }, advanced: false, downgraded: false };
        }
        return { run: { ...current, ...incoming }, advanced: isAttemptAdvance(previous, next), downgraded: false };
    }
    // Why GitHub would refuse this rerun, or '' when it is allowed.
    function rerunBlockReason(run, { failedOnly = false, jobs = [], now }) {
        const created = Date.parse(run.created_at || '');
        if (Number.isFinite(created) && now - created > RERUN_WINDOW_MS) return 'Runs older than 30 days cannot be rerun.';
        if (ACTIVE_RUN_STATUSES.has(run.status)) return 'This run is still active.';
        if (Number(run.run_attempt) >= MAX_RUN_ATTEMPT) return 'GitHub allows at most 50 reruns.';
        if (run.status !== 'completed') return 'Only completed runs can be rerun.';
        const failed = FAILED_CONCLUSIONS.has(run.conclusion) || jobs.some((job) => FAILED_CONCLUSIONS.has(job.conclusion));
        return failedOnly && !failed ? 'No failed or timed-out jobs are available.' : '';
    }
    // A sent cancel may be repeated after a minute, never while it is still in flight.
    function canCancel(run, pendingCancel, now) {
        if (!ACTIVE_RUN_STATUSES.has(run?.status)) return false;
        return !pendingCancel || (!pendingCancel.inFlight && now - pendingCancel.at >= CANCEL_COOLDOWN_MS);
    }
    return { attemptNumber, isAttemptAdvance, mergeRunMetadata, rerunBlockReason, canCancel };
});
