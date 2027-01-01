// OpenAI-compatible provider: any server with a Chat Completions API that you
// run yourself (LM Studio, vLLM, llama.cpp, LiteLLM). Raw fetch, no SDK.

import { LLMProvider } from './provider.mjs';

// Callers size their limits for cloud models: 800 tokens and 30s for an alert.
// A local model may have to load first, generates more slowly, and may count
// hidden reasoning against max_tokens, so these raise the caller's limits.
const MIN_TIMEOUT_MS = 290_000; // Node's fetch gives up waiting for headers at 300s
const EXTRA_TOKENS = 8192;

export class OpenAICompatibleProvider extends LLMProvider {
  constructor(config) {
    super(config);
    this.name = 'openai-compatible';
    this.apiKey = config.apiKey || null;
    this.model = config.model || null;
    this.reasoning = config.reasoning || null;
    this.baseUrl = (config.baseUrl || 'http://localhost:1234/v1')
      .replace(/\/+$/, '')
      .replace(/\/chat\/completions$/, '');
  }

  // No default model: only the server knows which ones it has.
  get isConfigured() { return !!this.model; }

  async complete(systemPrompt, userMessage, opts = {}) {
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ];
    const body = {
      model: this.model,
      max_tokens: (opts.maxTokens || 4096) + EXTRA_TOKENS,
      messages,
    };
    if (this.reasoning === 'off') {
      // Servers ignore reasoning_effort for models they have no switch for. An
      // already closed think block covers those that use <think> tags.
      body.reasoning_effort = 'none';
      messages.push({ role: 'assistant', content: '<think>\n\n</think>\n\n' });
    }

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { 'Authorization': `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(opts.timeout || 0, MIN_TIMEOUT_MS)),
    });

    if (res.status === 401 || res.status === 403) {
      // LM Studio quotes the start of a rejected key in its reply, and callers
      // log this message, so leave the body out.
      throw new Error(`Local LLM API ${res.status}: key missing or rejected, check LLM_API_KEY`);
    }
    if (!res.ok) {
      const err = await res.text().catch(() => '');
      throw new Error(`Local LLM API ${res.status}: ${err.substring(0, 200)}`);
    }

    const data = await res.json();
    const choice = data.choices?.[0];
    // Some servers leave the reasoning in the text instead of splitting it out.
    const text = (choice?.message?.content || '').replace(/^[\s\S]*<\/think>/, '').trim();
    const outputTokens = data.usage?.completion_tokens || 0;

    if (!text && choice?.finish_reason === 'length') {
      throw new Error(`${this.model} used all ${outputTokens} output tokens on reasoning; set LLM_REASONING=off or use another model`);
    }

    return {
      text,
      usage: {
        inputTokens: data.usage?.prompt_tokens || 0,
        outputTokens,
      },
      model: data.model || this.model,
    };
  }
}
