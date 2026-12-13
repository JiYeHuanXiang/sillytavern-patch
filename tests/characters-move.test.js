import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setConfigFilePath } from '../src/util.js';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-character-move-'));
const charactersDir = path.join(tmpDir, 'characters');
const chatsDir = path.join(tmpDir, 'chats');
const thumbnailsDir = path.join(tmpDir, 'thumbnails');
fs.mkdirSync(charactersDir, { recursive: true });
fs.mkdirSync(chatsDir, { recursive: true });
fs.mkdirSync(thumbnailsDir, { recursive: true });
global.DATA_ROOT = tmpDir;
setConfigFilePath(path.join(tmpDir, 'config.yaml'));
fs.writeFileSync(path.join(tmpDir, 'config.yaml'), [
    'backups:',
    '  chat:',
    '    enabled: false',
    'performance:',
    '  useDiskCache: false',
    '  lazyLoadCharacters: false',
].join('\n'));

let server;
let baseUrl;

beforeAll(async () => {
    const { router } = await import('../src/endpoints/characters.js');
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((request, _response, next) => {
        request.user = {
            profile: { handle: 'test-user' },
            directories: {
                characters: charactersDir,
                chats: chatsDir,
                thumbnails: thumbnailsDir,
                thumbnailsAvatar: path.join(thumbnailsDir, 'avatar'),
                thumbnailsBg: path.join(thumbnailsDir, 'bg'),
                thumbnailsPersona: path.join(thumbnailsDir, 'persona'),
                user: path.join(tmpDir, 'user'),
                backups: path.join(tmpDir, 'backups'),
            },
        };
        next();
    });
    app.use('/api/characters', router);

    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
    fs.rmSync(charactersDir, { recursive: true, force: true });
    fs.rmSync(chatsDir, { recursive: true, force: true });
    fs.mkdirSync(charactersDir, { recursive: true });
    fs.mkdirSync(chatsDir, { recursive: true });
});

function resolveWithin(root, relativePath) {
    const base = path.resolve(root);
    const target = path.resolve(base, relativePath);

    if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
        throw new Error(`Path escapes ${base}: ${relativePath}`);
    }

    return target;
}

function addCard(relativePath) {
    const filePath = resolveWithin(charactersDir, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.copyFileSync(new URL('../public/img/ai4.png', import.meta.url), filePath);
}

function addChat(relativePath, content) {
    const filePath = resolveWithin(chatsDir, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
}

async function move(avatarUrl, targetFolder) {
    const response = await fetch(`${baseUrl}/api/characters/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar_url: avatarUrl, target_folder: targetFolder }),
    });

    return { response, data: await response.json().catch(() => ({})) };
}

async function resync(avatarUrl, body = {}) {
    const response = await fetch(`${baseUrl}/api/characters/resync-chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar_url: avatarUrl, ...body }),
    });

    return { response, data: await response.json().catch(() => ({})) };
}

describe('POST /api/characters/move', () => {
    test('moves a root card into a subfolder together with its chats', async () => {
        addCard('Alice.png');
        addChat('Alice/a.jsonl', 'a');
        addChat('Alice/b.jsonl', 'b');

        const { response, data } = await move('Alice.png', '动漫同人');

        expect(response.status).toBe(200);
        expect(data.avatar).toBe('动漫同人/Alice.png');
        expect(data.movedChats).toBe(2);
        expect(fs.existsSync(resolveWithin(charactersDir, '动漫同人/Alice.png'))).toBe(true);
        expect(fs.existsSync(resolveWithin(charactersDir, 'Alice.png'))).toBe(false);
        expect(fs.readFileSync(resolveWithin(chatsDir, '动漫同人/Alice/a.jsonl'), 'utf8')).toBe('a');
        expect(fs.existsSync(resolveWithin(chatsDir, 'Alice'))).toBe(false);
    });

    test('moves a nested card back to the root and removes the empty parent', async () => {
        addCard('A/Bob.png');
        addChat('A/Bob/b.jsonl', 'b');

        const { response, data } = await move('A/Bob.png', '');

        expect(response.status).toBe(200);
        expect(data.avatar).toBe('Bob.png');
        expect(fs.existsSync(resolveWithin(charactersDir, 'Bob.png'))).toBe(true);
        expect(fs.readFileSync(resolveWithin(chatsDir, 'Bob/b.jsonl'), 'utf8')).toBe('b');
        expect(fs.existsSync(resolveWithin(chatsDir, 'A'))).toBe(false);
    });

    test('creates multi-level target folders', async () => {
        addCard('Carol.png');

        const { response, data } = await move('Carol.png', 'A/B');

        expect(response.status).toBe(200);
        expect(data.avatar).toBe('A/B/Carol.png');
        expect(fs.existsSync(resolveWithin(charactersDir, 'A/B/Carol.png'))).toBe(true);
    });

    test('rejects an existing target card with 409', async () => {
        addCard('Alice.png');
        addCard('动漫同人/Alice.png');

        const { response, data } = await move('Alice.png', '动漫同人');

        expect(response.status).toBe(409);
        expect(data.error).toBe('target_exists');
        expect(fs.existsSync(resolveWithin(charactersDir, 'Alice.png'))).toBe(true);
    });

    test('rejects traversal and drive-letter targets', async () => {
        addCard('Alice.png');

        const traversal = await move('Alice.png', '../outside');
        expect(traversal.response.status).toBe(400);
        expect(traversal.data.error).toBe('invalid_target_folder');

        const drive = await move('Alice.png', 'C:/outside');
        expect(drive.response.status).toBe(400);
    });

    test('rejects traversal in the source avatar', async () => {
        const { response } = await move('../outside.png', 'A');

        expect([403, 404]).toContain(response.status);
    });

    test('returns 404 for a missing source card', async () => {
        const { response } = await move('Ghost.png', 'A');

        expect(response.status).toBe(404);
    });

    test('rejects moving to the same folder', async () => {
        addCard('Alice.png');

        const { response, data } = await move('Alice.png', '');

        expect(response.status).toBe(400);
        expect(data.error).toBe('same_folder');
    });

    test('keeps both chats when the target already has a same-named file', async () => {
        addCard('A/Dave.png');
        addChat('A/Dave/d.jsonl', 'old history');
        addChat('B/Dave/d.jsonl', 'new history');

        const { response, data } = await move('A/Dave.png', 'B');

        expect(response.status).toBe(200);
        expect(data.renamedChats).toHaveLength(1);
        expect(fs.readFileSync(resolveWithin(chatsDir, 'B/Dave/d.jsonl'), 'utf8')).toBe('new history');
        expect(fs.readFileSync(resolveWithin(chatsDir, `B/Dave/${data.renamedChats[0]}`), 'utf8')).toBe('old history');
    });

    test('reports a same-named asset folder without moving it', async () => {
        addCard('Alice.png');
        fs.mkdirSync(resolveWithin(charactersDir, 'Alice'), { recursive: true });
        fs.writeFileSync(resolveWithin(charactersDir, 'Alice/sprite.png'), 'sprite');

        const { response, data } = await move('Alice.png', 'A');

        expect(response.status).toBe(200);
        expect(data.assetFolder).toBe('Alice/');
        expect(fs.existsSync(resolveWithin(charactersDir, 'Alice/sprite.png'))).toBe(true);
    });
});

