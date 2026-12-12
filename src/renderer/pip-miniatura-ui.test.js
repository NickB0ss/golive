'use strict';
// Miniaturas da tela cheia (buildPipThumb, ui.js) rodando de verdade sobre um DOM minimo: o "x" de uma
// miniatura tem de tira-la, e nao trocar a tela cheia para ela (relato de 12/2026: a camera de quem
// transmitia aparecia embaixo e nao havia como fechar).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ui = fs.readFileSync(path.join(__dirname, 'ui.js'), 'utf8').replace(/\r\n/g, '\n');
function functionSource(name) {
  const start = ui.indexOf(`  function ${name}(`);
  assert.ok(start >= 0, name);
  return ui.slice(start, ui.indexOf('\n  }', start) + 4);
}

// So o que buildPipThumb usa: arvore, classes, ouvintes com borbulha e captura de ponteiro.
class Elemento {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], parentElement: null, style: {}, dataset: {},
      className: '', ouvintes: {}, captura: null, innerHTML: '' });
  }
  appendChild(filho) {
    filho.parentElement = this;
    this.children.push(filho);
    return filho;
  }
  addEventListener(tipo, fn) { (this.ouvintes[tipo] ||= []).push(fn); }
  removeEventListener(tipo, fn) { this.ouvintes[tipo] = (this.ouvintes[tipo] || []).filter((f) => f !== fn); }
  setPointerCapture(id) { this.captura = id; }
  releasePointerCapture() { this.captura = null; }
  contains(outro) {
    for (let el = outro; el; el = el.parentElement) if (el === this) return true;
    return false;
  }
  querySelector(seletor) { // tag ou .classe, nos descendentes
    for (const filho of this.children) {
      const casa = seletor.startsWith('.') ? filho.className.split(/\s+/).includes(seletor.slice(1))
        : filho.tagName === seletor.toUpperCase();
      if (casa) return filho;
      const dentro = filho.querySelector(seletor);
      if (dentro) return dentro;
    }
    return null;
  }
  closest(seletor) {
    const classe = seletor.replace(/^\./, '');
    for (let el = this; el; el = el.parentElement) if (el.className.split(/\s+/).includes(classe)) return el;
    return null;
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: 1920, height: 1080 }; }
}

function disparar(alvo, tipo) {
  let parou = false;
  const evento = { type: tipo, target: alvo, button: 0, pointerId: 1, clientX: 10, clientY: 10,
    preventDefault() {}, stopPropagation() { parou = true; } };
  for (let el = alvo; el && !parou; el = el.parentElement) {
    evento.currentTarget = el;
    for (const fn of [...(el.ouvintes[tipo] || [])]) fn(evento);
  }
}

// Clique como o Chromium entrega: com o ponteiro capturado, pointerup vai a quem capturou e o click ao
// ancestral comum dos dois alvos (aqui, a propria miniatura).
function clicar(alvo, miniatura) {
  disparar(alvo, 'pointerdown');
  const capturou = miniatura.captura !== null ? miniatura : null;
  disparar(capturou || alvo, 'pointerup');
  disparar(capturou && !capturou.contains(alvo) ? alvo : capturou || alvo, 'click');
}

function montar() {
  const telaCheia = new Elemento('div');
  const trocas = [];
  const redesenhos = [];
  const ctx = vm.createContext({
    document: { createElement: (tag) => new Elemento(tag), getElementById: () => telaCheia },
    tileRegistry: new Map([['cam-7', { stream: {}, displayName: 'Bia', label: 'Bia', avatar: 'data:x' }]]),
    pipLayout: new Map(), pinnedPip: new Set(['cam-7']), pipEscolhido: false, fullscreenTileId: '7',
    PIP_DEFAULT_W: 140, PIP_MARGIN_PX: 16, PIP_MIN_W: 120, PIP_MAX_W_RATIO: 0.45,
    t: (chave) => chave, avatarInnerHtml: () => '<img alt="" />',
    switchFullscreenFocus: (id) => trocas.push(id), renderPipStrip: (tile) => redesenhos.push(tile),
  });
  vm.runInContext(['ensurePipLayout', 'applyPipLayout', 'clampPipLayout', 'buildPipThumb']
    .map(functionSource).join('\n'), ctx);
  const miniatura = ctx.buildPipThumb('cam-7', telaCheia.getBoundingClientRect(), 0);
  telaCheia.appendChild(miniatura);
  const remover = miniatura.children.find((el) => el.className === 'pip-thumb-remove');
  return { ctx, miniatura, remover, trocas, redesenhos, telaCheia };
}

test('o x da miniatura tira a miniatura e nao troca a tela cheia para ela', () => {
  const { ctx, miniatura, remover, trocas, redesenhos, telaCheia } = montar();
  clicar(remover, miniatura);
  assert.deepEqual(trocas, [], 'o x virava clique na miniatura e trocava a tela cheia');
  assert.equal(ctx.pinnedPip.has('cam-7'), false);
  assert.equal(ctx.pipEscolhido, true, 'tirada a mao, a tela cheia para de trazer a miniatura de volta');
  assert.deepEqual(redesenhos, [telaCheia]);
});

test('clicar no corpo da miniatura continua trocando a tela cheia para ela', () => {
  const { ctx, miniatura, trocas } = montar();
  clicar(miniatura, miniatura);
  assert.deepEqual(trocas, ['cam-7']);
  assert.equal(ctx.pinnedPip.has('cam-7'), true);
});

test('stream novo de uma fonte chega a miniatura dela na tela cheia (nativo assumindo, conexao refeita)', () => {
  const { ctx, miniatura, telaCheia } = montar();
  const faixa = new Elemento('div');
  faixa.className = 'pip-strip';
  faixa.appendChild(miniatura);
  telaCheia.appendChild(faixa);
  const pintados = [];
  ctx.applyPainting = (video) => pintados.push(video);
  vm.runInContext(functionSource('refreshPipThumb'), ctx);
  const video = miniatura.children.find((el) => el.tagName === 'VIDEO');
  const nativo = { nome: 'nativo' };
  ctx.refreshPipThumb('cam-7', nativo);
  assert.equal(video.srcObject, nativo, 'a miniatura ficava no stream antigo, congelada');
  assert.deepEqual(pintados, [video]);
  ctx.refreshPipThumb('cam-7', nativo);
  assert.equal(pintados.length, 1, 'mesmo stream: nada a fazer');
  ctx.refreshPipThumb('outro', { nome: 'x' });
  assert.equal(video.srcObject, nativo, 'stream de outra fonte nao entra nesta miniatura');
});
