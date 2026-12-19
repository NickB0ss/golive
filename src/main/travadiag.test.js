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
  assert.match(b.linhas[1], new RegExp(`^\\[diag\\] main travou 10000 ms .*\\+4 travadas antes desta, a maior de `
    + `${LIMITE_MS + 100} ms\\)$`));
  assert.ok(LIMITE_MS <= 250, 'as travadas de 200 ms a 1 s (dez/2026) tem de aparecer');
});

test('travada de 300 ms aparece onde quer que caia entre dois tiques', () => {
  const b = bancada();
  b.avancar(INTERVALO_MS);
  // Pior caso: a travada comeca logo depois de um tique; o seguinte sai quando ela acaba.
  b.avancar(300 + 1);
  assert.equal(b.linhas.length, 1, `tique de ${INTERVALO_MS} ms`);
  assert.ok(300 - INTERVALO_MS >= LIMITE_MS);
});

test('o vigia mede por relogio monotonico: acerto do relogio da parede nao vira travada', () => {
  const linhas = [];
  const dateNow = Date.now;
  let parede = dateNow();
  try {
    Date.now = () => parede; // antes de criar: um vigia com Date.now pegaria este
    const vigia = criarVigiaTrava({ log: (s) => linhas.push(s) });
    parede += 400; // o NTP adiantou o relogio 400 ms entre dois tiques
    vigia.tick();
  } finally {
    Date.now = dateNow;
  }
  assert.deepEqual(linhas, []);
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
