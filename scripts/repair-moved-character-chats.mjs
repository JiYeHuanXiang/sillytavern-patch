#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import { read as readCardMetadata } from '../src/character-card-parser.js';
import { buildConflictChatName, formatTimestamp, makeUniqueName, planChatFileMerge } from '../src/character-move.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_DATA_DIR = path.resolve(path.dirname(SCRIPT_PATH), '..', 'data', 'default-user');

/**
 * @typedef {object} RepairOptions
 * @property {string} data Path to the user data directory.
 * @property {boolean} apply Whether to apply the migration.
 * @property {boolean} yes Skip the interactive confirmation.
 * @property {boolean} json Print the report as JSON.
 * @property {boolean} verbose Print every mapping.
 * @property {boolean} help Show help.
 * @property {string|null} backup Backup directory override.
 * @property {string|null} journal Journal path override.
 * @property {string|null} rollback Journal to roll back.
 * @property {string|null} report Write the JSON report to this file.
 */

/**
 * @typedef {object} ChatOperation
 * @property {string} from Absolute source file path.
 * @property {string} to Absolute target file path.
 */

/**
 * @typedef {object} MappingPlan
 * @property {string} oldDir Chat directory relative to chats/.
 * @property {string} cardPath Character card path relative to characters/.
 * @property {string} targetDir Target chat directory relative to chats/.
 * @property {string} sourceDirAbs Absolute source directory.
 * @property {string} targetDirAbs Absolute target directory.
 * @property {ChatOperation[]} ops File operations to perform.
 * @property {Array<{ from: string, to: string }>} conflicts Conflicting files that will be renamed.
 * @property {string} [skipped] Reason the mapping cannot be applied automatically.
 */

/**
 * Prints the CLI help.
 */
function printHelp() {
    console.log(`用法: node scripts/repair-moved-character-chats.mjs [选项]

扫描 chats/ 下找不到对应角色卡的聊天目录，按文件名匹配到已被移动到
子目录的角色卡，并把聊天迁移到新的相对路径。

选项:
  --data <目录>       用户数据目录（默认 data/default-user）
  --dry-run          只输出报告，不改动磁盘（默认）
  --apply            执行迁移（先备份并逐文件校验 sha256；中断后可安全重跑）
  --backup <目录>    备份根目录（默认 <data>/_repair-backups/<时间戳>）
  --journal <文件>   journal 路径（默认 <backup>/journal.json）
  --rollback <文件>  按 journal 逆序撤销一次迁移
  --yes              跳过交互确认（仅用于 --apply）
  --json             以 JSON 输出报告
  --report <文件>    把 JSON 报告写到指定文件
  --verbose          打印每一条映射
  --help, -h         显示帮助

注意: 执行 --apply 前请关闭 SillyTavern，并先备份 data/default-user。`);
}

/**
 * Parses CLI arguments.
 *
 * @param {string[]} argv Process arguments (without node and script).
 * @returns {RepairOptions} Parsed options.
 */
function parseArgs(argv) {
    /** @type {RepairOptions} */
    const options = {
        data: DEFAULT_DATA_DIR,
        apply: false,
        yes: false,
        json: false,
        verbose: false,
        help: false,
        backup: null,
        journal: null,
        rollback: null,
        report: null,
    };

    const readValue = (index, flag) => {
        const value = argv[index];
        if (!value || value.startsWith('-')) {
            throw new Error(`选项 ${flag} 需要一个值。`);
        }
        return value;
    };

    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];

        switch (argument) {
            case '--data':
                options.data = path.resolve(readValue(++index, argument));
                break;
            case '--dry-run':
                options.apply = false;
                break;
            case '--apply':
                options.apply = true;
                break;
            case '--backup':
                options.backup = path.resolve(readValue(++index, argument));
                break;
            case '--journal':
                options.journal = path.resolve(readValue(++index, argument));
                break;
            case '--rollback':
                options.rollback = path.resolve(readValue(++index, argument));
                break;
            case '--report':
                options.report = path.resolve(readValue(++index, argument));
                break;
            case '--yes':
                options.yes = true;
                break;
            case '--json':
                options.json = true;
                break;
            case '--verbose':
                options.verbose = true;
                break;
            case '--help':
            case '-h':
                options.help = true;
                break;
            default:
                throw new Error(`未知选项: ${argument}`);
        }
    }

    return options;
}

/**
 * Converts a path to forward slashes.
 *
 * @param {string} value Path.
 * @returns {string} POSIX-style path.
 */
