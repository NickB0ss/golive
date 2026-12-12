'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { criarVigiaTrava, cronometrar, INTERVALO_MS, LIMITE_MS, LIMITE_SINCRONO_MS } = require('./travadiag');

function bancada() {
  let t = 1000;
  const linhas = [];
  const vigia = criarVigiaTrava({ agora: () => t, log: (s) => linhas.push(s) });
  return { vigia, linhas, avancar(ms) { t += ms; vigia.tick(); } };
}

test('tique no ritmo nao escreve nada', () => {
  const b = bancada();
  for (let i = 0; i < 20; i += 1) b.avancar(INTERVALO_MS + 30);
  assert.deepEqual(b.linhas, []);
});

test('tique atrasado alem do limite vira linha com quanto o main ficou parado', () => {
  const b = bancada();
  b.avancar(INTERVALO_MS);
  b.avancar(INTERVALO_MS + LIMITE_MS + 2400);
  assert.equal(b.linhas.length, 1);
  assert.equal(b.linhas[0], `[diag] main travou ${LIMITE_MS + 2400} ms (a sala e o log rodam aqui)`);
  // volta ao ritmo: nada mais
  b.avancar(INTERVALO_MS);
  assert.equal(b.linhas.length, 1);
});

test('travadas seguidas dentro de 10 s viram um resumo, sem encher o log', () => {
  const b = bancada();
  for (let i = 0; i < 5; i += 1) b.avancar(INTERVALO_MS + LIMITE_MS + 100);
  assert.equal(b.linhas.length, 1);
  b.avancar(10000 + INTERVALO_MS); // este tique tambem e uma travada (10 s)
  assert.equal(b.linhas.length, 2);
  assert.match(b.linhas[1], /^\[diag\] main travou 10000 ms .*\+4 travadas antes desta, a maior de 1100 ms\)$/);
});

// ---------- Chamada sincrona demorada (logs de 12/2026) ----------
//
// "main travou 36 s" nao dizia o que travou. As chamadas sincronas suspeitas (addon de audio: enumeracao
// COM a cada 5 s, parada de captura que espera a thread nativa) passam a dizer quanto levaram.

test('cronometrar: chamada rapida nao escreve; demorada vira linha com o nome; o resultado passa', () => {
  let t = 0;
  const linhas = [];
  const op = { agora: () => t, log: (s) => linhas.push(s) };
  assert.equal(cronometrar('audio.listAudioRenderPids', () => { t += LIMITE_SINCRONO_MS - 1; return 7; }, op), 7);
  assert.deepEqual(linhas, []);
  assert.deepEqual(cronometrar('audio.parar', () => { t += 1800; return [1]; }, op), [1]);
  assert.deepEqual(linhas, ['[diag] main: audio.parar levou 1800 ms (chamada sincrona)']);
});

test('cronometrar: excecao continua subindo, e o tempo ate ela tambem vai ao log', () => {
  let t = 0;
  const linhas = [];
  assert.throws(() => cronometrar('audio.listProcessNames', () => {
    t += 900;
    throw new Error('COM');
  }, { agora: () => t, log: (s) => linhas.push(s) }), /COM/);
  assert.deepEqual(linhas, ['[diag] main: audio.listProcessNames levou 900 ms (chamada sincrona)']);
});
