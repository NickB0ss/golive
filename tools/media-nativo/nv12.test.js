'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { analisarNv12, ycbcr709Limitado } = require('./nv12');

test('ycbcr709Limitado: preto, branco e as cores da janela animada', () => {
  assert.deepEqual(ycbcr709Limitado(0, 0, 0), { y: 16, u: 128, v: 128 });
  assert.deepEqual(ycbcr709Limitado(255, 255, 255), { y: 235, u: 128, v: 128 });
  // Fundo #111111: 17 em faixa cheia, 31 na limitada.
  assert.deepEqual(ycbcr709Limitado(17, 17, 17), { y: 31, u: 128, v: 128 });
  // Quadrado #ee3333: Y 94 no BT.709 (no BT.601 daria 108).
  assert.deepEqual(ycbcr709Limitado(0xee, 0x33, 0x33), { y: 94, u: 109, v: 210 });
});

test('analisarNv12: fundo pela moda, alvo pela mediana, faixa dos planos', () => {
  const l = 8;
  const a = 4;
  const buf = Buffer.alloc(l * a * 1.5);
  buf.fill(31, 0, l * a); // Y do fundo
  for (let k = l * a; k < buf.length; k += 2) { buf[k] = 128; buf[k + 1] = 128; }
  // Uma amostra de croma vermelha no canto (0,0): Y do canto e o par UV.
  buf[0] = 94;
  buf[l * a] = 109;
  buf[l * a + 1] = 210;
  const r = analisarNv12(buf, l, a, (y, u, v) => v > 190);
  assert.deepEqual(r.fundo, { y: 31, u: 128, v: 128 });
  assert.deepEqual(r.alvo, { amostras: 1, y: 94, u: 109, v: 210 });
  assert.deepEqual(r.faixa, { yMin: 31, yMax: 94, cMin: 109, cMax: 210 });
});

test('analisarNv12: tamanho que nao bate e erro', () => {
  assert.throws(() => analisarNv12(Buffer.alloc(10), 8, 4), /nao bate/);
});
