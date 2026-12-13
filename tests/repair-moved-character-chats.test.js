import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { write as writeCardMetadata } from '../src/character-card-parser.js';
import { analyzeData, applyPlan, rollbackJournal } from '../scripts/repair-moved-character-chats.mjs';

const DEFAULT_AVATAR = fs.readFileSync(new URL('../public/img/ai4.png', import.meta.url));
const TIMESTAMP = '2026-12-13 21-00-00';

let dataDir;

beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-repair-chats-'));
    fs.mkdirSync(path.join(dataDir, 'characters'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'chats'), { recursive: true });
});

afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
});

function resolveWithin(root, relativePath) {
    const base = path.resolve(root);
    const target = path.resolve(base, relativePath);

    if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
        throw new Error(`Path escapes ${base}: ${relativePath}`);
    }

    return target;
}

function addCard(relativePath, name) {
    const filePath = resolveWithin(path.join(dataDir, 'characters'), relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, writeCardMetadata(DEFAULT_AVATAR, JSON.stringify({
        name,
        description: '',
        personality: '',
        scenario: '',
        first_mes: 'Hello',
        mes_example: '',
    })));
}

function addPlainPng(relativePath) {
    const filePath = resolveWithin(path.join(dataDir, 'characters'), relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, DEFAULT_AVATAR);
}

function addChat(directory, fileName, content) {
    const filePath = resolveWithin(path.join(dataDir, 'chats'), path.join(directory, fileName));
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
}

function readChat(filePath) {
    return fs.readFileSync(resolveWithin(path.join(dataDir, 'chats'), filePath), 'utf8');
}

describe('analyzeData', () => {
    test('maps a root chat directory to a card that was moved into a subfolder', () => {
        addCard('动漫同人/Alice.png', 'Alice');
        addChat('Alice', 'a.jsonl', 'old');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });

        expect(analysis.stats.exact).toBe(0);
        expect(analysis.stats.orphan).toBe(1);
        expect(analysis.stats.mapped).toBe(1);
        expect(analysis.stats.files).toBe(1);
        expect(analysis.mappings[0].oldDir).toBe('Alice');
        expect(analysis.mappings[0].targetDir).toBe('动漫同人/Alice');
    });

    test('maps a nested chat directory back to the root', () => {
        addCard('Bob.png', 'Bob');
        addChat('A/Bob', 'b.jsonl', 'old');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });

        expect(analysis.mappings[0].oldDir).toBe('A/Bob');
        expect(analysis.mappings[0].targetDir).toBe('Bob');
    });

    test('handles multi-level target folders', () => {
        addCard('A/B/Carol.png', 'Carol');
        addChat('A/Carol', 'c.jsonl', 'old');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });

        expect(analysis.mappings[0].targetDir).toBe('A/B/Carol');
    });

    test('does not touch chat directories that already match a card path', () => {
        addCard('Alice.png', 'Alice');
        addChat('Alice', 'a.jsonl', 'old');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });

        expect(analysis.stats.exact).toBe(1);
        expect(analysis.stats.orphan).toBe(0);
        expect(analysis.stats.mapped).toBe(0);
    });

    test('reports ambiguous basenames instead of guessing', () => {
        addCard('A/X.png', 'X');
        addCard('B/X.png', 'X');
        addChat('X', 'x.jsonl', 'old');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });

        expect(analysis.stats.ambiguous).toBe(1);
        expect(analysis.stats.mapped).toBe(0);
        expect(analysis.ambiguous[0].candidates).toHaveLength(2);
    });

    test('reports unmatched chat directories', () => {
        addChat('Ghost', 'g.jsonl', 'old');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });

        expect(analysis.stats.unmatched).toBe(1);
        expect(analysis.stats.mapped).toBe(0);
    });

    test('ignores sprite-like PNGs that are not character cards', () => {
        addPlainPng('A/joy.png');
        addChat('joy', 'j.jsonl', 'old');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });

        expect(analysis.stats.unmatched).toBe(1);
        expect(analysis.stats.mapped).toBe(0);
    });
});

