import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { promises as fsPromises } from 'node:fs';
import { Buffer } from 'node:buffer';

import express from 'express';
import sanitize from 'sanitize-filename';
import writeFileAtomic from 'write-file-atomic';
import yaml from 'yaml';
import _ from 'lodash';
import mime from 'mime-types';
import { Jimp, JimpMime } from '../jimp.js';
import storage from 'node-persist';
import archiver from 'archiver';

import { AVATAR_WIDTH, AVATAR_HEIGHT, DEFAULT_AVATAR_PATH } from '../constants.js';
import { serverDirectory } from '../server-directory.js';
import { default as validateAvatarUrlMiddleware, getFileNameValidationFunction, forbiddenRegExp, isPathSafe } from '../middleware/validateFileName.js';
import { deepMerge, humanizedDateTime, tryParse, MemoryLimitedMap, getConfigValue, mutateJsonString, clientRelativePath, getUniqueName, getArrayBufferSlice, sanitizeSafeCharacterReplacements, findPngFilesRecursiveAsync, invalidateDirListCache } from '../util.js';
import { TavernCardValidator } from '../validator/TavernCardValidator.js';
import { parse, read, write, writeInPlace } from '../character-card-parser.js';
import { readWorldInfoFile } from './worldinfo.js';
import { invalidateThumbnail } from './thumbnails.js';
import { importRisuSprites } from './sprites.js';
import { getUserDirectories } from '../users.js';
import { getChatInfo } from './chats.js';
import { ByafParser } from '../byaf.js';
import { CharXParser, persistCharXAssets } from '../charx.js';
import { characterIndex } from './character-index.js';
import { buildTargetAvatar, formatTimestamp, normalizeTargetFolder, planChatFileMerge } from '../character-move.js';
import cacheBuster from '../middleware/cacheBuster.js';

const DEFAULT_AVATAR_FILE = path.join(serverDirectory, DEFAULT_AVATAR_PATH);

// With 100 MB limit it would take roughly 3000 characters to reach this limit
const memoryCacheCapacity = getConfigValue('performance.memoryCacheCapacity', '100mb');
const memoryCache = new MemoryLimitedMap(memoryCacheCapacity);
// Some Android devices require tighter memory management
const isAndroid = process.platform === 'android';
// Shallow character list mode: 'true', 'false', or 'auto'. 'auto' switches to the shallow list
// only when the card count exceeds performance.lazyLoadCharactersThreshold.
const lazyLoadMode = String(getConfigValue('performance.lazyLoadCharacters', true)).toLowerCase();
const lazyLoadThreshold = getConfigValue('performance.lazyLoadCharactersThreshold', 3000, 'number');

/** Whether the shallow list should be served for a library with the given card count. */
const shouldUseShallowCharacters = (cardCount) => {
    if (lazyLoadMode === 'auto') {
        return cardCount > lazyLoadThreshold;
    }
    return lazyLoadMode !== 'false';
};

/** Whether the on-disk shallow index can hold entries (i.e. mode is not 'false'). */
const isShallowIndexActive = () => lazyLoadMode !== 'false';
const useDiskCache = !!getConfigValue('performance.useDiskCache', true, 'boolean');

// Concurrency for the character-list stat scan. Android/Termux defaults to a small value to avoid
// stressing slow FUSE/sdcardfs I/O; desktop defaults higher. On low-CPU machines (≤ 4 cores),
// a lower default reduces context-switch overhead. Set to 1 to force serial (still async,
// so it won't block the event loop, only slower). 0 is treated as serial too.
const cpuCount = os.cpus().length;
const defaultConcurrency = isAndroid ? 8 : (cpuCount <= 4 ? 8 : 32);
const characterListConcurrency = getConfigValue('performance.characterListConcurrency', defaultConcurrency, 'number');

/**
 * Runs an async mapper over `items` with at most `limit` in-flight calls. Preserves input order in
 * the output array. `limit <= 1` runs serially (await one by one), which still yields to the event
 * loop between iterations — unlike a plain `for` of sync calls.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit Max in-flight calls
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<(R)[]>}
 */
async function mapWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    if (!limit || limit <= 1) {
        for (let i = 0; i < items.length; i++) {
            results[i] = await fn(items[i], i);
        }
        return results;
    }
    let cursor = 0;
    async function worker() {
        while (cursor < items.length) {
            const i = cursor++;
            results[i] = await fn(items[i], i);
        }
    }
    const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
    await Promise.all(workers);
    return results;
}

class DiskCache {
    /**
     * @type {string}
     * @readonly
     */
    static DIRECTORY = 'characters';

    /**
     * @type {number}
     * @readonly
     */
    static SYNC_INTERVAL = 5 * 60 * 1000;

    /** @type {import('node-persist').LocalStorage} */
    #instance;

    /** @type {NodeJS.Timeout} */
    #syncInterval;

    /**
     * Queue of user handles to sync.
     * @type {Set<string>}
     * @readonly
     */
    syncQueue = new Set();

    /**
     * Path to the cache directory.
     * @returns {string}
     */
    get cachePath() {
        return path.join(globalThis.DATA_ROOT, '_cache', DiskCache.DIRECTORY);
    }

    /**
     * Returns the list of hashed keys in the cache.
     * @returns {string[]}
     */
    get hashedKeys() {
        return fs.readdirSync(this.cachePath);
    }

    /**
     * Processes the synchronization queue.
     * @returns {Promise<void>}
     */
    async #syncCacheEntries() {
        try {
            if (!useDiskCache || this.syncQueue.size === 0) {
                return;
            }

            const directories = [...this.syncQueue].map(entry => getUserDirectories(entry));
            this.syncQueue.clear();

            await this.verify(directories);
        } catch (error) {
            console.error('Error while synchronizing cache entries:', error);
        }
    }

    /**
     * Gets the disk cache instance.
     * @returns {Promise<import('node-persist').LocalStorage>}
     */
    async instance() {
        if (this.#instance) {
            return this.#instance;
        }

        this.#instance = storage.create({
            dir: this.cachePath,
            ttl: false,
            forgiveParseErrors: true,
            expiredInterval: 0,
            // @ts-ignore
            maxFileDescriptors: 100,
        });
        await this.#instance.init();
        this.#syncInterval = setInterval(this.#syncCacheEntries.bind(this), DiskCache.SYNC_INTERVAL);
        return this.#instance;
    }

    /**
     * Verifies disk cache size and prunes it if necessary.
     * @param {import('../users.js').UserDirectoryList[]} directoriesList List of user directories
     * @returns {Promise<void>}
     */
    async verify(directoriesList) {
        try {
            if (!useDiskCache) {
                return;
            }

            const cache = await this.instance();
            const validKeys = new Set();
            for (const dir of directoriesList) {
                // Use the async version to avoid blocking the event loop on
                // large character directories (thousands of PNGs in deep trees).
                const files = await findPngFilesRecursiveAsync(dir.characters);
                for (const file of files) {
                    const filePath = path.join(dir.characters, file);
                    const cacheKey = getCacheKey(filePath);
                    validKeys.add(path.parse(cache.getDatumPath(cacheKey)).base);
                }
            }
            for (const key of this.hashedKeys) {
                if (!validKeys.has(key)) {
                    await cache.removeItem(key);
                }
            }
        } catch (error) {
            console.error('Error while verifying disk cache:', error);
        }
    }

    dispose() {
        if (this.#syncInterval) {
            clearInterval(this.#syncInterval);
        }
    }
}

export const diskCache = new DiskCache();

/**
 * Gets the cache key for the specified image file.
 * @param {string} inputFile - Path to the image file
 * @param {fs.Stats} [stat] - Precomputed fs.Stats to avoid a redundant stat call
 * @returns {string} - Cache key
 */
function getCacheKey(inputFile, stat) {
    const s = stat ?? (fs.existsSync(inputFile) ? fs.statSync(inputFile) : null);
    if (s) {
        return `${inputFile}-${s.mtimeMs}`;
    }

    return inputFile;
}

/**
 * Whether a character card file path uses the JSON container format.
 * @param {string} filePath File path or name
 * @returns {boolean}
 */
function isJsonCharacterFile(filePath) {
    return path.extname(String(filePath)).toLowerCase() === '.json';
}

/**
 * Reads the character card from the specified card file.
 * @param {string} inputFile - Path to the character card file (PNG or JSON)
 * @param {string} [inputFormat='png'] - Format hint; '.json' paths are auto-detected
 * @param {fs.Stats} [stat] - Precomputed fs.Stats, to skip the stat inside getCacheKey
 * @returns {Promise<string | undefined>} - Character card data
 */
async function readCharacterData(inputFile, inputFormat = 'png', stat) {
    const cacheKey = getCacheKey(inputFile, stat);
    if (memoryCache.has(cacheKey)) {
        return memoryCache.get(cacheKey);
    }
    if (useDiskCache) {
        try {
            const cache = await diskCache.instance();
            const cachedData = await cache.getItem(cacheKey);
            if (cachedData) {
                return cachedData;
            }
        } catch (error) {
            console.warn('Error while reading from disk cache:', error);
        }
    }

    const format = typeof inputFile === 'string' && isJsonCharacterFile(inputFile) ? 'json' : inputFormat;
    const result = await parse(inputFile, format);
    !isAndroid && memoryCache.set(cacheKey, result);
    if (useDiskCache) {
        try {
            const cache = await diskCache.instance();
            await cache.setItem(cacheKey, result);
        } catch (error) {
            console.warn('Error while writing to disk cache:', error);
        }
    }
    return result;
}

/**
 * Writes the character card to the specified image file.
 * @param {string|Buffer} inputFile - Path to the image file or image buffer
 * @param {string} data - Character card data
 * @param {string} outputFile - Target character card file name (with or without a .png/.json extension)
 * @param {import('express').Request} request - Express request obejct
 * @param {Crop|undefined} crop - Crop parameters
 * @returns {Promise<boolean>} - True if the operation was successful
 */
