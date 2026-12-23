// Edits the shortcut list kept in chrome.storage.local; open tabs pick up changes right away.
const MACROS = 'macros';
const { DEFAULT_MACROS, parseMacros, ignoredShortcuts } = globalThis.vtelexMacros;
const box = document.getElementById('macros');
const status = document.getElementById('status');

let clearTimer;

// keep leaves the message up, for ones the user has to act on.
function show(message, keep) {
    clearTimeout(clearTimer);
    status.textContent = message;
    if (!keep) clearTimer = setTimeout(() => { status.textContent = ''; }, 2000);
}

chrome.storage.local.get(MACROS, (r) => { box.value = r[MACROS] ?? DEFAULT_MACROS; });

document.getElementById('save').addEventListener('click', async () => {
    const text = box.value;
    // The unchanged defaults are not stored, so later versions' defaults still apply.
    if (text === DEFAULT_MACROS) await chrome.storage.local.remove(MACROS);
    else await chrome.storage.local.set({ [MACROS]: text });
    const saved = `Saved ${parseMacros(text).size} shortcuts`;
    const ignored = ignoredShortcuts(text);
    if (ignored.length) show(`${saved}; ignored ${ignored.join(', ')} (letters only)`, true);
    else show(saved);
});

document.getElementById('reset').addEventListener('click', () => {
    box.value = DEFAULT_MACROS;
    show('Defaults filled in; press Save to keep them', true);
});

document.getElementById('pad-cmd').textContent = `brave-browser --app=chrome-extension://${chrome.runtime.id}/pad.html`;
