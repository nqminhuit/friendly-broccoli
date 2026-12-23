(function (root, factory) {
    const rules = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = rules;
    root.CimGitHubRules = rules;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    const MAX_INPUTS = 25;
    const MAX_PAYLOAD_CHARS = 65535;
    const MAX_WORKFLOW_FILE_BYTES = 1048576;
    const INPUT_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
    const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    const WORKFLOW_PATH_PATTERN = /^\.github\/workflows\/[^/]+\.ya?ml$/;
    const ACTIVE_RUN_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);

    function isInputName(name) {
        return INPUT_NAME_PATTERN.test(name) && !PROTOTYPE_KEYS.has(name);
    }

    function isWorkflowPath(path) {
        const text = String(path ?? '');
        return WORKFLOW_PATH_PATTERN.test(text) && !text.includes('..') && !/[?#\\]/.test(text) && !text.includes('://');
    }

    function safeGitHubUrl(value) {
        try {
            const url = new URL(String(value ?? ''));
            if (url.protocol === 'https:' && url.origin === 'https://github.com' && !url.username && !url.password) return url.href;
        } catch { /* Invalid URLs are rejected below. */ }
        return '';
    }

    return { MAX_INPUTS, MAX_PAYLOAD_CHARS, MAX_WORKFLOW_FILE_BYTES, ACTIVE_RUN_STATUSES, isInputName, isWorkflowPath, safeGitHubUrl };
});
