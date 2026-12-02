'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { acharNals, unidadesDeAcesso, dividirQuadros } = require('./h264');

const b = (...x) => Buffer.from(x);

test('acharNals: codigos de 3 e 4 bytes, tipos e limites', () => {
  const buf = b(0, 0, 0, 1, 0x67, 0x64, 0x1f, 0, 0, 1, 0x68, 0xee, 0, 0, 0, 1, 0x65, 0x88);
  const nals = acharNals(buf);
  assert.deepEqual(nals.map((n) => n.tipo), [7, 8, 5]);
  assert.deepEqual(nals.map((n) => [n.inicio, n.fim]), [[4, 7], [10, 12], [16, 18]]);
  assert.deepEqual(nals.map((n) => n.codigo), [0, 7, 12]);
  assert.deepEqual(acharNals(b()), []);
});

test('unidadesDeAcesso: IDR com e sem SPS/PPS, quadro P', () => {
  const buf = b(
    0, 0, 0, 1, 0x67, 0x1f, 0, 0, 0, 1, 0x68, 0xee, 0, 0, 0, 1, 0x65, 0x11, // IDR completo
    0, 0, 0, 1, 0x41, 0x22, // P
    0, 0, 0, 1, 0x65, 0x33, // IDR sem SPS/PPS
  );
  assert.deepEqual(unidadesDeAcesso(acharNals(buf)), [
    { idr: true, sps: true, pps: true },
    { idr: false, sps: false, pps: false },
    { idr: true, sps: false, pps: false },
  ]);
});

test('dividirQuadros: SPS/PPS vao com o IDR, cada fatia fecha um quadro com o codigo de inicio dela', () => {
  const buf = b(
    0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x67, 0x1f, 0, 0, 0, 1, 0x68, 0xee, 0, 0, 0, 1, 0x65, 0x11, // AUD+SPS+PPS+IDR
    0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x41, 0x22, // AUD+P
    0, 0, 1, 0x41, 0x33, // P com codigo de 3 bytes
  );
  const q = dividirQuadros(buf);
  assert.deepEqual(q.map((x) => x.keyframe), [true, false, false]);
  assert.deepEqual([...q[0].dados], [...buf.subarray(0, 24)]);
  assert.deepEqual([...q[1].dados], [...buf.subarray(24, 36)]);
  assert.deepEqual([...q[2].dados], [0, 0, 1, 0x41, 0x33]);
  assert.equal(Buffer.concat(q.map((x) => x.dados)).length, buf.length);
});
