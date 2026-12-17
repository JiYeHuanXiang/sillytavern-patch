import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import extract from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';
import encode from '../src/png/encode.js';
import { setConfigFilePath } from '../src/util.js';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-character-uppercase-'));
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

const basePng = fs.readFileSync(new URL('../public/img/ai4.png', import.meta.url));

function writeCard(filePath, name) {
    const chunks = [...extract(new Uint8Array(basePng))].filter(chunk => {
        if (chunk.name !== 'tEXt') return true;
        const keyword = PNGtext.decode(chunk.data)?.keyword?.toLowerCase();
        return keyword !== 'chara' && keyword !== 'ccv3';
    });
    const card = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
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
    const payload = Buffer.from(JSON.stringify(card), 'utf8').toString('base64');
    chunks.splice(-1, 0, PNGtext.encode('chara', payload));
    fs.writeFileSync(filePath, Buffer.from(encode(chunks)));
}

let server;
let baseUrl;

beforeAll(async () => {
    const { router } = await import('../src/endpoints/characters.js');
    const { router: chatsRouter } = await import('../src/endpoints/chats.js');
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
    const response = await fetch(`${baseUrl}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    return response;
}

describe('manually added uppercase-extension character cards', () => {
    test('are discovered, readable, and editable in place', async () => {
        const upperPath = path.join(charactersDir, 'UPPER-CARD.PNG');
        const nestedDir = path.join(charactersDir, 'folder');
        fs.mkdirSync(nestedDir, { recursive: true });
        const nestedPath = path.join(nestedDir, 'Nested.Png');
        writeCard(upperPath, 'Uppercase Card');
        writeCard(nestedPath, 'Nested Card');

        const allResponse = await post('/api/characters/all');
        expect(allResponse.status).toBe(200);
        const characters = await allResponse.json();
        const byAvatar = new Map(characters.map(character => [character.avatar, character]));
        expect(byAvatar.get('UPPER-CARD.PNG')?.name).toBe('Uppercase Card');
        expect(byAvatar.get('folder/Nested.Png')?.name).toBe('Nested Card');

        const getResponse = await post('/api/characters/get', { avatar_url: 'UPPER-CARD.PNG' });
        expect(getResponse.status).toBe(200);
        expect((await getResponse.json()).name).toBe('Uppercase Card');

        const editResponse = await post('/api/characters/edit-attribute', {
            avatar_url: 'UPPER-CARD.PNG',
            ch_name: 'Uppercase Card',
            field: 'name',
            value: 'Uppercase Edited',
        });
        expect(editResponse.status).toBe(200);
        expect(fs.existsSync(upperPath)).toBe(true);
        // The original uppercase-extension file is updated in place; no `UPPER-CARD.PNG.png`
        // or extension-casing duplicate is created.
        const cardFileNames = fs.readdirSync(charactersDir).filter(name => name.toLowerCase().startsWith('upper-card'));
        expect(cardFileNames).toEqual(['UPPER-CARD.PNG']);

        const updatedResponse = await post('/api/characters/get', { avatar_url: 'UPPER-CARD.PNG' });
        expect(updatedResponse.status).toBe(200);
        const updated = await updatedResponse.json();
        expect(updated.name).toBe('Uppercase Edited');
        expect(updated.data.name).toBe('Uppercase Edited');

        // Chats for uppercase-extension cards map to the extensionless chat folder.
        const chatResponse = await post('/api/chats/get', {
            avatar_url: 'UPPER-CARD.PNG',
            file_name: 'test-chat',
        });
        expect(chatResponse.status).toBe(200);
        expect(fs.existsSync(path.join(chatsDir, 'UPPER-CARD'))).toBe(true);
        expect(fs.existsSync(path.join(chatsDir, 'UPPER-CARD.PNG'))).toBe(false);
    });

    test('rejects traversal avatar paths in edit endpoints', async () => {
        const outsidePath = path.join(tmpDir, 'outside.png');
        fs.writeFileSync(outsidePath, 'not a character card');

        const response = await post('/api/characters/edit-attribute', {
            avatar_url: '../outside.png',
            ch_name: 'Outside',
            field: 'name',
            value: 'Pwned',
        });

        expect(response.status).toBe(403);
        expect(fs.readFileSync(outsidePath, 'utf8')).toBe('not a character card');
    });
});
