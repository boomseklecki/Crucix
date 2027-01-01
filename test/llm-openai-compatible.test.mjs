// OpenAI-compatible provider: unit tests against a stubbed fetch

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAICompatibleProvider } from '../lib/llm/openai-compatible.mjs';
import { createLLMProvider } from '../lib/llm/index.mjs';
import { generateLLMIdeas } from '../lib/llm/ideas.mjs';
import { TelegramAlerter } from '../lib/alerts/telegram.mjs';

const KEY = 'REDACTED-test-key';
const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
afterEach(() => {
  globalThis.fetch = realFetch;
  AbortSignal.timeout = realTimeout;
});

function reply(content, { finish = 'stop', tokens = 8 } = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      model: 'local-model',
      choices: [{ message: { content }, finish_reason: finish }],
      usage: { prompt_tokens: 12, completion_tokens: tokens },
    }),
  };
}

function stubFetch(response) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return typeof response === 'function' ? response() : response;
  };
  return calls;
}

describe('OpenAICompatibleProvider', () => {
  it('needs a model but no key', () => {
    assert.equal(new OpenAICompatibleProvider({}).isConfigured, false);
    assert.equal(new OpenAICompatibleProvider({ model: 'm' }).isConfigured, true);
  });

  it('accepts a base URL with a trailing slash or the full endpoint', () => {
    for (const baseUrl of [
      'http://localhost:9999/v1',
      'http://localhost:9999/v1/',
      'http://localhost:9999/v1/chat/completions',
    ]) {
      assert.equal(new OpenAICompatibleProvider({ model: 'm', baseUrl }).baseUrl, 'http://localhost:9999/v1');
    }
    assert.equal(new OpenAICompatibleProvider({ model: 'm' }).baseUrl, 'http://localhost:1234/v1');
  });

  it('sends the key only when there is one', async () => {
    const calls = stubFetch(reply('ok'));
    await new OpenAICompatibleProvider({ model: 'm', apiKey: KEY }).complete('s', 'u');
    await new OpenAICompatibleProvider({ model: 'm' }).complete('s', 'u');
    assert.equal(calls[0].url, 'http://localhost:1234/v1/chat/completions');
    assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);
    assert.equal('Authorization' in calls[1].headers, false);
  });

  it('raises the limits callers set for cloud models', async () => {
    let timeout;
    AbortSignal.timeout = (ms) => { timeout = ms; return undefined; };
    const calls = stubFetch(reply('ok'));
    await new OpenAICompatibleProvider({ model: 'm' }).complete('s', 'u', { maxTokens: 800, timeout: 30000 });
    assert.equal(calls[0].body.max_tokens, 800 + 8192);
    assert.equal(timeout, 290_000);
  });

  it('switches reasoning off only when asked', async () => {
    const calls = stubFetch(reply('ok'));
    await new OpenAICompatibleProvider({ model: 'm' }).complete('s', 'u');
    await new OpenAICompatibleProvider({ model: 'm', reasoning: 'off' }).complete('s', 'u');
    assert.equal(calls[0].body.reasoning_effort, undefined);
    assert.deepEqual(calls[0].body.messages.map(m => m.role), ['system', 'user']);
    assert.equal(calls[1].body.reasoning_effort, 'none');
    assert.match(calls[1].body.messages.at(-1).content, /^<think>\s*<\/think>/);
  });

  it('drops reasoning the server left in the text', async () => {
    stubFetch(reply('<think>maybe [1] or {2}</think>\n{"a":1}'));
    const result = await new OpenAICompatibleProvider({ model: 'm' }).complete('s', 'u');
    assert.equal(result.text, '{"a":1}');
    assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 8 });
  });

  it('says so when reasoning used up the answer', async () => {
    stubFetch(reply('', { finish: 'length', tokens: 8992 }));
    await assert.rejects(
      new OpenAICompatibleProvider({ model: 'm' }).complete('s', 'u'),
      /all 8992 output tokens on reasoning; set LLM_REASONING=off/,
    );
  });

  it('keeps the key out of errors, even when the server quotes it', async () => {
    const quoted = `Malformed token provided: ${KEY.slice(0, 10)}****`;
    for (const status of [401, 403]) {
      stubFetch({ ok: false, status, text: async () => quoted });
      await assert.rejects(
        new OpenAICompatibleProvider({ model: 'm', apiKey: KEY }).complete('s', 'u'),
        (err) => !err.message.includes(KEY.slice(0, 10)) && /LLM_API_KEY/.test(err.message),
      );
    }
    stubFetch({ ok: false, status: 400, text: async () => 'no such model' });
    await assert.rejects(
      new OpenAICompatibleProvider({ model: 'm' }).complete('s', 'u'),
      /400: no such model/,
    );
  });

  it('is built by the factory from its own settings, not the Ollama ones', () => {
    const provider = createLLMProvider({
      provider: 'openai-compatible', model: 'm', apiKey: KEY, reasoning: 'off',
      baseUrl: 'http://localhost:11434', compatibleBaseUrl: 'http://localhost:1234/v1',
    });
    assert.ok(provider instanceof OpenAICompatibleProvider);
    assert.equal(provider.baseUrl, 'http://localhost:1234/v1');
    assert.equal(provider.reasoning, 'off');
  });
});

