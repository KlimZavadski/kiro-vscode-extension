/**
 * ChatPanelProvider manages the Webview chat panel lifecycle and message routing.
 *
 * Creates and manages a vscode.WebviewPanel with retainContextWhenHidden,
 * handles incoming messages from the Webview, sends ACP streaming requests
 * through the CLI, and forwards responses/errors back to the Webview.
 *
 * Requirements: 4.1–4.8, 11.1–11.4, 12.1–12.5, 13.1
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { CliManager } from '../cli/cliManager';
import type { CliProcess } from '../cli/cliProcess';
import { isLegacyV2SessionId, mergeSessionCatalog } from '../cli/sessionCatalog';
import { readV2Sessions } from '../cli/v2Sessions';
import { WorkspaceContextProvider } from '../context/workspaceContextProvider';
import type { ExtToWebviewMessage, WebviewToExtMessage, ContextUsage, TranscriptItem, SessionInfo } from '../types';

const VIEW_TYPE = 'kiro.chatPanel';
const LAST_SESSION_KEY = 'kiro.lastSessionId';
const _log = vscode.window.createOutputChannel('Kiro Chat');

export class ChatPanelProvider implements vscode.Disposable {
    private _panel: vscode.WebviewPanel | undefined;
    private _lastFailedMessage: string | null = null;
    private readonly _disposables: vscode.Disposable[] = [];

    /** Current context usage data. */
    private _contextUsage: ContextUsage = { conversation: 0, mcpTools: 0, steeringFiles: 0, total: 0 };

    /** Callback for spec phase content capture. */
    private _specContentCapture: ((content: string) => void) | null = null;

    /** Callback for spec accept action. */
    private _onSpecAccept: (() => void) | null = null;

    /** Callback for spec save-only action. */
    private _onSpecSave: (() => void) | null = null;

    /** Callback for spec cancel action. */
    private _onSpecCancel: (() => void) | null = null;

    /**
     * Tracks the last known text editor so we can capture context even when
     * the webview panel has focus (which causes activeTextEditor to be null).
     */
    private _lastActiveTextEditor: vscode.TextEditor | undefined;

    /** Visible chat rows for the session that is open in this window. */
    private _transcript: TranscriptItem[] = [];

    /** In-flight resume of the last session. Shared so a prompt waits for it. */
    private _boot: Promise<void> | null = null;

    /** Serializes prompts, session loads, and new-chat so they cannot overlap. */
    private _gate: Promise<void> = Promise.resolve();

    /** True after the current webview has been painted with `_transcript`. */
    private _domSynced = false;

    private _announcedListError = false;

    /** True after a CLI process has reached the running state in this window. */
    private _agentWasRunning = false;

    constructor(
        private readonly _extensionUri: vscode.Uri,
        private readonly _cliManager: CliManager,
        _contextProvider: WorkspaceContextProvider,
        private readonly _workspaceState?: vscode.Memento
    ) {
        // Seed with the current active editor
        this._lastActiveTextEditor = vscode.window.activeTextEditor;

        // Track editor changes — update our snapshot whenever a real text editor gains focus
        this._disposables.push(
            vscode.window.onDidChangeActiveTextEditor((editor) => {
                if (editor) {
                    this._lastActiveTextEditor = editor;
                }
            })
        );

        const onState = this._cliManager.onDidChangeState;
        if (typeof onState === 'function') {
            const stateSub = onState((state) => {
                if (state.status === 'running') {
                    this._agentWasRunning = true;
                    if (state.process.sessionId) {
                        this._rememberSession(state.process.sessionId);
                    }
                    return;
                }
                if (state.status === 'ready' && this._agentWasRunning) {
                    // The process that owned the visible chat is gone. Drop the
                    // stale transcript and open the saved session on the next agent.
                    this._agentWasRunning = false;
                    this._transcript = [];
                    this._domSynced = false;
                    this._boot = null;
                    this._postMessage({ type: 'clearChat' });
                    void this._onPanelReady();
                }
            });
            if (stateSub) {
                this._disposables.push(stateSub);
            }
        }

        // Wire up CLI manager message callbacks for auto-reconnect
        this._cliManager.setMessageCallbacks(
            (message) => this.postMessage({ type: 'systemMessage', message }),
            (message) => this.postMessage({ type: 'error', message })
        );
    }

    /**
     * Sets callbacks for spec workflow integration.
     */
    setSpecCallbacks(
        onContentCapture: (content: string) => void,
        onAccept: () => void,
        onSave: () => void,
        onCancel: () => void
    ): void {
        this._specContentCapture = onContentCapture;
        this._onSpecAccept = onAccept;
        this._onSpecSave = onSave;
        this._onSpecCancel = onCancel;
    }

    /**
     * Opens or reveals the chat panel.
     * Creates a new panel if one doesn't exist, otherwise brings it to focus.
     * The panel occupies 1/4 of the editor width and files won't open in its column.
     */
    openPanel(): void {
        if (this._panel) {
            this._panel.reveal(vscode.ViewColumn.Beside, true);
            return;
        }

        this._panel = vscode.window.createWebviewPanel(
            VIEW_TYPE,
            'Kiro Chat',
            { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [this._extensionUri],
            }
        );

        this._panel.webview.html = this._getWebviewContent();

        // Set editor layout to make the panel 1/4 width after the panel is created
        setTimeout(() => {
            vscode.commands.executeCommand('vscode.setEditorLayout', {
                orientation: 0,
                groups: [{ size: 0.75 }, { size: 0.25 }]
            });
        }, 100);

        // Prevent files from opening in the chat panel's column.
        this._panel.onDidChangeViewState(
            (e) => {
                if (!e.webviewPanel.active) {
                    const editor = vscode.window.activeTextEditor;
                    if (editor && editor.viewColumn === this._panel?.viewColumn) {
                        vscode.commands.executeCommand('workbench.action.moveEditorToFirstGroup');
                    }
                }
            },
            undefined,
            this._disposables
        );

        // Handle messages from the Webview
        this._panel.webview.onDidReceiveMessage(
            (message: WebviewToExtMessage) => this._onWebviewMessage(message),
            undefined,
            this._disposables
        );

        // Clean up when the panel is closed
        this._panel.onDidDispose(
            () => {
                this._panel = undefined;
            },
            undefined,
            this._disposables
        );
    }

    /**
     * Posts a typed message to the Webview from external components.
     * This is the public interface for sending messages to the chat panel,
     * used by SpecWorkflowManager, CommandRegistry, etc.
     */
    postMessage(message: ExtToWebviewMessage): void {
        this._postMessage(message);
    }

    /**
     * Sends a prompt through the CLI and streams the response to the Webview.
     * This is the core send method used by both regular messages and spec prompts.
     *
     * @param promptText The text to send (already enriched or raw)
     * @param isSpecPrompt If true, captures content for spec workflow
     */
    private async _sendPromptInternal(promptText: string, isSpecPrompt: boolean = false): Promise<void> {
        // Send loading start
        this._postMessage({ type: 'loading', active: true });

        try {
            const cliProcess = await this._cliManager.ensureProcess();
            if (cliProcess.sessionId) {
                this._rememberSession(cliProcess.sessionId);
            }
            _log.appendLine(`[Chat] Sending prompt: "${promptText.substring(0, 120)}"`);

            // Wire up metadata handler for context usage
            cliProcess.onMetadata = (metadata) => {
                this._handleMetadataNotification(metadata);
            };

            // Send config options to webview if available (Requirement 12.1)
            if (cliProcess.configOptions.length > 0) {
                this._postMessage({ type: 'configOptions', options: cliProcess.configOptions });
            }

            // Use the ACP session/prompt flow with session/update notifications
            await cliProcess.sendPrompt(promptText, (update) => {
                const sessionUpdate = update.sessionUpdate as string;
                _log.appendLine(`[Chat] Got update: ${sessionUpdate}`);
                this._recordUpdate(update, true);

                if (isSpecPrompt && sessionUpdate === 'agent_message_chunk') {
                    const text = textOfContent(update.content);
                    if (text) {
                        this._specContentCapture?.(text);
                    }
                }
            });

            _log.appendLine(`[Chat] Prompt completed`);
            this._postMessage({ type: 'response', content: '', done: true });
            this._lastFailedMessage = null;

            // Refresh workspace files to detect changes made by the CLI (Requirement 13.1)
            this._refreshWorkspaceFiles();
        } catch (err) {
            const rawMessage = err instanceof Error ? err.message : 'An unknown error occurred';
            _log.appendLine(`[Chat] Error: ${rawMessage}`);

            const isSessionError =
                rawMessage.includes('terminated unexpectedly') ||
                rawMessage.includes('not authenticated') ||
                rawMessage.includes('not running') ||
                rawMessage.includes('stdin is not writable') ||
                rawMessage.includes('not alive');

            const displayMessage = isSessionError
                ? 'Session expired or CLI process is not running. Please use \'Kiro: Restart CLI\' from the Command Palette to reconnect.'
                : rawMessage;

            this._postMessage({ type: 'error', message: displayMessage });
            this._lastFailedMessage = promptText;

            const actions = isSessionError ? ['Retry', 'Restart CLI'] : ['Retry'];
            const action = await vscode.window.showErrorMessage(
                `Communication error: ${displayMessage}`,
                ...actions
            );
            if (action === 'Retry') {
                await this._sendPromptInternal(promptText, isSpecPrompt);
            } else if (action === 'Restart CLI') {
                vscode.commands.executeCommand('kiro.restartCli');
            }
        } finally {
            this._postMessage({ type: 'loading', active: false });
        }
    }

    /**
     * Sends a user message through the CLI and streams the response to the Webview.
     * Prepends active file context before sending.
     */
    async handleUserMessage(text: string): Promise<void> {
        if (!this._panel) {
            return;
        }
        try {
            await this._ensureBoot();
        } catch {
            // Resume failed; the prompt below still starts a session.
        }
        await this._runExclusive(async () => {
            this._appendTranscriptText('user', text, false);
            if (!this._domSynced) {
                this._postTranscript();
                this._domSynced = true;
            } else {
                this._postMessage({ type: 'userEcho', text });
            }
            const enrichedText = this._buildContextEnrichedPrompt(text);
            await this._sendPromptInternal(enrichedText, false);
        });
    }

    /**
     * Drops the visible transcript. Used when the CLI process itself is replaced,
     * which already opens a new session.
     */
    clearDisplayedChat(): void {
        this._transcript = [];
        this._domSynced = false;
        this._postMessage({ type: 'clearChat' });
    }

    /**
     * Sends a spec workflow prompt through the CLI WITHOUT prepending editor context.
     * Shows a system message instead of the full prompt as a user bubble.
     * Captures streaming content for the spec manager.
     * Ensures the panel is open and ready before sending.
     */
    async handleSpecPrompt(prompt: string, phaseLabel: string): Promise<void> {
        // Ensure panel is open
        this.openPanel();

        // Wait for panel to be ready
        let retries = 10;
        while (!this._panel && retries > 0) {
            await new Promise<void>((r) => setTimeout(r, 100));
            retries--;
        }

        if (!this._panel) {
            vscode.window.showErrorMessage('Failed to open Kiro Chat panel.');
            return;
        }

        this._postMessage({ type: 'systemMessage', message: `Generating ${phaseLabel}...` });
        try {
            await this._ensureBoot();
        } catch {
            // Resume failed; the spec prompt can still open a session.
        }
        await this._runExclusive(() => this._sendPromptInternal(prompt, true));
    }

    /**
     * Disposes of the panel and all associated resources.
     */
    dispose(): void {
        this._panel?.dispose();
        this._panel = undefined;

        for (const d of this._disposables) {
            d.dispose();
        }
        this._disposables.length = 0;
    }

    /**
     * Builds a prompt enriched with active file context and selected text.
     *
     * Uses _lastActiveTextEditor instead of vscode.window.activeTextEditor
     * because when the user types in the webview, the webview has focus and
     * activeTextEditor returns null. We track the last real text editor
     * separately to avoid this.
     */
    private _runExclusive<T>(op: () => Promise<T>): Promise<T> {
        const run = this._gate.then(op, op);
        this._gate = run.then(() => undefined, () => undefined);
        return run;
    }

    private _ensureBoot(): Promise<void> {
        if (!this._boot) {
            this._boot = this._restoreOrResume().catch((err) => {
                this._boot = null;
                throw err;
            });
        }
        return this._boot;
    }

    /**
     * On a fresh process, reload the session that was open last time so the
     * model's context and the on-screen history are the same conversation.
     * A process that is already alive keeps the transcript we recorded.
     */
    private async _restoreOrResume(): Promise<void> {
        if (this._cliManager.getProcess()?.sessionId) {
            return;
        }
        const saved = this._workspaceState?.get<string>(LAST_SESSION_KEY);
        const proc = await this._cliManager.ensureAgent();
        if (!proc || !saved) {
            return;
        }
        await this._runExclusive(async () => {
            if (proc.sessionId) {
                return;
            }
            if (proc.isV3Harness && isLegacyV2SessionId(saved)) {
                return;
            }
            await this._loadSessionIntoUi(proc, saved);
        });
    }

    private async _onPanelReady(): Promise<void> {
        try {
            await this._ensureBoot();
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to restore the last session';
            this._postMessage({ type: 'error', message });
        }
        await this._publishModelList();
        this._postTranscript();
        this._domSynced = true;
        const proc = this._cliManager.getProcess();
        if (proc?.sessionId) {
            this._rememberSession(proc.sessionId);
        }
        if (proc && proc.configOptions.length > 0) {
            this._postMessage({ type: 'configOptions', options: proc.configOptions });
        }
        this._postMessage({ type: 'contextUsage', usage: this._contextUsage });
        if (proc) {
            await this._publishSessions(proc);
        }
    }

    private async _selectSession(sessionId: string): Promise<void> {
        if (!sessionId || sessionId === this._cliManager.getProcess()?.sessionId) {
            return;
        }
        try {
            await this._runExclusive(async () => {
                const proc = await this._cliManager.ensureAgent();
                if (proc.isV3Harness && isLegacyV2SessionId(sessionId)) {
                    this._postMessage({
                        type: 'systemMessage',
                        message:
                            'This chat was saved by Kiro CLI 2.x. Open it in the terminal:\n\n'
                            + `kiro-cli --v2 --resume-id ${sessionId}`,
                    });
                    await this._publishSessions(proc);
                    return;
                }
                await this._loadSessionIntoUi(proc, sessionId);
                await this._publishSessions(proc);
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to open that session';
            this._postMessage({ type: 'error', message });
        }
    }

    private async _startNewSession(): Promise<void> {
        try {
            await this._runExclusive(async () => {
                const proc = await this._cliManager.ensureAgent();
                const id = await proc.createSession(this._cliManager.getWorkspacePath());
                this._transcript = [];
                this._contextUsage = { conversation: 0, mcpTools: 0, steeringFiles: 0, total: 0 };
                this._domSynced = true;
                this._rememberSession(id);
                this._postMessage({ type: 'clearChat' });
                this._postMessage({ type: 'contextUsage', usage: this._contextUsage });
                if (proc.configOptions.length > 0) {
                    this._postMessage({ type: 'configOptions', options: proc.configOptions });
                }
                    await this._publishSessions(proc);
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to start a new chat';
            this._postMessage({ type: 'error', message });
            const proc = this._cliManager.getProcess();
            if (proc) {
                await this._publishSessions(proc);
            }
        }
    }

    private async _loadSessionIntoUi(proc: CliProcess, sessionId: string): Promise<void> {
        const previous = this._transcript.map((item) => ({ ...item }));
        const previousUsage = { ...this._contextUsage };
        this._transcript = [];
        this._domSynced = false;
        this._postMessage({ type: 'clearChat' });
        this._postMessage({ type: 'loading', active: true });
        try {
            await proc.loadSession(sessionId, this._cliManager.getWorkspacePath(), (update) => {
                this._recordUpdate(update, false);
            });
            this._rememberSession(sessionId);
            this._postTranscript();
            this._domSynced = true;
            if (proc.configOptions.length > 0) {
                this._postMessage({ type: 'configOptions', options: proc.configOptions });
            }
        } catch (err) {
            this._transcript = previous;
            this._contextUsage = previousUsage;
            this._postTranscript();
            this._domSynced = true;
            this._postMessage({ type: 'contextUsage', usage: previousUsage });
            const message = err instanceof Error ? err.message : 'Failed to open that session';
            this._postMessage({ type: 'error', message });
        } finally {
            this._postMessage({ type: 'loading', active: false });
        }
    }

    private async _publishSessions(proc: CliProcess): Promise<void> {
        const workspacePath = this._cliManager.getWorkspacePath();
        let sessions: SessionInfo[] = [];
        let listError: string | undefined;
        if (typeof proc.listSessions === 'function') {
            try {
                sessions = await proc.listSessions(workspacePath);
            } catch (err) {
                listError = err instanceof Error ? err.message : 'unknown error';
            }
        }
        const fromDisk = await readV2Sessions(workspacePath);
        sessions = mergeSessionCatalog(sessions, fromDisk, {
            includeV2FilesWhenListNonempty: proc.isV3Harness,
        });
        if (sessions.length > 0) {
            listError = undefined;
            _log.appendLine(
                `[sessions] ${sessions.length} chat(s) for ${workspacePath} (harness=${proc.agentHarness})`,
            );
        }
        if (listError && !this._announcedListError) {
            this._announcedListError = true;
            this._postMessage({
                type: 'systemMessage',
                message: `Previous sessions aren't available (${listError}).`,
            });
        }
        this._postMessage({
            type: 'sessions',
            currentSessionId: proc.sessionId,
            sessions,
        });
    }

    private _rememberSession(sessionId: string | null): void {
        if (!sessionId || !this._workspaceState) {
            return;
        }
        void this._workspaceState.update(LAST_SESSION_KEY, sessionId);
    }

    private _postTranscript(): void {
        this._postMessage({
            type: 'restoreTranscript',
            items: this._transcript.map((item) => ({ ...item })),
        });
    }

    private _appendTranscriptText(role: 'user' | 'assistant', text: string, asChunk: boolean, messageId?: string): void {
        if (!text) {
            return;
        }
        const last = this._transcript[this._transcript.length - 1];
        if (asChunk && last && last.type === role) {
            if (messageId && last.messageId && last.messageId !== messageId) {
                this._transcript.push({ type: role, text, messageId });
                return;
            }
            last.text += text;
            if (messageId) {
                last.messageId = messageId;
            }
            return;
        }
        this._transcript.push(messageId ? { type: role, text, messageId } : { type: role, text });
    }

    /**
     * Records a session update and, while a live turn is streaming, mirrors it
     * into the open panel. Replay (`echo` false) only fills the transcript;
     * the panel is redrawn once the load finishes.
     */
    private _recordUpdate(update: Record<string, unknown>, echo: boolean): void {
        const sessionUpdate = update.sessionUpdate as string;
        const messageId = typeof update.messageId === 'string' ? update.messageId : undefined;

        if (sessionUpdate === 'user_message_chunk') {
            if (!echo) {
                const text = textOfContent(update.content);
                if (text) {
                    this._appendTranscriptText('user', text, true, messageId);
                }
            }
            return;
        }

        if (sessionUpdate === 'agent_message_chunk') {
            const text = textOfContent(update.content);
            if (!text) {
                return;
            }
            _log.appendLine(`[Chat] Chunk: "${text.substring(0, 50)}"`);
            this._appendTranscriptText('assistant', text, true, messageId);
            if (echo) {
                this._postMessage({ type: 'response', content: text, done: false });
            }
            return;
        }

        if (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') {
            const title = update.title as string | undefined;
            const status = (update.status as string | undefined) || '';
            const kind = (update.kind as string | undefined) || '';
            if (!title) {
                return;
            }
            const hidden = status === 'in_progress' && (title === 'read' || title === 'write' || title === 'shell');
            if (!hidden) {
                this._transcript.push({ type: 'tool', title, status });
            }
            if (echo) {
                _log.appendLine(`[Chat] Tool: ${title} [${status}]`);
                this._postMessage({ type: 'toolStatus', title, status, kind });
            }
            return;
        }

        if (sessionUpdate === 'config_options_update' || sessionUpdate === 'config_option_update') {
            this._parseAndSendConfigOptions(update);
            return;
        }

        if (sessionUpdate === 'context_usage') {
            this._handleContextUsageUpdate(update);
            return;
        }

        if (sessionUpdate === 'session_info_update') {
            const meta = update._meta as { kiro?: { kind?: string } } | undefined;
            if (meta?.kiro?.kind === 'context_usage' && typeof update.usagePercentage === 'number') {
                this._contextUsage = { ...this._contextUsage, total: update.usagePercentage };
                this._postMessage({ type: 'contextUsage', usage: this._contextUsage });
            }
        }
    }

    private _buildContextEnrichedPrompt(userText: string): string {
        const editor = this._lastActiveTextEditor;
        if (!editor || editor.document.isClosed) {
            return userText;
        }

        const filePath = vscode.workspace.asRelativePath(editor.document.uri);
        const selection = editor.selection;
        const selectedText = editor.document.getText(selection);

        const parts: string[] = [];

        if (selectedText.trim()) {
            // User has highlighted code
            parts.push(`[Active file: ${filePath}]`);
            parts.push(`[Selected code in ${path.basename(filePath)}:]`);
            parts.push('```');
            parts.push(selectedText);
            parts.push('```');
        } else {
            // No selection — include file path and content
            const content = editor.document.getText();
            parts.push(`[Active file: ${filePath}]`);
            // Include file content if it's reasonably sized (< 10k chars)
            if (content.length > 0 && content.length < 10000) {
                parts.push(`[Content of ${path.basename(filePath)}:]`);
                parts.push('```');
                parts.push(content);
                parts.push('```');
            }
        }

        parts.push(userText);
        return parts.join('\n');
    }

    /**
     * Routes incoming Webview messages to the appropriate handler.
     */
    private async _onWebviewMessage(message: WebviewToExtMessage): Promise<void> {
        switch (message.type) {
            case 'sendMessage':
                await this.handleUserMessage(message.text);
                break;
            case 'retry':
                // Re-send the last failed prompt without adding another user bubble.
                if (this._lastFailedMessage !== null) {
                    const prompt = this._lastFailedMessage;
                    await this._runExclusive(() => this._sendPromptInternal(prompt, false));
                }
                break;
            case 'ready':
                await this._onPanelReady();
                break;
            case 'newSession':
                await this._startNewSession();
                break;
            case 'selectSession':
                await this._selectSession(message.sessionId);
                break;
            case 'selectModel':
                // Handle model selection from the webview (Requirement 12.2)
                this._handleModelSelection(message.configId, message.value);
                break;
            case 'specAccept':
                this._onSpecAccept?.();
                break;
            case 'specSave':
                this._onSpecSave?.();
                break;
            case 'specCancel':
                this._onSpecCancel?.();
                break;
            case 'startSpec':
                try {
                    await vscode.commands.executeCommand('kiro.startSpec');
                } catch (err) {
                    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
                    this._postMessage({
                        type: 'error',
                        message: `Start Spec failed: ${errorMessage}`,
                    });
                }
                break;
            case 'clearChat':
                // The trash button starts a real session, so the model context
                // matches the empty screen.
                await this._startNewSession();
                break;
            case 'selectFiles':
            case 'advanceSpec':
                // Handled by other components (SpecWorkflowManager)
                break;
        }
    }

    /**
     * Handles `_kiro.dev/metadata` notifications from the CLI.
     * Parses contextUsagePercentage and sends it to the webview.
     */
    private _handleMetadataNotification(metadata: Record<string, unknown>): void {
        const contextUsagePercentage = metadata.contextUsagePercentage as number | undefined;
        if (contextUsagePercentage !== undefined) {
            _log.appendLine(`[Chat] Metadata: contextUsagePercentage=${contextUsagePercentage}`);
            this._contextUsage = {
                ...this._contextUsage,
                total: contextUsagePercentage,
            };
            this._postMessage({ type: 'contextUsage', usage: this._contextUsage });
        }
    }

    /**
     * Handles context_usage data from session/update notifications.
     */
    private _handleContextUsageUpdate(update: Record<string, unknown>): void {
        const conversation = (update.conversation as number) ?? this._contextUsage.conversation;
        const mcpTools = (update.mcpTools as number) ?? this._contextUsage.mcpTools;
        const steeringFiles = (update.steeringFiles as number) ?? this._contextUsage.steeringFiles;
        const total = (update.total as number) ?? this._contextUsage.total;

        this._contextUsage = { conversation, mcpTools, steeringFiles, total };
        this._postMessage({ type: 'contextUsage', usage: this._contextUsage });
    }

    /**
     * Loads the live model catalog as soon as the chat panel is ready.
     * The placeholder list in the webview is not the account catalog.
     */
    private async _publishModelList(): Promise<void> {
        try {
            const cliProcess = await this._cliManager.ensureProcess();
            if (cliProcess.configOptions.length > 0) {
                this._postMessage({ type: 'configOptions', options: cliProcess.configOptions });
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            _log.appendLine(`[Chat] Model list unavailable: ${message}`);
        }
    }

    /**
     * Handles model selection from the webview.
     * Tries ACP protocol first, falls back to kiro-cli settings command.
     *
     * Requirement 12.2, 12.3
     */
    private async _handleModelSelection(configId: string, value: string): Promise<void> {
        try {
            const cliProcess = await this._cliManager.ensureProcess();

            // Try ACP protocol first
            try {
                const updated = await cliProcess.setConfigOption(configId, value);
                this._postMessage({ type: 'configOptions', options: updated });
                this._postMessage({ type: 'systemMessage', message: `Model changed to ${value}` });
                return;
            } catch (acpErr) {
                _log.appendLine(`[Chat] ACP set_config_option failed, falling back to CLI: ${acpErr}`);
            }

            // Fallback: use kiro-cli settings command (Requirement 12.3)
            const cliPath = this._cliManager.resolvedCliPath;
            if (cliPath) {
                await this._setModelViaCli(cliPath, value);
            } else {
                this._postMessage({ type: 'error', message: 'CLI not found. Cannot change model.' });
            }
        } catch (err) {
            const errorMessage = err instanceof Error ? err.message : 'Unknown error';
            this._postMessage({ type: 'error', message: `Failed to change model: ${errorMessage}` });
        }
    }

    /**
     * Sets the model using kiro-cli settings command as a fallback.
     */
    private _setModelViaCli(cliPath: string, modelValue: string): Promise<void> {
        const { execFile } = require('child_process');
        return new Promise<void>((resolve) => {
            execFile(cliPath, ['settings', 'chat.defaultModel', modelValue], { timeout: 10000 }, (error: Error | null, _stdout: string, stderr: string) => {
                if (error) {
                    this._postMessage({ type: 'error', message: `Failed to change model: ${stderr || error.message}` });
                } else {
                    this._postMessage({ type: 'systemMessage', message: `Model changed to ${modelValue}` });
                }
                resolve();
            });
        });
    }

    /**
     * Parses config options from a session/update notification and sends them to the webview.
     *
     * Requirement 12.4
     */
    private _parseAndSendConfigOptions(update: Record<string, unknown>): void {
        try {
            const configOptions = update.configOptions as Array<Record<string, unknown>> | undefined;
            if (!configOptions || !Array.isArray(configOptions)) {
                return;
            }

            const options = configOptions.map((o) => {
                const opts = (o.options as Array<Record<string, unknown>> || []).map((opt) => ({
                    value: (opt.value as string) || '',
                    name: (opt.name as string) || (opt.value as string) || '',
                    description: (opt.description as string) || '',
                }));
                return {
                    id: (o.id as string) || '',
                    name: (o.name as string) || (o.id as string) || '',
                    description: (o.description as string) || '',
                    category: (o.category as string) || '',
                    currentValue: (o.currentValue as string) || '',
                    options: opts,
                };
            });

            if (options.length > 0) {
                this._postMessage({ type: 'configOptions', options });
            }
        } catch (err) {
            _log.appendLine(`[Chat] Failed to parse config_options_update: ${err}`);
        }
    }

    /**
     * Refreshes workspace files to detect changes made by the CLI agent.
     *
     * Requirement 13.1
     */
    private _refreshWorkspaceFiles(): void {
        const folders = vscode.workspace.workspaceFolders;
        if (folders && folders.length > 0) {
            // Trigger a workspace file system watcher refresh
            const pattern = new vscode.RelativePattern(folders[0], '**/*');
            const watcher = vscode.workspace.createFileSystemWatcher(pattern);
            // Dispose immediately — the creation itself triggers a scan
            setTimeout(() => watcher.dispose(), 1000);
        }
    }

    /**
     * Posts a typed message to the Webview.
     */
    private _postMessage(message: ExtToWebviewMessage): void {
        if (message.type === 'systemMessage') {
            this._transcript.push({ type: 'system', text: message.message });
        } else if (message.type === 'error') {
            this._transcript.push({ type: 'error', text: message.message });
        }
        this._panel?.webview.postMessage(message);
    }

    /**
     * Builds the Webview HTML content by loading the template from disk
     * and injecting proper webview URIs for CSS/JS and a CSP nonce.
     *
     * In production the webview assets live under dist/webview/ (copied by
     * copy-webpack-plugin). During development they live under src/chat/webview/.
     * We try dist/webview/ first and fall back to src/chat/webview/.
     */
    private _getWebviewContent(): string {
        const webview = this._panel!.webview;

        // Resolve webview directory — prefer dist/webview (production), fall back to src/chat/webview (dev)
        const distWebviewPath = path.join(this._extensionUri.fsPath, 'dist', 'webview');
        const srcWebviewPath = path.join(this._extensionUri.fsPath, 'src', 'chat', 'webview');
        const useDistPath = fs.existsSync(path.join(distWebviewPath, 'index.html'));
        const webviewFsPath = useDistPath ? distWebviewPath : srcWebviewPath;
        const webviewDir = useDistPath
            ? vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview')
            : vscode.Uri.joinPath(this._extensionUri, 'src', 'chat', 'webview');

        const stylesUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewDir, 'styles.css'));
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewDir, 'main.js'));
        const nonce = this._getNonce();

        const htmlPath = path.join(webviewFsPath, 'index.html');
        let html = fs.readFileSync(htmlPath, 'utf-8');

        html = html.replace(/\{\{stylesUri\}\}/g, stylesUri.toString());
        html = html.replace(/\{\{scriptUri\}\}/g, scriptUri.toString());
        html = html.replace(/\{\{nonce\}\}/g, nonce);
        html = html.replace(/\{\{cspSource\}\}/g, webview.cspSource);

        return html;
    }

    /**
     * Generates a random nonce for the Content Security Policy.
     */
    private _getNonce(): string {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let nonce = '';
        for (let i = 0; i < 32; i++) {
            nonce += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return nonce;
    }
}

function textOfContent(content: unknown): string {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content.map((part) => textOfContent(part)).join('');
    }
    if (content && typeof content === 'object' && 'text' in content) {
        const text = (content as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
    }
    return '';
}
