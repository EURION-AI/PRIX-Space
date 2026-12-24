"use strict";
/**
 * PRIX OpenRouter AI Client
 *
 * Native OpenRouter client built on the official `openai` SDK,
 * tuned specifically for OpenRouter:
 * - Native server-side `models` fallback array (single round-trip failover)
 * - Sticky prompt caching prefix (static system prompt first)
 * - Strict `json_schema` structured outputs with graceful fallback for new models
 * - Real token & USD cost telemetry from OpenRouter's `usage` payload
 * - Fixed mutex-safe TokenThrottler (no double-release)
 * - Immediate abort on 413 payload-too-large errors
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.Bot = exports.AllModelsFailedError = void 0;
exports.buildFallbackChain = buildFallbackChain;
const openai_1 = __importDefault(require("openai"));
const p_retry_1 = __importStar(require("p-retry"));
const async_mutex_1 = require("async-mutex");
const options_1 = require("./options");
const limits_1 = require("./limits");
const tokenizer_1 = require("./tokenizer");
const utils_1 = require("./utils");
const info = console.log;
const warning = console.warn;
const error = console.error;
const debug = process.env.LOG_LEVEL === 'debug' ? console.log.bind(console) : () => { };
class AllModelsFailedError extends Error {
    constructor(message = 'All AI models failed after exhausting fallback chain') {
        super(message);
        this.name = 'AllModelsFailedError';
    }
}
exports.AllModelsFailedError = AllModelsFailedError;
class TokenThrottler {
    static usage = [];
    static WINDOW_MS = 60000;
    static mutex = new async_mutex_1.Mutex();
    static get LIMIT() {
        return parseInt(process.env.OPENROUTER_TPM_LIMIT || '1000000', 10);
    }
    static async throttle(estimatedTokens) {
        while (true) {
            let waitMs = 0;
            // Only hold the mutex for reading/mutating the sliding window array.
            // NEVER call this.mutex.release() manually inside runExclusive().
            await this.mutex.runExclusive(async () => {
                const now = Date.now();
                this.usage = this.usage.filter(u => now - u.timestamp < this.WINDOW_MS);
                const currentTokens = this.usage.reduce((sum, u) => sum + u.tokens, 0);
                if (currentTokens + estimatedTokens > this.LIMIT) {
                    const oldestTimestamp = this.usage.length > 0 ? this.usage[0].timestamp : now;
                    waitMs = Math.max(this.WINDOW_MS - (now - oldestTimestamp) + 500, 500);
                    info(`TPM limit approaching (${currentTokens}/${this.LIMIT}). Waiting ${Math.round(waitMs / 1000)}s...`);
                }
                else {
                    this.usage.push({ timestamp: now, tokens: estimatedTokens });
                }
            });
            if (waitMs === 0)
                return;
            await (0, utils_1.sleep)(waitMs);
        }
    }
}
function buildFallbackChain(primaryModel, explicitFallbacks) {
    const candidates = explicitFallbacks && explicitFallbacks.length > 0
        ? explicitFallbacks
        : options_1.Options.getEnvFallbackModels();
    const seen = new Set([primaryModel]);
    const unique = [];
    for (const model of candidates) {
        const trimmed = model.trim();
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            unique.push(trimmed);
        }
    }
    return unique;
}
class Bot {
    client;
    options;
    aiOptions;
    currentModel;
    fallbackModels;
    conversationHistory = new Map();
    lastUsage = null;
    totalUsage = {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
        model: ''
    };
    constructor(options, aiOptions, fallbackModels) {
        this.options = options;
        this.aiOptions = aiOptions;
        this.currentModel = aiOptions.model;
        this.fallbackModels = buildFallbackChain(this.currentModel, fallbackModels);
        this.totalUsage.model = this.currentModel;
        const apiKey = process.env.OPENROUTER_API_KEY || process.env.AI_API_KEY;
        if (!apiKey) {
            throw new Error("Missing 'OPENROUTER_API_KEY' or 'AI_API_KEY'");
        }
        const defaultHeaders = {
            'HTTP-Referer': process.env.OPENROUTER_SITE_URL || 'https://www.prixai.xyz',
            'X-Title': process.env.OPENROUTER_APP_TITLE || 'PRIX AI Auditor'
        };
        this.client = new openai_1.default({
            apiKey,
            baseURL: this.options.apiBaseUrl || 'https://openrouter.ai/api/v1',
            timeout: this.options.timeoutMS,
            defaultHeaders
        });
        info(`Initialized PRIX OpenRouter client: model=${this.currentModel}` +
            (this.fallbackModels.length > 0
                ? ` fallbacks=[${this.fallbackModels.join(', ')}]`
                : ''));
    }
    getCurrentModel() {
        return this.currentModel;
    }
    getLastUsage() {
        return this.lastUsage;
    }
    getCumulativeUsage() {
        return { ...this.totalUsage };
    }
    buildStaticSystemMessage(override) {
        // Keep static content FIRST with zero dynamic timestamps so OpenRouter
        // sticky prompt caching hits across files and PRs.
        const base = (override ?? this.options.systemMessage ?? '').trim();
        const languageLine = this.options.language
            ? `Respond in language: ${this.options.language}.`
            : '';
        return [base, languageLine].filter(Boolean).join('\n\n');
    }
    buildProviderConfig(requireParameters) {
        const sort = process.env.OPENROUTER_PROVIDER_SORT?.trim();
        const cfg = {};
        if (sort && ['throughput', 'price', 'latency'].includes(sort)) {
            cfg.sort = sort;
        }
        if (requireParameters) {
            cfg.require_parameters = true;
        }
        return Object.keys(cfg).length > 0 ? cfg : undefined;
    }
    recordUsage(response, fallbackInputText, outputText) {
        const usage = response?.usage;
        const promptTokens = typeof usage?.prompt_tokens === 'number'
            ? usage.prompt_tokens
            : (0, tokenizer_1.getTokenCount)(fallbackInputText);
        const completionTokens = typeof usage?.completion_tokens === 'number'
            ? usage.completion_tokens
            : (0, tokenizer_1.getTokenCount)(outputText);
        const totalTokens = typeof usage?.total_tokens === 'number'
            ? usage.total_tokens
            : promptTokens + completionTokens;
        const cachedTokens = typeof usage?.prompt_tokens_details?.cached_tokens === 'number'
            ? usage.prompt_tokens_details.cached_tokens
            : 0;
        const costUsd = typeof usage?.cost === 'number' ? usage.cost : 0;
        const model = response?.model || this.currentModel;
        this.lastUsage = {
            promptTokens,
            completionTokens,
            totalTokens,
            cachedTokens,
            costUsd,
            model
        };
        this.totalUsage.promptTokens += promptTokens;
        this.totalUsage.completionTokens += completionTokens;
        this.totalUsage.totalTokens += totalTokens;
        this.totalUsage.cachedTokens += cachedTokens;
        this.totalUsage.costUsd += costUsd;
        this.totalUsage.model = model;
        info(`Token usage: ${promptTokens}+${completionTokens}=${totalTokens}` +
            (cachedTokens > 0 ? ` (cached: ${cachedTokens})` : '') +
            (costUsd > 0 ? ` ($${costUsd.toFixed(6)})` : '') +
            ` [${model}]`);
    }
    async requestCompletion(messages, opts) {
        const limits = new limits_1.TokenLimits(this.currentModel);
        const maxTokens = Math.min(opts?.maxTokens ?? 1800, limits.responseTokens);
        const allModels = [this.currentModel, ...this.fallbackModels];
        const provider = this.buildProviderConfig(Boolean(opts?.requireParameters));
        const payload = {
            model: this.currentModel,
            temperature: this.options.modelTemperature,
            max_tokens: maxTokens,
            messages
        };
        if (allModels.length > 1) {
            payload.models = allModels;
        }
        if (provider) {
            payload.provider = provider;
        }
        if (opts?.responseFormat) {
            payload.response_format = opts.responseFormat;
        }
        // Request usage metadata (including exact USD cost when available)
        payload.usage = { include: true };
        const totalChars = messages.reduce((sum, m) => sum + m.content.length, 0);
        const MAX_PAYLOAD_CHARS = 120000;
        if (totalChars > MAX_PAYLOAD_CHARS) {
            throw new p_retry_1.AbortError(`PAYLOAD_TOO_LARGE_PREVENTED: Message is ${totalChars} chars, limit is ${MAX_PAYLOAD_CHARS}`);
        }
        await TokenThrottler.throttle((0, tokenizer_1.getTokenCount)(messages.map(m => m.content).join('\n')) + maxTokens);
        const response = await (0, p_retry_1.default)(async () => {
            try {
                return await this.client.chat.completions.create(payload);
            }
            catch (err) {
                const status = err?.status || err?.response?.status;
                const msg = String(err?.message || '');
                // Never retry 413 payload-too-large or auth errors
                if (status === 413 || msg.includes('Request Entity Too Large')) {
                    throw new p_retry_1.AbortError(`413 Payload Too Large (${totalChars} chars)`);
                }
                if (status === 401 || status === 403) {
                    throw new p_retry_1.AbortError(`OpenRouter authentication error (${status}): ${msg}`);
                }
                throw err;
            }
        }, {
            retries: Math.max(0, this.options.retries),
            onFailedAttempt: attemptErr => {
                info(`OpenRouter attempt ${attemptErr.attemptNumber} failed. ${attemptErr.retriesLeft} retries left.`);
            }
        });
        const text = response?.choices?.[0]?.message?.content || '';
        if (response?.model && response.model !== this.currentModel) {
            debug(`OpenRouter routed request to model: ${response.model}`);
        }
        return { text, response };
    }
    /**
     * Native structured output request using OpenRouter `json_schema` + Zod validation.
     * Automatically falls back to plain JSON prompt mode if a cheap/new model or
     * provider does not advertise strict `json_schema` support.
     */
    async chatStructured(systemPrompt, userPrompt, schema, schemaName, jsonSchema, maxTokens = 1800) {
        const start = Date.now();
        const strictEnabled = process.env.OPENROUTER_STRICT_SCHEMA !== 'false';
        const messages = [];
        const sys = this.buildStaticSystemMessage(systemPrompt);
        if (sys)
            messages.push({ role: 'system', content: sys });
        messages.push({ role: 'user', content: userPrompt });
        const parseCandidate = (raw) => {
            if (!raw)
                return null;
            const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
            const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
            const jsonText = fenced ? fenced[1] : cleaned;
            const firstBrace = jsonText.indexOf('{');
            const lastBrace = jsonText.lastIndexOf('}');
            if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
                return null;
            }
            const parsed = JSON.parse(jsonText.slice(firstBrace, lastBrace + 1));
            const validated = schema.safeParse(parsed);
            return validated.success ? validated.data : null;
        };
        // Attempt 1: Strict JSON schema on OpenRouter
        if (strictEnabled) {
            try {
                const { text, response } = await this.requestCompletion(messages, {
                    responseFormat: {
                        type: 'json_schema',
                        json_schema: {
                            name: schemaName,
                            strict: true,
                            schema: jsonSchema
                        }
                    },
                    requireParameters: true,
                    maxTokens
                });
                this.recordUsage(response, userPrompt, text);
                info(`AI structured response time: ${Date.now() - start} ms`);
                const parsed = parseCandidate(text);
                if (parsed !== null)
                    return parsed;
            }
            catch (err) {
                warning(`Strict json_schema failed on ${this.currentModel}, falling back to JSON mode: ${err?.message || err}`);
            }
        }
        // Attempt 2: Plain JSON object mode (works on virtually every OpenRouter model)
        try {
            const { text, response } = await this.requestCompletion(messages, {
                responseFormat: { type: 'json_object' },
                requireParameters: false,
                maxTokens
            });
            this.recordUsage(response, userPrompt, text);
            info(`AI JSON fallback response time: ${Date.now() - start} ms`);
            return parseCandidate(text);
        }
        catch (err) {
            error(`Structured chat failed: ${err?.message || err}`);
            return null;
        }
    }
    /**
     * Bounded OpenRouter tool-calling loop for Tier 2 agentic investigation.
     * Keeps the static system prompt first for OpenRouter sticky KV cache hits,
     * enforces strict maxTurns & maxToolCalls caps, and records usage per turn.
     */
    async chatWithTools(opts) {
        const start = Date.now();
        const maxTurns = Math.max(1, Math.min(opts.maxTurns ?? 4, 8));
        const maxToolCalls = Math.max(1, Math.min(opts.maxToolCalls ?? 6, 16));
        const targetModel = opts.modelOverride?.trim() || this.currentModel;
        const allModels = buildFallbackChain(targetModel, this.fallbackModels);
        const provider = this.buildProviderConfig(true);
        const messages = [];
        const sys = this.buildStaticSystemMessage(opts.systemPrompt);
        if (sys)
            messages.push({ role: 'system', content: sys });
        messages.push({ role: 'user', content: opts.userPrompt });
        const recordedToolCalls = [];
        let turnsUsed = 0;
        let hitBudget = false;
        for (let turn = 0; turn < maxTurns; turn++) {
            turnsUsed++;
            const payload = {
                model: targetModel,
                temperature: this.options.modelTemperature,
                max_tokens: opts.maxTokens ?? 1200,
                messages,
                tools: opts.tools,
                tool_choice: 'auto',
                usage: { include: true }
            };
            if (allModels.length > 0) {
                payload.models = [targetModel, ...allModels];
            }
            if (provider) {
                payload.provider = provider;
            }
            const estimatedTokens = (0, tokenizer_1.getTokenCount)(JSON.stringify(messages)) + (opts.maxTokens ?? 1200);
            await TokenThrottler.throttle(estimatedTokens);
            let response;
            try {
                response = await this.client.chat.completions.create(payload);
            }
            catch (err) {
                warning(`chatWithTools turn ${turn + 1} failed on ${targetModel}: ${err?.message || err}`);
                return {
                    text: '',
                    toolCalls: recordedToolCalls,
                    turnsUsed,
                    hitBudget
                };
            }
            const choice = response?.choices?.[0]?.message;
            const text = typeof choice?.content === 'string' ? choice.content : '';
            const toolCalls = Array.isArray(choice?.tool_calls) ? choice.tool_calls : [];
            this.recordUsage(response, opts.userPrompt, text);
            if (toolCalls.length === 0) {
                info(`AI agent loop completed in ${turnsUsed} turn(s), ${recordedToolCalls.length} tool call(s), ${Date.now() - start} ms`);
                return {
                    text,
                    toolCalls: recordedToolCalls,
                    turnsUsed,
                    hitBudget
                };
            }
            // Append assistant message with tool_calls verbatim for next turn
            messages.push({
                role: 'assistant',
                content: text || null,
                tool_calls: toolCalls
            });
            for (const call of toolCalls) {
                if (recordedToolCalls.length >= maxToolCalls) {
                    hitBudget = true;
                    messages.push({
                        role: 'tool',
                        tool_call_id: call.id,
                        content: 'Tool call budget reached. Provide your final JSON verdict now.'
                    });
                    continue;
                }
                const toolName = call?.function?.name || '';
                let parsedArgs = {};
                try {
                    parsedArgs = call?.function?.arguments
                        ? JSON.parse(call.function.arguments)
                        : {};
                }
                catch {
                    parsedArgs = {};
                }
                let output = '';
                let isError = false;
                try {
                    output = await opts.executeTool(toolName, parsedArgs);
                }
                catch (err) {
                    isError = true;
                    output = `Tool error (${toolName}): ${err?.message || err}`;
                }
                recordedToolCalls.push({
                    toolName,
                    args: parsedArgs,
                    output,
                    error: isError
                });
                messages.push({
                    role: 'tool',
                    tool_call_id: call.id,
                    content: output
                });
            }
            if (hitBudget)
                break;
        }
        // Budget exhausted: request one final summary turn with no tools
        hitBudget = true;
        try {
            messages.push({
                role: 'user',
                content: 'Tool budget reached. Respond ONLY with your final JSON verdict based on the evidence gathered so far.'
            });
            const { text, response } = await this.requestCompletion(messages.filter(m => m.role === 'system' || m.role === 'user' || m.role === 'assistant').map(m => ({
                role: m.role,
                content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')
            })), { maxTokens: opts.maxTokens ?? 900 });
            this.recordUsage(response, opts.userPrompt, text);
            return {
                text,
                toolCalls: recordedToolCalls,
                turnsUsed,
                hitBudget
            };
        }
        catch {
            return {
                text: '',
                toolCalls: recordedToolCalls,
                turnsUsed,
                hitBudget
            };
        }
    }
    chat = async (message, ids) => {
        try {
            return await this.chat_(message, ids);
        }
        catch (e) {
            if (e instanceof AllModelsFailedError) {
                throw e;
            }
            if (e instanceof Error) {
                warning(`AI communication error: ${e.message}`);
            }
            return ['', {}];
        }
    };
    chat_ = async (message, ids) => {
        const start = Date.now();
        if (!message)
            return ['', {}];
        const convId = ids.conversationId || `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const history = this.conversationHistory.get(convId) || [];
        const messages = [];
        const sys = this.buildStaticSystemMessage();
        if (sys)
            messages.push({ role: 'system', content: sys });
        // Include bounded history for multi-turn follow-up threads
        for (const turn of history.slice(-6)) {
            messages.push(turn);
        }
        messages.push({ role: 'user', content: message });
        try {
            const { text, response } = await this.requestCompletion(messages);
            this.recordUsage(response, message, text);
            info(`AI response time: ${Date.now() - start} ms`);
            if (text) {
                history.push({ role: 'user', content: message });
                history.push({ role: 'assistant', content: text });
                this.conversationHistory.set(convId, history.slice(-8));
                // Prevent unbounded memory growth across long-running container uptime
                if (this.conversationHistory.size > 200) {
                    const oldestKey = this.conversationHistory.keys().next().value;
                    if (oldestKey)
                        this.conversationHistory.delete(oldestKey);
                }
            }
            return [
                text,
                {
                    parentMessageId: response?.id,
                    conversationId: convId
                }
            ];
        }
        catch (e) {
            error(`PRIX OpenRouter error: ${e?.message || e} (Model: ${this.currentModel})`);
            return ['', {}];
        }
    };
}
exports.Bot = Bot;
//# sourceMappingURL=bot.js.map