function toPosix(value) {
    return value.replace(/\\/g, '/');
}

/**
 * Recursively lists character card files (.png / .json) under a directory.
 *
 * @param {string} root Root directory.
 * @returns {string[]} Relative paths with forward slashes.
 */
function walkPngFiles(root) {
    const result = [];

    const walk = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            if (entry.name === '.mimosa') {
                continue;
            }

            const fullPath = path.join(current, entry.name);
            if (entry.isDirectory()) {
                walk(fullPath);
            } else if (entry.isFile() && /\.(png|json)$/i.test(entry.name)) {
                result.push(toPosix(path.relative(root, fullPath)));
            }
        }
    };

    walk(root);
    return result;
}

/**
 * Recursively lists chat directories that directly contain .jsonl files.
 *
 * @param {string} root Chats directory.
 * @returns {string[]} Relative directory paths with forward slashes.
 */
function walkChatDirs(root) {
    const result = [];

    const walk = current => {
        const entries = fs.readdirSync(current, { withFileTypes: true });
        const hasJsonl = entries.some(entry => entry.isFile() && entry.name.endsWith('.jsonl'));
        const relative = toPosix(path.relative(root, current));

        if (hasJsonl && relative) {
            result.push(relative);
        }

        for (const entry of entries) {
            if (entry.isDirectory()) {
                walk(path.join(current, entry.name));
            }
        }
    };

    walk(root);
    return result;
}

/**
 * Checks whether a PNG contains character card metadata.
 *
 * @param {string} filePath Absolute path to the PNG.
 * @returns {boolean} True when the PNG is a character card.
 */
function isCharacterCard(filePath) {
    try {
        const metadata = readCardMetadata(fs.readFileSync(filePath));
        const card = JSON.parse(metadata);
        return Boolean(card?.name || card?.data?.name);
    } catch {
        return false;
    }
}

/**
 * Plans the file operations for one orphan chat directory.
 *
 * @param {{ oldDir: string, cardPath: string, cardInternal: string }} mapping Mapping candidate.
 * @param {string} chatsDir Absolute chats directory.
 * @param {string} timestamp Timestamp used for conflict names.
 * @param {string[]|null} [targetFilesOverride] Files already planned for this target.
 * @returns {MappingPlan} Planned operations.
 */
function planMapping(mapping, chatsDir, timestamp, targetFilesOverride = null) {
    const sourceDirAbs = path.join(chatsDir, mapping.oldDir);
    const targetDirAbs = path.join(chatsDir, mapping.cardInternal);
    const sourceEntries = fs.readdirSync(sourceDirAbs, { withFileTypes: true });

    if (sourceEntries.some(entry => entry.isDirectory())) {
        return {
            oldDir: mapping.oldDir,
            cardPath: mapping.cardPath,
            targetDir: mapping.cardInternal,
            sourceDirAbs,
            targetDirAbs,
            ops: [],
            conflicts: [],
            skipped: '聊天目录包含子目录',
        };
    }

    let targetEntries = [];
    if (fs.existsSync(targetDirAbs)) {
        targetEntries = fs.readdirSync(targetDirAbs, { withFileTypes: true });
        if (targetEntries.some(entry => entry.isDirectory())) {
            return {
                oldDir: mapping.oldDir,
                cardPath: mapping.cardPath,
                targetDir: mapping.cardInternal,
                sourceDirAbs,
                targetDirAbs,
                ops: [],
                conflicts: [],
                skipped: '目标聊天目录包含子目录',
            };
        }
    }

    const sourceFiles = sourceEntries.filter(entry => entry.isFile()).map(entry => entry.name);
    const targetFiles = targetFilesOverride ?? targetEntries.filter(entry => entry.isFile()).map(entry => entry.name);
    const merge = planChatFileMerge(sourceFiles, targetFiles, timestamp);
    const ops = [];

    for (const file of merge.move) {
        ops.push({ from: path.join(sourceDirAbs, file), to: path.join(targetDirAbs, file) });
    }

    for (const entry of merge.rename) {
        ops.push({ from: path.join(sourceDirAbs, entry.from), to: path.join(targetDirAbs, entry.to) });
    }

    return {
        oldDir: mapping.oldDir,
        cardPath: mapping.cardPath,
        targetDir: mapping.cardInternal,
        sourceDirAbs,
        targetDirAbs,
        ops,
        conflicts: merge.rename,
        plannedNames: [
            ...merge.move,
            ...merge.rename.map(entry => entry.to),
        ],
    };
}

