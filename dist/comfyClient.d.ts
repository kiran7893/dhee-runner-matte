/**
 * Self-contained ComfyUI client — depends only on global fetch (Node 20+),
 * NOT on dhee-core internals (keeps this runner SDK-firewall clean). Queues
 * an API-format workflow, polls /history until it produces outputs (or
 * errors), and downloads output files via /view.
 *
 * Polling (not WebSocket) is deliberate: it needs no extra dependency and
 * is robust for batch generation. For very long renders, raise timeoutMs.
 */
export interface ComfyOutput {
    filename: string;
    subfolder: string;
    type: string;
}
export interface RunOpts {
    signal?: AbortSignal;
    /** Overall wait budget (ms). Default 10 min. */
    timeoutMs?: number;
    /** Poll interval (ms). Default 1500. */
    pollMs?: number;
}
export declare class ComfyClient {
    private readonly baseUrl;
    private readonly clientId;
    constructor(baseUrl: string, clientId?: string);
    /** Upload a local file to Comfy's input store; returns the stored name. */
    uploadFile(absPath: string, type?: 'input' | 'temp'): Promise<{
        name: string;
    }>;
    queuePrompt(workflow: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
    waitForOutputs(promptId: string, opts?: RunOpts): Promise<ComfyOutput[]>;
    download(out: ComfyOutput, destAbs: string): Promise<void>;
    run(workflow: Record<string, unknown>, opts?: RunOpts): Promise<ComfyOutput[]>;
}
//# sourceMappingURL=comfyClient.d.ts.map