/**
 * Merges ACP `session/list` results with on-disk CLI 2.x session metadata.
 */

import type { SessionInfo } from '../types';

/** CLI 2.x session ids are UUIDs; CLI V3 ids are prefixed with `sess_`. */
export function isLegacyV2SessionId(sessionId: string): boolean {
    return !sessionId.startsWith('sess_');
}

export function mergeSessionCatalog(
    fromList: SessionInfo[],
    fromV2Files: SessionInfo[],
    options: { includeV2FilesWhenListNonempty: boolean },
): SessionInfo[] {
    const byId = new Map<string, SessionInfo>();

    for (const session of fromList) {
        byId.set(session.sessionId, { ...session, source: session.source ?? 'v3' });
    }

    const shouldAddV2 = options.includeV2FilesWhenListNonempty || fromList.length === 0;
    if (shouldAddV2) {
        for (const session of fromV2Files) {
            if (byId.has(session.sessionId)) {
                continue;
            }
            byId.set(session.sessionId, { ...session, source: 'v2' });
        }
    }

    return [...byId.values()].sort((a, b) => {
        const at = a.updatedAt ? Date.parse(a.updatedAt) : 0;
        const bt = b.updatedAt ? Date.parse(b.updatedAt) : 0;
        return (Number.isNaN(bt) ? 0 : bt) - (Number.isNaN(at) ? 0 : at);
    });
}
