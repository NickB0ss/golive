'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { criarSalaNativa, seguraDoVideo, SEGURA_MAX_MS, AUDIO_NA_ORIGEM_MS } = require('./videonativo-sala');

/** Sala com tudo de mentira. `habilitado`: envio nativo ligado; `podeReceber`: navegador com decoder. */
function montar({ habilitado = true, podeReceber = true, aceita = true, ligado, agora, segurar = false,
  segurarSessao = false, segurarAceite = false, relogioFila, relogioVideo, falharSinais = 0 } = {}) {
  const partidas = []; // com `segurar`, cada iniciarEnvio do main espera o teste resolver (partidas[i](r))
  const sessoes = []; // com `segurarSessao`, cada novaSessao espera: sessoes[i]() a solta com a sessao dela
  const aceites = []; // com `segurarAceite`, cada aceitarOferta espera aceites[i](r)
  const sinais = [];
  const chamadas = [];
  const tiles = new Map();
  const webrtc = new Map();
  const decs = [];
  const coberturas = [];
  const avisos = [];
  const logs = [];
  const timers = []; // esperar/cancelar de mentira: so disparam quando o teste manda (dispararTimers)
  // A fila da sinalizacao le um relogio que anda 1 s a cada leitura: ela nao segura nada, salvo nos testes
  // dela, que passam o proprio (relogioFila).
  let relogio = 0;
  let falhas = falharSinais; // as primeiras `falharSinais` mensagens lancam (o socket fechado)
  let n = 100;
  const api = {
    habilitado: async () => habilitado,
    iniciarEnvio: async (op) => {
      chamadas.push(['iniciarEnvio', op]);
      return segurar ? new Promise((r) => partidas.push(r)) : { ok: true };
    },
    esquecerPeers: async () => { chamadas.push(['esquecerPeers']); },
    novaSessao: async (peerId) => {
      n += 1;
      chamadas.push(['novaSessao', peerId]);
      const o = { sessao: n, chave: 'K', fecN: 10, protocolo: 1 };
      return segurarSessao ? new Promise((r) => sessoes.push(() => r(o))) : o;
    },
    resposta: async (r) => { chamadas.push(['resposta', r]); return true; },
    fimEnvio: async (sessao, motivo) => { chamadas.push(['fimEnvio', sessao, motivo]); return true; },
    pararEnvio: async () => { chamadas.push(['pararEnvio']); },
    pausar: async (p) => { chamadas.push(['pausar', p]); },
    aceitarOferta: async (o) => {
      chamadas.push(['aceitarOferta', o]);
      if (segurarAceite) return new Promise((r) => aceites.push(r));
      return aceita ? { aceita: true, porta: 9020 } : { aceita: false, motivo: 'desligado' };
    },
    fimRecepcao: async (sessao, motivo) => { chamadas.push(['fimRecepcao', sessao, motivo]); return true; },
  };
  const sala = criarSalaNativa({
    api,
    enviarSinal: (m) => {
      if (falhas > 0) {
        falhas -= 1;
        throw new Error('socket fechado');
      }
      sinais.push(m);
    },
    relogioFila: relogioFila || (() => (relogio += 1000)),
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
    esperar: (fn, ms) => {
      const t = { fn, ms, vivo: true };
      timers.push(t);
      return t;
    },
    cancelar: (t) => { if (t) t.vivo = false; },
    ...(agora ? { agora } : {}),
    ...(relogioVideo ? { relogioVideo } : {}),
    ...(ligado === undefined ? {} : { ligado: typeof ligado === 'function' ? ligado : () => ligado }),
  });
  const streamFalso = (nome) => ({ nome, getAudioTracks: () => [{ kind: 'audio', de: nome }] });
  /** Dispara os timers vivos de agora (os que eles armarem ficam para a proxima chamada). */
  const dispararTimers = () => {
    for (const t of timers.splice(0)) if (t.vivo) t.fn();
  };
  return { sala, sinais, chamadas, tiles, webrtc, decs, streamFalso, coberturas, avisos, logs, partidas, sessoes,
    aceites, timers, dispararTimers };
}

const tick = () => new Promise((r) => setImmediate(r));

/** A vez da fila da sinalizacao (o timer dela e o unico de ate 200 ms): anda o relogio dela e dispara. */
function proximaVez(timers, andar) {
  const vez = timers.find((x) => x.vivo && x.ms <= 200);
  if (!vez) return false;
  andar(vez.ms);
  vez.vivo = false;
  vez.fn();
  return true;
}
const nomes = (chamadas) => chamadas.map((c) => c[0]);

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
  assert.deepEqual(chamadas[0], ['iniciarEnvio', { sourceId: 'screen:0:0', fps: 60, kbps: 12000, altura: 1080,
    pausado: false }]);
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

// Revisao do Codex (18/12/2026): a partida leva centenas de ms no main (lista de monitores). Parar ou trocar
// nesse meio tempo nao chegava ao main e, quando a partida voltava, a fonte parada ligava e ia aos espectadores.
test('parar com a partida ainda no main: o main fica sabendo e a fonte parada nao liga nem e oferecida', async () => {
  const { sala, sinais, chamadas, partidas } = montar({ segurar: true });
  const p = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
  await tick();
  assert.equal(sala.enviando, true, 'subindo conta como enviando (a troca de fonte para os dois)');
  await sala.pararEnvio();
  assert.deepEqual(nomes(chamadas), ['iniciarEnvio', 'pararEnvio']);
  partidas[0]({ ok: true }); // o main armou antes de ler o parar (o parar dele desarma em seguida)
  assert.equal(await p, false);
  assert.equal(sala.enviando, false);
  assert.deepEqual(sinais, []);
  assert.deepEqual(nomes(chamadas), ['iniciarEnvio', 'pararEnvio']);
});

test('troca de fonte com a partida anterior ainda no main: so a fonte nova liga e oferta', async () => {
  const { sala, sinais, chamadas, partidas } = montar({ segurar: true });
  const a = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
  await tick();
  await sala.pararEnvio();
  const b = sala.iniciarEnvio({ sourceId: 'window:5:0', peers: ['2'] });
  await tick();
  partidas[1]({ ok: true });
  assert.equal(await b, true);
  partidas[0]({ ok: true });
  assert.equal(await a, false);
  assert.deepEqual(chamadas.filter((c) => c[0] === 'novaSessao'), [['novaSessao', '2']]);
  assert.equal(sinais.filter((m) => m.type === 'nativo-oferta').length, 1);
  assert.equal(sala.enviando, true);
});

