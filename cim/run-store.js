(function (root, factory) {
    const node = typeof module !== 'undefined' && module.exports;
    const store = factory(node ? require('./run-state.js') : root.CimRunState, node ? require('./github-rules.js') : root.CimGitHubRules);
    if (node) module.exports = store;
    root.CimRunStore = store;
})(typeof globalThis !== 'undefined' ? globalThis : this, function ({ mergeRunMetadata }, { ACTIVE_RUN_STATUSES }) {
    const KEY_SEPARATOR = '\u0000';
    const DISPATCH_LOOKUP_ATTEMPTS = 30;
    const repoKey = (repo) => repo.toLocaleLowerCase('en-US');
    const profileKey = (profileId, repo) => `${profileId}${KEY_SEPARATOR}${repoKey(repo)}`;
    const runKey = (profileId, repo, run) => `${profileKey(profileId, repo)}${KEY_SEPARATOR}${run.id}`;
    // The repository comes back lowercased; runId is undefined for a repository key.
    function parseKey(key) {
        const [profileId, repo, runId] = key.split(KEY_SEPARATOR);
        return { profileId, repo, runId };
    }

    // keepStale leaves the stale marker of a fetch in progress; refetch asks the next poll to load an expanded run again.
    function resetJobs(detail, attempt, { keepStale = false, refetch = false } = {}) {
        detail.jobs = [];
        detail.total = 0;
        detail.loaded = false;
        detail.attempt = attempt;
        if (!keepStale) detail.stale = false;
        if (refetch) detail.refreshAfterAttempt = detail.expanded;
    }

    class RunStore {
        constructor() {
            // Keyed by runKey.
            this.runs = new Map();
            this.details = new Map();
            this.pendingReruns = new Map();
            this.pendingCancels = new Map();
            this.pendingDispatches = new Map();
            // When a run missing from the latest list was last fetched by ID.
            this.checkedAt = new Map();
            // Keyed by profileKey.
            this.errors = new Map();
            this.historyLinks = new Map();
            this.historyStarted = new Set();
        }

        countFor(profileId, repo) {
            const prefix = `${profileKey(profileId, repo)}${KEY_SEPARATOR}`;
            return [...this.runs.keys()].filter((key) => key.startsWith(prefix)).length;
        }

        // Repositories with older runs left to load, for one profile or for all.
        historyTargets(profileId) {
            return [...this.historyLinks].filter(([key, url]) => url && (!profileId || parseKey(key).profileId === profileId));
        }

        // relabel takes the profile name and repository spelling from this input; loadingJobs means the caller fetches jobs now.
        applyRun({ profileId, profileName, repo, run }, { relabel = false, loadingJobs = false } = {}) {
            const key = runKey(profileId, repo, run);
            let item = this.runs.get(key);
            let advanced = false;
            let finished = false;
            if (item) {
                const merged = mergeRunMetadata(item.run, run);
                if (merged.downgraded) return { key, advanced, downgraded: true, finished };
                advanced = merged.advanced;
                finished = ACTIVE_RUN_STATUSES.has(item.run.status) && merged.run.status === 'completed';
                item.run = merged.run;
                if (relabel) Object.assign(item, { profileName, repo });
            } else {
                item = { profileId, profileName, repo, run };
                this.runs.set(key, item);
            }
            if (!ACTIVE_RUN_STATUSES.has(item.run.status)) this.pendingCancels.delete(key);
            const detail = this.details.get(key);
            if (detail && advanced) resetJobs(detail, item.run.run_attempt ?? null, { keepStale: loadingJobs, refetch: !loadingJobs });
            // The last jobs fetched were from the active run; a denied fetch is not retried.
            if (detail?.expanded && finished && !detail.permissionDenied) detail.refreshAfterAttempt = true;
            return { key, advanced, downgraded: false, finished };
        }

        // Fresh dispatch IDs 404 while GitHub converges: retry a bounded number of times without suspending the repository.
        retryDispatch(key, tracked) {
            const attempts = (tracked.attempts || 0) + 1;
            if (attempts > DISPATCH_LOOKUP_ATTEMPTS) this.pendingDispatches.delete(key);
            else this.pendingDispatches.set(key, { ...tracked, attempts });
        }

        removeRun(key) {
            for (const map of [this.runs, this.details, this.pendingReruns, this.pendingCancels, this.pendingDispatches, this.checkedAt])
                map.delete(key);
        }

        dropProfile(profileId) {
            this.keepRepos(profileId, []);
        }

        // Forgets everything the profile holds for repositories that are not listed.
        keepRepos(profileId, repos) {
            const kept = new Set(repos.map(repoKey));
            const collections = [
                this.runs,
                this.details,
                this.pendingReruns,
                this.pendingCancels,
                this.pendingDispatches,
                this.checkedAt,
                this.errors,
                this.historyLinks,
                this.historyStarted,
            ];
            for (const collection of collections)
                for (const key of [...collection.keys()]) {
                    const parsed = parseKey(key);
                    if (parsed.profileId === profileId && !kept.has(parsed.repo)) collection.delete(key);
                }
        }
    }

    return { KEY_SEPARATOR, repoKey, profileKey, runKey, parseKey, resetJobs, RunStore };
});
