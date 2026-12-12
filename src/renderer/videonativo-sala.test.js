'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { criarSalaNativa } = require('./videonativo-sala');

/** Sala com tudo de mentira. `habilitado`: envio nativo ligado; `podeReceber`: navegador com decoder. */
function montar({ habilitado = true, podeReceber = true, aceita = true, ligado, agora } = {}) {
  const sinais = [];
  const chamadas = [];
  const tiles = new Map();
  const webrtc = new Map();
  const decs = [];
  const coberturas = [];
  const avisos = [];
  const logs = [];
  let n = 100;
  const api = {
    habilitado: async () => habilitado,
    iniciarEnvio: async (op) => { chamadas.push(['iniciarEnvio', op]); return { ok: true }; },
    novaSessao: async (peerId) => { n += 1; chamadas.push(['novaSessao', peerId]); return { sessao: n, chave: 'K', fecN: 10, protocolo: 1 }; },
    resposta: async (r) => { chamadas.push(['resposta', r]); return true; },
    fimEnvio: async (sessao, motivo) => { chamadas.push(['fimEnvio', sessao, motivo]); return true; },
    pararEnvio: async () => { chamadas.push(['pararEnvio']); },
    pausar: async (p) => { chamadas.push(['pausar', p]); },
    aceitarOferta: async (o) => {
      chamadas.push(['aceitarOferta', o]);
      return aceita ? { aceita: true, porta: 9020 } : { aceita: false, motivo: 'desligado' };
    },
    fimRecepcao: async (sessao, motivo) => { chamadas.push(['fimRecepcao', sessao, motivo]); return true; },
  };
  const sala = criarSalaNativa({
    api,
    enviarSinal: (m) => sinais.push(m),
    meuId: () => '1',
    tileIdFor: (peerId, kind) => (kind === 'screen' ? peerId : `cam-${peerId}`),
    streamWebrtc: (tileId) => webrtc.get(tileId) || null,
    mostrarNoTile: (tileId, stream) => tiles.set(tileId, stream),
    criarDecodificador: (op) => {
      const dec = { op, track: { kind: 'video', nativa: true }, contadores: { entregues: 0, decodificados: 0, erros: 0, recebidos: 0 },
        recebidos: [], fechado: false,
        entregar(q) { this.recebidos.push(q); this.contadores.recebidos += 1; }, fechar() { this.fechado = true; } };
      decs.push(dec);
      return dec;
    },
    criarStream: (tracks) => ({ tracks, getAudioTracks: () => tracks.filter((t) => t.kind === 'audio') }),
    podeReceber: () => podeReceber,
    aoCobertura: (peerId, cobre) => coberturas.push([peerId, cobre]),
    avisarNoTile: (tileId, motivo) => avisos.push([tileId, motivo]),
    log: (l) => logs.push(l),
    ...(agora ? { agora } : {}),
    ...(ligado === undefined ? {} : { ligado: () => ligado }),
  });
  const streamFalso = (nome) => ({ nome, getAudioTracks: () => [{ kind: 'audio', de: nome }] });
  return { sala, sinais, chamadas, tiles, webrtc, decs, streamFalso, coberturas, avisos, logs };
}

test('envio desligado: nada sobe e ninguem recebe oferta', async () => {
  const { sala, sinais, chamadas } = montar({ habilitado: false });
  assert.equal(await sala.iniciarEnvio({ sourceId: 'screen:0:0', fps: 60, kbps: 12000, altura: 1080, peers: ['2'] }), false);
  assert.deepEqual(sinais, []);
  assert.deepEqual(chamadas, []);
});