test('troca de fonte com o envio no ar: a fonte velha acaba ja, e um Parar no meio da troca vence a nova', async () => {
  const { sala, sinais, chamadas, partidas, coberturas } = montar({ segurar: true });
  const a = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
  await tick();
  partidas[0]({ ok: true });
  assert.equal(await a, true);
  sala.aoEventoMain({ tipo: 'envio-entregando', sessao: 101, peerId: '2' });
  const b = sala.iniciarEnvio({ sourceId: 'window:5:0', peers: ['2'] }); // a troca, direto
  assert.deepEqual(sinais.at(-1), { type: 'nativo-fim', to: '2', sessao: 101, motivo: 'fim' });
  assert.deepEqual(coberturas.at(-1), ['2', false], 'o WebRTC volta enquanto a fonte nova sobe');
  assert.equal(sala.enviando, true);
  await tick();
  await sala.pararEnvio(); // Parar com a troca ainda no main
  partidas[1]({ ok: true });
  assert.equal(await b, false);
  assert.equal(sala.enviando, false);
  assert.equal(sinais.filter((m) => m.type === 'nativo-oferta').length, 1, 'so a oferta da fonte velha');
  assert.deepEqual(nomes(chamadas).slice(-2), ['iniciarEnvio', 'pararEnvio']);
});

test('pausa pedida enquanto o envio subia vale quando ele sobe; troca de fonte em pausa ja parte pausada', async () => {
  const { sala, chamadas, partidas } = montar({ segurar: true });
  const p = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: [] });
  await tick();
  sala.pausar(true);
  assert.equal(nomes(chamadas).includes('pausar'), false, 'nada no ar ainda');
  partidas[0]({ ok: true });
  assert.equal(await p, true);
  assert.deepEqual(chamadas.at(-1), ['pausar', true]);
  await sala.pararEnvio();
  const q = sala.iniciarEnvio({ sourceId: 'window:5:0', peers: [], pausado: true });
  await tick();
  assert.equal(chamadas.at(-1)[0], 'iniciarEnvio');
  assert.equal(chamadas.at(-1)[1].pausado, true);
  partidas[1]({ ok: true });
  assert.equal(await q, true);
  assert.equal(chamadas.at(-1)[0], 'iniciarEnvio', 'ja partiu pausado: sem outro pausar');
});

test('espectador que chega enquanto o envio sobe recebe a oferta quando ele sobe', async () => {
  const { sala, chamadas, partidas } = montar({ segurar: true });
  const p = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
  await tick();
  await sala.ofertar('3');
  assert.equal(nomes(chamadas).includes('novaSessao'), false);
  partidas[0]({ ok: true });
  assert.equal(await p, true);
  assert.deepEqual(chamadas.filter((c) => c[0] === 'novaSessao'), [['novaSessao', '2'], ['novaSessao', '3']]);
});

test('sala desmontada: o main esquece a taxa e a espera guardadas por espectador', () => {
  const { sala, chamadas } = montar();
  sala.encerrarRecepcoes();
  assert.deepEqual(chamadas, [['esquecerPeers']]);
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
  assert.match(linhas[0], / segurado=0 dif=\?$/, 'sem medida do audio');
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

// ---------- Rodada 3 do Codex (18/12/2026) ----------

test('troca de fonte com o nativo desligado no meio: o main para a fonte velha, e o Parar depois nao repete',
  async () => {
    let ligado = true;
    const { sala, sinais, chamadas } = montar({ ligado: () => ligado });
    await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
    ligado = false; // Configuracoes: video nativo desligado com a transmissao no ar
    assert.equal(await sala.iniciarEnvio({ sourceId: 'window:5:0', peers: ['2'] }), false);
    assert.deepEqual(sinais.at(-1), { type: 'nativo-fim', to: '2', sessao: 101, motivo: 'fim' });
    assert.deepEqual(nomes(chamadas).slice(-1), ['pararEnvio'], 'sem isto o exe da fonte velha ficava armado');
    assert.equal(sala.enviando, false);
    await sala.pararEnvio();
    assert.equal(nomes(chamadas).filter((c) => c === 'pararEnvio').length, 1);
  });

test('oferta que volta do main depois de uma troca nao sai, e a fila da partida nova continua dela', async () => {
  const { sala, sinais, partidas, sessoes } = montar({ segurar: true, segurarSessao: true });
  const a = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
  await tick();
  partidas[0]({ ok: true });
  await tick(); // A no ar; a sessao do 2 ainda no main
  const b = sala.iniciarEnvio({ sourceId: 'window:5:0', peers: ['2'] }); // troca
  await tick();
  await sala.ofertar('3'); // chega com B subindo: entra na fila de B
  sessoes[0](); // a resposta da sessao de A, que o main ja apagou na troca
  assert.equal(await a, true);
  partidas[1]({ ok: true });
  // B oferta um espectador por vez: cada sessao sai do main antes de a proxima ser pedida.
  for (const i of [1, 2]) {
    for (let espera = 0; sessoes.length <= i && espera < 50; espera += 1) await tick();
    assert.ok(sessoes[i], `B pediu a sessao ${i + 1}`);
    sessoes[i]();
  }
  assert.equal(await b, true);
  assert.deepEqual(sinais.filter((m) => m.type === 'nativo-oferta').map((m) => [m.to, m.sessao]),
    [['2', 102], ['3', 103]], 'nem a sessao morta de A, nem o 3 esquecido');
});

test('sessao de A que volta do main com B ja no ar nao vai ao espectador, nem tira a vez da de B', async () => {
  const { sala, sinais, partidas, sessoes } = montar({ segurar: true, segurarSessao: true });
  const a = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] });
  await tick();
  partidas[0]({ ok: true });
  await tick(); // A no ar; a sessao do 2 ainda no main
  const b = sala.iniciarEnvio({ sourceId: 'window:5:0', peers: ['2'] });
  await tick();
  partidas[1]({ ok: true });
  for (let espera = 0; sessoes.length < 2 && espera < 50; espera += 1) await tick();
  sessoes[0](); // a resposta velha chega com B ja no ar
  assert.equal(await a, true);
  sessoes[1]();
  assert.equal(await b, true);
  assert.deepEqual(sinais.filter((m) => m.type === 'nativo-oferta').map((m) => [m.to, m.sessao]), [['2', 102]]);
});

