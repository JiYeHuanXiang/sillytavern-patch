import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import extract from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';
import encode from '../src/png/encode.js';
import { read } from '../src/character-card-parser.js';
import { setConfigFilePath } from '../src/util.js';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-character-merge-'));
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
    fs.mkdirSync(charactersDir, { recursive: true });
});

/**
 * Writes a PNG containing only a V2 (chara) metadata chunk, like cards that
 * predate the ccv3 chunk and therefore go through V2 validation on merge.
 * @param {string} fileName Avatar file name
 * @param {object} card Character card JSON
 */
function writeV2Card(fileName, card) {
    const base = fs.readFileSync(new URL('../public/img/ai4.png', import.meta.url));
    const chunks = extract(new Uint8Array(base)).filter(chunk => {
        if (chunk.name !== 'tEXt') return true;
        const keyword = PNGtext.decode(chunk.data)?.keyword?.toLowerCase();
        return keyword !== 'chara' && keyword !== 'ccv3';
    });
    const data = Buffer.from(JSON.stringify(card), 'utf8').toString('base64');
    chunks.splice(-1, 0, PNGtext.encode('chara', data));
    fs.writeFileSync(path.join(charactersDir, fileName), Buffer.from(encode(chunks)));
}

/**
 * @returns {object} Minimal V2 card whose top-level V1 fields are incomplete,
 * forcing the validator down the V2 path. character_book intentionally lacks
 * the spec-required extensions object.
 */
function createCardWithoutBookExtensions() {
    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name: 'Test Character',
        data: {
            name: 'Test Character',
            description: '',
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
            character_book: { entries: [] },
        },
    };
}

async function mergeAttributes(body) {
    return fetch(`${baseUrl}/api/characters/merge-attributes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('POST /api/characters/merge-attributes', () => {
    test('normalizes a character_book without extensions before validation', async () => {
        const card = createCardWithoutBookExtensions();
        writeV2Card('book.png', card);

        const response = await mergeAttributes({
            avatar: 'book.png',
            name: card.name,
            data: { extensions: { fav: true } },
            fav: true,
        });

        expect(response.status).toBe(200);

        const saved = JSON.parse(read(fs.readFileSync(path.join(charactersDir, 'book.png')), 'png'));
        expect(saved.fav).toBe(true);
        expect(saved.data.extensions.fav).toBe(true);
        expect(saved.data.character_book.extensions).toEqual({});
    });

    test('normalizes comma-separated string tags before validation', async () => {
        const card = createCardWithoutBookExtensions();
        card.data.tags = '女性支配，调教, 羞辱';
        writeV2Card('tags.png', card);

        const response = await mergeAttributes({
            avatar: 'tags.png',
            name: card.name,
            data: { extensions: { fav: true } },
            fav: true,
        });

        expect(response.status).toBe(200);

        const saved = JSON.parse(read(fs.readFileSync(path.join(charactersDir, 'tags.png')), 'png'));
        expect(saved.data.tags).toEqual(['女性支配', '调教', '羞辱']);
    });

    test('still rejects a merge that leaves the card invalid', async () => {
        const card = createCardWithoutBookExtensions();
        card.data.character_book = { entries: 'not-an-array' };
        writeV2Card('invalid.png', card);

        const response = await mergeAttributes({
            avatar: 'invalid.png',
            name: card.name,
            data: { extensions: { fav: true } },
            fav: true,
        });

        expect(response.status).toBe(400);
    });
});
