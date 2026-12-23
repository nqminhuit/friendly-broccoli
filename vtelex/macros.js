// Text expansion: a finished word that is a shortcut ("ko") becomes its text ("không").
(function (root) {
    'use strict';

    const DEFAULT_MACROS = `# shortcut = text, one per line. Shortcuts are letters only and match whole words, ignoring case.
ko = không
đc = được
nc = nước
trc = trước
ntn = như thế nào
bn = bao nhiêu
hnay = hôm nay
hqua = hôm qua
vd = ví dụ
`;

    // Only letters are read before the caret, so other shortcuts could never fire.
    const LETTERS_RE = /^\p{L}+$/u;

    // [shortcut, text] of each "shortcut = text" line; blank lines, # comments and malformed lines are skipped.
    function entries(text) {
        return text.split('\n').flatMap((line) => {
            const trimmed = line.trim();
            const eq = trimmed.indexOf('=');
            if (!trimmed || trimmed.startsWith('#') || eq < 0) return [];
            const key = trimmed.slice(0, eq).trim().toLowerCase();
            const value = trimmed.slice(eq + 1).trim();
            return key && value ? [[key, value]] : [];
        });
    }

    function parseMacros(text) {
        return new Map(entries(text).filter(([key]) => LETTERS_RE.test(key)));
    }

    // The shortcuts parseMacros leaves out because they are not all letters.
    function ignoredShortcuts(text) {
        return [...new Set(entries(text).map(([key]) => key).filter((key) => !LETTERS_RE.test(key)))];
    }

    // The expansion for typed, following its case ("Ko" -> "Không", "KO" -> "KHÔNG"), or null.
    function expand(macros, typed) {
        const value = macros.get(typed.toLowerCase());
        if (value === undefined) return null;
        const first = typed[0];
        if (typed.length > 1 && typed === typed.toUpperCase() && typed !== typed.toLowerCase()) return value.toUpperCase();
        if (first !== first.toLowerCase()) return value[0].toUpperCase() + value.slice(1);
        return value;
    }

    const api = { DEFAULT_MACROS, parseMacros, ignoredShortcuts, expand };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.vtelexMacros = api;
})(globalThis);
