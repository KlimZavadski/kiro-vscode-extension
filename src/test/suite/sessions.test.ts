/**
 * Session list parsing for the chat session picker.
 */

import * as assert from 'assert';
import { readSessionListPage } from '../../cli/cliProcess';

suite('readSessionListPage', () => {
    test('reads session rows and the next cursor', () => {
        const page = readSessionListPage({
            sessions: [
                {
                    sessionId: 'sess-1',
                    title: 'Fix the header',
                    cwd: '/work/kiro',
                    updatedAt: '2026-12-13T10:00:00Z',
                    extra: true,
                },
                { title: 'missing id' },
                null,
            ],
            nextCursor: 'page-2',
        });

        assert.deepStrictEqual(page.sessions, [
            {
                sessionId: 'sess-1',
                title: 'Fix the header',
                cwd: '/work/kiro',
                updatedAt: '2026-12-13T10:00:00Z',
            },
        ]);
        assert.strictEqual(page.nextCursor, 'page-2');
    });

    test('returns an empty page for an unexpected payload', () => {
        assert.deepStrictEqual(readSessionListPage(undefined), { sessions: [] });
        assert.deepStrictEqual(readSessionListPage({ sessions: 'nope' }), { sessions: [] });
    });
});
