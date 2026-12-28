/**
 * Reads the CLI v2 session index at ~/.kiro/sessions/cli/.
 * ACP `session/list` is a CLI V3 method. CLI 2.x keeps the same metadata
 * in one JSON sidecar per session, and `session/load` still opens those ids.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { SessionInfo } from '../types';

export function v2SessionsDirectory(): string {
    const override = process.env.KIRO_SESSIONS_DIR?.trim();
    if (override) {
        return override;
    }
    return path.join(os.homedir(), '.kiro', 'sessions', 'cli');
}

/**
 * Lists saved v2 sessions whose `cwd` is this workspace.
 * Sub-agent sessions (those with a parent id) are omitted.
 * A missing directory or an unreadable sidecar yields no row, not an error.
 */
export async function readV2Sessions(cwd: string, directory = v2SessionsDirectory()): Promise<SessionInfo[]> {
    let names: string[];
    try {
        names = await fs.readdir(directory);
    } catch {
        return [];
    }

    const wanted = normalizeCwd(cwd);
    const sessions: SessionInfo[] = [];
    for (const name of names) {
        if (!name.endsWith('.json')) {
            continue;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
        } catch {
            continue;
        }
        const session = sessionFromMeta(parsed, name);
        if (!session || normalizeCwd(session.cwd || '') !== wanted) {
            continue;
        }
        sessions.push(session);
    }

    return sessions.sort((a, b) => {
        const at = a.updatedAt ? Date.parse(a.updatedAt) : 0;
        const bt = b.updatedAt ? Date.parse(b.updatedAt) : 0;
        return (Number.isNaN(bt) ? 0 : bt) - (Number.isNaN(at) ? 0 : at);
    });
}

function sessionFromMeta(parsed: unknown, fileName: string): SessionInfo | undefined {
    if (!parsed || typeof parsed !== 'object') {
        return undefined;
    }
    const row = parsed as Record<string, unknown>;
    if (typeof row.parent_session_id === 'string' && row.parent_session_id) {
        return undefined;
    }
    const sessionId = typeof row.session_id === 'string' && row.session_id
        ? row.session_id
        : fileName.slice(0, -'.json'.length);
    if (!sessionId) {
        return undefined;
    }
    const cwd = typeof row.cwd === 'string' ? row.cwd : undefined;
    const title = typeof row.title === 'string' ? row.title : undefined;
    const updatedAt = typeof row.updated_at === 'string'
        ? row.updated_at
        : typeof row.updatedAt === 'string'
            ? row.updatedAt
            : undefined;
    return { sessionId, title, cwd, updatedAt, source: 'v2' };
}

function normalizeCwd(value: string): string {
    const normalized = path.normalize(value);
    if (normalized.length > 1 && normalized.endsWith(path.sep)) {
        return normalized.slice(0, -1);
    }
    return normalized;
}