/**
 * Analyzes the data directory and builds a migration plan (dry-run).
 *
 * @param {string} dataDir User data directory.
 * @param {{ timestamp?: string }} [options] Analysis options.
 * @returns {object} Analysis result with mappings and statistics.
 */
export function analyzeData(dataDir, { timestamp = formatTimestamp() } = {}) {
    const resolvedDataDir = path.resolve(dataDir);
    const charsDir = path.join(resolvedDataDir, 'characters');
    const chatsDir = path.join(resolvedDataDir, 'chats');

    for (const required of [charsDir, chatsDir]) {
        if (!fs.existsSync(required) || !fs.statSync(required).isDirectory()) {
            throw new Error(`目录不存在: ${required}`);
        }
    }

    const pngFiles = walkPngFiles(charsDir);
    const cardRelSet = new Set(pngFiles.map(file => file.replace(/\.(png|json)$/i, '')));
    const chatDirs = walkChatDirs(chatsDir);
    const orphanDirs = chatDirs.filter(dir => !cardRelSet.has(dir));
    const orphanBasenames = new Set(orphanDirs.map(dir => path.posix.basename(dir)));

    /** @type {Map<string, Array<{ rel: string, internal: string, abs: string }>>} */
    const candidatesByBasename = new Map();
    for (const rel of pngFiles) {
        const basename = path.posix.basename(rel).replace(/\.(png|json)$/i, '');
        if (!orphanBasenames.has(basename)) {
            continue;
        }

        if (!candidatesByBasename.has(basename)) {
            candidatesByBasename.set(basename, []);
        }

        candidatesByBasename.get(basename).push({
            rel,
            internal: rel.replace(/\.(png|json)$/i, ''),
            abs: path.join(charsDir, rel),
        });
    }

    const mappings = [];
    const ambiguous = [];
    const unmatched = [];

    for (const oldDir of orphanDirs) {
        const basename = path.posix.basename(oldDir);
        const candidates = candidatesByBasename.get(basename) ?? [];
        const validCards = candidates.filter(candidate => isCharacterCard(candidate.abs));

        if (validCards.length === 0) {
            unmatched.push({ oldDir, reason: '没有同名的有效角色卡' });
            continue;
        }

        if (validCards.length > 1) {
            ambiguous.push({ oldDir, candidates: validCards.map(candidate => candidate.rel) });
            continue;
        }

        mappings.push({
            oldDir,
            cardPath: validCards[0].rel,
            cardInternal: validCards[0].internal,
        });
    }

    const plans = [];
    const skipped = [];
    const targetFilesByInternal = new Map();

    for (const mapping of mappings) {
        if (!targetFilesByInternal.has(mapping.cardInternal)) {
            const targetDirAbs = path.join(chatsDir, mapping.cardInternal);
            const files = fs.existsSync(targetDirAbs)
                ? fs.readdirSync(targetDirAbs, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name)
                : [];
            targetFilesByInternal.set(mapping.cardInternal, new Set(files));
        }

        const targetSet = targetFilesByInternal.get(mapping.cardInternal);
        const plan = planMapping(mapping, chatsDir, timestamp, [...targetSet]);

        if (plan.skipped) {
            skipped.push({ oldDir: plan.oldDir, targetDir: plan.targetDir, reason: plan.skipped });
        } else if (plan.ops.length > 0) {
            for (const name of plan.plannedNames) {
                targetSet.add(name);
            }
            plans.push(plan);
        }
    }

    const totalConflicts = plans.reduce((sum, plan) => sum + plan.conflicts.length, 0);
    const totalFiles = plans.reduce((sum, plan) => sum + plan.ops.length, 0);

    return {
        dataDir: resolvedDataDir,
        charsDir,
        chatsDir,
        timestamp,
        stats: {
            characters: pngFiles.length,
            chatDirs: chatDirs.length,
            exact: chatDirs.length - orphanDirs.length,
            orphan: orphanDirs.length,
            mapped: plans.length,
            files: totalFiles,
            conflicts: totalConflicts,
            ambiguous: ambiguous.length,
            unmatched: unmatched.length,
            skipped: skipped.length,
        },
        mappings: plans,
        ambiguous,
        unmatched,
        skipped,
    };
}

/**
 * Builds the serializable report for JSON output.
 *
 * @param {ReturnType<typeof analyzeData>} analysis Analysis result.
 * @returns {object} Report object with relative paths only.
 */