async function writeCharacterData(inputFile, data, outputFile, request, crop = undefined) {
    try {
        // Reset the cache
        for (const key of memoryCache.keys()) {
            if (Buffer.isBuffer(inputFile)) {
                break;
            }
            if (key.startsWith(inputFile)) {
                memoryCache.delete(key);
                break;
            }
        }
        if (useDiskCache && !Buffer.isBuffer(inputFile)) {
            diskCache.syncQueue.add(request.user.profile.handle);
        }

        const outputFileName = /\.(png|json)$/i.test(outputFile) ? outputFile : `${outputFile}.png`;
        const outputImagePath = path.join(request.user.directories.characters, outputFileName);

        if (isJsonCharacterFile(outputFileName)) {
            // JSON character cards are plain JSON files; write the card data directly.
            await writeFileAtomic(outputImagePath, Buffer.from(data, 'utf8'));
        } else {
            let inputImage;

            // Fast path: when no crop/resize is needed, skip the expensive Jimp decode+reencode
            // and read the raw PNG buffer directly. This avoids the CPU-heavy WASM PNG codec for
            // pure-text edits (edit-attribute, fav toggle, merge, rename, etc.).
            const needsImageProcessing = crop !== undefined || Buffer.isBuffer(inputFile);

            if (!needsImageProcessing && typeof inputFile === 'string') {
                try {
                    inputImage = await fsPromises.readFile(inputFile);
                } catch (readErr) {
                    console.warn(`Failed to read image: ${inputFile}. Using a fallback image.`, readErr);
                    inputImage = await fsPromises.readFile(DEFAULT_AVATAR_PATH);
                }
            } else {
                /**
                 * Read the image, resize, and save it as a PNG into the buffer.
                 * @returns {Promise<Buffer>} Image buffer
                 */
                async function getInputImage() {
                    try {
                        if (Buffer.isBuffer(inputFile)) {
                            return await parseImageBuffer(inputFile, crop);
                        }

                        return await tryReadImage(inputFile, crop);
                    } catch (error) {
                        const message = Buffer.isBuffer(inputFile) ? 'Failed to read image buffer.' : `Failed to read image: ${inputFile}.`;
                        console.warn(message, 'Using a fallback image.', error);
                        return await fs.promises.readFile(DEFAULT_AVATAR_PATH);
                    }
                }

                inputImage = await getInputImage();
            }

            // Get the chunks — use writeInPlace for fast chunk-level replacement
            // (skips copying all IDAT data), fall back to write() internally on
            // unexpected buffer structure.
            const outputImage = writeInPlace(inputImage, data);
            await writeFileAtomic(outputImagePath, outputImage);
        }

        // Drop the cached directory listing so a subsequent /api/characters/all
        // scan reflects this write. Subdirectory writes don't bump the parent
        // dir mtime, so without this the cache would serve stale results.
        invalidateDirListCache(request.user.directories.characters);

        // Invalidate the character index entry for the written file. The next list load will see a
        // changed (mtimeMs/size) fingerprint and re-parse; we just mark dirty so the on-disk index
        // eventually reflects the new fingerprint (a stale fingerprint left behind would be cleared
        // by prune() on the next /all, but marking avoids an extra prune cycle).
        if (isShallowIndexActive()) {
            const relPath = outputFileName.replace(/\\/g, '/');
            characterIndex.delete(request.user.profile.handle, relPath);
            // markDirty already called by delete(); debounced async flush will persist.
        }
        return true;
    } catch (err) {
        console.error(err);
        return false;
    }
}

/**
 * @typedef {Object} Crop
 * @property {number} x X-coordinate
 * @property {number} y Y-coordinate
 * @property {number} width Width
 * @property {number} height Height
 * @property {boolean} want_resize Resize the image to the standard avatar size
 */

/**
 * Applies avatar crop and resize operations to an image.
 * I couldn't fix the type issue, so the first argument has {any} type.
 * @param {object} jimp Jimp image instance
 * @param {Crop|undefined} [crop] Crop parameters
 * @returns {Promise<Buffer>} Processed image buffer
 */
export async function applyAvatarCropResize(jimp, crop) {
    if (!(jimp instanceof Jimp)) {
        throw new TypeError('Expected a Jimp instance');
    }

    const image = /** @type {InstanceType<typeof Jimp>} */ (jimp);
    let finalWidth = image.bitmap.width, finalHeight = image.bitmap.height;

    // Apply crop if defined
    if (typeof crop == 'object' && [crop.x, crop.y, crop.width, crop.height].every(x => typeof x === 'number')) {
        image.crop({ x: crop.x, y: crop.y, w: crop.width, h: crop.height });
        // Apply standard resize if requested
        if (crop.want_resize) {
            finalWidth = AVATAR_WIDTH;
            finalHeight = AVATAR_HEIGHT;
        } else {
            finalWidth = crop.width;
            finalHeight = crop.height;
        }
    }

    image.cover({ w: finalWidth, h: finalHeight });
    return await image.getBuffer(JimpMime.png);
}

/**
 * Parses an image buffer and applies crop if defined.
 * @param {Buffer} buffer Buffer of the image
 * @param {Crop|undefined} [crop] Crop parameters
 * @returns {Promise<Buffer>} Image buffer
 */
async function parseImageBuffer(buffer, crop) {
    const image = await Jimp.fromBuffer(buffer);
    return await applyAvatarCropResize(image, crop);
}

/**
 * Reads an image file and applies crop if defined.
 * @param {string} imgPath Path to the image file
 * @param {Crop|undefined} crop Crop parameters
 * @returns {Promise<Buffer>} Image buffer
 */
async function tryReadImage(imgPath, crop) {
    try {
        const rawImg = await Jimp.read(imgPath);
        return await applyAvatarCropResize(rawImg, crop);
    } catch (error) {
        // If it's an unsupported type of image (APNG) - just read the file as buffer
        console.error(`Failed to read image: ${imgPath}`, error);
        return await fsPromises.readFile(imgPath);
    }
}

/**
 * calculateChatSizeAsync - Calculates the total chat size for a given character.
 * Uses fs.promises to avoid blocking the event loop on slow I/O.
 *
 * @param  {string} charDir The directory where the chats are stored.
 * @return {Promise<{chatSize: number, dateLastChat: number}>} The total chat size.
 */
const calculateChatSizeAsync = async (charDir) => {
    let chatSize = 0;
    let dateLastChat = 0;

    try {
        const chats = await fsPromises.readdir(charDir);
        if (Array.isArray(chats) && chats.length) {
            const stats = await Promise.all(chats.map(chat => fsPromises.stat(path.join(charDir, chat))));
            for (const chatStat of stats) {
                chatSize += chatStat.size;
                dateLastChat = Math.max(dateLastChat, chatStat.mtimeMs);
            }
        }
    } catch {
        // Directory doesn't exist or is unreadable — return defaults
    }

    return { chatSize, dateLastChat };
};

// Calculate the total string length of the data object
const calculateDataSize = (data) => {
    return typeof data === 'object' ? Object.values(data).reduce((acc, val) => acc + String(val).length, 0) : 0;
};

/**
 * Only get fields that are used to display the character list.
 * @param {object} character Character object
 * @returns {{shallow: true, [key: string]: any}} Shallow character
 */
const toShallow = (character) => {
    // Truncate long fields to keep the index file small. creator_notes is the
    // primary offender — some cards embed kilobytes of license/description text.
    const rawCreatorNotes = _.get(character, 'data.creator_notes', '');
    const TRUNCATE_LIMIT = 200;
    const creatorNotes = typeof rawCreatorNotes === 'string' && rawCreatorNotes.length > TRUNCATE_LIMIT
        ? rawCreatorNotes.slice(0, TRUNCATE_LIMIT) + '…'
        : rawCreatorNotes;

    return {
        shallow: true,
        name: character.name,
        avatar: character.avatar,
        chat: character.chat,
        fav: character.fav,
        date_added: character.date_added,
        create_date: character.create_date,
        date_last_chat: character.date_last_chat,
        chat_size: character.chat_size,
        data_size: character.data_size,
        tags: character.tags,
        data: {
            name: _.get(character, 'data.name', ''),
            character_version: _.get(character, 'data.character_version', ''),
            creator: _.get(character, 'data.creator', ''),
            creator_notes: creatorNotes,
            tags: _.get(character, 'data.tags', []),
            extensions: {
                fav: _.get(character, 'data.extensions.fav', false),
                world: _.get(character, 'data.extensions.world', ''),
            },
        },
    };
};

/**
 * processCharacter - Process a given character, read its data and calculate its statistics.
 *
 * @param  {string} item The name of the character.
 * @param  {import('../users.js').UserDirectoryList} directories User directories
 * @param  {object} options Options for the character processing
 * @param  {boolean} options.shallow If true, only return the core character's metadata
 * @param  {fs.Stats} [options.charStat] Precomputed fs.Stats for the png file, to avoid a redundant stat.
 * @return {Promise<object>}     A Promise that resolves when the character processing is done.
 */
const processCharacter = async (item, directories, { shallow, charStat }) => {
    try {
        const imgFile = path.join(directories.characters, item);
        const imgData = await readCharacterData(imgFile, 'png', charStat);
        if (imgData === undefined) throw new Error('Failed to read character file');

        let jsonObject = getCharaCardV2(JSON.parse(imgData), directories, false);
        jsonObject.avatar = item;
        const character = jsonObject;
        character.json_data = imgData;
        const stat = charStat ?? fs.statSync(path.join(directories.characters, item));
        character.date_added = stat.ctimeMs;
        character.create_date = jsonObject.create_date || new Date(Math.round(stat.ctimeMs)).toISOString();
        const chatsDirectory = path.join(directories.chats, item.replace(/\.(png|json)$/i, ''));

        const { chatSize, dateLastChat } = await calculateChatSizeAsync(chatsDirectory);
        character.chat_size = chatSize;
        character.date_last_chat = dateLastChat;
        character.data_size = calculateDataSize(jsonObject?.data);
        return shallow ? toShallow(character) : character;
    } catch (err) {
        console.error(`Could not process character: ${item}`);

        if (err instanceof SyntaxError) {
            console.error(`${item} does not contain a valid JSON object.`);
        } else {
            console.error('An unexpected error occurred: ', err);
        }

        return {
            date_added: 0,
            date_last_chat: 0,
            chat_size: 0,
        };
    }
};

/**
 * Builds the shallow character list used by the character picker, using the on-disk character index
 * to skip reading/parsing PNG files whose (mtimeMs, size, ctimeMs) fingerprint is unchanged.
 *
 * For each png:
 *   - stat the file once (this stat is passed through to processCharacter via {charStat}, avoiding
 *     the previous duplicate stat inside processCharacter + getCacheKey);
 *   - if the index has a fresh shallow entry under the same fingerprint, reuse it (still refreshing
 *     chat_size / date_last_chat when the chat-dir fingerprint changed);
 *   - otherwise parse the full card via processCharacter({shallow:true}) and write the result back
 *     into the index.
 *
 * @param {string[]} pngFiles Relative png paths (forward slashes)
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string} handle User handle (for index keying)
 * @returns {Promise<object[]>} List of shallow character objects (filtered to those with a name)
 */
const processCharacterList = async (pngFiles, directories, handle) => {
    const validRelPaths = new Set(pngFiles);

    // Stat the png + its chat dir concurrently (async, so the event loop is not blocked). On a cache
    // hit (the common case once the index is warm) we never touch the png contents, so this scan is
    // the whole cost and concurrency helps a lot with thousands of files. On low-end/Termux the
    // caller's characterListConcurrency keeps the in-flight count small to avoid IO thrash.
    const list = await mapWithConcurrency(pngFiles, characterListConcurrency, async (item) => {
        const imgPath = path.join(directories.characters, item);
        let stat;
        try {
            stat = await fsPromises.stat(imgPath);
        } catch {
            // File vanished between listing and stat (race); skip.
            return null;
        }
        const pngStat = { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs };
        const chatsDirectory = path.join(directories.chats, item.replace(/\.(png|json)$/i, ''));

        let chatDirMtime;
        try {
            chatDirMtime = (await fsPromises.stat(chatsDirectory)).mtimeMs;
        } catch {
            chatDirMtime = 0;
        }

        const cached = characterIndex.get(handle, item, pngStat);
        if (cached) {
            const shallow = cached.shallow;
            // chat stats are not part of the PNG fingerprint; refresh them when the chat-dir
            // fingerprint changed, otherwise reuse the cached values.
            if (cached.chatDirMtime !== chatDirMtime) {
                const { chatSize, dateLastChat } = await calculateChatSizeAsync(chatsDirectory);
                shallow.chat_size = chatSize;
                shallow.date_last_chat = dateLastChat;
                // Persist the refreshed fingerprint + stats without re-parsing the card.
                characterIndex.set(handle, item, pngStat, chatDirMtime, shallow);
            }
            return shallow;
        }

        // Cache miss: parse the full card and cache its shallow form. charStat is reused so
        // processCharacter doesn't stat the png a second time.
        const character = await processCharacter(item, directories, { shallow: true, charStat: stat });
        if (character?.name) {
            characterIndex.set(handle, item, pngStat, chatDirMtime, character);
            return character;
        }
        return null;
    });

    // Drop index entries for files that no longer exist on disk.
    characterIndex.prune(handle, validRelPaths);
    return list.filter(Boolean);
};