test('opcao desligada nas Configuracoes: nao transmite e recusa ofertas com "desligado"', async () => {
  const { sala, sinais, chamadas } = montar({ ligado: false });
  assert.equal(await sala.iniciarEnvio({ sourceId: 'screen:0:0', fps: 60, kbps: 12000, altura: 1080, peers: ['2'] }), false);
  await sala.aoMensagem({ type: 'nativo-oferta', from: '3', origem: '3', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  assert.deepEqual(chamadas, []);
  assert.deepEqual(sinais, [{ type: 'nativo-resposta', to: '3', sessao: 7, aceita: false, motivo: 'desligado' }]);
});

test('envio: sobe o exe e oferece a cada espectador, inclusive quem chega depois, uma vez cada', async () => {
  const { sala, sinais, chamadas } = montar();
  assert.equal(await sala.iniciarEnvio({ sourceId: 'screen:0:0', fps: 60, kbps: 12000, altura: 1080, peers: ['2', '3'] }), true);
  assert.deepEqual(chamadas[0], ['iniciarEnvio', { sourceId: 'screen:0:0', fps: 60, kbps: 12000, altura: 1080 }]);
  await sala.ofertar('4');
  await sala.ofertar('2'); // ja tem sessao
  assert.deepEqual(sinais.map((s) => [s.type, s.to, s.sessao]), [
    ['nativo-oferta', '2', 101], ['nativo-oferta', '3', 102], ['nativo-oferta', '4', 103]]);
  assert.deepEqual(sinais[0], { type: 'nativo-oferta', to: '2', kind: 'screen', origem: '1', sessao: 101, chave: 'K',
    protocolo: 1, fecN: 10 });
});

test('resposta e fim do espectador vao ao main; resposta de outro peer e ignorada', async () => {
  const { sala, chamadas } = montar();
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
  await sala.aoMensagem({ type: 'nativo-resposta', from: '9', sessao: 101, aceita: true, porta: 9020, endereco: 'x' });
  await sala.aoMensagem({ type: 'nativo-resposta', from: '2', sessao: 101, aceita: true, porta: 9020,
    endereco: '192.168.0.2' });
  assert.deepEqual(chamadas.filter((c) => c[0] === 'resposta'), [['resposta', { sessao: 101, aceita: true, porta: 9020,
    endereco: '192.168.0.2', motivo: undefined }]]);
  await sala.aoMensagem({ type: 'nativo-fim', from: '2', sessao: 101, motivo: 'fim' });
  assert.deepEqual(chamadas.at(-1), ['fimEnvio', 101, 'fim']);
  assert.equal(sala.sessoesEnvio.size, 0);
});

test('parar o envio avisa cada espectador e para o exe; pausa so com envio ligado', async () => {
  const { sala, sinais, chamadas } = montar();
  sala.pausar(true);
  assert.equal(chamadas.length, 0);
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
  sala.pausar(true);
  assert.deepEqual(chamadas.at(-1), ['pausar', true]);
  await sala.pararEnvio();
  assert.deepEqual(sinais.at(-1), { type: 'nativo-fim', to: '2', sessao: 101, motivo: 'fim' });
  assert.deepEqual(chamadas.at(-1), ['pararEnvio']);
  assert.equal(sala.enviando, false);
});

test('eventos do main: fim de sessao vira nativo-fim; exe caiu avisa todos com "falha"', async () => {
  const { sala, sinais } = montar();
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3'] });
  sala.aoEventoMain({ tipo: 'envio-fim', sessao: 101, peerId: '2', motivo: 'silencio' });
  assert.deepEqual(sinais.at(-1), { type: 'nativo-fim', to: '2', sessao: 101, motivo: 'silencio' });
  sala.aoEventoMain({ tipo: 'envio-caiu', codigo: 3, sessoes: [] });
  assert.deepEqual(sinais.at(-1), { type: 'nativo-fim', to: '3', sessao: 102, motivo: 'falha' });
  assert.equal(sala.enviando, false);
});

test('recepcao: sem decoder recusa com "sem-decoder"; main recusando passa o motivo', async () => {
  const a = montar({ podeReceber: false });
  await a.sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  assert.deepEqual(a.sinais, [{ type: 'nativo-resposta', to: '5', sessao: 7, aceita: false, motivo: 'sem-decoder' }]);
  const b = montar({ aceita: false });
  await b.sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  assert.deepEqual(b.sinais, [{ type: 'nativo-resposta', to: '5', sessao: 7, aceita: false, motivo: 'desligado' }]);
});

test('recepcao: aceita, o tile troca para o video nativo no 1o quadro com o audio do WebRTC, e volta no fim', async () => {
  const { sala, sinais, tiles, webrtc, decs, streamFalso, chamadas } = montar();
  const rtc = streamFalso('rtc');
  webrtc.set('5', rtc);
  await sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  assert.deepEqual(sinais, [{ type: 'nativo-resposta', to: '5', sessao: 7, aceita: true, porta: 9020 }]);
  const enviados = [];
  const porta = { postMessage: (m) => enviados.push(m), start() {} };
  sala.aoPorta(porta);
  porta.onmessage({ data: { sessao: 7, quadro: 1, keyframe: true, dados: new Uint8Array(4) } });
  assert.equal(tiles.has('5'), false); // nada decodificado ainda
  decs[0].contadores.entregues = 1;
  porta.onmessage({ data: { sessao: 7, quadro: 2, keyframe: false, dados: new Uint8Array(4) } });
  const s = tiles.get('5');
  assert.equal(s.tracks[0].nativa, true);
  assert.deepEqual(s.getAudioTracks(), [{ kind: 'audio', de: 'rtc' }]);
  // O decoder pede keyframe pela porta, com a sessao.
  decs[0].op.aoPedirKeyframe(2);
  assert.deepEqual(enviados, [{ tipo: 'pedirKeyframe', sessao: 7, motivo: 2 }]);
  // Conexao WebRTC refeita: o video continua o nativo, o audio passa a ser o novo.
  const novo = sala.streamParaTile('5', streamFalso('rtc2'));
  assert.equal(novo.tracks[0].nativa, true);
  assert.deepEqual(novo.getAudioTracks(), [{ kind: 'audio', de: 'rtc2' }]);
  // Quem transmite encerra: o tile volta ao WebRTC e o main fecha a sessao.
  await sala.aoMensagem({ type: 'nativo-fim', from: '5', sessao: 7, motivo: 'fim' });
  assert.equal(tiles.get('5'), rtc);
  assert.equal(decs[0].fechado, true);
  assert.deepEqual(chamadas.at(-1), ['fimRecepcao', 7, 'fim']);
});

test('tileNoNativo: so depois do 1o quadro na tela e ate o fim da sessao (o vigia do WebRTC deixa o tile)', async () => {
  const { sala, decs } = montar();
  assert.equal(sala.tileNoNativo('5'), false);
  await sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  const porta = { postMessage() {}, start() {} };
  sala.aoPorta(porta);
  porta.onmessage({ data: { sessao: 7, quadro: 1, keyframe: true, dados: new Uint8Array(4) } });
  assert.equal(sala.tileNoNativo('5'), false); // sessao aberta, mas o tile ainda mostra o WebRTC
  decs[0].contadores.entregues = 1;
  porta.onmessage({ data: { sessao: 7, quadro: 2, keyframe: false, dados: new Uint8Array(4) } });
  assert.equal(sala.tileNoNativo('5'), true);
  assert.equal(sala.tileNoNativo('6'), false);
  await sala.aoMensagem({ type: 'nativo-fim', from: '5', sessao: 7, motivo: 'fim' });
  assert.equal(sala.tileNoNativo('5'), false);
});

test('recepcao: fim decidido no main (silencio) avisa quem transmite e nao chama o main de volta', async () => {
  const { sala, sinais, chamadas } = montar();
  await sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  sala.aoEventoMain({ tipo: 'recepcao-fim', sessao: 7, motivo: 'silencio' });
  assert.deepEqual(sinais.at(-1), { type: 'nativo-fim', to: '5', sessao: 7, motivo: 'silencio' });
  assert.equal(chamadas.filter((c) => c[0] === 'fimRecepcao').length, 0);
});

test('oferta nova da mesma origem substitui a sessao anterior', async () => {
  const { sala, decs } = montar();
  await sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  await sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 8, chave: 'K', fecN: 10, protocolo: 1 });
  assert.equal(decs[0].fechado, true);
  assert.deepEqual([...sala.sessoesRecepcao.keys()], [8]);
});

