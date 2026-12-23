(function (root, factory) {
    const dialog = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = dialog;
    root.CimSettingsDialog = dialog;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    const ID = {
        dialog: 'settings-dialog',
        select: 'profile-select',
        create: 'profile-new',
        name: 'profile-name',
        repositories: 'repositories',
        token: 'token',
        remember: 'remember',
        forget: 'forget-token',
        remove: 'profile-delete',
        save: 'save-settings',
        test: 'test-access',
    };
    const SUCCESS = 'success';
    const ERROR = 'error';
    const ACCESS_CONFIRMED = 'access confirmed';
    const NEW_CONNECTION = 'New connection';
    const NO_REPOSITORIES = 'Add at least one repository.';
    const NO_TOKEN = 'Enter a personal access token.';
    const DISCARD_EDITS = 'Discard the unsaved changes to this connection?';
    const TEST_CANCELLED = 'Access test cancelled.';

    function createSettingsController({
        document,
        store,
        getProfiles,
        getClientEntry,
        clientFor,
        createClient,
        startOperation,
        endOperation,
        reload,
        isVisible,
        onTested,
        onSaved,
        onStorageError,
    }) {
        const $ = (id) => document.getElementById(id);
        const state = { selected: '', editingId: null, busy: false, writeBusy: false, testOperation: null, filled: '' };
        const findProfile = (id) => getProfiles().find((profile) => profile.id === id);
        const abortTest = () => state.testOperation?.controller.abort();

        function setMessage(message, kind = '', announce = true) {
            const target = $('settings-message');
            target.setAttribute('aria-live', announce ? 'polite' : 'off');
            target.textContent = message;
            target.className = `settings-message ${kind}`;
        }
        function reportFailure(message) {
            setMessage(message, ERROR);
            onStorageError(message);
        }
        function sync() {
            const profiles = getProfiles();
            const select = $(ID.select);
            select.replaceChildren(
                new Option('Select a saved profile…', ''),
                ...profiles.map((profile) => new Option(`${profile.name} · ${profile.repos.length} repositories`, profile.id))
            );
            if (!findProfile(state.selected)) state.selected = profiles[0]?.id || '';
            select.value = state.editingId === null ? '' : state.editingId;
            $(ID.remove).disabled = !state.editingId || !findProfile(state.editingId);
            $(ID.forget).disabled = !state.editingId || !findProfile(state.editingId)?.token;
        }
        function show() {
            if (!$(ID.dialog).open) $(ID.dialog).showModal();
        }
        const formValues = () =>
            JSON.stringify([$(ID.name).value, $(ID.repositories).value, $(ID.remember).checked, $(ID.token).value]);
        // Closing already discards edits, so only an open dialog has any to lose.
        const mayDiscard = () => !$(ID.dialog).open || formValues() === state.filled || confirm(DISCARD_EDITS);
        // Disabling a focused control drops focus, possibly only at the next frame; leave it alone if the user moved it.
        function restoreFocus(...targets) {
            const active = document.activeElement;
            if (!$(ID.dialog).open || (active !== document.body && !active.disabled)) return;
            targets.find((target) => !target.disabled)?.focus();
        }
        function fillForm(profile) {
            $('profile-id').value = profile?.id || '';
            $(ID.name).value = profile?.name || '';
            $(ID.repositories).value = profile?.repos.join('\n') || '';
            $(ID.remember).checked = profile?.rememberToken === true;
            $(ID.token).value = '';
            $(ID.forget).disabled = !profile?.token;
            $(ID.remove).disabled = !profile;
            $('settings-mode').textContent = profile ? 'Edit connection' : NEW_CONNECTION;
            state.filled = formValues();
        }
        function open(profileId) {
            // Click listeners pass an Event here, which matches no profile.
            const requested = findProfile(profileId);
            if (requested) {
                abortTest();
                state.selected = state.editingId = requested.id;
            } else if (!findProfile(state.editingId)) state.editingId = findProfile(state.selected) ? state.selected : null;
            sync();
            fillForm(findProfile(state.editingId));
            setMessage('Blank PAT keeps only this profile’s existing token.');
            show();
            if (requested && !requested.token) $(ID.token).focus();
        }
        function openNew() {
            if (!mayDiscard()) {
                $(ID.select).value = state.editingId || '';
                return;
            }
            abortTest();
            state.editingId = null;
            sync();
            $(ID.select).value = '';
            fillForm();
            setMessage('Enter a PAT for this new profile. Blank PAT keeps only this profile’s existing token.');
            show();
        }
        function validateForm() {
            const parsed = CimSettings.parseRepositories($(ID.repositories).value);
            if (parsed.errors.length) throw new Error(parsed.errors.join('\n'));
            if (!parsed.repos.length) throw new Error(NO_REPOSITORIES);
            const token = $(ID.token).value.trim() || (state.editingId ? findProfile(state.editingId)?.token : '') || '';
            if (!token) throw new Error(NO_TOKEN);
            return { repos: parsed.repos, token };
        }
        async function testAccess() {
            if (state.busy) return;
            const targetId = state.editingId;
            const profile = targetId ? findProfile(targetId) : null;
            state.busy = true;
            setBusy(true);
            const op = startOperation(targetId || 'pending');
            state.testOperation = op;
            let confirmed = false;
            let progress = '';
            try {
                const proposed = validateForm();
                const client = profile?.token === proposed.token ? clientFor(profile).client : createClient();
                if (client !== (profile && getClientEntry(profile.id)?.client)) client.reset(proposed.token);
                const messages = [];
                for (const [index, repo] of proposed.repos.entries()) {
                    if (op.controller.signal.aborted || !isVisible()) break;
                    const [owner, name] = repo.split('/');
                    progress = `Testing ${index + 1} of ${proposed.repos.length}: ${repo}…`;
                    // Only the final result is announced, not every step.
                    setMessage(progress, '', false);
                    try {
                        await client.testRepo(owner, name, op.controller.signal);
                        if (
                            !op.controller.signal.aborted &&
                            profile?.token === proposed.token &&
                            getClientEntry(profile.id)?.client === client
                        ) {
                            getClientEntry(profile.id).suspendedRepos.delete(CimRunStore.repoKey(repo));
                            confirmed = true;
                        }
                        messages.push(`${repo}: ${ACCESS_CONFIRMED}`);
                    } catch (error) {
                        if (error.kind === 'cancelled') break;
                        messages.push(`${repo}: ${error.message}`);
                    }
                }
                if (!op.controller.signal.aborted)
                    setMessage(
                        messages.join('\n') || 'Access test cancelled while the dashboard was hidden.',
                        messages.every((message) => message.endsWith(ACCESS_CONFIRMED)) ? SUCCESS : ERROR
                    );
            } catch (error) {
                if (!op.controller.signal.aborted) setMessage(error.message, ERROR);
            } finally {
                endOperation(op);
                if (state.testOperation === op) state.testOperation = null;
                state.busy = false;
                setBusy(false);
                // Whoever aborted may already have replaced the progress text with its own message.
                if (op.controller.signal.aborted && progress && $('settings-message').textContent === progress)
                    setMessage(TEST_CANCELLED);
                restoreFocus($(ID.test));
                onTested({ confirmed });
            }
        }
        function setBusy(busy) {
            for (const id of Object.values(ID)) if (id !== ID.dialog) $(id).disabled = busy;
            if (!busy) sync();
        }
        async function runWrite(write) {
            if (state.writeBusy) throw new Error('A settings change is already in progress.');
            state.writeBusy = true;
            try {
                return await write();
            } finally {
                state.writeBusy = false;
                try {
                    await reload();
                } catch {
                    reportFailure('Settings could not be reloaded after the storage change.');
                }
            }
        }
        async function saveProfile(event) {
            event.preventDefault();
            if (state.writeBusy || state.busy) return;
            abortTest();
            const targetId = state.editingId;
            const name = $(ID.name).value;
            const rememberToken = $(ID.remember).checked;
            const tokenInput = $(ID.token).value;
            const repositories = $(ID.repositories).value;
            const origin = $(ID.dialog).contains(document.activeElement) ? document.activeElement : $(ID.save);
            setBusy(true);
            try {
                const proposedRepos = CimSettings.parseRepositories(repositories);
                if (proposedRepos.errors.length) throw new Error(proposedRepos.errors.join('\n'));
                if (!proposedRepos.repos.length) throw new Error(NO_REPOSITORIES);
                if (!tokenInput.trim() && !targetId) throw new Error(NO_TOKEN);
                const saved = await runWrite(() =>
                    store.saveProfile({ id: targetId || undefined, name, repos: proposedRepos.repos, rememberToken, tokenInput })
                );
                $(ID.token).value = '';
                state.selected = saved.id;
                state.editingId = saved.id;
                sync();
                $(ID.dialog).close();
                onSaved();
            } catch (error) {
                setMessage(error.message, ERROR);
            } finally {
                setBusy(false);
                restoreFocus(origin, $(ID.save));
            }
        }
        async function deleteProfile() {
            const targetId = state.editingId;
            const profile = findProfile(targetId);
            if (!profile || state.writeBusy || state.busy || !confirm(`Remove ${profile.name} and its saved connection settings?`)) return;
            setBusy(true);
            const keepOpen = $(ID.dialog).open;
            try {
                await runWrite(() => store.deleteProfile(targetId));
                $(ID.token).value = '';
                state.editingId = findProfile(state.selected) ? state.selected : null;
                if (keepOpen) open();
                else state.editingId = null;
                setMessage('Profile removed.', SUCCESS);
            } catch {
                reportFailure('Could not remove profile from browser storage.');
            } finally {
                setBusy(false);
                restoreFocus($(ID.remove), $(ID.select));
            }
        }
        async function forgetToken() {
            const targetId = state.editingId;
            const profile = findProfile(targetId);
            if (!profile || state.writeBusy || state.busy) return;
            const warning = `Forget the token for ${profile.name}? GitHub shows a token only once, so you will have to paste it again.`;
            if (!confirm(warning)) return;
            setBusy(true);
            const keepOpen = $(ID.dialog).open;
            try {
                await runWrite(() => store.forgetToken(targetId));
                $(ID.token).value = '';
                $(ID.remember).checked = false;
                state.editingId = targetId;
                if (keepOpen) open();
                setMessage('Token removed from session and device storage. Profile and repositories remain.', SUCCESS);
            } catch {
                reportFailure('Could not remove token from browser storage.');
            } finally {
                setBusy(false);
                restoreFocus($(ID.forget), $(ID.token));
            }
        }

        $('settings-close').addEventListener('click', () => {
            abortTest();
            $(ID.dialog).close();
        });
        $('settings-form').addEventListener('submit', saveProfile);
        $(ID.test).addEventListener('click', testAccess);
        $(ID.forget).addEventListener('click', forgetToken);
        $(ID.remove).addEventListener('click', deleteProfile);
        $(ID.select).addEventListener('change', () => {
            if (!$(ID.select).value) {
                $(ID.create).click();
                return;
            }
            if (!mayDiscard()) {
                $(ID.select).value = state.editingId || '';
                return;
            }
            abortTest();
            state.selected = $(ID.select).value;
            state.editingId = state.selected || null;
            open();
        });
        $(ID.create).addEventListener('click', openNew);
        for (const id of [ID.name, ID.repositories, ID.token, ID.remember]) $(id).addEventListener('input', abortTest);
        $(ID.remember).addEventListener('change', abortTest);

        return { open, sync, isWriting: () => state.writeBusy };
    }

    return { createSettingsController };
});
