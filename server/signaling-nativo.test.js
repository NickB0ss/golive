'use strict';
// Mensagens do video nativo (P2.6, spec 2026-11-25-protocolo-video-nativo.md secao 9.3):
// nativo-oferta, nativo-resposta e nativo-fim. Mesmo padrao do 'reoffer': destino na mesma sala,
// campos reconstruidos um a um, `from` carimbado, teto proprio; a resposta ganha o `endereco`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { createSignalingServer } = require('./signaling-core');

function once(ws, type) {
  return new Promise((resolve) => {
    function onMessage(raw) {
      const msg = JSON.parse(raw.toString());
      if (msg.type === type) {
        ws.off('message', onMessage);
        resolve(msg);
      }
    }
    ws.on('message', onMessage);
  });
}

function noMessageWithin(ws, type, ms = 100) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      resolve();
    }, ms);
    function onMessage(raw) {
      const msg = JSON.parse(raw.toString());
      if (msg.type !== type) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      reject(new Error(`recebeu ${type} invalido: ${JSON.stringify(msg)}`));
    }
    ws.on('message', onMessage);
  });
}

async function entrar(port, name) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'join', room: 'geral', name }));
  const welcome = await once(ws, 'welcome');
  return { ws, welcome };
}

/** Sala com Ana (emissora) e Bruno (receptor); roda `fn` e fecha tudo. */
async function sala(fn) {
  const server = await createSignalingServer({ port: 0 });
  const a = await entrar(server.port, 'Ana');
  const b = await entrar(server.port, 'Bruno');
  try {
    await fn(a, b);
  } finally {
    a.ws.close();
    b.ws.close();
    await server.close();
  }
}

const chave = () => crypto.randomBytes(32).toString('base64');
const oferta = (a, b, extra = {}) => ({
  type: 'nativo-oferta', to: b.welcome.id, kind: 'screen', origem: a.welcome.id, sessao: 123456,
  chave: chave(), protocolo: 1, fecN: 10, ...extra,
});

test('nativo-oferta chega ao receptor com os campos do protocolo e o from carimbado', async () => {
  await sala(async (a, b) => {
    const msg = oferta(a, b, { extra: 'nao viaja', from: 'falso' });
    const chegou = once(b.ws, 'nativo-oferta');
    a.ws.send(JSON.stringify(msg));
    assert.deepEqual(await chegou, {
      type: 'nativo-oferta', to: b.welcome.id, kind: 'screen', origem: a.welcome.id, sessao: 123456,
      chave: msg.chave, protocolo: 1, fecN: 10, from: a.welcome.id,
    });
  });
});

test('nativo-oferta fora do formato e descartada', async () => {
  await sala(async (a, b) => {
    const ruins = [
      { sessao: 0 }, { sessao: 2 ** 32 }, { sessao: '5' }, { kind: 'camera' }, { chave: 'curta' },
      { chave: crypto.randomBytes(31).toString('base64') }, { fecN: 33 }, { protocolo: 0 },
      { origem: '999999' }, // origem que nao esta na sala
    ];
    for (const r of ruins) {
      const nada = noMessageWithin(b.ws, 'nativo-oferta', 60);
      a.ws.send(JSON.stringify(oferta(a, b, r)));
      await nada;
    }
  });
});

test('nativo-resposta aceita leva a porta e o endereco de quem respondeu', async () => {
  await sala(async (a, b) => {
    const chegou = once(a.ws, 'nativo-resposta');
    b.ws.send(JSON.stringify({ type: 'nativo-resposta', to: a.welcome.id, sessao: 123456, aceita: true, porta: 9020,
      motivo: 'ignorado', endereco: '6.6.6.6' }));
    // No teste todo mundo entra por 127.0.0.1: o endereco sai do socket do emissor (o local do
    // servidor), que tambem e 127.0.0.1. Um `endereco` vindo do cliente nunca passa.
    assert.deepEqual(await chegou, {
      type: 'nativo-resposta', to: a.welcome.id, sessao: 123456, aceita: true, porta: 9020,
      from: b.welcome.id, endereco: '127.0.0.1',
    });
  });
});

test('nativo-resposta recusada leva so o motivo; formatos ruins sao descartados', async () => {
  await sala(async (a, b) => {
    const chegou = once(a.ws, 'nativo-resposta');
    b.ws.send(JSON.stringify({ type: 'nativo-resposta', to: a.welcome.id, sessao: 7, aceita: false,
      motivo: 'sem-decoder', porta: 9020 }));
    assert.deepEqual(await chegou, {
      type: 'nativo-resposta', to: a.welcome.id, sessao: 7, aceita: false, motivo: 'sem-decoder', from: b.welcome.id,
    });
    for (const r of [{ aceita: true }, { aceita: true, porta: 70000 }, { aceita: false, motivo: 'outro' },
      { aceita: 'sim', porta: 9020 }]) {
      const nada = noMessageWithin(a.ws, 'nativo-resposta', 60);
      b.ws.send(JSON.stringify({ type: 'nativo-resposta', to: a.welcome.id, sessao: 7, ...r }));
      await nada;
    }
  });
});

test('nativo-fim vai nos dois sentidos com os motivos do TCHAU', async () => {
  await sala(async (a, b) => {
    const emB = once(b.ws, 'nativo-fim');
    a.ws.send(JSON.stringify({ type: 'nativo-fim', to: b.welcome.id, sessao: 9, motivo: 'webrtc' }));
    assert.deepEqual(await emB, { type: 'nativo-fim', to: b.welcome.id, sessao: 9, motivo: 'webrtc', from: a.welcome.id });
    const emA = once(a.ws, 'nativo-fim');
    b.ws.send(JSON.stringify({ type: 'nativo-fim', to: a.welcome.id, sessao: 9, motivo: 'silencio' }));
    assert.equal((await emA).motivo, 'silencio');
    const nada = noMessageWithin(b.ws, 'nativo-fim', 60);
    a.ws.send(JSON.stringify({ type: 'nativo-fim', to: b.welcome.id, sessao: 9, motivo: 'qualquer' }));
    await nada;
  });
});

test('nativo-* tem teto de 10 por segundo por remetente, somando os tres tipos', async () => {
  await sala(async (a, b) => {
    let recebidos = 0;
    b.ws.on('message', (raw) => {
      if (JSON.parse(raw.toString()).type.startsWith('nativo-')) recebidos += 1;
    });
    for (let i = 0; i < 8; i += 1) a.ws.send(JSON.stringify(oferta(a, b, { sessao: i + 1 })));
    for (let i = 0; i < 5; i += 1) {
      a.ws.send(JSON.stringify({ type: 'nativo-fim', to: b.welcome.id, sessao: i + 1, motivo: 'fim' }));
    }
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(recebidos, 10);
  });
});

test('destino inexistente ou malformado: nada chega a ninguem', async () => {
  await sala(async (a, b) => {
    const nada = noMessageWithin(b.ws, 'nativo-oferta', 80);
    a.ws.send(JSON.stringify(oferta(a, b, { to: '999999' })));
    a.ws.send(JSON.stringify(oferta(a, b, { to: 5 })));
    await nada;
  });
});
