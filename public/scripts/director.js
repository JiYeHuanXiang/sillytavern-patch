import { characters, chat, isGenerating, saveSettingsDebounced, swipe } from '../script.js';
import { groups, is_group_generating, selected_group } from './group-chats.js';
import { power_user } from './power-user.js';
import { SWIPE_DIRECTION, SWIPE_SOURCE } from './constants.js';
import { DIRECTOR_PROMPT_MAX_LENGTH, buildDirectorPrompt, getDirectorTarget } from './director-core.js';
import { t } from './i18n.js';
import { SlashCommand } from './slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument } from './slash-commands/SlashCommandArgument.js';
import { SlashCommandParser } from './slash-commands/SlashCommandParser.js';

const DIRECTOR_DEFAULTS = Object.freeze({
    enabled: true,
    name: 'Director',
    guideline: '',
    allow_in_group: false,
});

/**
 * Returns the director settings, filling in missing values from defaults.
 * @returns {{ enabled: boolean, name: string, guideline: string, allow_in_group: boolean }}
 */
function getDirectorSettings() {
    if (!power_user.director || typeof power_user.director !== 'object') {
        power_user.director = { ...DIRECTOR_DEFAULTS };
    }

    const settings = power_user.director;

    if (typeof settings.enabled !== 'boolean') settings.enabled = DIRECTOR_DEFAULTS.enabled;
    if (typeof settings.name !== 'string') settings.name = DIRECTOR_DEFAULTS.name;
    if (typeof settings.guideline !== 'string') settings.guideline = DIRECTOR_DEFAULTS.guideline;
    if (typeof settings.allow_in_group !== 'boolean') settings.allow_in_group = DIRECTOR_DEFAULTS.allow_in_group;

    return settings;
}

/**
 * Whether a generation is actually running. Unlike isGenerating(), this does not
 * treat the chat input send lock as an active generation: slash commands run while
 * that lock is held and must still be able to schedule a swipe.
 * @returns {boolean}
 */
function isDirectorGenerationActive() {
    return document.body.dataset.generating === 'true' || is_group_generating;
}

/**
 * Maps a director target rejection reason to a user-facing message.
 * @param {string} reason
 * @returns {string}
 */
function getDirectorTargetError(reason) {
    switch (reason) {
        case 'empty':
            return t`There is no AI reply to revise yet.`;
        case 'generating':
            return t`Cannot use the director while a reply is being generated.`;
        case 'first_message':
            return t`The first message comes from the character card. Edit it in the character editor instead.`;
        case 'user_message':
            return t`The last message is yours. Generate an AI reply first.`;
        case 'system_message':
        case 'small_system':
            return t`The last message is a system message and cannot be revised.`;
        case 'not_swipeable':
            return t`The last message cannot be regenerated.`;
        case 'not_latest_swipe':
            return t`Return to the latest swipe before using the director.`;
        default:
            return t`The last message cannot be revised.`;
    }
}

/**
 * Finds the character id of the last speaker in a group chat.
 * @param {ChatMessage} message
 * @returns {number|undefined}
 */
function getGroupChidForMessage(message) {
    if (!selected_group || !message) {
        return undefined;
    }

    const avatar = message.original_avatar || message.force_avatar;
    if (avatar) {
        const chid = characters.findIndex(character => character?.avatar === avatar);
        if (chid !== -1) {
            return chid;
        }
    }

    const name = String(message.name ?? '');
    if (!name) {
        return undefined;
    }

    const chid = characters.findIndex(character => character?.name === name);
    return chid === -1 ? undefined : chid;
}

/**
 * Revises the last AI reply with a one-time director instruction.
 * @param {object} args Slash command named arguments.
 * @param {string} suggestion The director instruction.
 * @returns {Promise<string>}
 */
