'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { criarEnvioLog, REENVIO_MS } = require('./logsala');

function bancada(lotes) {
  let t = 0;
  const enviados = [];
  const envio = criarEnvioLog({
    pegar: async () => lotes.shift() || { sessao: 'abc123', seq: 99, linhas: [], perdidas: 0 },
    enviar: (msg) => enviados.push(msg),
    agora: () => t,
  });
  return { envio, enviados, avancar(ms) { t += ms; } };
}

test('tick manda o lote como {type:log} e nao manda lote vazio', async () => {
  const b = bancada([{ sessao: 'abc123', seq: 1, linhas: ['a', 'b'], perdidas: 3 }]);
  await b.envio.tick();
  await b.envio.tick();
  assert.deepEqual(b.enviados, [{ type: 'log', sessao: 'abc123', seq: 1, linhas: ['a', 'b'], perdidas: 3 }]);
});

test('depois de reconectar reenvia so os lotes da janela antes da queda, sem as perdidas', async () => {
  const b = bancada([
    { sessao: 'abc123', seq: 1, linhas: ['velho'], perdidas: 0 },
    { sessao: 'abc123', seq: 2, linhas: ['recente'], perdidas: 5 },
  ]);
  await b.envio.tick();
  b.avancar(REENVIO_MS);
  await b.envio.tick();
  b.avancar(1000);
  b.envio.reconectou();
  assert.deepEqual(b.enviados.slice(2), [{ type: 'log', sessao: 'abc123', seq: 2, linhas: ['recente'], perdidas: 0 }]);
  // o reenvio e uma vez so
  b.envio.reconectou();
  assert.equal(b.enviados.length, 3);
});

test('tick nao se sobrepoe e falha do pegar nao lanca', async () => {
  let soltar;
  const enviados = [];
  const envio = criarEnvioLog({
    pegar: () => new Promise((resolve) => { soltar = resolve; }),
    enviar: (m) => enviados.push(m),
  });
  const primeiro = envio.tick();
  await envio.tick(); // ignorado: o primeiro ainda espera
  soltar({ sessao: 'abc123', seq: 1, linhas: ['x'], perdidas: 0 });
  await primeiro;
  assert.equal(enviados.length, 1);

  const comDefeito = criarEnvioLog({ pegar: async () => { throw new Error('ipc'); }, enviar: () => {} });
  await comDefeito.tick();
});

test('limpar esquece o que havia para reenviar', async () => {
  const b = bancada([{ sessao: 'abc123', seq: 1, linhas: ['a'], perdidas: 0 }]);
  await b.envio.tick();
  b.envio.limpar();
  b.envio.reconectou();
  assert.equal(b.enviados.length, 1);
});
