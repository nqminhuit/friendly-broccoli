(function (root, factory) {
    const node = typeof module !== 'undefined' && module.exports;
    const Rules = node ? require('./github-rules.js') : root.CimGitHubRules;
    const dispatch = factory(Rules, node ? require('./workflow-schema.js') : root.CimWorkflowSchema);
    if (node) module.exports = dispatch;
    root.CimDispatch = dispatch;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Rules, Schema) {
    const MAX_WORKFLOWS = 500;
    const UNCERTAIN_ACK = 'I checked GitHub; allow another request';
    const TEXTAREA_MIN_LINES = 2;
    const TEXTAREA_MAX_LINES = 10;
    const ID = {
        dialog: 'dispatch-dialog', profile: 'dispatch-profile', repo: 'dispatch-repo', workflow: 'dispatch-workflow', ref: 'dispatch-ref',
        load: 'dispatch-load', start: 'dispatch-start', inputs: 'dispatch-inputs', note: 'dispatch-schema-note',
    };
    const ACTIVE = 'active';
    const REPO_GONE = 'This repository is no longer in the selected profile.';
    const WORKFLOW_DISABLED = 'This workflow is disabled and cannot be started.';
    const FIX_INPUTS = 'Fix the highlighted inputs before starting.';
    const UNCERTAIN_STATUS = 'Request may have been accepted; check GitHub before retrying.';
    const VERIFY_LINK = 'Open workflow on GitHub to verify ↗';

    const own = (object, key) => (Object.prototype.hasOwnProperty.call(object, key) ? object[key] : '');

    function sameTarget(a, b) {
        return Boolean(a && b) && a.profileId === b.profileId && a.repo === b.repo && a.workflowId === b.workflowId && a.ref === b.ref;
    }

    function targetKey(target) {
        return `${target.profileId}|${target.repo}|${target.workflowId}|${target.ref}`;
    }

    // A draft value only comes back if the input can still hold it.
    function draftFits(input, draft) {
        if (draft.type !== input.type) return false;
        if (input.type !== 'choice') return true;
        return draft.value === '' ? !input.required : (input.options || []).includes(draft.value);
    }

    function text(parent, tag, value, className) {
        const node = parent.ownerDocument.createElement(tag);
        node.textContent = value ?? '';
        if (className) node.className = className;
        parent.append(node);
        return node;
    }

    function createDispatchController({ document, getProfiles, getClientEntry, onDispatched, onUncertain, isVisible }) {
        const $ = (id) => document.getElementById(id);
        // Uncertain dispatches are keyed per immutable target+body; a resolved B never clears A.
        // Drafts map profile -> repository and workflow -> input name, in memory only.
        const state = {
            generation: 0, listController: null, fileController: null, repoController: null, submitController: null, interrupted: false,
            submitBusy: false, submitSeq: 0, uncertain: new Map(), workflows: [], workflowsTruncated: false, target: null, schemaReady: false,
            message: null, result: null, shownResult: '', invalid: new Set(), drafts: new Map(),
        };

        function profiles() { try { return getProfiles() || []; } catch { return []; } }

        function visible() { try { const check = isVisible; return typeof check === 'function' ? check() !== false : true; } catch { return true; } }

        function dialogOpen() { try { return Boolean($(ID.dialog)?.open); } catch { return false; } }

        const fittedTextareas = new WeakMap();

        // String fields grow with their wrapped content between a compact and a roomy
        // height, and are never capped, so a manual resize survives until text or width changes.
        function fitTextarea(field) {
            if (!field || field.tagName !== 'TEXTAREA') return;
            const view = document && document.defaultView;
            const style = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(field) : null;
            if (!style) return;
            const prior = fittedTextareas.get(field);
            const width = field.clientWidth;
            if (prior && prior.value === field.value && prior.width === width) return;
            const lineHeight = parseFloat(style.lineHeight);
            if (!Number.isFinite(lineHeight) || lineHeight <= 0) return;
            const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
            const border = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
            field.style.height = 'auto';
            const content = field.scrollHeight + border;
            const compact = lineHeight * TEXTAREA_MIN_LINES + padding + border;
            const roomy = lineHeight * TEXTAREA_MAX_LINES + padding + border;
            field.style.height = Math.round(Math.min(Math.max(content, compact), roomy)) + 'px';
            fittedTextareas.set(field, { value: field.value, width: field.clientWidth });
        }

        function fitTextareas() {
            const box = $(ID.inputs);
            if (!box || typeof box.querySelectorAll !== 'function') return;
            for (const field of box.querySelectorAll('textarea')) fitTextarea(field);
        }

        // Every read/post continuation must recheck lifetime: open dialog, visible page,
        // current generation, and owning profile credential.
        function readAlive(generation, entry, captured) {
            if (generation !== state.generation || !dialogOpen() || !visible()) return false;
            if (!entry || !captured) return false;
            try { if (getClientEntry(captured.profileId) !== entry || entry.token !== captured.token) return false; } catch { return false; }
            return true;
        }

        function appendLink(box, { label, href }) {
            const safe = Rules.safeGitHubUrl(href);
            if (!safe) { text(box, 'span', label, 'dispatch-result-text'); return; }
            const link = document.createElement('a');
            link.href = safe;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = label;
            box.append(link);
        }

        function acknowledge(keys) {
            for (const key of keys) state.uncertain.delete(key);
            state.message = null;
            state.result = null;
            renderStatus();
            // Acknowledging is an explicit gesture, so missing inputs reload (GET only, never POST).
            if (!state.schemaReady && dialogOpen() && visible()) void loadSchema();
        }

        // The only writer of the status strip and of Start's disabled state.
        function renderStatus() {
            const matches = matchingUncertain(currentSelection());
            const uncertain = matches.length > 0;
            const message = state.message || (uncertain ? { text: UNCERTAIN_STATUS, kind: 'error' } : null);
            const status = $('dispatch-status');
            if (status) {
                status.textContent = message?.text || '';
                status.className = `dispatch-status ${message?.kind || ''}`;
                status.hidden = !message;
            }
            const link = uncertain ? { label: VERIFY_LINK, href: matches[0][1].workflowUrl } : state.result;
            const keys = matches.map(([key]) => key);
            const shown = JSON.stringify([link, keys]);
            const box = $('dispatch-result');
            // Rebuilding unchanged content would drop its focus and announce it again.
            if (box && shown !== state.shownResult) {
                state.shownResult = shown;
                box.replaceChildren();
                if (link) appendLink(box, link);
                if (uncertain) {
                    const button = text(box, 'button', UNCERTAIN_ACK, 'button quiet');
                    button.type = 'button';
                    button.addEventListener('click', () => acknowledge(keys));
                }
            }
            const start = $(ID.start);
            if (start) start.disabled = state.submitBusy || !state.schemaReady || uncertain;
        }

        function say(message, kind = 'error') {
            state.message = message ? { text: message, kind } : null;
            renderStatus();
        }

        function abortReads() {
            for (const key of ['listController', 'fileController', 'repoController']) {
                try { state[key]?.abort(); } catch { /* Aborted reads stay silent. */ }
                state[key] = null;
            }
        }

        function renderNote(message) {
            const note = $(ID.note);
            if (!note) return;
            // A truncated workflow listing stays visible across schema reloads.
            const truncated = state.workflowsTruncated && state.workflows.length;
            const suffix = truncated ? ` Showing the first ${state.workflows.length} workflows; the repository list is truncated.` : '';
            note.textContent = `${message || ''}${suffix}`;
            note.hidden = !note.textContent;
        }

        function invalidateSchema(message) {
            try { state.fileController?.abort(); } catch { /* Stale schema reads never restore. */ }
            state.fileController = null;
            // Readiness clears with the form: submission needs a freshly loaded schema.
            state.schemaReady = false;
            state.target = null;
            state.invalid.clear();
            $(ID.inputs)?.replaceChildren();
            renderNote(message);
            renderStatus();
        }

        function setControlsEnabled(enabled) {
            for (const id of [ID.profile, ID.repo, ID.workflow, ID.ref, ID.load]) {
                const node = $(id);
                if (node) node.disabled = !enabled;
            }
        }

        function matchingUncertain(selection) {
            return [...state.uncertain].filter(([, record]) => sameTarget(record, selection));
        }

        function currentSelection() {
            const value = (id) => $(id)?.value || '';
            return { profileId: value(ID.profile), repo: value(ID.repo), workflowId: value(ID.workflow), ref: value(ID.ref).trim() };
        }

        function syncRepoOptions() {
            const list = profiles();
            const profileSelect = $(ID.profile);
            const priorProfile = profileSelect?.value || '';
            if (profileSelect) {
                profileSelect.replaceChildren();
                for (const profile of list) {
                    const option = document.createElement('option');
                    option.value = profile.id;
                    option.textContent = `${profile.name} · ${profile.repos.length} repositories`;
                    profileSelect.append(option);
                }
                if (list.some((item) => item.id === priorProfile)) profileSelect.value = priorProfile;
                profileSelect.disabled = !list.length;
            }
            const active = list.find((item) => item.id === (profileSelect?.value || '')) || list[0];
            const repoSelect = $(ID.repo);
            const priorRepo = repoSelect?.value || '';
            if (repoSelect) {
                repoSelect.replaceChildren();
                for (const repo of active?.repos || []) {
                    const option = document.createElement('option');
                    option.value = repo;
                    option.textContent = repo;
                    repoSelect.append(option);
                }
                if ((active?.repos || []).includes(priorRepo)) repoSelect.value = priorRepo;
                repoSelect.disabled = !(active?.repos || []).length;
            }
        }

        async function loadReposAndWorkflows() {
            if (!dialogOpen() || !visible()) return;
            const selection = currentSelection();
            const profile = profiles().find((item) => item.id === selection.profileId);
            if (!profile) { say('Add a connection profile with a token to start a workflow.'); invalidateSchema(''); return; }
            abortReads();
            invalidateSchema('');
            state.workflows = [];
            state.workflowsTruncated = false;
            const generation = ++state.generation;
            state.result = null;
            say('');
            const workflowSelect = $(ID.workflow);
            if (workflowSelect) { workflowSelect.replaceChildren(new Option('Loading workflows…', '')); workflowSelect.disabled = true; }
            const entry = getClientEntry(selection.profileId);
            if (!entry || !entry.token) { say('This profile lost its token. Reopen after saving a token.'); return; }
            if (!profile.repos.includes(selection.repo) && selection.repo) { say(REPO_GONE); return; }
            const captured = { profileId: selection.profileId, token: entry.token, repo: selection.repo || profile.repos[0] || '' };
            // Default branch + workflow listing use the owning profile client gates.
            const repoController = new AbortController();
            state.repoController = repoController;
            let defaultBranch = '';
            if (captured.repo && captured.repo.includes('/')) {
                const [owner, name] = captured.repo.split('/');
                try {
                    const repo = await entry.client.getRepo(owner, name, { signal: repoController.signal });
                    if (!readAlive(generation, entry, captured)) return;
                    if (typeof repo?.default_branch === 'string' && repo.default_branch) defaultBranch = repo.default_branch;
                } catch (error) {
                    if (!readAlive(generation, entry, captured)) return;
                    // Contents/write failures must not suspend run monitoring; show form-only error.
                    if (error?.kind !== 'cancelled') say(`Could not read ${captured.repo}: ${error.message || 'request failed.'}`);
                } finally {
                    if (state.repoController === repoController) state.repoController = null;
                }
            }
            if (!readAlive(generation, entry, captured)) return;
            const refInput = $(ID.ref);
            if (refInput && !refInput.value.trim() && defaultBranch) refInput.value = defaultBranch;
            if (refInput) refInput.placeholder = defaultBranch || 'main';
            await loadWorkflows(captured, entry, generation);
        }

        async function loadWorkflows(captured, entry, generation) {
            const workflowSelect = $(ID.workflow);
            const [owner, name] = String(captured.repo || '').split('/');
            if (!owner || !name) {
                if (workflowSelect) { workflowSelect.replaceChildren(new Option('Select a repository first', '')); workflowSelect.disabled = true; }
                return;
            }
            const listController = new AbortController();
            state.listController = listController;
            const workflows = new Map();
            const seenPages = new Set();
            let url = null;
            let truncated = false;
            try {
                do {
                    // A repeated Link page means the listing cycles: surface it, never spin.
                    if (url && seenPages.has(url)) { truncated = true; break; }
                    if (url) seenPages.add(url);
                    const page = await entry.client.listWorkflows(owner, name, url ? { url, signal: listController.signal } : { signal: listController.signal });
                    if (!readAlive(generation, entry, captured)) return;
                    for (const item of page.workflows) {
                        if (item && (typeof item.id === 'number' || typeof item.id === 'string') && !workflows.has(String(item.id))) workflows.set(String(item.id), item);
                        if (workflows.size >= MAX_WORKFLOWS) break;
                    }
                    url = page.links?.next || null;
                    // Never assume the first page holds the target workflow.
                    if (workflows.size >= MAX_WORKFLOWS) { truncated = true; break; }
                } while (url);
            } catch (error) {
                if (!readAlive(generation, entry, captured)) return;
                if (error?.kind === 'cancelled') return;
                say(`Could not list workflows: ${error.message || 'request failed.'}`);
                if (workflowSelect) { workflowSelect.replaceChildren(new Option('Workflows unavailable', '')); workflowSelect.disabled = true; }
                return;
            } finally {
                if (state.listController === listController) state.listController = null;
            }
            if (!readAlive(generation, entry, captured)) return;
            state.workflows = [...workflows.values()];
            state.workflowsTruncated = truncated;
            renderWorkflowOptions(captured);
        }

        function renderWorkflowOptions(captured) {
            const workflowSelect = $(ID.workflow);
            if (!workflowSelect) return;
            const prior = workflowSelect.value || '';
            workflowSelect.replaceChildren();
            if (!state.workflows.length) {
                workflowSelect.append(new Option('No workflows found', ''));
                workflowSelect.disabled = true;
                invalidateSchema('No workflows were returned for this repository.');
                return;
            }
            for (const item of state.workflows) {
                const id = String(item.id ?? '');
                const label = `${item.name || item.path || `Workflow ${id}`}${item.state && item.state !== ACTIVE ? ` · ${item.state} (cannot start)` : ''}`;
                const option = new Option(label, id);
                option.dataset.path = typeof item.path === 'string' ? item.path : '';
                option.dataset.state = typeof item.state === 'string' ? item.state : ACTIVE;
                workflowSelect.append(option);
            }
            workflowSelect.disabled = false;
            if ([...workflowSelect.options].some((option) => option.value === prior)) workflowSelect.value = prior;
            const chosen = workflowSelect.selectedOptions[0];
            if (chosen && chosen.dataset.state && chosen.dataset.state !== ACTIVE) invalidateSchema(WORKFLOW_DISABLED);
            else void loadSchema();
        }

        async function loadSchema() {
            if (!dialogOpen() || !visible()) return;
            const selection = currentSelection();
            const profile = profiles().find((item) => item.id === selection.profileId);
            const entry = selection.profileId ? getClientEntry(selection.profileId) : null;
            const workflowOption = $(ID.workflow)?.selectedOptions[0];
            const workflowPath = workflowOption?.dataset.path || '';
            const workflowState = workflowOption?.dataset.state || ACTIVE;
            // The previous target's status must not outlive its form.
            state.message = null;
            invalidateSchema('');
            if (!profile || !entry || !entry.token || !selection.repo || !selection.workflowId || !selection.ref) {
                invalidateSchema(!selection.ref ? 'Enter a branch or tag ref, then load inputs.' : '');
                return;
            }
            // A removed repo stays non-dispatchable even when the client object is shared.
            if (!profile.repos.includes(selection.repo)) { invalidateSchema(REPO_GONE); return; }
            if (workflowState !== ACTIVE) { invalidateSchema(WORKFLOW_DISABLED); return; }
            if (workflowPath && !Rules.isWorkflowPath(workflowPath)) { invalidateSchema('This workflow file path is unsupported.'); return; }
            const generation = ++state.generation;
            try { state.fileController?.abort(); } catch { /* Replace outstanding reads. */ }
            const fileController = new AbortController();
            state.fileController = fileController;
            say('Loading workflow inputs…', '');
            const captured = { ...selection, token: entry.token, workflowPath };
            const [owner, name] = captured.repo.split('/');
            try {
                const file = await entry.client.getWorkflowFile(owner, name, captured.workflowPath || captured.workflowId, captured.ref, { signal: fileController.signal });
                if (!readAlive(generation, entry, captured)) return;
                const parsed = Schema.parseWorkflowYaml(file.text);
                // Stale YAML must never restore another workflow/ref/account form.
                if (!sameTarget(captured, currentSelection())) return;
                if (!parsed.dispatchable) { invalidateSchema(parsed.reason); say(parsed.reason); return; }
                renderInputs(parsed.inputs, captured);
                const count = parsed.inputs.length;
                // A revisited uncertain target shows its warning instead.
                if (matchingUncertain(captured).length) say('');
                else if (count) say(`Loaded ${count} input${count === 1 ? '' : 's'} from ${captured.ref}.`, 'success');
                else say(`This workflow takes no inputs on ${captured.ref}. Review and start.`, 'success');
            } catch (error) {
                if (!readAlive(generation, entry, captured)) return;
                if (error?.kind === 'cancelled') return;
                if (!sameTarget(captured, currentSelection())) return;
                invalidateSchema('');
                say(error.message || 'Could not load workflow inputs.');
            } finally {
                if (state.fileController === fileController) state.fileController = null;
            }
        }

        function renderInputs(inputs, captured) {
            captured.inputsSchema = inputs;
            state.target = captured;
            state.schemaReady = true;
            state.invalid.clear();
            const box = $(ID.inputs);
            if (!box) return;
            box.replaceChildren();
            // Provider payload limit applies at submit; fields never truncate input.
            renderNote(`Inputs reflect ${captured.workflowPath || captured.workflowId} at ref ${captured.ref}.`);
            const draft = state.drafts.get(captured.profileId)?.get(draftKey(captured));
            for (const [index, input] of inputs.entries()) {
                const wrap = document.createElement('label');
                wrap.className = 'dispatch-field';
                wrap.dataset.input = input.name;
                const head = document.createElement('span');
                head.className = 'dispatch-field-head';
                text(head, 'strong', `${input.name}${input.required ? ' (required)' : ''}`);
                if (input.description) text(head, 'small', input.description, 'dispatch-help');
                text(head, 'small', `Type: ${input.type}${input.type === 'choice' && input.options ? ` (${input.options.length} options)` : ''}${input.type === 'environment' ? ' · GitHub environment name' : ''}`, 'dispatch-help');
                wrap.append(head);
                if (input.type === 'boolean') {
                    const check = document.createElement('input');
                    check.type = 'checkbox';
                    check.name = input.name;
                    check.checked = input.default === true;
                    check.setAttribute('aria-label', input.name);
                    wrap.append(check);
                } else if (input.type === 'choice') {
                    const select = document.createElement('select');
                    select.name = input.name;
                    select.setAttribute('aria-label', input.name);
                    if (!input.required) select.append(new Option('Use workflow default', ''));
                    for (const option of input.options || []) select.append(new Option(option, option));
                    if (typeof input.default === 'string' && (input.options || []).includes(input.default)) select.value = input.default;
                    wrap.append(select);
                } else if (input.type === 'number') {
                    const field = document.createElement('input');
                    field.type = 'number';
                    field.step = 'any';
                    field.name = input.name;
                    field.setAttribute('aria-label', input.name);
                    if (typeof input.default === 'number') field.value = String(input.default);
                    if (input.required) field.setAttribute('aria-required', 'true');
                    wrap.append(field);
                } else {
                    // Strings use a multiline-capable control so pasted newlines survive;
                    // environments stay single-line names. No field truncates input.
                    const field = input.type === 'environment'
                        ? (() => { const node = document.createElement('input'); node.type = 'text'; return node; })()
                        : document.createElement('textarea');
                    field.name = input.name;
                    field.setAttribute('aria-label', input.name);
                    if (typeof input.default === 'string') field.value = input.default;
                    if (input.type === 'environment') field.placeholder = 'environment name';
                    if (input.required) field.setAttribute('aria-required', 'true');
                    wrap.append(field);
                }
                const error = document.createElement('span');
                error.className = 'dispatch-error';
                error.hidden = true;
                error.dataset.errorFor = input.name;
                error.id = `dispatch-error-${index}`;
                const saved = draft?.get(input.name);
                if (saved && draftFits(input, saved)) {
                    const field = wrap.querySelector('[name]');
                    if (input.type === 'boolean') field.checked = saved.value;
                    else field.value = saved.value;
                }
                wrap.append(error);
                box.append(wrap);
            }
            fitTextareas();
        }

        function readFormValues() {
            const box = $(ID.inputs);
            const values = Object.create(null);
            if (!box) return values;
            for (const wrap of box.querySelectorAll('[data-input]')) {
                const name = wrap.dataset.input;
                const field = wrap.querySelector('[name]');
                if (!field) continue;
                if (field.type === 'checkbox') values[name] = field.checked;
                else values[name] = field.value;
            }
            return values;
        }

        function draftKey(target) {
            return `${target.repo}|${target.workflowId}`;
        }

        function rememberEdit(field) {
            const target = state.target;
            const input = target?.inputsSchema.find((item) => item.name === field?.name);
            if (!input) return;
            if (!state.drafts.has(target.profileId)) state.drafts.set(target.profileId, new Map());
            const drafts = state.drafts.get(target.profileId);
            if (!drafts.has(draftKey(target))) drafts.set(draftKey(target), new Map());
            drafts.get(draftKey(target)).set(input.name, { type: input.type, value: field.type === 'checkbox' ? field.checked : field.value });
        }

        function markField(wrap, message) {
            const field = wrap.querySelector('[name]');
            const error = wrap.querySelector('[data-error-for]');
            if (error) {
                error.textContent = message;
                error.hidden = !message;
            }
            if (!field) return;
            if (message) {
                field.setAttribute('aria-invalid', 'true');
                if (error) field.setAttribute('aria-describedby', error.id);
            } else {
                field.removeAttribute?.('aria-invalid');
                field.removeAttribute?.('aria-describedby');
            }
        }

        function showFieldErrors(errors) {
            state.invalid = new Set(Object.keys(errors));
            let first = null;
            for (const wrap of $(ID.inputs)?.querySelectorAll('[data-input]') || []) {
                const message = own(errors, wrap.dataset.input);
                markField(wrap, message);
                if (message) first ||= wrap;
            }
            first?.querySelector('[name]')?.focus({ preventScroll: true });
            first?.scrollIntoView?.({ block: 'nearest' });
        }

        // Editing only ever clears errors; new ones wait for the next Start.
        function recheckField(name) {
            if (!state.invalid.has(name)) return;
            const { errors } = Schema.validateDispatchValues(state.target.inputsSchema, readFormValues());
            const message = own(errors, name);
            const wrap = [...$(ID.inputs).querySelectorAll('[data-input]')].find((node) => node.dataset.input === name);
            if (wrap) markField(wrap, message);
            if (!message) state.invalid.delete(name);
            if (!state.invalid.size && state.message?.text === FIX_INPUTS) say('');
        }

        function inputEdited(event) {
            fitTextarea(event?.target);
            rememberEdit(event?.target);
            recheckField(event?.target?.name);
        }

        async function submit(event) {
            event?.preventDefault();
            // One active submission owns busy/controls/result; concurrent submits wait.
            if (state.submitBusy) return;
            if (!dialogOpen() || !visible()) { say('Reopen the dialog while the dashboard is visible to start.'); return; }
            const selection = currentSelection();
            const profile = profiles().find((item) => item.id === selection.profileId);
            const entry = selection.profileId ? getClientEntry(selection.profileId) : null;
            if (!profile || !entry || !entry.token) { say('Select a connection profile with a token first.'); return; }
            const workflowOption = $(ID.workflow)?.selectedOptions[0];
            const workflowName = workflowOption ? workflowOption.textContent : selection.workflowId;
            const workflowPath = workflowOption?.dataset.path || selection.workflowId;
            const workflowState = workflowOption?.dataset.state || ACTIVE;
            if (!selection.repo || !selection.workflowId || !selection.ref) { say('Choose a repository, workflow, and ref before starting.'); return; }
            // Stale DOM never dispatches: repo must belong to the profile, workflow active,
            // ref must match the loaded schema target.
            if (!profile.repos.includes(selection.repo)) { say(REPO_GONE); return; }
            if (workflowState !== ACTIVE) { say(WORKFLOW_DISABLED); return; }
            if (!state.schemaReady || !sameTarget(state.target, selection)) { say('Load inputs for this workflow and ref first.'); return; }
            const checked = Schema.validateDispatchValues(state.target.inputsSchema, readFormValues());
            showFieldErrors(checked.errors);
            if (!checked.ok) { say(FIX_INPUTS); return; }
            if (Schema.isPayloadTooLarge(selection.ref, checked.inputs)) {
                say(`Workflow inputs exceed the ${Rules.MAX_PAYLOAD_CHARS} character payload limit.`);
                return;
            }
            // Repeat identical uncertain dispatches stay gated until explicit acknowledgement.
            const gateKey = `${targetKey(selection)}|${JSON.stringify(checked.inputs)}`;
            if (state.uncertain.has(gateKey)) { say('This exact request is uncertain. Check GitHub, then acknowledge to allow another request.'); return; }
            // Snapshot immutable target+PAT; ownership is rechecked after sending.
            const captured = { ...selection, token: entry.token, workflowPath, inputs: checked.inputs, workflowName };
            const owned = () => {
                try { return getClientEntry(captured.profileId) === entry && entry.token === captured.token; } catch { return false; }
            };
            const stillCurrent = () => sameTarget(captured, currentSelection());
            const seq = ++state.submitSeq;
            const isOwner = () => state.submitSeq === seq;
            state.submitBusy = true;
            state.result = null;
            setControlsEnabled(false);
            say('Starting workflow…', '');
            const [owner, name] = captured.repo.split('/');
            try {
                const outcome = await entry.client.dispatchWorkflow(owner, name, captured.workflowId, { ref: captured.ref, inputs: captured.inputs, signal: submitSignal() });
                if (!isOwner()) return;
                state.drafts.get(captured.profileId)?.delete(draftKey(captured));
                if (!stillCurrent()) return;
                if (!owned() || !dialogOpen()) { say('The selected profile changed during the request. Check GitHub for this workflow.'); return; }
                // Only this exact target+body resolves; other uncertain targets stay gated.
                state.uncertain.delete(gateKey);
                state.result = { label: `Open run ${outcome.runId} on GitHub ↗`, href: outcome.htmlUrl };
                say(`Workflow requested. Monitoring run ${outcome.runId}.`, 'success');
                const { profileId, repo, token } = captured;
                try { await onDispatched?.({ profileId, repo, runId: outcome.runId, token, htmlUrl: outcome.htmlUrl }); } catch { /* Pinning never blocks the result link. */ }
            } catch (error) {
                if (!isOwner()) return;
                if (!owned()) { if (stillCurrent() || dialogOpen()) say('The selected profile changed. Check GitHub before retrying.'); return; }
                if (error?.ambiguous) {
                    // Ambiguous dispatch has no known run ID: link the workflow page, never newest row.
                    const file = encodeURIComponent(String(captured.workflowPath).split('/').pop());
                    const workflowUrl = `https://github.com/${captured.repo}/actions/workflows/${file}`;
                    const { profileId, repo, workflowId, ref } = captured;
                    // Owned uncertainty survives close/reopen even when the form moved.
                    state.uncertain.set(gateKey, { profileId, repo, workflowId, ref, workflowUrl });
                    if (!dialogOpen()) {
                        try { onUncertain?.({ profileId, repo, workflowName, ref, workflowUrl }); } catch { /* The gate stands without the notice. */ }
                    } else if (stillCurrent()) say('');
                } else if (stillCurrent()) {
                    // Queued POST cancelled before send leaves no request and no gate.
                    const cancelled = error?.kind === 'cancelled';
                    say(cancelled ? 'Start was cancelled before GitHub received it. Review and try again.' : error.message || 'Could not start the workflow.');
                }
            } finally {
                // A stale operation never enables or clobbers a newer submission.
                if (isOwner()) {
                    state.submitBusy = false;
                    if (dialogOpen()) setControlsEnabled(true);
                    renderStatus();
                    // Disabling the pressed button drops focus to the page.
                    if (dialogOpen() && document.activeElement && document.activeElement === document.body) $(ID.start)?.focus({ preventScroll: true });
                }
            }
        }

        function submitSignal() {
            try { state.submitController?.abort(); } catch { /* Replace prior submit. */ }
            state.submitController = new AbortController();
            return state.submitController.signal;
        }

        function abortSubmit() {
            // Closing or hiding never declares the workflow stopped: a sent POST stays uncertain.
            try { state.submitController?.abort(); } catch { /* The POST's own catch records it. */ }
        }

        function open() {
            const dialog = $(ID.dialog);
            if (!dialog) return;
            syncRepoOptions();
            // Never carry a stale ref from another account/repo into a new target.
            const now = currentSelection();
            const refInput = $(ID.ref);
            if (refInput && (!state.target || state.target.profileId !== now.profileId || state.target.repo !== now.repo)) refInput.value = '';
            if (!dialog.open) { dialog.showModal(); const first = $(ID.profile); first?.focus({ preventScroll: true }); }
            if (!dialogOpen() || !visible()) return;
            // Reopening restores controls an aborted submission may have disabled.
            setControlsEnabled(true);
            void loadReposAndWorkflows();
        }

        // Closing invalidates reads and the form, keeps owned uncertainty and drafts, and never settles another operation's busy flag.
        function noteClosed() {
            abortReads();
            abortSubmit();
            state.generation++;
            state.interrupted = false;
            invalidateSchema('');
        }

        function close() {
            noteClosed();
            const dialog = $(ID.dialog);
            if (dialog?.open) dialog.close();
            $('new-run')?.focus({ preventScroll: true });
        }

        // A loaded form stays usable after hiding; only requests in flight are dropped.
        function handleHidden() {
            const loading = Boolean(state.repoController || state.listController || state.fileController);
            abortReads();
            abortSubmit();
            state.generation++;
            if (!loading) return;
            state.interrupted = true;
            say('');
        }

        function handleVisible() {
            if (!state.interrupted || !dialogOpen() || !visible()) return;
            state.interrupted = false;
            if (state.schemaReady) return;
            if (state.workflows.length) void loadSchema();
            else void loadReposAndWorkflows();
        }

        // For removed profiles only: a changed token keeps its drafts.
        function forgetDrafts(profileId) {
            state.drafts.delete(profileId);
        }

        function handleProfileChange(profileId) {
            // Clear only the changed profile's records; other profiles stay usable.
            for (const [key, record] of [...state.uncertain]) {
                if (record.profileId === profileId) state.uncertain.delete(key);
            }
            // Unrelated selections keep their form and in-flight operations.
            const selection = currentSelection();
            if (selection.profileId !== profileId && state.target?.profileId !== profileId) return;
            abortReads();
            abortSubmit();
            state.generation++;
            state.submitSeq++;
            state.submitBusy = false;
            state.result = null;
            state.message = null;
            invalidateSchema('');
            syncRepoOptions();
            // A removed profile/repo never dispatches through stale selectors, and controls disabled mid-POST stay usable.
            setControlsEnabled(true);
            say('This profile changed. Reselect it to start a workflow.');
        }

        // Target changes invalidate old fields/schema and abort outstanding reads.
        // Ref invalidates on every keystroke without network traffic per keystroke.
        const refChanged = () => {
            state.generation++;
            state.message = null;
            invalidateSchema('Ref changed. Load inputs for this ref.');
        };
        const clearRef = () => { const ref = $(ID.ref); if (ref) ref.value = ''; };
        $(ID.profile)?.addEventListener('change', () => { syncRepoOptions(); clearRef(); void loadReposAndWorkflows(); });
        $(ID.repo)?.addEventListener('change', () => { clearRef(); void loadReposAndWorkflows(); });
        $(ID.workflow)?.addEventListener('change', () => { void loadSchema(); });
        $(ID.load)?.addEventListener('click', () => { void loadSchema(); });
        // No 'change' listener: it fires on blur after Enter and would drop the just-loaded form.
        $(ID.ref)?.addEventListener('input', refChanged);
        $(ID.ref)?.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            void loadSchema();
        });
        // Delegated listeners: no per-keystroke reads or network.
        $(ID.inputs)?.addEventListener('input', inputEdited);
        $(ID.inputs)?.addEventListener('change', inputEdited);
        // Narrowing the window re-wraps open fields; unchanged text and width keep a manual resize.
        document.defaultView?.addEventListener?.('resize', () => fitTextareas());
        $('dispatch-form')?.addEventListener('submit', (event) => { void submit(event); });
        $('dispatch-close')?.addEventListener('click', () => close());
        // closedby="any" needs Chrome 134; backdrop clicks only count when press and release are both outside the box (padding/scrollbar clicks also target the dialog).
        const dialogEl = $(ID.dialog);
        const outsideBox = (event) => {
            const r = dialogEl.getBoundingClientRect();
            return event.target === dialogEl && (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom);
        };
        let pressedOutside = false;
        dialogEl?.addEventListener('pointerdown', (event) => { pressedOutside = outsideBox(event); });
        dialogEl?.addEventListener('click', (event) => {
            const wasOutside = pressedOutside;
            pressedOutside = false;
            if (wasOutside && outsideBox(event)) close();
        });
        // Escape stops the lifetime synchronously; close only acts while still closed.
        dialogEl?.addEventListener('cancel', () => { noteClosed(); });
        dialogEl?.addEventListener('close', () => {
            if (dialogEl.open) return;
            noteClosed();
        });

        return { open, close, handleHidden, handleVisible, handleProfileChange, forgetDrafts, _state: state };
    }

    return { createDispatchController };
});