function buildReport(analysis) {
    return {
        dataDir: analysis.dataDir,
        timestamp: analysis.timestamp,
        stats: analysis.stats,
        mappings: analysis.mappings.map(plan => ({
            oldDir: plan.oldDir,
            targetDir: plan.targetDir,
            cardPath: plan.cardPath,
            files: plan.ops.length,
            conflicts: plan.conflicts,
        })),
        ambiguous: analysis.ambiguous,
        unmatched: analysis.unmatched,
        skipped: analysis.skipped,
    };
}

/**
 * Prints the human-readable report.
 *
 * @param {ReturnType<typeof analyzeData>} analysis Analysis result.
 * @param {RepairOptions} options CLI options.
 */
function printReport(analysis, options) {
    const { stats } = analysis;
    console.log(`[repair] 数据目录: ${analysis.dataDir}`);
    console.log(`[repair] 角色卡: ${stats.characters}，聊天目录: ${stats.chatDirs}（匹配 ${stats.exact}，孤立 ${stats.orphan}）`);
    console.log(`[repair] 可迁移: ${stats.mapped} 个目录 / ${stats.files} 个文件，其中冲突改名 ${stats.conflicts} 个`);
    console.log(`[repair] 同名卡不唯一: ${stats.ambiguous}，无同名卡: ${stats.unmatched}，需人工处理: ${stats.skipped}`);

    if (stats.conflicts > 0) {
        console.log('[repair] 冲突文件（目标目录现有文件不动，搬入文件改名）:');
        for (const plan of analysis.mappings) {
            for (const conflict of plan.conflicts) {
                console.log(`  ${plan.oldDir}/${conflict.from} -> ${plan.targetDir}/${conflict.to}`);
            }
        }
    }

    const linesToShow = options.verbose ? analysis.mappings.length : Math.min(analysis.mappings.length, 20);
    if (linesToShow > 0) {
        console.log(options.verbose ? '[repair] 全部映射:' : '[repair] 映射（前 20 条，使用 --verbose 查看全部）:');
        for (const plan of analysis.mappings.slice(0, linesToShow)) {
            console.log(`  ${plan.oldDir} -> ${plan.targetDir}（${plan.ops.length} 个文件）`);
        }
    }

    if (analysis.ambiguous.length > 0) {
        console.log('[repair] 同名卡不唯一，已跳过:');
        for (const item of analysis.ambiguous) {
            console.log(`  ${item.oldDir}（候选: ${item.candidates.join(', ')}）`);
        }
    }

    if (analysis.skipped.length > 0) {
        console.log('[repair] 需人工处理:');
        for (const item of analysis.skipped) {
            console.log(`  ${item.oldDir} -> ${item.targetDir}（${item.reason}）`);
        }
    }
}

/**
 * Recursively lists regular files under a directory.
 *
 * @param {string} root Root directory.
 * @returns {string[]} Absolute file paths.
 */
function listFilesRecursive(root) {
    const result = [];

    const walk = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const fullPath = path.join(current, entry.name);
            if (entry.isDirectory()) {
                walk(fullPath);
            } else if (entry.isFile()) {
                result.push(fullPath);
            }
        }
    };

    walk(root);
    return result;
}

/**
 * Computes a sha256 hash for a file.
 *
 * @param {string} filePath File path.
 * @returns {string} Hex digest.
 */