describe('alerts written by a model', () => {
  // Telegram rejects a whole message over one unpaired markup character.
  const answer = {
    shouldAlert: true, tier: 'PRIORITY', confidence: 'HIGH',
    headline: 'Strike reported by example_channel',
    reason: 'Only example_channel has it [unconfirmed',
    crossCorrelation: 'osint * energy',
    actionable: 'Watch `wti',
    signals: ['wti_price', { key: 'vix', change: 8 }, 3],
  };

  // Telegram's legacy Markdown: a backslash escapes outside an entity only, and an
  // entity runs to its next closing character. Returns the text shown, or throws.
  function render(text) {
    let shown = '';
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '\\' && '_*`['.includes(text[i + 1])) { shown += text[++i]; continue; }
      if (!'_*`['.includes(c)) { shown += c; continue; }
      const end = text.indexOf(c === '[' ? ']' : c, i + 1);
      if (end < 0) throw new Error(`can't find end of the entity starting at ${i}`);
      shown += text.slice(i + 1, end);
      i = end;
    }
    return shown;
  }

  it('sends every field as the model wrote it, whatever its type', () => {
    const shown = render(new TelegramAlerter({ botToken: 'REDACTED', chatId: '1' })
      ._formatTieredAlert(answer, { summary: { direction: 'mixed' } }, 'PRIORITY'));
    for (const field of ['headline', 'reason', 'crossCorrelation', 'actionable']) {
      assert.ok(shown.includes(answer[field]), `${field} is not shown intact:\n${shown}`);
    }
    assert.match(shown, /• wti_price\n• \{"key":"vix","change":8\}\n• 3\n/);
  });

  it('copes with a signals field that is not a list', () => {
    const text = new TelegramAlerter({ botToken: 'REDACTED', chatId: '1' })
      ._formatTieredAlert({ ...answer, signals: 'vix' }, { summary: { direction: 'mixed' } }, 'PRIORITY');
    assert.equal(text.includes('*Signals:*'), false);
  });
});

describe('when the local model fails', () => {
  const delta = {
    summary: { totalChanges: 5, criticalChanges: 0, direction: 'mixed' },
    signals: {
      new: Array.from({ length: 5 }, (_, i) => ({ key: `tg_urgent:${i}`, text: `post ${i}` })),
      escalated: [],
    },
  };
  const memory = { getAlertedSignals: () => ({}), markAsAlerted() {} };

  const failures = {
    unreachable: () => { throw new TypeError('fetch failed'); },
    'an HTTP error': { ok: false, status: 500, text: async () => 'model crashed' },
    'an answer that is not JSON': reply('I cannot do that.'),
    'an answer cut off by reasoning': reply('', { finish: 'length' }),
  };

  for (const [name, response] of Object.entries(failures)) {
    it(`still sends the rule-based alert after ${name}`, async () => {
      stubFetch(response);
      const alerter = new TelegramAlerter({ botToken: 'REDACTED', chatId: '1' });
      const sent = [];
      alerter.sendMessage = async (text) => { sent.push(text); return { ok: true }; };
      const provider = new OpenAICompatibleProvider({ model: 'm' });
      assert.equal(await alerter.evaluateAndAlert(provider, delta, memory), true);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /OSINT Surge: 5 New Urgent Posts/);
    });

    it(`returns no ideas, without throwing, after ${name}`, async () => {
      stubFetch(response);
      const provider = new OpenAICompatibleProvider({ model: 'm' });
      assert.equal(await generateLLMIdeas(provider, {}, null, []), null);
    });
  }
});
