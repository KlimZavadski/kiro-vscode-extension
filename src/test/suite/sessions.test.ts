/**
 * Session list parsing for the chat session picker.
 */

import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { readSessionListPage } from '../../cli/cliProcess';
import { readV2Sessions } from '../../cli/v2Sessions';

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

suite('readV2Sessions', () => {
    test('lists workspace sidecars, newest first, and skips other sessions', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kiro-sessions-'));
        try {
            await fs.writeFile(path.join(dir, 'older.json'), JSON.stringify({
                session_id: 'older',
                cwd: '/work/mobile/',
                title: 'older chat',
                updated_at: '2026-12-12T10:00:00Z',
                parent_session_id: null,
            }));
            await fs.writeFile(path.join(dir, 'newer.json'), JSON.stringify({
                session_id: 'newer',
                cwd: '/work/mobile',
                title: 'weather in Warsaw',
                updated_at: '2026-12-13T10:00:00Z',
            }));
            await fs.writeFile(path.join(dir, 'elsewhere.json'), JSON.stringify({
                session_id: 'elsewhere',
                cwd: '/work/other',
                title: 'other project',
                updated_at: '2026-12-13T12:00:00Z',
            }));
            await fs.writeFile(path.join(dir, 'child.json'), JSON.stringify({
                session_id: 'child',
                cwd: '/work/mobile',
                title: 'subagent',
                parent_session_id: 'newer',
                updated_at: '2026-12-13T11:00:00Z',
            }));
            await fs.writeFile(path.join(dir, 'newer.jsonl'), '{"kind":"Prompt"}\n');
            await fs.writeFile(path.join(dir, 'broken.json'), '{');

            const sessions = await readV2Sessions('/work/mobile', dir);
            assert.deepStrictEqual(sessions, [
                {
                    sessionId: 'newer',
                    title: 'weather in Warsaw',
                    cwd: '/work/mobile',
                    updatedAt: '2026-12-13T10:00:00Z',
                },
                {
                    sessionId: 'older',
                    title: 'older chat',
                    cwd: '/work/mobile/',
                    updatedAt: '2026-12-12T10:00:00Z',
                },
            ]);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    test('returns an empty list when the directory is missing', async () => {
        const sessions = await readV2Sessions(
            '/work/mobile',
            path.join(os.tmpdir(), 'kiro-sessions-missing'),
        );
        assert.deepStrictEqual(sessions, []);
    });
});
