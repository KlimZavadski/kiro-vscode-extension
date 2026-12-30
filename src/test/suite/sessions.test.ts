/**
 * Session list parsing for the chat session picker.
 */

import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { parseConfigOptions, readSessionListPage, readSupportsSessionList } from '../../cli/cliProcess';
import { mergeSessionCatalog, isLegacyV2SessionId } from '../../cli/sessionCatalog';
import { parseKiroCliMajor, acpSpawnArgs, resolveAcpSpawnArgs } from '../../cli/cliVersion';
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
                source: 'v3',
            },
        ]);
        assert.strictEqual(page.nextCursor, 'page-2');
    });

    test('returns an empty page for an unexpected payload', () => {
        assert.deepStrictEqual(readSessionListPage(undefined), { sessions: [] });
        assert.deepStrictEqual(readSessionListPage({ sessions: 'nope' }), { sessions: [] });
    });

    test('reads session list capability from initialize', () => {
        assert.strictEqual(
            readSupportsSessionList({
                result: { agentCapabilities: { sessionCapabilities: { list: {} } } },
            } as never),
            true,
        );
        assert.strictEqual(readSupportsSessionList({ result: {} } as never), false);
    });
});

suite('parseConfigOptions', () => {
    test('reads the V3 model catalog from a config_option_update payload', () => {
        const options = parseConfigOptions({
            sessionUpdate: 'config_option_update',
            configOptions: [
                {
                    type: 'select',
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    currentValue: 'auto',
                    options: [
                        { value: 'auto', name: 'Auto' },
                        { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
                        { value: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
                    ],
                },
            ],
        });

        assert.strictEqual(options.length, 1);
        assert.strictEqual(options[0].category, 'model');
        assert.deepStrictEqual(
            options[0].options.map((entry) => entry.value),
            ['auto', 'claude-sonnet-5.5', 'gpt-5.6-sol'],
        );
    });

    test('treats a model option without category as the model picker', () => {
        const options = parseConfigOptions({
            configOptions: [
                {
                    id: 'model',
                    currentValue: 'auto',
                    options: [{ value: 'auto', name: 'Auto' }],
                },
            ],
        });

        assert.strictEqual(options[0].category, 'model');
    });

    test('flattens grouped model values', () => {
        const options = parseConfigOptions({
            configOptions: [
                {
                    id: 'model',
                    category: 'model',
                    currentValue: 'claude-opus-5.5',
                    options: [
                        {
                            group: 'recommended',
                            name: 'Recommended',
                            options: [
                                { value: 'claude-opus-5.5', name: 'Claude Opus 5.5' },
                                { value: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
                            ],
                        },
                    ],
                },
            ],
        });

        assert.deepStrictEqual(
            options[0].options.map((entry) => entry.value),
            ['claude-opus-5.5', 'claude-sonnet-5.5'],
        );
    });
});

suite('cliVersion', () => {
    test('parses Kiro CLI versions and ignores Node-style versions', () => {
        assert.strictEqual(parseKiroCliMajor('2.37.1'), 2);
        assert.strictEqual(parseKiroCliMajor('kiro-cli version 3.13.0'), 3);
        assert.strictEqual(parseKiroCliMajor('v20.11.0'), null);
    });

    test('adds V3 engine flag only for CLI 3.x', () => {
        assert.deepStrictEqual(acpSpawnArgs(2), ['acp']);
        assert.deepStrictEqual(acpSpawnArgs(3), ['acp', '--agent-engine=v3']);
        assert.deepStrictEqual(acpSpawnArgs(null), ['acp']);
    });

    test('does not prepend a second acp token to spawn argv', () => {
        assert.deepStrictEqual(resolveAcpSpawnArgs(acpSpawnArgs(3)), ['acp', '--agent-engine=v3']);
        assert.deepStrictEqual(resolveAcpSpawnArgs(acpSpawnArgs(2)), ['acp']);
        assert.deepStrictEqual(resolveAcpSpawnArgs(['--agent-engine=v3']), ['acp', '--agent-engine=v3']);
        assert.deepStrictEqual(resolveAcpSpawnArgs(), ['acp']);
    });
});

suite('sessionCatalog', () => {
    test('merges list and v2 files on V3', () => {
        const merged = mergeSessionCatalog(
            [{ sessionId: 'sess_new', title: 'v3 chat', updatedAt: '2026-12-20T10:00:00Z', source: 'v3' }],
            [{ sessionId: '8d760242-09d3-4d48-9141-375deb0ef4dd', title: 'legacy', updatedAt: '2026-12-19T10:00:00Z', source: 'v2' }],
            { includeV2FilesWhenListNonempty: true },
        );
        assert.strictEqual(merged.length, 2);
        assert.strictEqual(merged[0].sessionId, 'sess_new');
        assert.strictEqual(merged[1].source, 'v2');
    });

    test('uses v2 files only when list is empty on V2', () => {
        const merged = mergeSessionCatalog(
            [],
            [{ sessionId: 'legacy', source: 'v2' }],
            { includeV2FilesWhenListNonempty: false },
        );
        assert.strictEqual(merged.length, 1);
        assert.strictEqual(merged[0].sessionId, 'legacy');
    });

    test('recognizes legacy v2 session ids', () => {
        assert.strictEqual(isLegacyV2SessionId('fa48427f-2524-45d6-867c-273b966d7aeb'), true);
        assert.strictEqual(isLegacyV2SessionId('sess_abc'), false);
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
                    source: 'v2',
                },
                {
                    sessionId: 'older',
                    title: 'older chat',
                    cwd: '/work/mobile/',
                    updatedAt: '2026-12-12T10:00:00Z',
                    source: 'v2',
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
