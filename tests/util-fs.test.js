import { afterEach, beforeEach, describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getImages, findPngFilesRecursive, findPngFilesRecursiveAsync, invalidateDirListCache } from '../src/util';
import { MEDIA_REQUEST_TYPE } from '../src/constants';

describe('getImages', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-getimages-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function writeFile(name, mtimeMs = null) {
        if (typeof name !== 'string' || name.length === 0 || name.includes('/') || name.includes('\\') || name.includes('..')) {
            throw new Error('writeFile: fixture name must be a plain file name');
        }
        const filePath = path.join(tmpDir, path.basename(name));
        fs.writeFileSync(filePath, '');
        if (mtimeMs !== null) {
            const secs = mtimeMs / 1000;
            fs.utimesSync(filePath, secs, secs);
        }
    }

    test('sorts by name with natural collation', () => {
        writeFile('b.png');
        writeFile('a.png');
        writeFile('c.png');
        expect(getImages(tmpDir, 'name')).toEqual(['a.png', 'b.png', 'c.png']);
    });

    test('sorts by date oldest-first using file mtime', () => {
        writeFile('newest.png', 3_000_000);
        writeFile('oldest.png', 1_000_000);
        writeFile('middle.png', 2_000_000);
        expect(getImages(tmpDir, 'date')).toEqual(['oldest.png', 'middle.png', 'newest.png']);
    });

    test('reads each file mtime only once when sorting by date', () => {
        for (let i = 0; i < 8; i++) {
            writeFile(`img${i}.png`, (8 - i) * 1_000_000);
        }
        const spy = jest.spyOn(fs, 'statSync');
        try {
            const result = getImages(tmpDir, 'date');
            expect(result).toEqual(['img7.png', 'img6.png', 'img5.png', 'img4.png', 'img3.png', 'img2.png', 'img1.png', 'img0.png']);
            expect(spy).toHaveBeenCalledTimes(8);
        } finally {
            spy.mockRestore();
        }
    });

    test('falls back to mtime 0 if a file disappears between readdir and stat', () => {
        writeFile('survivor.png', 2_000_000);
        writeFile('ghost.png', 1_000_000);
        const realStat = fs.statSync;
        const spy = jest.spyOn(fs, 'statSync').mockImplementation((p, ...rest) => {
            if (typeof p === 'string' && p.endsWith('ghost.png')) {
                const err = new Error('ENOENT');
                err.code = 'ENOENT';
                throw err;
            }
            return realStat(p, ...rest);
        });
        try {
            expect(getImages(tmpDir, 'date')).toEqual(['ghost.png', 'survivor.png']);
        } finally {
            spy.mockRestore();
        }
    });

    test('propagates non-ENOENT stat errors (e.g. EACCES) instead of masking them', () => {
        writeFile('readable.png', 1_000_000);
        writeFile('forbidden.png', 2_000_000);
        const realStat = fs.statSync;
        const spy = jest.spyOn(fs, 'statSync').mockImplementation((p, ...rest) => {
            if (typeof p === 'string' && p.endsWith('forbidden.png')) {
                const err = new Error('EACCES');
                err.code = 'EACCES';
                throw err;
            }
            return realStat(p, ...rest);
        });
        try {
            expect(() => getImages(tmpDir, 'date')).toThrow(/EACCES/);
        } finally {
            spy.mockRestore();
        }
    });

    test('filters to image types by default', () => {
        writeFile('keep.png');
        writeFile('keep.jpg');
        writeFile('drop.mp4');
        writeFile('drop.mp3');
        writeFile('drop.txt');
        writeFile('no-extension');
        expect(getImages(tmpDir, 'name')).toEqual(['keep.jpg', 'keep.png']);
    });

    test('filters to video types when requested', () => {
        writeFile('drop.png');
        writeFile('keep.mp4');
        writeFile('keep.webm');
        expect(getImages(tmpDir, 'name', MEDIA_REQUEST_TYPE.VIDEO)).toEqual(['keep.mp4', 'keep.webm']);
    });

    test('filters to audio types when requested', () => {
        writeFile('drop.png');
        writeFile('keep.mp3');
        writeFile('keep.wav');
        expect(getImages(tmpDir, 'name', MEDIA_REQUEST_TYPE.AUDIO)).toEqual(['keep.mp3', 'keep.wav']);
    });

    test('accepts combined media-type bitmask', () => {
        writeFile('img.png');
        writeFile('clip.mp4');
        writeFile('song.mp3');
        const result = getImages(tmpDir, 'name', MEDIA_REQUEST_TYPE.IMAGE | MEDIA_REQUEST_TYPE.AUDIO);
        expect(result).toEqual(['img.png', 'song.mp3']);
    });

    test('skips subdirectories', () => {
        writeFile('real.png');
        fs.mkdirSync(path.join(tmpDir, 'sub.png'));
        expect(getImages(tmpDir, 'name')).toEqual(['real.png']);
    });

    test('returns empty array for an empty directory', () => {
        expect(getImages(tmpDir, 'name')).toEqual([]);
        expect(getImages(tmpDir, 'date')).toEqual([]);
    });
});

