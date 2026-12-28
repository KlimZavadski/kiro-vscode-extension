/**
 * Shared data models and ACP types for the Kiro VS Code Extension.
 *
 * Requirements: 3.2, 4.3, 5.2, 6.1
 */

import type { CliProcess } from './cli/cliProcess';

// ---------------------------------------------------------------------------
// ACP Message Types (Requirement 3.2)
// ---------------------------------------------------------------------------

/** Base ACP message envelope */
export interface AcpMessage {
    jsonrpc: '2.0';
    id: string;
}

/** ACP request sent to CLI */
export interface AcpRequest extends AcpMessage {
    method: string;
    params: {
        message?: string;
        context?: WorkspaceContext;
        specPhase?: SpecPhase;
        specOutput?: string;
    };
}

/** ACP response from CLI */
export interface AcpResponse extends AcpMessage {
    result?: {
        content: string;
        artifacts?: SpecArtifact[];
    };
    error?: AcpError;
}

/** ACP streaming chunk */
export interface AcpStreamChunk {
    id: string;
    delta: string;
    done: boolean;
}

export interface AcpError {
    code: number;
    message: string;
    data?: unknown;
}

// ---------------------------------------------------------------------------
// Context Usage Types
// ---------------------------------------------------------------------------

export interface ContextUsage {
    conversation: number;
    mcpTools: number;
    steeringFiles: number;
    total: number;
}

/** One visible row in the chat, kept so a reopened panel can redraw the session. */
export type TranscriptItem =
    | { type: 'user'; text: string; messageId?: string }
    | { type: 'assistant'; text: string; messageId?: string }
    | { type: 'tool'; title: string; status: string }
    | { type: 'system'; text: string }
    | { type: 'error'; text: string };

/** Where a listed chat came from (ACP list vs CLI 2 files on disk). */
export type SessionSource = 'v2' | 'v3';

/** A saved CLI session returned by `session/list` or the v2 session index. */
export interface SessionInfo {
    sessionId: string;
    title?: string;
    cwd?: string;
    updatedAt?: string;
    source?: SessionSource;
}

// ---------------------------------------------------------------------------
// Spec Types (Requirement 5.2)
// ---------------------------------------------------------------------------

export type SpecPhase = 'requirements' | 'design' | 'tasks';

export interface SpecArtifact {
    phase: SpecPhase;
    fileName: string;
    content: string;
}

// ---------------------------------------------------------------------------
// CLI State Types (Requirement 3.2)
// ---------------------------------------------------------------------------

/**
 * Represents the current state of the CLI process.
 */
export type CliState =
    | { status: 'not_found' }
    | { status: 'not_authenticated' }
    | { status: 'ready'; cliPath: string }
    | { status: 'running'; cliPath: string; process: CliProcess }
    | { status: 'error'; message: string };

export type ExtensionStatus = 'active' | 'inactive' | 'error';

// ---------------------------------------------------------------------------
// Workspace Context Types (Requirement 6.1)
// ---------------------------------------------------------------------------

export interface WorkspaceContext {
    activeFile: FileContext | null;
    selectedFiles: FileContext[];
    steeringFiles: FileContext[];
}

export interface FileContext {
    path: string;
    content: string;
    languageId?: string;
}

// ---------------------------------------------------------------------------
// Webview Message Protocol (Requirement 4.3)
// ---------------------------------------------------------------------------

/** Extension Host → Webview */
export type ExtToWebviewMessage =
    | { type: 'response'; content: string; done: boolean }
    | { type: 'toolStatus'; title: string; status: string; kind: string }
    | { type: 'error'; message: string }
    | { type: 'loading'; active: boolean }
    | { type: 'specPhase'; phase: SpecPhase; phaseIndex: number }
    | { type: 'systemMessage'; message: string }
    | { type: 'configOptions'; options: ConfigOption[] }
    | { type: 'clearChat' }
    | { type: 'contextUsage'; usage: ContextUsage }
    | { type: 'specPhaseBar'; phase: SpecPhase; phaseIndex: number; phases: string[] }
    | { type: 'restoreTranscript'; items: TranscriptItem[] }
    | { type: 'userEcho'; text: string }
    | { type: 'sessions'; currentSessionId: string | null; sessions: SessionInfo[] };

/** Webview → Extension Host */
export type WebviewToExtMessage =
    | { type: 'sendMessage'; text: string }
    | { type: 'selectFiles'; paths: string[] }
    | { type: 'advanceSpec'; phaseOutput: string }
    | { type: 'retry' }
    | { type: 'selectModel'; configId: string; value: string }
    | { type: 'specAccept' }
    | { type: 'specSave' }
    | { type: 'specCancel' }
    | { type: 'startSpec' }
    | { type: 'clearChat' }
    | { type: 'ready' }
    | { type: 'newSession' }
    | { type: 'selectSession'; sessionId: string };

// ---------------------------------------------------------------------------
// Config Option Types (Requirement 12)
// ---------------------------------------------------------------------------

/** A session-level configuration option (e.g., model selector). */
export interface ConfigOption {
    id: string;
    name: string;
    description: string;
    category: string;
    currentValue: string;
    options: ConfigOptionValue[];
}

/** A selectable value within a config option. */
export interface ConfigOptionValue {
    value: string;
    name: string;
    description: string;
}