test('peer que sai encerra as sessoes com ele nos dois papeis, sem mensagem', async () => {
  const { sala, sinais, chamadas, decs } = montar();
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['5'] });
  await sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  const antes = sinais.length;
  sala.peerSaiu('5');
  assert.equal(sinais.length, antes);
  assert.deepEqual(chamadas.filter((c) => c[0] === 'fimEnvio'), [['fimEnvio', 101, 'fim']]);
  assert.equal(decs[0].fechado, true);
});

test('cobertura: o nativo chegando suspende o WebRTC do espectador; qualquer fim religa', async () => {
  const { sala, coberturas } = montar();
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3'] });
  sala.aoEventoMain({ tipo: 'envio-entregando', sessao: 101, peerId: '2' });
  sala.aoEventoMain({ tipo: 'envio-entregando', sessao: 101, peerId: '9' }); // sessao nao e dele: ignora
  assert.equal(sala.cobre('2'), true);
  assert.deepEqual(coberturas, [['2', true]]);
  // Fim pedido pelo espectador religa o WebRTC dele.
  await sala.aoMensagem({ type: 'nativo-fim', from: '2', sessao: 101, motivo: 'falha' });
  assert.equal(sala.cobre('2'), false);
  assert.deepEqual(coberturas.at(-1), ['2', false]);
  // Fim decidido no main (silencio) e queda do exe tambem.
  sala.aoEventoMain({ tipo: 'envio-entregando', sessao: 102, peerId: '3' });
  sala.aoEventoMain({ tipo: 'envio-fim', sessao: 102, peerId: '3', motivo: 'silencio' });
  assert.deepEqual(coberturas.at(-1), ['3', false]);
  await sala.ofertar('3');
  sala.aoEventoMain({ tipo: 'envio-entregando', sessao: 103, peerId: '3' });
  sala.aoEventoMain({ tipo: 'envio-caiu', codigo: 3, sessoes: [] });
  assert.deepEqual(coberturas.at(-1), ['3', false]);
});

