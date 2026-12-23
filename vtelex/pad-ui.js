// Enter copies the pad's text and closes the window, Esc just closes; telex itself comes from content.js.
const pad = document.getElementById('pad');
const mode = document.getElementById('mode');
const copyStatus = document.getElementById('copy-status');
// content.js calls this when the pad's mode flips.
globalThis.vtelexOnMode = (on) => { mode.textContent = on ? 'VI' : 'EN'; };

function closePad() {
    chrome.tabs.getCurrent((tab) => {
        if (tab) chrome.tabs.remove(tab.id);
        else window.close();
    });
}

pad.addEventListener('keydown', async (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
        closePad();
    } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        copyStatus.textContent = '';
        // A failed write keeps the window open so the text is not lost.
        try {
            if (pad.value) await navigator.clipboard.writeText(pad.value);
            closePad();
        } catch {
            copyStatus.textContent = 'Copy failed; the text is still here';
            pad.focus();
        }
    }
});
