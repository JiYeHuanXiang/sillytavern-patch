import path from 'node:path';
import sanitize from 'sanitize-filename';

/**
 * Conservative byte budget for a generated chat file name (including extension).
 * Windows limits names to 255 UTF-16 units, while most Linux filesystems limit
 * a single component to 255 UTF-8 bytes. Keeping the generated name below 240
 * bytes leaves room for the extension and the conflict suffix on both.
 */
const MAX_CHAT_FILENAME_BYTES = 240;

/**
 * @typedef {object} NormalizedTargetFolder
 * @property {string} folder Normalized POSIX-style relative folder ('' means the root).
 * @property {string|null} error Validation error, or null when the folder is valid.
 */

/**
 * Normalizes a user supplied target folder for a character move.
 *
 * The result is always a POSIX-style relative path that can be used as the
 * avatar's directory part. An empty string means "characters root".
 *
 * @param {unknown} raw Raw folder value from a request body or CLI argument.
 * @returns {NormalizedTargetFolder} Normalized folder or a validation error.
 */
export function normalizeTargetFolder(raw) {
    if (raw === undefined || raw === null) {
        return { folder: '', error: null };
    }

    if (typeof raw !== 'string') {
        return { folder: '', error: 'Target folder must be a string.' };
    }

    if (raw.includes('\0')) {
        return { folder: '', error: 'Target folder contains a null byte.' };
    }

    // Accept Windows-style separators from users, but store POSIX-style paths.
    let value = raw.trim().replace(/\\/g, '/');

    if (/^[a-zA-Z]:/.test(value)) {
        return { folder: '', error: 'Target folder must be relative to the characters directory.' };
    }

    // UNC paths are absolute; a value consisting only of slashes is just the root.
    if (value.startsWith('//') && value.replace(/^\/+/, '').length > 0) {
        return { folder: '', error: 'Target folder must be relative to the characters directory.' };
    }

    value = value.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');

    if (!value) {
        return { folder: '', error: null };
    }

    const segments = [];
    for (const segment of value.split('/')) {
        if (!segment || segment === '.' || segment === '..') {
            return { folder: '', error: 'Target folder cannot contain empty, "." or ".." segments.' };
        }

        const safe = sanitize(segment).trim();

        if (!safe) {
            return { folder: '', error: `Invalid folder name: "${segment}".` };
        }

        // Leading dots are used by internal directories (e.g. .mimosa), and a
        // name that changes under sanitize would silently point somewhere else.
        if (safe !== segment || safe.startsWith('.')) {
            return { folder: '', error: `Folder name contains unsupported characters: "${segment}".` };
        }

        segments.push(safe);
    }

    return { folder: segments.join('/'), error: null };
}

/**
 * Builds the new avatar id for a character move, keeping the original file name.
 *
 * @param {string} oldAvatar Current avatar id (may contain subfolders).
 * @param {string} folder Normalized target folder ('' means the characters root).
 * @returns {string} New avatar id with forward slashes.
 */
export function buildTargetAvatar(oldAvatar, folder) {
    // Accept Windows-style separators from older clients, but avatars are
    // stored with forward slashes everywhere else.
    const normalizedAvatar = String(oldAvatar).replace(/\\/g, '/');
    const baseName = path.posix.basename(normalizedAvatar);

    return folder ? `${folder}/${baseName}` : baseName;
}

/**
 * Formats a timestamp suitable for a chat file name suffix.
 *
 * @param {Date} [date] Date to format.
 * @returns {string} `YYYY-MM-DD HH-mm-ss` in local time.
 */
export function formatTimestamp(date = new Date()) {
    const pad = value => String(value).padStart(2, '0');

    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

/**
 * Builds a readable, collision-safe suffix name for a chat file that is moved
 * into a folder which already contains a file with the same name.
 *
 * The extension is preserved and the base name is truncated (by code point) so
 * the result stays inside the filename byte budget.
 *
 * @param {string} fileName Original chat file name (e.g. `Alice - 2025-01-01.jsonl`).
 * @param {string} timestamp Timestamp string, usually from {@link formatTimestamp}.
 * @returns {string} Renamed chat file name with the conflict suffix.
 */
export function buildConflictChatName(fileName, timestamp) {
    const inputExtension = path.posix.extname(fileName);
    const extension = inputExtension || '.jsonl';
    const originalBase = (inputExtension ? fileName.slice(0, -inputExtension.length) : fileName) || 'chat';
    const suffix = ` (旧聊天 ${timestamp})`;
    const tail = `${suffix}${extension}`;
    const characters = Array.from(originalBase);

    while (characters.length > 1 && Buffer.byteLength(characters.join('') + tail, 'utf8') > MAX_CHAT_FILENAME_BYTES) {
        characters.pop();
    }

    return `${characters.join('')}${tail}`;
}

/**
 * Appends a numeric suffix until the name is not reported as taken.
 *
 * @param {string} fileName Desired file name.
 * @param {(candidate: string) => boolean} exists Predicate that reports whether a name is taken.
 * @returns {string} Unique file name.
 */
export function makeUniqueName(fileName, exists) {
    if (!exists(fileName)) {
        return fileName;
    }

    const extension = path.posix.extname(fileName);
    const base = extension ? fileName.slice(0, -extension.length) : fileName;

    for (let index = 2; index <= 999; index++) {
        const candidate = `${base} (${index})${extension}`;
        if (!exists(candidate)) {
            return candidate;
        }
    }

    throw new Error(`Could not generate a unique file name for "${fileName}".`);
}

/**
 * Plans how existing chat files should be moved into a target chat directory.
 *
 * Files without a name collision are moved unchanged. Colliding files keep the
 * target file untouched and are renamed with a readable "旧聊天" suffix so both
 * histories can coexist and be told apart in the chat list.
 *
 * @param {string[]} sourceFiles File names in the source chat directory.
 * @param {string[]} targetFiles File names already present in the target chat directory.
 * @param {string} timestamp Timestamp used for conflict names.
 * @returns {{ move: string[], rename: Array<{ from: string, to: string }> }} Planned operations.
 */
export function planChatFileMerge(sourceFiles, targetFiles, timestamp) {
    const taken = new Set(targetFiles);
    const move = [];
    const rename = [];

    for (const file of sourceFiles) {
        if (!taken.has(file)) {
            move.push(file);
            taken.add(file);
            continue;
        }

        const conflictName = makeUniqueName(buildConflictChatName(file, timestamp), candidate => taken.has(candidate));
        rename.push({ from: file, to: conflictName });
        taken.add(conflictName);
    }

    return { move, rename };
}
