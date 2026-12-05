'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStallWatch, createRelayRetry, stallDemand } = require('./stallwatch');
const { createVisibilityHold } = require('./viewhold');

const OPTS = { stallMs: 6000, cooldownMs: 20000, maxAttempts: 3 };

test('tela recem-assistida sem nenhum quadro pede cura so depois do limite', () => {
  const w = createStallWatch(OPTS);
  assert.equal(w.observe('7|screen', { watched: true, frames: 105, transport: 0, now: 0 }), null);
  assert.equal(w.observe('7|screen', { watched: true, frames: 105, transport: 0, now: 5000 }), null);
  assert.deepEqual(w.observe('7|screen', { watched: true, frames: 105, transport: 0, now: 6000 }), { action: 'heal', stalledFor: 6000, attempts: 1 });
});

test('respeita o intervalo entre tentativas e desiste uma vez so', () => {
  const w = createStallWatch(OPTS);
  w.observe('k', { watched: true, frames: 0, now: 0 });
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 6000 }).action, 'heal');
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 20000 }), null, 'dentro do intervalo');
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 26000 }).attempts, 2);
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 46000 }).attempts, 3);
  assert.deepEqual(w.observe('k', { watched: true, frames: 0, now: 66000 }), { action: 'give-up', stalledFor: 66000, attempts: 3 });
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 90000 }), null, 'nao repete o aviso');
});

test('tile saudavel que para de receber quadros com demanda ativa pede cura', () => {
  const w = createStallWatch(OPTS);
  w.observe('k', { watched: true, frames: 10, transport: 100, now: 0 });
  w.observe('k', { watched: true, frames: 40, transport: 200, now: 1000 });
  assert.deepEqual(w.observe('k', { watched: true, frames: 40, transport: 200, now: 7000 }), {
    action: 'heal', reason: 'frozen', stalledFor: 6000, attempts: 1,
  });
});

test('tela estatica com bytes de video subindo nao pede reoffer', () => {
  const w = createStallWatch(OPTS);
  w.observe('k', { watched: true, frames: 10, transport: 100, now: 0 });
  w.observe('k', { watched: true, frames: 40, transport: 200, now: 1000 });
  assert.equal(w.observe('k', { watched: true, frames: 40, transport: 500, now: 7000 }), null);
});

test('pausa, transmissao encerrada, tile oculto e carencia nao curam tile congelado', () => {
  const cases = [
    { watched: false, eligible: false, label: 'pausada' },
    { watched: false, eligible: false, label: 'live:false' },
    { watched: false, eligible: false, label: 'sem demanda' },
    { watched: false, keepWaiting: true, eligible: true, label: 'carencia' },
  ];
  for (const c of cases) {
    const w = createStallWatch(OPTS);
    w.observe(c.label, { watched: true, frames: 10, now: 0 });
    w.observe(c.label, { watched: true, frames: 40, now: 1000 });
    assert.equal(w.observe(c.label, { ...c, frames: 40, now: 7000 }), null, c.label);
  }
});

test('decisao pura so mede tile quando ha demanda, origem ao vivo e fora da carencia', () => {
  assert.deepEqual(stallDemand({ wanted: true, watching: true, paused: true, live: true, inViewHold: false }), {
    watched: false, keepWaiting: false,
  });
  assert.deepEqual(stallDemand({ wanted: true, watching: true, paused: false, live: false, inViewHold: false }), {
    watched: false, keepWaiting: false,
  });
  assert.deepEqual(stallDemand({ wanted: false, watching: true, paused: false, live: true, inViewHold: false }), {
    watched: false, keepWaiting: false,
  });
  assert.deepEqual(stallDemand({ wanted: true, watching: true, paused: false, live: true, inViewHold: true }), {
    watched: false, keepWaiting: true,
  });
});

test('tile no video nativo nao e medido: tela parada nao vira reoferta do WebRTC (rodada de 03/12/2026)', () => {
  // O nativo tem vigias proprios (porta.js, videonativo-sala.js) e refazer o WebRTC nao conserta o video
  // nativo; com a tela parada o tile nao exibe quadro novo e o video WebRTC esta suspenso (RTP +0).
  assert.deepEqual(stallDemand({ wanted: true, watching: true, paused: false, live: true, inViewHold: false,
    nativo: true }), { watched: false, keepWaiting: false });
  assert.deepEqual(stallDemand({ wanted: true, watching: true, paused: false, live: true, inViewHold: true,
    nativo: true }), { watched: false, keepWaiting: false });
  assert.deepEqual(stallDemand({ wanted: true, watching: true, paused: false, live: true, inViewHold: false,
    nativo: false }), { watched: true, keepWaiting: false });
});