/**
 * Convert a character object to Spec V2 format.
 * @param {object} jsonObject Character object
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {boolean} hoistDate Will set the chat and create_date fields to the current date if they are missing
 * @returns {object} Character object in Spec V2 format
 */
function getCharaCardV2(jsonObject, directories, hoistDate = true) {
    if (jsonObject.spec === undefined) {
        jsonObject = convertToV2(jsonObject, directories);

        if (hoistDate && !jsonObject.create_date) {
            jsonObject.create_date = new Date().toISOString();
        }
    } else {
        jsonObject = readFromV2(jsonObject);
    }
    return jsonObject;
}

/**
 * Convert a character object to Spec V2 format.
 * @param {object} char Character object
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @returns {object} Character object in Spec V2 format
 */
function convertToV2(char, directories) {
    // Simulate incoming data from frontend form
    const result = charaFormatData({
        json_data: JSON.stringify(char),
        ch_name: char.name,
        description: char.description,
        personality: char.personality,
        scenario: char.scenario,
        first_mes: char.first_mes,
        mes_example: char.mes_example,
        creator_notes: char.creatorcomment,
        talkativeness: char.talkativeness,
        fav: char.fav,
        creator: char.creator,
        tags: char.tags,
        depth_prompt_prompt: char.depth_prompt_prompt,
        depth_prompt_depth: char.depth_prompt_depth,
        depth_prompt_role: char.depth_prompt_role,
    }, directories);

    result.chat = char.chat ?? `${char.name} - ${humanizedDateTime()}`;
    result.create_date = char.create_date;

    return result;
}

/**
 * Removes fields that are not meant to be shared.
 */
function unsetPrivateFields(char) {
    _.set(char, 'fav', false);
    _.set(char, 'data.extensions.fav', false);
    _.unset(char, 'chat');
}

function readFromV2(char) {
    if (_.isUndefined(char.data)) {
        console.warn(`Char ${char.name} has Spec v2 data missing`);
        return char;
    }

    // If 'json_data' was already saved, don't let it propagate
    _.unset(char, 'json_data');

    const fieldMappings = {
        name: 'name',
        description: 'description',
        personality: 'personality',
        scenario: 'scenario',
        first_mes: 'first_mes',
        mes_example: 'mes_example',
        talkativeness: 'extensions.talkativeness',
        fav: 'extensions.fav',
        tags: 'tags',
    };

    _.forEach(fieldMappings, (v2Path, charField) => {
        //console.info(`Migrating field: ${charField} from ${v2Path}`);
        const v2Value = _.get(char.data, v2Path);
        if (_.isUndefined(v2Value)) {
            let defaultValue = undefined;

            // Backfill default values for missing ST extension fields
            if (v2Path === 'extensions.talkativeness') {
                defaultValue = 0.5;
            }

            if (v2Path === 'extensions.fav') {
                defaultValue = false;
            }

            if (!_.isUndefined(defaultValue)) {
                //console.warn(`Spec v2 extension data missing for field: ${charField}, using default value: ${defaultValue}`);
                char[charField] = defaultValue;
            } else {
                console.warn(`Char ${char.name} has Spec v2 data missing for unknown field: ${charField}`);
                return;
            }
        }
        if (!_.isUndefined(char[charField]) && !_.isUndefined(v2Value) && String(char[charField]) !== String(v2Value)) {
            console.warn(`Char ${char.name} has Spec v2 data mismatch with Spec v1 for field: ${charField}`, char[charField], v2Value);
        }
        char[charField] = v2Value;
    });

    char.chat = char.chat ?? `${char.name} - ${humanizedDateTime()}`;

    return char;
}

/**
 * Format character data to Spec V2 format.
 * @param {object} data Character data
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @returns
 */
function charaFormatData(data, directories) {
    // This is supposed to save all the foreign keys that ST doesn't care about
    const char = tryParse(data.json_data) || {};

    // Prevent erroneous 'json_data' recursive saving
    _.unset(char, 'json_data');

    // Checks if data.alternate_greetings is an array, a string, or neither, and acts accordingly. (expected to be an array of strings)
    const getAlternateGreetings = data => {
        if (Array.isArray(data.alternate_greetings)) return data.alternate_greetings;
        if (typeof data.alternate_greetings === 'string') return [data.alternate_greetings];
        return [];
    };

    // Spec V1 fields
    _.set(char, 'name', data.ch_name);
    _.set(char, 'description', data.description || '');
    _.set(char, 'personality', data.personality || '');
    _.set(char, 'scenario', data.scenario || '');
    _.set(char, 'first_mes', data.first_mes || '');
    _.set(char, 'mes_example', data.mes_example || '');

    // Old ST extension fields (for backward compatibility, will be deprecated)
    _.set(char, 'creatorcomment', data.creator_notes || '');
    _.set(char, 'avatar', 'none');
    _.set(char, 'chat', data.ch_name + ' - ' + humanizedDateTime());
    _.set(char, 'talkativeness', data.talkativeness || 0.5);
    _.set(char, 'fav', data.fav == 'true');
    _.set(char, 'tags', typeof data.tags == 'string' ? (data.tags.split(',').map(x => x.trim()).filter(x => x)) : data.tags || []);

    // Spec V2 fields
    _.set(char, 'spec', 'chara_card_v2');
    _.set(char, 'spec_version', '2.0');
    _.set(char, 'data.name', data.ch_name);
    _.set(char, 'data.description', data.description || '');
    _.set(char, 'data.personality', data.personality || '');
    _.set(char, 'data.scenario', data.scenario || '');
    _.set(char, 'data.first_mes', data.first_mes || '');
    _.set(char, 'data.mes_example', data.mes_example || '');

    // New V2 fields
    _.set(char, 'data.creator_notes', data.creator_notes || '');
    _.set(char, 'data.system_prompt', data.system_prompt || '');
    _.set(char, 'data.post_history_instructions', data.post_history_instructions || '');
    _.set(char, 'data.tags', typeof data.tags == 'string' ? (data.tags.split(',').map(x => x.trim()).filter(x => x)) : data.tags || []);
    _.set(char, 'data.creator', data.creator || '');
    _.set(char, 'data.character_version', data.character_version || '');
    _.set(char, 'data.alternate_greetings', getAlternateGreetings(data));

    // ST extension fields to V2 object
    _.set(char, 'data.extensions.talkativeness', data.talkativeness || 0.5);
    _.set(char, 'data.extensions.fav', data.fav == 'true');
    _.set(char, 'data.extensions.world', data.world || '');

    // Spec extension: depth prompt
    const depth_default = 4;
    const role_default = 'system';
    const depth_value = !isNaN(Number(data.depth_prompt_depth)) ? Number(data.depth_prompt_depth) : depth_default;
    const role_value = data.depth_prompt_role ?? role_default;
    _.set(char, 'data.extensions.depth_prompt.prompt', data.depth_prompt_prompt ?? '');
    _.set(char, 'data.extensions.depth_prompt.depth', depth_value);
    _.set(char, 'data.extensions.depth_prompt.role', role_value);

    if (data.world) {
        try {
            const file = readWorldInfoFile(directories, data.world, false);

            // File was imported - save it to the character book
            if (file && file.originalData) {
                _.set(char, 'data.character_book', file.originalData);
            }

            // File was not imported - convert the world info to the character book
            if (file && file.entries) {
                _.set(char, 'data.character_book', convertWorldInfoToCharacterBook(data.world, file.entries));
            }
        } catch {
            console.warn(`Failed to read world info file: ${data.world}. Character book will not be available.`);
        }
    } else {
        // User removed the world book association - clear the embedded character book
        _.unset(char, 'data.character_book');
    }

    if (data.extensions) {
        try {
            const extensions = JSON.parse(data.extensions);
            // Deep merge the extensions object
            _.set(char, 'data.extensions', deepMerge(char.data.extensions, extensions));
        } catch {
            console.warn(`Failed to parse extensions JSON: ${data.extensions}`);
        }
    }

    return char;
}

/**
 * @param {string} name Name of World Info file
 * @param {object} entries Entries object
 */
function convertWorldInfoToCharacterBook(name, entries) {
    /** @type {{ entries: object[]; name: string }} */
    const result = { entries: [], name };

    for (const index in entries) {
        const entry = entries[index];

        const originalEntry = {
            id: entry.uid,
            keys: entry.key,
            secondary_keys: entry.keysecondary,
            comment: entry.comment,
            content: entry.content,
            constant: entry.constant,
            selective: entry.selective,
            insertion_order: entry.order,
            enabled: !entry.disable,
            position: entry.position == 0 ? 'before_char' : 'after_char',
            use_regex: true, // ST keys are always regex
            extensions: {
                ...entry.extensions,
                position: entry.position,
                exclude_recursion: entry.excludeRecursion,
                display_index: entry.displayIndex,
                probability: entry.probability ?? null,
                useProbability: entry.useProbability ?? false,
                depth: entry.depth ?? 4,
                selectiveLogic: entry.selectiveLogic ?? 0,
                outlet_name: entry.outletName ?? '',
                group: entry.group ?? '',
                group_override: entry.groupOverride ?? false,
                group_weight: entry.groupWeight ?? null,
                prevent_recursion: entry.preventRecursion ?? false,
                delay_until_recursion: entry.delayUntilRecursion ?? false,
                scan_depth: entry.scanDepth ?? null,
                match_whole_words: entry.matchWholeWords ?? null,
                use_group_scoring: entry.useGroupScoring ?? false,
                case_sensitive: entry.caseSensitive ?? null,
                automation_id: entry.automationId ?? '',
                role: entry.role ?? 0,
                vectorized: entry.vectorized ?? false,
                sticky: entry.sticky ?? null,
                cooldown: entry.cooldown ?? null,
                delay: entry.delay ?? null,
                match_persona_description: entry.matchPersonaDescription ?? false,
                match_character_description: entry.matchCharacterDescription ?? false,
                match_character_personality: entry.matchCharacterPersonality ?? false,
                match_character_depth_prompt: entry.matchCharacterDepthPrompt ?? false,
                match_scenario: entry.matchScenario ?? false,
                match_creator_notes: entry.matchCreatorNotes ?? false,
                triggers: entry.triggers ?? [],
                ignore_budget: entry.ignoreBudget ?? false,
            },
        };

        result.entries.push(originalEntry);
    }

    return result;
}

/**
 * Import a character from a YAML file.
 * @param {string} uploadPath Path to the uploaded file
 * @param {{ request: import('express').Request, response: import('express').Response }} context Express request and response objects
 * @param {string|undefined} preservedFileName Preserved file name
 * @returns {Promise<string>} Internal name of the character
 */
async function importFromYaml(uploadPath, context, preservedFileName) {
    const fileText = await fsPromises.readFile(uploadPath, 'utf8');
    await fsPromises.unlink(uploadPath);
    const yamlData = yaml.parse(fileText);
    console.info('Importing from YAML');
    yamlData.name = sanitize(yamlData.name);
    const fileName = preservedFileName || getPngName(yamlData.name, context.request.user.directories);
    let char = convertToV2({
        'name': yamlData.name,
        'description': yamlData.context ?? '',
        'first_mes': yamlData.greeting ?? '',
        'create_date': new Date().toISOString(),
        'chat': `${yamlData.name} - ${humanizedDateTime()}`,
        'personality': '',
        'creatorcomment': '',
        'avatar': 'none',
        'mes_example': '',
        'scenario': '',
        'talkativeness': 0.5,
        'creator': '',
        'tags': '',
    }, context.request.user.directories);
    const result = await writeCharacterData(DEFAULT_AVATAR_PATH, JSON.stringify(char), fileName, context.request);
    return result ? fileName : '';
}

