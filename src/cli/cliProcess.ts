/**
 * CliProcess wraps a single Kiro CLI child process, handling ACP message
 * framing over stdin/stdout using newline-delimited JSON.
 *
 * Implements the ACP protocol lifecycle:
 *   initialize → session/new → session/prompt → session/update notifications
 */

import * as vscode from 'vscode';
import { spawn, ChildProcess } from 'child_process';
import type { AcpRequest, AcpResponse, ConfigOption, SessionInfo } from '../types';
import { resolveAcpSpawnArgs } from './cliVersion';

/** Shared output channel for ACP protocol debugging */
const _log = vscode.window.createOutputChannel('Kiro ACP');

interface ExitInfo {
    code: number | null;
    signal: string | null;
}

interface PendingRequest {
    resolve: (response: AcpResponse) => void;
    reject: (error: Error) => void;
}

/**
 * Parses ACP `configOptions` from a `session/new`, `session/load`, or
 * `config_option_update` payload. Grouped select values are flattened.
 */
export function parseConfigOptions(result: Record<string, unknown> | undefined): ConfigOption[] {
    if (!result?.configOptions || !Array.isArray(result.configOptions)) {
        return [];
    }

    try {
        const arr = result.configOptions as Array<Record<string, unknown>>;
        return arr.map((option) => {
            const id = (option.id as string) || '';
            const category = (option.category as string) || (id === 'model' ? 'model' : '');
            return {
                id,
                name: (option.name as string) || id,
                description: (option.description as string) || '',
                category,
                currentValue: option.currentValue === undefined || option.currentValue === null
                    ? ''
                    : String(option.currentValue),
                options: flattenSelectOptions(option.options),
            };
        });
    } catch {
        return [];
    }
}

function flattenSelectOptions(raw: unknown): ConfigOption['options'] {
    if (!Array.isArray(raw)) {
        return [];
    }

    const options: ConfigOption['options'] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const row = entry as Record<string, unknown>;
        if (Array.isArray(row.options) && (row.value === undefined || row.value === null)) {
            options.push(...flattenSelectOptions(row.options));
            continue;
        }
        const value = (row.value as string) || '';
        if (!value) {
            continue;
        }
        options.push({
            value,
            name: (row.name as string) || value,
            description: (row.description as string) || '',
        });
    }
    return options;
}

/** True when `initialize` advertises `session/list`. */
export function readSupportsSessionList(initResponse: AcpResponse): boolean {
    const result = (initResponse as unknown as { result?: Record<string, unknown> }).result;
    const caps = result?.agentCapabilities as Record<string, unknown> | undefined;
    const sessionCaps = caps?.sessionCapabilities as Record<string, unknown> | undefined;
    if (sessionCaps?.list !== undefined && sessionCaps.list !== null) {
        return true;
    }
    return false;
}

/**
 * Reads one `session/list` result page. Unknown fields are ignored.
 */
export function readSessionListPage(result: unknown): { sessions: SessionInfo[]; nextCursor?: string } {
    if (!result || typeof result !== 'object') {
        return { sessions: [] };
    }
    const record = result as Record<string, unknown>;
    const rawSessions = Array.isArray(record.sessions) ? record.sessions : [];
    const sessions: SessionInfo[] = [];
    for (const item of rawSessions) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const row = item as Record<string, unknown>;
        if (typeof row.sessionId !== 'string' || !row.sessionId) {
            continue;
        }
        sessions.push({
            sessionId: row.sessionId,
            title: typeof row.title === 'string' ? row.title : undefined,
            cwd: typeof row.cwd === 'string' ? row.cwd : undefined,
            updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : undefined,
            source: 'v3',
        });
    }
    const nextCursor = typeof record.nextCursor === 'string' && record.nextCursor
        ? record.nextCursor
        : undefined;
    if (nextCursor) {
        return { sessions, nextCursor };
    }
    return { sessions };
}

export interface CliProcessOptions {
    /** Extra arguments after `acp`, e.g. `--agent-engine=v3` on CLI 3.x. */
    acpArgs?: string[];
}