test('cobertura: parar o envio religa todos', async () => {
  const { sala, coberturas } = montar();
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
  sala.aoEventoMain({ tipo: 'envio-entregando', sessao: 101, peerId: '2' });
  await sala.pararEnvio();
  assert.deepEqual(coberturas, [['2', true], ['2', false]]);
});

test('recepcao: decoder errando seguido ou quadros sem imagem encerram com "falha" e avisam quem transmite', async () => {
  const { sala, sinais, decs } = montar();
  const porta = { postMessage() {}, start() {} };
  sala.aoPorta(porta);
  await sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  decs[0].contadores.erros = 3;
  porta.onmessage({ data: { sessao: 7, quadro: 1, keyframe: true, dados: new Uint8Array(4) } });
  assert.deepEqual(sinais.at(-1), { type: 'nativo-fim', to: '5', sessao: 7, motivo: 'falha' });
  assert.equal(decs[0].fechado, true);

  await sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 8, chave: 'K', fecN: 10, protocolo: 1 });
  for (let q = 1; q < 120; q += 1) porta.onmessage({ data: { sessao: 8, quadro: q, keyframe: q === 1, dados: new Uint8Array(4) } });
  assert.equal(decs[1].fechado, false); // 119 quadros: ainda espera
  porta.onmessage({ data: { sessao: 8, quadro: 120, keyframe: false, dados: new Uint8Array(4) } });
  assert.deepEqual(sinais.at(-1), { type: 'nativo-fim', to: '5', sessao: 8, motivo: 'falha' });
});

/** Sessao 7 de '5' aceita e ja na tela (um quadro decodificado e entregue). */
async function recepcaoAtiva(m) {
  const porta = { postMessage() {}, start() {} };
  m.sala.aoPorta(porta);
  m.webrtc.set('5', m.streamFalso('rtc'));
  await m.sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  m.decs[0].contadores.entregues = 1;
  m.decs[0].contadores.decodificados = 1;
  porta.onmessage({ data: { sessao: 7, quadro: 1, keyframe: true, dados: new Uint8Array(4) } });
  assert.equal(m.tiles.get('5').tracks[0].nativa, true);
  return porta;
}