async function directorCallback(args, suggestion) {
    const settings = getDirectorSettings();

    if (!settings.enabled) {
        toastr.warning(t`Director is disabled in settings.`, t`Director`);
        return '';
    }

    if (selected_group && !settings.allow_in_group) {
        toastr.warning(t`Director is disabled in group chats. Enable it in Persona Management settings.`, t`Director`);
        return '';
    }

    const instruction = String(suggestion ?? '').trim();
    if (!instruction) {
        toastr.warning(t`Please provide a director instruction.`, t`Director`);
        return '';
    }

    const target = getDirectorTarget(chat, { isGenerating: isDirectorGenerationActive() });
    if (!target.ok) {
        toastr.warning(getDirectorTargetError(target.reason ?? ''), t`Director`);
        return '';
    }

    const prompt = buildDirectorPrompt({
        name: settings.name,
        guideline: settings.guideline,
        suggestion: instruction,
        maxLength: DIRECTOR_PROMPT_MAX_LENGTH,
    });

    if (!prompt) {
        toastr.warning(t`Please provide a director instruction.`, t`Director`);
        return '';
    }

    const mesId = target.mesId ?? chat.length - 1;
    const message = chat[mesId];
    const force_chid = getGroupChidForMessage(message);

    if (selected_group) {
        const group = groups.find(group => String(group.id) === String(selected_group));
        const speakerAvatar = message?.original_avatar;

        if (group && speakerAvatar && !group.members.includes(speakerAvatar)) {
            toastr.warning(t`The last speaker is no longer in this group.`, t`Director`);
            return '';
        }
    }

    // The chat input send path runs slash commands while the send lock is held.
    // Defer the swipe until that lock is released so the regeneration actually starts.
    setTimeout(async () => {
        const startedAt = Date.now();
        while (isGenerating() && Date.now() - startedAt < 10_000) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        if (isGenerating()) {
            toastr.warning(t`Cannot use the director while a reply is being generated.`, t`Director`);
            return;
        }

        if (chat.length !== mesId + 1 || chat[mesId] !== message) {
            toastr.warning(t`The chat changed before the director instruction could be applied.`, t`Director`);
            return;
        }

        toastr.info(t`Director instruction applied. Regenerating the last reply...`, t`Director`);

        try {
            await swipe(null, SWIPE_DIRECTION.RIGHT, {
                source: SWIPE_SOURCE.SLASH_COMMAND,
                forceMesId: mesId,
                quiet_prompt: prompt,
                quietToLoud: true,
                force_chid,
            });
        } catch (error) {
            console.error('Director regeneration failed', error);
            toastr.error(t`Failed to regenerate the last reply.`, t`Director`);
        }
    }, 1);

    return '';
}

/**
 * Registers the /director slash command.
 */
function registerDirectorSlashCommand() {
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'director',
        aliases: ['dr'],
        rawQuotes: true,
        callback: directorCallback,
        unnamedArgumentList: [
            new SlashCommandArgument('instruction', [ARGUMENT_TYPE.STRING], true),
        ],
        helpString: `
        <div>
            ${t`Revises the last AI reply with a one-time director instruction.`}
        </div>
        <div>
            ${t`The instruction is used only for the next generation and is never saved in the chat. The first message belongs to the character card and should be edited in the character editor.`}
        </div>
        <div>
            <strong>${t`Example:`}</strong>
            <pre><code>/director Do not reveal the letter yet.</code></pre>
        </div>
    `,
    }));
}

/**
 * Binds the director settings UI.
 */
function bindDirectorSettings() {
    const settings = getDirectorSettings();

    $('#director_enabled').prop('checked', settings.enabled).on('change', function () {
        getDirectorSettings().enabled = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
    });

    $('#director_allow_group').prop('checked', settings.allow_in_group).on('change', function () {
        getDirectorSettings().allow_in_group = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
    });

    $('#director_name').val(settings.name).on('input', function () {
        getDirectorSettings().name = String($(this).val() ?? '');
        saveSettingsDebounced();
    });

    $('#director_guideline').val(settings.guideline).on('input', function () {
        getDirectorSettings().guideline = String($(this).val() ?? '');
        saveSettingsDebounced();
    });
}

let directorInitialized = false;

/**
 * Initializes the director settings UI and slash command.
 */
export function initDirector() {
    if (directorInitialized) {
        return;
    }

    directorInitialized = true;
    getDirectorSettings();
    registerDirectorSlashCommand();
    bindDirectorSettings();
}
