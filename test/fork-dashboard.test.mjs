// The fork's own dashboard features, which an upstream merge can undo without a conflict:
// live data on the served page, the prediction markets panel, links on Telegram posts

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const page = read('../dashboard/public/jarvis.html');

const realFetch = globalThis.fetch;
globalThis.fetch = () => Promise.reject(new Error('offline')); // synthesize() fetches RSS
after(() => { globalThis.fetch = realFetch; });
const { synthesize } = await import('../dashboard/inject.mjs');

describe('fork dashboard', () => {
  it('ships the page without inline data, so a served page loads /api/data', () => {
    assert.match(page, /^let D = null;$/m);
  });

  it('puts the prediction panel between the OSINT stream and Signal Core', () => {
    const rail = page.slice(page.indexOf("getElementById('rightRail').innerHTML"));
    const at = ["buildOsintPanel('right-osint'", 'buildPredPanel()', 'right-core'].map(s => rail.indexOf(s));
    assert.ok(at.every(i => i > 0), `missing from the right rail: ${at}`);
    assert.deepEqual(at, [...at].sort((a, b) => a - b));
  });

  it('registers the prediction source in the sweep', () => {
    assert.match(read('../apis/briefing.mjs'), /runSource\('Prediction', prediction\)/);
  });

  it('carries ten markets per source and Telegram links through to the page data', async () => {
    const date = new Date().toISOString();
    const market = (source) => (_, i) => ({ title: `Market ${i}`, yesPct: 50, volume24h: 1, source });
    const data = await synthesize({
      crucix: {},
      sources: {
        Prediction: {
          polymarket: Array.from({ length: 12 }, market('PM')),
          kalshi: Array.from({ length: 12 }, market('KX')),
          signals: ['near certain'],
          timestamp: date,
        },
        Telegram: {
          urgentPosts: [{ postId: 'channel/1', channel: 'channel', text: 'Urgent strike report', date }],
          topPosts: [{ postId: 'channel/2', channel: 'channel', text: 'Ordinary report', date }],
        },
      },
    });
    assert.equal(data.prediction.polymarket.length, 10);
    assert.equal(data.prediction.kalshi.length, 10);
    assert.deepEqual(data.prediction.signals, ['near certain']);
    const links = data.newsFeed.filter(item => item.type === 'telegram').map(item => item.url);
    assert.deepEqual(links.sort(), ['https://t.me/s/channel/1', 'https://t.me/s/channel/2']);
  });
});
