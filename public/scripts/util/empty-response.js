/**
 * Helpers for detecting chat completions that carry no user-visible output.
 *
 * Reasoning (thinking) content does not count as output. DeepSeek V4 with thinking
 * enabled intermittently streams the whole reply into `reasoning_content`, sends no
 * `content` deltas at all and closes the turn with `finish_reason: "stop"`
 * (deepseek-ai/DeepSeek-V3#1673). SillyTavern used to accept that as a finished
 * reply, which left the chat with a silent empty message.
 */

/**
 * Whether a streamed attempt produced anything the user can see.
 * @param {object} [output] Accumulated stream output
 * @param {string} [output.text] Primary reply text
 * @param {string[]} [output.swipes] Additional swipe texts
 * @param {unknown[]} [output.toolCalls] Parsed tool calls
 * @param {string[]} [output.images] Attached image URLs/data URLs
 * @returns {boolean} True when there is visible output
 */
export function hasVisibleStreamOutput({ text = '', swipes = [], toolCalls = [], images = [] } = {}) {
    if (typeof text === 'string' && text.trim() !== '') {
        return true;
    }

    if (Array.isArray(swipes) && swipes.some(swipe => typeof swipe === 'string' && swipe.trim() !== '')) {
        return true;
    }

    if (Array.isArray(toolCalls) && toolCalls.length > 0) {
        return true;
    }

    if (Array.isArray(images) && images.length > 0) {
        return true;
    }

    return false;
}

/**
 * Whether a non-streaming response carries anything the user can see.
 * Accepts the shapes used by the chat completion sources SillyTavern talks to.
 * @param {object} data Parsed response body
 * @returns {boolean} True when there is visible output
 */
export function hasVisibleResponseOutput(data) {
    if (!data || typeof data !== 'object') {
        return false;
    }

    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    const textParts = [];

    // OpenAI-style chat and text completions
    if (typeof choice?.message?.content === 'string') {
        textParts.push(choice.message.content);
    } else if (Array.isArray(choice?.message?.content)) {
        for (const part of choice.message.content) {
            if (typeof part === 'string') {
                textParts.push(part);
            } else if (typeof part?.text === 'string') {
                textParts.push(part.text);
            }
        }
    }

    if (typeof choice?.text === 'string') {
        textParts.push(choice.text);
    }

    if (typeof choice?.delta?.content === 'string') {
        textParts.push(choice.delta.content);
    }

    if (typeof data.content === 'string') {
        textParts.push(data.content);
    } else if (Array.isArray(data.content)) {
        // Anthropic-style content blocks
        for (const block of data.content) {
            if (block?.type === 'tool_use') {
                return true;
            }
            if (typeof block?.text === 'string') {
                textParts.push(block.text);
            }
        }
    }

    if (typeof data.text === 'string') {
        textParts.push(data.text);
    }

    if (textParts.some(text => text.trim() !== '')) {
        return true;
    }

    // Tool calls are a valid reply without text
    if (Array.isArray(choice?.message?.tool_calls) && choice.message.tool_calls.length > 0) {
        return true;
    }

    if (Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length > 0) {
        return true;
    }

    if (Array.isArray(choice?.message?.images) && choice.message.images.length > 0) {
        return true;
    }

    // Cohere tool calls
    if (typeof data.message?.tool_plan === 'string' && data.message.tool_plan.trim() !== '') {
        return true;
    }

    if (Array.isArray(data.message?.tool_calls) && data.message.tool_calls.length > 0) {
        return true;
    }

    // Google AI Studio / Vertex AI responses, plain and OpenAI-wrapped
    const googleParts = data.candidates?.[0]?.content?.parts ?? data.responseContent?.parts;
    if (Array.isArray(googleParts) && googleParts.some(part => part?.functionCall || part?.inlineData)) {
        return true;
    }

    if (Array.isArray(googleParts) && googleParts.some(part => !part?.thought && typeof part?.text === 'string' && part.text.trim() !== '')) {
        return true;
    }

    return false;
}