test('P2.7: no meio da sessao, ~5 s de quadros sem nenhum decodificado volta ao WebRTC com aviso', async () => {
  const m = montar();
  const porta = await recepcaoAtiva(m);
  const quadro = (q) => porta.onmessage({ data: { sessao: 7, quadro: q, keyframe: false, dados: new Uint8Array(4) } });
  // Decoder andando: nada acontece, por mais quadros que cheguem.
  for (let q = 2; q < 400; q += 1) {
    m.decs[0].contadores.decodificados += 1;
    quadro(q);
  }
  assert.equal(m.decs[0].fechado, false);
  // Decoder parado (esperando keyframe que nao vem): 299 quadros ainda esperam, o 300o desiste.
  for (let q = 400; q < 400 + 299; q += 1) quadro(q);
  assert.equal(m.decs[0].fechado, false);
  quadro(699);
  assert.equal(m.decs[0].fechado, true);
  assert.deepEqual(m.sinais.at(-1), { type: 'nativo-fim', to: '5', sessao: 7, motivo: 'falha' });
  assert.equal(m.tiles.get('5').nome, 'rtc');
  assert.deepEqual(m.avisos, [['5', 'falha']]);
});

test('P2.7: o aviso no tile e so para volta por falha de um tile que estava no nativo', async () => {
  const m = montar();
  await recepcaoAtiva(m);
  await m.sala.aoMensagem({ type: 'nativo-fim', from: '5', sessao: 7, motivo: 'fim' });
  assert.deepEqual(m.avisos, []); // fim normal (parou de transmitir): sem aviso

  const m2 = montar();
  await recepcaoAtiva(m2);
  m2.sala.aoEventoMain({ tipo: 'recepcao-fim', sessao: 7, motivo: 'silencio' });
  assert.deepEqual(m2.avisos, [['5', 'silencio']]);

  // Quem transmite perdeu o exe: chega nativo-fim "falha".
  const m3 = montar();
  await recepcaoAtiva(m3);
  await m3.sala.aoMensagem({ type: 'nativo-fim', from: '5', sessao: 7, motivo: 'falha' });
  assert.deepEqual(m3.avisos, [['5', 'falha']]);

  // Sessao que nunca chegou a tela: o tile nunca saiu do WebRTC, nada a avisar.
  const m4 = montar();
  await m4.sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10, protocolo: 1 });
  m4.sala.aoEventoMain({ tipo: 'recepcao-fim', sessao: 7, motivo: 'falha' });
  assert.deepEqual(m4.avisos, []);
});

test('P4.4: linha [diag] nativo-tela a cada 10 s por sessao, com o que o decoder fez no intervalo', async () => {
  let t = 0;
  const m = montar({ agora: () => t });
  const porta = await recepcaoAtiva(m);
  const c = m.decs[0].contadores;
  Object.assign(c, { frames_descartados: 0, sem_referencia: 0, pedidos_keyframe: 0, fila_cheia: 0 });
  const quadro = (q) => porta.onmessage({ data: { sessao: 7, quadro: q, keyframe: false, dados: new Uint8Array(4) } });
  for (let q = 2; q <= 600; q += 1) {
    t = q * (10000 / 600);
    c.decodificados += 1;
    c.entregues += 1;
    quadro(q);
  }
  const linhas = m.logs.filter((l) => l.startsWith('[diag] nativo-tela:'));
  assert.equal(linhas.length, 1);
  assert.match(linhas[0], /tile=5 sessao=7 recebidos=\d+ decodificados=\d+ na_tela=\d+ /);
  assert.match(linhas[0], /descartados=0 sem_referencia=0 fila_cheia=0 erros=0 keyframes_pedidos=0/);
});

test('cobertura de relay: o nativo so dispensa o WebRTC se os filhos dele tambem recebem o nativo', async () => {
  // Um relay coberto ainda precisa do video WebRTC pra repassar a uma folha sem nativo (cliente sem
  // decoder, ou nativo que caiu). Sem isto a folha ficaria sem imagem.
  const { sala } = montar();
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3', '4'] });
  sala.aoEventoMain({ tipo: 'envio-entregando', sessao: 101, peerId: '2' });
  sala.aoEventoMain({ tipo: 'envio-entregando', sessao: 102, peerId: '3' });
  assert.equal(sala.dispensaWebrtc('2'), true, 'coberto e sem filhos');
  assert.equal(sala.dispensaWebrtc('2', ['3']), true, 'filho coberto');
  assert.equal(sala.dispensaWebrtc('2', ['3', '4']), false, 'um filho sem nativo');
  assert.equal(sala.dispensaWebrtc('4'), false, 'sem nativo');
  assert.equal(sala.dispensaWebrtc(2, [3]), true, 'id numerico vale como texto');
});