test('nativo-fim de uma oferta que ainda esperava a porta: ela nao entra, e o main fecha a sessao', async () => {
  const { sala, sinais, chamadas, aceites } = montar({ segurarAceite: true });
  const oferta = sala.aoMensagem({ type: 'nativo-oferta', from: '3', origem: '3', sessao: 7, chave: 'K', fecN: 10,
    protocolo: 1 });
  await tick();
  await sala.aoMensagem({ type: 'nativo-fim', from: '3', sessao: 7, motivo: 'fim' });
  aceites[0]({ aceita: true, porta: 9020 });
  await oferta;
  assert.equal(sala.sessoesRecepcao.size, 0);
  assert.deepEqual(chamadas.at(-1), ['fimRecepcao', 7, 'fim']);
  assert.deepEqual(sinais, [], 'quem transmite ja encerrou: nada a responder');
});

test('oferta da fonte nova com a velha ainda esperando a porta: a velha nao entra depois', async () => {
  const { sala, sinais, chamadas, aceites } = montar({ segurarAceite: true });
  const oferta = (sessao) => sala.aoMensagem({ type: 'nativo-oferta', from: '3', origem: '3', sessao, chave: 'K',
    fecN: 10, protocolo: 1 });
  const velha = oferta(7);
  await tick();
  const nova = oferta(8);
  await tick();
  aceites[1]({ aceita: true, porta: 9020 }); // a nova encontrou a porta aberta
  await nova;
  // O main ja recusa a velha (gerente.aceitarOferta); aqui ele a aceitou mesmo assim, e a pagina nao a poe
  // no lugar da nova: fecha a sessao e responde a recusa.
  aceites[0]({ aceita: true, porta: 9020 });
  await velha;
  assert.deepEqual([...sala.sessoesRecepcao.keys()], [8]);
  assert.deepEqual(chamadas.at(-1), ['fimRecepcao', 7, 'substituida']);
  assert.deepEqual(sinais.map((m) => [m.sessao, m.aceita, m.motivo]), [[8, true, undefined],
    [7, false, 'substituida']]);
});

test('sala desmontada com oferta esperando a porta: ela nao entra na sala seguinte', async () => {
  const { sala, chamadas, aceites } = montar({ segurarAceite: true });
  const oferta = sala.aoMensagem({ type: 'nativo-oferta', from: '3', origem: '3', sessao: 7, chave: 'K', fecN: 10,
    protocolo: 1 });
  await tick();
  sala.encerrarRecepcoes();
  aceites[0]({ aceita: true, porta: 9020 });
  await oferta;
  assert.equal(sala.sessoesRecepcao.size, 0);
  assert.deepEqual(chamadas.at(-1), ['fimRecepcao', 7, 'fim']);
});

// ---------- Rodada 4 do Codex (18/12/2026) ----------

test('troca de fonte: a queda do exe da fonte anterior no meio da partida nao desarma a nova', async () => {
  const { sala, chamadas, partidas, logs } = montar({ segurar: true });
  const a = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: [] });
  await tick();
  partidas[0]({ ok: true, geracao: 1 });
  assert.equal(await a, true);
  const b = sala.iniciarEnvio({ sourceId: 'window:5:0', peers: [] });
  await tick();
  // O exe de A caiu antes de a troca chegar ao main: o evento vem com a geracao de A.
  sala.aoEventoMain({ tipo: 'envio-caiu', codigo: 3, sessoes: [], geracao: 1 });
  partidas[1]({ ok: true, geracao: 2 });
  assert.equal(await b, true);
  assert.equal(sala.enviando, true);
  assert.match(logs.at(-2), /fonte anterior caiu \(3\)/);
  await sala.pararEnvio();
  assert.deepEqual(nomes(chamadas).filter((n) => n === 'pararEnvio'), ['pararEnvio'], 'o Parar chega ao main');
});

test('a queda do exe da fonte de agora (mesma geracao) desarma: o Parar seguinte nao vai ao main', async () => {
  const { sala, chamadas, partidas } = montar({ segurar: true });
  const a = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: [] });
  await tick();
  partidas[0]({ ok: true, geracao: 1 });
  await a;
  sala.aoEventoMain({ tipo: 'envio-caiu', codigo: 3, sessoes: [], geracao: 1 });
  assert.equal(sala.enviando, false);
  await sala.pararEnvio();
  assert.equal(nomes(chamadas).includes('pararEnvio'), false);
});

test('malha desmontada (reconexao sem retomada): as sessoes de envio acabam e o id que volta recebe oferta nova',
  async () => {
    const { sala, chamadas, sinais, coberturas } = montar();
    await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['7'] });
    sala.aoEventoMain({ tipo: 'envio-entregando', sessao: 101, peerId: '7' });
    assert.equal(sala.cobre('7'), true);
    sala.encerrarRecepcoes();
    assert.deepEqual(chamadas.slice(-2), [['fimEnvio', 101, 'fim'], ['esquecerPeers']]);
    assert.equal(sala.cobre('7'), false);
    assert.equal(sala.dispensaWebrtc('7'), false, 'o 7 da malha nova nao nasce com o video WebRTC suspenso');
    assert.deepEqual(coberturas, [['7', true]], 'nada a religar na malha velha');
    assert.equal(sala.enviando, true, 'a fonte segue armada');
    await sala.ofertar('7');
    assert.equal(sinais.at(-1).type, 'nativo-oferta');
    assert.equal(sinais.at(-1).sessao, 102);
  });

test('malha desmontada com a partida no main: ela nao oferta aos ids da velha, so a quem chegou na nova', async () => {
  const { sala, chamadas, partidas } = montar({ segurar: true });
  const p = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3'] });
  await tick();
  sala.encerrarRecepcoes();
  await sala.ofertar('3'); // o 3 da malha nova chegou com a partida ainda no main
  partidas[0]({ ok: true, geracao: 1 });
  assert.equal(await p, true);
  assert.deepEqual(chamadas.filter((c) => c[0] === 'novaSessao'), [['novaSessao', '3']]);
});

test('malha desmontada com uma oferta esperando o main: ela nao sai, e o main solta a sessao', async () => {
  const { sala, chamadas, sinais, sessoes } = montar({ segurarSessao: true });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: [] });
  const o = sala.ofertar('7');
  await tick();
  sala.encerrarRecepcoes();
  sessoes[0]();
  await o;
  assert.deepEqual(sinais.filter((m) => m.type === 'nativo-oferta'), []);
  assert.deepEqual(chamadas.at(-1), ['fimEnvio', 101, 'fim']);
  assert.equal(sala.sessoesEnvio.size, 0);
});