/**
 * Imports a character card from CharX (ZIP) file.
 * @param {string} uploadPath
 * @param {object} params
 * @param {import('express').Request} params.request
 * @param {string|undefined} preservedFileName Preserved file name
 * @returns {Promise<string>} Internal name of the character
 */
async function importFromCharX(uploadPath, { request }, preservedFileName) {
    const fileBuffer = await fsPromises.readFile(uploadPath);
    // Create a properly-sized ArrayBuffer (Node's buffer pool can cause oversized .buffer)
    const data = getArrayBufferSlice(fileBuffer);
    await fsPromises.unlink(uploadPath);

    const parser = new CharXParser(data);
    const { card, avatar, auxiliaryAssets, extractedBuffers } = await parser.parse();

    // Apply standard character transformations
    if (card.data?.name) {
        card.data.name = sanitize(card.data.name);
    }
    card.name = sanitize(card.data?.name || card.name);
    let processedCard = readFromV2(card);
    unsetPrivateFields(processedCard);
    processedCard.create_date = new Date().toISOString();

    const fileName = preservedFileName || getPngName(processedCard.name, request.user.directories);
    // Use the actual character name for asset folders, not the unique filename
    // ST's sprite system looks up by character name, not PNG filename
    const characterFolder = processedCard.name;

    if (auxiliaryAssets.length > 0) {
        try {
            const summary = persistCharXAssets(auxiliaryAssets, extractedBuffers, request.user.directories, characterFolder);
            if (summary.sprites || summary.backgrounds || summary.misc) {
                console.log(`CharX: Imported ${summary.sprites} sprite(s), ${summary.backgrounds} background(s), ${summary.misc} misc asset(s) for ${characterFolder}`);
            }
        } catch (error) {
            console.warn(`CharX: Failed to persist auxiliary assets for ${characterFolder}`, error);
        }
    }

    const result = await writeCharacterData(avatar, JSON.stringify(processedCard), fileName, request);
    return result ? fileName : '';
}

async function importFromByaf(uploadPath, { request }, preservedFileName) {
    const data = getArrayBufferSlice(await fsPromises.readFile(uploadPath));
    await fsPromises.unlink(uploadPath);
    console.info('Importing from BYAF');

    const byafData = await new ByafParser(data).parse();
    const card = readFromV2(byafData.card);
    const fileName = preservedFileName || getPngName(sanitize(byafData.character.displayName || card.name, { replacement: sanitizeSafeCharacterReplacements }), request.user.directories);

    // Don't import chats and images if the character is being replaced or updated, instead of newly imported.
    if (!preservedFileName) {
        /**
         * @param {Partial<ByafScenario>} scenario
        */
        const createChatAsCurrentPersona = async (scenario) => {
            const chatName = sanitize(`${scenario.title || card.name} - ${humanizedDateTime()} imported.jsonl`, { replacement: sanitizeSafeCharacterReplacements });
            const filePath = path.join(request.user.directories.chats, path.basename(fileName), chatName);
            const dir = path.dirname(filePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            await writeFileAtomic(filePath, ByafParser.getChatFromScenario(scenario, request.body.user_name, card.name, byafData.chatBackgrounds), 'utf8');
            console.log(`Created ${chatName} chat from BYAF import`);
            return chatName;
        };

        // Upload backgrounds
        for (const bg of byafData.chatBackgrounds) {
            const extension = path.extname(bg.paths?.[0]) || '.png';
            const baseName = `${path.basename(fileName)}_bg`;
            const filePath = path.join(request.user.directories.userImages, fileName);
            if (!fs.existsSync(filePath)) fs.mkdirSync(filePath, { recursive: true });
            const file = getUniqueName(baseName, (name) => fs.existsSync(path.join(filePath, `${name}${extension}`)));
            if (Buffer.isBuffer(bg.data)) {
                const newFile = `${file}${extension}`;
                await writeFileAtomic(path.join(filePath, newFile), bg.data);
                bg.name = clientRelativePath(request.user.directories.root, path.join(filePath, newFile)); // Update background name to the new file
                console.log(`Created ${newFile} background from BYAF import`);
            }
        }

        const chats = [];
        // Create chats for each scenario
        if (Array.isArray(byafData.scenarios)) {
            for (const scenario of byafData.scenarios) {
                chats.push(await createChatAsCurrentPersona(scenario));
            }
        }

        // Update the default chat if there are any so we open to an existing chat instead of creating a new one and opening that.
        if (chats.length > 0) {
            card.chat = path.basename(chats[0], path.extname(chats[0]));
        }

        // Save alternate icons for the character. They need a folder named after the character.
        const altImagesName = sanitize(card.name);
        for (const icon of altImagesName ? byafData.images.slice(1) : []) {
            // BYAF does not support character expressions, so using the same structure will not result in conflicts,
            // even if the expression system did not tolerate additional icons that are not mapped to expressions.
            // This will not yet allow changing icons within the UI but at least the icons will be available for manual selection, rather than being lost.
            const altImagesFolder = path.join(request.user.directories.characters, altImagesName);
            if (!fs.existsSync(altImagesFolder)) fs.mkdirSync(altImagesFolder, { recursive: true });
            const extension = path.extname(icon.filename) || '.png';
            const file = getUniqueName(`${sanitize(icon.label, { replacement: sanitizeSafeCharacterReplacements }) || 'alt'}`, (name) => fs.existsSync(path.join(altImagesFolder, `${name}${extension}`)));
            if (Buffer.isBuffer(icon.image)) {
                await writeFileAtomic(path.join(altImagesFolder, `${file}${extension}`), icon.image);
                console.log(`Created ${file}${extension} alternate icon from BYAF import`);
            }
        }
    }

    const result = await writeCharacterData(byafData.images[0].image, JSON.stringify(card), fileName, request);

    return result ? fileName : '';
}

/**
 * Import a character from a JSON file.
 * @param {string} uploadPath Path to the uploaded file
 * @param {{ request: import('express').Request, response: import('express').Response }} context Express request and response objects
 * @param {string|undefined} preservedFileName Preserved file name
 * @returns {Promise<string>} Internal name of the character
 */
async function importFromJson(uploadPath, { request }, preservedFileName) {
    const data = await fsPromises.readFile(uploadPath, 'utf8');
    await fsPromises.unlink(uploadPath);

    let jsonData = JSON.parse(data);

    if (jsonData.spec !== undefined) {
        console.info(`Importing from ${jsonData.spec} json`);
        importRisuSprites(request.user.directories, jsonData);
        unsetPrivateFields(jsonData);
        if (jsonData.data?.name) {
            jsonData.data.name = sanitize(jsonData.data.name);
        }
        jsonData.name = sanitize(jsonData.data?.name || jsonData.name);
        jsonData = readFromV2(jsonData);
        jsonData.create_date = new Date().toISOString();
        const pngName = preservedFileName || getPngName(jsonData.name, request.user.directories);
        const char = JSON.stringify(jsonData);
        const result = await writeCharacterData(DEFAULT_AVATAR_PATH, char, pngName, request);
        return result ? pngName : '';
    } else if (jsonData.name !== undefined) {
        console.info('Importing from v1 json');
        jsonData.name = sanitize(jsonData.name);
        if (jsonData.creator_notes) {
            jsonData.creator_notes = jsonData.creator_notes.replace('Creator\'s notes go here.', '');
        }
        const pngName = preservedFileName || getPngName(jsonData.name, request.user.directories);
        let char = {
            'name': jsonData.name,
            'description': jsonData.description ?? '',
            'creatorcomment': jsonData.creatorcomment ?? jsonData.creator_notes ?? '',
            'personality': jsonData.personality ?? '',
            'first_mes': jsonData.first_mes ?? '',
            'avatar': 'none',
            'chat': jsonData.name + ' - ' + humanizedDateTime(),
            'mes_example': jsonData.mes_example ?? '',
            'scenario': jsonData.scenario ?? '',
            'create_date': new Date().toISOString(),
            'talkativeness': jsonData.talkativeness ?? 0.5,
            'creator': jsonData.creator ?? '',
            'tags': jsonData.tags ?? '',
        };
        char = convertToV2(char, request.user.directories);
        let charJSON = JSON.stringify(char);
        const result = await writeCharacterData(DEFAULT_AVATAR_PATH, charJSON, pngName, request);
        return result ? pngName : '';
    } else if (jsonData.char_name !== undefined) {
        //json Pygmalion notepad
        console.info('Importing from gradio json');
        jsonData.char_name = sanitize(jsonData.char_name);
        if (jsonData.creator_notes) {
            jsonData.creator_notes = jsonData.creator_notes.replace('Creator\'s notes go here.', '');
        }
        const pngName = preservedFileName || getPngName(jsonData.char_name, request.user.directories);
        let char = {
            'name': jsonData.char_name,
            'description': jsonData.char_persona ?? '',
            'creatorcomment': jsonData.creatorcomment ?? jsonData.creator_notes ?? '',
            'personality': '',
            'first_mes': jsonData.char_greeting ?? '',
            'avatar': 'none',
            'chat': jsonData.name + ' - ' + humanizedDateTime(),
            'mes_example': jsonData.example_dialogue ?? '',
            'scenario': jsonData.world_scenario ?? '',
            'create_date': new Date().toISOString(),
            'talkativeness': jsonData.talkativeness ?? 0.5,
            'creator': jsonData.creator ?? '',
            'tags': jsonData.tags ?? '',
        };
        char = convertToV2(char, request.user.directories);
        const charJSON = JSON.stringify(char);
        const result = await writeCharacterData(DEFAULT_AVATAR_PATH, charJSON, pngName, request);
        return result ? pngName : '';
    }

    return '';
}

/**
 * Import a character from a PNG file.
 * @param {string} uploadPath Path to the uploaded file
 * @param {{ request: import('express').Request, response: import('express').Response }} context Express request and response objects
 * @param {string|undefined} preservedFileName Preserved file name
 * @returns {Promise<string>} Internal name of the character
 */
async function importFromPng(uploadPath, { request }, preservedFileName) {
    const imgData = await readCharacterData(uploadPath);
    if (imgData === undefined) throw new Error('Failed to read character data');

    let jsonData = JSON.parse(imgData);

    if (jsonData.data?.name) {
        jsonData.data.name = sanitize(jsonData.data.name);
    }
    jsonData.name = sanitize(jsonData.data?.name || jsonData.name);
    const pngName = preservedFileName || getPngName(jsonData.name, request.user.directories);

    if (jsonData.spec !== undefined) {
        console.info(`Found a ${jsonData.spec} character file.`);
        importRisuSprites(request.user.directories, jsonData);
        unsetPrivateFields(jsonData);
        jsonData = readFromV2(jsonData);
        jsonData.create_date = new Date().toISOString();
        const char = JSON.stringify(jsonData);
        const result = await writeCharacterData(uploadPath, char, pngName, request);
        await fsPromises.unlink(uploadPath);
        return result ? pngName : '';
    } else if (jsonData.name !== undefined) {
        console.info('Found a v1 character file.');

        if (jsonData.creator_notes) {
            jsonData.creator_notes = jsonData.creator_notes.replace('Creator\'s notes go here.', '');
        }

        let char = {
            'name': jsonData.name,
            'description': jsonData.description ?? '',
            'creatorcomment': jsonData.creatorcomment ?? jsonData.creator_notes ?? '',
            'personality': jsonData.personality ?? '',
            'first_mes': jsonData.first_mes ?? '',
            'avatar': 'none',
            'chat': jsonData.name + ' - ' + humanizedDateTime(),
            'mes_example': jsonData.mes_example ?? '',
            'scenario': jsonData.scenario ?? '',
            'create_date': new Date().toISOString(),
            'talkativeness': jsonData.talkativeness ?? 0.5,
            'creator': jsonData.creator ?? '',
            'tags': jsonData.tags ?? '',
        };
        char = convertToV2(char, request.user.directories);
        const charJSON = JSON.stringify(char);
        const result = await writeCharacterData(uploadPath, charJSON, pngName, request);
        await fsPromises.unlink(uploadPath);
        return result ? pngName : '';
    }

    return '';
}

export const router = express.Router();

router.post('/create', getFileNameValidationFunction('file_name'), async function (request, response) {
    try {
        if (!request.body) return response.sendStatus(400);

        request.body.ch_name = sanitize(request.body.ch_name);

        const char = JSON.stringify(charaFormatData(request.body, request.user.directories));
        const internalName = request.body.file_name || getPngName(request.body.ch_name, request.user.directories);
        const avatarName = `${internalName}.png`;
        const chatsPath = path.join(request.user.directories.chats, internalName);

        // recursive: internalName may contain path separators for characters created inside a
        // subfolder (avatar stored as "folder/character"), requiring intermediate chat dirs.
        if (!fs.existsSync(chatsPath)) fs.mkdirSync(chatsPath, { recursive: true });

        if (!request.file) {
            await writeCharacterData(DEFAULT_AVATAR_PATH, char, internalName, request);
            return response.send(avatarName);
        } else {
            const crop = tryParse(request.query.crop);
            const uploadPath = path.join(request.file.destination, request.file.filename);
            await writeCharacterData(uploadPath, char, internalName, request, crop);
            await fsPromises.unlink(uploadPath);
            return response.send(avatarName);
        }
    } catch (err) {
        console.error(err);
        response.sendStatus(500);
    }
});

router.post('/rename', validateAvatarUrlMiddleware, async function (request, response) {
    if (!request.body.avatar_url || !request.body.new_name) {
        return response.sendStatus(400);
    }

    const oldAvatarName = request.body.avatar_url;
    const newName = sanitize(request.body.new_name);
    const oldInternalName = oldAvatarName.replace(/\.(png|json)$/i, '');
    const newInternalName = getPngName(newName, request.user.directories);
    const newAvatarName = `${newInternalName}${isJsonCharacterFile(oldAvatarName) ? '.json' : '.png'}`;

    const charactersRoot = path.resolve(request.user.directories.characters);
    const oldAvatarPath = resolveInside(charactersRoot, oldAvatarName);
    const newAvatarPath = resolveInside(charactersRoot, newAvatarName);
    const newOutputFile = path.relative(charactersRoot, newAvatarPath);

    const oldChatsPath = path.join(request.user.directories.chats, oldInternalName);
    const newChatsPath = path.join(request.user.directories.chats, newInternalName);

    try {
        // Read old file, replace name int it
        const rawOldData = await readCharacterData(oldAvatarPath);
        if (rawOldData === undefined) throw new Error('Failed to read character file');

        const oldData = getCharaCardV2(JSON.parse(rawOldData), request.user.directories);
        _.set(oldData, 'data.name', newName);
        _.set(oldData, 'name', newName);
        const newData = JSON.stringify(oldData);

        // Write data to new location, preserving the card container format.
        await writeCharacterData(oldAvatarPath, newData, newOutputFile, request);

        // Rename chats folder
        if (fs.existsSync(oldChatsPath) && !fs.existsSync(newChatsPath)) {
            // Supplying a filter avoids a Node.js Windows copyDir crash while preserving all entries.
            // https://github.com/nodejs/node/issues/63970
            await fsPromises.cp(oldChatsPath, newChatsPath, { recursive: true, filter: () => true });
            await fsPromises.rm(oldChatsPath, { recursive: true, force: true });
        }

        // Remove the old character file
        await fsPromises.unlink(oldAvatarPath);
        invalidateDirListCache(request.user.directories.characters);

        // The index entry keyed under the old relative path is now stale; drop it and mark dirty so
        // the rename is reflected without waiting for the next /all prune.
        if (isShallowIndexActive()) {
            characterIndex.delete(request.user.profile.handle, oldAvatarName);
            // markDirty already called by delete(); debounced async flush will persist.
        }

        // Return new avatar name to ST
        return response.send({ avatar: newAvatarName });
    } catch (err) {
        console.error(err);
        return response.sendStatus(err.statusCode ?? 500);
    }
});

/**
 * Creates an Error carrying an HTTP status code.
 *
 * @param {string} message Error message.
 * @param {number} statusCode HTTP status code.
 * @returns {Error & { statusCode: number }} Error with status code.
 */
function httpError(message, statusCode) {
    return Object.assign(new Error(message), { statusCode });
}

/**
 * Resolves a relative path inside a root directory, rejecting escapes.
 *
 * @param {string} root Directory that must contain the result.
 * @param {string} relativePath Relative path to resolve.
 * @returns {string} Absolute path inside the root.
 */
function resolveInside(root, relativePath) {
    const base = path.resolve(root);
    const target = path.resolve(base, relativePath);

    if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
        throw httpError('Path escapes the allowed directory.', 403);
    }

    return target;
}