test('ocultacao curta pausa, mas nao zera, o relogio de espera por imagem', () => {
  const w = createStallWatch(OPTS);
  w.observe('k', { watched: true, frames: 8, now: 0 });
  w.observe('k', { watched: true, frames: 8, now: 3000 });
  assert.equal(w.observe('k', { watched: false, keepWaiting: true, frames: 8, now: 3000 }), null);
  assert.equal(w.observe('k', { watched: true, frames: 8, now: 6000 }), null);
  assert.deepEqual(w.observe('k', { watched: true, frames: 8, now: 9000 }), {
    action: 'heal', stalledFor: 6000, attempts: 1,
  });
});

test('alternancia de tres segundos ainda acumula espera e cura o tile', () => {
  const w = createStallWatch(OPTS);
  const h = createVisibilityHold();
  const sample = (visible, now) => {
    h.observe({ visible, now });
    return w.observe('k', {
      watched: h.current() && !h.pending(),
      keepWaiting: h.current() && h.pending(),
      frames: 20,
      now,
    });
  };

  sample(false, 0);
  sample(false, 2500); // primeira ocultacao efetiva a suspensao
  sample(true, 3000);
  sample(false, 6000);
  sample(false, 8500); // segunda ocultacao efetiva a suspensao
  sample(true, 9000);
  sample(false, 12000); // terceiro flap abre a carencia adaptativa
  sample(true, 15000);
  sample(false, 18000);
  assert.deepEqual(sample(true, 21000), {
    action: 'heal', stalledFor: 6000, attempts: 1,
  });
});

test('avisa quando volta a mostrar quadro depois de uma cura', () => {
  const w = createStallWatch(OPTS);
  w.observe('k', { watched: true, frames: 0, now: 0 });
  w.observe('k', { watched: true, frames: 0, now: 6000 });
  assert.deepEqual(w.observe('k', { watched: true, frames: 3, now: 9000 }), { action: 'recovered', attempts: 1 });
});

test('cura adiada (defer) devolve a tentativa e pergunta de novo na proxima olhada', () => {
  const w = createStallWatch(OPTS);
  w.observe('k', { watched: true, frames: 10, transport: 100, now: 0 });
  w.observe('k', { watched: true, frames: 40, transport: 200, now: 1000 });
  assert.equal(w.observe('k', { watched: true, frames: 40, transport: 200, now: 7000 }).attempts, 1);
  assert.equal(w.defer('k'), true, 'primeira espera deste congelamento');
  // Sem o intervalo de 20 s: a decisao e refeita 2 s depois, com a mesma tentativa.
  assert.deepEqual(w.observe('k', { watched: true, frames: 40, transport: 200, now: 9000 }), {
    action: 'heal', reason: 'frozen', stalledFor: 8000, attempts: 1,
  });
  assert.equal(w.defer('k'), false, 'ja estava esperando');
  assert.equal(w.defer('k'), false, 'sem cura nova, nada a devolver');
  // O ICE voltou: a imagem anda sem nenhuma reoferta gasta.
  assert.deepEqual(w.observe('k', { watched: true, frames: 45, transport: 300, now: 11000 }), {
    action: 'recovered', attempts: 0, deferred: true,
  });
  assert.equal(w.observe('k', { watched: true, frames: 50, transport: 400, now: 13000 }), null);
});

test('espera que vira cura de verdade segue o intervalo e o teto de sempre', () => {
  const w = createStallWatch(OPTS);
  w.observe('k', { watched: true, frames: 10, transport: 100, now: 0 });
  w.observe('k', { watched: true, frames: 40, transport: 200, now: 1000 });
  w.observe('k', { watched: true, frames: 40, transport: 200, now: 7000 });
  w.defer('k');
  // Passado o limite, quem chama nao adia: a tentativa 1 fica gasta.
  assert.equal(w.observe('k', { watched: true, frames: 40, transport: 200, now: 27000 }).attempts, 1);
  assert.equal(w.observe('k', { watched: true, frames: 40, transport: 200, now: 29000 }), null, 'dentro do intervalo');
  assert.equal(w.observe('k', { watched: true, frames: 40, transport: 200, now: 47000 }).attempts, 2);
  assert.deepEqual(w.observe('k', { watched: true, frames: 45, transport: 300, now: 49000 }), {
    action: 'recovered', attempts: 2, deferred: true,
  });
});

