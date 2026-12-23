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
    const ERROR = 'error';
    const PERMISSION = 'permission';
    const NOT_FOUND = 'not-found';
    const SUCCESS = 'success';
    const FAILURE = 'failure';
    const UNKNOWN = 'unknown';
    const STATUS_MENU = 'status-menu';
    const QUIET_BUTTON = 'button quiet';
    const PENDING_CLASS = 'rerun-pending';
    const RERUN_PENDING = 'Rerun requested—waiting for new attempt.';
    const RERUN_UNCERTAIN = 'Request may have been accepted; check GitHub before retrying.';
    const CANCEL_REQUESTED = 'Cancel requested';
    const CANCEL_REQUESTED_HELP = `${CANCEL_REQUESTED}: GitHub has the request; the run stops after its if: always() steps finish.`;
    const PAUSED_REPO = 'Paused; press Refresh to retry.';
    const PAUSED_DETAILS = 'This repository is paused after an access error. Press Refresh to retry.';
    const WARNING = 'warning';
    const STORAGE_NOTICE = 'storage';
    const OLDER_NOTICE = 'older';
    const NEW_RUN_NOTICE = 'new-run';
    const REFRESH_LABEL = 'Refresh';
    const REFRESHING_LABEL = 'Refreshing…';
    const REDRAW_DELAY_MS = 50;
    const SEARCH_DELAY_MS = 150;
    const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    const { isAttemptAdvance: attemptAdvance, rerunBlockReason, canCancel } = globalThis.CimRunState;
    const { repoKey, profileKey, runKey, parseKey, resetJobs } = globalThis.CimRunStore;
    const { ACTIVE_RUN_STATUSES: activeStates, safeGitHubUrl } = globalThis.CimGitHubRules;
    const state = {
        profiles: [],
        profileFilter: ALL,
        clients: new Map(),
        operations: new Set(),
        detailOperations: new Map(),
        pinOperations: new Map(),
        loading: false,
        initialLoading: false,
        epoch: 0,
        dispatchController: null,
        updatedAt: 0,
    };
    const pageVisible = () => document.visibilityState === 'visible';
    const isAccessError = (error) => error.kind === PERMISSION || error.kind === NOT_FOUND;
    const monitor = new CimMonitor.ForegroundMonitor({
        cycle: refreshLatest,
        onCycle: (error, result) => {
            state.initialLoading = false;
            if (error) setFeedback(`${error.message} Previous successful results are kept.`, ERROR);
            else {
                setFeedback('', '');
                if (result.listed) state.updatedAt = Date.now();
                update();
            }
            dropPendingFilters();
            updateMonitorLabel();
        },
        isVisible: pageVisible,
    });

    // Redraws a node only when what it shows changes, so live regions stay quiet and open dropdowns stay put.
    const drawn = new WeakMap();
    function drawOnChange(node, value, draw) {
        const signature = JSON.stringify(value);
        if (drawn.get(node) === signature) return;
        drawn.set(node, signature);
        draw();
    }
    function setText(node, value) {
        if (node.textContent !== value) node.textContent = value;
    }
    // Poll results only; anything about a user's action goes to notify().
    function setFeedback(message, kind = '') {
        const target = $('feedback');
        setText(target, message);
        target.className = `feedback ${kind}`;
        target.hidden = !message;
    }
    // One notice per target; it stays until dismissed or replaced.
    const notices = new Map();
    function clearNotice(target) {
        notices.get(target)?.remove();
        notices.delete(target);
    }
    function notify(target, message, { kind = ERROR, url = '' } = {}) {
        clearNotice(target);
        const node = document.createElement('div');
        node.className = `notice ${kind}`;
        node.setAttribute('role', kind === ERROR ? 'alert' : 'status');
        text(node, 'span', message, 'notice-text');
        const href = safeGitHubUrl(url);
        if (href) node.append(externalLink(href, 'Open on GitHub ↗'));
        const dismiss = actionButton(QUIET_BUTTON, 'Dismiss', () => {
            const next = node.nextElementSibling || node.previousElementSibling;
            clearNotice(target);
            (next?.querySelector('button') || $('refresh')).focus({ preventScroll: true });
        });
        node.append(dismiss);
        notices.set(target, node);
        $('notices').append(node);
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
        notify(STORAGE_NOTICE, message);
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
        $(STATUS_MENU).querySelector('summary').textContent = !labels.length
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
            const conclusion = run.conclusion || UNKNOWN;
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
                kind: conclusion === SUCCESS ? SUCCESS : conclusion === FAILURE || conclusion === 'timed_out' ? FAILURE : 'neutral',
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
        return Number.isNaN(date.valueOf()) ? 'Time unavailable' : DATE_FORMAT.format(date);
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
    function externalLink(href, label) {
        const link = document.createElement('a');
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = label;
        return link;
    }
    function actionButton(className, label, onClick) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = className;
        button.textContent = label;
        button.addEventListener('click', onClick);
        return button;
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
    let redrawTimer = null;
    // Coalesces the redraws of results that arrive close together.
    function scheduleUpdate() {
        if (redrawTimer !== null) return;
        redrawTimer = setTimeout(() => {
            redrawTimer = null;
            update();
        }, REDRAW_DELAY_MS);
    }
    function profileName(id) {
        return state.profiles.find((profile) => profile.id === id)?.name;
    }
    function drawSummary(entries) {
        const active = entries.filter(([, item]) => activeStates.has(item.run.status)).length;
        const counts = [
            [entries.length, 'loaded runs'],
            [active, 'active'],
        ];
        drawOnChange($('summary'), counts, () => {
            $('summary').replaceChildren();
            for (const [number, label] of counts) {
                const item = document.createElement('span');
                const strong = text(item, 'strong', String(number));
                strong.setAttribute('aria-label', `${number} ${label}`);
                item.append(document.createTextNode(label));
                $('summary').append(item);
            }
        });
    }
    function drawHistoryNote() {
        const counts = currentProfiles().flatMap((profile) =>
            profile.repos.map((repo) => `${profile.name} · ${repo}: ${runStore.countFor(profile.id, repo)} loaded`)
        );
        const help = '. Latest 30 per repository load first; use Load older runs to browse further.';
        setText($('history-note'), counts.length ? counts.join(' · ') + help : '');
        const at = state.updatedAt ? new Date(state.updatedAt) : null;
        setText($('updated-at'), at ? `Updated ${at.toLocaleTimeString()}` : '');
    }
    function drawRepoErrors() {
        const messages = state.profiles.flatMap((profile) =>
            profile.repos.flatMap((repo) => {
                const message = runStore.errors.get(profileKey(profile.id, repo));
                if (!message) return [];
                const paused = state.clients.get(profile.id)?.suspendedRepos.has(repoKey(repo));
                return [`${profile.name} · ${repo}: ${message}${paused ? ` ${PAUSED_REPO}` : ''}`];
            })
        );
        const errors = $('repo-errors');
        drawOnChange(errors, messages, () => {
            errors.replaceChildren();
            for (const message of messages) text(errors, 'div', message, 'repo-error');
        });
    }
    function drawTokenNeeded() {
        const missing = state.profiles.filter((profile) => !profile.token).map(({ id, name }) => [id, name]);
        const box = $('token-needed');
        drawOnChange(box, missing, () => {
            box.replaceChildren();
            for (const [id, name] of missing) {
                const line = document.createElement('div');
                line.className = 'token-line';
                text(line, 'span', `${name}: token needed`);
                line.append(actionButton(QUIET_BUTTON, 'Open Settings', () => settingsDialog.open(id)));
                box.append(line);
            }
        });
    }
    function describeFilters(filters) {
        const parts = [];
        if (state.profileFilter !== ALL) parts.push(`profile ${profileName(state.profileFilter)}`);
        for (const [label, value] of [
            ['repository', filters.repo],
            ['workflow', filters.workflow],
            ['branch', filters.branch],
        ])
            if (value !== ALL) parts.push(`${label} ${value}`);
        const { mode, checked, labels } = filters.status;
        if (checked.size) parts.push(`${mode === HIDE ? 'hiding' : 'showing only'} status ${labels.join(', ')}`);
        if (filters.search) parts.push(`search “${$('search').value.trim()}”`);
        return parts.join(' · ');
    }
    function clearFilters() {
        clearTimeout(searchTimer);
        searchTimer = null;
        for (const key of Object.keys(pendingFilters)) delete pendingFilters[key];
        $('search').value = '';
        state.profileFilter = ALL;
        for (const [key, id] of Object.entries(FILTER_SELECTS)) if (key !== 'profile') $(id).value = ALL;
        for (const input of document.querySelectorAll('#status-menu input[type=checkbox]')) input.checked = false;
        document.querySelector(`#status-menu input[name=status-mode][value=${SHOW}]`).checked = true;
        updateStatusMenu();
        update();
        saveFilters();
        $('search').focus();
    }
    // Cards are kept by run key and rebuilt only when what they show changes.
    const cards = new Map();
    const objectIds = new WeakMap();
    let lastObjectId = 0;
    // Handlers close over the store item and detail, so a replaced object means a new card.
    function objectId(object) {
        if (!object) return 0;
        if (!objectIds.has(object)) objectIds.set(object, ++lastObjectId);
        return objectIds.get(object);
    }
    function cardSignature(key, item) {
        const { run } = item;
        const now = Date.now();
        const detail = runStore.details.get(key);
        const pending = runStore.pendingReruns.get(key);
        const cancel = runStore.pendingCancels.get(key);
        const values = [
            objectId(item),
            objectId(detail),
            item.profileName,
            item.repo,
            run.status,
            run.conclusion,
            run.display_title,
            run.name,
            run.head_branch,
            run.run_number,
            run.created_at,
            run.html_url,
            pending && [pending.ambiguous, pending.message],
            cancel && [cancel.inFlight, canCancel(run, cancel, now)],
        ];
        if (detail?.expanded)
            values.push(
                run.event,
                run.actor?.login,
                run.run_attempt,
                run.updated_at,
                durationLabel(run),
                detail.loading,
                detail.loaded,
                detail.stale,
                detail.error,
                detail.rerunError,
                detail.rerunBusy,
                detail.total,
                detail.jobs,
                [false, true].map((failedOnly) => rerunBlockReason(run, { failedOnly, jobs: detail.jobs, now }))
            );
        return JSON.stringify(values);
    }
    function holdsSelection(node) {
        const selection = window.getSelection();
        return Boolean(node.isConnected && selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(node));
    }
    // Cards left stale because the user has text selected in them.
    let deferredCards = [];
    let pointerDown = false;
    function catchUp() {
        // Replacing a card under a pressed pointer would swallow the click or the new selection.
        if (!pointerDown && deferredCards.length && !deferredCards.some(holdsSelection)) update();
    }
    function watchSelection(deferred) {
        deferredCards = deferred;
        if (deferred.length) document.addEventListener('selectionchange', catchUp);
        else document.removeEventListener('selectionchange', catchUp);
    }
    // The user's own action redraws its card even with text selected in it.
    function releaseCard(key) {
        const cached = cards.get(key);
        if (cached) cached.released = true;
    }
    function cardFor(key, item, deferred) {
        const signature = cardSignature(key, item);
        const cached = cards.get(key);
        if (cached?.signature === signature) {
            cached.released = false;
            return cached.node;
        }
        if (cached && !cached.released && holdsSelection(cached.node)) {
            deferred.push(cached.node);
            return cached.node;
        }
        const node = buildCard(key, item);
        cards.set(key, { node, signature });
        return node;
    }
    // Moves only what is out of place: moving a node drops its focus and selection.
    function placeNodes(parent, nodes) {
        const wanted = new Set(nodes);
        for (const child of [...parent.children]) if (!wanted.has(child)) child.remove();
        nodes.forEach((node, index) => {
            if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] || null);
        });
    }
    const loadingNote = document.createElement('div');
    loadingNote.className = 'history-note';
    loadingNote.textContent = 'Loading workflow runs…';
    // Draws the dashboard and returns the keys of the runs on screen.
    function render() {
        const list = $('run-list');
        const focused = document.activeElement;
        const focusKey = focused?.dataset?.focusKey;
        $('setup-empty').hidden = state.profiles.length > 0;
        $('dashboard-content').hidden = state.profiles.length === 0;
        drawFilterOptions();
        const chosen = state.profileFilter;
        const order = new Map(state.profiles.map((profile, index) => [profile.id, index]));
        const entries = [...runStore.runs.entries()]
            .filter(([, item]) => chosen === ALL || item.profileId === chosen)
            .sort(
                (a, b) =>
                    Date.parse(b[1].run.created_at || '') - Date.parse(a[1].run.created_at || '') ||
                    String(a[1].run.id).localeCompare(String(b[1].run.id)) ||
                    order.get(a[1].profileId) - order.get(b[1].profileId)
            );
        drawSummary(entries);
        drawTokenNeeded();
        drawHistoryNote();
        drawRepoErrors();
        const filters = readFilters();
        const shown = entries.filter(([, item]) => matchesFilters(item, filters));
        for (const key of cards.keys()) if (!runStore.runs.has(key)) cards.delete(key);
        const deferred = [];
        const nodes = shown.map(([key, item]) => cardFor(key, item, deferred));
        if (!entries.length && state.initialLoading) nodes.unshift(loadingNote);
        placeNodes(list, nodes);
        watchSelection(deferred);
        if (focusKey && document.activeElement !== focused) {
            const next = [...list.querySelectorAll('[data-focus-key]')].find((node) => node.dataset.focusKey === focusKey);
            if (next && !next.disabled) next.focus({ preventScroll: true });
            else next?.closest('.run-card')?.querySelector('.run-toggle')?.focus({ preventScroll: true });
        }
        const tokenMissing = state.profiles.some((profile) => !profile.token && (chosen === ALL || profile.id === chosen));
        $('no-runs').hidden = entries.length > 0 || state.initialLoading || runStore.errors.size > 0 || tokenMissing;
        const nothingMatches = shown.length === 0 && entries.length > 0;
        $('filtered-empty').hidden = !nothingMatches;
        if (nothingMatches) setText($('filtered-reason'), `Active filters: ${describeFilters(filters)}.`);
        const older = runStore.historyTargets(chosen === ALL ? null : chosen);
        $('older').disabled = !older.length || state.loading;
        setText($('older'), state.loading ? 'Loading…' : 'Load older runs');
        return shown.map(([key]) => key);
    }
    function buildCard(key, item) {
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
            const pendingNode = text(statusNode, 'span', pending.ambiguous ? 'Rerun uncertain' : 'Rerun pending', PENDING_CLASS);
            pendingNode.title = pending.message;
        }
        const cancel = runStore.pendingCancels.get(key);
        if (cancel && !cancel.inFlight) text(statusNode, 'span', CANCEL_REQUESTED, PENDING_CLASS).title = CANCEL_REQUESTED_HELP;
        const actions = document.createElement('div');
        actions.className = 'run-actions';
        if (activeStates.has(run.status)) {
            const label = cancel?.inFlight ? 'Cancelling…' : 'Cancel';
            const cancelButton = actionButton('button quiet cancel-run', label, () => cancelRun(item));
            cancelButton.dataset.focusKey = `${key}:cancel`;
            cancelButton.setAttribute('aria-label', `Cancel run ${titleValue}`);
            cancelButton.disabled = !canCancel(run, cancel, Date.now());
            actions.append(cancelButton);
        }
        const githubUrl = safeGitHubUrl(run.html_url);
        const linkCell = document.createElement('div');
        linkCell.className = 'run-link';
        if (githubUrl) {
            const link = externalLink(githubUrl, 'GitHub ↗');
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
        return card;
    }
    function jobState(job) {
        return job.conclusion || job.status || UNKNOWN;
    }
    const STEP_FAILURES = new Set([FAILURE, 'timed_out', CANCELLED, 'startup_failure', 'action_required']);
    function stepTone(step) {
        return step.status === 'in_progress'
            ? 'step-current'
            : step.conclusion === SUCCESS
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
        const refreshButton = actionButton(QUIET_BUTTON, 'Refresh details', () => {
            releaseCard(runKey(item.profileId, item.repo, item.run));
            detail.permissionDenied = false;
            void loadDetails(runKey(item.profileId, item.repo, item.run), true);
        });
        refreshButton.dataset.focusKey = `${runKey(item.profileId, item.repo, item.run)}:refresh`;
        refreshButton.disabled = detail.loading;
        head.append(refreshButton);
        panel.append(head);
        if (detail.error) text(panel, 'p', `${detail.stale ? 'Showing stale details. ' : ''}${detail.error}`, 'detail-error');
        const key = runKey(item.profileId, item.repo, item.run);
        const tracked = runStore.pendingReruns.get(key);
        if (tracked) text(panel, 'p', tracked.message, PENDING_CLASS);
        // Only a fetch that really returned no jobs says so; a cached empty snapshot stays while it refreshes.
        if (detail.loaded && !detail.error && jobs.length === 0)
            text(panel, 'p', 'No jobs were returned for this run attempt.', 'detail-empty');
        for (const job of jobs) {
            const box = document.createElement('article');
            box.className = 'job-card';
            const title = document.createElement('div');
            title.className = 'job-title';
            const href = safeGitHubUrl(job.html_url);
            if (href) {
                const link = externalLink(href, job.name || 'Unnamed job');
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
                    const stepStatus = step.conclusion || step.status || UNKNOWN;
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
            const button = actionButton(QUIET_BUTTON, label, () => rerun(item, failedOnly));
            button.dataset.focusKey = `${key}:${failedOnly ? 'failed' : 'all'}`;
            const reason = rerunBlockReason(run, { failedOnly, jobs, now: Date.now() });
            const blocked = Boolean(tracked) || detail.rerunBusy;
            button.disabled = Boolean(reason || blocked);
            if (reason || tracked) button.title = reason || 'Waiting for GitHub to confirm a new attempt.';
            controls.append(button);
            if (reason) text(controls, 'span', reason, 'rerun-reason');
        }
        if (tracked?.ambiguous) {
            const acknowledge = actionButton(QUIET_BUTTON, 'I checked GitHub; allow another request', () => {
                releaseCard(key);
                detail.rerunBusy = false;
                runStore.pendingReruns.delete(key);
                render();
            });
            acknowledge.dataset.focusKey = `${key}:acknowledge`;
            controls.append(acknowledge);
        }
        if (detail.rerunError) text(controls, 'span', detail.rerunError, 'rerun-error').setAttribute('role', 'alert');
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
        releaseCard(key);
        detail.expanded = !detail.expanded;
        runStore.details.set(key, detail);
        if (detail.expanded) void loadDetails(key, true);
        else {
            abortDetails(key);
            detail.loading = false;
        }
        render();
    }
    // Why this repository cannot be requested right now, or ''.
    function blockedReason(entry, repo) {
        return entry.client.blockedError()?.message || (entry.suspendedRepos.has(repoKey(repo)) ? PAUSED_DETAILS : '');
    }
    // Returns how many GitHub requests it made, for the poll's request budget.
    async function loadDetails(key, force = false) {
        const live = runStore.runs.get(key),
            detail = runStore.details.get(key);
        if (
            !live ||
            !detail?.expanded ||
            (detail.permissionDenied && !runStore.pendingReruns.get(key) && !activeStates.has(live.run.status)) ||
            !pageVisible() ||
            state.detailOperations.has(key)
        )
            return 0;
        if (!force && detail.loaded && !runStore.pendingReruns.get(key) && !activeStates.has(live.run.status)) return 0;
        const profile = state.profiles.find((candidate) => candidate.id === live.profileId),
            entry = profile && clientFor(profile);
        if (!entry) return 0;
        const blocked = blockedReason(entry, live.repo);
        if (blocked) {
            detail.error = blocked;
            detail.stale = Boolean(detail.loaded);
            detail.refreshAfterAttempt = true;
            render();
            return 0;
        }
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
                if (isAccessError(error)) {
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
            !pageVisible() ||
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
        releaseCard(key);
        detail.rerunBusy = true;
        detail.rerunError = '';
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
            else if (error.kind !== CANCELLED) detail.rerunError = error.message;
        } finally {
            done(op);
            if (runStore.details.get(key) === detail) render();
        }
    }
    async function cancelRun(item) {
        const key = runKey(item.profileId, item.repo, item.run),
            profile = state.profiles.find((candidate) => candidate.id === item.profileId),
            live = runStore.runs.get(key)?.run;
        if (!profile || !pageVisible() || !canCancel(live, runStore.pendingCancels.get(key), Date.now())) return;
        const warning = `Cancel this run?\n\n${profile.name} · ${item.repo}\n${workflowName(live)} · ${live.head_branch || 'ref unavailable'} · #${live.run_number ?? '—'}\n\nSteps with if: always() still run before it stops.`;
        if (!confirm(warning)) return;
        const entry = clientFor(profile),
            controller = new AbortController(),
            op = { profileId: profile.id, controller },
            token = profile.token;
        const owned = () => state.clients.get(profile.id) === entry && entry.token === token;
        const tracked = { profileId: profile.id, repo: item.repo, runId: live.id, token, at: Date.now(), inFlight: true };
        const notice = `cancel:${key}`;
        clearNotice(notice);
        releaseCard(key);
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
            let message = error.message;
            if (error.ambiguous)
                message = 'The cancel request may not have reached GitHub; check the run and try again if it is still going.';
            else if (error.status === 409) message = 'GitHub could not cancel this run; it may have already finished.';
            notify(notice, `${profile.name} · ${item.repo} #${live.run_number ?? '—'}: ${message}`, { url: live.html_url });
        } finally {
            done(op);
            render();
        }
    }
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
        if (!pageVisible()) {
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
            if (error?.kind === CANCELLED) return;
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
    function setOptions(select, options) {
        drawOnChange(select, options, () => {
            const prior = select.value;
            select.replaceChildren(...options.map(([label, value]) => new Option(label, value)));
            if (options.some(([, value]) => value === prior)) select.value = prior;
        });
    }
    // Rebuilds the options from the loaded runs, keeping the current choices.
    function drawFilterOptions() {
        const profileSelect = $(FILTER_SELECTS.profile);
        setOptions(profileSelect, [['All profiles', ALL], ...state.profiles.map((profile) => [profile.name, profile.id])]);
        if (!state.profiles.some((profile) => profile.id === state.profileFilter)) state.profileFilter = ALL;
        profileSelect.value = state.profileFilter;
        profileSelect.disabled = state.profiles.length === 0;
        const filter = (key, values, label) =>
            setOptions($(FILTER_SELECTS[key]), [[`All ${label}`, ALL], ...[...new Set(values)].sort().map((value) => [value, value])]);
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
    // Automatic reads stop until Refresh, and the repository's error line says so.
    function pauseRepo(entry, profileId, repo, error) {
        entry.suspendedRepos.add(repoKey(repo));
        runStore.errors.set(profileKey(profileId, repo), error.message);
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
            if (error.kind === NOT_FOUND && notFound) notFound(key, tracked);
            else if (isAccessError(error)) pauseRepo(entry, profileId, repo, error);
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
        const profiles = currentProfiles();
        const cycleEpoch = state.epoch;
        const stale = () => signal.aborted || cycleEpoch !== state.epoch;
        let expectedRequests = 0;
        const latestRuns = [];
        const listedRepos = new Set();
        const listedRuns = new Set();
        let dropped = [];
        // Repositories of one profile stay one after another; profiles do not wait for each other.
        async function listProfile(profile) {
            const entry = clientFor(profile);
            const replaced = () => stale() || state.clients.get(profile.id) !== entry;
            for (const repo of profile.repos) {
                if (stale()) break;
                const key = profileKey(profile.id, repo);
                if (!entry.client.canRequest(Date.now()) || entry.suspendedRepos.has(repoKey(repo))) continue;
                const [owner, name] = repo.split('/');
                expectedRequests++;
                try {
                    const value = await entry.client.listRuns(owner, name, { signal });
                    if (replaced()) continue;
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
                    runStore.errors.delete(key);
                } catch (error) {
                    if (error.kind === CANCELLED || replaced()) continue;
                    if (isAccessError(error)) pauseRepo(entry, profile.id, repo, error);
                    else runStore.errors.set(key, error.message);
                }
                scheduleUpdate();
            }
        }
        await Promise.all(profiles.map(listProfile));
        // Pending reruns and dispatches track exact-ID metadata independently of expansion/filter; jobs only while visible.
        const kinds = [
            { pending: runStore.pendingReruns, policy: { settle: settleRerun } },
            {
                pending: runStore.pendingDispatches,
                policy: { settle: settleDispatch, notFound: (key, tracked) => runStore.retryDispatch(key, tracked) },
            },
        ];
        const cycle = { signal, epoch: cycleEpoch };
        if (pageVisible()) {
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
            if (!entry || blockedReason(entry, item.repo)) forceRefreshPending ||= state.forceDetailsRefresh;
            else if (state.forceDetailsRefresh) detail.permissionDenied = false;
            expectedRequests += await loadDetails(key, true);
        }
        if (!signal.aborted) state.forceDetailsRefresh = forceRefreshPending;
        if (stale()) return { continueMonitoring: false };
        const now = Date.now();
        const eligibleNow = profiles.some((profile) => {
            const entry = state.clients.get(profile.id);
            return entry && entry.client.canRequest(now) && profile.repos.some((repo) => !entry.suspendedRepos.has(repoKey(repo)));
        });
        const cooldowns = profiles
            .map((profile) => state.clients.get(profile.id)?.client)
            .filter((client) => client && !client.authInvalid && client.retryAt > now)
            .map((client) => client.retryAt);
        // A blocked run cannot be polled, so it must not hold the fast cadence.
        const pollable = ({ profileId, repo }) => {
            const entry = state.clients.get(profileId);
            return Boolean(entry) && !blockedReason(entry, repo);
        };
        const followed = [
            ...visibleDetailKeys.map((key) => runStore.runs.get(key)),
            ...runStore.pendingReruns.values(),
            ...runStore.pendingDispatches.values(),
        ];
        const active =
            latestRuns.some((run) => activeStates.has(run.status)) ||
            dropped.some((key) => activeStates.has(runStore.runs.get(key)?.run.status)) ||
            followed.some((tracked) => tracked && pollable(tracked));
        const nextAt = monitor.nextPollAt(expectedRequests, active, cooldowns);
        return { listed: listedRepos.size > 0, nextAt, continueMonitoring: eligibleNow || cooldowns.length > 0 };
    }
    function updateMonitorLabel() {
        // Profiles without a token are not polled, so they say nothing about health.
        const clients = currentProfiles().map(clientFor);
        const enabled = pageVisible() && clients.length > 0;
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
                : eligible
                  ? MONITOR_OK
                  : rateLimited
                    ? 'Rate limited · waiting'
                    : 'Paused · update token or check access';
        setMonitorLabel(monitorText, monitorText === MONITOR_OK);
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
            settingsDialog.sync();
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
        // Dispatch lifecycle invalidates after the snapshot is replaced so the form
        // reads new profiles; every changed target (token, repos, deletion) is covered.
        for (const id of changed) {
            try {
                state.dispatchController?.handleProfileChange(id);
                if (!incoming.has(id)) state.dispatchController?.forgetDrafts(id);
            } catch {
                /* Dispatch form clears only its changed target. */
            }
        }
        state.initialLoading = profiles.some((profile) => profile.token && profile.repos.length) && pageVisible();
        update();
        settingsDialog.sync();
        updateMonitorLabel();
        if (!state.initialLoading && (pageVisible() || !currentProfiles().length)) dropPendingFilters();
        if (currentProfiles().length) void monitor.start();
    }
    const loadSettings = CimSettings.createSnapshotLoader(() => settingsStore.load(), applySettings);
    async function loadOlder() {
        if (state.loading) return;
        state.loading = true;
        clearNotice(OLDER_NOTICE);
        render();
        const selected = $(FILTER_SELECTS.profile).value;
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
                if (controller.signal.aborted || !pageVisible()) break;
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
                    if (isAccessError(error)) pauseRepo(entry, id, repo, error);
                    errors.push(`${profile.name} · ${repo}: ${error.message}`);
                }
            }
        } finally {
            done(op);
            state.loading = false;
            update();
        }
        if (errors.length) notify(OLDER_NOTICE, errors.join('\n'));
    }
    const settingsDialog = CimSettingsDialog.createSettingsController({
        document,
        store: settingsStore,
        getProfiles: () => state.profiles,
        getClientEntry: (id) => state.clients.get(id) || null,
        clientFor,
        createClient: () => new CimApi.GitHubClient(),
        startOperation: operation,
        endOperation: done,
        reload: () => loadSettings(),
        isVisible: pageVisible,
        onTested: ({ confirmed } = {}) => {
            updateMonitorLabel();
            if (confirmed) void monitor.refresh();
        },
        onSaved: () => {
            clearNotice(STORAGE_NOTICE);
            setFeedback('Connection saved. Run monitoring is read-only; reruns require Actions write permission.', '');
        },
        onStorageError: reportStorageError,
    });
    $('settings-open').addEventListener('click', () => settingsDialog.open());
    $('setup-open').addEventListener('click', () => settingsDialog.open());
    $('clear-filters').addEventListener('click', clearFilters);
    $(FILTER_SELECTS.profile).addEventListener('change', () => {
        state.profileFilter = $(FILTER_SELECTS.profile).value;
        onFilterChange('profile');
    });
    // Room for the longer label is reserved up front so the header does not shift.
    $('refresh').textContent = REFRESHING_LABEL;
    $('refresh').style.minWidth = `${$('refresh').offsetWidth}px`;
    $('refresh').textContent = REFRESH_LABEL;
    let refreshing = null;
    function showRefreshing(busy) {
        $('refresh').textContent = busy ? REFRESHING_LABEL : REFRESH_LABEL;
        $('refresh').setAttribute('aria-busy', String(busy));
    }
    $('refresh').addEventListener('click', () => {
        for (const entry of state.clients.values()) entry.suspendedRepos.clear();
        state.forceDetailsRefresh = true;
        render();
        showRefreshing(true);
        const cycle = monitor.refresh();
        refreshing = cycle;
        void cycle.finally(() => {
            if (refreshing === cycle) showRefreshing(false);
        });
    });
    $('older').addEventListener('click', () => {
        void loadOlder();
    });
    $(STATUS_MENU).addEventListener('change', () => {
        updateStatusMenu();
        saveFilters();
        update();
    });
    $(STATUS_MENU).addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && $(STATUS_MENU).open) {
            $(STATUS_MENU).open = false;
            $(STATUS_MENU).querySelector('summary').focus();
        }
    });
    document.addEventListener('click', (event) => {
        if (!$(STATUS_MENU).contains(event.target)) $(STATUS_MENU).open = false;
    });
    let searchTimer = null;
    function flushSearch() {
        if (searchTimer === null) return;
        clearTimeout(searchTimer);
        searchTimer = null;
        update();
    }
    $('search').addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(flushSearch, SEARCH_DELAY_MS);
    });
    $('search').addEventListener('blur', flushSearch);
    $('search').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') flushSearch();
    });
    document.addEventListener('pointerdown', () => (pointerDown = true), true);
    for (const type of ['pointerup', 'pointercancel'])
        document.addEventListener(
            type,
            () => {
                pointerDown = false;
                // After the click this release may produce.
                setTimeout(catchUp);
            },
            true
        );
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
        } else {
            void monitor.resume();
            state.dispatchController?.handleVisible();
        }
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
        if (settingsDialog.isWriting()) return;
        clearTimeout(storageTimer);
        storageTimer = setTimeout(() => {
            if (settingsDialog.isWriting()) return;
            void loadSettings()
                .then(() => clearNotice(STORAGE_NOTICE))
                .catch(() => reportStorageError('Could not reload changed profile settings from browser storage.'));
        }, 60);
    });
    if (globalThis.CimDispatch && typeof globalThis.CimDispatch.createDispatchController === 'function') {
        try {
            state.dispatchController = globalThis.CimDispatch.createDispatchController({
                document,
                getProfiles: () => currentProfiles(),
                getClientEntry: (id) => state.clients.get(id) || null,
                onDispatched: (info) => pinDispatchedRun(info),
                onUncertain: ({ profileId, repo, workflowName, ref, workflowUrl }) =>
                    notify(
                        `dispatch:${profileId}/${repo}/${workflowName}/${ref}`,
                        `${profileName(profileId)} · ${repo}: ${workflowName} on ${ref} may have been started. ` +
                            'Check GitHub before starting it again.',
                        { kind: WARNING, url: workflowUrl }
                    ),
                isVisible: pageVisible,
            });
        } catch {
            /* Dispatch stays unavailable without breaking monitoring. */
        }
    }
    $('new-run')?.addEventListener('click', () => {
        clearNotice(NEW_RUN_NOTICE);
        try {
            state.dispatchController?.open();
        } catch {
            notify(NEW_RUN_NOTICE, 'New run is unavailable.');
        }
    });
    restoreFilters();
    void loadSettings().catch(() => reportStorageError('Could not load profile settings from browser storage.'));
})();
