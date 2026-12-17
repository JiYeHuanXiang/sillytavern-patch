import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setConfigFilePath } from '../src/util.js';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-character-json-'));
const charactersDir = path.join(tmpDir, 'characters');
const chatsDir = path.join(tmpDir, 'chats');
fs.mkdirSync(charactersDir, { recursive: true });
fs.mkdirSync(chatsDir, { recursive: true });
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

function makeJsonCard(name) {
    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        description: `${name} description`,
        data: {
            name,
            description: `${name} description`,
            personality: '',
            scenario: '',
            first_mes: '',
            mes_example: '',
            creator_notes: '',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: [],
            creator: '',
            character_version: '',
            extensions: {},
        },
    };
}

let server;
let baseUrl;

beforeAll(async () => {
    const { router } = await import('../src/endpoints/characters.js');
    const { router: chatsRouter } = await import('../src/endpoints/chats.js');
    const { router: thumbnailsRouter } = await import('../src/endpoints/thumbnails.js');
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((request, _response, next) => {
        request.user = {
            profile: { handle: 'test-user' },
            directories: {
                characters: charactersDir,
                chats: chatsDir,
                thumbnails: path.join(tmpDir, 'thumbnails'),
                thumbnailsAvatar: path.join(tmpDir, 'thumbnails', 'avatar'),
                thumbnailsBg: path.join(tmpDir, 'thumbnails', 'bg'),
                thumbnailsPersona: path.join(tmpDir, 'thumbnails', 'persona'),
                user: path.join(tmpDir, 'user'),
                backups: path.join(tmpDir, 'backups'),
            },
        };
        next();
    });
    app.use('/api/characters', router);
    app.use('/api/chats', chatsRouter);
    app.use('/thumbnail', thumbnailsRouter);

    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function post(url, body = {}) {
    return fetch(`${baseUrl}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('JSON character cards in the characters directory', () => {
    test('are discovered, readable, editable, exportable and get default avatar rendering', async () => {
        const cardPath = path.join(charactersDir, 'json-card.json');
        fs.writeFileSync(cardPath, JSON.stringify(makeJsonCard('JSON Card')));
        const nestedDir = path.join(charactersDir, 'folder');
        fs.mkdirSync(nestedDir, { recursive: true });
        fs.writeFileSync(path.join(nestedDir, 'nested.JSON'), JSON.stringify(makeJsonCard('Nested JSON Card')));

        const allResponse = await post('/api/characters/all');
        expect(allResponse.status).toBe(200);
        const characters = await allResponse.json();
        const byAvatar = new Map(characters.map(character => [character.avatar, character]));
        expect(byAvatar.get('json-card.json')?.name).toBe('JSON Card');
        expect(byAvatar.get('folder/nested.JSON')?.name).toBe('Nested JSON Card');

        const getResponse = await post('/api/characters/get', { avatar_url: 'json-card.json' });
        expect(getResponse.status).toBe(200);
        const loaded = await getResponse.json();
        expect(loaded.name).toBe('JSON Card');
        expect(loaded.json_data).toContain('JSON Card');

        // JSON cards render the default avatar image instead of serving raw JSON to <img>.
        const thumbResponse = await fetch(`${baseUrl}/thumbnail?type=avatar&file=${encodeURIComponent('folder/nested.JSON')}`);
        expect(thumbResponse.status).toBe(200);
        expect(thumbResponse.headers.get('content-type')).toContain('image/png');

        // Editing writes JSON back to the same .json file without creating a PNG duplicate.
        const editResponse = await post('/api/characters/edit-attribute', {
            avatar_url: 'json-card.json',
            ch_name: 'JSON Card',
            field: 'name',
            value: 'JSON Edited',
        });
        expect(editResponse.status).toBe(200);
        expect(fs.existsSync(path.join(charactersDir, 'json-card.json'))).toBe(true);
        expect(fs.readdirSync(charactersDir).filter(name => name.startsWith('json-card'))).toEqual(['json-card.json']);
        const saved = JSON.parse(fs.readFileSync(cardPath, 'utf8'));
        expect(saved.data.name).toBe('JSON Edited');

        // Chats map to the extensionless chat folder.
        const chatResponse = await post('/api/chats/get', {
            avatar_url: 'json-card.json',
            file_name: 'test-chat',
        });
        expect(chatResponse.status).toBe(200);
        expect(fs.existsSync(path.join(chatsDir, 'json-card'))).toBe(true);
        expect(fs.existsSync(path.join(chatsDir, 'json-card.json'))).toBe(false);

        // Export supports both JSON and PNG (the latter wraps the card in the default avatar).
        const exportJson = await post('/api/characters/export', { avatar_url: 'json-card.json', format: 'json' });
        expect(exportJson.status).toBe(200);
        expect((await exportJson.json()).name).toBe('JSON Edited');
        const exportPng = await post('/api/characters/export', { avatar_url: 'json-card.json', format: 'png' });
        expect(exportPng.status).toBe(200);
        expect(exportPng.headers.get('content-type')).toContain('image/png');
    });

    test('rename preserves the JSON container format and moves chats', async () => {
        fs.writeFileSync(path.join(charactersDir, 'rename-me.json'), JSON.stringify(makeJsonCard('Rename Me')));
        fs.mkdirSync(path.join(chatsDir, 'rename-me'), { recursive: true });

        const response = await post('/api/characters/rename', {
            avatar_url: 'rename-me.json',
            new_name: 'JSON Renamed',
        });
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.avatar).toBe('JSON Renamed.json');
        expect(fs.existsSync(path.join(charactersDir, 'JSON Renamed.json'))).toBe(true);
        expect(fs.existsSync(path.join(charactersDir, 'rename-me.json'))).toBe(false);
        expect(fs.existsSync(path.join(chatsDir, 'JSON Renamed'))).toBe(true);
        const renamed = JSON.parse(fs.readFileSync(path.join(charactersDir, 'JSON Renamed.json'), 'utf8'));
        expect(renamed.data.name).toBe('JSON Renamed');
    });

    test('move keeps the JSON extension and moves chats', async () => {
        fs.writeFileSync(path.join(charactersDir, 'move-me.JSON'), JSON.stringify(makeJsonCard('Move Me')));
        fs.mkdirSync(path.join(chatsDir, 'move-me'), { recursive: true });
        fs.writeFileSync(path.join(chatsDir, 'move-me', 'chat.jsonl'), '{"name":"Move Me"}\n');

        const response = await post('/api/characters/move', {
            avatar_url: 'move-me.JSON',
            target_folder: 'sub',
        });
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.avatar).toBe('sub/move-me.JSON');
        expect(fs.existsSync(path.join(charactersDir, 'sub', 'move-me.JSON'))).toBe(true);
        expect(fs.existsSync(path.join(chatsDir, 'sub', 'move-me', 'chat.jsonl'))).toBe(true);
    });
});
