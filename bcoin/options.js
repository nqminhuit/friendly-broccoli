// Edits the server settings in chrome.storage.local; the background script reads them per request.
const { KEY: SETTINGS, DEFAULT_SETTINGS, NUMBER_LIMITS, isLoopbackUrl, invalidNumber } = globalThis.bcoinSettings;
const FIELDS = Object.keys(DEFAULT_SETTINGS);
const status = document.getElementById('status');
const input = (name) => document.getElementById(name);
const INVALID = 'aria-invalid';

for (const [name, { min, max }] of Object.entries(NUMBER_LIMITS)) Object.assign(input(name), { min, max });

chrome.storage.local.get(SETTINGS, (r) => {
    const s = { ...DEFAULT_SETTINGS, ...r[SETTINGS] };
    for (const f of FIELDS) {
        if (typeof DEFAULT_SETTINGS[f] === 'boolean') input(f).checked = s[f];
        else input(f).value = s[f];
    }
});

function read() {
    const s = {};
    for (const f of FIELDS) {
        const kind = typeof DEFAULT_SETTINGS[f];
        s[f] = kind === 'boolean' ? input(f).checked : kind === 'number' ? Number(input(f).value) : input(f).value.trim();
    }
    return s;
}

async function save() {
    const s = read();
    for (const name of Object.keys(NUMBER_LIMITS)) input(name).removeAttribute(INVALID);
    if (!isLoopbackUrl(s.url)) {
        status.textContent = 'The URL must be http on 127.0.0.1 or localhost, like http://127.0.0.1:8012';
        return false;
    }
    const bad = invalidNumber(Object.fromEntries(Object.keys(NUMBER_LIMITS).map((name) => [name, input(name).value])));
    if (bad) {
        status.textContent = `${bad.label} must be a whole number from ${bad.min} to ${bad.max}`;
        input(bad.field).setAttribute(INVALID, 'true');
        input(bad.field).focus();
        return false;
    }
    await chrome.storage.local.set({ [SETTINGS]: s });
    status.textContent = 'Saved';
    return true;
}

document.getElementById('save').addEventListener('click', save);
document.getElementById('test').addEventListener('click', async () => {
    if (!(await save())) return;
    status.textContent = 'Testing...';
    status.textContent = await chrome.runtime.sendMessage({ type: 'test' });
});
