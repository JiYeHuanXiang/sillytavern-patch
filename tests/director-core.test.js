import { describe, expect, test } from '@jest/globals';
import { buildDirectorPrompt, DIRECTOR_PROMPT_MAX_LENGTH, getDirectorTarget } from '../public/scripts/director-core.js';

const aiMessage = (extra = {}) => ({ mes: 'reply', is_user: false, is_system: false, extra });

describe('getDirectorTarget', () => {
    test('rejects an empty chat', () => {
        expect(getDirectorTarget([])).toEqual({ ok: false, reason: 'empty' });
    });

    test('rejects the first message from the character card', () => {
        expect(getDirectorTarget([aiMessage()])).toEqual({ ok: false, reason: 'first_message' });
    });

    test('rejects a user message', () => {
        const chat = [aiMessage(), { is_user: true, is_system: false, extra: {} }];
        expect(getDirectorTarget(chat)).toEqual({ ok: false, reason: 'user_message' });
    });

    test('rejects system messages', () => {
        const chat = [aiMessage(), { is_user: false, is_system: true, extra: {} }];
        expect(getDirectorTarget(chat)).toEqual({ ok: false, reason: 'system_message' });
    });

    test('rejects narrator messages', () => {
        const chat = [aiMessage(), aiMessage({ type: 'narrator' })];
        expect(getDirectorTarget(chat)).toEqual({ ok: false, reason: 'system_message' });
    });

    test('rejects small system messages', () => {
        const chat = [aiMessage(), aiMessage({ isSmallSys: true })];
        expect(getDirectorTarget(chat)).toEqual({ ok: false, reason: 'small_system' });
    });

    test('rejects messages that cannot be swiped', () => {
        const chat = [aiMessage(), aiMessage({ swipeable: false })];
        expect(getDirectorTarget(chat)).toEqual({ ok: false, reason: 'not_swipeable' });
    });

    test('rejects an older swipe', () => {
        const chat = [aiMessage(), { ...aiMessage(), swipes: ['first', 'second'], swipe_id: 0 }];
        expect(getDirectorTarget(chat)).toEqual({ ok: false, reason: 'not_latest_swipe' });
    });

    test('accepts the latest swipe', () => {
        const chat = [aiMessage(), { ...aiMessage(), swipes: ['first', 'second'], swipe_id: 1 }];
        expect(getDirectorTarget(chat)).toEqual({ ok: true, mesId: 1 });
    });

    test('rejects while a generation is running', () => {
        const chat = [aiMessage(), aiMessage()];
        expect(getDirectorTarget(chat, { isGenerating: true })).toEqual({ ok: false, reason: 'generating' });
    });

    test('accepts the last AI message', () => {
        const chat = [aiMessage(), aiMessage(), aiMessage()];
        expect(getDirectorTarget(chat)).toEqual({ ok: true, mesId: 2 });
    });
});

describe('buildDirectorPrompt', () => {
    test('includes the director name, guideline and suggestion', () => {
        const prompt = buildDirectorPrompt({
            name: 'Director',
            guideline: 'Keep the story on track.',
            suggestion: 'Do not reveal the letter yet.',
        });

        expect(prompt).toContain('Director instruction from Director for the next reply:');
        expect(prompt).toContain('Keep the story on track.');
        expect(prompt).toContain('Do not reveal the letter yet.');
        expect(prompt).toContain('End of director instruction.');
    });

    test('omits an empty guideline', () => {
        const prompt = buildDirectorPrompt({ name: '', guideline: '   ', suggestion: 'Slow down.' });

        expect(prompt).toBe('Director instruction for the next reply:\nSlow down.\nEnd of director instruction.');
    });

    test('truncates a long suggestion', () => {
        const suggestion = 'a'.repeat(DIRECTOR_PROMPT_MAX_LENGTH + 50);
        const prompt = buildDirectorPrompt({ suggestion, maxLength: 10 });

        expect(prompt).toContain('aaaaaaaaaa');
        expect(prompt).not.toContain('aaaaaaaaaaa');
    });

    test('returns an empty string without a suggestion', () => {
        expect(buildDirectorPrompt({ suggestion: '   ' })).toBe('');
    });
});
