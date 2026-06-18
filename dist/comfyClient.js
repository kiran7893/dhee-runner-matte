/**
 * Self-contained ComfyUI client — depends only on global fetch (Node 20+),
 * NOT on dhee-core internals (keeps this runner SDK-firewall clean). Queues
 * an API-format workflow, polls /history until it produces outputs (or
 * errors), and downloads output files via /view.
 *
 * Polling (not WebSocket) is deliberate: it needs no extra dependency and
 * is robust for batch generation. For very long renders, raise timeoutMs.
 */
const OUTPUT_KEYS = ['images', 'gifs', 'videos', 'audio'];
export class ComfyClient {
    baseUrl;
    clientId;
    constructor(baseUrl, clientId) {
        this.baseUrl = baseUrl.replace(/\/$/, '');
        this.clientId = clientId ?? `dhee-${Math.abs(hashString(baseUrl + Date.now().toString()))}`;
    }
    /** Upload a local file to Comfy's input store; returns the stored name. */
    async uploadFile(absPath, type = 'input') {
        const { readFile } = await import('node:fs/promises');
        const { basename } = await import('node:path');
        const bytes = await readFile(absPath);
        const form = new FormData();
        form.append('image', new Blob([new Uint8Array(bytes)]), basename(absPath));
        form.append('type', type);
        form.append('overwrite', 'true');
        const res = await fetch(`${this.baseUrl}/upload/image`, { method: 'POST', body: form });
        if (!res.ok)
            throw new Error(`upload failed: ${res.status} ${res.statusText}`);
        const json = (await res.json());
        if (!json.name)
            throw new Error('upload response missing name');
        return { name: json.name };
    }
    async queuePrompt(workflow, signal) {
        const res = await fetch(`${this.baseUrl}/prompt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt: workflow, client_id: this.clientId }),
            signal,
        });
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(`/prompt failed: ${res.status} ${res.statusText} ${body.slice(0, 300)}`);
        }
        const json = (await res.json());
        if (!json.prompt_id)
            throw new Error('/prompt response missing prompt_id');
        return json.prompt_id;
    }
    async waitForOutputs(promptId, opts = {}) {
        const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
        const pollMs = opts.pollMs ?? 1500;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (opts.signal?.aborted)
                throw new Error('aborted');
            const res = await fetch(`${this.baseUrl}/history/${promptId}`, { signal: opts.signal });
            if (res.ok) {
                const hist = (await res.json());
                const entry = hist[promptId];
                if (entry) {
                    if (entry.status?.status_str === 'error') {
                        throw new Error(`workflow errored: ${describeError(entry)}`);
                    }
                    const outs = collectOutputs(entry);
                    if (outs.length > 0)
                        return outs;
                    if (entry.status?.completed)
                        return outs; // completed with no media
                }
            }
            await delay(pollMs, opts.signal);
        }
        throw new Error(`timed out after ${timeoutMs}ms waiting for prompt ${promptId}`);
    }
    async download(out, destAbs) {
        const { writeFile } = await import('node:fs/promises');
        const params = new URLSearchParams({ filename: out.filename, subfolder: out.subfolder ?? '', type: out.type || 'output' });
        const res = await fetch(`${this.baseUrl}/view?${params.toString()}`, { method: 'GET' });
        if (!res.ok)
            throw new Error(`/view failed: ${res.status} ${res.statusText}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength === 0)
            throw new Error('downloaded file was empty');
        await writeFile(destAbs, buf);
    }
    async run(workflow, opts = {}) {
        const promptId = await this.queuePrompt(workflow, opts.signal);
        return this.waitForOutputs(promptId, opts);
    }
}
function collectOutputs(entry) {
    const outs = [];
    const byNode = entry.outputs ?? {};
    for (const nodeOut of Object.values(byNode)) {
        for (const key of OUTPUT_KEYS) {
            const list = nodeOut[key];
            if (Array.isArray(list)) {
                for (const item of list) {
                    const filename = item['filename'];
                    if (typeof filename === 'string') {
                        outs.push({
                            filename,
                            subfolder: typeof item['subfolder'] === 'string' ? item['subfolder'] : '',
                            type: typeof item['type'] === 'string' ? item['type'] : 'output',
                        });
                    }
                }
            }
        }
    }
    return outs;
}
function describeError(entry) {
    const messages = entry.status?.messages ?? [];
    const kinds = messages.map((m) => m[0]).join(', ');
    return kinds || 'unknown error';
}
function delay(ms, signal) {
    return new Promise((res, rej) => {
        const t = setTimeout(res, ms);
        signal?.addEventListener('abort', () => { clearTimeout(t); rej(new Error('aborted')); }, { once: true });
    });
}
function hashString(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++)
        h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
    return h;
}
//# sourceMappingURL=comfyClient.js.map