'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSpyState, SPY_MAX } = require('./espiar');

// Uma janela Espiar por tile (relato de 12/2026: nao dava para espiar mais de uma tela -- abrir a
// segunda trocava a primeira).
test('estado de espiar: cada tile abre a sua janela, e abrir de novo so foca a dele', () => {
  const state = createSpyState();
  assert.deepEqual(state.open('peer-1'), { action: 'open', tileId: 'peer-1', evicted: null });
  assert.deepEqual(state.open('peer-2'), { action: 'open', tileId: 'peer-2', evicted: null });
  assert.deepEqual(state.open('peer-1'), { action: 'focus', tileId: 'peer-1', evicted: null });
  assert.deepEqual(state.tileIds(), ['peer-1', 'peer-2']);
  assert.equal(state.has('peer-2'), true);
  assert.equal(state.has('peer-3'), false);
  assert.equal(state.tileId(), 'peer-2', 'tileId() e a aberta por ultimo');
});

test('estado de espiar: passou do limite, a janela mais antiga da lugar a nova', () => {
  assert.equal(SPY_MAX, 4);
  const state = createSpyState({ max: 2 });
  state.open('a');
  state.open('b');
  assert.deepEqual(state.open('c'), { action: 'open', tileId: 'c', evicted: 'a' });
  assert.deepEqual(state.tileIds(), ['b', 'c']);
});

test('estado de espiar so fecha o tile pedido', () => {
  const state = createSpyState();
  state.open('peer-1');
  state.open('peer-2');
  assert.equal(state.closeFor('peer-3'), false);
  assert.equal(state.closeFor('peer-2'), true);
  assert.deepEqual(state.tileIds(), ['peer-1']);
  assert.equal(state.tileId(), 'peer-1');
  assert.equal(state.closeFor('peer-2'), false);
});

test('estado de espiar fecha quando a janela filha avisa que acabou', () => {
  const state = createSpyState();
  state.open('peer-1');
  assert.equal(state.closed('peer-2'), false);
  assert.equal(state.closed('peer-1'), true);
  assert.equal(state.has('peer-1'), false);
  assert.equal(state.tileId(), null);
});

const fs = require('node:fs');
const path = require('node:path');
const { SPY_THEME_VARS, spyThemeVars, sanitizeSpyTheme } = require('./espiar');
const { PRESETS, tokensFor } = require('./theme');

// Le os tokens como getComputedStyle leria na janela principal com o tema
// aplicado (o valor computado de uma variavel vem com espaco na frente).
function readerFor(tokens) {
  const vars = {
    '--bg': tokens.surfaces.bg, '--tx': tokens.surfaces.tx, '--tx2': tokens.surfaces.tx2,
    '--s2': tokens.surfaces.s2, '--s3': tokens.surfaces.s3, '--act': tokens.act,
    '--on-act': tokens.onAct || '#FFFFFF',
    '--font-body': tokens.fontBody || "'Atkinson Hyperlegible Next', 'Segoe UI', system-ui, sans-serif",
    '--font-display': tokens.fontDisplay || "'Sora', 'Segoe UI', system-ui, sans-serif",
    '--font-data': tokens.fontMono || "'Geist Mono', 'Cascadia Mono', Consolas, monospace",
  };
  return (name) => ` ${vars[name] ?? ''}`;
}

test('espiar segue cada predefinicao de tema, inclusive a clara (A15)', () => {
  for (const [id, preset] of Object.entries(PRESETS)) {
    const vars = spyThemeVars(readerFor(preset));
    assert.deepEqual(Object.keys(vars).sort(), Object.keys(SPY_THEME_VARS).sort(), `faltou variavel no tema ${id}`);
    assert.equal(vars['--spy-bg'], preset.surfaces.bg, `fundo do Espiar no tema ${id}`);
    assert.equal(vars['--spy-fg'], preset.surfaces.tx, `texto do Espiar no tema ${id}`);
    assert.equal(vars['--spy-act'], preset.act, `acento do Espiar no tema ${id}`);
  }
  assert.equal(spyThemeVars(readerFor(PRESETS.paper))['--spy-bg'], '#FCFAF7', 'Papel abre o Espiar claro');
});