test('tile recriado (contador reiniciou) nao zera as tentativas', () => {
  const w = createStallWatch(OPTS);
  w.observe('k', { watched: true, frames: 105, now: 0 });
  assert.equal(w.observe('k', { watched: true, frames: 105, now: 6000 }).attempts, 1);
  // A cura refez a conexao: o <video> novo comeca do zero e segue sem imagem.
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 7000 }), null);
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 13000 }), null, 'ainda no intervalo da tentativa 1');
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 27000 }).attempts, 2);
});

test('parar de assistir (ou medida indisponivel) esquece o estado', () => {
  const w = createStallWatch(OPTS);
  w.observe('k', { watched: true, frames: 0, now: 0 });
  assert.equal(w.observe('k', { watched: false, frames: 0, now: 3000 }), null);
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 4000 }), null, 'recomeca a contar');
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 9000 }), null);
  assert.equal(w.observe('k', { watched: true, frames: 0, now: 10000 }).action, 'heal');
  assert.equal(w.observe('k', { watched: true, frames: null, now: 11000 }), null);
});

test('reset esquece tentativas e intervalo da sessao anterior', () => {
  const w = createStallWatch(OPTS);
  w.observe('7|screen', { watched: true, frames: 0, now: 0 });
  assert.equal(w.observe('7|screen', { watched: true, frames: 0, now: 6000 }).attempts, 1);

  w.reset();
  w.observe('7|screen', { watched: true, frames: 0, now: 7000 });
  assert.equal(w.observe('7|screen', { watched: true, frames: 0, now: 13000 }).attempts, 1);
});

test('entrada esperada sem conexao nem tile pede cura com a mesma histerese', () => {
  const w = createStallWatch(OPTS);
  assert.equal(w.observe('relay|screen@origem', {
    watched: true, hasInbound: false, frames: null, now: 0,
  }), null);
  assert.equal(w.observe('relay|screen@origem', {
    watched: true, hasInbound: false, frames: null, now: 5999,
  }), null);
  assert.deepEqual(w.observe('relay|screen@origem', {
    watched: true, hasInbound: false, frames: null, now: 6000,
  }), { action: 'heal', stalledFor: 6000, attempts: 1 });
  assert.equal(w.observe('relay|screen@origem', {
    watched: true, hasInbound: false, frames: null, now: 8000,
  }), null, 'respeita o mesmo intervalo entre pedidos');
});

test('tentativas de repasse sao por filho e kind, com backoff e teto', () => {
  const retry = createRelayRetry({ baseDelayMs: 1000, maxAttempts: 3 });
  assert.deepEqual(retry.next('folha-a|screen@origem'), {
    action: 'retry', attempts: 1, delayMs: 1000,
  });
  assert.deepEqual(retry.next('folha-b|screen@origem'), {
    action: 'retry', attempts: 1, delayMs: 1000,
  }, 'outro filho comeca do proprio contador');
  assert.deepEqual(retry.next('folha-a|camera@origem'), {
    action: 'retry', attempts: 1, delayMs: 1000,
  }, 'outro kind comeca do proprio contador');
  assert.deepEqual(retry.next('folha-a|screen@origem'), {
    action: 'retry', attempts: 2, delayMs: 2000,
  });
  assert.deepEqual(retry.next('folha-a|screen@origem'), {
    action: 'retry', attempts: 3, delayMs: 4000,
  });
  assert.deepEqual(retry.next('folha-a|screen@origem'), {
    action: 'give-up', attempts: 3,
  });
  assert.equal(retry.next('folha-a|screen@origem'), null, 'nao repete o abandono');
});

test('repasse que voltou limpa o contador do filho e kind', () => {
  const retry = createRelayRetry({ baseDelayMs: 1000, maxAttempts: 3 });
  retry.next('folha|screen@origem');
  retry.next('folha|screen@origem');
  retry.reset('folha|screen@origem');
  assert.deepEqual(retry.next('folha|screen@origem'), {
    action: 'retry', attempts: 1, delayMs: 1000,
  });
});

function fakeRetryClock() {
  let nextHandle = 1;
  const timers = new Map();
  return {
    setTimeout(fn, delayMs) {
      const handle = nextHandle++;
      timers.set(handle, { fn, delayMs });
      return handle;
    },
    clearTimeout(handle) {
      timers.delete(handle);
    },
    fireOnly() {
      assert.equal(timers.size, 1, 'esperava exatamente um retry agendado');
      const [handle, timer] = timers.entries().next().value;
      timers.delete(handle);
      timer.fn();
      return timer.delayMs;
    },
    get size() {
      return timers.size;
    },
  };
}

