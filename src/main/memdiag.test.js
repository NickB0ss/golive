'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resumirMemoria, criarVigiaMemoria, PERIODO_MS, SALTO_MB, ALTA_MB } = require('./memdiag');

const proc = (type, pid, privKB, extra = {}) => ({
  type, pid, memory: { privateBytes: privKB, workingSetSize: 1 }, ...extra,
});

test('resumirMemoria soma por tipo (MB) e acha o maior processo', () => {
  const r = resumirMemoria([
    proc('Browser', 1, 150 * 1024),
    proc('Tab', 2, 300 * 1024),
    proc('Tab', 3, 100 * 1024),
    proc('GPU', 4, 600 * 1024),
    proc('Utility', 5, 13 * 1024, { serviceName: 'network.mojom.NetworkService' }),
  ]);
  assert.equal(r.totalMB, 1163);
  assert.deepEqual(r.porTipo, { Browser: 150, Tab: 400, GPU: 600, 'Utility:NetworkService': 13 });
  assert.deepEqual(r.maior, { tipo: 'GPU', pid: 4, mb: 600 });
});

test('resumirMemoria usa o working set sem privateBytes e ignora entrada sem memoria', () => {
  const r = resumirMemoria([{ type: 'Tab', pid: 9, memory: { workingSetSize: 2048 } }, { type: 'GPU', pid: 1 }]);
  assert.equal(r.totalMB, 2);
  assert.deepEqual(r.porTipo, { Tab: 2 });
});

function vigia(totaisMB) {
  let i = 0;
  let t = 0;
  const linhas = [];
  const v = criarVigiaMemoria({
    listar: () => [proc('Tab', 2, totaisMB[i] * 1024)],
    log: (s) => linhas.push(['log', s]),
    erro: (s) => linhas.push(['erro', s]),
    agora: () => t,
  });
  return {
    linhas,
    passo(ms = 60000) { v.amostrar(); i += 1; t += ms; },
  };
}

test('a primeira amostra sempre escreve; depois so no periodo ou num salto de memoria', () => {
  const v = vigia([500, 520, 540, 540 + SALTO_MB, 540 + SALTO_MB + 10]);
  for (let k = 0; k < 5; k += 1) v.passo();
  assert.equal(v.linhas.length, 2, JSON.stringify(v.linhas));
  assert.match(v.linhas[0][1], /^\[diag\] memoria: total=500MB Tab=500 maior=Tab#2:500MB$/);
  assert.match(v.linhas[1][1], new RegExp(`total=${540 + SALTO_MB}MB`));
});

test('sem salto, escreve de novo depois do periodo', () => {
  const v = vigia([500, 500, 500]);
  v.passo(PERIODO_MS - 1);
  v.passo(1);
  v.passo();
  assert.equal(v.linhas.length, 2);
});

test('acima do limite a linha sai como erro, com ALTA', () => {
  const v = vigia([ALTA_MB + 1]);
  v.passo();
  assert.equal(v.linhas[0][0], 'erro');
  assert.match(v.linhas[0][1], /^\[diag\] memoria ALTA: total=/);
});

test('listar que lanca (app encerrando) nao derruba nem escreve', () => {
  const linhas = [];
  const v = criarVigiaMemoria({
    listar: () => { throw new Error('x'); }, log: (s) => linhas.push(s), erro: (s) => linhas.push(s),
  });
  v.amostrar();
  assert.equal(linhas.length, 0);
});