/**
 * Joins a directory with a plain file name (no separators allowed).
 *
 * @param {string} directory Directory.
 * @param {string} fileName File name from readdir.
 * @returns {string} Joined path.
 */
function joinInside(directory, fileName) {
    if (path.basename(fileName) !== fileName) {
        throw new Error('Invalid file name.');
    }

    return path.join(directory, fileName);
}

/**
 * Moves a file, falling back to copy+unlink when the target is on another device.
 *
 * @param {string} from Source path.
 * @param {string} to Target path.
 */
async function movePath(from, to) {
    await fsPromises.mkdir(path.dirname(to), { recursive: true });

    try {
        await fsPromises.rename(from, to);
    } catch (error) {
        if (error.code === 'EXDEV') {
            await fsPromises.copyFile(from, to);
            await fsPromises.unlink(from);
        } else {
            throw error;
        }
    }
}

/**
 * Removes empty directories from a path upwards, stopping at a root.
 *
 * @param {string} start Starting directory.
 * @param {string} stopAt Root directory that must not be removed.
 */
function removeEmptyDirsUpTo(start, stopAt) {
    const stop = path.resolve(stopAt);
    let current = path.resolve(start);

    while (current !== stop) {
        const parent = path.dirname(current);
        if (parent !== stop && !parent.startsWith(`${stop}${path.sep}`)) {
            break;
        }

        try {
            if (fs.readdirSync(current).length > 0) {
                break;
            }
            fs.rmdirSync(current);
        } catch {
            break;
        }

        current = parent;
    }
}

/**
 * Moves a character's chat directory to a new avatar-relative path.
 *
 * Conflicting files keep the existing target file untouched and rename the
 * incoming history with a readable suffix, so both chats remain available.
 *
 * @param {string} chatsRoot Absolute chats directory.
 * @param {string} sourceDir Old chat directory absolute path.
 * @param {string} targetDir New chat directory absolute path.
 * @returns {Promise<{ moved: number, renamed: string[] }>} Move summary.
 */
async function mergeChatDirectory(chatsRoot, sourceDir, targetDir) {
    const chatsBase = path.resolve(chatsRoot);

    if (!sourceDir.startsWith(`${chatsBase}${path.sep}`) || !targetDir.startsWith(`${chatsBase}${path.sep}`)) {
        throw httpError('Chat directory is outside the chats root.', 403);
    }

    if (!fs.existsSync(sourceDir)) {
        return { moved: 0, renamed: [] };
    }

    const sourceEntries = await fsPromises.readdir(sourceDir, { withFileTypes: true });
    if (sourceEntries.some(entry => entry.isDirectory())) {
        throw httpError('The source chat directory contains subdirectories.', 409);
    }

    let targetFiles = [];
    if (fs.existsSync(targetDir)) {
        const targetEntries = await fsPromises.readdir(targetDir, { withFileTypes: true });
        if (targetEntries.some(entry => entry.isDirectory())) {
            throw httpError('The target chat directory contains subdirectories.', 409);
        }
        targetFiles = targetEntries.filter(entry => entry.isFile()).map(entry => entry.name);
    }

    const sourceFiles = sourceEntries.filter(entry => entry.isFile()).map(entry => entry.name);
    const plan = planChatFileMerge(sourceFiles, targetFiles, formatTimestamp());

    for (const file of plan.move) {
        await movePath(joinInside(sourceDir, file), joinInside(targetDir, file));
    }
    for (const entry of plan.rename) {
        await movePath(joinInside(sourceDir, entry.from), joinInside(targetDir, entry.to));
    }

    removeEmptyDirsUpTo(sourceDir, chatsBase);

    return {
        moved: plan.move.length + plan.rename.length,
        renamed: plan.rename.map(entry => entry.to),
    };
}

async function moveCharacterChats(chatsRoot, oldInternalName, newInternalName) {
    const chatsBase = path.resolve(chatsRoot);
    const oldChatDir = resolveInside(chatsBase, oldInternalName);
    const newChatDir = resolveInside(chatsBase, newInternalName);

    return mergeChatDirectory(chatsBase, oldChatDir, newChatDir);
}

/**
 * Recursively finds chat directories that directly contain .jsonl files.
 *
 * @param {string} chatsRoot Absolute chats directory.
 * @returns {string[]} Relative directory paths with forward slashes.
 */
function findChatDirectories(chatsRoot) {
    const base = path.resolve(chatsRoot);
    const result = [];

    const walk = current => {
        const entries = fs.readdirSync(current, { withFileTypes: true });
        const relative = path.relative(base, current).split(path.sep).join('/');

        if (relative && entries.some(entry => entry.isFile() && entry.name.endsWith('.jsonl'))) {
            result.push(relative);
        }

        for (const entry of entries) {
            if (entry.isDirectory()) {
                walk(path.join(current, entry.name));
            }
        }
    };

    walk(base);
    return result;
}

/**
 * Collects orphan chat directories that can be merged into a character.
 *
 * A directory is a candidate when it does not belong to any current card path
 * and its basename matches the target card's basename.
 *
 * @param {import('express').Request} request Express request with user directories.
 * @param {string} avatarUrl Target character avatar.
 * @returns {Promise<object>} Resync candidate report.
 */
async function collectResyncCandidates(request, avatarUrl) {
    const charsRoot = path.resolve(request.user.directories.characters);
    const chatsRoot = path.resolve(request.user.directories.chats);
    const cardPath = resolveInside(charsRoot, avatarUrl);

    if (!fs.existsSync(cardPath)) {
        throw httpError('Character card not found.', 404);
    }

    const pngFiles = await findPngFilesRecursiveAsync(charsRoot);
    const cardInternalSet = new Set(pngFiles.map(file => file.replace(/\.(png|json)$/i, '')));
    const targetInternal = avatarUrl.replace(/\.(png|json)$/i, '');
    const targetBase = path.posix.basename(targetInternal);
    const sameBasenameCards = pngFiles.filter(file => path.posix.basename(file).replace(/\.(png|json)$/i, '') === targetBase);
    const targetChatDir = resolveInside(chatsRoot, targetInternal);
    const targetFiles = fs.existsSync(targetChatDir)
        ? fs.readdirSync(targetChatDir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name)
        : [];
    const candidates = [];

    for (const directory of findChatDirectories(chatsRoot)) {
        if (cardInternalSet.has(directory) || path.posix.basename(directory) !== targetBase) {
            continue;
        }

        const sourceDir = resolveInside(chatsRoot, directory);
        const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
        if (entries.some(entry => entry.isDirectory())) {
            continue;
        }

        const files = entries.filter(entry => entry.isFile()).map(entry => entry.name);
        if (!files.length) {
            continue;
        }

        const plan = planChatFileMerge(files, targetFiles, formatTimestamp());
        candidates.push({
            directory,
            files: files.length,
            conflicts: plan.rename.map(entry => entry.to),
        });
    }

    return { targetInternal, targetBase, candidates, sameBasenameCards };
}

