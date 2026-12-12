'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { clampBounds, parseStoredBounds, posicaoLivre } = require('./spywin');

const displays = [
  { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
  { bounds: { x: -1280, y: 0, width: 1280, height: 1024 } },
];
const fallback = { x: 1500, y: 800, width: 360, height: 202 };

test('clampBounds preserva uma janela inteiramente visivel', () => {
  assert.deepEqual(clampBounds({ x: 100, y: 100, width: 360, height: 202 }, displays, fallback), {
    x: 100, y: 100, width: 360, height: 202,
  });
});

test('clampBounds usa o fallback quando a janela esta fora de todos os monitores', () => {
  assert.deepEqual(clampBounds({ x: 4000, y: 4000, width: 360, height: 202 }, displays, fallback), fallback);
});

test('clampBounds empurra a janela parcialmente fora para dentro do monitor mais proximo', () => {
  assert.deepEqual(clampBounds({ x: 1800, y: 950, width: 360, height: 202 }, displays, fallback), {
    x: 1560, y: 878, width: 360, height: 202,
  });
});

test('parseStoredBounds aceita somente o JSON completo com numeros finitos positivos', () => {
  assert.deepEqual(parseStoredBounds('{"x":10,"y":20,"width":360,"height":202}'), {
    x: 10, y: 20, width: 360, height: 202,
  });
  assert.equal(parseStoredBounds('{'), null);
  assert.equal(parseStoredBounds('{"x":10,"y":20,"width":"360","height":202}'), null);
  assert.equal(parseStoredBounds('{"x":10,"y":20,"width":0,"height":202}'), null);
});

// Mais de uma janela Espiar (12/2026): a nova nao nasce em cima da que ja esta aberta.
test('posicaoLivre: sem janela aberta, vale a geometria salva', () => {
  const salva = { x: 1500, y: 800, width: 360, height: 202 };
  assert.deepEqual(posicaoLivre(salva, [], displays, fallback), salva);
});

test('posicaoLivre: com a salva ocupada, a nova vai para o lado, e a seguinte mais para o lado', () => {
  const salva = { x: 1500, y: 800, width: 360, height: 202 };
  const segunda = posicaoLivre(salva, [salva], displays, fallback);
  assert.deepEqual(segunda, { x: 1128, y: 800, width: 360, height: 202 });
  assert.deepEqual(posicaoLivre(salva, [salva, segunda], displays, fallback),
    { x: 756, y: 800, width: 360, height: 202 });
});

test('posicaoLivre: encostada na borda, sobe uma fileira em vez de cair em cima', () => {
  const so = [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }];
  const salva = { x: 0, y: 800, width: 360, height: 202 };
  assert.deepEqual(posicaoLivre(salva, [salva], so, fallback), { x: 0, y: 586, width: 360, height: 202 });
});

test('posicaoLivre: sem vaga nenhuma, desloca em cascata para nao esconder a de baixo', () => {
  const minusculo = [{ bounds: { x: 0, y: 0, width: 400, height: 220 } }];
  const salva = { x: 20, y: 10, width: 360, height: 202 };
  const nova = posicaoLivre(salva, [salva], minusculo, fallback);
  assert.notDeepEqual(nova, salva);
  assert.ok(nova.x >= 0 && nova.y >= 0 && nova.x + nova.width <= 400 && nova.y + nova.height <= 220);
});

test('posicaoLivre: no canto e sem vaga, a cascata anda para dentro em vez de parar em cima', () => {
  // Rodada 4 do Codex: 550x430 no canto inferior direito de 800x600 -- o +24 era cortado nas duas direcoes.
  const area = [{ bounds: { x: 0, y: 0, width: 800, height: 600 } }];
  const salva = { x: 250, y: 170, width: 550, height: 430 };
  const nova = posicaoLivre(salva, [salva], area, fallback);
  assert.notDeepEqual({ x: nova.x, y: nova.y }, { x: salva.x, y: salva.y });
  assert.ok(nova.x >= 0 && nova.y >= 0 && nova.x + nova.width <= 800 && nova.y + nova.height <= 600);
});
