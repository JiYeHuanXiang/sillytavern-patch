import { describe, expect, test } from '@jest/globals';
import {
    buildConflictChatName,
    buildTargetAvatar,
    formatTimestamp,
    makeUniqueName,
    normalizeTargetFolder,
    planChatFileMerge,
} from '../src/character-move.js';

describe('normalizeTargetFolder', () => {
    test('treats missing and empty values as the characters root', () => {
        expect(normalizeTargetFolder(undefined)).toEqual({ folder: '', error: null });
        expect(normalizeTargetFolder(null)).toEqual({ folder: '', error: null });
        expect(normalizeTargetFolder('')).toEqual({ folder: '', error: null });
        expect(normalizeTargetFolder('///')).toEqual({ folder: '', error: null });
    });

    test('normalizes separators and surrounding whitespace', () => {
        expect(normalizeTargetFolder('  原创·角色卡/角色卡·A-F  ')).toEqual({ folder: '原创·角色卡/角色卡·A-F', error: null });
        expect(normalizeTargetFolder('a\\b')).toEqual({ folder: 'a/b', error: null });
        expect(normalizeTargetFolder('a//b///c')).toEqual({ folder: 'a/b/c', error: null });
    });

    test('rejects traversal, absolute and drive-letter paths', () => {
        expect(normalizeTargetFolder('..').error).toBeTruthy();
        expect(normalizeTargetFolder('a/../b').error).toBeTruthy();
        expect(normalizeTargetFolder('a/./b').error).toBeTruthy();
        expect(normalizeTargetFolder('C:\\cards').error).toBeTruthy();
        expect(normalizeTargetFolder('//server/share').error).toBeTruthy();
    });

    test('rejects names that sanitize would change or hide', () => {
        expect(normalizeTargetFolder('a:b').error).toBeTruthy();
        expect(normalizeTargetFolder('.mimosa').error).toBeTruthy();
        expect(normalizeTargetFolder('...').error).toBeTruthy();
        expect(normalizeTargetFolder('CON').error).toBeTruthy();
    });
});

describe('buildTargetAvatar', () => {
    test('moves a root card into a folder', () => {
        expect(buildTargetAvatar('Alice.png', '动漫同人')).toBe('动漫同人/Alice.png');
    });

    test('moves a nested card back to the root', () => {
        expect(buildTargetAvatar('动漫同人/Alice.png', '')).toBe('Alice.png');
    });

    test('changes only the directory part of the avatar', () => {
        expect(buildTargetAvatar('A/Bob.png', 'X/Y')).toBe('X/Y/Bob.png');
    });

    test('normalizes Windows separators in the old avatar', () => {
        expect(buildTargetAvatar('A\\Bob.png', 'X')).toBe('X/Bob.png');
    });
});

describe('formatTimestamp', () => {
    test('uses a file-name friendly local timestamp', () => {
        expect(formatTimestamp(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02 03-04-05');
    });
});

describe('buildConflictChatName', () => {
    const timestamp = '2026-12-13 21-00-00';

    test('adds an identifiable suffix before the extension', () => {
        expect(buildConflictChatName('Alice - 2025.jsonl', timestamp))
            .toBe(`Alice - 2025 (旧聊天 ${timestamp}).jsonl`);
    });

    test('adds a jsonl extension when the input has none', () => {
        expect(buildConflictChatName('Alice', timestamp)).toBe(`Alice (旧聊天 ${timestamp}).jsonl`);
    });

    test('keeps very long names inside the byte budget', () => {
        const name = `${'很长的聊天名字'.repeat(40)}.jsonl`;
        const result = buildConflictChatName(name, timestamp);

        expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(240);
        expect(result.endsWith(`(旧聊天 ${timestamp}).jsonl`)).toBe(true);
    });
});

describe('makeUniqueName', () => {
    test('returns the original name when it is free', () => {
        expect(makeUniqueName('a.jsonl', () => false)).toBe('a.jsonl');
    });

    test('appends a counter when the name is taken', () => {
        const taken = new Set(['a.jsonl', 'a (2).jsonl']);
        expect(makeUniqueName('a.jsonl', name => taken.has(name))).toBe('a (3).jsonl');
    });
});

describe('planChatFileMerge', () => {
    const timestamp = '2026-12-13 21-00-00';

    test('moves files without collisions unchanged', () => {
        expect(planChatFileMerge(['a.jsonl', 'b.jsonl'], ['c.jsonl'], timestamp)).toEqual({
            move: ['a.jsonl', 'b.jsonl'],
            rename: [],
        });
    });

    test('renames only the incoming file on collision', () => {
        const plan = planChatFileMerge(['a.jsonl', 'b.jsonl'], ['a.jsonl'], timestamp);

        expect(plan.move).toEqual(['b.jsonl']);
        expect(plan.rename).toEqual([{ from: 'a.jsonl', to: `a (旧聊天 ${timestamp}).jsonl` }]);
    });

    test('keeps renamed files unique when several collide', () => {
        const plan = planChatFileMerge(['a.jsonl', 'b.jsonl'], ['a.jsonl', 'b.jsonl'], timestamp);

        expect(plan.move).toEqual([]);
        expect(plan.rename).toHaveLength(2);
        expect(new Set(plan.rename.map(entry => entry.to)).size).toBe(2);
        for (const entry of plan.rename) {
            expect(entry.to).not.toBe(entry.from);
        }
    });

    test('handles a same-second conflict suffix collision', () => {
        const plan = planChatFileMerge(
            ['a.jsonl'],
            ['a.jsonl', `a (旧聊天 ${timestamp}).jsonl`],
            timestamp,
        );

        expect(plan.rename).toEqual([
            { from: 'a.jsonl', to: `a (旧聊天 ${timestamp}) (2).jsonl` },
        ]);
    });
});