test('oferta repetida (mesma sessao) com a primeira esperando a porta: abre uma vez, e o nativo-fim vale', async () => {
  const { sala, chamadas, sinais, aceites } = montar({ segurarAceite: true });
  const oferta = { type: 'nativo-oferta', from: '3', origem: '3', sessao: 11, chave: 'K', fecN: 10, protocolo: 1 };
  const primeira = sala.aoMensagem(oferta);
  await tick();
  const segunda = sala.aoMensagem(oferta);
  await tick();
  const abertas = chamadas.filter((c) => c[0] === 'aceitarOferta').length;
  await sala.aoMensagem({ type: 'nativo-fim', from: '3', sessao: 11, motivo: 'fim' });
  for (const soltar of aceites) soltar({ aceita: true, porta: 9020 });
  await primeira;
  await segunda;
  assert.equal(abertas, 1);
  assert.equal(sala.sessoesRecepcao.size, 0);
  assert.deepEqual(chamadas.at(-1), ['fimRecepcao', 11, 'fim']);
  assert.deepEqual(sinais, [], 'nada de aceita depois do fim');
});

test('oferta repetida de uma sessao no ar: ela segue, sem resposta nova nem fim', async () => {
  const { sala, chamadas, sinais, decs } = montar();
  const oferta = { type: 'nativo-oferta', from: '3', origem: '3', sessao: 11, chave: 'K', fecN: 10, protocolo: 1 };
  await sala.aoMensagem(oferta);
  assert.deepEqual(sinais, [{ type: 'nativo-resposta', to: '3', sessao: 11, aceita: true, porta: 9020 }]);
  await sala.aoMensagem(oferta);
  assert.deepEqual([...sala.sessoesRecepcao.keys()], [11]);
  assert.equal(decs[0].fechado, false);
  assert.equal(sinais.length, 1);
  assert.equal(chamadas.filter((c) => c[0] === 'aceitarOferta').length, 1);
  assert.equal(chamadas.some((c) => c[0] === 'fimRecepcao'), false);
});

test('duas ofertas ao mesmo espectador com a sessao ainda no main: sai uma so', async () => {
  const { sala, chamadas, sinais, sessoes } = montar({ segurarSessao: true });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: [] });
  const a = sala.ofertar('8'); // a partida...
  const b = sala.ofertar('8'); // ...e a oferta WebRTC a ele (offerOwnStreamTo)
  await tick();
  assert.equal(sessoes.length, 1);
  sessoes[0]();
  await Promise.all([a, b]);
  assert.equal(chamadas.filter((c) => c[0] === 'novaSessao').length, 1);
  assert.equal(sinais.filter((m) => m.type === 'nativo-oferta').length, 1);
});

test('oferta em curso da fonte anterior nao segura a da fonte nova ao mesmo espectador', async () => {
  const { sala, sinais, sessoes } = montar({ segurarSessao: true });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: [] });
  const velha = sala.ofertar('8');
  await tick();
  const troca = sala.iniciarEnvio({ sourceId: 'window:5:0', peers: ['8'] });
  await tick();
  assert.equal(sessoes.length, 2, 'a fonte nova pediu a sessao dela');
  sessoes[0]();
  sessoes[1]();
  await velha;
  await troca;
  assert.deepEqual(sinais.filter((m) => m.type === 'nativo-oferta').map((m) => m.sessao), [102]);
});

// ---------- Rodada 5 do Codex (18/12/2026) ----------

const sessaoDe = (sala, peerId) => [...sala.sessoesEnvio].find(([, p]) => p === peerId)?.[0] ?? null;

test('oferta sem resposta (perdida com a sinalizacao fora): a sessao sai do main e vai outra; depois de 3, a cada 60 s',
  async () => {
    let t = 0; // o relogio anda com os prazos: a fila da sinalizacao conta por segundo
    const { sala, sinais, chamadas, timers, dispararTimers: disparar, logs } = montar({ agora: () => t });
    const dispararTimers = () => {
      t += 15000;
      disparar();
    };
    await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['8'] });
    assert.deepEqual(sinais.map((m) => [m.type, m.sessao]), [['nativo-oferta', 101]]);
    assert.equal(timers.filter((t) => t.vivo).length, 1);
    assert.equal(timers[0].ms, 15000);
    dispararTimers();
    await tick();
    assert.deepEqual(chamadas.filter((c) => c[0] === 'fimEnvio'), [['fimEnvio', 101, 'fim']]);
    assert.deepEqual(sinais.slice(1).map((m) => [m.type, m.sessao]), [['nativo-fim', 101], ['nativo-oferta', 102]]);
    assert.equal(sinais[1].to, '8');
    dispararTimers();
    await tick();
    dispararTimers(); // a terceira sem resposta: fica no WebRTC e passa a ofertar devagar
    await tick();
    assert.deepEqual(sinais.filter((m) => m.type === 'nativo-oferta').map((m) => m.sessao), [101, 102, 103]);
    assert.deepEqual(chamadas.filter((c) => c[0] === 'fimEnvio').map((c) => c[1]), [101, 102, 103]);
    assert.deepEqual(timers.filter((t) => t.vivo).map((t) => t.ms), [60000]);
    assert.equal(sessaoDe(sala, '8'), null, 'a proxima oferta (offerOwnStreamTo) nao fica barrada');
    assert.match(logs.at(-1), /oferta 103 a 8 sem resposta em 15 s: fica no WebRTC e oferta de novo a cada 60 s/);
    const linhas = logs.length;
    dispararTimers(); // passou 1 min: outra
    await tick();
    assert.equal(sinais.at(-1).sessao, 104);
    dispararTimers(); // sem resposta de novo: mais 1 min, sem outra linha
    await tick();
    assert.deepEqual(timers.filter((t) => t.vivo).map((t) => t.ms), [60000]);
    assert.equal(logs.length, linhas);
    // A oferta de fora (offerOwnStreamTo) entra na hora e leva a lenta embora.
    await sala.ofertar('8');
    assert.equal(sinais.at(-1).sessao, 105);
    assert.deepEqual(timers.filter((t) => t.vivo).map((t) => t.ms), [15000]);
  });

