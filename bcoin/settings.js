// Settings shared by background.js, options.js and the node tests: the storage key, defaults and input rules.
(function (root) {
    'use strict';

    const KEY = 'settings';
    const DEFAULT_SETTINGS = { url: 'http://127.0.0.1:8012', key: '', model: '', nPredict: 128, tMaxPredictMs: 250, debug: false, pageContext: false };
    const NUMBER_LIMITS = {
        nPredict: { label: 'Max tokens', min: 1, max: 1024 },
        tMaxPredictMs: { label: 'Stop at next newline after (ms)', min: 0, max: 10000 },
    };
    const LOOPBACK_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\/?$/;

    const isLoopbackUrl = (url) => LOOPBACK_RE.test(url);

    // The first numeric field of values (input strings by name) that is not a whole number in range, or null.
    function invalidNumber(values) {
        for (const [field, limit] of Object.entries(NUMBER_LIMITS)) {
            const text = String(values[field] ?? '').trim();
            const n = Number(text);
            if (!text || !Number.isInteger(n) || n < limit.min || n > limit.max) return { field, ...limit };
        }
        return null;
    }

    const api = { KEY, DEFAULT_SETTINGS, NUMBER_LIMITS, isLoopbackUrl, invalidNumber };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.bcoinSettings = api;
})(globalThis);