test('falhas consecutivas de repasse sem conexao fazem backoff de 1/2/4 s e desistem', () => {
  const clock = fakeRetryClock();
  const retry = createRelayRetry({
    baseDelayMs: 1000,
    maxAttempts: 3,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  const key = 'folha|screen@origem';
  const callbacks = [];
  const schedule = () => retry.failed(key, () => callbacks.push('retry'));

  assert.deepEqual(schedule(), { action: 'retry', attempts: 1, delayMs: 1000 });
  assert.equal(clock.fireOnly(), 1000);
  assert.deepEqual(schedule(), { action: 'retry', attempts: 2, delayMs: 2000 });
  assert.equal(clock.fireOnly(), 2000);
  assert.deepEqual(schedule(), { action: 'retry', attempts: 3, delayMs: 4000 });
  assert.equal(clock.fireOnly(), 4000);
  assert.deepEqual(schedule(), { action: 'give-up', attempts: 3 });
  assert.deepEqual(callbacks, ['retry', 'retry', 'retry']);
});

test('teardown cancela todos os timers de retry pendentes', () => {
  const clock = fakeRetryClock();
  const retry = createRelayRetry({ setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  let fired = 0;
  retry.failed('a|screen@origem', () => { fired += 1; });
  retry.failed('b|camera@origem', () => { fired += 1; });

  retry.clear();
  assert.equal(clock.size, 0);
  assert.equal(fired, 0);
});

test('cancelWhere cancela somente retries da origem e kind encerrados', () => {
  const clock = fakeRetryClock();
  const retry = createRelayRetry({ setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  let own = 0;
  let thirdParty = 0;
  retry.failed('leaf-a|screen@me', () => { own += 1; });
  retry.failed('leaf-b|screen@other', () => { thirdParty += 1; });

  retry.cancelWhere((key) => key.endsWith('|screen@me'));
  assert.equal(clock.size, 1);
  clock.fireOnly();
  assert.equal(own, 0);
  assert.equal(thirdParty, 1);
});

test('so connectionState connected zera o contador de retry', () => {
  const clock = fakeRetryClock();
  const retry = createRelayRetry({ setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const key = 'folha|screen@origem';

  retry.failed(key, () => {});
  clock.fireOnly();
  retry.connectionState(key, 'connecting');
  assert.deepEqual(retry.failed(key, () => {}), { action: 'retry', attempts: 2, delayMs: 2000 });

  retry.connectionState(key, 'connected');
  assert.deepEqual(retry.failed(key, () => {}), { action: 'retry', attempts: 1, delayMs: 1000 });
});

test('pedido explicito depois da desistência reinicia o ciclo de retry', () => {
  const clock = fakeRetryClock();
  const retry = createRelayRetry({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  const key = 'folha|screen@origem';

  for (let attempt = 0; attempt < 3; attempt += 1) {
    retry.failed(key, () => {});
    clock.fireOnly();
  }
  assert.deepEqual(retry.failed(key, () => {}), { action: 'give-up', attempts: 3 });

  retry.restart(key);
  assert.deepEqual(retry.failed(key, () => {}), { action: 'retry', attempts: 1, delayMs: 1000 });
});

// R-01 (auditoria 2026-11-25): o relay escondido decide pela entrada.
test('relayInputStalled: entrada sem quadros decodificados na janela e defeito antes do relay', () => {
  const { relayInputStalled } = require('./stallwatch');
  const h = (pares) => pares.map(([at, framesDecoded]) => ({ at, sample: { framesDecoded } }));
  assert.equal(relayInputStalled({ history: h([[0, 50], [2000, 50], [4000, 50], [6000, 50]]), now: 6500 }), true);
  assert.equal(relayInputStalled({ history: h([[0, 50], [2000, 51], [4000, 52], [6000, 53]]), now: 6500 }), false,
    'quadros chegando: a perna com problema e a do filho');
  assert.equal(relayInputStalled({ hasInbound: false, history: [], now: 0 }), true, 'sem entrada nenhuma');
});

test('relayInputStalled: sem prova nao culpa a entrada', () => {
  const { relayInputStalled } = require('./stallwatch');
  const h = (pares) => pares.map(([at, framesDecoded]) => ({ at, sample: { framesDecoded } }));
  assert.equal(relayInputStalled({ history: [], now: 0 }), false, 'sem amostra');
  assert.equal(relayInputStalled({ history: undefined, now: 0, hasInbound: true }), false);
  assert.equal(relayInputStalled({ history: h([[0, 50], [2000, 50]]), now: 2100 }), false, 'janela curta');
  assert.equal(relayInputStalled({ history: h([[0, 50], [6000, 50]]), now: 20000 }), false, 'amostra velha');
  assert.equal(relayInputStalled({ history: h([[0, 900], [6000, 3]]), now: 6000 }), false,
    'contador recomecou: PC nova a caminho');
});