test('oferta respondida a tempo: o timer cai e a conta de tentativas zera', async () => {
  const { sala, sinais, chamadas, timers, dispararTimers } = montar();
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['8'] });
  dispararTimers(); // 101 sem resposta: vai a 102
  await tick();
  await sala.aoMensagem({ type: 'nativo-resposta', from: '8', sessao: 102, aceita: true, porta: 9020 });
  assert.equal(timers.filter((t) => t.vivo).length, 0);
  dispararTimers();
  await tick();
  assert.equal(sessaoDe(sala, '8'), 102, 'a aceita segue no ar');
  assert.deepEqual(chamadas.filter((c) => c[0] === 'fimEnvio').map((c) => c[1]), [101]);
  // Zerada: a proxima sessao dele sem resposta ainda ganha outras duas.
  await sala.aoMensagem({ type: 'nativo-fim', from: '8', sessao: 102, motivo: 'fim' });
  await sala.ofertar('8');
  dispararTimers();
  await tick();
  dispararTimers();
  await tick();
  assert.deepEqual(sinais.filter((m) => m.type === 'nativo-oferta').map((m) => m.sessao), [101, 102, 103, 104, 105]);
});

test('copia atrasada da oferta velha depois da nova: nao derruba a nova nem reabre a velha', async () => {
  const { sala, chamadas, decs } = montar();
  const oferta = (sessao) => ({ type: 'nativo-oferta', from: '3', origem: '3', sessao, chave: 'K', fecN: 10,
    protocolo: 1 });
  await sala.aoMensagem(oferta(11));
  await sala.aoMensagem(oferta(12)); // fonte nova: substitui a 11
  await sala.aoMensagem(oferta(11)); // copia atrasada
  assert.deepEqual([...sala.sessoesRecepcao.keys()], [12]);
  assert.equal(decs[1].fechado, false);
  assert.deepEqual(chamadas.filter((c) => c[0] === 'aceitarOferta').map((c) => c[1].sessao), [11, 12]);
});

test('copia atrasada de uma oferta que o nativo-fim ja encerrou: nao reabre', async () => {
  const { sala, chamadas } = montar();
  const oferta = { type: 'nativo-oferta', from: '3', origem: '3', sessao: 11, chave: 'K', fecN: 10, protocolo: 1 };
  await sala.aoMensagem(oferta);
  await sala.aoMensagem({ type: 'nativo-fim', from: '3', sessao: 11, motivo: 'fim' });
  await sala.aoMensagem(oferta);
  assert.equal(sala.sessoesRecepcao.size, 0);
  assert.equal(chamadas.filter((c) => c[0] === 'aceitarOferta').length, 1);
});

test('nativo-fim de uma oferta que nao chegou: a copia que vier depois nao abre', async () => {
  const { sala, chamadas } = montar();
  await sala.aoMensagem({ type: 'nativo-fim', from: '3', sessao: 11, motivo: 'fim' });
  await sala.aoMensagem({ type: 'nativo-oferta', from: '3', origem: '3', sessao: 11, chave: 'K', fecN: 10,
    protocolo: 1 });
  assert.equal(chamadas.some((c) => c[0] === 'aceitarOferta'), false);
});

test('mesma sessao sorteada por duas origens: a segunda e recusada, e o nativo-fim da primeira ainda vale',
  async () => {
    const { sala, chamadas, sinais, aceites } = montar({ segurarAceite: true });
    const oferta = (de) => ({ type: 'nativo-oferta', from: de, origem: de, sessao: 11, chave: 'K', fecN: 10,
      protocolo: 1 });
    const primeira = sala.aoMensagem(oferta('3')); // esperando a porta (o firewall)
    await tick();
    await sala.aoMensagem(oferta('4'));
    assert.deepEqual(sinais, [{ type: 'nativo-resposta', to: '4', sessao: 11, aceita: false, motivo: 'sessao' }]);
    await sala.aoMensagem({ type: 'nativo-fim', from: '3', sessao: 11, motivo: 'fim' });
    aceites[0]({ aceita: true, porta: 9020 });
    await primeira;
    assert.equal(sala.sessoesRecepcao.size, 0, 'a encerrada nao entra');
    assert.deepEqual(chamadas.filter((c) => c[0] === 'fimRecepcao'), [['fimRecepcao', 11, 'fim']]);
    assert.equal(chamadas.filter((c) => c[0] === 'aceitarOferta').length, 1);
  });

test('as ofertas vistas sao por origem: as de outra nao empurram a copia velha para dentro de novo', async () => {
  const { sala, chamadas } = montar();
  const oferta = (de, sessao) => ({ type: 'nativo-oferta', from: de, origem: de, sessao, chave: 'K', fecN: 10,
    protocolo: 1 });
  await sala.aoMensagem(oferta('3', 11));
  await sala.aoMensagem(oferta('3', 12));
  for (let i = 0; i < 300; i++) await sala.aoMensagem(oferta('4', 1000 + i));
  await sala.aoMensagem(oferta('3', 11)); // copia atrasada
  assert.equal(sala.sessoesRecepcao.has(12), true);
  assert.equal(chamadas.filter((c) => c[0] === 'aceitarOferta' && c[1].origem === '3').length, 2);
});

test('espectador que sai com a sessao dele ainda no main: a oferta nao sai e o main solta a sessao', async () => {
  const { sala, sinais, chamadas, sessoes, timers } = montar({ segurarSessao: true });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: [] });
  const p = sala.ofertar('8');
  await tick();
  sala.peerSaiu('8');
  sessoes[0]();
  await p;
  assert.equal(sinais.some((m) => m.type === 'nativo-oferta'), false);
  assert.deepEqual(chamadas.filter((c) => c[0] === 'fimEnvio'), [['fimEnvio', 101, 'fim']]);
  assert.equal(timers.length, 0);
});

test('espectador que sai durante a partida: ela nao oferta a ele, so aos outros', async () => {
  const { sala, sinais, partidas } = montar({ segurar: true });
  const ini = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['8', '9'] });
  await tick();
  sala.peerSaiu('8');
  partidas[0]({ ok: true });
  await ini;
  assert.deepEqual(sinais.filter((m) => m.type === 'nativo-oferta').map((m) => m.to), ['9']);
});

test('espectador que chega e sai durante a partida: ela nao oferta a ele', async () => {
  const { sala, sinais, partidas } = montar({ segurar: true });
  const ini = sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['9'] });
  await tick();
  await sala.ofertar('7'); // chegou com a partida subindo
  sala.peerSaiu('7');
  partidas[0]({ ok: true });
  await ini;
  assert.deepEqual(sinais.filter((m) => m.type === 'nativo-oferta').map((m) => m.to), ['9']);
});