function hashFile(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * Summarizes every file under a directory by relative path, size and hash.
 *
 * @param {string} root Directory to summarize.
 * @returns {Map<string, { size: number, hash: string }>} File metadata.
 */
function summarizeDirectory(root) {
    const result = new Map();

    for (const file of listFilesRecursive(root)) {
        const relativePath = toPosix(path.relative(root, file));
        result.set(relativePath, {
            size: fs.statSync(file).size,
            hash: hashFile(file),
        });
    }

    return result;
}

/**
 * Compares a source directory summary with its backup.
 *
 * @param {Map<string, { size: number, hash: string }>} source Source summary.
 * @param {Map<string, { size: number, hash: string }>} backup Backup summary.
 * @returns {boolean} True when every file matches by path, size and hash.
 */
function summariesMatch(source, backup) {
    if (source.size !== backup.size) {
        return false;
    }

    for (const [relativePath, metadata] of source) {
        const backupMetadata = backup.get(relativePath);
        if (!backupMetadata || backupMetadata.size !== metadata.size || backupMetadata.hash !== metadata.hash) {
            return false;
        }
    }

    return true;
}

/**
 * Writes the journal atomically.
 *
 * @param {string} filePath Journal path.
 * @param {object} data Journal data.
 */
function writeJsonAtomic(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(temporaryPath, filePath);
}

/**
 * Moves a file, falling back to copy+unlink across devices.
 *
 * @param {string} from Source path.
 * @param {string} to Target path.
 */
function moveFile(from, to) {
    try {
        fs.renameSync(from, to);
    } catch (error) {
        if (error.code === 'EXDEV') {
            fs.copyFileSync(from, to);
            fs.unlinkSync(from);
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
 * Applies a migration plan: backs up affected directories, writes a journal and
 * moves the chat files.
 *
 * @param {ReturnType<typeof analyzeData>} analysis Analysis result.
 * @param {{ backupRoot?: string, journalPath?: string, confirm?: () => Promise<boolean>, logger?: (message: string) => void }} [options] Apply options.
 * @returns {Promise<object>} Apply summary.
 */
export async function applyPlan(analysis, { backupRoot, journalPath, confirm, logger = console.log } = {}) {
    const plans = analysis.mappings.filter(plan => plan.ops.length > 0);

    if (plans.length === 0) {
        logger('[repair] 没有需要迁移的聊天，未改动任何文件。');
        return { applied: 0, cancelled: false };
    }

    if (confirm && !(await confirm())) {
        logger('[repair] 已取消，未改动任何文件。');
        return { applied: 0, cancelled: true };
    }

    const resolvedBackupRoot = backupRoot ?? path.join(analysis.dataDir, '_repair-backups', analysis.timestamp.replace(/[ :]/g, '-'));
    const resolvedJournalPath = journalPath ?? path.join(resolvedBackupRoot, 'journal.json');

    // Back up every source directory before touching anything.
    fs.mkdirSync(resolvedBackupRoot, { recursive: true });
    for (const plan of plans) {
        const backupDir = path.join(resolvedBackupRoot, 'chats', plan.oldDir);
        fs.cpSync(plan.sourceDirAbs, backupDir, { recursive: true });

        const sourceSummary = summarizeDirectory(plan.sourceDirAbs);
        const backupSummary = summarizeDirectory(backupDir);
        if (!summariesMatch(sourceSummary, backupSummary)) {
            throw new Error(`备份校验失败: ${plan.oldDir}`);
        }
    }

    const journal = {
        version: 1,
        createdAt: new Date().toISOString(),
        dataDir: analysis.dataDir,
        backupRoot: resolvedBackupRoot,
        status: 'pending',
        operations: plans.flatMap(plan => plan.ops.map(op => ({
            from: toPosix(path.relative(analysis.chatsDir, op.from)),
            to: toPosix(path.relative(analysis.chatsDir, op.to)),
        }))),
    };
    writeJsonAtomic(resolvedJournalPath, journal);

    let applied = 0;
    try {
        for (const plan of plans) {
            for (const op of plan.ops) {
                const sourceExists = fs.existsSync(op.from);

                // A previous attempt may have already moved this file before it
                // was interrupted; the journal still lists it, so skipping keeps
                // --apply safely re-runnable.
                if (!sourceExists && fs.existsSync(op.to)) {
                    continue;
                }
                if (!sourceExists) {
                    throw new Error(`源文件不存在: ${op.from}`);
                }

                // Several source directories can map to the same card. If a
                // previous mapping in this run already placed a same-named file,
                // keep both by renaming the incoming history.
                let targetPath = op.to;
                if (fs.existsSync(targetPath)) {
                    const targetDir = path.dirname(targetPath);
                    const conflictName = makeUniqueName(
                        buildConflictChatName(path.basename(targetPath), formatTimestamp()),
                        candidate => fs.existsSync(path.join(targetDir, candidate)),
                    );
                    targetPath = path.join(targetDir, conflictName);
                }

                fs.mkdirSync(path.dirname(targetPath), { recursive: true });
                moveFile(op.from, targetPath);

                if (targetPath !== op.to) {
                    const relativeFrom = toPosix(path.relative(analysis.chatsDir, op.from));
                    const relativePlannedTo = toPosix(path.relative(analysis.chatsDir, op.to));
                    const journalOperation = journal.operations.find(operation => operation.from === relativeFrom && operation.to === relativePlannedTo);
                    if (journalOperation) {
                        journalOperation.to = toPosix(path.relative(analysis.chatsDir, targetPath));
                    }
                    op.to = targetPath;
                    writeJsonAtomic(resolvedJournalPath, journal);
                }

                applied++;
            }

            removeEmptyDirsUpTo(plan.sourceDirAbs, analysis.chatsDir);
            journal.status = 'in-progress';
            journal.applied = applied;
            writeJsonAtomic(resolvedJournalPath, journal);
        }

        journal.status = 'done';
        journal.applied = applied;
        journal.finishedAt = new Date().toISOString();
        writeJsonAtomic(resolvedJournalPath, journal);
    } catch (error) {
        journal.status = 'failed';
        journal.applied = applied;
        journal.error = String(error?.message ?? error);
        writeJsonAtomic(resolvedJournalPath, journal);
        throw error;
    }

    logger(`[repair] 已迁移 ${applied} 个文件。`);
    logger(`[repair] 备份: ${resolvedBackupRoot}`);
    logger(`[repair] journal: ${resolvedJournalPath}`);
    logger('[repair] 如需撤销，使用 --rollback <journal>。');

    return { applied, cancelled: false, backupRoot: resolvedBackupRoot, journalPath: resolvedJournalPath };
}

/**
 * Rolls back a previous migration using its journal.
 *
 * @param {string} journalPath Journal path.
 * @param {{ logger?: (message: string) => void }} [options] Rollback options.
 * @returns {object} Rollback summary.
 */
export function rollbackJournal(journalPath, { logger = console.log } = {}) {
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    const chatsDir = path.join(journal.dataDir, 'chats');
    let restored = 0;
    const skipped = [];

    for (const operation of [...journal.operations].reverse()) {
        const originalPath = path.join(chatsDir, operation.from);
        const currentPath = path.join(chatsDir, operation.to);

        if (!fs.existsSync(currentPath)) {
            if (fs.existsSync(originalPath)) {
                continue;
            }
            skipped.push({ operation, reason: '目标文件不存在' });
            continue;
        }

        if (fs.existsSync(originalPath)) {
            skipped.push({ operation, reason: '原路径已有同名文件' });
            continue;
        }

        fs.mkdirSync(path.dirname(originalPath), { recursive: true });
        moveFile(currentPath, originalPath);
        restored++;
        removeEmptyDirsUpTo(path.dirname(currentPath), chatsDir);
    }

    journal.status = 'rolled-back';
    journal.rolledBackAt = new Date().toISOString();
    writeJsonAtomic(journalPath, journal);

    logger(`[repair] 已恢复 ${restored} 个文件。`);
    if (skipped.length > 0) {
        logger(`[repair] 跳过 ${skipped.length} 个文件:`);
        for (const item of skipped) {
            logger(`  ${item.operation.to}: ${item.reason}`);
        }
    }

    return { restored, skipped };
}

/**
 * Interactive confirmation used by --apply.
 *
 * @returns {Promise<boolean>} Whether the user confirmed.
 */
async function confirmApply() {
    if (!process.stdin.isTTY) {
        throw new Error('非交互环境请显式传入 --yes，并确认 SillyTavern 已关闭。');
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = await rl.question('[repair] 请确认 SillyTavern 已关闭。输入 yes 继续，其它任意输入取消: ');
        return answer.trim().toLowerCase() === 'yes';
    } finally {
        rl.close();
    }
}

/**
 * CLI entry point.
 */
async function main() {
    const options = parseArgs(process.argv.slice(2));

    if (options.help) {
        printHelp();
        return;
    }

    if (options.rollback) {
        rollbackJournal(options.rollback);
        return;
    }

    const analysis = analyzeData(options.data);

    if (options.json) {
        console.log(JSON.stringify(buildReport(analysis), null, 2));
    } else {
        printReport(analysis, options);
    }

    if (options.report) {
        writeJsonAtomic(options.report, buildReport(analysis));
        console.log(`[repair] 报告已写入: ${options.report}`);
    }

    if (!options.apply) {
        console.log('[repair] 当前为 dry-run，未改动任何文件。确认无误后加 --apply 执行。');
        return;
    }

    await applyPlan(analysis, {
        backupRoot: options.backup ?? undefined,
        journalPath: options.journal ?? undefined,
        confirm: options.yes ? undefined : confirmApply,
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
    main().catch(error => {
        console.error(`[repair] 失败: ${error?.message ?? error}`);
        process.exitCode = 1;
    });
}
