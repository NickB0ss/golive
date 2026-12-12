'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { criarLogSala, limparLinha } = require('./logsala');

function pasta() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'golive-logsala-'));
}

function lerSala(dir) {
  const arquivos = fs.readdirSync(path.join(dir, 'sala')).filter((f) => f.endsWith('.log')).sort();
  return fs.readFileSync(path.join(dir, 'sala', arquivos.at(-1)), 'utf8').split('\n').filter(Boolean);
}

test('fora da sala nao guarda nem escreve nada', () => {
  const dir = pasta();
  const ls = criarLogSala({ dir, sessao: 'abc12345' });
  ls.registrar('[t] [info] antes da sala');
  assert.deepEqual(ls.pegar().linhas, []);
  assert.equal(fs.existsSync(path.join(dir, 'sala')), false);
});

test('na sala: escreve as proprias linhas com o rotulo e entrega para mandar, menos o despejo do GPU', () => {
  const dir = pasta();
  const ls = criarLogSala({ dir, sessao: 'abc12345' });
  ls.ativar(true);
  ls.definirEu({ nome: 'Nicolas', id: '2' });
  ls.registrar('[t1] [info] [signaling] conexao aberta');
  ls.registrar('[t2] [info] [gpu] *   Canvas: Hardware accelerated');
  ls.registrar('[t3] [error] [queda] +0s ping=sem resposta');
  const lote = ls.pegar();
  assert.equal(lote.sessao, 'abc12345');
  assert.equal(lote.seq, 1);
  assert.deepEqual(lote.linhas, ['[t1] [info] [signaling] conexao aberta', '[t3] [error] [queda] +0s ping=sem resposta']);
  assert.deepEqual(ls.pegar().linhas, [], 'o que foi entregue sai da fila');
  const arquivo = lerSala(dir);
  assert.match(arquivo[0], /^# GoLive/);
  assert.ok(arquivo.includes('[Nicolas #2 (este PC)] [t3] [error] [queda] +0s ping=sem resposta'));
  assert.ok(!arquivo.some((l) => l.includes('[gpu]')));
  ls.ativar(false);
});

test('linhas dos outros entram no mesmo arquivo, sem repetir o que ja chegou', () => {
  const dir = pasta();
  const ls = criarLogSala({ dir, sessao: 'eu000000' });
  ls.ativar(true);
  ls.gravarDeOutro({ de: '1', nome: 'gg', sessao: 'gg000000', seq: 10, linhas: ['[a] um', '[b] dois'] });
  // reenvio depois de uma queda: 11 ja chegou, 12 e novo
  ls.gravarDeOutro({ de: '1', nome: 'gg', sessao: 'gg000000', seq: 11, linhas: ['[b] dois', '[c] tres'] });
  ls.gravarDeOutro({ de: '3', nome: 'Ana', sessao: 'ana00000', seq: 1, linhas: ['[d] oi'], perdidas: 40 });
  const arquivo = lerSala(dir);
  assert.deepEqual(arquivo.slice(1), [
    '[gg #1] [a] um', '[gg #1] [b] dois', '[gg #1] [c] tres',
    '[Ana #3] (40 linhas nao vieram: a fila de envio encheu)', '[Ana #3] [d] oi',
  ]);
  ls.ativar(false);
});

test('fila cheia descarta as mais velhas e avisa quantas', () => {
  const ls = criarLogSala({ dir: pasta(), sessao: 'abc12345', maxFila: 3 });
  ls.ativar(true);
  for (let i = 1; i <= 5; i += 1) ls.registrar(`[t${i}] linha ${i}`);
  const lote = ls.pegar();
  assert.equal(lote.perdidas, 2);
  assert.equal(lote.seq, 3);
  assert.deepEqual(lote.linhas, ['[t3] linha 3', '[t4] linha 4', '[t5] linha 5']);
  assert.equal(ls.pegar().perdidas, 0);
  ls.ativar(false);
});

test('pegar respeita o teto de bytes por lote', () => {
  const ls = criarLogSala({ dir: pasta(), sessao: 'abc12345' });
  ls.ativar(true);
  for (let i = 0; i < 10; i += 1) ls.registrar('x'.repeat(1000));
  const lote = ls.pegar({ maxBytes: 3500 });
  assert.equal(lote.linhas.length, 3);
  assert.equal(ls.pegar({ maxBytes: 100000 }).seq, 4);
  ls.ativar(false);
});

test('limparLinha tira quebra de linha e controle e corta o tamanho', () => {
  assert.equal(limparLinha('a\nb\r\x1bc'), 'a b  c');
  assert.equal(limparLinha('x'.repeat(5000)).length, 2000);
  assert.equal(limparLinha(42), '');
});

test('guarda so os ultimos arquivos de sala', () => {
  const dir = pasta();
  fs.mkdirSync(path.join(dir, 'sala'));
  for (let i = 0; i < 9; i += 1) fs.writeFileSync(path.join(dir, 'sala', `sala-2026-01-0${i}.log`), 'x');
  const ls = criarLogSala({ dir, sessao: 'abc12345', maxArquivos: 8 });
  ls.ativar(true);
  ls.ativar(false);
  assert.equal(fs.readdirSync(path.join(dir, 'sala')).length, 8);
});
