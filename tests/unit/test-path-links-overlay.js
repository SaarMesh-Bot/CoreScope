/**
 * "Packet-path links" map overlay in public/map.js: relay↔relay links from
 * the middle of packet paths, served by /api/analytics/path-links.
 *
 *  - structural pins for the DOM/Leaflet wiring;
 *  - behavioral tests of the pure core computePathLinkLines.
 */
'use strict';
const REPO_ROOT = require('path').resolve(__dirname, '..', '..');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}

const src = fs.readFileSync(path.join(REPO_ROOT, 'public', 'map.js'), 'utf8');

console.log('\n=== overlay wiring (structural) ===');
assert(/<input type="checkbox" id="mcPathLinks">/.test(src), 'controls template has the #mcPathLinks toggle');
assert(/type="range" id="mcPathLinksMin"/.test(src), 'min-count slider present');
assert(/id="mcPathLinksBytes"/.test(src) && /value="3">3-byte only/.test(src), 'hash-size select present');
assert(/function loadPathLinks[\s\S]{0,400}\/analytics\/path-links/.test(src), 'loadPathLinks fetches /analytics/path-links');
assert(/checked\) loadPathLinks\(\); else cancelPathLinks\(\)/.test(src), 'toggle wires loadPathLinks/cancelPathLinks');
assert(/pathLinksLayer = L\.layerGroup\(\)/.test(src) && /dashArray: '6 6'/.test(src), 'renders a dedicated dashed layer');
assert(/clearTimeout\(pathLinksRenderTimer\)/.test(src), 'slider redraw is debounced and the timer cleared');

const start = src.indexOf('function computePathLinkLines');
const end = src.indexOf('function clearPathLinks');
if (start < 0 || end < 0) { console.error('  ✗ could not locate computePathLinkLines'); process.exit(1); }
const M = new Function(src.slice(start, end) + '\nreturn { computePathLinkLines };')();

console.log('\n=== computePathLinkLines (behavioral) ===');
const nodes = [
  { public_key: 'AA', lat: 49.2, lon: 7.0 },
  { public_key: 'BB', lat: 49.3, lon: 6.9 },
  { public_key: 'CC', lat: 49.4, lon: 6.6 },
  { public_key: 'DD', lat: null, lon: null }, // no GPS
  { public_key: 'EE', lat: 0, lon: 0 },       // 0,0 = no GPS
];
const links = [
  { source: 'aa', target: 'bb', count: 10 },
  { source: 'bb', target: 'cc', count: 5 },
  { source: 'aa', target: 'cc', count: 1 },
  { source: 'aa', target: 'dd', count: 50 },
  { source: 'bb', target: 'ee', count: 50 },
];
let r = M.computePathLinkLines(links, nodes, 1);
assert(r.length === 3, 'links with an endpoint without GPS (or 0,0) are dropped');
assert(r[0].a === 'aa' && r[0].b === 'bb' && r[0].rel === 1, 'most-seen first, rel = 1');
assert(Math.abs(r[1].rel - 0.5) < 1e-9, 'rel = count / max count');
assert(Array.isArray(r[0].pa) && r[0].pa[0] === 49.2, 'endpoint coordinates attached');
r = M.computePathLinkLines(links, nodes, 5);
assert(r.length === 2 && r.every(t => t.count >= 5), 'minCount filters links');
r = M.computePathLinkLines(links, nodes, 'x');
assert(r.length === 3, 'invalid minCount falls back to 1');
assert(M.computePathLinkLines(null, nodes, 1).length === 0, 'null links → empty');
assert(M.computePathLinkLines([{ source: 'AA', target: 'aa', count: 3 }], nodes, 1).length === 0, 'self-link dropped');


