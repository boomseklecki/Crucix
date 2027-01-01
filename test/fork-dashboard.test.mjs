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

  it('shows a hostile market title as text and drops a link that is not http', () => {
    const source = ['const ESC_MAP=', 'function esc(', 'function safeExternalUrl(']
      .map(start => page.split('\n').find(line => line.startsWith(start)))
      .join('\n') + page.slice(page.indexOf('function buildPredPanel()'), page.indexOf('function renderGlossary()'));
    const build = new Function('D', 'location', `${source}; return buildPredPanel();`);
    const panel = (title, url) => build(
      { prediction: { polymarket: [{ title, url, yesPct: 50, volume24h: 1, source: 'PM' }] } },
      { href: 'http://localhost:3117/' },
    );

    const title = '<img src=x onerror=alert(1)>';
    assert.ok(panel(title, null).includes('&lt;img src=x onerror=alert(1)&gt;'));
    for (const html of [panel(title, null), panel(title.slice(0, -1), null)]) {
      assert.equal(html.includes('<img'), false);
    }

    for (const url of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x']) {
      const html = panel('Market', url);
      assert.equal(html.includes('<a '), false, `${url} became a link`);
      assert.ok(html.includes('Market'));
    }
    assert.equal(panel('Market', 'https://example.com/"onmouseover="alert(1)').includes('"onmouseover'), false);
    assert.ok(panel('Market', 'https://example.com/m/1').includes('<a href="https://example.com/m/1"'));
  });

  it('escapes the globe hover labels, which globe.gl writes to innerHTML', () => {
    const lines = page.split('\n');
    const helpers = ['const ESC_MAP=', 'function esc(']
      .map(start => lines.find(line => line.startsWith(start))).join('\n');
    const label = (name) => {
      const found = lines.map(line => line.trim()).filter(line => line.startsWith(`.${name}(`));
      assert.equal(found.length, 1, `expected one .${name}() call`);
      return new Function(`${helpers}; return ${found[0].slice(name.length + 1)};`)();
    };
    const hostile = '<img src=x onerror=alert(1)>';
    const shown = '&lt;img src=x onerror=alert(1)&gt;';

    const point = label('pointLabel');
    assert.equal(point({ popHead: hostile, popMeta: hostile }),
      `<b>${shown}</b><br><span style="opacity:0.7">${shown}</span>`);
    assert.equal(point({}), '<b></b><br><span style="opacity:0.7"></span>');

    const arc = label('arcLabel');
    assert.equal(arc({ label: hostile }), shown);
    assert.equal(arc({}), '');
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