describe('applyPlan / rollbackJournal', () => {
    test('moves chats with the card and restores them on rollback', async () => {
        addCard('动漫同人/Alice.png', 'Alice');
        addChat('Alice', 'a.jsonl', 'hello');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });
        const backupRoot = path.join(dataDir, 'backup');
        const journalPath = path.join(backupRoot, 'journal.json');

        const result = await applyPlan(analysis, {
            backupRoot,
            journalPath,
            confirm: async () => true,
        });

        expect(result.applied).toBe(1);
        expect(readChat('动漫同人/Alice/a.jsonl')).toBe('hello');
        expect(fs.existsSync(path.join(dataDir, 'chats', 'Alice'))).toBe(false);
        expect(fs.existsSync(path.join(backupRoot, 'chats', 'Alice', 'a.jsonl'))).toBe(true);

        const rolledBack = rollbackJournal(journalPath);

        expect(rolledBack.restored).toBe(1);
        expect(readChat('Alice/a.jsonl')).toBe('hello');
        expect(fs.existsSync(path.join(dataDir, 'chats', '动漫同人', 'Alice', 'a.jsonl'))).toBe(false);
    });

    test('keeps both files when the target already has a same-named chat', async () => {
        addCard('A/Dave.png', 'Dave');
        addChat('Dave', 'd.jsonl', 'old history');
        addChat('A/Dave', 'd.jsonl', 'new history');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });

        expect(analysis.stats.conflicts).toBe(1);
        expect(analysis.mappings[0].conflicts[0].to).toBe(`d (旧聊天 ${TIMESTAMP}).jsonl`);

        await applyPlan(analysis, {
            backupRoot: path.join(dataDir, 'backup'),
            journalPath: path.join(dataDir, 'backup', 'journal.json'),
            confirm: async () => true,
        });

        expect(readChat('A/Dave/d.jsonl')).toBe('new history');
        expect(readChat(`A/Dave/d (旧聊天 ${TIMESTAMP}).jsonl`)).toBe('old history');
        expect(fs.existsSync(path.join(dataDir, 'chats', 'Dave'))).toBe(false);
    });

    test('rolls a conflict rename back to the original file name', async () => {
        addCard('A/Dave.png', 'Dave');
        addChat('Dave', 'd.jsonl', 'old history');
        addChat('A/Dave', 'd.jsonl', 'new history');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });
        const journalPath = path.join(dataDir, 'backup', 'journal.json');

        await applyPlan(analysis, {
            backupRoot: path.join(dataDir, 'backup'),
            journalPath,
            confirm: async () => true,
        });

        rollbackJournal(journalPath);

        expect(readChat('Dave/d.jsonl')).toBe('old history');
        expect(readChat('A/Dave/d.jsonl')).toBe('new history');
        expect(fs.existsSync(path.join(dataDir, 'chats', 'A', 'Dave', `d (旧聊天 ${TIMESTAMP}).jsonl`))).toBe(false);
    });

    test('can be re-run after a partial apply', async () => {
        addCard('A/Alice.png', 'Alice');
        addChat('Alice', 'a.jsonl', 'a');
        addChat('Alice', 'b.jsonl', 'b');

        // Simulate an interrupted first run: one file is already at the target.
        const targetDir = resolveWithin(path.join(dataDir, 'chats'), 'A/Alice');
        fs.mkdirSync(targetDir, { recursive: true });
        fs.renameSync(
            resolveWithin(path.join(dataDir, 'chats'), 'Alice/a.jsonl'),
            resolveWithin(path.join(dataDir, 'chats'), 'A/Alice/a.jsonl'),
        );

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });
        expect(analysis.mappings[0].ops).toHaveLength(1);

        const result = await applyPlan(analysis, {
            backupRoot: path.join(dataDir, 'backup'),
            journalPath: path.join(dataDir, 'backup', 'journal.json'),
            confirm: async () => true,
        });

        expect(result.applied).toBe(1);
        expect(readChat('A/Alice/a.jsonl')).toBe('a');
        expect(readChat('A/Alice/b.jsonl')).toBe('b');
        expect(fs.existsSync(path.join(dataDir, 'chats', 'Alice'))).toBe(false);
    });

    test('does nothing when the user cancels', async () => {
        addCard('动漫同人/Alice.png', 'Alice');
        addChat('Alice', 'a.jsonl', 'hello');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });
        const result = await applyPlan(analysis, { confirm: async () => false });

        expect(result.cancelled).toBe(true);
        expect(readChat('Alice/a.jsonl')).toBe('hello');
    });

    test('keeps files from multiple source directories mapping to the same card', async () => {
        addCard('A/Twin.png', 'Twin');
        addChat('Twin', 'same.jsonl', 'root');
        addChat('Old/Twin', 'same.jsonl', 'nested');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });
        expect(analysis.stats.mapped).toBe(2);
        expect(analysis.stats.conflicts).toBe(1);

        await applyPlan(analysis, {
            backupRoot: path.join(dataDir, 'backup'),
            journalPath: path.join(dataDir, 'backup', 'journal.json'),
            confirm: async () => true,
        });

        const files = fs.readdirSync(resolveWithin(path.join(dataDir, 'chats'), 'A/Twin'))
            .filter(file => file.endsWith('.jsonl'));
        const contents = files
            .map(file => fs.readFileSync(resolveWithin(path.join(dataDir, 'chats'), `A/Twin/${file}`), 'utf8'))
            .sort();

        expect(contents).toEqual(['nested', 'root']);
    });

    test('renames incoming files if the target appears after analysis', async () => {
        addCard('A/Late.png', 'Late');
        addChat('Late', 'x.jsonl', 'old');

        const analysis = analyzeData(dataDir, { timestamp: TIMESTAMP });

        // Simulate a file appearing at the target between preview and apply.
        addChat('A/Late', 'x.jsonl', 'new');

        await applyPlan(analysis, {
            backupRoot: path.join(dataDir, 'backup'),
            journalPath: path.join(dataDir, 'backup', 'journal.json'),
            confirm: async () => true,
        });

        const files = fs.readdirSync(resolveWithin(path.join(dataDir, 'chats'), 'A/Late'))
            .filter(file => file.endsWith('.jsonl'));
        const contents = files
            .map(file => fs.readFileSync(resolveWithin(path.join(dataDir, 'chats'), `A/Late/${file}`), 'utf8'))
            .sort();

        expect(contents).toEqual(['new', 'old']);
    });
});
