'use strict';
// Log da sala (0.30.5): o servidor repassa o lote de log de um membro para a
// sala, e avisa quem hospeda quando um membro cai ou volta (diagnostico de
// queda do lado da sala).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createSignalingServer, parseLog } = require('./signaling-core');

function once(ws, type, ms = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off('message', onMessage); reject(new Error(`sem ${type}`)); }, ms);
    function onMessage(raw) {
      const msg = JSON.parse(raw.toString());
      if (msg.type === type) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(msg);
      }
    }
    ws.on('message', onMessage);
  });
}

function nada(ws, type, ms = 300) {
  return new Promise((resolve, reject) => {
    function onMessage(raw) {
      if (JSON.parse(raw.toString()).type === type) reject(new Error(`chegou ${type} sem dever`));
    }
    ws.on('message', onMessage);
    setTimeout(() => { ws.off('message', onMessage); resolve(); }, ms);
  });
}

async function entrar(port, name, extra = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'join', room: 'geral', name, ...extra }));
  const welcome = await once(ws, 'welcome');
  return { ws, welcome };
}

test('parseLog reconstroi o lote e recusa o que foge do formato', () => {
  assert.deepEqual(parseLog({ sessao: 'abc123', seq: 4, linhas: ['a', 'b'], perdidas: 2, extra: 'x' }),
    { sessao: 'abc123', seq: 4, linhas: ['a', 'b'], perdidas: 2 });
  assert.equal(parseLog({ sessao: 'abc123', seq: 1, linhas: ['x'.repeat(3000)] }).linhas[0].length, 2000);
  assert.equal(parseLog({ sessao: 'abc123', seq: 1, linhas: ['a'] }).perdidas, 0);
  assert.equal(parseLog({ sessao: 'a b', seq: 1, linhas: ['a'] }), null);
  assert.equal(parseLog({ sessao: 'abc123', seq: -1, linhas: ['a'] }), null);
  assert.equal(parseLog({ sessao: 'abc123', seq: 1, linhas: [] }), null);
  assert.equal(parseLog({ sessao: 'abc123', seq: 1, linhas: [1] }), null);
  assert.equal(parseLog({ sessao: 'abc123', seq: 1, linhas: Array(301).fill('a') }), null);
  assert.equal(parseLog({ sessao: 'abc123', seq: 1, linhas: Array(200).fill('x'.repeat(2000)) }), null);
});

test('o lote de log de um membro chega aos outros com quem mandou, e nao volta para ele', async () => {
  const server = await createSignalingServer({ port: 0 });
  try {
    const a = await entrar(server.port, 'gg');
    const b = await entrar(server.port, 'Nicolas');
    const naA = once(a.ws, 'log');
    const naB = nada(b.ws, 'log');
    b.ws.send(JSON.stringify({ type: 'log', sessao: 'nico0001', seq: 7, linhas: ['[t] [info] oi'], perdidas: 0 }));
    const msg = await naA;
    assert.deepEqual(msg, {
      type: 'log', from: b.welcome.id, nome: 'Nicolas', sessao: 'nico0001', seq: 7, linhas: ['[t] [info] oi'], perdidas: 0,
    });
    await naB;
    a.ws.close();
    b.ws.close();
  } finally {
    await server.close();
  }
});

test('lote invalido ou acima do ritmo nao e repassado (e nao derruba o socket)', async () => {
  const server = await createSignalingServer({ port: 0 });
  try {
    const a = await entrar(server.port, 'gg');
    const b = await entrar(server.port, 'Nicolas');
    const recebidos = [];
    a.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'log') recebidos.push(msg.seq);
    });
    b.ws.send(JSON.stringify({ type: 'log', sessao: 'nico0001', seq: 1, linhas: 'nao e lista' }));
    for (let i = 0; i < 10; i += 1) b.ws.send(JSON.stringify({ type: 'log', sessao: 'nico0001', seq: 10 + i, linhas: ['x'] }));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(recebidos.length >= 1 && recebidos.length <= 5, `repassou ${recebidos.length}`);
    assert.equal(b.ws.readyState, WebSocket.OPEN);
    a.ws.close();
    b.ws.close();
  } finally {
    await server.close();
  }
});

test('onPeerDrop avisa quem hospeda quando um membro cai e quando volta, com o IP dele', async () => {
  const avisos = [];
  const server = await createSignalingServer({ port: 0, onPeerDrop: (aviso) => avisos.push(aviso) });
  try {
    const a = await entrar(server.port, 'gg');
    const b = await entrar(server.port, 'Nicolas', { clientId: 'cliente-nico' });
    b.ws.terminate(); // queda sem frame de close: o servidor ve 1006
    for (let i = 0; i < 40 && avisos.length === 0; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(avisos[0], { peerId: b.welcome.id, ip: '127.0.0.1', motivo: 'queda' });

    const volta = await entrar(server.port, 'Nicolas', { clientId: 'cliente-nico', resumeToken: b.welcome.resumeToken });
    assert.equal(volta.welcome.resumed, true);
    assert.deepEqual(avisos[1], { peerId: b.welcome.id, ip: '127.0.0.1', motivo: 'retomada' });
    a.ws.close();
    volta.ws.close();
  } finally {
    await server.close();
  }
});

test('onPeerDrop que lanca nao derruba a sala', async () => {
  const server = await createSignalingServer({ port: 0, onPeerDrop: () => { throw new Error('defeito'); } });
  try {
    const a = await entrar(server.port, 'gg');
    const b = await entrar(server.port, 'Nicolas');
    b.ws.terminate();
    await new Promise((r) => setTimeout(r, 150));
    const c = await entrar(server.port, 'Ana');
    assert.ok(c.welcome.id);
    a.ws.close();
    c.ws.close();
  } finally {
    await server.close();
  }
});