router.post('/move', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body || !request.body.avatar_url) {
            return response.sendStatus(400);
        }

        const oldAvatar = String(request.body.avatar_url).replace(/\\/g, '/');
        if (!/\.(png|json)$/i.test(oldAvatar)) {
            return response.status(400).json({ error: 'invalid_avatar' });
        }

        const { folder, error: folderError } = normalizeTargetFolder(request.body.target_folder);
        if (folderError) {
            return response.status(400).json({ error: 'invalid_target_folder' });
        }

        const newAvatar = buildTargetAvatar(oldAvatar, folder);
        if (newAvatar === oldAvatar) {
            return response.status(400).json({ error: 'same_folder' });
        }

        const charsRoot = path.resolve(request.user.directories.characters);
        const chatsRoot = path.resolve(request.user.directories.chats);

        let oldPath;
        let newPath;
        try {
            oldPath = resolveInside(charsRoot, oldAvatar);
            newPath = resolveInside(charsRoot, newAvatar);
        } catch (error) {
            return response.status(error.statusCode ?? 403).json({ error: 'invalid_path' });
        }

        if (!oldPath.startsWith(`${charsRoot}${path.sep}`) || !newPath.startsWith(`${charsRoot}${path.sep}`)) {
            return response.sendStatus(403);
        }
        if (!fs.existsSync(oldPath)) {
            return response.sendStatus(404);
        }
        if (fs.existsSync(newPath)) {
            return response.status(409).json({ error: 'target_exists', avatar: newAvatar });
        }

        const oldInternalName = oldAvatar.replace(/\.(png|json)$/i, '');
        const newInternalName = newAvatar.replace(/\.(png|json)$/i, '');

        // Move chats first: if this step fails, the card is still at its old path
        // and the request can be retried without losing the history.
        let chatResult;
        try {
            chatResult = await moveCharacterChats(chatsRoot, oldInternalName, newInternalName);
        } catch (error) {
            if (error.statusCode) {
                return response.status(error.statusCode).json({ error: 'chat_dir_conflict' });
            }
            throw error;
        }

        await movePath(oldPath, newPath);

        invalidateDirListCache(charsRoot);
        try {
            invalidateThumbnail(request.user.directories, 'avatar', oldAvatar);
        } catch (error) {
            console.warn('Failed to invalidate avatar thumbnail after move:', error);
        }

        for (const key of memoryCache.keys()) {
            if (key.startsWith(oldPath)) {
                memoryCache.delete(key);
                break;
            }
        }
        if (useDiskCache) {
            diskCache.syncQueue.add(request.user.profile.handle);
        }
        if (isShallowIndexActive()) {
            characterIndex.delete(request.user.profile.handle, oldAvatar);
        }

        // The name-based asset folder (sprites/expressions/backgrounds) is not
        // moved automatically: it can also be a directory that contains cards.
        let assetFolder = null;
        try {
            const assetPath = resolveInside(charsRoot, oldInternalName);
            if (assetPath.startsWith(`${charsRoot}${path.sep}`) && fs.existsSync(assetPath)) {
                assetFolder = `${oldInternalName}/`;
            }
        } catch {
            assetFolder = null;
        }

        return response.json({
            avatar: newAvatar,
            movedChats: chatResult.moved,
            renamedChats: chatResult.renamed,
            assetFolder,
        });
    } catch (error) {
        console.error('Error moving character:', error);
        return response.status(500).json({ error: 'move_failed' });
    }
});

router.post('/resync-chats', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body || !request.body.avatar_url) {
            return response.sendStatus(400);
        }

        const avatarUrl = String(request.body.avatar_url).replace(/\\/g, '/');
        if (!/\.(png|json)$/i.test(avatarUrl)) {
            return response.status(400).json({ error: 'invalid_avatar' });
        }

        const report = await collectResyncCandidates(request, avatarUrl);
        const requestedDirectories = Array.isArray(request.body.directories)
            ? request.body.directories.map(directory => String(directory))
            : null;

        if (request.body.dry_run === true || requestedDirectories === null) {
            return response.json({
                target: report.targetInternal,
                candidates: report.candidates,
                same_basename_cards: report.sameBasenameCards,
            });
        }

        const allowed = new Map(report.candidates.map(candidate => [candidate.directory, candidate]));
        for (const directory of requestedDirectories) {
            if (!allowed.has(directory)) {
                return response.status(409).json({ error: 'stale_candidate' });
            }
        }

        const chatsRoot = path.resolve(request.user.directories.chats);
        const targetChatDir = resolveInside(chatsRoot, report.targetInternal);
        if (!targetChatDir.startsWith(`${chatsRoot}${path.sep}`)) {
            return response.sendStatus(403);
        }

        let moved = 0;
        const renamed = [];

        for (const directory of requestedDirectories) {
            const sourceDir = resolveInside(chatsRoot, directory);
            if (!sourceDir.startsWith(`${chatsRoot}${path.sep}`)) {
                return response.sendStatus(403);
            }

            const result = await mergeChatDirectory(chatsRoot, sourceDir, targetChatDir);
            moved += result.moved;
            renamed.push(...result.renamed);
        }

        return response.json({ moved, renamed });
    } catch (error) {
        if (error.statusCode) {
            return response.status(error.statusCode).json({ error: 'resync_failed' });
        }
        console.error('Error resyncing character chats:', error);
        return response.status(500).json({ error: 'resync_failed' });
    }
});

router.post('/edit', validateAvatarUrlMiddleware, async function (request, response) {
    if (!request.body) {
        console.warn('Error: no response body detected');
        response.status(400).send('Error: no response body detected');
        return;
    }

    if (request.body.ch_name === '' || request.body.ch_name === undefined || request.body.ch_name === '.') {
        console.warn('Error: invalid name.');
        response.status(400).send('Error: invalid name.');
        return;
    }

    let char = charaFormatData(request.body, request.user.directories);
    char.chat = request.body.chat;
    char.create_date = request.body.create_date;
    char = JSON.stringify(char);

    try {
        const charactersRoot = path.resolve(request.user.directories.characters);
        const avatarPath = resolveInside(charactersRoot, request.body.avatar_url);
        const outputFile = path.relative(charactersRoot, avatarPath);

        if (!request.file) {
            // Editing must not resurrect a card whose avatar was deleted. The
            // fallback image in writeCharacterData is for imports, not edits.
            if (!fs.existsSync(avatarPath)) {
                return response.sendStatus(404);
            }
            await writeCharacterData(avatarPath, char, outputFile, request);
        } else {
            const crop = tryParse(request.query.crop);
            const newAvatarPath = path.join(request.file.destination, request.file.filename);
            invalidateThumbnail(request.user.directories, 'avatar', request.body.avatar_url);
            await writeCharacterData(newAvatarPath, char, outputFile, request, crop);
            await fsPromises.unlink(newAvatarPath);

            // Bust cache to reload the new avatar
            cacheBuster.bust(request, response);
        }

        return response.sendStatus(200);
    } catch (err) {
        console.error('An error occurred, character edit invalidated.', err);
        return response.sendStatus(500);
    }
});

router.post('/edit-avatar', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.file) {
            return response.status(400).send('Error: no file uploaded');
        }

        if (!request.body || !request.body.avatar_url) {
            return response.status(400).send('Error: no avatar_url in request body');
        }

        const uploadPath = path.join(request.file.destination, request.file.filename);
        if (!fs.existsSync(uploadPath)) {
            return response.status(400).send('Error: uploaded file does not exist');
        }
        const charactersRoot = path.resolve(request.user.directories.characters);
        const characterPath = resolveInside(charactersRoot, request.body.avatar_url);
        if (!fs.existsSync(characterPath)) {
            return response.status(400).send('Error: character file does not exist');
        }
        const data = await readCharacterData(characterPath);
        if (!data) {
            return response.status(400).send('Error: failed to read character data');
        }

        const crop = tryParse(request.query.crop);
        const outputFile = path.relative(charactersRoot, characterPath);
        await writeCharacterData(uploadPath, data, outputFile, request, crop);

        // Remove uploaded temp file
        await fsPromises.unlink(uploadPath);

        // Reset images caches
        cacheBuster.bust(request, response);
        invalidateThumbnail(request.user.directories, 'avatar', request.body.avatar_url);

        return response.sendStatus(200);
    } catch (err) {
        console.error('An error occurred while editing avatar', err);
        return response.sendStatus(500);
    }
});

/**
 * Handle a POST request to edit a character attribute.
 *
 * This function reads the character data from a file, updates the specified attribute,
 * and writes the updated data back to the file.
 *
 * @param {Object} request - The HTTP request object.
 * @param {Object} response - The HTTP response object.
 * @returns {void}
 */
router.post('/edit-attribute', validateAvatarUrlMiddleware, async function (request, response) {
    console.debug(request.body);
    if (!request.body) {
        console.warn('Error: no response body detected');
        return response.status(400).send('Error: no response body detected');
    }

    if (request.body.ch_name === '' || request.body.ch_name === undefined || request.body.ch_name === '.') {
        console.warn('Error: invalid name.');
        return response.status(400).send('Error: invalid name.');
    }

    if (request.body.field === 'json_data') {
        console.warn('Error: cannot edit json_data field.');
        return response.status(400).send('Error: cannot edit json_data field.');
    }

    try {
        const charactersRoot = path.resolve(request.user.directories.characters);
        const avatarPath = resolveInside(charactersRoot, request.body.avatar_url);
        const outputFile = path.relative(charactersRoot, avatarPath);
        const charJSON = await readCharacterData(avatarPath);
        if (typeof charJSON !== 'string') throw new Error('Failed to read character file');

        const char = JSON.parse(charJSON);
        //check if the field exists
        if (char[request.body.field] === undefined && char.data[request.body.field] === undefined) {
            console.warn('Error: invalid field.');
            response.status(400).send('Error: invalid field.');
            return;
        }
        char[request.body.field] = request.body.value;
        char.data[request.body.field] = request.body.value;
        let newCharJSON = JSON.stringify(char);
        await writeCharacterData(avatarPath, newCharJSON, outputFile, request);
        return response.sendStatus(200);
    } catch (err) {
        console.error('An error occurred, character edit invalidated.', err);
        return response.sendStatus(500);
    }
});

/**
 * Sentinel value that signals a field should be completely removed (unset)
 * from the character card rather than being set to any value. Use this in
 * the merge payload wherever a key should be deleted.
 *
 * Both the server and the frontend share this constant so that callers can
 * explicitly opt into deletion without overloading `null`.
 * @type {string}
 */
const UNSET_SENTINEL = '__@@UNSET@@__';

/** Maximum number of characters processed in parallel during bulk merge */
const BULK_MERGE_CONCURRENCY = 10;

/**
 * Recursively walks `source` and removes any key from `target` whose
 * corresponding value in `source` equals the {@link UNSET_SENTINEL}.
 * Called after {@link deepMerge} so that the sentinel gets replaced by
 * an actual key deletion.
 * @param {object} target The merged character object to clean up
 * @param {object} source The original update payload (pre-merge clone)
 */
