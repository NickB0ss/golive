'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resumirRodada, estatistica, percentil } = require('./resumo');

// Linha do exe com os campos que o resumo le; `extra` sobrescreve.
const linha = (t, extra = {}) => ({
  t,
  fps_alvo: 60,
  chegada: 82,
  captura: 60,
  conversao: 60,
  encode: 60,
  tamanho: '1920x1080',
  saida: '1920x1080',
  idade_ultimo_quadro_ms: 8,
  conversao_ms_p50: 1,
  conversao_ms_p95: 2,
  encode_ms_p50: 2,
  encode_ms_p95: 3,
  kbps_reais: 6000,
  descartados: t,
  perdidos: 0,
  keyframes: 1,
  recriacoes: 0,
  encoder: 'NVIDIA H.264 Encoder MFT',
  gpu: { adaptador: 'NVIDIA GeForce RTX 3060', prioridade: 4 },
  ...extra,
});
const rodada = (segundos, f = () => ({})) => Array.from({ length: segundos }, (_, i) => linha(i + 1, f(i + 1)));

test('percentil e estatistica: posicao mais proxima, ignora nulos', () => {
  assert.equal(percentil([1, 2, 3, 4], 0.5), 2);
  assert.equal(percentil([1, 2, 3, 4], 0.95), 4);
  assert.equal(percentil([], 0.5), null);
  assert.deepEqual(estatistica([3, null, 1, 'x', 2]), { n: 3, media: 2, min: 1, p5: 1, mediana: 2, p95: 3, max: 3 });
  assert.equal(estatistica([null]), null);
});

test('rodada de 5 min estavel a 1080p60 passa no portao', () => {
  const r = resumirRodada(rodada(300));
  assert.equal(r.segundos, 300);
  assert.equal(r.minutos.length, 5);
  assert.equal(r.minutos_abaixo, 0);
  assert.equal(r.fps.encode.media, 60);
  assert.deepEqual(r.encode_ms, { mediana_p50: 2, p95_dos_p95: 3, max_p95: 3 });
  assert.equal(r.descartados, 300);
  assert.equal(r.encoder, 'NVIDIA H.264 Encoder MFT');
  assert.equal(r.saida, '1920x1080');
  assert.deepEqual(r.portao.motivos, []);
  assert.equal(r.portao.passou, true);
});

test('um minuto com media abaixo de 55 reprova e e apontado', () => {
  // Minuto 3 (t=121..180) a 50 fps.
  const r = resumirRodada(rodada(300, (t) => (t > 120 && t <= 180 ? { encode: 50 } : {})));
  assert.equal(r.minutos_abaixo, 1);
  assert.equal(r.minutos[2].abaixo, true);
  assert.equal(r.minutos[2].encode_fps, 50);
  assert.equal(r.portao.passou, false);
  assert.match(r.portao.motivos.join(' '), /minuto\(s\) 3 abaixo de 55 fps/);
});

test('p95 de encode alto reprova mesmo com o FPS em dia', () => {
  // 10% dos segundos com p95 de 20 ms: o p95 dos p95 passa de 16.
  const r = resumirRodada(rodada(300, (t) => (t % 10 === 0 ? { encode_ms_p95: 20 } : {})));
  assert.equal(r.encode_ms.p95_dos_p95, 20);
  assert.equal(r.portao.passou, false);
  assert.match(r.portao.motivos[0], /encode p95 20 ms >= 16/);
});

test('saida que nao e 1080p reprova; minuto final curto nao conta', () => {
  const r = resumirRodada(rodada(70, () => ({ saida: '1280x720', encode: 30 })));
  assert.equal(r.minutos.length, 2);
  assert.equal(r.minutos[1].segundos, 10);
  assert.equal(r.minutos[1].conta, false);
  assert.equal(r.minutos[1].abaixo, false);
  assert.match(r.portao.motivos.join(' '), /saida 1280x720, o portao pede 1080p/);
});

test('alvo de 30 fps usa limiar proporcional (27,5)', () => {
  const r = resumirRodada(rodada(60, () => ({ fps_alvo: 30, encode: 29 })));
  assert.equal(r.limiar_fps, 27.5);
  assert.equal(r.minutos_abaixo, 0);
});

test('rodada sem linhas: nada passa', () => {
  const r = resumirRodada([]);
  assert.equal(r.segundos, 0);
  assert.equal(r.portao.passou, false);
  assert.ok(r.portao.motivos.length >= 2);
});
