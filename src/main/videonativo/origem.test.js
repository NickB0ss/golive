'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { argsDaOrigem, hwndDaFonte, lerMonitores, monitorDoRetangulo } = require('./origem');

// Saida real do --listar-monitores no PC de teste (01/12/2026): principal a 1920x1080 e um
// segundo monitor a esquerda, mais baixo.
const LINHA = JSON.stringify({
  monitores: [
    { indice: 0, nome: '\\\\.\\DISPLAY1', x: 0, y: 0, largura: 1920, altura: 1080, principal: true },
    { indice: 1, nome: '\\\\.\\DISPLAY2', x: -1366, y: 156, largura: 1366, altura: 768, principal: false },
  ],
});
const MONITORES = lerMonitores(LINHA);

test('janela: hwnd do id vai para --janela', () => {
  assert.deepEqual(argsDaOrigem('window:2820498:0'), ['--janela', '2820498']);
});

test('janela: hwnd com sinal vira o mesmo valor sem sinal de 64 bits', () => {
  assert.equal(hwndDaFonte('window:-2:0'), '18446744073709551614');
});

test('janela: id malformado ou hwnd zero nao casa', () => {
  for (const id of ['window::0', 'window:abc:0', 'window:0:0', '', null, undefined, 42]) {
    assert.equal(hwndDaFonte(id), null, String(id));
  }
});

test('tela: retangulo fisico igual ao do monitor', () => {
  const r = { x: -1366, y: 156, width: 1366, height: 768 };
  assert.deepEqual(argsDaOrigem('screen:1:0', { retangulo: r, monitores: MONITORES }), ['--monitor', '1']);
  assert.deepEqual(argsDaOrigem('screen:0:0', { retangulo: { x: 0, y: 0, width: 1920, height: 1080 }, monitores: MONITORES }),
    ['--monitor', '0']);
});

test('tela: o <n> do id nao e o indice; manda o retangulo', () => {
  // screen:0 aqui e o monitor da esquerda: o indice do desktopCapturer nao segue o do Windows.
  const r = { x: -1366, y: 156, width: 1366, height: 768 };
  assert.deepEqual(argsDaOrigem('screen:0:0', { retangulo: r, monitores: MONITORES }), ['--monitor', '1']);
});

test('tela: arredondamento de escala cai no monitor que contem o centro', () => {
  // 125% de escala: o dipToScreenRect pode errar 1 px.
  assert.equal(monitorDoRetangulo({ x: 1, y: 0, width: 1919, height: 1081 }, MONITORES), 0);
});

test('tela: sem retangulo, sem lista ou fora de todos os monitores nao casa', () => {
  assert.equal(argsDaOrigem('screen:0:0', { monitores: MONITORES }), null);
  assert.equal(argsDaOrigem('screen:0:0', { retangulo: { x: 0, y: 0, width: 1920, height: 1080 } }), null);
  assert.equal(argsDaOrigem('screen:0:0', { retangulo: { x: 5000, y: 0, width: 100, height: 100 }, monitores: MONITORES }),
    null);
});

test('fonte que nao e tela nem janela nao casa', () => {
  assert.equal(argsDaOrigem('camera:0'), null);
  assert.equal(argsDaOrigem(undefined), null);
});

test('lerMonitores descarta linha invalida e entrada malformada', () => {
  assert.deepEqual(lerMonitores('nao e json'), []);
  assert.deepEqual(lerMonitores('{"outra":1}'), []);
  const r = lerMonitores(JSON.stringify({
    monitores: [
      { indice: 0, x: 0, y: 0, largura: 1920, altura: 1080 },
      { indice: -1, x: 0, y: 0, largura: 10, altura: 10 },
      { indice: 2, x: 0, y: 0, largura: 0, altura: 10 },
      { indice: 3, x: '0', y: 0, largura: 10, altura: 10 },
      null,
    ],
  }));
  assert.deepEqual(r.map((m) => m.indice), [0]);
});