test('espectador que sai com a oferta sem resposta: o timer dele cai junto', async () => {
  const { sala, sinais, chamadas, timers, dispararTimers } = montar();
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['8'] });
  sala.peerSaiu('8');
  assert.equal(timers.filter((t) => t.vivo).length, 0);
  dispararTimers();
  await tick();
  assert.equal(sinais.filter((m) => m.type === 'nativo-oferta').length, 1);
  assert.deepEqual(chamadas.filter((c) => c[0] === 'fimEnvio').map((c) => c[1]), [101]);
});

test('timers das ofertas sem resposta e da oferta lenta caem com a malha, a troca, o Parar e a saida', async () => {
  for (const fim of ['malha', 'troca', 'parar', 'saiu']) {
    let t = 0;
    const { sala, timers, dispararTimers: disparar } = montar({ agora: () => t });
    const dispararTimers = () => {
      t += 15000;
      disparar();
    };
    await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['8', '9'] });
    assert.equal(timers.filter((t) => t.vivo).length, 2, fim);
    for (let i = 0; i < 3; i++) {
      dispararTimers();
      await tick();
    }
    assert.deepEqual(timers.filter((t) => t.vivo).map((t) => t.ms), [60000, 60000], `${fim}: as duas na lenta`);
    if (fim === 'malha') sala.encerrarRecepcoes();
    else if (fim === 'troca') await sala.iniciarEnvio({ sourceId: 'window:5:0', peers: [] });
    else if (fim === 'parar') await sala.pararEnvio();
    else {
      sala.peerSaiu('8');
      sala.peerSaiu('9');
    }
    assert.equal(timers.filter((t) => t.vivo).length, 0, fim);
  }
});

// ---------- Rodadas 6 e 7 do Codex (19/12/2026): a fila da sinalizacao ----------

test('fila da sinalizacao: uma mensagem nativo-* a cada 200 ms, e o prazo da oferta corre da saida', async () => {
  let t = 0;
  const { sala, sinais, timers } = montar({ relogioFila: () => t });
  const peers = Array.from({ length: 12 }, (_, i) => String(i + 2));
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers });
  assert.equal(sinais.length, 1);
  assert.equal(timers.filter((x) => x.vivo && x.ms === 15000).length, 1, 'so a que saiu tem prazo');
  for (let k = 2; k <= 12; k++) {
    assert.deepEqual(timers.filter((x) => x.vivo && x.ms !== 15000).map((x) => x.ms), [200]);
    proximaVez(timers, (ms) => { t += ms; });
    assert.equal(sinais.length, k);
  }
  assert.deepEqual(sinais.map((m) => m.to), peers);
  assert.equal(timers.filter((x) => x.vivo && x.ms === 15000).length, 12);
  assert.equal(timers.filter((x) => x.vivo && x.ms !== 15000).length, 0, 'fila vazia, sem timer');
});

test('fila da sinalizacao: a oferta que esperava a vez nao sai para quem ja saiu', async () => {
  let t = 0;
  const { sala, sinais, chamadas, timers } = montar({ relogioFila: () => t });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3', '4'] });
  assert.equal(sinais.length, 1);
  sala.peerSaiu('4');
  assert.deepEqual(chamadas.filter((c) => c[0] === 'fimEnvio').map((c) => c[1]), [103]);
  while (proximaVez(timers, (ms) => { t += ms; }));
  assert.deepEqual(sinais.map((m) => m.to), ['2', '3']);
  assert.equal(timers.filter((x) => x.vivo && x.ms === 15000).length, 2);
});

test('fila da sinalizacao: a mensagem que cai na saida nao gasta a vez da seguinte', async () => {
  let t = 0;
  const { sala, sinais, timers } = montar({ relogioFila: () => t });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3', '4'] });
  sala.peerSaiu('3'); // a do meio cai na saida
  proximaVez(timers, (ms) => { t += ms; });
  assert.deepEqual(sinais.map((m) => m.to), ['2', '4']);
});

test('fila da sinalizacao: a malha desmontada leva o que esperava a vez, ofertas e respostas', async () => {
  let t = 0;
  const { sala, sinais, timers } = montar({ relogioFila: () => t, podeReceber: false });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3'] });
  // Duas recusas (este PC tambem assiste) esperando a vez, para ids da malha que vai embora.
  for (const de of ['20', '21']) {
    await sala.aoMensagem({ type: 'nativo-oferta', from: de, origem: de, sessao: Number(de), chave: 'K', fecN: 10,
      protocolo: 1 });
  }
  assert.equal(sinais.length, 1);
  sala.encerrarRecepcoes();
  while (proximaVez(timers, (ms) => { t += ms; }));
  assert.equal(sinais.length, 1, 'nada da malha velha sai na nova');
});

test('dez ofertas sem resposta de uma vez: os fins e as ofertas novas saem todos, pela fila', async () => {
  let t = 0;
  const { sala, sinais, timers } = montar({ relogioFila: () => t });
  const peers = Array.from({ length: 10 }, (_, i) => String(i + 2));
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers });
  const escoarTudo = async () => {
    while (proximaVez(timers, (ms) => { t += ms; })) await tick();
  };
  await escoarTudo();
  assert.equal(sinais.length, 10);
  t += 15000;
  for (const x of timers.filter((y) => y.vivo && y.ms === 15000)) {
    x.vivo = false;
    x.fn();
  }
  await tick();
  await escoarTudo();
  const tipos = sinais.slice(10).map((m) => m.type);
  assert.equal(tipos.filter((x) => x === 'nativo-fim').length, 10);
  assert.equal(tipos.filter((x) => x === 'nativo-oferta').length, 10, 'nenhuma oferta nova perdida');
  assert.deepEqual(new Set(sinais.slice(10).filter((m) => m.type === 'nativo-oferta').map((m) => m.to)),
    new Set(peers));
});

test('fila da sinalizacao: a resposta passa na frente das ofertas que esperam a vez', async () => {
  let t = 0;
  const { sala, sinais, timers } = montar({ relogioFila: () => t });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3', '4'] });
  await sala.aoMensagem({ type: 'nativo-oferta', from: '9', origem: '9', sessao: 11, chave: 'K', fecN: 10,
    protocolo: 1 });
  while (proximaVez(timers, (ms) => { t += ms; }));
  assert.deepEqual(sinais.map((m) => [m.type, m.to]), [['nativo-oferta', '2'], ['nativo-resposta', '9'],
    ['nativo-oferta', '3'], ['nativo-oferta', '4']]);
});