// ─── #2448 review: stale responses must not update the layer ────────────────
// Runs loadPathLinks/cancelPathLinks against a stubbed api() whose responses
// the test resolves in any order, and a stub DOM/Leaflet.
async function raceTests() {
  console.log('\n=== loadPathLinks: only the latest active request wins (#2448) ===');
  const fStart = src.indexOf('function clearPathLinks');
  const fEnd = src.indexOf('function pathLinksColor');
  const body = src.slice(fStart, fEnd);
  function setup() {
    const pending = [];
    const el = {
      mcPathLinks: { checked: true },
      mcPathLinksBytes: { value: '1' },
      mcPathLinksHint: { style: { display: 'none' } },
    };
    const env = {
      map: { removed: 0, removeLayer() { this.removed++; } },
      document: { getElementById: id => el[id] || null },
      api: (url) => new Promise((resolve, reject) => pending.push({ url, resolve, reject })),
      CLIENT_TTL: { analyticsRF: 0 },
      console: { warn() {} },
      rendered: [],
    };
    const f = new Function('env', `
      let map = env.map; const document = env.document; const api = env.api;
      const CLIENT_TTL = env.CLIENT_TTL; const console = env.console;
      let pathLinksLayer = null, pathLinksData = null, pathLinksGen = 0, pathLinksRenderTimer = null;
      function renderPathLinks() { env.rendered.push(pathLinksData); pathLinksLayer = { data: pathLinksData }; }
      ${body}
      return { loadPathLinks, cancelPathLinks,
        state: () => ({ data: pathLinksData, layer: pathLinksLayer }),
        teardown: () => { pathLinksGen++; pathLinksData = null; map = null; pathLinksLayer = null; } };
    `);
    return { M: f(env), env, el, pending };
  }
  const tick = () => new Promise(r => setTimeout(r, 0));

  // 1 → 3 bytes, the older (1-byte) response arrives last
  let t = setup();
  t.M.loadPathLinks();
  t.el.mcPathLinksBytes.value = '3';
  t.M.loadPathLinks();
  t.pending[1].resolve({ links: ['three'] }); await tick();
  t.pending[0].resolve({ links: ['nine'] }); await tick();
  assert(t.env.rendered.length === 1 && t.env.rendered[0].links[0] === 'three', 'older response arriving last does not overwrite the newer one');
  assert(t.M.state().data.links[0] === 'three', 'cached data is the latest request\'s');

  // switched off mid-request
  t = setup();
  t.M.loadPathLinks();
  t.el.mcPathLinks.checked = false; t.M.cancelPathLinks();
  t.pending[0].resolve({ links: ['x'] }); await tick();
  assert(t.env.rendered.length === 0 && t.M.state().layer === null, 'layer stays off when switched off mid-request');

  // switched off mid-request, then the request fails
  t = setup();
  t.M.loadPathLinks();
  t.el.mcPathLinks.checked = false; t.M.cancelPathLinks();
  t.pending[0].reject(new Error('boom')); await tick();
  assert(t.el.mcPathLinksHint.style.display === 'none', 'a failed stale request does not show the hint');

  // stale failure after a newer success
  t = setup();
  t.M.loadPathLinks();
  t.el.mcPathLinksBytes.value = '2';
  t.M.loadPathLinks();
  t.pending[1].resolve({ links: ['ok'] }); await tick();
  t.pending[0].reject(new Error('late')); await tick();
  assert(t.M.state().layer && t.M.state().layer.data.links[0] === 'ok' && t.el.mcPathLinksHint.style.display === 'none', 'a late failure of an older request leaves the newer layer and hint alone');

  // page torn down mid-request
  t = setup();
  t.M.loadPathLinks();
  t.M.teardown();
  t.pending[0].resolve({ links: ['x'] }); await tick();
  assert(t.env.rendered.length === 0, 'no render after teardown');

  // latest request failing does show the hint
  t = setup();
  t.M.loadPathLinks();
  t.pending[0].reject(new Error('404')); await tick();
  assert(t.el.mcPathLinksHint.style.display === '', 'the latest request failing shows the hint');
}

raceTests().then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