test('espiar segue o acento trocado por cima da predefinicao', () => {
  const tokens = tokensFor({ preset: 'paper', act: '#0F766E' });
  const vars = spyThemeVars(readerFor(tokens));
  assert.equal(vars['--spy-act'], tokens.act);
  assert.equal(vars['--spy-bg'], PRESETS.paper.surfaces.bg);
});

test('espiar leva as fontes do tema para a janela auxiliar', () => {
  // Na janela principal a fonte de dados e --font-data; no Espiar ela chega como --font-mono.
  const principal = {
    '--font-body': "'Work Sans', system-ui, sans-serif",
    '--font-display': "'Outfit', system-ui, sans-serif",
    '--font-data': "'IBM Plex Mono', monospace",
  };
  const vars = spyThemeVars((name) => principal[name] || '#123456');
  const fontesTransportadas = Object.fromEntries(
    Object.entries(vars).filter(([name]) => name.startsWith('--font-'))
  );
  assert.deepEqual(fontesTransportadas, {
    '--font-body': principal['--font-body'],
    '--font-display': principal['--font-display'],
    '--font-mono': principal['--font-data'],
  });
  assert.deepEqual(sanitizeSpyTheme({
    '--font-body': "'Work Sans', system-ui, sans-serif",
    '--font-display': "'Outfit', system-ui, sans-serif",
    '--font-mono': "'IBM Plex Mono', monospace",
  }), {
    '--font-body': "'Work Sans', system-ui, sans-serif",
    '--font-display': "'Outfit', system-ui, sans-serif",
    '--font-mono': "'IBM Plex Mono', monospace",
  });
});

test('espiar ignora token vazio e valor que nao e cor', () => {
  const vars = spyThemeVars((name) => ({ '--bg': '', '--tx': 'red; background: url(x)' })[name] ?? '#123456');
  assert.equal(vars['--spy-bg'], undefined);
  assert.equal(vars['--spy-fg'], undefined);
  assert.equal(vars['--spy-muted'], '#123456');

  assert.deepEqual(sanitizeSpyTheme({ '--spy-bg': 'rgb(1, 2, 3)', '--spy-fg': 'expression(x)', '--outra': '#fff' }), { '--spy-bg': 'rgb(1, 2, 3)' });
  assert.deepEqual(sanitizeSpyTheme(null), {});
  assert.deepEqual(sanitizeSpyTheme('#fff'), {});
});

test('espiar.html abre com o tema GoLive e usa cada cor do tema', () => {
  const html = fs.readFileSync(path.join(__dirname, 'espiar.html'), 'utf8');
  const defaults = spyThemeVars(readerFor(PRESETS.sinal));
  for (const [name, value] of Object.entries(defaults)) {
    const declared = html.match(new RegExp(`${name}:\\s*([^;]+);`, 'i'));
    assert.ok(declared, `espiar.html precisa declarar ${name}`);
    assert.equal(
      declared[1].trim().toUpperCase(),
      value.toUpperCase(),
      `${name} padrao difere do tema GoLive`
    );
    assert.match(html, new RegExp(`var\\(${name}\\)`), `${name} declarada e nunca usada`);
  }
  const lib = html.indexOf('src="espiar.js"');
  assert.ok(lib > -1 && lib < html.indexOf('src="espiar-page.js"'), 'espiar.js precisa carregar antes de espiar-page.js');
});

test('Espiar deixa apenas o video e revela a faixa de identidade com o mouse', () => {
  const html = fs.readFileSync(path.join(__dirname, 'espiar.html'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, 'espiar-page.js'), 'utf8');
  assert.match(html, /<video id="video"/);
  assert.match(html, /class="spy-node"/);
  assert.match(html, /body\.spy-controls \.tile-bar/);
  assert.doesNotMatch(html, /id="state"/);
  assert.match(page, /function showControls\(\)/);
  assert.match(page, /pointermove/);
});

test('espiar recusa fonte com parenteses, barra ou aspas duplas', () => {
  assert.deepEqual(sanitizeSpyTheme({
    '--font-body': "'Instrument Sans', system-ui",
    '--font-display': "url('x.woff2')",
    '--font-mono': '"Mono", monospace',
  }), { '--font-body': "'Instrument Sans', system-ui" });
});