test('fila da sinalizacao: o aceite que esperava a vez nao sai se a recepcao ja acabou', async () => {
  let t = 0;
  const { sala, sinais, timers, chamadas } = montar({ relogioFila: () => t });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2'] }); // a fila acabou de mandar uma
  await sala.aoMensagem({ type: 'nativo-oferta', from: '9', origem: '9', sessao: 11, chave: 'K', fecN: 10,
    protocolo: 1 });
  assert.equal(sala.sessoesRecepcao.has(11), true);
  // Quem transmite desistiu (o prazo dele) antes de o aceite sair.
  await sala.aoMensagem({ type: 'nativo-fim', from: '9', sessao: 11, motivo: 'fim' });
  while (proximaVez(timers, (ms) => { t += ms; }));
  assert.deepEqual(sinais.map((m) => m.type), ['nativo-oferta']);
  assert.deepEqual(chamadas.filter((c) => c[0] === 'fimRecepcao'), [['fimRecepcao', 11, 'fim']]);
});

test('fila da sinalizacao: envio que lanca nao trava a fila, e a oferta perdida ganha o prazo dela', async () => {
  const { sala, sinais, timers, logs } = montar({ falharSinais: 1 });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3'] });
  assert.deepEqual(sinais.map((m) => m.to), ['3']);
  assert.equal(timers.filter((x) => x.vivo && x.ms === 15000).length, 2, 'a que nao saiu tambem tem prazo');
  assert.ok(logs.some((l) => /nativo-oferta nao saiu: socket fechado/.test(l)));
});

test('oferta lenta na pausa: espera a volta (aceita, subiria o exe com a tela pausada)', async () => {
  const { sala, sinais, timers, dispararTimers } = montar();
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['8'] });
  for (let k = 0; k < 3; k++) {
    dispararTimers();
    await tick();
  }
  assert.deepEqual(timers.filter((x) => x.vivo).map((x) => x.ms), [60000]);
  const ofertas = () => sinais.filter((m) => m.type === 'nativo-oferta').length;
  const antes = ofertas();
  sala.pausar(true);
  dispararTimers(); // passou 1 min, com a tela pausada
  await tick();
  assert.equal(ofertas(), antes);
  assert.deepEqual(timers.filter((x) => x.vivo).map((x) => x.ms), [60000], 'mais uma volta');
  sala.pausar(false);
  dispararTimers();
  await tick();
  assert.equal(ofertas(), antes + 1);
});

test('ofertas vistas: 300 fins da mesma origem nao empurram a oferta velha para fora', async () => {
  const { sala, chamadas } = montar();
  const oferta = (sessao) => ({ type: 'nativo-oferta', from: '3', origem: '3', sessao, chave: 'K', fecN: 10,
    protocolo: 1 });
  await sala.aoMensagem(oferta(11));
  await sala.aoMensagem(oferta(12)); // a da fonte nova: a 11 sai
  for (let k = 0; k < 300; k++) {
    await sala.aoMensagem({ type: 'nativo-fim', from: '3', sessao: 1000 + k, motivo: 'fim' });
  }
  await sala.aoMensagem(oferta(11)); // copia atrasada
  assert.equal(sala.sessoesRecepcao.has(12), true);
  assert.equal(chamadas.filter((c) => c[0] === 'aceitarOferta').length, 2);
});

test('malha desmontada esquece as ofertas vistas: os ids da nova sao outras pessoas', async () => {
  const { sala, chamadas } = montar();
  const oferta = { type: 'nativo-oferta', from: '3', origem: '3', sessao: 11, chave: 'K', fecN: 10, protocolo: 1 };
  await sala.aoMensagem(oferta);
  sala.encerrarRecepcoes();
  await sala.aoMensagem(oferta); // o '3' da malha nova, com a mesma sessao sorteada
  assert.equal(chamadas.filter((c) => c[0] === 'aceitarOferta').length, 2);
});

test('fila da sinalizacao: relogio que volta (ajuste para tras) nao a deixa parada', async () => {
  let t = 10000;
  const { sala, sinais, timers } = montar({ relogioFila: () => t });
  await sala.iniciarEnvio({ sourceId: 'screen:0:0', peers: ['2', '3'] });
  assert.equal(sinais.length, 1);
  t = 2000; // o relogio voltou 8 s
  const vez = timers.find((x) => x.vivo && x.ms <= 200);
  vez.vivo = false;
  vez.fn();
  assert.equal(sinais.length, 2);
});

// ------------------------------------------------------------ sincronia com o audio (dez/2026)
//
// O video nativo nao passa pelo NetEq e chegava a tela antes do som do WebRTC: o quadro espera, antes do
// decoder, o atraso medido do audio do tile menos o que o proprio decode ja leva.

test('seguraDoVideo: atraso do audio menos o do decode, de 0 ao teto, e nada sem audio ou sem medida', () => {
  assert.equal(SEGURA_MAX_MS, 300);
  assert.equal(AUDIO_NA_ORIGEM_MS, 40);
  assert.equal(seguraDoVideo({ temAudio: true, audioMs: 190, videoMs: 25 }), 165);
  assert.equal(seguraDoVideo({ temAudio: true, audioMs: 190.6, videoMs: null }), 191);
  assert.equal(seguraDoVideo({ temAudio: true, audioMs: 900, videoMs: 10 }), 300, 'teto: nao vira fila');
  assert.equal(seguraDoVideo({ temAudio: true, audioMs: 30, videoMs: 50 }), 0, 'o video ja e o mais lento');
  assert.equal(seguraDoVideo({ temAudio: false, audioMs: 190, videoMs: 0 }), 0, 'tile sem audio');
  assert.equal(seguraDoVideo({ temAudio: true, audioMs: null, videoMs: 0 }), 0, 'sem medida');
});

/** Quadro delta `q` da sessao 7 pela porta. */
const quadroDe = (porta) => (q) => porta.onmessage({ data: { sessao: 7, quadro: q, keyframe: false,
  dados: new Uint8Array(4) } });
const entregues = (m) => m.decs[0].recebidos.map((q) => q.quadro);
const vivos = (m) => m.timers.filter((x) => x.vivo).map((x) => x.ms);
const linhasSincronia = (m) => m.logs.filter((l) => l.startsWith('[nativo] sincronia'));

