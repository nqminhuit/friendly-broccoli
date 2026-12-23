(function (root, factory) {
    const node = typeof module !== 'undefined' && module.exports;
    const api = factory(node ? require('./github-rules.js') : root.CimGitHubRules);
    if (node) module.exports = api;
    root.CimApi = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Rules) {
    const API_ORIGIN = 'https://api.github.com';
    const API_VERSION = '2026-03-10';
    const ACCEPT = 'application/vnd.github+json';
    const MAX_DETAIL_CHARS = 200;

    class ApiError extends Error {
        constructor(message, { status = 0, kind = 'network', retryAt = 0, ambiguous = false } = {}) {
            super(message);
            this.name = 'ApiError';
            this.status = status;
            this.kind = kind;
            this.retryAt = retryAt;
            this.ambiguous = ambiguous;
        }
    }

    function cancelledError(ambiguous = false) {
        return new ApiError('GitHub request was cancelled.', { kind: 'cancelled', ambiguous });
    }

    function invalidTokenError() {
        return new ApiError('GitHub token is invalid or expired. Update it to resume.', { status: 401, kind: 'auth' });
    }

    function rateLimitError(status, retryAt) {
        const resumes = new Date(retryAt).toLocaleTimeString();
        return new ApiError(`GitHub rate limit reached; refresh resumes at ${resumes}.`, { status, kind: 'rate-limit', retryAt });
    }

    function malformedWorkflowError() {
        return new ApiError('GitHub returned a malformed workflow file.', { kind: 'http' });
    }

    function unsupportedInputError(name) {
        return new ApiError(`Unsupported value for input ${name}.`, { kind: 'security' });
    }

    async function githubMessage(response) {
        try {
            const { message } = await response.clone().json();
            return typeof message === 'string' ? message.replace(/\s+/g, ' ').trim() : '';
        } catch { return ''; /* Error bodies are optional. */ }
    }

    function withDetail(base, detail) {
        if (!detail) return base;
        return `${base} GitHub says: ${detail.length > MAX_DETAIL_CHARS ? `${detail.slice(0, MAX_DETAIL_CHARS)}…` : detail}`;
    }

    function permissionError(method, detail) {
        let base = 'GitHub denied access to this resource.';
        if (method === 'POST') {
            const needsWrite = !detail || /resource not accessible/i.test(detail);
            base = needsWrite ? 'GitHub denied this action; this profile needs Actions: write permission.' : 'GitHub denied this action.';
        }
        return new ApiError(withDetail(base, detail), { status: 403, kind: 'permission' });
    }

    // GitHub links use /repositories/<id>/…, so only their page number is trusted and applied to the request's URL.
    function paginationLinks(header, requestUrl) {
        const result = {};
        if (!header) return result;
        const request = new URL(requestUrl, API_ORIGIN);
        const suffix = request.pathname.match(/^\/repos\/[^/]+\/[^/]+(\/.*)?$/)?.[1];
        for (const part of header.split(/,(?=\s*<)/)) {
            const match = part.match(/\s*<([^>]+)>\s*;\s*rel="?([^";]+)"?/);
            if (!match) continue;
            let url;
            try { url = new URL(match[1], API_ORIGIN); } catch { continue; }
            if (url.origin !== API_ORIGIN || url.username || url.password) continue;
            const byId = url.pathname.match(/^\/repositories\/\d+(\/.*)$/)?.[1];
            if (url.pathname !== request.pathname && (!suffix || byId !== suffix)) continue;
            const page = url.searchParams.get('page');
            if (!/^[1-9]\d*$/.test(page)) continue;
            const target = new URL(request);
            target.searchParams.set('page', page);
            result[match[2]] = target.href;
        }
        return result;
    }

    function safeSegment(value) {
        const text = String(value ?? '');
        if (!text || text === '.' || text === '..' || /[?#\0-\x1f\x7f]/.test(text) || text.includes('://')) {
            throw new ApiError('Rejected an unsafe GitHub request.', { kind: 'security' });
        }
        return encodeURIComponent(text);
    }

    function repoPath(owner, repo) {
        return `/repos/${safeSegment(owner)}/${safeSegment(repo)}`;
    }

    function runPath(owner, repo, id) {
        return `${repoPath(owner, repo)}/actions/runs/${safeSegment(id)}`;
    }

    function validateRef(ref) {
        const text = String(ref ?? '');
        if (!text || text.length > 255 || text.includes('..') || /[?#\s]/.test(text) || text.includes('://') || /[\0-\x1f\x7f\\]/.test(text)) throw new ApiError('Enter a valid branch or tag ref (no query, URL, or traversal).', { kind: 'security' });
        return text;
    }

    function validateWorkflowPath(workflowPath) {
        const text = String(workflowPath ?? '');
        if (!Rules.isWorkflowPath(text)) throw new ApiError('Rejected an unsafe workflow file path.', { kind: 'security' });
        return text;
    }

    function encodeWorkflowPath(workflowPath) {
        return validateWorkflowPath(workflowPath).split('/').map((segment) => encodeURIComponent(segment)).join('/');
    }

    function validateWorkflowId(workflowId) {
        const text = String(workflowId ?? '');
        if (!text || text.length > 200 || text.includes('/') || text.includes('..') || /[?#\s]/.test(text) || text.includes('://')) throw new ApiError('Rejected an unsafe workflow identifier.', { kind: 'security' });
        if (/^\d+$/.test(text) && Number(text) <= 0) throw new ApiError('Rejected an unsafe workflow identifier.', { kind: 'security' });
        return text;
    }

    function decodeBase64Utf8(content) {
        const compact = String(content ?? '').replace(/\s/g, '');
        if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) throw malformedWorkflowError();
        let bytes;
        try {
            if (typeof globalThis.Buffer !== 'undefined') bytes = Uint8Array.from(globalThis.Buffer.from(compact, 'base64'));
            else {
                const binary = globalThis.atob(compact);
                bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
            }
        } catch { throw malformedWorkflowError(); }
        // GitHub base64 can pad; reject empty or oversized payloads before UTF-8 decode.
        if (!bytes.length || bytes.length > Rules.MAX_WORKFLOW_FILE_BYTES) throw malformedWorkflowError();
        try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
        catch { throw malformedWorkflowError(); }
    }

    class GitHubClient {
        constructor({
            fetchImpl = globalThis.fetch,
            now = () => Date.now(),
            setTimer = (...args) => globalThis.setTimeout(...args),
            clearTimer = (id) => globalThis.clearTimeout(id),
            timeoutMs = 15000,
            maxConcurrent = 1,
        } = {}) {
            this.fetch = fetchImpl.bind(globalThis);
            this.now = now;
            this.setTimer = setTimer;
            this.clearTimer = clearTimer;
            this.timeoutMs = timeoutMs;
            this.maxConcurrent = maxConcurrent;
            this.token = '';
            this.cache = new Map();
            this.active = 0;
            this.waiters = [];
            this.retryAt = 0;
            this.authInvalid = false;
            this.generation = 0;
            this.controllers = new Set();
            this.secondaryCount = 0;
            this.lastMutationAt = 0;
        }
        reset(token) {
            this.generation++;
            for (const controller of this.controllers) controller.abort();
            this.controllers.clear();
            this.token = token || '';
            this.cache.clear();
            this.retryAt = 0;
            this.authInvalid = false;
            this.secondaryCount = 0;
            this.lastMutationAt = 0;
        }
        canRequest(now = this.now()) {
            return Boolean(this.token) && !this.authInvalid && now >= this.retryAt;
        }
        forgetRuns(repo) {
            const prefix = `/repos/${repo}/actions/runs`.toLocaleLowerCase('en-US');
            for (const url of this.cache.keys()) {
                if (new URL(url).pathname.toLocaleLowerCase('en-US').startsWith(prefix)) this.cache.delete(url);
            }
        }
        blockedError() {
            if (!this.token) return new ApiError('Configure a GitHub token first.', { kind: 'auth' });
            if (this.authInvalid) return invalidTokenError();
            return this.canRequest() ? null : rateLimitError(429, this.retryAt);
        }
        async waitForMutation(signal) {
            const delay = Math.max(0, this.lastMutationAt + 1000 - this.now());
            if (!delay) return;
            await new Promise((resolve, reject) => {
                const timer = this.setTimer(() => { signal?.removeEventListener('abort', abort); resolve(); }, delay);
                const abort = () => { this.clearTimer(timer); signal?.removeEventListener('abort', abort); reject(cancelledError()); };
                if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
            });
        }
        async acquire(signal) {
            if (signal?.aborted) throw cancelledError();
            if (this.active < this.maxConcurrent) { this.active++; return; }
            await new Promise((resolve, reject) => {
                const waiter = { resolve: () => { signal?.removeEventListener('abort', abort); this.active++; resolve(); } };
                const abort = () => {
                    this.waiters = this.waiters.filter((item) => item !== waiter);
                    signal?.removeEventListener('abort', abort);
                    reject(cancelledError());
                };
                if (signal?.aborted) return abort();
                signal?.addEventListener('abort', abort, { once: true });
                this.waiters.push(waiter);
            });
        }
        release() { this.active = Math.max(0, this.active - 1); this.waiters.shift()?.resolve(); }
        async request(url, { signal, expectedPath, method = 'GET', body, notFound = 'Repository is absent or inaccessible to this token.' } = {}) {
            if (!['GET', 'POST'].includes(method) || (method === 'GET' && body !== undefined)) {
                throw new ApiError('Unsupported GitHub request method.', { kind: 'security' });
            }
            if (signal?.aborted) throw cancelledError();
            const blocked = this.blockedError();
            if (blocked) throw blocked;
            const parsed = new URL(url, API_ORIGIN);
            if (parsed.origin !== API_ORIGIN || parsed.username || parsed.password || (expectedPath && parsed.pathname !== expectedPath)) {
                throw new ApiError('Rejected an unsafe GitHub pagination URL.', { kind: 'security' });
            }
            const generation = this.generation;
            await this.acquire(signal);
            let released = false;
            const release = () => { if (!released) { released = true; this.release(); } };
            const blockedAfterQueue = this.blockedError();
            if (generation !== this.generation || blockedAfterQueue) {
                release();
                if (signal?.aborted || generation !== this.generation) throw cancelledError();
                throw blockedAfterQueue;
            }
            if (method === 'POST') {
                try { await this.waitForMutation(signal); }
                catch (error) { release(); throw error; }
            }
            if (signal?.aborted || generation !== this.generation || this.blockedError()) {
                release();
                throw cancelledError();
            }
            const controller = new AbortController();
            this.controllers.add(controller);
            const abort = () => controller.abort(signal.reason || new DOMException('Aborted', 'AbortError'));
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) abort();
            const timer = this.setTimer(() => controller.abort(new Error('Request timed out')), this.timeoutMs);
            const prior = method === 'GET' ? this.cache.get(parsed.href) : null;
            let sent = false;
            const ambiguous = () => method === 'POST' && sent;
            const assertCurrent = () => {
                if (generation !== this.generation || controller.signal.aborted) throw cancelledError(ambiguous());
            };
            try {
                if (controller.signal.aborted || generation !== this.generation) throw cancelledError();
                const headers = { Authorization: `Bearer ${this.token}`, Accept: ACCEPT, 'X-GitHub-Api-Version': API_VERSION };
                if (method === 'GET' && prior?.etag) headers['If-None-Match'] = prior.etag;
                if (method === 'POST') headers['Content-Type'] = 'application/json';
                const requestBody = body === undefined ? undefined : JSON.stringify(body);
                sent = true;
                if (method === 'POST') this.lastMutationAt = this.now();
                const response = await this.fetch(parsed.href, {
                    method,
                    headers,
                    ...(requestBody === undefined ? {} : { body: requestBody }),
                    signal: controller.signal,
                    redirect: 'error',
                });
                assertCurrent();
                if (method === 'GET' && response.status === 304 && prior) return { ...prior, status: 304 };
                if (response.status === 401) {
                    this.authInvalid = true;
                    throw invalidTokenError();
                }
                if (response.status === 403 || response.status === 429) {
                    const resetValue = Number(response.headers.get('X-RateLimit-Reset'));
                    const reset = Number.isFinite(resetValue) && resetValue > 0 ? resetValue * 1000 : 0;
                    const retryHeader = response.headers.get('Retry-After');
                    let retryValue = 0;
                    if (retryHeader) {
                        retryValue = /^\d+(\.\d+)?$/.test(retryHeader) ? this.now() + Number(retryHeader) * 1000 : Date.parse(retryHeader);
                    }
                    const retryAfter = Number.isFinite(retryValue) ? retryValue : 0;
                    const detail = await githubMessage(response);
                    assertCurrent();
                    const primary = response.headers.get('X-RateLimit-Remaining') === '0';
                    const secondaryLimit = response.status === 429 || /secondary rate limit/i.test(detail);
                    const secondary = secondaryLimit && !retryHeader
                        ? this.now() + Math.min(15 * 60_000, 60_000 * 2 ** Math.min(this.secondaryCount++, 4))
                        : 0;
                    const isRate = response.status === 429 || primary || !!retryHeader || secondary > 0;
                    if (isRate) {
                        const delay = retryAfter > this.now() ? retryAfter : 0;
                        const resetDelay = primary && reset > this.now() ? reset : 0;
                        this.retryAt = Math.max(delay, resetDelay, secondary, (!delay && !resetDelay && !secondary ? this.now() + 60000 : 0));
                        throw rateLimitError(response.status, this.retryAt);
                    }
                    throw permissionError(method, detail);
                }
                if (response.status === 404) throw new ApiError(notFound, { status: 404, kind: 'not-found' });
                if (!response.ok) {
                    // A 5xx after a sent POST may have executed; callers must not safely repeat it.
                    const uncertain = ambiguous() && response.status >= 500;
                    const message = withDetail(`GitHub returned an unexpected error (${response.status}).`, await githubMessage(response));
                    throw new ApiError(message, { status: response.status, kind: 'http', ambiguous: uncertain });
                }
                let data = null;
                const hasJsonBody = response.headers.get('Content-Length') !== '0' && response.headers.get('Content-Type')?.includes('json');
                if ((response.status !== 204 && response.status !== 201) || hasJsonBody) {
                    try { data = await response.json(); }
                    catch (error) { if (![201, 202, 204].includes(response.status)) throw error; }
                }
                assertCurrent();
                const links = paginationLinks(response.headers.get('Link'), parsed.href);
                const value = { data, links, etag: response.headers.get('ETag'), status: response.status };
                if (method === 'GET') this.cache.set(parsed.href, value);
                const mutatedRepo = method === 'POST' && parsed.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/actions\//)?.[1];
                if (mutatedRepo) this.forgetRuns(mutatedRepo);
                return value;
            } catch (error) {
                if (error instanceof ApiError) throw error;
                if (controller.signal.aborted) {
                    if (controller.signal.reason?.message !== 'Request timed out') throw cancelledError(ambiguous());
                    throw new ApiError('GitHub request timed out.', { kind: 'network', ambiguous: ambiguous() });
                }
                throw new ApiError('Could not reach GitHub. Check your connection and try again.', { kind: 'network', ambiguous: ambiguous() });
            } finally {
                this.clearTimer(timer);
                this.controllers.delete(controller);
                signal?.removeEventListener('abort', abort);
                release();
            }
        }
        async listRuns(owner, repo, { url, signal } = {}) {
            const path = `${repoPath(owner, repo)}/actions/runs`;
            const target = url || `${API_ORIGIN}${path}?per_page=30`;
            const result = await this.request(target, { signal, expectedPath: path });
            const runs = Array.isArray(result.data.workflow_runs) ? result.data.workflow_runs : [];
            return { runs, total: Number(result.data.total_count) || 0, links: result.links };
        }
        async getRun(owner, repo, id, { signal } = {}) {
            const path = runPath(owner, repo, id);
            const value = await this.request(`${API_ORIGIN}${path}`, { signal, expectedPath: path });
            return value.data;
        }
        async listJobs(path, query, { url, signal } = {}) {
            const result = await this.request(url || `${API_ORIGIN}${path}?${query}`, { signal, expectedPath: path });
            const jobs = Array.isArray(result.data?.jobs) ? result.data.jobs : [];
            return { jobs, total: Number(result.data?.total_count) || 0, links: result.links };
        }
        async listAttemptJobs(owner, repo, id, attempt, options) {
            return this.listJobs(`${runPath(owner, repo, id)}/attempts/${safeSegment(attempt)}/jobs`, 'per_page=100', options);
        }
        async listLatestJobs(owner, repo, id, options) {
            return this.listJobs(`${runPath(owner, repo, id)}/jobs`, 'filter=latest&per_page=100', options);
        }
        async rerun(owner, repo, id, failedOnly, { signal } = {}) {
            const path = `${runPath(owner, repo, id)}/${failedOnly ? 'rerun-failed-jobs' : 'rerun'}`;
            return this.request(`${API_ORIGIN}${path}`, { signal, expectedPath: path, method: 'POST' });
        }
        async cancelRun(owner, repo, id, { signal } = {}) {
            const path = `${runPath(owner, repo, id)}/cancel`;
            return this.request(`${API_ORIGIN}${path}`, { signal, expectedPath: path, method: 'POST' });
        }
        async getRepo(owner, repo, { signal } = {}) {
            const path = repoPath(owner, repo);
            const value = await this.request(`${API_ORIGIN}${path}`, { signal, expectedPath: path });
            return value.data;
        }
        async listWorkflows(owner, repo, { url, signal } = {}) {
            const path = `${repoPath(owner, repo)}/actions/workflows`;
            const target = url || `${API_ORIGIN}${path}?per_page=100`;
            const result = await this.request(target, { signal, expectedPath: path });
            const workflows = Array.isArray(result.data?.workflows) ? result.data.workflows : [];
            return { workflows, total: Number(result.data?.total_count) || 0, links: result.links };
        }
        async getWorkflowFile(owner, repo, workflowPath, ref, { signal } = {}) {
            const encodedPath = encodeWorkflowPath(workflowPath);
            const validRef = validateRef(ref);
            const path = `${repoPath(owner, repo)}/contents/${encodedPath}`;
            const target = `${API_ORIGIN}${path}?ref=${encodeURIComponent(validRef)}`;
            const notFound = `Workflow file or ref not found (ref ${validRef}).`;
            const result = await this.request(target, { signal, expectedPath: path, notFound });
            const data = result.data;
            if (!data || typeof data !== 'object' || data.type !== 'file' || typeof data.content !== 'string' || data.encoding !== 'base64') {
                throw malformedWorkflowError();
            }
            if (typeof data.size === 'number' && data.size > Rules.MAX_WORKFLOW_FILE_BYTES) throw malformedWorkflowError();
            // Never follow download_url; only the fixed Contents route above carries the PAT.
            const text = decodeBase64Utf8(data.content);
            const size = typeof data.size === 'number' ? data.size : text.length;
            return { path: typeof data.path === 'string' ? data.path : String(workflowPath), ref: validRef, text, size };
        }
        async dispatchWorkflow(owner, repo, workflowId, { ref, inputs, signal } = {}) {
            const validId = validateWorkflowId(workflowId);
            const validRef = validateRef(ref);
            const bodyInputs = Object.create(null);
            if (inputs !== undefined && inputs !== null) {
                if (typeof inputs !== 'object' || Array.isArray(inputs)) throw new ApiError('Workflow inputs must be an object.', { kind: 'security' });
                const names = Object.keys(inputs);
                if (names.length > Rules.MAX_INPUTS) {
                    throw new ApiError(`GitHub accepts at most ${Rules.MAX_INPUTS} workflow inputs.`, { kind: 'security' });
                }
                for (const name of names) {
                    if (!Rules.isInputName(name)) throw new ApiError(`Unknown workflow input: ${name}.`, { kind: 'security' });
                    const value = inputs[name];
                    if (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number') throw unsupportedInputError(name);
                    if (typeof value === 'number' && !Number.isFinite(value)) throw unsupportedInputError(name);
                    bodyInputs[name] = value;
                }
            }
            const body = { ref: validRef, inputs: bodyInputs };
            if (JSON.stringify(body).length > Rules.MAX_PAYLOAD_CHARS) {
                throw new ApiError(`Workflow inputs exceed the ${Rules.MAX_PAYLOAD_CHARS} character payload limit.`, { kind: 'security' });
            }
            const path = `${repoPath(owner, repo)}/actions/workflows/${safeSegment(validId)}/dispatches`;
            const result = await this.request(`${API_ORIGIN}${path}`, { signal, expectedPath: path, method: 'POST', body });
            const data = result.data;
            // Official dispatch returns 200 JSON {workflow_run_id, run_url, html_url}; missing ID is uncertain.
            const runId = Number(data?.workflow_run_id);
            const htmlUrl = Rules.safeGitHubUrl(data?.html_url);
            if (!Number.isInteger(runId) || runId <= 0 || !htmlUrl) {
                const message = 'GitHub accepted the dispatch but did not return a usable run. Check GitHub before retrying.';
                throw new ApiError(message, { status: result.status, kind: 'http', ambiguous: true });
            }
            return { runId, htmlUrl, status: result.status };
        }
        async testRepo(owner, repo, signal) { await this.listRuns(owner, repo, { signal }); return true; }
    }

    return { API_VERSION, ApiError, GitHubClient, paginationLinks };
});