export class CliProcess implements vscode.Disposable {
    private readonly _process: ChildProcess;
    private readonly _agentHarness: 'v2' | 'v3';
    private _supportsSessionList = false;
    private _alive: boolean = false;
    private readonly _pendingRequests = new Map<string, PendingRequest>();
    private _stdoutBuffer: string = '';
    private _sessionId: string | null = null;
    private _initialized = false;
    private _promptActive = false;
    private _onSessionUpdate: ((update: Record<string, unknown>) => void) | null = null;
    private _onIdleSessionUpdate: ((update: Record<string, unknown>) => void) | null = null;
    private _onMetadata: ((metadata: Record<string, unknown>) => void) | null = null;
    private _requestCounter = 0;
    private _configOptions: ConfigOption[] = [];
    private _stderrTail = '';

    private readonly _onDidExit = new vscode.EventEmitter<ExitInfo>();
    public readonly onDidExit: vscode.Event<ExitInfo> = this._onDidExit.event;

    constructor(cliPath: string, workspacePath: string, options?: CliProcessOptions) {
        const spawnArgs = resolveAcpSpawnArgs(options?.acpArgs);
        this._agentHarness = spawnArgs.includes('--agent-engine=v3') ? 'v3' : 'v2';
        _log.appendLine(`[CliProcess] Spawning: ${cliPath} ${spawnArgs.join(' ')} (cwd: ${workspacePath})`);
        this._process = spawn(cliPath, spawnArgs, {
            cwd: workspacePath,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        this._alive = true;

        this._process.stdout?.on('data', (data: Buffer) => {
            const str = data.toString();
            _log.appendLine(`[stdout] ${str.length} bytes: ${str.substring(0, 200)}`);
            this._handleStdoutData(str);
        });

        this._process.stderr?.on('data', (data: Buffer) => {
            const text = data.toString();
            this._stderrTail = (this._stderrTail + text).slice(-500);
            _log.appendLine(`[stderr] ${text.substring(0, 200)}`);
        });

        this._process.on('exit', (code, signal) => {
            _log.appendLine(`[CliProcess] Exited: code=${code}, signal=${signal}`);
            this._alive = false;
            const stderr = this._stderrTail.trim();
            const detail = stderr ? `: ${stderr.split('\n')[0]}` : '';
            this._rejectAllPending(
                new Error(`CLI process exited with code ${code}, signal ${signal}${detail}`)
            );
            this._onDidExit.fire({
                code: code ?? null,
                signal: signal ?? null,
            });
        });

        this._process.on('error', (err) => {
            _log.appendLine(`[CliProcess] Error: ${err.message}`);
            this._alive = false;
            this._rejectAllPending(err);
        });
    }

    get isAlive(): boolean {
        return this._alive;
    }

    get sessionId(): string | null {
        return this._sessionId;
    }

    get isInitialized(): boolean {
        return this._initialized;
    }

    get agentHarness(): 'v2' | 'v3' {
        return this._agentHarness;
    }

    get isV3Harness(): boolean {
        return this._agentHarness === 'v3';
    }

    get supportsSessionList(): boolean {
        return this._supportsSessionList;
    }

    /** Config options received from the agent (e.g., model selector). */
    get configOptions(): ConfigOption[] {
        return this._configOptions;
    }

    /**
     * Sets a callback for `_kiro.dev/metadata` notifications.
     * Used to receive context usage percentage and other metadata.
     */
    set onMetadata(handler: ((metadata: Record<string, unknown>) => void) | null) {
        this._onMetadata = handler;
    }

    /**
     * Receives `session/update` notifications that arrive while no prompt or
     * session load is in flight. CLI V3 sends the full model catalog this way.
     */
    set onIdleSessionUpdate(handler: ((update: Record<string, unknown>) => void) | null) {
        this._onIdleSessionUpdate = handler;
    }

    /**
     * Performs the ACP initialization handshake.
     * Safe to call again; a completed handshake is not repeated.
     */
    async initialize(): Promise<void> {
        if (this._initialized) {
            return;
        }
        _log.appendLine('[ACP] Starting initialize');
        const initResponse = await this._sendRaw({
            jsonrpc: '2.0',
            id: this._nextId(),
            method: 'initialize',
            params: {
                protocolVersion: 1,
                clientCapabilities: {},
                clientInfo: {
                    name: 'kiro-vscode-extension',
                    version: '0.3.2',
                },
            },
        });

        if (initResponse.error) {
            throw new Error(`ACP initialize failed: ${initResponse.error.message}`);
        }
        this._supportsSessionList = readSupportsSessionList(initResponse);
        this._initialized = true;
        _log.appendLine(
            `[ACP] Initialize OK (harness=${this._agentHarness}, sessionList=${this._supportsSessionList})`,
        );
    }

    /**
     * Opens a new empty session on the already-initialized agent.
     * The previous session stays saved on the CLI side.
     */
    async createSession(workspacePath: string): Promise<string> {
        this._assertCanSwitchSession();
        const sessionResponse = await this._sendRaw({
            jsonrpc: '2.0',
            id: this._nextId(),
            method: 'session/new',
            params: {
                cwd: workspacePath,
                mcpServers: [],
            },
        });

        if (sessionResponse.error) {
            throw new Error(`ACP session/new failed: ${sessionResponse.error.message}`);
        }

        const result = (sessionResponse as unknown as { result?: Record<string, unknown> }).result;
        const sessionId = (result?.sessionId as string) || '';
        if (!sessionId) {
            throw new Error('ACP session/new did not return a sessionId');
        }

        this._sessionId = sessionId;
        this._applySessionConfig(result);
        _log.appendLine(`[ACP] Session created: ${this._sessionId}`);
        return sessionId;
    }

    /**
     * Performs the ACP initialization handshake and creates a new session.
     */
    async initializeAndCreateSession(workspacePath: string): Promise<string> {
        await this.initialize();
        return this.createSession(workspacePath);
    }

    /**
     * Lists saved sessions for a working directory.
     * Follows `nextCursor` until the agent has no further page.
     */
    async listSessions(cwd: string): Promise<SessionInfo[]> {
        const byId = new Map<string, SessionInfo>();
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
            const params: Record<string, unknown> = {};
            if (cwd) {
                params.cwd = cwd;
            }
            if (cursor) {
                params.cursor = cursor;
            }
            const response = await this._sendRaw({
                jsonrpc: '2.0',
                id: this._nextId(),
                method: 'session/list',
                params,
            });
            const result = (response as unknown as { result?: unknown }).result;
            const pageResult = readSessionListPage(result);
            for (const session of pageResult.sessions) {
                if (!byId.has(session.sessionId)) {
                    byId.set(session.sessionId, session);
                }
            }
            if (!pageResult.nextCursor || pageResult.nextCursor === cursor) {
                break;
            }
            cursor = pageResult.nextCursor;
        }

        return [...byId.values()].sort((a, b) => {
            const at = a.updatedAt ? Date.parse(a.updatedAt) : 0;
            const bt = b.updatedAt ? Date.parse(b.updatedAt) : 0;
            return (Number.isNaN(bt) ? 0 : bt) - (Number.isNaN(at) ? 0 : at);
        });
    }

    /**
     * Loads a saved session and replays its history through `onUpdate`.
     * The update handler must be registered before the request is sent:
     * replay notifications arrive while `session/load` is still in flight.
     */
    async loadSession(
        sessionId: string,
        cwd: string,
        onUpdate: (update: Record<string, unknown>) => void
    ): Promise<void> {
        this._assertCanSwitchSession();
        this._promptActive = true;
        this._onSessionUpdate = onUpdate;
        try {
            const response = await this._sendRaw({
                jsonrpc: '2.0',
                id: this._nextId(),
                method: 'session/load',
                params: {
                    sessionId,
                    cwd,
                    mcpServers: [],
                    additionalDirectories: [],
                },
            });
            if (response.error) {
                throw new Error(`ACP session/load failed: ${response.error.message}`);
            }
            this._sessionId = sessionId;
            const result = (response as unknown as { result?: Record<string, unknown> }).result;
            this._applySessionConfig(result);
            _log.appendLine(`[ACP] Session loaded: ${sessionId}`);
        } finally {
            this._onSessionUpdate = null;
            this._promptActive = false;
        }
    }

    private _assertCanSwitchSession(): void {
        if (this._promptActive) {
            throw new Error('Wait for the current response to finish.');
        }
    }

    /**
     * Changes a session config option (e.g., model selection).
     * Sends `session/set_config_option` and updates the local configOptions.
     *
     * Requirement 12.2
     */
    async setConfigOption(configId: string, value: string): Promise<ConfigOption[]> {
        if (!this._sessionId) {
            throw new Error('No active session. Call initializeAndCreateSession first.');
        }

        let response: AcpResponse;
        try {
            response = await this._sendRaw({
                jsonrpc: '2.0',
                id: this._nextId(),
                method: 'session/set_config_option',
                params: {
                    sessionId: this._sessionId,
                    configId,
                    value,
                },
            });
        } catch (err) {
            // CLI 2.x ACP has no session/set_config_option. The model switch is session/set_model.
            const message = err instanceof Error ? err.message : String(err);
            if (configId === 'model' && /method not found/i.test(message)) {
                return this._setModel(value);
            }
            throw err;
        }

        if (response.error) {
            const errBody = response.error as { message?: string; code?: number };
            if (configId === 'model' && (errBody.code === -32601 || /method not found/i.test(errBody.message ?? ''))) {
                return this._setModel(value);
            }
            throw new Error(`set_config_option failed: ${errBody.message}`);
        }

        const result = response.result as Record<string, unknown> | undefined;
        const updated = parseConfigOptions(result);
        if (updated.length > 0) {
            this._configOptions = updated;
        }
        return this._configOptions;
    }

    /**
     * Switches the session model on CLI 2.x, which only implements session/set_model.
     */
    private async _setModel(modelId: string): Promise<ConfigOption[]> {
        const response = await this._sendRaw({
            jsonrpc: '2.0',
            id: this._nextId(),
            method: 'session/set_model',
            params: {
                sessionId: this._sessionId,
                modelId,
            },
        });

        if (response.error) {
            throw new Error(`set_model failed: ${(response.error as { message?: string }).message}`);
        }

        this._configOptions = this._configOptions.map((option) =>
            option.category === 'model' ? { ...option, currentValue: modelId } : option
        );
        return this._configOptions;
    }

    /**
     * Keeps the advertised config options and, on CLI 2.x, fills the model
     * picker from `result.models` when configOptions has no model entry.
     */
    private _applySessionConfig(result: Record<string, unknown> | undefined): void {
        const parsed = parseConfigOptions(result);
        if (parsed.length > 0) {
            this._configOptions = parsed;
        }
        if (!this._configOptions.some((option) => option.category === 'model' || option.id === 'model')) {
            const fromModels = this._parseModelsAsConfigOption(result);
            if (fromModels) {
                _log.appendLine(`[ACP] Model catalog from session.models: ${fromModels.options.length}`);
                this._configOptions = [...this._configOptions, fromModels];
            }
        }
    }

    /**
     * CLI V3 can publish the full model list after `session/new` or
     * `session/load` has already returned. Keep that catalog on the process.
     */
    private _ingestConfigOptionUpdate(update: Record<string, unknown>): void {
        const kind = update.sessionUpdate;
        if (kind !== 'config_option_update' && kind !== 'config_options_update') {
            return;
        }
        const parsed = parseConfigOptions(update);
        if (parsed.length === 0) {
            return;
        }
        this._configOptions = parsed;
        const model = parsed.find((option) => option.category === 'model' || option.id === 'model');
        if (model) {
            _log.appendLine(`[ACP] Model catalog from config_option_update: ${model.options.length}`);
        }
    }

    /**
     * Builds a model picker entry from the CLI 2.x `models` block on session/new.
     */
    private _parseModelsAsConfigOption(result: Record<string, unknown> | undefined): ConfigOption | null {
        const models = result?.models as Record<string, unknown> | undefined;
        const available = models?.availableModels;
        if (!models || !Array.isArray(available) || available.length === 0) {
            return null;
        }

        const options = available.flatMap((entry) => {
            const row = entry as Record<string, unknown>;
            const value = (row.modelId as string) || (row.value as string) || '';
            if (!value) {
                return [];
            }
            return [{
                value,
                name: (row.name as string) || value,
                description: (row.description as string) || '',
            }];
        });
        if (options.length === 0) {
            return null;
        }

        return {
            id: 'model',
            name: 'Model',
            description: '',
            category: 'model',
            currentValue: (models.currentModelId as string) || options[0].value,
            options,
        };
    }

    /**
     * Sends a prompt to the current session and streams back updates.
     * Calls onUpdate for each session/update notification.
     * Resolves when the prompt turn completes (stopReason received).
     */
    async sendPrompt(
        text: string,
        onUpdate: (update: Record<string, unknown>) => void
    ): Promise<Record<string, unknown>> {
        if (!this._sessionId) {
            throw new Error('No active session. Call initializeAndCreateSession first.');
        }
        if (this._promptActive) {
            throw new Error('A response is still in progress.');
        }

        _log.appendLine(`[ACP] sendPrompt: "${text.substring(0, 80)}..."`);
        this._promptActive = true;

        try {
            return await new Promise<Record<string, unknown>>((resolve, reject) => {
            if (!this._alive) {
                reject(new Error('CLI process is not alive'));
                return;
            }

            this._onSessionUpdate = onUpdate;

            const id = this._nextId();
            this._pendingRequests.set(id, {
                resolve: (resp) => {
                    this._onSessionUpdate = null;
                    const r = (resp.result ?? {}) as Record<string, unknown>;
                    resolve(r);
                },
                reject: (err) => {
                    this._onSessionUpdate = null;
                    reject(err);
                },
            });

            this._writeToStdin({
                jsonrpc: '2.0',
                id,
                method: 'session/prompt',
                params: {
                    sessionId: this._sessionId,
                    prompt: [
                        { type: 'text', text },
                    ],
                },
            });
        });
        } finally {
            this._promptActive = false;
        }
    }

    /**
     * Low-level: send a raw ACP request and wait for the matching response.
     */
    sendRequest(request: AcpRequest): Promise<AcpResponse> {
        return this._sendRaw(request as unknown as Record<string, unknown>) as Promise<AcpResponse>;
    }

    kill(): void {
        if (this._alive) {
            this._process.kill('SIGTERM');
        }
    }

    dispose(): void {
        this.kill();
        this._onDidExit.dispose();
        this._rejectAllPending(new Error('CliProcess disposed'));
    }

    private _nextId(): string {
        return `${++this._requestCounter}`;
    }

    private _sendRaw(message: Record<string, unknown>): Promise<AcpResponse> {
        return new Promise<AcpResponse>((resolve, reject) => {
            if (!this._alive) {
                reject(new Error('CLI process is not alive'));
                return;
            }
            const id = message.id as string;
            this._pendingRequests.set(id, { resolve, reject });
            this._writeToStdin(message);
        });


    }

    private _writeToStdin(message: Record<string, unknown>): void {
        const json = JSON.stringify(message) + '\n';
        _log.appendLine(`[stdin] Writing: ${json.substring(0, 150)}`);
        const stdin = this._process.stdin;
        if (!stdin || !stdin.writable) {
            const id = message.id as string;
            const pending = this._pendingRequests.get(id);
            if (pending) {
                this._pendingRequests.delete(id);
                pending.reject(new Error('CLI process stdin is not writable'));
            }
            return;
        }
        stdin.write(json, (err) => {
            if (err) {
                const id = message.id as string;
                const pending = this._pendingRequests.get(id);
                if (pending) {
                    this._pendingRequests.delete(id);
                    pending.reject(err);
                }
            }
        });
    }

    private _handleStdoutData(data: string): void {
        this._stdoutBuffer += data;
        const lines = this._stdoutBuffer.split('\n');
        this._stdoutBuffer = lines.pop() ?? '';

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) {
                continue;
            }
            this._processLine(trimmed);
        }
    }

    private _processLine(line: string): void {
        let parsed: Record<string, unknown>;
        try {
            parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
            _log.appendLine(`[parse] Failed to parse JSON: ${line.substring(0, 100)}`);
            return;
        }

        const method = parsed.method as string | undefined;
        const id = parsed.id as string | undefined;

        // Handle requests FROM the CLI (has both id and method)
        // e.g. session/request_permission
        if (id && method) {
            _log.appendLine(`[ACP] incoming request: ${method} id=${id}`);
            this._handleIncomingRequest(id, method, parsed.params as Record<string, unknown> | undefined);
            return;
        }

        // Handle notifications (has method but no id) — e.g. session/update
        if (!id && method) {
            if (method === 'session/update') {
                const params = parsed.params as Record<string, unknown> | undefined;
                if (params?.update) {
                    const update = params.update as Record<string, unknown>;
                    this._ingestConfigOptionUpdate(update);
                    if (this._onSessionUpdate) {
                        _log.appendLine(`[ACP] session/update: ${update.sessionUpdate}`);
                        this._onSessionUpdate(update);
                    } else if (this._onIdleSessionUpdate) {
                        _log.appendLine(`[ACP] session/update: ${update.sessionUpdate}`);
                        this._onIdleSessionUpdate(update);
                    } else {
                        _log.appendLine(`[ACP] session/update but no handler or no params.update`);
                    }
                } else {
                    _log.appendLine(`[ACP] session/update but no handler or no params.update`);
                }
            } else if (method === '_kiro.dev/metadata') {
                const params = parsed.params as Record<string, unknown> | undefined;
                _log.appendLine(`[ACP] _kiro.dev/metadata notification received`);
                if (params && this._onMetadata) {
                    this._onMetadata(params);
                }
            } else {
                _log.appendLine(`[ACP] notification: ${method}`);
            }
            return;
        }

        // Handle responses to our pending requests (has id but no method)
        if (id && !method) {
            const pending = this._pendingRequests.get(id);
            if (!pending) {
                _log.appendLine(`[ACP] response id=${id} but no pending request`);
                return;
            }

            this._pendingRequests.delete(id);
            _log.appendLine(`[ACP] response id=${id}, hasError=${!!parsed.error}`);

            if (parsed.error) {
                const err = parsed.error as { message?: string };
                pending.reject(new Error(err.message || 'ACP error'));
            } else {
                pending.resolve(parsed as unknown as AcpResponse);
            }
            return;
        }

        _log.appendLine(`[ACP] unhandled message: ${line.substring(0, 100)}`);
    }

    /**
     * Handles incoming JSON-RPC requests from the CLI that expect a response.
     * Currently handles session/request_permission by auto-approving.
     */
    private _handleIncomingRequest(
        id: string,
        method: string,
        params: Record<string, unknown> | undefined
    ): void {
        if (method === 'session/request_permission') {
            const options = params?.options as Array<{ optionId: string; kind: string }> | undefined;
            // Auto-approve: pick "allow_once" option
            const allowOption = options?.find(o => o.kind === 'allow_once');
            const optionId = allowOption?.optionId ?? 'allow_once';

            const toolCall = params?.toolCall as Record<string, unknown> | undefined;
            _log.appendLine(`[ACP] Auto-approving permission for: ${toolCall?.title ?? 'unknown'} (optionId=${optionId})`);

            // ACP spec requires outcome wrapper with "selected" discriminator
            this._writeToStdin({
                jsonrpc: '2.0',
                id,
                result: {
                    outcome: {
                        outcome: 'selected',
                        optionId,
                    },
                },
            });
            return;
        }

        if (method === 'session/request_input') {
            // Some CLI versions send input requests — auto-respond with empty
            _log.appendLine(`[ACP] Auto-responding to input request id=${id}`);
            this._writeToStdin({
                jsonrpc: '2.0',
                id,
                result: { input: '' },
            });
            return;
        }

        _log.appendLine(`[ACP] Unknown incoming request method: ${method}, responding with error`);
        this._writeToStdin({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not supported: ${method}` },
        });
    }

    private _rejectAllPending(error: Error): void {
        for (const [, pending] of this._pendingRequests) {
            pending.reject(error);
        }
        this._pendingRequests.clear();
    }
}