test('sincronia: o quadro nativo espera o atraso do audio do tile antes do decoder, em ordem', async () => {
  let t = 0;
  const m = montar({ relogioVideo: () => t });
  const porta = await recepcaoAtiva(m);
  const quadro = quadroDe(porta);
  m.decs[0].latenciaMs = 25;
  // buffer 120 + saida 30 + origem 40 = 190 ms de audio; o decode ja leva 25.
  m.sala.audioRecebido('5', { bufferMs: 120, saidaMs: 30 });
  assert.deepEqual(linhasSincronia(m), ['[nativo] sincronia tile=5 sessao=7: video segurado 165 ms (era 0; '
    + 'audio 190 ms = buffer 120 + saida 30 + origem 40; decode 25 ms)']);
  quadro(2);
  t = 100;
  quadro(3);
  assert.deepEqual(entregues(m), [1], 'os dois esperam');
  assert.deepEqual(vivos(m), [165]);
  t = 165;
  m.dispararTimers();
  assert.deepEqual(entregues(m), [1, 2]);
  assert.deepEqual(vivos(m), [100], 'o seguinte espera o resto do dele');
  t = 265;
  m.dispararTimers();
  assert.deepEqual(entregues(m), [1, 2, 3]);
});

test('sincronia: tile sem audio nao segura nada, mesmo com medida', async () => {
  const m = montar({ relogioVideo: () => 0 });
  const porta = await recepcaoAtiva(m);
  m.webrtc.set('5', { getAudioTracks: () => [] });
  m.sala.audioRecebido('5', { bufferMs: 120, saidaMs: 30 });
  quadroDe(porta)(2);
  assert.deepEqual(entregues(m), [1, 2]);
  assert.deepEqual(linhasSincronia(m), []);
});

test('sincronia: o atraso muda so com 10 ms ou mais de diferenca, ate o teto de 300 ms', async () => {
  const m = montar({ relogioVideo: () => 0 });
  await recepcaoAtiva(m);
  m.sala.audioRecebido('5', { bufferMs: 100, saidaMs: 0 }); // 140
  m.sala.audioRecebido('5', { bufferMs: 108, saidaMs: 0 }); // 148: fica 140
  assert.equal(linhasSincronia(m).length, 1);
  m.sala.audioRecebido('5', { bufferMs: 120, saidaMs: null }); // 160, sem a medida da saida
  assert.match(linhasSincronia(m).at(-1),
    /segurado 160 ms \(era 140; audio 160 ms = buffer 120 \+ saida \? \+ origem 40;/);
  m.sala.audioRecebido('5', { bufferMs: 2000, saidaMs: 30 });
  assert.match(linhasSincronia(m).at(-1), /segurado 300 ms \(era 160; audio 2070 ms/);
  m.sala.audioRecebido('5', { bufferMs: null, saidaMs: 30 }); // nada emitido na janela: nao e medida
  m.sala.audioRecebido('5', null);
  assert.equal(linhasSincronia(m).length, 3);
});

test('sincronia: sem medida nova do audio por 15 s, o video volta a sair na hora, em ordem', async () => {
  let t = 0;
  const m = montar({ relogioVideo: () => t });
  const porta = await recepcaoAtiva(m);
  const quadro = quadroDe(porta);
  m.sala.audioRecebido('5', { bufferMs: 120, saidaMs: 30 }); // 190
  quadro(2);
  t = 14000;
  quadro(3);
  assert.deepEqual(entregues(m), [1, 2], 'a medida ainda vale: o 2 ja esperou, o 3 espera');
  t = 15001;
  quadro(4);
  assert.deepEqual(entregues(m), [1, 2, 3, 4]);
  assert.equal(linhasSincronia(m).at(-1), '[nativo] sincronia tile=5 sessao=7: video segurado 0 ms (era 190; '
    + 'sem medida do audio)');
  assert.deepEqual(vivos(m), [], 'o timer do segurado caiu junto');
});

test('sincronia: a sessao que acaba com quadros segurados nao entrega mais nada', async () => {
  let t = 0;
  const m = montar({ relogioVideo: () => t });
  const porta = await recepcaoAtiva(m);
  m.sala.audioRecebido('5', { bufferMs: 120, saidaMs: 30 });
  quadroDe(porta)(2);
  const [timer] = m.timers.filter((x) => x.vivo);
  await m.sala.aoMensagem({ type: 'nativo-fim', from: '5', sessao: 7, motivo: 'fim' });
  assert.equal(timer.vivo, false);
  t = 500;
  timer.fn(); // disparado mesmo assim (corrida com o cancelamento)
  assert.deepEqual(entregues(m), [1]);
});

test('sincronia: a sessao que abre num tile ja medido segura desde o primeiro quadro', async () => {
  let t = 0;
  const m = montar({ relogioVideo: () => t });
  m.webrtc.set('5', m.streamFalso('rtc'));
  m.sala.audioRecebido('5', { bufferMs: 120, saidaMs: 30 });
  const porta = { postMessage() {}, start() {} };
  m.sala.aoPorta(porta);
  await m.sala.aoMensagem({ type: 'nativo-oferta', from: '5', origem: '5', sessao: 7, chave: 'K', fecN: 10,
    protocolo: 1 });
  porta.onmessage({ data: { sessao: 7, quadro: 1, keyframe: true, dados: new Uint8Array(4) } });
  assert.deepEqual(entregues(m), []);
  t = 190;
  m.dispararTimers();
  assert.deepEqual(entregues(m), [1]);
});

test('sincronia: a linha [diag] nativo-tela diz o atraso aplicado e a diferenca que sobra', async () => {
  let t = 0;
  const m = montar({ agora: () => t, relogioVideo: () => t });
  const porta = await recepcaoAtiva(m);
  m.decs[0].latenciaMs = 25;
  m.sala.audioRecebido('5', { bufferMs: 120, saidaMs: 30 }); // 165
  m.sala.audioRecebido('5', { bufferMs: 125, saidaMs: 30 }); // 170: menos de 10 ms, fica 165 e sobram 5
  t = 10000;
  quadroDe(porta)(2);
  const linha = m.logs.find((l) => l.startsWith('[diag] nativo-tela:'));
  assert.match(linha, / segurado=165 dif=5$/);
});

test('sincronia: com os timers estrangulados (pagina escondida), a fila nao passa de 64 quadros', async () => {
  const m = montar({ relogioVideo: () => 0 }); // o relogio nao anda: nada venceria a espera
  const porta = await recepcaoAtiva(m);
  m.sala.audioRecebido('5', { bufferMs: 120, saidaMs: 30 });
  const quadro = quadroDe(porta);
  for (let q = 2; q <= 71; q += 1) quadro(q);
  assert.deepEqual(entregues(m), [1, 2, 3, 4, 5, 6, 7], 'os mais velhos saem, em ordem');
});
