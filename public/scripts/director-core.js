/**
 * Maximum length of a single director instruction.
 */
export const DIRECTOR_PROMPT_MAX_LENGTH = 2000;

/**
 * @typedef {'empty'|'generating'|'first_message'|'user_message'|'system_message'|'small_system'|'not_swipeable'|'not_latest_swipe'} DirectorTargetReason
 */

/**
 * @typedef {object} DirectorTarget
 * @property {boolean} ok
 * @property {number} [mesId]
 * @property {DirectorTargetReason} [reason]
 */

/**
 * Finds the last message the director is allowed to revise.
 * The first message belongs to the character card and is edited through the
 * character editor, not through a director instruction.
 * @param {ChatMessage[]} chat Chat messages.
 * @param {{ isGenerating?: boolean }} [options]
 * @returns {DirectorTarget}
 */
export function getDirectorTarget(chat, { isGenerating = false } = {}) {
    if (!Array.isArray(chat) || chat.length === 0) {
        return { ok: false, reason: 'empty' };
    }

    const mesId = chat.length - 1;
    const message = chat[mesId];

    if (!message || typeof message !== 'object') {
        return { ok: false, reason: 'empty' };
    }

    if (isGenerating) {
        return { ok: false, reason: 'generating' };
    }

    if (mesId === 0) {
        return { ok: false, reason: 'first_message' };
    }

    if (message.is_user) {
        return { ok: false, reason: 'user_message' };
    }

    if (message.is_system || message.extra?.type === 'narrator') {
        return { ok: false, reason: 'system_message' };
    }

    if (message.extra?.isSmallSys) {
        return { ok: false, reason: 'small_system' };
    }

    if (message.extra?.swipeable === false) {
        return { ok: false, reason: 'not_swipeable' };
    }

    if (Array.isArray(message.swipes) && message.swipes.length > 0 && Number(message.swipe_id ?? 0) !== message.swipes.length - 1) {
        return { ok: false, reason: 'not_latest_swipe' };
    }

    return { ok: true, mesId };
}

/**
 * Builds the one-time system instruction used for a director correction.
 * @param {object} options
 * @param {string} [options.name]
 * @param {string} [options.guideline]
 * @param {string} [options.suggestion]
 * @param {number} [options.maxLength]
 * @returns {string} Empty string when the suggestion is blank.
 */
export function buildDirectorPrompt({ name = '', guideline = '', suggestion = '', maxLength = DIRECTOR_PROMPT_MAX_LENGTH } = {}) {
    const instruction = String(suggestion ?? '').trim();

    if (!instruction) {
        return '';
    }

    const limit = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : DIRECTOR_PROMPT_MAX_LENGTH;
    const directorName = String(name ?? '').trim();
    const header = directorName
        ? `Director instruction from ${directorName} for the next reply:`
        : 'Director instruction for the next reply:';
    const guidelineText = String(guideline ?? '').trim();

    return [
        header,
        guidelineText,
        instruction.slice(0, limit),
        'End of director instruction.',
    ].filter(Boolean).join('\n');
}