describe('dirListCache freshness (subdirectory changes)', () => {
    let tmpRoot;

    beforeEach(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-dirlist-cache-'));
    });

    afterEach(() => {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        // Drop any cache entries left over from this test so the next run starts clean.
        invalidateDirListCache(tmpRoot);
    });

    test('adding a PNG inside a subdirectory is visible without manual invalidation', async () => {
        const sub = path.join(tmpRoot, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(tmpRoot, 'top.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        fs.writeFileSync(path.join(sub, 'nested.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        // Prime the cache for the full tree.
        let files = await findPngFilesRecursiveAsync(tmpRoot);
        expect(files.length).toBe(2);

        // Add a second PNG inside the subdirectory. The parent dir's mtime does
        // NOT change on most filesystems; the subdirectory's own mtime does, so
        // the next scan must pick up the new file even without invalidation.
        fs.writeFileSync(path.join(sub, 'nested2.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        files = await findPngFilesRecursiveAsync(tmpRoot);
        expect(files.length).toBe(3);
        expect(files.map(f => path.basename(f)).sort()).toEqual(['nested.png', 'nested2.png', 'top.png']);

        // Explicit invalidation remains a safe no-op that still returns the fresh list.
        invalidateDirListCache(tmpRoot);
        const after = await findPngFilesRecursiveAsync(tmpRoot);
        expect(after.length).toBe(3);
    });

    test('removing a PNG inside a subdirectory is visible without manual invalidation', async () => {
        const sub = path.join(tmpRoot, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        fs.writeFileSync(path.join(sub, 'b.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        expect((await findPngFilesRecursiveAsync(tmpRoot)).length).toBe(2);
        fs.unlinkSync(path.join(sub, 'a.png'));

        const files = await findPngFilesRecursiveAsync(tmpRoot);
        expect(files.map(f => path.basename(f))).toEqual(['b.png']);
    });

    test('invalidation is a no-op for an unrelated directory', async () => {
        fs.writeFileSync(path.join(tmpRoot, 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        const before = await findPngFilesRecursiveAsync(tmpRoot);
        expect(before).toEqual(['a.png']);
        invalidateDirListCache(path.join(os.tmpdir(), 'some-other-unrelated-dir'));
        const after = await findPngFilesRecursiveAsync(tmpRoot);
        expect(after).toEqual(['a.png']);
    });

    test('discovers PNG files with uppercase extensions in root and subfolders', async () => {
        const sub = path.join(tmpRoot, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(tmpRoot, 'top.PNG'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        fs.writeFileSync(path.join(tmpRoot, 'lower.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        fs.writeFileSync(path.join(sub, 'nested.Png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        const expected = ['lower.png', 'sub/nested.Png', 'top.PNG'];
        expect(findPngFilesRecursive(tmpRoot).sort()).toEqual(expected);
        expect((await findPngFilesRecursiveAsync(tmpRoot)).sort()).toEqual(expected);

        // A newly dropped uppercase-extension card must be picked up on the next scan.
        fs.writeFileSync(path.join(sub, 'added.PNG'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        expect((await findPngFilesRecursiveAsync(tmpRoot)).sort()).toEqual([...expected, 'sub/added.PNG'].sort());
    });

    test('discovers JSON character card files alongside PNGs in root and subfolders', async () => {
        const sub = path.join(tmpRoot, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(tmpRoot, 'card.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        fs.writeFileSync(path.join(tmpRoot, 'card.json'), '{}');
        fs.writeFileSync(path.join(sub, 'nested.JSON'), '{}');

        const expected = ['card.json', 'card.png', 'sub/nested.JSON'];
        expect(findPngFilesRecursive(tmpRoot).sort()).toEqual(expected);
        expect((await findPngFilesRecursiveAsync(tmpRoot)).sort()).toEqual(expected);

        fs.writeFileSync(path.join(sub, 'added.json'), '{}');
        expect((await findPngFilesRecursiveAsync(tmpRoot)).sort()).toEqual([...expected, 'sub/added.json'].sort());
    });
});
