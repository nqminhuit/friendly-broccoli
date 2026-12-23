(() => {
    const settingsStore = new CimSettings.SettingsStore(chrome.storage);
    const runStore = new CimRunStore.RunStore();
    const $ = (id) => document.getElementById(id);
    const ALL = 'all';
    const COMPLETED = 'completed';
    const SHOW = 'show';
    const HIDE = 'hide';
    const FILTERS_KEY = 'cim.filters';
    const FILTER_SELECTS = { profile: 'profile-filter', repo: 'repo-filter', workflow: 'workflow-filter', branch: 'branch-filter' };
    const CANCELLED = 'cancelled';
    const WORKFLOW_RUN = 'Workflow run';
    const RERUN_PENDING = 'Rerun requested—waiting for new attempt.';
    const RERUN_UNCERTAIN = 'Request may have been accepted; check GitHub before retrying.';
    const CANCEL_REQUESTED = 'Cancel requested';
    const { isAttemptAdvance: attemptAdvance, rerunBlockReason, canCancel } = globalThis.CimRunState;
    const { repoKey, profileKey, runKey, parseKey, resetJobs } = globalThis.CimRunStore;
    const { ACTIVE_RUN_STATUSES: activeStates, safeGitHubUrl } = globalThis.CimGitHubRules;
    const state = {
        profiles: [],
        selected: '',
        editingId: null,
        profileFilter: ALL,
        clients: new Map(),
        operations: new Set(),
        detailOperations: new Map(),
        pinOperations: new Map(),
        loading: false,
        initialLoading: false,
        epoch: 0,
        settingsBusy: false,
        writeBusy: false,
        dispatchController: null,
    };
    const monitor = new CimMonitor.ForegroundMonitor({
        cycle: refreshLatest,
        onCycle: (error, result) => {
            state.initialLoading = false;
            if (error) setFeedback(`${error.message} Previous successful results are kept.`, 'error');
            else {
                setFeedback('', '');
                for (const [key, item] of result.results) {
                    if (item.error && item.error.kind !== CANCELLED) runStore.errors.set(key, item.error.message);
                    else if (!item.error) runStore.errors.delete(key);
                }
                update();
            }
            dropPendingFilters();
            updateMonitorLabel();
        },
        isVisible: () => document.visibilityState === 'visible',
    });

    function setFeedback(message, kind = '') {
        const target = $('feedback');
        target.textContent = message;
        target.className = `feedback ${kind}`;
        target.hidden = !message;
    }
    function setSettingsMessage(message, kind = '') {
        const target = $('settings-message');
        target.textContent = message;
        target.className = `settings-message ${kind}`;
    }
    const MONITOR_OK = 'Monitoring while open';
    // Healthy state shows only a dot (text kept for title and screen readers); actionable states keep visible text.
    function setMonitorLabel(label, healthy) {
        const element = $('monitor-label');
        const dot = document.createElement('span');
        dot.className = 'monitor-dot';
        dot.setAttribute('aria-hidden', 'true');
        const words = document.createElement('span');
        words.className = healthy ? 'visually-hidden' : 'monitor-text';
        words.textContent = label;
        element.replaceChildren(dot, words);
        element.classList.toggle('healthy', healthy);
        if (healthy) element.title = label;
        else element.removeAttribute('title');
    }
    function reportStorageError(message) {
        setFeedback(message, 'error');
        setMonitorLabel('Settings storage error', false);
    }
    function currentProfiles() {
        return state.profiles.filter((profile) => profile.token && profile.repos.length);
    }
    function readStatusMenu() {
        const checkedInputs = [...document.querySelectorAll('#status-menu input[type=checkbox]:checked')];
        return {
            mode: document.querySelector('#status-menu input[name=status-mode]:checked')?.value === HIDE ? HIDE : SHOW,
            checked: new Set(checkedInputs.map((input) => input.value)),
            labels: checkedInputs.map((input) => input.parentElement.textContent.trim()),
        };
    }
    // No checked status means everything is visible.
    function matchesStatus(run, mode, checked) {
        if (!checked.size) return true;
        const hit =
            (checked.has('active') && activeStates.has(run.status)) || (run.status === COMPLETED && checked.has(statusOf(run).conclusion));
        return hit !== (mode === HIDE);
    }
    // Saved select values wait here until a matching option exists; a manual change drops the entry.
    const pendingFilters = {};
    function saveFilters() {
        try {
            const saved = {};
            for (const [key, id] of Object.entries(FILTER_SELECTS)) saved[key] = pendingFilters[key] ?? $(id).value;
            const { mode, checked } = readStatusMenu();
            localStorage.setItem(FILTERS_KEY, JSON.stringify({ ...saved, statusMode: mode, statuses: [...checked] }));
        } catch {
            /* Filters just are not remembered. */
        }
    }
    // Saved values only apply during the first load; leftovers would be unclearable and could apply unexpectedly later.
    function dropPendingFilters() {
        if (!Object.keys(pendingFilters).length) return;
        for (const key of Object.keys(pendingFilters)) delete pendingFilters[key];
        update();
        saveFilters();
    }
    function restoreFilters() {
        let saved = null;
        try {
            saved = JSON.parse(localStorage.getItem(FILTERS_KEY));
        } catch {
            /* Corrupt data falls back to defaults. */
        }
        if (!saved || typeof saved !== 'object') return;
        for (const key of Object.keys(FILTER_SELECTS))
            if (typeof saved[key] === 'string' && saved[key] !== ALL) pendingFilters[key] = saved[key];
        const statuses = Array.isArray(saved.statuses) ? saved.statuses : [];
        for (const input of document.querySelectorAll('#status-menu input[type=checkbox]')) input.checked = statuses.includes(input.value);
        const modeInput = document.querySelector(`#status-menu input[name=status-mode][value=${saved.statusMode === HIDE ? HIDE : SHOW}]`);
        modeInput.checked = true;
        updateStatusMenu();
    }
    function onFilterChange(key) {
        delete pendingFilters[key];
        saveFilters();
        update();
    }
    function updateStatusMenu() {
        const { mode, labels } = readStatusMenu();
        const verb = mode === HIDE ? 'Hide' : 'Show';
        $('status-menu').querySelector('summary').textContent = !labels.length
            ? 'All statuses'
            : labels.length <= 2
              ? `${verb}: ${labels.join(', ')}`
              : `${verb} ${labels.length} statuses`;
    }
    function workflowName(run) {
        return run.name || run.display_title || WORKFLOW_RUN;
    }
    function branchName(run) {
        return run.head_branch || 'Unknown';
    }
    function statusOf(run) {
        if (run.status === COMPLETED) {
            const conclusion = run.conclusion || 'unknown';
            const labels = {
                success: 'Success',
                failure: 'Failure',
                cancelled: 'Cancelled',
                timed_out: 'Timed out',
                skipped: 'Skipped',
                neutral: 'Neutral',
                action_required: 'Action required',
            };
            return {
                label: labels[conclusion] || `Completed · ${conclusion.replaceAll('_', ' ')}`,
                kind: conclusion === 'success' ? 'success' : conclusion === 'failure' || conclusion === 'timed_out' ? 'failure' : 'neutral',
                conclusion,
            };
        }
        const labels = { in_progress: 'Running', queued: 'Queued', waiting: 'Waiting', pending: 'Pending', requested: 'Requested' };
        return {
            label: labels[run.status] || 'Status unavailable',
            kind: activeStates.has(run.status) ? 'active' : 'neutral',
            conclusion: '',
        };
    }
    function dateLabel(value) {
        if (!value) return 'Time unavailable';
        const date = new Date(value);
        return Number.isNaN(date.valueOf())
            ? 'Time unavailable'
            : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
    }
    function durationLabel(run) {
        if (!run.run_started_at || !run.updated_at) return '';
        const start = Date.parse(run.run_started_at),
            end = run.status === COMPLETED ? Date.parse(run.updated_at) : Date.now();
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
        const minutes = Math.floor((end - start) / 60000);
        return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    }
    function text(parent, tag, value, className = '') {
        const node = document.createElement(tag);
        node.textContent = value ?? '';
        if (className) node.className = className;
        parent.append(node);
        return node;
    }
    const ROW_CONTROLS =
        'a, button, input, select, textarea, summary, label, [role="button"], [role="link"], [tabindex], [contenteditable]:not([contenteditable="false"])';
    function plainClick(event) {
        return (
            !event.defaultPrevented &&
            event.button === 0 &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.shiftKey &&
            !event.altKey &&
            (event.detail === 0 || window.getSelection()?.isCollapsed !== false)
        );
    }
    function readFilters() {
        return {
            search: $('search').value.trim().toLocaleLowerCase(),
            repo: $('repo-filter').value,
            workflow: $('workflow-filter').value,
            branch: $('branch-filter').value,
            status: readStatusMenu(),
        };
    }
    // Everything but the profile filter, which also scopes the summary and the filter options.
    function matchesFilters({ repo, profileName, run }, filters) {
        const haystack = [repo, profileName, run.name, run.display_title, run.head_branch, run.event, run.actor?.login]
            .join(' ')
            .toLocaleLowerCase();
        return (
            (!filters.search || haystack.includes(filters.search)) &&
            (filters.repo === ALL || repo === filters.repo) &&
            (filters.workflow === ALL || workflowName(run) === filters.workflow) &&
            (filters.branch === ALL || branchName(run) === filters.branch) &&
            matchesStatus(run, filters.status.mode, filters.status.checked)
        );
    }
    // Remembered choices wait until their option exists.
    function restorePendingFilters() {
        if (!Object.keys(pendingFilters).length) return;
        if (state.profiles.some((profile) => profile.id === pendingFilters.profile)) {
            state.profileFilter = pendingFilters.profile;
            delete pendingFilters.profile;
        }
        drawFilterOptions();
        for (const [key, id] of Object.entries(FILTER_SELECTS))
            if (key !== 'profile' && [...$(id).options].some((option) => option.value === pendingFilters[key])) {
                $(id).value = pendingFilters[key];
                delete pendingFilters[key];
            }
    }
    // For changes to what is visible; plain redraws call render().
    function update() {
        restorePendingFilters();
        reconcileDetails(render());
    }
    // Draws the dashboard and returns the keys of the runs on screen.
    function render() {
        const list = $('run-list');
        const focusKey = document.activeElement?.dataset?.focusKey;
        const profiles = currentProfiles();
        $('setup-empty').hidden = profiles.length > 0;
        $('dashboard-content').hidden = profiles.length === 0;
        drawFilterOptions();
        const chosen = state.profileFilter;
        const entries = [...runStore.runs.entries()]
            .filter(([, item]) => chosen === ALL || item.profileId === chosen)
            .sort(
                (a, b) =>
                    Date.parse(b[1].run.created_at || '') - Date.parse(a[1].run.created_at || '') ||
                    String(a[1].run.id).localeCompare(String(b[1].run.id))
            );
        const active = entries.filter(([, item]) => activeStates.has(item.run.status)).length;
        $('summary').replaceChildren();
        for (const [number, label] of [
            [entries.length, 'loaded runs'],
            [active, 'active'],
        ]) {
            const item = document.createElement('span');
            const strong = text(item, 'strong', String(number));
            strong.setAttribute('aria-label', `${number} ${label}`);
            item.append(document.createTextNode(label));
            $('summary').append(item);
        }
        $('history-note').textContent =
            profiles
                .flatMap((profile) =>
                    profile.repos.map((repo) => `${profile.name} · ${repo}: ${runStore.countFor(profile.id, repo)} loaded`)
                )
                .join(' · ') + '. Latest 30 per repository load first; use Load older runs to browse further.';
        const errors = $('repo-errors');
        errors.replaceChildren();
        for (const [key, message] of runStore.errors) {
            const { profileId, repo } = parseKey(key);
            const profile = state.profiles.find((item) => item.id === profileId);
            if (profile) text(errors, 'div', `${profile.name} · ${repo}: ${message}`, 'repo-error');
        }
        const filters = readFilters();
        list.replaceChildren();
        if (!entries.length && state.initialLoading) text(list, 'div', 'Loading workflow runs…', 'history-note');
        const shown = entries.filter(([, item]) => matchesFilters(item, filters));
        for (const [key, item] of shown) {
            const { run, repo, profileName } = item;
            const status = statusOf(run);
            const card = document.createElement('article');
            card.className = 'run-card';
            const titleValue = run.display_title || run.name || WORKFLOW_RUN;
            const statusNode = document.createElement('div');
            statusNode.className = `run-status status-${status.kind}`;
            const icon = document.createElement('span');
            icon.className = 'status-icon';
            icon.setAttribute('aria-hidden', 'true');
            statusNode.append(icon);
            text(statusNode, 'span', status.label, 'run-status-label');
            const identity = document.createElement('div');
            identity.className = 'run-identity';
            text(identity, 'span', profileName, 'profile-badge').title = profileName;
            text(identity, 'span', repo, 'run-repo').title = repo;
            const title = text(card, 'button', titleValue, 'run-title run-toggle');
            title.type = 'button';
            title.title = titleValue;
            const branchValue = run.head_branch || 'Branch unavailable';
            const branch = text(card, 'div', branchValue, 'run-branch');
            branch.title = branchValue;
            const runNumber = text(card, 'div', `#${run.run_number ?? '—'}`, 'run-number');
            const timeValue = dateLabel(run.created_at);
            const time = text(card, 'time', timeValue, 'run-time');
            time.dateTime = run.created_at || '';
            time.title = run.created_at
                ? `${run.created_at}${Number.isNaN(Date.parse(run.created_at)) ? ' (invalid timestamp)' : ''}`
                : 'Timestamp unavailable';
            const detail = runStore.details.get(key);
            const pending = runStore.pendingReruns.get(key);
            if (pending) {
                const pendingNode = text(statusNode, 'span', pending.ambiguous ? 'Rerun uncertain' : 'Rerun pending', 'rerun-pending');
                pendingNode.title = pending.message;
            }
            const cancel = runStore.pendingCancels.get(key);
            if (cancel && !cancel.inFlight) text(statusNode, 'span', CANCEL_REQUESTED, 'rerun-pending');
            const actions = document.createElement('div');
            actions.className = 'run-actions';
            if (activeStates.has(run.status)) {
                const cancelButton = document.createElement('button');
                cancelButton.type = 'button';
                cancelButton.className = 'button quiet cancel-run';
                cancelButton.dataset.focusKey = `${key}:cancel`;
                cancelButton.setAttribute('aria-label', `Cancel run ${titleValue}`);
                cancelButton.textContent = cancel?.inFlight ? 'Cancelling…' : 'Cancel';
                cancelButton.disabled = !canCancel(run, cancel, Date.now());
                cancelButton.addEventListener('click', () => cancelRun(item));
                actions.append(cancelButton);
            }
            const githubUrl = safeGitHubUrl(run.html_url);
            const linkCell = document.createElement('div');
            linkCell.className = 'run-link';
            if (githubUrl) {
                const link = document.createElement('a');
                link.href = githubUrl;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                link.textContent = 'GitHub ↗';
                link.title = 'Open run on GitHub';
                link.dataset.focusKey = `${key}:github`;
                linkCell.append(link);
            }
            const panel = document.createElement('section');
            panel.className = 'run-details';
            panel.hidden = detail?.expanded !== true;
            panel.id = `cim-run-details-${encodeURIComponent(key)}`;
            title.dataset.focusKey = `${key}:toggle`;
            title.setAttribute('aria-expanded', String(detail?.expanded === true));
            title.setAttribute('aria-controls', panel.id);
            title.setAttribute('aria-label', `${detail?.expanded ? 'Hide' : 'Show'} jobs and steps for ${titleValue}`);
            title.addEventListener('click', (event) => {
                if (plainClick(event)) toggleDetails(key);
            });
            card.addEventListener('click', (event) => {
                if (!plainClick(event) || event.target.closest('.run-details') || event.target.closest(ROW_CONTROLS)) return;
                title.focus({ preventScroll: true });
                title.click();
            });
            if (detail?.expanded) renderDetails(panel, item, detail);
            card.prepend(statusNode, identity);
            card.append(runNumber, time, actions, linkCell, panel);
            list.append(card);
        }
        if (focusKey) {
            const focused = [...list.querySelectorAll('[data-focus-key]')].find((node) => node.dataset.focusKey === focusKey);
            if (focused && !focused.disabled) focused.focus({ preventScroll: true });
            else focused?.closest('.run-card')?.querySelector('.run-toggle')?.focus({ preventScroll: true });
        }
        $('no-runs').hidden = entries.length > 0 || state.initialLoading || runStore.errors.size > 0;
        $('filtered-empty').hidden = shown.length > 0 || entries.length === 0;
        const older = runStore.historyTargets(chosen === ALL ? null : chosen);
        $('older').disabled = !older.length || state.loading;
        $('older').textContent = state.loading ? 'Loading…' : 'Load older runs';
        return shown.map(([key]) => key);
    }
    function jobState(job) {
        return job.conclusion || job.status || 'unknown';
    }
    const STEP_FAILURES = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required']);
    function stepTone(step) {
        return step.status === 'in_progress'
            ? 'step-current'
            : step.conclusion === 'success'
              ? 'step-success'
              : STEP_FAILURES.has(step.conclusion)
                ? 'step-failure'
                : step.conclusion
                  ? 'step-skipped'
                  : 'step-pending';
    }
    function durationFor(started, completed) {
        const start = Date.parse(started || ''),
            end = Date.parse(completed || '');
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
        const seconds = Math.floor((end - start) / 1000);
        return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    }
    function renderDetails(panel, item, detail) {
        const run = item.run;
        const metadata = document.createElement('div');
        metadata.className = 'detail-meta';
        const duration = durationLabel(run);
        for (const [label, value] of [
            ['Event', run.event || 'Event unavailable'],
            ['Actor', run.actor?.login || 'Unknown actor'],
            ['Attempt', String(run.run_attempt ?? '—')],
            ['Created', dateLabel(run.created_at)],
            ['Updated', dateLabel(run.updated_at)],
            ['Duration', duration || 'Duration unavailable'],
        ]) {
            const field = document.createElement('span');
            const exact = label === 'Created' ? run.created_at : label === 'Updated' ? run.updated_at : '';
            text(field, 'strong', `${label}: `);
            const valueNode = text(field, 'span', value);
            if (exact) valueNode.title = exact;
            metadata.append(field);
        }
        panel.append(metadata);
        const head = document.createElement('div');
        head.className = 'detail-heading';
        const jobs = detail.jobs || [];
        // Refresh status stays in the heading so the job list below never shifts.
        const jobStatus = detail.loading
            ? detail.stale
                ? 'Loading jobs… — previous details may be stale'
                : 'Loading jobs…'
            : `${jobs.length} of ${detail.total || jobs.length} jobs loaded`;
        text(head, 'strong', jobStatus, 'detail-job-status').title = jobStatus;
        const refreshButton = document.createElement('button');
        refreshButton.type = 'button';
        refreshButton.className = 'button quiet';
        refreshButton.textContent = 'Refresh details';
        refreshButton.dataset.focusKey = `${runKey(item.profileId, item.repo, item.run)}:refresh`;
        refreshButton.disabled = detail.loading;
        refreshButton.addEventListener('click', () => {
            detail.permissionDenied = false;
            void loadDetails(runKey(item.profileId, item.repo, item.run), true);
        });
        head.append(refreshButton);
        panel.append(head);
        if (detail.error) text(panel, 'p', `${detail.stale ? 'Showing stale details. ' : ''}${detail.error}`, 'detail-error');
        const key = runKey(item.profileId, item.repo, item.run);
        const tracked = runStore.pendingReruns.get(key);
        if (tracked) text(panel, 'p', tracked.message, 'rerun-pending');
        // A cached empty snapshot stays on screen while it refreshes; only an unresolved
        // first fetch (nothing loaded yet) has to withhold the empty notice.
        if ((!detail.loading || detail.loaded) && !detail.error && jobs.length === 0)
            text(panel, 'p', 'No jobs were returned for this run attempt.', 'detail-empty');
        for (const job of jobs) {
            const box = document.createElement('article');
            box.className = 'job-card';
            const title = document.createElement('div');
            title.className = 'job-title';
            const href = safeGitHubUrl(job.html_url);
            if (href) {
                const link = document.createElement('a');
                link.href = href;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                link.textContent = job.name || 'Unnamed job';
                link.dataset.focusKey = `${runKey(item.profileId, item.repo, item.run)}:job:${job.id}`;
                title.append(link);
            } else text(title, 'strong', job.name || 'Unnamed job');
            text(title, 'span', jobState(job), 'job-status');
            const duration = durationFor(job.started_at, job.completed_at);
            if (duration) text(title, 'span', duration, 'job-duration');
            if (job.runner_name) text(title, 'span', `Runner: ${job.runner_name}`, 'job-runner');
            box.append(title);
            const steps = Array.isArray(job.steps) ? job.steps : [];
            if (steps.length) {
                const list = document.createElement('ol');
                list.className = 'step-list';
                for (const step of steps) {
                    const line = document.createElement('li');
                    const stepStatus = step.conclusion || step.status || 'unknown';
                    const stepName = step.name || 'Unnamed step';
                    text(line, 'span', stepName, 'step-name').title = stepName;
                    text(line, 'span', stepStatus, `step-status ${stepTone(step)}`);
                    // Always emit the duration cell so every row keeps the same three columns.
                    text(line, 'span', durationFor(step.started_at, step.completed_at), 'step-duration');
                    list.append(line);
                }
                box.append(list);
            }
            panel.append(box);
        }
        const controls = document.createElement('div');
        controls.className = 'rerun-controls';
        for (const [failedOnly, label] of [
            [false, 'Re-run all jobs'],
            [true, 'Re-run failed jobs'],
        ]) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'button quiet';
            button.textContent = label;
            button.dataset.focusKey = `${key}:${failedOnly ? 'failed' : 'all'}`;
            const reason = rerunBlockReason(run, { failedOnly, jobs, now: Date.now() });
            const blocked = Boolean(tracked) || detail.rerunBusy;
            button.disabled = Boolean(reason || blocked);
            if (reason || tracked) button.title = reason || 'Waiting for GitHub to confirm a new attempt.';
            button.addEventListener('click', () => rerun(item, failedOnly));
            controls.append(button);
            if (reason) text(controls, 'span', reason, 'rerun-reason');
        }
        if (tracked?.ambiguous) {
            const acknowledge = document.createElement('button');
            acknowledge.type = 'button';
            acknowledge.className = 'button quiet';
            acknowledge.dataset.focusKey = `${key}:acknowledge`;
            acknowledge.textContent = 'I checked GitHub; allow another request';
            acknowledge.addEventListener('click', () => {
                detail.rerunBusy = false;
                runStore.pendingReruns.delete(key);
                render();
            });
            controls.append(acknowledge);
        }
        panel.append(controls);
    }
    function reconcileDetails(visibleKeys) {
        const visible = new Set(visibleKeys);
        state.visibleKeys = visible;
        // Abort hidden job fetches but keep pending exact-ID tracking; clear stale loading UI.
        for (const key of state.detailOperations.keys()) if (!visible.has(key)) abortDetails(key);
    }
    function abortDetails(key) {
        const op = state.detailOperations.get(key);
        if (!op) return;
        op.controller.abort();
        state.detailOperations.delete(key);
        const detail = runStore.details.get(key);
        if (detail) detail.loading = false;
    }
    // Detail and pin operations are forgotten at once; the others remove themselves when they settle.
    function abortOperations(matches = () => true) {
        for (const op of state.operations) if (matches(op)) op.controller.abort();
        for (const [key, op] of state.detailOperations) if (matches(op)) abortDetails(key);
        for (const [key, op] of state.pinOperations)
            if (matches(op)) {
                op.controller.abort();
                state.pinOperations.delete(key);
            }
    }
    function toggleDetails(key) {
        const detail = runStore.details.get(key) || {
            expanded: false,
            jobs: [],
            total: 0,
            attempt: null,
            loading: false,
            error: '',
        };
        detail.expanded = !detail.expanded;
        runStore.details.set(key, detail);
        if (detail.expanded) void loadDetails(key, true);
        else {
            abortDetails(key);
            detail.loading = false;
        }
        render();
    }
    // Returns how many GitHub requests it made, for the poll's request budget.
    async function loadDetails(key, force = false) {
        const live = runStore.runs.get(key),
            detail = runStore.details.get(key);
        if (
            !live ||
            !detail?.expanded ||
            (detail.permissionDenied && !runStore.pendingReruns.get(key) && !activeStates.has(live.run.status)) ||
            document.visibilityState !== 'visible' ||
            state.detailOperations.has(key)
        )
            return 0;
        if (!force && detail.loaded && !runStore.pendingReruns.get(key) && !activeStates.has(live.run.status)) return 0;
        const profile = state.profiles.find((candidate) => candidate.id === live.profileId),
            entry = profile && clientFor(profile);
        if (!profile || !entry || !entry.client.canRequest(Date.now()) || entry.suspendedRepos.has(repoKey(live.repo))) return 0;
        const target = { profileId: live.profileId, token: profile.token, repo: live.repo, runId: live.run.id };
        const controller = new AbortController(),
            op = { controller, profileId: target.profileId, token: target.token, repo: target.repo, runId: target.runId };
        state.detailOperations.set(key, op);
        detail.loading = true;
        detail.error = '';
        detail.stale = Boolean(detail.loaded);
        render();
        const [owner, repo] = target.repo.split('/');
        // Independent operations use target credential ownership, never the global settings epoch.
        const current = () => {
            if (controller.signal.aborted || state.detailOperations.get(key) !== op) return false;
            if (state.clients.get(target.profileId) !== entry || entry.token !== target.token) return false;
            const item = runStore.runs.get(key);
            return Boolean(
                item && item.profileId === target.profileId && item.repo === target.repo && String(item.run.id) === String(target.runId)
            );
        };
        let requests = 0;
        try {
            requests++;
            const metadata = await entry.client.getRun(owner, repo, target.runId, { signal: controller.signal });
            if (!current()) return requests;
            const { downgraded } = runStore.applyRun(
                { profileId: target.profileId, profileName: live.profileName, repo: target.repo, run: metadata },
                { loadingJobs: true }
            );
            const attempt = downgraded ? detail.attempt : (metadata.run_attempt ?? detail.attempt);
            if (attemptAdvance(detail.attempt, attempt)) resetJobs(detail, attempt, { keepStale: true });
            else if (detail.attempt === null || detail.attempt === undefined) detail.attempt = attempt;
            const tracked = runStore.pendingReruns.get(key);
            const pendingAttempt = tracked?.baseAttempt;
            const hasPending = Boolean(tracked);
            if (hasPending && pendingAttempt !== undefined && pendingAttempt !== null && !attemptAdvance(pendingAttempt, attempt)) {
                resetJobs(detail, detail.attempt);
                return requests;
            }
            if (hasPending && attemptAdvance(pendingAttempt, attempt) && detail.permissionDenied) {
                runStore.pendingReruns.delete(key);
                detail.error = 'A new attempt started, but GitHub denied access to its job details.';
                return requests;
            }
            if (detail.permissionDenied && !hasPending) return requests;
            const expectedAttempt = detail.attempt;
            const fetchingActive = activeStates.has(runStore.runs.get(key).run.status);
            const pages = new Set(),
                jobs = new Map();
            let url = null,
                total = 0;
            do {
                // The client builds the first page; a repeated next link would loop forever.
                if (url && pages.has(url)) throw new Error('GitHub returned a repeated jobs page; details are incomplete.');
                if (url) pages.add(url);
                const options = { url, signal: controller.signal };
                requests++;
                const result = expectedAttempt
                    ? await entry.client.listAttemptJobs(owner, repo, target.runId, expectedAttempt, options)
                    : await entry.client.listLatestJobs(owner, repo, target.runId, options);
                // Drop old-attempt pages that finished after a newer attempt invalidated them.
                if (!current() || detail.attempt !== expectedAttempt) return requests;
                total = Math.max(total, result.total);
                for (const job of result.jobs) if (job?.id !== undefined) jobs.set(job.id, job);
                url = result.links.next || null;
            } while (url);
            if (!current() || detail.attempt !== expectedAttempt) return requests;
            detail.jobs = [...jobs.values()];
            detail.total = Math.max(total, detail.jobs.length);
            detail.loaded = true;
            detail.stale = false;
            detail.error = '';
            // A run that finished during this fetch still needs its final jobs.
            detail.refreshAfterAttempt = fetchingActive && !activeStates.has(runStore.runs.get(key).run.status);
            if (hasPending && attemptAdvance(pendingAttempt, detail.attempt)) runStore.pendingReruns.delete(key);
        } catch (error) {
            if (current() && error.kind !== CANCELLED) {
                detail.error = error.message || 'Could not load run details.';
                if (error.kind === 'permission' || error.kind === 'not-found') {
                    detail.permissionDenied = true;
                    detail.refreshAfterAttempt = false;
                }
            }
        } finally {
            if (state.detailOperations.get(key) === op) {
                state.detailOperations.delete(key);
                detail.loading = false;
                if (runStore.details.get(key) === detail) render();
            }
        }
        return requests;
    }
    async function rerun(item, failedOnly) {
        const key = runKey(item.profileId, item.repo, item.run),
            detail = runStore.details.get(key),
            profile = state.profiles.find((candidate) => candidate.id === item.profileId);
        if (
            !detail ||
            detail.rerunBusy ||
            runStore.pendingReruns.has(key) ||
            !profile ||
            document.visibilityState !== 'visible' ||
            rerunBlockReason(item.run, { failedOnly, jobs: detail.jobs, now: Date.now() })
        )
            return;
        const target = {
            profileId: profile.id,
            token: profile.token,
            repo: item.repo,
            runId: item.run.id,
            attempt: item.run.run_attempt,
            run: { ...item.run },
        };
        const warning = `Request ${failedOnly ? 'failed jobs' : 'all jobs'} to rerun?\n\n${profile.name} · ${target.repo}\n${workflowName(target.run)} · ${target.run.head_branch || 'ref unavailable'} · ${target.run.head_sha || 'commit unavailable'}\n\nGitHub reruns use the original actor's workflow privileges and may incur Actions usage charges.`;
        if (!confirm(warning)) return;
        const entry = clientFor(profile),
            controller = new AbortController(),
            op = { profileId: target.profileId, controller };
        // Ownership (credential/target) is separate from signal cancellation so a sent POST stays uncertain.
        const owned = () => state.clients.get(target.profileId) === entry && entry.token === target.token;
        const PROFILE_CHANGED = 'The selected profile changed. Reopen the run before retrying.';
        const track = (ambiguous) => {
            runStore.pendingReruns.set(key, {
                profileId: target.profileId,
                repo: target.repo,
                runId: target.runId,
                baseAttempt: target.attempt,
                token: target.token,
                ambiguous,
                message: ambiguous ? RERUN_UNCERTAIN : RERUN_PENDING,
            });
            resetJobs(detail, detail.attempt);
        };
        detail.rerunBusy = true;
        state.operations.add(op);
        render();
        try {
            if (!owned()) throw new Error(PROFILE_CHANGED);
            await entry.client.rerun(target.repo.split('/')[0], target.repo.split('/')[1], target.runId, failedOnly, {
                signal: controller.signal,
            });
            if (!owned()) return;
            if (controller.signal.aborted) {
                // Confirmed send raced with hide: keep uncertain until the user verifies.
                if (runStore.details.get(key) === detail) {
                    detail.rerunBusy = false;
                    track(true);
                }
                return;
            }
            detail.rerunBusy = false;
            track(false);
            void loadDetails(key, true);
        } catch (error) {
            // Replaced or removed target discards its private UI; unrelated profiles stay owned.
            if (!owned()) {
                if (runStore.details.get(key) === detail) {
                    detail.rerunBusy = false;
                    render();
                }
                return;
            }
            if (runStore.details.get(key) !== detail) return;
            detail.rerunBusy = false;
            if (error.ambiguous) track(true);
            else if (error.kind !== CANCELLED) detail.error = error.message;
        } finally {
            done(op);
            if (runStore.details.get(key) === detail) render();
        }
    }
    async function cancelRun(item) {
        const key = runKey(item.profileId, item.repo, item.run),
            profile = state.profiles.find((candidate) => candidate.id === item.profileId),
            live = runStore.runs.get(key)?.run;
        if (!profile || document.visibilityState !== 'visible' || !canCancel(live, runStore.pendingCancels.get(key), Date.now())) return;
        const warning = `Cancel this run?\n\n${profile.name} · ${item.repo}\n${workflowName(live)} · ${live.head_branch || 'ref unavailable'} · #${live.run_number ?? '—'}\n\nSteps with if: always() still run before it stops.`;
        if (!confirm(warning)) return;
        const entry = clientFor(profile),
            controller = new AbortController(),
            op = { profileId: profile.id, controller },
            token = profile.token;
        const owned = () => state.clients.get(profile.id) === entry && entry.token === token;
        const tracked = { profileId: profile.id, repo: item.repo, runId: live.id, token, at: Date.now(), inFlight: true };
        runStore.pendingCancels.set(key, tracked);
        state.operations.add(op);
        render();
        try {
            await entry.client.cancelRun(item.repo.split('/')[0], item.repo.split('/')[1], live.id, { signal: controller.signal });
            if (!owned()) return;
            if (runStore.pendingCancels.get(key) === tracked) {
                tracked.inFlight = false;
                tracked.at = Date.now();
            }
            void monitor.refresh();
        } catch (error) {
            if (runStore.pendingCancels.get(key) === tracked) runStore.pendingCancels.delete(key);
            if (!owned() || (error.kind === CANCELLED && !error.ambiguous)) return;
            if (error.ambiguous)
                setFeedback('The cancel request may not have reached GitHub; check the run and try again if it is still going.', 'error');
            else if (error.status === 409) setFeedback('GitHub could not cancel this run; it may have already finished.', 'error');
            else setFeedback(error.message, 'error');
        } finally {
            done(op);
            render();
        }
    }
    const PIN_TRANSIENT_ATTEMPTS = 30;
    const DROPPED_RUNS_PER_CYCLE = 5;

    function pinOwned(profileId, repo, token) {
        const profile = state.profiles.find((item) => item.id === profileId);
        const entry = profile && state.clients.get(profileId);
        if (!profile || !entry || entry.token !== token) return null;
        if (!profile.repos.includes(repo)) return null;
        return { profile, entry };
    }

    async function pinDispatchedRun({ profileId, repo, runId, token, htmlUrl }) {
        const owned = pinOwned(profileId, repo, token);
        if (!owned) return;
        const key = runKey(profileId, repo, { id: runId });
        // Hidden dashboards never fire the pin GET; memory tracking resumes on visible poll.
        if (document.visibilityState !== 'visible') {
            if (pinOwned(profileId, repo, token)) runStore.pendingDispatches.set(key, { profileId, repo, runId, token, attempts: 0 });
            return;
        }
        const controller = new AbortController();
        state.pinOperations.set(key, { controller, profileId, token, repo, runId });
        const [owner, name] = repo.split('/');
        const seed = () =>
            runStore.applyRun({
                profileId,
                profileName: owned.profile.name,
                repo,
                run: {
                    id: runId,
                    status: 'queued',
                    conclusion: null,
                    name: 'Dispatched workflow',
                    html_url: htmlUrl,
                    created_at: new Date().toISOString(),
                },
            });
        // Seed the exact returned ID only while the target is still owned.
        if (pinOwned(profileId, repo, token) && !runStore.runs.has(key)) {
            seed();
            runStore.pendingDispatches.set(key, { profileId, repo, runId, token, attempts: 0 });
            update();
        }
        try {
            const metadata = await owned.entry.client.getRun(owner, name, runId, { signal: controller.signal });
            if (controller.signal.aborted) return;
            if (state.pinOperations.get(key)?.controller !== controller || !pinOwned(profileId, repo, token)) return;
            const run = runStore.runs.has(key)
                ? metadata
                : { ...metadata, html_url: safeGitHubUrl(htmlUrl) || metadata.html_url || htmlUrl };
            const profileName = pinOwned(profileId, repo, token).profile.name;
            // Pin exact returned ID; never overwrite an unrelated concurrent new run.
            if (runStore.applyRun({ profileId, profileName, repo, run }).downgraded) return;
            if (runStore.runs.get(key).run.status !== COMPLETED) {
                const tracked = runStore.pendingDispatches.get(key);
                runStore.pendingDispatches.set(key, { profileId, repo, runId, token, attempts: tracked?.attempts || 0 });
            } else runStore.pendingDispatches.delete(key);
            update();
        } catch (error) {
            if (controller.signal.aborted) return;
            if (state.pinOperations.get(key)?.controller !== controller || !pinOwned(profileId, repo, token)) return;
            if (error?.kind === 'cancelled') return;
            // A fresh accepted run 404 is eventual consistency: keep a bounded
            // transient queued row and retry, never suspend the whole repository.
            const tracked = runStore.pendingDispatches.get(key);
            runStore.pendingDispatches.set(key, { profileId, repo, runId, token, attempts: tracked?.attempts || 0 });
            if (!runStore.runs.has(key) && pinOwned(profileId, repo, token)) seed();
            update();
        } finally {
            if (state.pinOperations.get(key)?.controller === controller) state.pinOperations.delete(key);
        }
    }
    // Rebuilds the options from the loaded runs, keeping the current choices.
    function drawFilterOptions() {
        const profileSelect = $('profile-filter');
        profileSelect.replaceChildren(
            new Option('All profiles', ALL),
            ...state.profiles.map((profile) => new Option(profile.name, profile.id))
        );
        if (!state.profiles.some((profile) => profile.id === state.profileFilter)) state.profileFilter = ALL;
        profileSelect.value = state.profileFilter;
        profileSelect.disabled = state.profiles.length === 0;
        const filter = (key, values, label) => {
            const select = $(FILTER_SELECTS[key]);
            const prior = select.value;
            select.replaceChildren(
                new Option(`All ${label}`, ALL),
                ...[...new Set(values)].sort().map((value) => new Option(value, value))
            );
            const has = (value) => [...select.options].some((option) => option.value === value);
            if (has(prior)) select.value = prior;
        };
        const visible = [...runStore.runs.values()].filter((item) => state.profileFilter === ALL || item.profileId === state.profileFilter);
        filter(
            'repo',
            visible.map(({ repo }) => repo),
            'repositories'
        );
        filter(
            'workflow',
            visible.map(({ run }) => workflowName(run)),
            'workflows'
        );
        filter(
            'branch',
            visible.map(({ run }) => branchName(run)),
            'branches'
        );
    }
    function operation(profileId) {
        const controller = new AbortController();
        const op = { profileId, controller };
        state.operations.add(op);
        return op;
    }
    function done(op) {
        state.operations.delete(op);
    }
    function detailVisible(key) {
        return !state.visibleKeys || state.visibleKeys.has(key);
    }
    function clientFor(profile) {
        let entry = state.clients.get(profile.id);
        if (!entry) {
            const client = new CimApi.GitHubClient();
            client.reset(profile.token);
            entry = { client, token: profile.token, repos: new Set(profile.repos.map(repoKey)), suspendedRepos: new Set() };
            state.clients.set(profile.id, entry);
        }
        return entry;
    }
    // Guarded exact-ID poll of one tracked run; returns how many requests it made.
    async function pollRun(key, tracked, { signal, epoch }, { settle, notFound }) {
        const { profileId, repo, runId, token } = tracked;
        const profile = state.profiles.find((item) => item.id === profileId);
        const entry = profile && state.clients.get(profileId);
        if (!profile || !entry || entry.token !== token || !entry.client.canRequest(Date.now()) || entry.suspendedRepos.has(repoKey(repo)))
            return 0;
        const [owner, name] = repo.split('/');
        try {
            const metadata = await entry.client.getRun(owner, name, runId, { signal });
            if (signal.aborted || epoch !== state.epoch || state.clients.get(profileId) !== entry) return 1;
            const applied = runStore.applyRun({ profileId, profileName: profile.name, repo, run: metadata });
            if (!applied.downgraded) settle(key, runStore.runs.get(key).run, tracked);
        } catch (error) {
            if (error.kind === CANCELLED || signal.aborted || epoch !== state.epoch) return 1;
            if (error.kind === 'not-found' && notFound) notFound(key, tracked);
            else if (error.kind === 'permission' || error.kind === 'not-found') entry.suspendedRepos.add(repoKey(repo));
        }
        return 1;
    }
    function settleRerun(key, run, tracked) {
        if (!attemptAdvance(tracked.baseAttempt, run.run_attempt)) return;
        runStore.pendingReruns.delete(key);
        const detail = runStore.details.get(key);
        if (detail) resetJobs(detail, run.run_attempt ?? detail.attempt, { refetch: true });
    }
    function settleDispatch(key, run, tracked) {
        if (run.status === COMPLETED) runStore.pendingDispatches.delete(key);
        else runStore.pendingDispatches.set(key, { ...tracked, attempts: 0 });
    }
    // Fresh dispatch IDs 404 while GitHub converges: bounded transient retries without suspending the repository feed.
    function retryDispatch(key, tracked) {
        const attempts = (tracked.attempts || 0) + 1;
        if (attempts > PIN_TRANSIENT_ATTEMPTS) runStore.pendingDispatches.delete(key);
        else runStore.pendingDispatches.set(key, { ...tracked, attempts });
    }
    // Active runs that fell off their repository's latest list and that nothing else in the cycle polls.
    function droppedRuns(listedRepos, listedRuns) {
        const unlisted = ([key, { profileId, repo, run }]) =>
            activeStates.has(run.status) &&
            listedRepos.has(profileKey(profileId, repo)) &&
            !listedRuns.has(key) &&
            !runStore.pendingReruns.has(key) &&
            !runStore.pendingDispatches.has(key) &&
            !(runStore.details.get(key)?.expanded && detailVisible(key));
        return [...runStore.runs]
            .filter(unlisted)
            .map(([key]) => key)
            .sort(
                (a, b) =>
                    Number(runStore.pendingCancels.has(b)) - Number(runStore.pendingCancels.has(a)) ||
                    (runStore.checkedAt.get(a) || 0) - (runStore.checkedAt.get(b) || 0)
            );
    }
    // Returns how many requests it made; a 404 means the run is gone.
    async function pollDroppedRuns(keys, cycle) {
        const policy = { settle: () => {}, notFound: (key) => runStore.removeRun(key) };
        let requests = 0;
        for (const key of keys) {
            if (requests === DROPPED_RUNS_PER_CYCLE || cycle.signal.aborted || cycle.epoch !== state.epoch) break;
            const item = runStore.runs.get(key);
            if (!item) continue;
            const { profileId, repo, run } = item;
            const tracked = { profileId, repo, runId: run.id, token: state.clients.get(profileId)?.token };
            const made = await pollRun(key, tracked, cycle, policy);
            if (made && runStore.runs.has(key)) runStore.checkedAt.set(key, Date.now());
            requests += made;
        }
        return requests;
    }
    async function refreshLatest(signal) {
        const results = new Map();
        const profiles = currentProfiles();
        const cycleEpoch = state.epoch;
        let expectedRequests = 0;
        const latestRuns = [];
        const listedRepos = new Set();
        const listedRuns = new Set();
        let dropped = [];
        for (const profile of profiles) {
            if (signal.aborted || cycleEpoch !== state.epoch) break;
            const entry = clientFor(profile);
            for (const repo of profile.repos) {
                if (signal.aborted || cycleEpoch !== state.epoch) break;
                const key = profileKey(profile.id, repo);
                if (!entry.client.canRequest(Date.now()) || entry.suspendedRepos.has(repoKey(repo))) continue;
                const [owner, name] = repo.split('/');
                expectedRequests++;
                try {
                    const value = await entry.client.listRuns(owner, name, { signal });
                    if (signal.aborted || cycleEpoch !== state.epoch || state.clients.get(profile.id) !== entry) continue;
                    listedRepos.add(key);
                    for (const run of value.runs) {
                        const applied = runStore.applyRun(
                            { profileId: profile.id, profileName: profile.name, repo, run },
                            { relabel: true }
                        );
                        listedRuns.add(applied.key);
                        latestRuns.push(run);
                    }
                    if (!runStore.historyStarted.has(key)) runStore.historyLinks.set(key, value.links.next || null);
                    results.set(key, { runs: value.runs });
                } catch (error) {
                    if (error.kind === CANCELLED || signal.aborted || cycleEpoch !== state.epoch) continue;
                    if (error.kind === 'permission' || error.kind === 'not-found') entry.suspendedRepos.add(repoKey(repo));
                    results.set(key, { error });
                }
            }
        }
        // Pending reruns and dispatches track exact-ID metadata independently of expansion/filter; jobs only while visible.
        const kinds = [
            { pending: runStore.pendingReruns, policy: { settle: settleRerun } },
            { pending: runStore.pendingDispatches, policy: { settle: settleDispatch, notFound: retryDispatch } },
        ];
        const cycle = { signal, epoch: cycleEpoch };
        if (document.visibilityState === 'visible') {
            dropped = droppedRuns(listedRepos, listedRuns);
            for (const { pending, policy } of kinds)
                for (const [key, tracked] of [...pending]) {
                    if (signal.aborted || cycleEpoch !== state.epoch) break;
                    expectedRequests += await pollRun(key, tracked, cycle, policy);
                }
            expectedRequests += await pollDroppedRuns(dropped, cycle);
        }
        const visibleDetailKeys = [...runStore.details.entries()]
            .filter(
                ([key, detail]) =>
                    detail.expanded &&
                    detailVisible(key) &&
                    (state.forceDetailsRefresh ||
                        runStore.pendingReruns.get(key) ||
                        detail.refreshAfterAttempt ||
                        activeStates.has(runStore.runs.get(key)?.run.status))
            )
            .map(([key]) => key);
        let forceRefreshPending = false;
        for (const key of visibleDetailKeys) {
            if (signal.aborted || cycleEpoch !== state.epoch) break;
            const detail = runStore.details.get(key),
                item = runStore.runs.get(key);
            if (!detail || !item) continue;
            const entry = state.clients.get(item.profileId);
            if (!entry || !entry.client.canRequest(Date.now()) || entry.suspendedRepos.has(repoKey(item.repo))) {
                forceRefreshPending ||= state.forceDetailsRefresh;
                continue;
            }
            if (state.forceDetailsRefresh) detail.permissionDenied = false;
            expectedRequests += await loadDetails(key, true);
        }
        if (!signal.aborted) state.forceDetailsRefresh = forceRefreshPending;
        if (signal.aborted || cycleEpoch !== state.epoch) return { results, continueMonitoring: false };
        const now = Date.now();
        const eligibleNow = profiles.some((profile) => {
            const entry = state.clients.get(profile.id);
            return entry && entry.client.canRequest(now) && profile.repos.some((repo) => !entry.suspendedRepos.has(repoKey(repo)));
        });
        const cooldowns = profiles
            .map((profile) => state.clients.get(profile.id)?.client)
            .filter((client) => client && !client.authInvalid && client.retryAt > now)
            .map((client) => client.retryAt);
        const active =
            latestRuns.some((run) => activeStates.has(run.status)) ||
            dropped.some((key) => activeStates.has(runStore.runs.get(key)?.run.status)) ||
            visibleDetailKeys.length > 0 ||
            runStore.pendingReruns.size > 0 ||
            runStore.pendingDispatches.size > 0;
        const nextAt = monitor.nextPollAt(expectedRequests, active, cooldowns);
        return { results, nextAt, continueMonitoring: eligibleNow || cooldowns.length > 0 };
    }
    function updateMonitorLabel() {
        const enabled = document.visibilityState === 'visible' && currentProfiles().length > 0;
        const clients = state.profiles.map((profile) => state.clients.get(profile.id)).filter(Boolean);
        const needsToken = clients.filter(({ client }) => client.authInvalid).length;
        const gatedRepos = clients.reduce((count, entry) => count + entry.suspendedRepos.size, 0);
        const rateLimited = clients.some(({ client }) => client.retryAt > Date.now());
        const eligible = clients.some(
            (entry) => entry.client.canRequest(Date.now()) && [...entry.repos].some((repo) => !entry.suspendedRepos.has(repo))
        );
        const allRepos = clients.reduce((count, entry) => count + entry.repos.size, 0);
        const monitorText = !enabled
            ? 'Monitoring paused'
            : needsToken === clients.length
              ? 'Paused · update token'
              : gatedRepos === allRepos && allRepos > 0
                ? 'Paused · check repository access'
                : !eligible && rateLimited
                  ? 'Rate limited · waiting'
                  : !eligible && needsToken
                    ? 'Paused · update token or check access'
                    : MONITOR_OK;
        setMonitorLabel(monitorText, monitorText === MONITOR_OK);
    }
    function syncProfileUI() {
        const select = $('profile-select');
        select.replaceChildren(
            new Option('Select a saved profile…', ''),
            ...state.profiles.map((profile) => new Option(`${profile.name} · ${profile.repos.length} repositories`, profile.id))
        );
        if (!state.profiles.some((profile) => profile.id === state.selected)) state.selected = state.profiles[0]?.id || '';
        select.value = state.editingId === null ? '' : state.editingId;
        $('profile-delete').disabled = !state.editingId || !selectedProfileForEdit();
        $('forget-token').disabled = !state.editingId || !selectedProfileForEdit()?.token;
    }
    function selectedProfileForEdit() {
        return state.profiles.find((profile) => profile.id === state.editingId);
    }
    function openSettings() {
        if (!state.profiles.some((profile) => profile.id === state.editingId))
            state.editingId = state.profiles.some((profile) => profile.id === state.selected) ? state.selected : null;
        syncProfileUI();
        const profile = selectedProfileForEdit();
        $('profile-id').value = profile?.id || '';
        $('profile-name').value = profile?.name || '';
        $('repositories').value = profile?.repos.join('\n') || '';
        $('remember').checked = profile?.rememberToken === true;
        $('token').value = '';
        $('forget-token').disabled = !profile?.token;
        $('profile-delete').disabled = !profile;
        $('settings-mode').textContent = profile ? 'Edit connection' : 'New connection';
        setSettingsMessage('Blank PAT keeps only this profile’s existing token.', '');
        if (!$('settings-dialog').open) $('settings-dialog').showModal();
    }
    function validateForm() {
        const parsed = CimSettings.parseRepositories($('repositories').value);
        if (parsed.errors.length) throw new Error(parsed.errors.join('\n'));
        if (!parsed.repos.length) throw new Error('Add at least one repository.');
        const token = $('token').value.trim() || (state.editingId ? selectedProfileForEdit()?.token : '') || '';
        if (!token) throw new Error('Enter a personal access token.');
        return { repos: parsed.repos, token };
    }
    async function testAccess() {
        if (state.settingsBusy) return;
        const targetId = state.editingId;
        const profile = targetId ? state.profiles.find((item) => item.id === targetId) : null;
        state.settingsBusy = true;
        setEditorBusy(true);
        const op = operation(targetId || 'pending');
        state.testOperation = op;
        try {
            const proposed = validateForm();
            const client = profile?.token === proposed.token ? clientFor(profile).client : new CimApi.GitHubClient();
            if (client !== (profile && state.clients.get(profile.id)?.client)) client.reset(proposed.token);
            const messages = [];
            for (const repo of proposed.repos) {
                if (op.controller.signal.aborted || document.visibilityState !== 'visible') break;
                const [owner, name] = repo.split('/');
                try {
                    await client.testRepo(owner, name, op.controller.signal);
                    if (
                        !op.controller.signal.aborted &&
                        profile?.token === proposed.token &&
                        state.clients.get(profile.id)?.client === client
                    )
                        state.clients.get(profile.id).suspendedRepos.delete(repoKey(repo));
                    messages.push(`${repo}: access confirmed`);
                } catch (error) {
                    if (error.kind === CANCELLED) break;
                    messages.push(`${repo}: ${error.message}`);
                }
            }
            if (!op.controller.signal.aborted)
                setSettingsMessage(
                    messages.join('\n') || 'Access test cancelled while the dashboard was hidden.',
                    messages.every((message) => message.endsWith('access confirmed')) ? 'success' : 'error'
                );
        } catch (error) {
            if (!op.controller.signal.aborted) setSettingsMessage(error.message, 'error');
        } finally {
            done(op);
            if (state.testOperation === op) state.testOperation = null;
            state.settingsBusy = false;
            setEditorBusy(false);
            updateMonitorLabel();
        }
    }
    function setEditorBusy(busy) {
        for (const id of [
            'profile-select',
            'profile-new',
            'profile-name',
            'repositories',
            'token',
            'remember',
            'forget-token',
            'profile-delete',
            'save-settings',
            'test-access',
        ])
            $(id).disabled = busy;
        if (!busy) syncProfileUI();
    }
    async function saveProfile(event) {
        event.preventDefault();
        if (state.writeBusy || state.settingsBusy) return;
        state.testOperation?.controller.abort();
        const targetId = state.editingId;
        const name = $('profile-name').value;
        const rememberToken = $('remember').checked;
        const tokenInput = $('token').value;
        const repositories = $('repositories').value;
        setEditorBusy(true);
        try {
            const proposedRepos = CimSettings.parseRepositories(repositories);
            if (proposedRepos.errors.length) throw new Error(proposedRepos.errors.join('\n'));
            if (!proposedRepos.repos.length) throw new Error('Add at least one repository.');
            if (!tokenInput.trim() && !targetId) throw new Error('Enter a personal access token.');
            const saved = await runWrite(() =>
                settingsStore.saveProfile({ id: targetId || undefined, name, repos: proposedRepos.repos, rememberToken, tokenInput })
            );
            $('token').value = '';
            state.selected = saved.id;
            state.editingId = saved.id;
            syncProfileUI();
            $('settings-dialog').close();
            setFeedback('Connection saved. Run monitoring is read-only; reruns require Actions write permission.', '');
        } catch (error) {
            setSettingsMessage(error.message, 'error');
        } finally {
            setEditorBusy(false);
        }
    }
    async function runWrite(write) {
        if (state.writeBusy) throw new Error('A settings change is already in progress.');
        state.writeBusy = true;
        try {
            return await write();
        } finally {
            state.writeBusy = false;
            try {
                await loadSettings();
            } catch {
                setSettingsMessage('Settings could not be reloaded after the storage change.', 'error');
                reportStorageError('Settings could not be reloaded after the storage change.');
            }
        }
    }
    async function applySettings(profiles) {
        const incoming = new Map(profiles.map((profile) => [profile.id, profile]));
        const previous = new Map(state.profiles.map((profile) => [profile.id, profile]));
        const changed = new Set();
        for (const [id, old] of previous) {
            const next = incoming.get(id);
            if (!next || old.token !== next.token || JSON.stringify(old.repos) !== JSON.stringify(next.repos)) changed.add(id);
        }
        for (const id of incoming.keys()) if (!previous.has(id)) changed.add(id);
        if (!changed.size && state.profiles.length) {
            state.profiles = profiles;
            for (const item of runStore.runs.values()) item.profileName = incoming.get(item.profileId)?.name || item.profileName;
            update();
            syncProfileUI();
            updateMonitorLabel();
            return;
        }
        monitor.stop();
        state.epoch++;
        // Abort only changed-profile work; unrelated profiles keep credential-owned ops.
        abortOperations((op) => changed.has(op.profileId) || op.profileIds?.some((id) => changed.has(id)) || op.profileId === 'pending');
        for (const id of changed) {
            const old = previous.get(id),
                next = incoming.get(id);
            const entry = state.clients.get(id);
            if (!next) state.clients.delete(id);
            else if (!old || old.token !== next.token) {
                entry?.client.reset(next.token);
                const client = entry?.client || new CimApi.GitHubClient();
                if (!entry) client.reset(next.token);
                state.clients.set(id, { client, token: next.token, repos: new Set(next.repos.map(repoKey)), suspendedRepos: new Set() });
                runStore.dropProfile(id);
            } else if (entry) {
                const oldRepos = new Set(old.repos.map(repoKey));
                const newRepos = new Set(next.repos.map(repoKey));
                for (const repo of new Set([...oldRepos, ...newRepos]))
                    if (oldRepos.has(repo) !== newRepos.has(repo)) {
                        entry.client.forgetRuns(repo);
                        entry.suspendedRepos.delete(repo);
                    }
                entry.repos = new Set(next.repos.map(repoKey));
            }
            if (next) runStore.keepRepos(id, next.repos);
            else runStore.dropProfile(id);
        }
        state.profiles = profiles;
        if (!incoming.has(state.selected)) state.selected = profiles[0]?.id || ALL;
        // Dispatch lifecycle invalidates after the snapshot is replaced so the form
        // reads new profiles; every changed target (token, repos, deletion) is covered.
        for (const id of changed) {
            try {
                state.dispatchController?.handleProfileChange(id);
            } catch {
                /* Dispatch form clears only its changed target. */
            }
        }
        state.initialLoading = profiles.some((profile) => profile.token && profile.repos.length) && document.visibilityState === 'visible';
        update();
        syncProfileUI();
        updateMonitorLabel();
        if (!state.initialLoading && (document.visibilityState === 'visible' || !currentProfiles().length)) dropPendingFilters();
        if (currentProfiles().length) void monitor.start();
    }
    const loadSettings = CimSettings.createSnapshotLoader(() => settingsStore.load(), applySettings);
    async function loadOlder() {
        if (state.loading) return;
        state.loading = true;
        render();
        const selected = $('profile-filter').value;
        const targets = runStore.historyTargets(selected === ALL ? null : selected);
        const errors = [];
        const controller = new AbortController();
        const op = {
            profileId: selected === ALL ? '*' : selected,
            profileIds: targets.map(([key]) => parseKey(key).profileId),
            controller,
        };
        state.operations.add(op);
        try {
            for (const [key, url] of targets) {
                if (controller.signal.aborted || document.visibilityState !== 'visible') break;
                const { profileId: id, repo: lowerRepo } = parseKey(key);
                const profile = state.profiles.find((item) => item.id === id);
                const entry = state.clients.get(id);
                // Map keys are lowercased; requests and run items use the profile's spelling.
                const repo = profile?.repos.find((item) => repoKey(item) === lowerRepo);
                if (!repo || !entry || !entry.client.canRequest(Date.now()) || entry.suspendedRepos.has(lowerRepo)) continue;
                const [owner, name] = repo.split('/');
                try {
                    const value = await entry.client.listRuns(owner, name, { url, signal: controller.signal });
                    if (controller.signal.aborted || state.clients.get(id) !== entry || entry.token !== profile.token) continue;
                    for (const run of value.runs)
                        runStore.applyRun({ profileId: id, profileName: profile.name, repo, run }, { relabel: true });
                    runStore.historyLinks.set(key, value.links.next || null);
                    runStore.historyStarted.add(key);
                } catch (error) {
                    if (error.kind === CANCELLED) break;
                    if (error.kind === 'permission' || error.kind === 'not-found') entry.suspendedRepos.add(repoKey(repo));
                    errors.push(`${profile.name} · ${repo}: ${error.message}`);
                }
            }
        } finally {
            done(op);
            state.loading = false;
            update();
        }
        if (errors.length) setFeedback(errors.join('\n'), 'error');
    }
    async function deleteProfile() {
        const targetId = state.editingId;
        const profile = state.profiles.find((item) => item.id === targetId);
        if (!profile || state.writeBusy || state.settingsBusy || !confirm(`Remove ${profile.name} and its saved connection settings?`))
            return;
        setEditorBusy(true);
        const keepOpen = $('settings-dialog').open;
        try {
            await runWrite(() => settingsStore.deleteProfile(targetId));
            $('token').value = '';
            state.editingId = state.profiles.some((item) => item.id === state.selected) ? state.selected : null;
            if (keepOpen) openSettings();
            else state.editingId = null;
            setSettingsMessage('Profile removed.', 'success');
        } catch {
            setSettingsMessage('Could not remove profile from browser storage.', 'error');
            reportStorageError('Could not remove profile from browser storage.');
        } finally {
            setEditorBusy(false);
        }
    }
    async function forgetToken() {
        const targetId = state.editingId;
        const profile = state.profiles.find((item) => item.id === targetId);
        if (!profile || state.writeBusy || state.settingsBusy) return;
        setEditorBusy(true);
        const keepOpen = $('settings-dialog').open;
        try {
            await runWrite(() => settingsStore.forgetToken(targetId));
            $('token').value = '';
            $('remember').checked = false;
            state.editingId = targetId;
            if (keepOpen) openSettings();
            setSettingsMessage('Token removed from session and device storage. Profile and repositories remain.', 'success');
        } catch {
            setSettingsMessage('Could not remove token from browser storage.', 'error');
            reportStorageError('Could not remove token from browser storage.');
        } finally {
            setEditorBusy(false);
        }
    }
    $('settings-open').addEventListener('click', openSettings);
    $('setup-open').addEventListener('click', openSettings);
    $('settings-close').addEventListener('click', () => {
        state.testOperation?.controller.abort();
        $('settings-dialog').close();
    });
    $('settings-form').addEventListener('submit', saveProfile);
    $('test-access').addEventListener('click', testAccess);
    $('forget-token').addEventListener('click', forgetToken);
    $('profile-delete').addEventListener('click', deleteProfile);
    $('profile-select').addEventListener('change', () => {
        state.testOperation?.controller.abort();
        if (!$('profile-select').value) {
            $('profile-new').click();
            return;
        }
        state.selected = $('profile-select').value;
        state.editingId = state.selected || null;
        openSettings();
    });
    $('profile-new').addEventListener('click', () => {
        state.testOperation?.controller.abort();
        state.editingId = null;
        syncProfileUI();
        $('profile-select').value = '';
        $('profile-id').value = '';
        $('profile-name').value = '';
        $('repositories').value = '';
        $('token').value = '';
        $('remember').checked = false;
        $('forget-token').disabled = true;
        $('profile-delete').disabled = true;
        $('settings-mode').textContent = 'New connection';
        setSettingsMessage('Enter a PAT for this new profile. Blank PAT keeps only this profile’s existing token.', '');
        if (!$('settings-dialog').open) $('settings-dialog').showModal();
    });
    for (const id of ['profile-name', 'repositories', 'token', 'remember'])
        $(id).addEventListener('input', () => state.testOperation?.controller.abort());
    $('remember').addEventListener('change', () => state.testOperation?.controller.abort());
    $('profile-filter').addEventListener('change', () => {
        state.profileFilter = $('profile-filter').value;
        onFilterChange('profile');
    });
    $('refresh').addEventListener('click', () => {
        for (const entry of state.clients.values()) entry.suspendedRepos.clear();
        state.forceDetailsRefresh = true;
        void monitor.refresh();
    });
    $('older').addEventListener('click', () => {
        void loadOlder();
    });
    $('status-menu').addEventListener('change', () => {
        updateStatusMenu();
        saveFilters();
        update();
    });
    $('status-menu').addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && $('status-menu').open) {
            $('status-menu').open = false;
            $('status-menu').querySelector('summary').focus();
        }
    });
    document.addEventListener('click', (event) => {
        if (!$('status-menu').contains(event.target)) $('status-menu').open = false;
    });
    $('search').addEventListener('input', update);
    for (const [key, id] of Object.entries(FILTER_SELECTS))
        if (key !== 'profile') $(id).addEventListener('change', () => onFilterChange(key));
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            monitor.pause();
            abortOperations();
            try {
                state.dispatchController?.handleHidden();
            } catch {
                /* Uncertain POSTs gate until acknowledged. */
            }
            render();
        } else void monitor.resume();
        updateMonitorLabel();
    });
    window.addEventListener('pagehide', () => {
        monitor.stop();
        abortOperations();
        try {
            state.dispatchController?.handleHidden();
        } catch {
            /* Closing never declares the workflow stopped. */
        }
    });
    let storageTimer = null;
    chrome.storage.onChanged.addListener((changes, area) => {
        if (
            !['local', 'session'].includes(area) ||
            !Object.keys(changes).some(
                (key) =>
                    key.startsWith(CimSettings.PROFILE_PREFIX) ||
                    key.startsWith(CimSettings.TOKEN_PREFIX) ||
                    CimSettings.LEGACY_KEYS.includes(key)
            )
        )
            return;
        if (state.writeBusy) return;
        clearTimeout(storageTimer);
        storageTimer = setTimeout(() => {
            if (state.writeBusy) return;
            void loadSettings().catch(() => reportStorageError('Could not reload changed profile settings from browser storage.'));
        }, 60);
    });
    if (globalThis.CimDispatch && typeof globalThis.CimDispatch.createDispatchController === 'function') {
        try {
            state.dispatchController = globalThis.CimDispatch.createDispatchController({
                document,
                getProfiles: () => currentProfiles(),
                getClientEntry: (id) => state.clients.get(id) || null,
                onDispatched: (info) => pinDispatchedRun(info),
                isVisible: () => document.visibilityState === 'visible',
            });
        } catch {
            /* Dispatch stays unavailable without breaking monitoring. */
        }
    }
    $('new-run')?.addEventListener('click', () => {
        try {
            state.dispatchController?.open();
        } catch {
            setFeedback('New run is unavailable.', 'error');
        }
    });
    restoreFilters();
    void loadSettings().catch(() => reportStorageError('Could not load profile settings from browser storage.'));
})();
