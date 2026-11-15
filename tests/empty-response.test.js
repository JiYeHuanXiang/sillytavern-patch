import { describe, test, expect } from '@jest/globals';
import { hasVisibleResponseOutput, hasVisibleStreamOutput } from '../public/scripts/util/empty-response.js';

describe('hasVisibleStreamOutput', () => {
    test('treats a reasoning-only stream as empty', () => {
        expect(hasVisibleStreamOutput({ text: '', swipes: [], toolCalls: [], images: [] })).toBe(false);
    });

    test('treats whitespace-only text as empty', () => {
        expect(hasVisibleStreamOutput({ text: '  \n\t ' })).toBe(false);
    });

    test('detects reply text', () => {
        expect(hasVisibleStreamOutput({ text: 'Hello!' })).toBe(true);
    });

    test('detects text in additional swipes', () => {
        expect(hasVisibleStreamOutput({ text: '', swipes: ['', 'A second swipe'] })).toBe(true);
    });

    test('detects tool calls without text', () => {
        expect(hasVisibleStreamOutput({ text: '', toolCalls: [{ id: 'call_1' }] })).toBe(true);
    });

    test('detects attached images without text', () => {
        expect(hasVisibleStreamOutput({ text: '', images: ['data:image/png;base64,AAAA'] })).toBe(true);
    });

    test('handles missing input', () => {
        expect(hasVisibleStreamOutput()).toBe(false);
    });
});

describe('hasVisibleResponseOutput', () => {
    const chatCompletion = (message) => ({ choices: [{ message, finish_reason: 'stop' }] });

    test('treats a reasoning-only completion as empty (#1673)', () => {
        expect(hasVisibleResponseOutput(chatCompletion({ role: 'assistant', content: '', reasoning_content: 'The answer is 42.' }))).toBe(false);
    });

    test('treats null content without tool calls as empty', () => {
        expect(hasVisibleResponseOutput(chatCompletion({ role: 'assistant', content: null }))).toBe(false);
    });

    test('detects normal chat completion content', () => {
        expect(hasVisibleResponseOutput(chatCompletion({ role: 'assistant', content: 'Hello!' }))).toBe(true);
    });

    test('detects tool calls with empty content', () => {
        expect(hasVisibleResponseOutput(chatCompletion({ content: '', tool_calls: [{ id: 'call_1' }] }))).toBe(true);
    });

    test('detects multimodal content parts', () => {
        expect(hasVisibleResponseOutput(chatCompletion({ content: [{ type: 'text', text: 'Hello!' }] }))).toBe(true);
    });

    test('treats empty multimodal content parts as empty', () => {
        expect(hasVisibleResponseOutput(chatCompletion({ content: [{ type: 'text', text: '  ' }] }))).toBe(false);
    });

    test('detects text completion responses', () => {
        expect(hasVisibleResponseOutput({ choices: [{ text: 'Hello!' }] })).toBe(true);
    });

    test('detects inline images from Gemini-style candidates', () => {
        expect(hasVisibleResponseOutput({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] } }] })).toBe(true);
    });

    test('detects Google text and function calls in wrapped responses', () => {
        expect(hasVisibleResponseOutput({ responseContent: { parts: [{ text: 'Hello!' }] } })).toBe(true);
        expect(hasVisibleResponseOutput({ responseContent: { parts: [{ functionCall: { name: 'do_it', args: {} } }] } })).toBe(true);
        expect(hasVisibleResponseOutput({ responseContent: { parts: [{ thought: true, text: 'thinking' }] } })).toBe(false);
    });

    test('detects Claude text and tool_use blocks', () => {
        const claudeText = { choices: [{ message: { content: '' } }], content: [{ type: 'text', text: 'Hello!' }] };
        const claudeToolCall = { choices: [{ message: { content: '' } }], content: [{ type: 'tool_use', id: 'toolu_1', name: 'do_it', input: {} }] };
        expect(hasVisibleResponseOutput(claudeText)).toBe(true);
        expect(hasVisibleResponseOutput(claudeToolCall)).toBe(true);
    });

    test('detects Cohere tool plans and tool calls without text', () => {
        expect(hasVisibleResponseOutput({ message: { tool_plan: 'Plan' } })).toBe(true);
        expect(hasVisibleResponseOutput({ message: { tool_calls: [{ name: 'do_it' }] } })).toBe(true);
    });

    test('treats a missing choices array as empty', () => {
        expect(hasVisibleResponseOutput({})).toBe(false);
        expect(hasVisibleResponseOutput(null)).toBe(false);
    });
});