function processUnsetSentinels(target, source) {
    for (const key of Object.keys(source)) {
        if (source[key] === UNSET_SENTINEL) {
            _.unset(target, key);
        } else if (_.isPlainObject(source[key]) && _.isPlainObject(target[key])) {
            processUnsetSentinels(target[key], source[key]);
        }
    }
}

/**
 * Reads a character card, applies a merge update (with sentinel-based
 * unsetting), validates the result, and writes it back.
 * @param {string} avatarPath Full path to the character PNG
 * @param {string} avatar     Avatar filename (e.g. "char.png")
 * @param {object} updateData The merge payload to apply
 * @param {import("express").Request} request Express request object
 * @param {((data: any) => boolean) | null} [shouldSkip] Optional function to determine if a character should be skipped based on its original data (used for bulk merge filtering)
 * @returns {Promise<{ok: boolean, error?: string, skipped?: boolean}>} Result of the merge operation, including any validation error
 */
async function mergeCharacterUpdate(avatarPath, avatar, updateData, request, shouldSkip = null) {
    const charactersRoot = path.resolve(request.user.directories.characters);
    avatarPath = resolveInside(charactersRoot, avatarPath);
    const outputFile = path.relative(charactersRoot, avatarPath);
    const pngStringData = await readCharacterData(avatarPath);
    if (!pngStringData) {
        return { ok: false, error: 'Invalid character file' };
    }

    let character = JSON.parse(pngStringData);

    if (typeof shouldSkip === 'function' && shouldSkip(character)) {
        return { ok: false, skipped: true };
    }

    const update = _.cloneDeep(updateData);
    _.unset(update, 'json_data');
    _.unset(character, 'json_data');

    character = deepMerge(character, update);
    processUnsetSentinels(character, update);

    // Legacy third-party cards may store tags as a comma-separated string and
    // ship a character_book without the spec-required extensions object.
    // Normalize both so metadata-only merges (e.g. toggling fav) pass the V2
    // validator instead of failing with a misleading "spec" error.
    if (typeof character?.data?.tags === 'string') {
        character.data.tags = character.data.tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean);
    }

    const characterBook = character?.data?.character_book;
    if (_.isPlainObject(characterBook) && !Object.hasOwn(characterBook, 'extensions')) {
        characterBook.extensions = {};
    }

    const validator = new TavernCardValidator(character);
    //Accept either V1 or V2.
    if (!validator.validate()) {
        return { ok: false, error: validator.lastValidationError ?? 'Validation failed' };
    }

    await writeCharacterData(avatarPath, JSON.stringify(character), outputFile, request);
    return { ok: true };
}

/**
 * Handle a POST request to edit character properties.
 *
 * Operates in two modes depending on the request body:
 *
 * **Single mode** (default behavior) — when `avatar` (string) is present:
 *   Merges the request body with the selected character and validates the
 *   result against TavernCard V2 specification.
 *
 * **Bulk mode** — when `avatars` (array) is present:
 *   Applies the same merge to multiple characters in parallel. Supports:
 *   - An explicit list of avatars, or all characters when the array is empty
 *   - An optional server-side `filter` so only characters where a given
 *     JSON path exists and is non-null are updated
 *
 * In both modes, any value equal to the sentinel `__@@UNSET@@__` will cause
 * that key to be **deleted** from the character card instead of being set.
 *
 * @param {import("express").Request} request - The HTTP request object
 * @param {import("express").Response} response - The HTTP response object
 * @returns {void}
 */
router.post('/merge-attributes', getFileNameValidationFunction('avatar'), async function (request, response) {
    try {
        // ── Bulk mode: avatars array is present ──────────────────
        if (Array.isArray(request.body.avatars)) {
            const { avatars, data, filter } = request.body;

            if (!_.isPlainObject(data)) {
                return response.status(400).send({ message: 'No valid update data provided.' });
            }

            // Determine which avatar files to process
            let targetAvatars;
            if (avatars.length > 0) {
                for (const avatar of avatars) {
                    if (typeof avatar !== 'string' || forbiddenRegExp.test(avatar) || !/\.(png|json)$/i.test(avatar)) {
                        return response.status(400).send({ message: `Invalid avatar filename: ${avatar}` });
                    }
                }
                targetAvatars = avatars;
            } else {
                // Empty array → scan all characters in the directory
                targetAvatars = await findPngFilesRecursiveAsync(request.user.directories.characters);
            }

            const updated = [];
            const skipped = [];
            const failed = [];

            /**
             * Process a single character in bulk: read, filter, merge, validate, write.
             * @param {string} avatar Avatar filename
             */
            const processOne = async (avatar) => {
                const avatarPath = path.join(request.user.directories.characters, avatar);

                try {
                    /** @type {(character: object) => boolean} */
                    let shouldSkip = () => false;

                    // Apply optional server-side filter before updating the card
                    if (filter && typeof filter.path === 'string') {
                        shouldSkip = (character) => {
                            const value = _.get(character, filter.path);
                            return value === undefined;
                        };
                    }

                    const result = await mergeCharacterUpdate(avatarPath, avatar, data, request, shouldSkip);
                    if (result.ok) {
                        updated.push(avatar);
                        // mergeCharacterUpdate wrote via writeCharacterData, which already invalidated
                        // the index entry for this avatar; nothing more to do here.
                    } else if (result.skipped) {
                        skipped.push(avatar);
                    } else {
                        console.warn(`Bulk merge failed for ${avatar}:`, result.error);
                        failed.push(avatar);
                    }
                } catch (error) {
                    console.error(`Bulk merge failed for ${avatar}:`, error);
                    failed.push(avatar);
                }
            };

            // Process in parallel with a concurrency limit
            for (let i = 0; i < targetAvatars.length; i += BULK_MERGE_CONCURRENCY) {
                const batch = targetAvatars.slice(i, i + BULK_MERGE_CONCURRENCY);
                await Promise.allSettled(batch.map(processOne));
            }

            return response.send({ updated, skipped, failed });
        }

        // ── Single mode (default behavior) ───────────────────────
        const update = request.body;
        const avatarPath = path.join(request.user.directories.characters, update.avatar);

        const result = await mergeCharacterUpdate(avatarPath, update.avatar, update, request);
        if (result.ok) {
            response.sendStatus(200);
        } else {
            console.warn(result.error);
            response.status(400).send({ message: `Validation failed for ${update.avatar}`, error: result.error });
        }
    } catch (exception) {
        response.status(500).send({ message: 'Unexpected error while saving character.', error: exception.toString() });
    }
});

router.post('/delete', validateAvatarUrlMiddleware, async function (request, response) {
    if (!request.body || !request.body.avatar_url) {
        return response.sendStatus(400);
    }

    if (!isPathSafe(request.user.directories.characters, request.body.avatar_url)) {
        console.error('Path traversal prevented');
        return response.sendStatus(403);
    }

    const avatarPath = path.join(request.user.directories.characters, request.body.avatar_url);
    if (!fs.existsSync(avatarPath)) {
        return response.sendStatus(400);
    }

    await fsPromises.unlink(avatarPath);
    invalidateDirListCache(request.user.directories.characters);
    invalidateThumbnail(request.user.directories, 'avatar', request.body.avatar_url);

    // Clear the memory cache and schedule disk-cache cleanup for the deleted card.
    for (const key of memoryCache.keys()) {
        if (key.startsWith(avatarPath)) {
            memoryCache.delete(key);
            break;
        }
    }
    if (useDiskCache) {
        diskCache.syncQueue.add(request.user.profile.handle);
    }

    // Remove the deleted card from the index so it doesn't linger until the next /all prune.
    if (isShallowIndexActive()) {
        characterIndex.delete(request.user.profile.handle, request.body.avatar_url);
        // markDirty already called by delete(); debounced async flush will persist.
    }
    let dir_name = (request.body.avatar_url.replace(/\.(png|json)$/i, ''));

    if (!dir_name.length) {
        console.error('Malicious dirname prevented');
        return response.sendStatus(403);
    }

    if (request.body.delete_chats == true) {
        try {
            await fs.promises.rm(path.join(request.user.directories.chats, dir_name), { recursive: true, force: true });
        } catch (err) {
            console.error(err);
            return response.sendStatus(500);
        }
    }

    return response.sendStatus(200);
});

/**
 * HTTP POST endpoint for the "/api/characters/all" route.
 *
 * This endpoint is responsible for reading character files from the `charactersPath` directory,
 * parsing character data, calculating stats for each character and responding with the data.
 * Stats are calculated only on the first run, on subsequent runs the stats are fetched from
 * the `charStats` variable.
 * The stats are calculated by the `calculateStats` function.
 * The characters are processed by the `processCharacter` function.
 *
 * @param  {import("express").Request} request The HTTP request object.
 * @param  {import("express").Response} response The HTTP response object.
 * @return {void}
 */
router.post('/all', async function (request, response) {
    try {
        const pngFiles = await findPngFilesRecursiveAsync(request.user.directories.characters);
        if (shouldUseShallowCharacters(pngFiles.length)) {
            // Fast path: serve the character list from the on-disk index, only parsing PNG files
            // whose fingerprint changed. Falls back to full parsing for cache misses.
            const data = await processCharacterList(pngFiles, request.user.directories, request.user.profile.handle);
            return response.send(data);
        }
        const processingPromises = pngFiles.map(file => processCharacter(file, request.user.directories, { shallow: false }));
        const data = (await Promise.all(processingPromises)).filter(c => c.name);
        try {
            return response.send(data);
        } catch (err) {
            if (!(err instanceof RangeError)) {
                throw err;
            }
            // Serializing the full list can exceed V8's max string length on huge libraries.
            // Fall back to the shallow list instead of failing; the client loads the full
            // card on demand when a character is selected.
            console.warn('Character list too large to serialize; falling back to shallow characters. Set performance.lazyLoadCharacters to true (or lower performance.lazyLoadCharactersThreshold in auto mode) in config.yaml to use the fast path directly.', err);
        }
        const shallowData = await processCharacterList(pngFiles, request.user.directories, request.user.profile.handle);
        return response.send(shallowData);
    } catch (err) {
        console.error(err);
        const isRangeError = err instanceof RangeError;
        response.status(500).send({ overflow: isRangeError, error: true });
    }
});

router.post('/get', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body) return response.sendStatus(400);
        const item = request.body.avatar_url;
        const filePath = path.join(request.user.directories.characters, item);

        if (!fs.existsSync(filePath)) {
            return response.sendStatus(404);
        }

        const data = await processCharacter(item, request.user.directories, { shallow: false });

        return response.send(data);
    } catch (err) {
        console.error(err);
        response.sendStatus(500);
    }
});

router.post('/chats', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body) return response.sendStatus(400);

        const characterDirectory = (request.body.avatar_url).replace(/\.(png|json)$/i, '');
        const chatsDirectory = path.join(request.user.directories.chats, characterDirectory);

        if (!fs.existsSync(chatsDirectory)) {
            return response.send({ error: true });
        }

        const files = await fsPromises.readdir(chatsDirectory, { withFileTypes: true });
        const jsonFiles = files.filter(file => file.isFile() && path.extname(file.name) === '.jsonl').map(file => file.name);

        if (jsonFiles.length === 0) {
            return response.send([]);
        }

        if (request.body.simple) {
            return response.send(jsonFiles.map(file => ({ file_name: file, file_id: path.parse(file).name })));
        }

        const jsonFilesPromise = jsonFiles.map((file) => {
            const withMetadata = !!request.body.metadata;
            const pathToFile = path.join(request.user.directories.chats, characterDirectory, file);
            return getChatInfo(pathToFile, {}, withMetadata);
        });

        const chatData = (await Promise.allSettled(jsonFilesPromise)).filter(x => x.status === 'fulfilled').map(x => x.value);
        const validFiles = chatData.filter(i => i.file_name);

        return response.send(validFiles);
    } catch (error) {
        console.error(error);
        return response.send({ error: true });
    }
});