describe('POST /api/characters/resync-chats', () => {
    test('previews orphaned chat directories by basename', async () => {
        addCard('动漫同人/Alice.png');
        addChat('Alice/a.jsonl', 'a');
        addChat('Alice/b.jsonl', 'b');

        const { response, data } = await resync('动漫同人/Alice.png', { dry_run: true });

        expect(response.status).toBe(200);
        expect(data.target).toBe('动漫同人/Alice');
        expect(data.candidates).toHaveLength(1);
        expect(data.candidates[0].directory).toBe('Alice');
        expect(data.candidates[0].files).toBe(2);
        expect(data.same_basename_cards).toHaveLength(1);
    });

    test('merges selected orphan directories into the current chat directory', async () => {
        addCard('动漫同人/Alice.png');
        addChat('Alice/a.jsonl', 'a');
        addChat('Alice/b.jsonl', 'b');

        const { response, data } = await resync('动漫同人/Alice.png', { directories: ['Alice'] });

        expect(response.status).toBe(200);
        expect(data.moved).toBe(2);
        expect(fs.readFileSync(resolveWithin(chatsDir, '动漫同人/Alice/a.jsonl'), 'utf8')).toBe('a');
        expect(fs.existsSync(resolveWithin(chatsDir, 'Alice'))).toBe(false);
    });

    test('keeps both files when the target already has a same-named chat', async () => {
        addCard('动漫同人/Alice.png');
        addChat('Alice/a.jsonl', 'old');
        addChat('动漫同人/Alice/a.jsonl', 'new');

        const preview = await resync('动漫同人/Alice.png', { dry_run: true });
        expect(preview.data.candidates[0].conflicts).toHaveLength(1);

        const { response, data } = await resync('动漫同人/Alice.png', { directories: ['Alice'] });

        expect(response.status).toBe(200);
        expect(data.renamed).toHaveLength(1);
        expect(fs.readFileSync(resolveWithin(chatsDir, '动漫同人/Alice/a.jsonl'), 'utf8')).toBe('new');
        expect(fs.readFileSync(resolveWithin(chatsDir, `动漫同人/Alice/${data.renamed[0]}`), 'utf8')).toBe('old');
    });

    test('rejects directories that were not in the preview', async () => {
        addCard('动漫同人/Alice.png');
        addChat('Alice/a.jsonl', 'a');

        const { response, data } = await resync('动漫同人/Alice.png', { directories: ['Ghost'] });

        expect(response.status).toBe(409);
        expect(data.error).toBe('stale_candidate');
    });

    test('does not take a chat directory that already belongs to another card', async () => {
        addCard('A/Alice.png');
        addCard('B/Alice.png');
        addChat('B/Alice/b.jsonl', 'b');

        const { response, data } = await resync('A/Alice.png', { dry_run: true });

        expect(response.status).toBe(200);
        expect(data.candidates).toHaveLength(0);
        expect(fs.existsSync(resolveWithin(chatsDir, 'B/Alice/b.jsonl'))).toBe(true);
    });

    test('warns when several cards share the same file name', async () => {
        addCard('A/Alice.png');
        addCard('B/Alice.png');
        addChat('Alice/orphan.jsonl', 'orphan');

        const { response, data } = await resync('A/Alice.png', { dry_run: true });

        expect(response.status).toBe(200);
        expect(data.candidates).toHaveLength(1);
        expect(data.same_basename_cards).toHaveLength(2);
    });

    test('is idempotent after the chats have been merged', async () => {
        addCard('动漫同人/Alice.png');
        addChat('Alice/a.jsonl', 'a');

        await resync('动漫同人/Alice.png', { directories: ['Alice'] });
        const second = await resync('动漫同人/Alice.png', { dry_run: true });

        expect(second.data.candidates).toHaveLength(0);
    });

    test('returns 404 for a missing source card', async () => {
        const { response } = await resync('Ghost.png', { dry_run: true });

        expect(response.status).toBe(404);
    });
});