/**
 * Gets the name for the uploaded PNG file.
 * @param {string} file File name
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @returns {string} - The name for the uploaded PNG file
 */
function getPngName(file, directories) {
    file = sanitize(file);
    return getUniqueName(file, (name) => fs.existsSync(path.join(directories.characters, `${name}.png`))
        || fs.existsSync(path.join(directories.characters, `${name}.json`)),
        { nameBuilder: (base, i) => i === 0 ? base : `${base}${i}`, startIndex: 0, maxTries: 10000 }) ?? file;
}

/**
 * Gets the preserved name for the uploaded file if the request is valid.
 * @param {import("express").Request} request - Express request object
 * @returns {string | undefined} - The preserved name if the request is valid, otherwise undefined
 */
function getPreservedName(request) {
    return typeof request.body.preserved_name === 'string' && request.body.preserved_name.length > 0
        ? path.parse(request.body.preserved_name).name
        : undefined;
}

router.post('/import', async function (request, response) {
    if (!request.body || !request.file) return response.sendStatus(400);

    const uploadPath = path.join(request.file.destination, request.file.filename);
    const format = request.body.file_type;
    const preservedFileName = getPreservedName(request);

    const formatImportFunctions = {
        'yaml': importFromYaml,
        'yml': importFromYaml,
        'json': importFromJson,
        'png': importFromPng,
        'charx': importFromCharX,
        'byaf': importFromByaf,
    };

    try {
        const importFunction = formatImportFunctions[format];

        if (!importFunction) {
            throw new Error(`Unsupported format: ${format}`);
        }

        const fileName = await importFunction(uploadPath, { request, response }, preservedFileName);

        if (!fileName) {
            console.warn('Failed to import character');
            return response.sendStatus(400);
        }

        if (preservedFileName) {
            invalidateThumbnail(request.user.directories, 'avatar', `${preservedFileName}.png`);
        }

        response.send({ file_name: fileName });
    } catch (err) {
        console.error(err);
        response.send({ error: true });
    }
});

router.post('/duplicate', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body.avatar_url) {
            console.warn('avatar URL not found in request body');
            console.debug(request.body);
            return response.sendStatus(400);
        }
        let filename = path.join(request.user.directories.characters, request.body.avatar_url);
        if (!fs.existsSync(filename) || !isPathSafe(request.user.directories.characters, request.body.avatar_url)) {
            console.error('file for dupe not found', filename);
            return response.sendStatus(404);
        }
        let suffix = 1;
        let newFilename = filename;

        // If filename ends with a _number, increment the number
        const nameParts = path.basename(filename, path.extname(filename)).split('_');
        const lastPart = nameParts[nameParts.length - 1];

        let baseName;

        if (!isNaN(Number(lastPart)) && nameParts.length > 1) {
            suffix = parseInt(lastPart) + 1;
            baseName = nameParts.slice(0, -1).join('_'); // construct baseName without suffix
        } else {
            baseName = nameParts.join('_'); // original filename is completely the baseName
        }

        newFilename = path.join(request.user.directories.characters, `${baseName}_${suffix}${path.extname(filename)}`);

        while (fs.existsSync(newFilename)) {
            let suffixStr = '_' + suffix;
            newFilename = path.join(request.user.directories.characters, `${baseName}${suffixStr}${path.extname(filename)}`);
            suffix++;
        }

        await fsPromises.copyFile(filename, newFilename);
        invalidateDirListCache(request.user.directories.characters);
        console.info(`${filename} was copied to ${newFilename}`);

        // The duplicated card has a fresh mtime, so the index will treat it as a miss and parse it
        // on the next /all. Mark dirty to ensure the dirty flag is flushed even if no other mutation
        // follows, so prune() can't race the new entry on a crash.
        if (isShallowIndexActive()) {
            characterIndex.markDirty(request.user.profile.handle);
            // No flushSync — debounced async flush will persist the dirty flag.
        }
        response.send({ path: path.parse(newFilename).base });
    } catch (error) {
        console.error(error);
        return response.send({ error: true });
    }
});

router.post('/export', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body.format || !request.body.avatar_url) {
            return response.sendStatus(400);
        }

        const charactersRoot = path.resolve(request.user.directories.characters);
        let filename;
        try {
            filename = resolveInside(charactersRoot, request.body.avatar_url);
        } catch {
            return response.sendStatus(403);
        }

        if (!fs.existsSync(filename)) {
            return response.sendStatus(404);
        }

        switch (request.body.format) {
            case 'png': {
                const isJsonCard = isJsonCharacterFile(filename);
                let rawBuffer;
                let rawData;
                if (isJsonCard) {
                    // JSON cards have no artwork: export them inside the default PNG avatar.
                    rawData = await readCharacterData(filename);
                    if (rawData === undefined) return response.sendStatus(400);
                    rawBuffer = await fsPromises.readFile(DEFAULT_AVATAR_FILE);
                } else {
                    rawBuffer = await fsPromises.readFile(filename);
                    rawData = read(rawBuffer);
                }
                const mutatedData = mutateJsonString(rawData, unsetPrivateFields);
                const mutatedBuffer = write(rawBuffer, mutatedData);
                const contentType = isJsonCard ? 'image/png' : (mime.lookup(filename) || 'image/png');
                const downloadName = isJsonCard
                    ? path.basename(filename).replace(/\.json$/i, '.png')
                    : path.basename(filename);
                response.setHeader('Content-Type', contentType);
                response.setHeader('Content-Disposition', `attachment; filename="${encodeURI(downloadName)}"`);
                return response.send(mutatedBuffer);
            }
            case 'json': {
                try {
                    const json = await readCharacterData(filename);
                    if (json === undefined) return response.sendStatus(400);
                    const jsonObject = getCharaCardV2(JSON.parse(json), request.user.directories);
                    unsetPrivateFields(jsonObject);
                    return response.type('json').send(JSON.stringify(jsonObject, null, 4));
                } catch {
                    return response.sendStatus(400);
                }
            }
        }

        return response.sendStatus(400);
    } catch (err) {
        console.error('Character export failed', err);
        response.sendStatus(500);
    }
});

// Maximum number of characters allowed in a single batch export. Prevents OOM on
// low-RAM devices by capping the per-request ZIP size. Configurable via config.yaml.
const BATCH_EXPORT_LIMIT = getConfigValue('performance.batchExportLimit', 500, 'number');

/**
 * HTTP POST endpoint for the "/api/characters/export/batch" route.
 *
 * Streams a ZIP archive containing multiple character cards. Each character's
 * subdirectory path is preserved inside the archive (e.g. "folder/name.png").
 *
 * Unlike the single-export `/export`, this endpoint uses archiver to pipe the
 * ZIP stream directly to the HTTP response without buffering all cards in memory,
 * making it safe for large batches on low-RAM devices. Card reads are concurrency-
 * limited via `characterListConcurrency` (Android default 8, desktop 32).
 *
 * @param {import('express').Request} request
 * @param {import('express').Response} response
 */
router.post('/export/batch', async function (request, response) {
    try {
        if (!request.body || !request.body.avatars || !Array.isArray(request.body.avatars) || !request.body.format) {
            return response.sendStatus(400);
        }

        const format = request.body.format;
        const avatars = request.body.avatars;

        if (format !== 'png' && format !== 'json') {
            return response.status(400).send({ error: 'Unsupported format. Use "png" or "json".' });
        }

        if (avatars.length === 0) {
            return response.status(400).send({ error: 'No avatars provided.' });
        }

        if (avatars.length > BATCH_EXPORT_LIMIT) {
            return response.status(400).send({ error: `Too many characters. The limit is ${BATCH_EXPORT_LIMIT} per export.` });
        }

        // Validate all avatar paths up front so we can fail fast and avoid a partial ZIP.
        const charactersRoot = path.resolve(request.user.directories.characters);
        const validEntries = [];
        for (const avatar of avatars) {
            if (typeof avatar !== 'string') {
                console.warn(`Batch export: skipping unsafe avatar path: ${avatar}`);
                continue;
            }
            let filePath;
            try {
                filePath = resolveInside(charactersRoot, avatar);
            } catch {
                console.warn(`Batch export: skipping unsafe avatar path: ${avatar}`);
                continue;
            }
            if (!fs.existsSync(filePath)) {
                console.warn(`Batch export: skipping missing file: ${avatar}`);
                continue;
            }
            validEntries.push({ avatar, filePath });
        }

        if (validEntries.length === 0) {
            return response.status(400).send({ error: 'No valid character files to export.' });
        }

        // Set up streaming ZIP response
        const zipFileName = `characters_${humanizedDateTime()}.zip`;
        response.setHeader('Content-Type', 'application/zip');
        response.setHeader('Content-Disposition', `attachment; filename="${encodeURI(zipFileName)}"`);

        const archive = archiver('zip', { zlib: { level: 0 } }); // level 0 = store only, no CPU-heavy compression
        archive.on('error', (err) => {
            console.error('Batch export archive error:', err);
            // If headers not yet sent, return JSON error; otherwise the stream is already going.
            if (!response.headersSent) {
                response.status(500).send({ error: 'Failed to create archive.' });
            } else {
                response.destroy();
            }
        });
        archive.on('warning', (err) => console.warn('Batch export archive warning:', err));

        // Pipe archive to response — never buffer the whole ZIP in memory.
        archive.pipe(response);

        // Concurrency-limited card reading so we don't exhaust file descriptors or RAM
        // on low-end devices (Android/Termux).
        await mapWithConcurrency(validEntries, characterListConcurrency, async ({ avatar, filePath }) => {
            try {
                if (format === 'png') {
                    const isJsonCard = isJsonCharacterFile(filePath);
                    let rawBuffer;
                    let rawData;
                    if (isJsonCard) {
                        rawData = await readCharacterData(filePath);
                        if (rawData === undefined) {
                            console.warn(`Batch export: no character data in ${avatar}, skipping.`);
                            return;
                        }
                        rawBuffer = await fsPromises.readFile(DEFAULT_AVATAR_FILE);
                    } else {
                        rawBuffer = await fsPromises.readFile(filePath);
                        rawData = read(rawBuffer);
                    }
                    const mutatedData = mutateJsonString(rawData, unsetPrivateFields);
                    const mutatedBuffer = write(rawBuffer, mutatedData);
                    // Preserve subdirectory structure in the archive entry name.
                    const entryName = isJsonCard ? avatar.replace(/\.json$/i, '.png') : avatar;
                    archive.append(mutatedBuffer, { name: entryName });
                } else {
                    // json format
                    const json = await readCharacterData(filePath);
                    if (json === undefined) {
                        console.warn(`Batch export: no character data in ${avatar}, skipping.`);
                        return;
                    }
                    const jsonObject = getCharaCardV2(JSON.parse(json), request.user.directories);
                    unsetPrivateFields(jsonObject);
                    const jsonString = JSON.stringify(jsonObject, null, 4);
                    const jsonName = avatar.replace(/\.(png|json)$/i, '.json');
                    archive.append(jsonString, { name: jsonName });
                }
            } catch (err) {
                console.error(`Batch export: failed to process ${avatar}:`, err);
            }
        });

        await archive.finalize();
    } catch (err) {
        console.error('Batch character export failed', err);
        if (!response.headersSent) {
            response.status(500).send({ error: 'Batch export failed.' });
        }
    }
});
