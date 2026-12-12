'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
require('./networktiming');
const {
  createMesh, withStartBitrate, withOpusParams, startBitrateKbps, relayKindFor, parseKind, RTC_CONFIG,
} = require('./mesh');

// SDP reduzido, mas com as armadilhas reais: secao de audio antes da de video
// (nao pode ser tocada), payload de video sem a=fmtp (VP8), payload com fmtp
// (H264) e payload auxiliar de retransmissao (rtx).
const SDP = [
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98',
  'a=rtpmap:96 VP8/90000',
  'a=rtpmap:97 rtx/90000',
  'a=fmtp:97 apt=96',
  'a=rtpmap:98 H264/90000',
  'a=fmtp:98 level-asymmetry-allowed=1;profile-level-id=42e01f',
].join('\r\n');

test('start bitrate entra no fmtp existente do codec de video', () => {
  const out = withStartBitrate(SDP, 6000);
  assert.match(out, /a=fmtp:98 level-asymmetry-allowed=1;profile-level-id=42e01f;x-google-start-bitrate=6000/);
});

test('start bitrate cria fmtp pro codec que nao tem (VP8)', () => {
  const out = withStartBitrate(SDP, 6000).split('\r\n');
  const i = out.indexOf('a=rtpmap:96 VP8/90000');
  assert.equal(out[i + 1], 'a=fmtp:96 x-google-start-bitrate=6000');
});

test('nao mexe em audio nem em payload auxiliar', () => {
  const out = withStartBitrate(SDP, 6000);
  assert.match(out, /a=fmtp:111 minptime=10;useinbandfec=1(\r\n|$)/);
  assert.match(out, /a=fmtp:97 apt=96(\r\n|$)/);
  assert.doesNotMatch(out, /a=fmtp:111 .*x-google-start-bitrate/);
  assert.doesNotMatch(out, /a=fmtp:97 .*x-google-start-bitrate/);
});

test('preserva a quebra de linha do SDP original', () => {
  assert.ok(withStartBitrate(SDP, 6000).includes('\r\n'));
  assert.ok(!withStartBitrate(SDP.replace(/\r\n/g, '\n'), 6000).includes('\r'));
});

test('aplicar duas vezes nao duplica o parametro', () => {
  const once = withStartBitrate(SDP, 6000);
  assert.equal(withStartBitrate(once, 6000), once);
});

test('sdp vazio ou bitrate zero passam intactos', () => {
  assert.equal(withStartBitrate('', 6000), '');
  assert.equal(withStartBitrate(SDP, 0), SDP);
});

test('start bitrate e um quarto do teto, preso entre 300 kbps e 2500 kbps', () => {
  assert.equal(startBitrateKbps(12_000_000), 2500); // 3000 estourado pro teto
  assert.equal(startBitrateKbps(2_000_000), 500);
  assert.equal(startBitrateKbps(40_000_000), 2500); // teto
  assert.equal(startBitrateKbps(100_000), 300); // piso
  assert.equal(startBitrateKbps(undefined), 300);
});

test('start bitrate nunca fura 2500 kbps mesmo com preset de topo (12 Mbps)', () => {
  // Rajada inicial grande em tunel de VPN vira perda e derruba o GCC.
  assert.ok(startBitrateKbps(12_000_000) <= 2500);
});

test('RTC_CONFIG tem STUN pra tentar rota direta antes de cair pra VPN', () => {
  assert.ok(RTC_CONFIG.iceServers.length > 0);
  assert.equal(RTC_CONFIG.iceTransportPolicy, 'all');
});

// --- setPeerDemand (encode sob demanda, spec de 2026-08-23 F1.3) ---
//
// Nao precisa de RTCPeerConnection: `peers` e exposto, entao da pra plantar
// um peer com uma pc falsa e exercitar so a logica de suspensao.
function fakeSender(track) {
  return {
    track,
    replaceTrack(next) {
      this.track = next;
      return Promise.resolve();
    },
  };
}

function meshWithPeer(senders, opts = {}) {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {}, ...opts });
  mesh.addPeer('7', 'Bruno');
  mesh.peers.get('7').outConns.screen = { getSenders: () => senders };
  return mesh;
}

test('suspender libera o encoder de video e nao toca no audio', async () => {
  const video = fakeSender({ kind: 'video' });
  const audio = fakeSender({ kind: 'audio' });
  const mesh = meshWithPeer([video, audio]);

  assert.equal(mesh.setPeerDemand('7', 'screen', false), true);
  await settled(mesh);
  assert.equal(video.track, null, 'video suspenso');
  assert.notEqual(audio.track, null, 'quem minimizou ainda quer ouvir');
  assert.equal(mesh.isPeerSuspended('7', 'screen'), true);
});

test('religar devolve a track ao mesmo sender', async () => {
  const video = fakeSender({ kind: 'video' });
  const mesh = meshWithPeer([video]);
  const track = { kind: 'video' };

  mesh.setPeerDemand('7', 'screen', false);
  await settled(mesh);
  assert.equal(mesh.setPeerDemand('7', 'screen', true, track), true);
  await settled(mesh);
  assert.equal(video.track, track);
  assert.equal(mesh.isPeerSuspended('7', 'screen'), false);
});

// --- O latch silencioso (log de 2026-09-19) ---
//
// `replaceTrack` e assincrono e ate aqui a rejeicao dele morria num
// `.catch(() => {})`, com o estado ja gravado como se tivesse dado certo.
// Um religar que falha deixava o sender sem track PARA SEMPRE: a suspensao
// seguinte nao achava sender de video (a track e null), salvava uma lista
// vazia, e o religar seguinte nao tinha mais em quem devolver a track. Tela
// preta permanente, sem uma linha de log.
/** Espera a fila de demanda daquele peer/kind drenar. */
function settled(mesh, peerId = '7', kind = 'screen') {
  return mesh.demandApplied(peerId, kind);
}

function rejectingSender(track, quando) {
  return {
    track,
    tentativas: 0,
    falhando: true,
    replaceTrack(next) {
      this.tentativas += 1;
      const deveFalhar = this.falhando && (quando === 'sempre' || (quando === 'religar' ? next !== null : next === null));
      if (deveFalhar) return Promise.reject(Object.assign(new Error('pc fechou'), { name: 'InvalidStateError' }));
      this.track = next;
      return Promise.resolve();
    },
  };
}

async function comAvisos(fn) {
  const originalWarn = console.warn;
  const avisos = [];
  console.warn = (...args) => avisos.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.warn = originalWarn;
  }
  return avisos;
}

test('religar que falha avisa e guarda o sender pra tentar de novo', async () => {
  const video = rejectingSender({ kind: 'video' }, 'religar');
  const mesh = meshWithPeer([video]);
  const track = { kind: 'video' };

  const avisos = await comAvisos(async () => {
    mesh.setPeerDemand('7', 'screen', false);
    await settled(mesh);
    mesh.setPeerDemand('7', 'screen', true, track);
    await settled(mesh);
  });

  assert.equal(video.track, null, 'a falha nao inventou track');
  assert.ok(avisos.some((a) => a.includes('religar') && a.includes('InvalidStateError')), `avisou: ${JSON.stringify(avisos)}`);

  // O sender continua guardado: a proxima tentativa tem em quem devolver.
  video.falhando = false;
  mesh.setPeerDemand('7', 'screen', false);
  await settled(mesh);
  assert.equal(mesh.setPeerDemand('7', 'screen', true, track), true);
  await settled(mesh);
  assert.equal(video.track, track, 'recuperou na tentativa seguinte');
});

test('religar sem track nao descarta os senders suspensos', async () => {
  const video = fakeSender({ kind: 'video' });
  const mesh = meshWithPeer([video]);

  const avisos = await comAvisos(async () => {
    mesh.setPeerDemand('7', 'screen', false);
    await settled(mesh);
    // A captura sumiu entre suspender e religar: trackForKind devolve null.
    mesh.setPeerDemand('7', 'screen', true, null);
    await settled(mesh);
  });

  assert.equal(video.track, null);
  assert.ok(avisos.some((a) => a.includes('sem track')), `avisou: ${JSON.stringify(avisos)}`);

  // A captura voltou: nada de latch permanente.
  const track = { kind: 'video' };
  mesh.setPeerDemand('7', 'screen', false);
  await settled(mesh);
  mesh.setPeerDemand('7', 'screen', true, track);
  await settled(mesh);
  assert.equal(video.track, track);
});

test('suspender sem sender de video nao apaga a lista guardada', async () => {
  const video = rejectingSender({ kind: 'video' }, 'religar');
  const mesh = meshWithPeer([video]);
  const track = { kind: 'video' };

  // Estado em que um religar falho deixa tudo: sender sem track, mas a
  // demanda dizendo "assistindo". O filtro de suspensao (`track.kind ===
  // 'video'`) nao acha nada aqui -- apagar a lista neste ponto era o passo
  // que tornava a tela preta irreversivel.
  mesh.setPeerDemand('7', 'screen', false);
  await settled(mesh);
  mesh.setPeerDemand('7', 'screen', true, track);
  await settled(mesh);
  video.falhando = false;
  assert.equal(video.track, null);

  mesh.setPeerDemand('7', 'screen', false);
  await settled(mesh);

  mesh.setPeerDemand('7', 'screen', true, track);
  await settled(mesh);
  assert.equal(video.track, track, 'ainda da pra devolver a track');
});

test('false -> true -> false -> true concorrente termina no estado pedido', async () => {
  const video = fakeSender({ kind: 'video' });
  const mesh = meshWithPeer([video]);
  const track = { kind: 'video' };

  // Sem await entre as chamadas: e o cenario real de varias mensagens
  // view-state chegando na mesma volta do laco de eventos. O ciclo inteiro
  // se anula -- o sender nunca chega a ficar sem track, que e justamente o
  // que evita o keyframe perdido.
  mesh.setPeerDemand('7', 'screen', false);
  mesh.setPeerDemand('7', 'screen', true, track);
  mesh.setPeerDemand('7', 'screen', false);
  mesh.setPeerDemand('7', 'screen', true, track);
  await settled(mesh);

  assert.equal(mesh.isPeerSuspended('7', 'screen'), false);
  assert.equal(video.track?.kind, 'video', 'terminou mandando video');
});

test('rajada true(trackA), false, true(trackB) devolve somente a track mais nova', async () => {
  const video = fakeSender({ kind: 'video' });
  const mesh = meshWithPeer([video]);
  const trackA = { kind: 'video', id: 'A' };
  const trackB = { kind: 'video', id: 'B' };

  mesh.setPeerDemand('7', 'screen', false);
  await settled(mesh);
  mesh.setPeerDemand('7', 'screen', true, trackA);
  mesh.setPeerDemand('7', 'screen', false);
  mesh.setPeerDemand('7', 'screen', true, trackB);
  await settled(mesh);

  assert.equal(video.track, trackB);
});

test('replaceTrack pendurado expira e deixa a ultima demanda seguir', async () => {
  let release;
  const video = {
    track: { kind: 'video' },
    replaceTrack(next) {
      if (next === null) {
        return new Promise((resolve) => {
          release = () => {
            // O Chromium ainda efetiva a suspensao depois do timeout local.
            // O teste precisa reproduzir esta escrita tardia no sender real.
            this.track = null;
            resolve();
          };
        });
      }
      this.track = next;
      return Promise.resolve();
    },
  };
  const mesh = meshWithPeer([video], { demandTimeoutMs: 10 });
  const track = { kind: 'video', id: 'nova' };

  mesh.setPeerDemand('7', 'screen', false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(release, 'a suspensao pendurada iniciou antes do religamento');
  mesh.setPeerDemand('7', 'screen', true, track);
  await settled(mesh);

  assert.equal(video.track, track);
  release?.();
  await new Promise((resolve) => setImmediate(resolve));
  await settled(mesh);
  assert.equal(video.track, track, 'a conclusao tardia da suspensao nao vence a demanda nova');
});

test('suspender concorrente termina suspenso e libera o encoder', async () => {
  const video = fakeSender({ kind: 'video' });
  const mesh = meshWithPeer([video]);
  const track = { kind: 'video' };

  mesh.setPeerDemand('7', 'screen', false);
  mesh.setPeerDemand('7', 'screen', true, track);
  mesh.setPeerDemand('7', 'screen', false);
  await settled(mesh);

  assert.equal(mesh.isPeerSuspended('7', 'screen'), true);
  assert.equal(video.track, null);
});

for (const expirou of [false, true]) {
  test(`pausa da PC substituta independe da demanda antiga (timeout=${expirou})`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const track = { kind: 'video' };
    const antiga = fakeSender(track);
    const pendente = Promise.withResolvers();
    let chamadasAntigas = 0;
    antiga.replaceTrack = async (next) => {
      chamadasAntigas += 1;
      await pendente.promise;
      antiga.track = next;
    };
    const mesh = meshWithPeer([antiga], { demandTimeoutMs: 10 });
    const peer = mesh.peers.get('7');
    peer.outConns.screen.close = () => {};
    mesh.setPeerDemand('7', 'screen', false, track);
    const esperaAntiga = mesh.demandApplied('7', 'screen');
    await esvaziar();
    if (expirou) {
      t.mock.timers.tick(10);
      await esperaAntiga;
    }
    mesh.closeOut('7', 'screen');

    const nova = fakeSender(track);
    const escritas = [];
    nova.replaceTrack = async (next) => { escritas.push(next); nova.track = next; };
    peer.outConns.screen = { getSenders: () => [nova] };
    mesh.setPeerDemand('7', 'screen', false, track);
    const esperaNova = mesh.demandApplied('7', 'screen');
    await esvaziar();
    assert.equal(nova.track, null, 'pausa chegou ao sender novo enquanto o antigo aguarda');
    assert.notEqual(esperaAntiga, esperaNova);
    await esperaNova;
    pendente.resolve();
    await esvaziar();
    t.mock.timers.tick(20);
    await esvaziar();
    assert.equal(mesh.demandApplied('7', 'screen'), esperaNova, 'conclusao antiga nao reabre a fila nova');
    assert.deepEqual(escritas, [null]);
    assert.equal(mesh.isPeerSuspended('7', 'screen'), true);
    mesh.setPeerDemand('7', 'screen', true, track);
    await mesh.demandApplied('7', 'screen');
    assert.equal(nova.track, track);
    assert.equal(chamadasAntigas, 1, 'sender aposentado nao recebeu a track de retomada');
    assert.equal(antiga.track, null);
  });
}

// --- Renegociacao reaproveita transceivers (hotfix 2026-09-12) ---
//
// Empilhar um transceiver por renegociacao deixava o receptor com duas
// tracks de video na mesma stream e o <video> preso na velha (tela preta).
function fakeTransceiver(kind, track = null) {
  return {
    stopped: false,
    direction: 'sendonly',
    receiver: { track: { kind } },
    sender: {
      track,
      replaceTrack(next) { this.track = next; return Promise.resolve(); },
      getParameters() { return { encodings: [{}] }; },
      setParameters() { return Promise.resolve(); },
    },
  };
}

function fakeRenegotiablePc(transceivers) {
  return {
    added: 0,
    connectionState: 'connected',
    signalingState: 'stable',
    localDescription: null,
    getTransceivers: () => transceivers,
    getSenders: () => transceivers.map((t) => t.sender),
    addTransceiver(trackOuKind, init = {}) {
      this.added += 1;
      const vazio = typeof trackOuKind === 'string';
      const t = fakeTransceiver(vazio ? trackOuKind : trackOuKind.kind, vazio ? null : trackOuKind);
      if (init.direction) t.direction = init.direction;
      t.streams = init.streams;
      transceivers.push(t);
      return t;
    },
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' }; },
    async setLocalDescription(d) { this.localDescription = d; },
  };
}

const QUALIDADE_REUSO = { bitrate: 6_000_000, fps: 60, codec: 'video/H264' };

test('renegociar numa pc existente reaproveita o canal de video e de audio', async () => {
  const sent = [];
  const mesh = createMesh({ send: (m) => sent.push(m), onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const video = fakeTransceiver('video', null); // suspenso (F1.3)
  const audio = fakeTransceiver('audio', { kind: 'audio', id: 'audio-velho' });
  const pc = fakeRenegotiablePc([video, audio]);
  mesh.peers.get('7').outConns.screen = pc;
  const novoVideo = { kind: 'video', id: 'video-novo' };
  const novoAudio = { kind: 'audio', id: 'audio-novo' };

  await mesh.offerTo('7', { getTracks: () => [novoVideo, novoAudio] }, QUALIDADE_REUSO, 'screen');

  assert.equal(pc.added, 0, 'nenhum transceiver empilhado');
  assert.equal(pc.getTransceivers().length, 2);
  assert.equal(video.sender.track, novoVideo);
  assert.equal(audio.sender.track, novoAudio);
  assert.equal(sent.at(-1).renegotiate, true);
  assert.equal(mesh.isPeerSuspended('7', 'screen'), false);
});

test('canal que sobra sem track correspondente para de mandar a track velha', async () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const video = fakeTransceiver('video', { kind: 'video', id: 'v' });
  const audio = fakeTransceiver('audio', { kind: 'audio', id: 'a-velho' });
  mesh.peers.get('7').outConns.screen = fakeRenegotiablePc([video, audio]);

  await mesh.offerTo('7', { getTracks: () => [{ kind: 'video', id: 'v2' }] }, QUALIDADE_REUSO, 'screen');

  assert.equal(audio.sender.track, null);
  assert.equal(audio.direction, 'inactive');
});

test('nova oferta de camera restaura o canal que o espectador suspendeu na captura anterior', async () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  const canal = fakeTransceiver('video', { kind: 'video' });
  mesh.addPeer('7', 'Bruno').outConns.camera = fakeRenegotiablePc([canal]);
  mesh.setPeerDemand('7', 'camera', false);
  await mesh.demandApplied('7', 'camera');
  assert.equal(canal.sender.track, null);
  const nova = { kind: 'video' };
  await mesh.offerTo('7', { getTracks: () => [nova] }, QUALIDADE_REUSO, 'camera');
  assert.equal(canal.sender.track, nova);
  assert.equal(mesh.isPeerSuspended('7', 'camera'), false);
});

test('midia nova sem canal existente ainda ganha transceiver proprio', async () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const pc = fakeRenegotiablePc([fakeTransceiver('video', { kind: 'video' })]);
  mesh.peers.get('7').outConns.camera = pc;

  await mesh.offerTo('7', { getTracks: () => [{ kind: 'video' }, { kind: 'audio' }] }, QUALIDADE_REUSO, 'camera');

  assert.equal(pc.added, 1, 'so o audio, que nao tinha canal');
});

test('describeOut resume a conexao sem lancar', () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  assert.equal(mesh.describeOut('7', 'screen'), 'sem conexao');
  mesh.peers.get('7').outConns.screen = fakeRenegotiablePc([fakeTransceiver('video', null)]);
  assert.match(mesh.describeOut('7', 'screen'), /canais-video=1 \[sem-track\]/);
});

test('pedir o estado em que ja esta nao faz nada', () => {
  const video = fakeSender({ kind: 'video' });
  const mesh = meshWithPeer([video]);

  assert.equal(mesh.setPeerDemand('7', 'screen', true, { kind: 'video' }), false);
  assert.equal(mesh.setPeerDemand('7', 'screen', false), true);
  assert.equal(mesh.setPeerDemand('7', 'screen', false), false);
});

test('peer sem conexao daquele kind e ignorado, sem lancar', () => {
  const mesh = meshWithPeer([]);
  assert.equal(mesh.setPeerDemand('7', 'camera', false), false);
  assert.equal(mesh.setPeerDemand('999', 'screen', false), false);
  assert.equal(mesh.isPeerSuspended('999', 'screen'), false);
});

test('replaceLocalTrack troca video normal, preserva pausa e sempre troca audio', async () => {
  const video = fakeSender({ kind: 'video' });
  const audio = fakeSender({ kind: 'audio' });
  const mesh = meshWithPeer([video, audio]);
  const novoVideo = { kind: 'video' };
  const novoAudio = { kind: 'audio' };

  assert.equal(mesh.replaceLocalTrack('screen', 'video', novoVideo).tocados, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(video.track, novoVideo);

  mesh.setPeerDemand('7', 'screen', false);
  // `suspended` e gravado na hora, entao a guarda de P1 vale mesmo antes de
  // o replaceTrack da suspensao ter sido aplicado.
  assert.equal(mesh.replaceLocalTrack('screen', 'video', { kind: 'video' }).tocados, 0);
  await settled(mesh);
  assert.equal(video.track, null, 'P1: troca nao reativa peer pausado');
  assert.equal(mesh.replaceLocalTrack('screen', 'audio', novoAudio).tocados, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audio.track, novoAudio);
});

test('applyEncoding avisa quando setParameters rejeita', async () => {
  const sender = {
    track: { kind: 'video' },
    getParameters: () => ({}),
    setParameters: () => Promise.reject(Object.assign(new Error('fechou'), { name: 'InvalidStateError' })),
  };
  const mesh = meshWithPeer([sender]);
  const originalWarn = console.warn;
  const avisos = [];
  console.warn = (...args) => avisos.push(args);
  try {
    mesh.applyEncoding({ bitrate: 1_000_000, fps: 30 }, 'screen');
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(avisos, [['[mesh] setParameters falhou', '7', 'screen', 'InvalidStateError']]);
});

// --- watchersOf (lista de "quem esta assistindo" pro overlay do tile) ---

test('watchersOf exclui quem suspendeu e quem nao tem outConn daquele kind', () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  mesh.addPeer('8', 'Carla');
  mesh.addPeer('9', 'Diego'); // sem outConn de screen -- nunca recebeu oferta
  mesh.peers.get('7').outConns.screen = { getSenders: () => [fakeSender({ kind: 'video' })] };
  mesh.peers.get('8').outConns.screen = { getSenders: () => [fakeSender({ kind: 'video' })] };

  mesh.setPeerDemand('8', 'screen', false); // Carla minimizou

  const watchers = mesh.watchersOf('screen');
  assert.deepEqual(watchers.map((w) => w.id).sort(), ['7']);
  assert.equal(watchers[0].name, 'Bruno');
});

test('watchersOf de um kind sem nenhum outConn e lista vazia', () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  assert.deepEqual(mesh.watchersOf('camera'), []);
});

// --- F2: inStreams, relayTo, closeOut ---

test('addPeer registra joinedAt', () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  const before = Date.now();
  mesh.addPeer('7', 'Bruno');
  const peer = mesh.peers.get('7');
  assert.ok(typeof peer.joinedAt === 'number');
  assert.ok(peer.joinedAt >= before);
});

test('closeOut fecha so a outConn daquele peer/kind, sem afetar outros', () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  let screenClosed = false;
  let cameraClosed = false;
  mesh.peers.get('7').outConns.screen = { close: () => { screenClosed = true; } };
  mesh.peers.get('7').outConns.camera = { close: () => { cameraClosed = true; } };

  mesh.closeOut('7', 'screen');

  assert.equal(screenClosed, true);
  assert.equal(cameraClosed, false);
  assert.equal(mesh.peers.get('7').outConns.screen, null);
  assert.ok(mesh.peers.get('7').outConns.camera); // intacta
});

test('closeOut em peer ou kind sem conexao e ignorado, sem lancar', () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  assert.doesNotThrow(() => mesh.closeOut('7', 'camera'));
  assert.doesNotThrow(() => mesh.closeOut('999', 'screen'));
});

test('relayTo sem stream recebida ainda (corrida tree x offer) devolve false, sem lancar', async () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('origem', 'Ana');
  const ok = await mesh.relayTo('folha', 'origem', 'screen', { bitrate: 1_000_000, fps: 30, codec: 'video/H264' });
  assert.equal(ok, false);
});

// Fake minimo de RTCPeerConnection: so o suficiente pra offerTo (chamado
// por relayTo) rodar sem lancar. RTCRtpSender.getCapabilities devolvendo
// null faz preferCodec voltar cedo (ver mesh.js), entao nao precisa
// simular codecs de verdade.
function installFakeWebRTC() {
  global.RTCRtpSender = { getCapabilities: () => null };
  global.RTCPeerConnection = class {
    constructor() {
      this.senders = [];
      this.localDescription = null;
      this.listeners = {};
      // Uma pc recem-criada ja esta em 'stable' -- e o estado que
      // ensureInConn exige pra reusar a conexao numa renegociacao (#A8).
      this.signalingState = 'stable';
    }
    addEventListener(type, listener) {
      (this.listeners[type] ||= []).push(listener);
    }
    removeEventListener(type, listener) {
      this.listeners[type] = (this.listeners[type] || []).filter((item) => item !== listener);
    }
    emit(type) {
      for (const listener of this.listeners[type] || []) listener();
    }
    close() {
      this.closed = true;
      this.signalingState = 'closed';
      this.emit('signalingstatechange');
    }
    removeTrack(sender) {
      this.senders = this.senders.filter((s) => s !== sender);
    }
    addTransceiver(track) {
      const sender = {
        track,
        params: {},
        getParameters() { return this.params; },
        setParameters(params) { this.params = params; return Promise.resolve(); },
      };
      this.senders.push(sender);
      return { sender, setCodecPreferences: undefined };
    }
    createOffer() {
      return Promise.resolve({ type: 'offer', sdp: 'v=0' });
    }
    // As transicoes de signalingState sao as do navegador de verdade, e
    // setRemoteDescription LANCA fora de estado, como o navegador. Um fake
    // permissivo aqui escondia o bug de 2026-09-05: uma 'answer' aplicada
    // numa pc que nao esperava por ela lanca InvalidStateError e mata a
    // conexao em silencio.
    setLocalDescription(desc) {
      this.localDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
      this.emit('signalingstatechange');
      return Promise.resolve();
    }
    setRemoteDescription(desc) {
      const ok = desc.type === 'offer'
        ? this.signalingState === 'stable' || this.signalingState === 'have-remote-offer'
        : this.signalingState === 'have-local-offer';
      if (!ok) {
        const err = new Error(
          `Failed to execute 'setRemoteDescription' on 'RTCPeerConnection': `
          + `Called in wrong state: ${this.signalingState}`
        );
        err.name = 'InvalidStateError';
        return Promise.reject(err);
      }
      this.remoteDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
      this.emit('signalingstatechange');
      return Promise.resolve();
    }
    createAnswer() {
      return Promise.resolve({ type: 'answer', sdp: 'v=0' });
    }
    getSenders() {
      return this.senders;
    }
  };
}

test('tela usa maintain-resolution, inclusive no repasse; camera preserva framerate', async () => {
  installFakeWebRTC();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const quality = { bitrate: 1_000_000, fps: 30, codec: 'video/H264' };

  // 'balanced' deixava o Chromium 128 baixar tela para menos de 360px ou
  // impar, onde o H.264 hardware cai para OpenH264. A tela agora perde fps.
  await mesh.offerTo('7', streamFalsa(), quality, 'screen');
  await new Promise((resolve) => setImmediate(resolve));
  let sender = mesh.peers.get('7').outConns.screen.getSenders()[0];
  assert.equal(sender.params.degradationPreference, 'maintain-resolution');

  mesh.applyEncodingToPeer('7', quality, 'screen', 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sender.params.degradationPreference, 'maintain-resolution');

  await mesh.offerTo('7', streamFalsa(), { ...quality, codec: 'video/VP8' }, 'camera');
  await new Promise((resolve) => setImmediate(resolve));
  sender = mesh.peers.get('7').outConns.camera.getSenders()[0];
  assert.equal(sender.params.degradationPreference, 'maintain-framerate');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('relayTo com stream recebida chama offerTo e manda offer pro filho', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('origem', 'Ana');
  mesh.addPeer('folha', 'Bruno');

  const videoTrack = { kind: 'video' };
  const fakeStream = { getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] };
  mesh.peers.get('origem').inStreams = { screen: fakeStream };

  const ok = await mesh.relayTo('folha', 'origem', 'screen', { bitrate: 1_000_000, fps: 30, codec: 'video/H264' });

  assert.equal(ok, true);
  assert.equal(videoTrack.contentHint, 'motion');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'offer');
  assert.equal(sent[0].to, 'folha');
  // Kind COMPOSTO, nao 'screen' cru: e o que impede a conexao de repasse de
  // brigar pelo slot (relayId, 'screen') com o compartilhamento proprio do
  // relay, e o que diz a folha de quem e de verdade o video.
  assert.equal(sent[0].kind, 'screen@origem');
  assert.equal(mesh.peers.get('folha').outConns['screen@origem'] != null, true);
  assert.equal(mesh.peers.get('folha').outConns.screen, undefined);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// R-07 (auditoria 2026-11-25): filho fora da sala nao vira peer fantasma.
test('relayTo para id que nao esta na sala devolve false sem criar peer nem PC', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('origem', 'Ana');
  const videoTrack = { kind: 'video' };
  mesh.peers.get('origem').inStreams = { screen: { getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] } };

  assert.equal(await mesh.relayTo('fantasma', 'origem', 'screen', { bitrate: 1, fps: 30, codec: 'video/H264' }), false);
  assert.equal(mesh.peers.has('fantasma'), false);
  assert.equal(sent.length, 0);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// R-03 (auditoria 2026-11-25): a entrada de repasse de uma origem que saiu
// fica sob o relay, que continua na sala.
test('closeIn fecha so a inConn daquele kind e esquece a stream dela', () => {
  installFakeWebRTC();
  const estados = [];
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState: (id, s) => estados.push(s) });
  mesh.handleOffer('R', { type: 'offer', sdp: 'v=0' }, 'screen@O', false).catch(() => {});
  mesh.handleOffer('R', { type: 'offer', sdp: 'v=0' }, 'screen', false).catch(() => {});
  const repasse = mesh.peers.get('R').inConns['screen@O'];
  const propria = mesh.peers.get('R').inConns.screen;
  mesh.peers.get('R').inStreams = { 'screen@O': {}, screen: {} };

  mesh.closeIn('R', 'screen@O');
  assert.equal(repasse.closed, true);
  assert.equal(propria.closed, undefined);
  assert.equal(mesh.peers.get('R').inConns['screen@O'], null);
  assert.equal(mesh.peers.get('R').inStreams['screen@O'], null);
  assert.deepEqual(mesh.receivingFrom(), [{ peerId: 'R', kind: 'screen' }]);
  assert.doesNotThrow(() => mesh.closeIn('R', 'camera@O'));
  assert.doesNotThrow(() => mesh.closeIn('ninguem', 'screen'));
  assert.equal(estados.length, 0);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('relayKindFor/parseKind sao inversos, e kind cru nao tem origem', () => {
  assert.equal(relayKindFor('screen', '42'), 'screen@42');
  assert.deepEqual(parseKind('screen@42'), { baseKind: 'screen', sourceId: '42' });
  assert.deepEqual(parseKind('camera@7'), { baseKind: 'camera', sourceId: '7' });
  // Conexao direta (o caminho de sempre, com a arvore desligada): sem origem.
  assert.deepEqual(parseKind('screen'), { baseKind: 'screen', sourceId: null });
  assert.deepEqual(parseKind('camera'), { baseKind: 'camera', sourceId: null });
});

test('repasse e compartilhamento proprio do relay convivem em slots distintos (#1)', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('origem', 'Ana');
  mesh.addPeer('folha', 'Bruno');

  const relayedTrack = { kind: 'video' };
  mesh.peers.get('origem').inStreams = {
    screen: { getTracks: () => [relayedTrack], getVideoTracks: () => [relayedTrack] },
  };
  const ownTrack = { kind: 'video' };
  const ownStream = { getTracks: () => [ownTrack], getVideoTracks: () => [ownTrack] };
  const quality = { bitrate: 1_000_000, fps: 30, codec: 'video/H264' };

  // O relay tambem compartilha a PROPRIA tela pro mesmo filho.
  await mesh.offerTo('folha', ownStream, quality, 'screen');
  await mesh.relayTo('folha', 'origem', 'screen', quality);

  const conns = mesh.peers.get('folha').outConns;
  assert.notEqual(conns.screen, conns['screen@origem']);
  assert.deepEqual(conns.screen.getSenders().map((s) => s.track), [ownTrack]);
  assert.deepEqual(conns['screen@origem'].getSenders().map((s) => s.track), [relayedTrack]);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('relayTo recusa repassar uma stream cuja track ja encerrou (#9)', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('origem', 'Ana');
  mesh.addPeer('folha', 'Bruno');

  const dead = { kind: 'video', readyState: 'ended' };
  mesh.peers.get('origem').inStreams = {
    screen: { getTracks: () => [dead], getVideoTracks: () => [dead] },
  };

  const ok = await mesh.relayTo('folha', 'origem', 'screen', { bitrate: 1, fps: 30, codec: 'video/H264' });
  assert.equal(ok, false);
  assert.equal(sent.length, 0);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('trocar a inConn de um kind descarta a inStream que era dela (#9)', async () => {
  installFakeWebRTC();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('origem', 'Ana');

  await mesh.handleOffer('origem', { type: 'offer', sdp: 'v=0' }, 'screen');
  const stale = { getTracks: () => [], getVideoTracks: () => [] };
  mesh.peers.get('origem').inStreams = { screen: stale };

  // Segunda oferta do mesmo peer/kind: ensureInConn fecha a anterior. A
  // stream guardada pertencia aquela conexao e nao vale mais.
  await mesh.handleOffer('origem', { type: 'offer', sdp: 'v=0' }, 'screen');
  assert.equal(mesh.peers.get('origem').inStreams.screen, null);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// --- Renegociacao na conexao existente (#A8) ---

test('oferta com renegotiate reusa a inConn em vez de recriar (#A8)', async () => {
  installFakeWebRTC();
  const events = [];
  const mesh = createMesh({
    send() {},
    onTrack() {},
    onPeerState: (peerId, payload) => events.push({ peerId, ...payload }),
  });
  mesh.addPeer('origem', 'Ana');

  await mesh.handleOffer('origem', { type: 'offer', sdp: 'v=0' }, 'screen');
  const primeira = mesh.peers.get('origem').inConns.screen;
  const stream = { getTracks: () => [], getVideoTracks: () => [] };
  mesh.peers.get('origem').inStreams = { screen: stream };

  // E o que removeTrack manda ao desligar a camera: mesma pc do outro lado,
  // so as tracks mudaram.
  await mesh.handleOffer('origem', { type: 'offer', sdp: 'v=1' }, 'screen', true);

  assert.equal(mesh.peers.get('origem').inConns.screen, primeira, 'mesma pc');
  assert.equal(primeira.closed, undefined, 'nao pode fechar a conexao que o ofertante mantem de pe');
  assert.equal(primeira.remoteDescription.sdp, 'v=1', 'a sdp nova entrou na pc que ja existia');
  // A stream continua sendo a mesma conexao: derruba-la piscaria o tile por nada.
  assert.equal(mesh.peers.get('origem').inStreams.screen, stream);
  assert.equal(events.filter((e) => e.removedTile).length, 0);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('oferta nova SEM o flag continua recriando a inConn (compat com peer antigo, #A8)', async () => {
  installFakeWebRTC();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('origem', 'Ana');

  await mesh.handleOffer('origem', { type: 'offer', sdp: 'v=0' }, 'screen');
  const primeira = mesh.peers.get('origem').inConns.screen;

  await mesh.handleOffer('origem', { type: 'offer', sdp: 'v=1' }, 'screen');

  assert.notEqual(mesh.peers.get('origem').inConns.screen, primeira);
  assert.equal(primeira.closed, true);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('flag de renegociacao sem inConn viva cai no caminho de sempre, sem lancar (#A8)', async () => {
  installFakeWebRTC();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });

  // Nem o peer existe ainda: e o pior caso do flag chegando fora de hora.
  const answer = await mesh.handleOffer('origem', { type: 'offer', sdp: 'v=0' }, 'screen', true);
  assert.equal(answer.type, 'answer');
  assert.ok(mesh.peers.get('origem').inConns.screen);

  // Conexao viva, mas em estado que nao aceita oferta remota: recriar e o
  // unico caminho seguro.
  const primeira = mesh.peers.get('origem').inConns.screen;
  primeira.signalingState = 'have-local-offer';
  await mesh.handleOffer('origem', { type: 'offer', sdp: 'v=1' }, 'screen', true);
  assert.notEqual(mesh.peers.get('origem').inConns.screen, primeira);
  assert.equal(primeira.closed, true);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('removeTrack marca a oferta como renegociacao (#A8)', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');

  const track = { kind: 'video' };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  await mesh.offerTo('7', stream, { bitrate: 1_000_000, fps: 30, codec: 'video/VP8' }, 'camera');
  await mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'camera');
  await mesh.removeTrack('7', track, 'camera');

  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, 'offer');
  assert.equal(sent[1].renegotiate, true);
  assert.equal(mesh.peers.get('7').outConns.camera.getSenders().length, 0);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// R-02 (auditoria 2026-11-25): espectador que largou a camera tem o sender
// com track null; desligar a camera precisa renegociar mesmo assim.
test('removeTrack com a demanda suspensa acha o sender de video e renegocia', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');

  const track = { kind: 'video' };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  await mesh.offerTo('7', stream, { bitrate: 1_000_000, fps: 30, codec: 'video/VP8' }, 'camera');
  await mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'camera');
  const pc = mesh.peers.get('7').outConns.camera;
  for (const sender of pc.getSenders()) {
    sender.replaceTrack = (next) => { sender.track = next; return Promise.resolve(); };
  }
  mesh.setPeerDemand('7', 'camera', false, track);
  await mesh.demandApplied('7', 'camera');
  assert.equal(pc.getSenders()[0].track, null);

  assert.equal(await mesh.removeTrack('7', track, 'camera'), true);
  assert.equal(sent.at(-1).type, 'offer');
  assert.equal(sent.at(-1).renegotiate, true);
  assert.equal(pc.getSenders().length, 0);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('offerTo so marca renegociacao quando a outConn ja existia (#A8)', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');

  const quality = { bitrate: 1_000_000, fps: 30, codec: 'video/VP8' };
  const track = { kind: 'video' };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };

  await mesh.offerTo('7', stream, quality, 'camera');
  assert.equal(sent[0].renegotiate, false, 'conexao nova: o outro lado tem que montar a dele');

  // Religar a camera depois de stopCamera: a outConn nunca foi fechada.
  await mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'camera');
  await mesh.offerTo('7', stream, quality, 'camera');
  assert.equal(sent[1].renegotiate, true);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('falha de entrada limpa o slot antes de avisar o app (R1)', async () => {
  // makeConnection nao e exportado -- exercita via ensureOutConn/ensureInConn,
  // que criam RTCPeerConnection de verdade. Sem RTCPeerConnection no
  // ambiente Node, isto so roda com o fake instalado (mesmo do teste
  // anterior de relayTo).
  installFakeWebRTC();
  global.RTCPeerConnection.prototype.connectionState = 'failed';
  // Estende o fake com addEventListener que guarda o listener de
  // connectionstatechange pra disparar manualmente.
  const listeners = [];
  const OriginalCtor = global.RTCPeerConnection;
  global.RTCPeerConnection = class extends OriginalCtor {
    addEventListener(event, fn) {
      if (event === 'connectionstatechange') listeners.push(fn);
    }
  };

  const events = [];
  const mesh = createMesh({
    send() {},
    onTrack() {},
    onPeerState: (peerId, payload) => events.push({ peerId, ...payload }),
  });
  mesh.addPeer('7', 'Bruno');
  mesh.peers.get('7'); // garante que o peer existe antes de abrir a conexao

  // ensureOutConn nao e exportado; usa offerTo indiretamente via relayTo
  // seria mais indireto -- em vez disso, cria a conexao via handleOffer
  // (dir 'in') que E exportado, e cobre o mesmo trecho de connectionstatechange.
  await mesh.handleOffer('7', { type: 'offer', sdp: 'v=0' }, 'screen');
  const pc = mesh.peers.get('7').inConns.screen;

  assert.equal(listeners.length, 1);
  listeners[0](); // dispara connectionstatechange com pc.connectionState = 'failed'

  assert.equal(events.length, 1);
  assert.equal(events[0].dir, 'in');
  assert.equal(events[0].failed, true);
  assert.equal(events[0].removedTile, true);
  assert.equal(mesh.peers.get('7').inConns.screen, null, 'o reoffer ve que a entrada morreu');
  assert.equal(pc.closed, true, 'a PC de entrada falhada e fechada explicitamente');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// Instala o mesmo fake de RTCPeerConnection.test acima, mas com
// `connectionState` como propriedade de INSTANCIA (nao de prototype) --
// os testes de carencia de 'disconnected' precisam muda-la em voo, coisa
// que o teste de 'failed' acima nao precisava (o estado nunca mudava).
function installFakeWebRTCWithMutableState(initialState) {
  installFakeWebRTC();
  const listeners = [];
  const OriginalCtor = global.RTCPeerConnection;
  global.RTCPeerConnection = class extends OriginalCtor {
    constructor() {
      super();
      this.connectionState = initialState;
    }
    addEventListener(event, fn) {
      if (event === 'connectionstatechange') listeners.push(fn);
    }
  };
  return listeners;
}

test('disconnected recupera sozinho antes da carencia -- nao dispara falha (#A2)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = installFakeWebRTCWithMutableState('disconnected');

  const events = [];
  const mesh = createMesh({
    send() {},
    onTrack() {},
    onPeerState: (peerId, payload) => events.push({ peerId, ...payload }),
  });
  mesh.addPeer('7', 'Bruno');
  await mesh.handleOffer('7', { type: 'offer', sdp: 'v=0' }, 'screen');

  const pc = mesh.peers.get('7').inConns.screen;
  listeners[0](); // dispara connectionstatechange com 'disconnected'

  // Avisa na hora, mas SEM marcar falha -- nada e derrubado ainda.
  assert.equal(events.length, 1);
  assert.equal(events[0].failed, false);

  // Volta a 'connected' sozinho, como o ICE costuma fazer num soluco de
  // rede -- a carencia expira depois, mas ja nao encontra 'disconnected'.
  pc.connectionState = 'connected';
  t.mock.timers.tick(15000);

  assert.equal(events.length, 1); // nenhum evento de falha surgiu

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('disconnected que nao recupera dispara falha so depois da carencia (#A2)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = installFakeWebRTCWithMutableState('disconnected');

  const events = [];
  const mesh = createMesh({
    send() {},
    onTrack() {},
    onPeerState: (peerId, payload) => events.push({ peerId, ...payload }),
  });
  mesh.addPeer('7', 'Bruno');
  await mesh.handleOffer('7', { type: 'offer', sdp: 'v=0' }, 'screen');

  listeners[0](); // dispara 'disconnected'
  assert.equal(events.length, 1);
  assert.equal(events[0].failed, false);

  // Decisao do dono: 15 s deixam o ICE tentar se curar numa queda da VPN.
  // Antes disso continua sendo um estado transitorio, nao uma falha.
  t.mock.timers.tick(14999);

  assert.equal(events.length, 1);

  // Continua 'disconnected' -- a carencia agora expira sem recuperar.
  t.mock.timers.tick(1);

  assert.equal(events.length, 2);
  assert.equal(events[1].failed, true);
  assert.equal(events[1].removedTile, true);
  assert.equal(events[1].dir, 'in');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('fechar a conexao durante a carencia de disconnected nao duplica o evento de falha (#A2)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = installFakeWebRTCWithMutableState('disconnected');

  const events = [];
  const mesh = createMesh({
    send() {},
    onTrack() {},
    onPeerState: (peerId, payload) => events.push({ peerId, ...payload }),
  });
  mesh.addPeer('7', 'Bruno');
  await mesh.handleOffer('7', { type: 'offer', sdp: 'v=0' }, 'screen');
  const pc = mesh.peers.get('7').inConns.screen;

  listeners[0](); // arma a carencia de 'disconnected'

  pc.connectionState = 'closed';
  listeners[0](); // fechamento explicito ANTES da carencia expirar

  // Decisao do dono: a carencia e 15 s; ja com settled=true, nao duplica.
  t.mock.timers.tick(15000);

  const failures = events.filter((e) => e.failed);
  assert.equal(failures.length, 1);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('recoverUnstable derruba a pc com sinalizacao perdida pela recuperacao existente', async () => {
  installFakeWebRTC();
  const events = [];
  const mesh = createMesh({
    send() {},
    onTrack() {},
    onPeerState: (peerId, payload) => events.push({ peerId, ...payload }),
  });
  mesh.addPeer('7', 'Bruno');
  await mesh.handleOffer('7', { type: 'offer', sdp: 'v=0' }, 'screen');

  const pc = mesh.peers.get('7').inConns.screen;
  pc.signalingState = 'have-local-offer';

  assert.deepEqual(mesh.recoverUnstable(), [{ peerId: '7', kind: 'screen', dir: 'in' }]);
  assert.equal(pc.closed, true);
  assert.equal(events.at(-1).failed, true);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// --- Buffer de candidatos ICE adiantados (#A1) ---
//
// Mesmo fake de sempre, com duas adicoes: setRemoteDescription fica PENDENTE
// ate `releaseRemote()` ser chamado (e a janela em que a corrida acontece de
// verdade) e addIceCandidate registra o que recebeu, na ordem.
function installFakeWebRTCWithDeferredRemote() {
  installFakeWebRTC();
  const created = [];
  const OriginalCtor = global.RTCPeerConnection;
  global.RTCPeerConnection = class extends OriginalCtor {
    constructor() {
      super();
      this.remoteDescription = null;
      this.iceAdded = [];
      created.push(this);
    }
    setRemoteDescription(desc) {
      return new Promise((resolve) => {
        this.releaseRemote = () => {
          this.remoteDescription = desc;
          resolve();
        };
      });
    }
    addIceCandidate(candidate) {
      this.iceAdded.push(candidate);
      return Promise.resolve();
    }
  };
  return created;
}

test('candidato que chega sem remoteDescription e guardado e entregue depois (#A1)', async () => {
  const created = installFakeWebRTCWithDeferredRemote();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');

  // A oferta trava no setRemoteDescription -- exatamente a janela em que a
  // conexao ja existe mas ainda nao aceita candidato.
  const offerDone = mesh.handleOffer('7', { type: 'offer', sdp: 'v=0' }, 'screen');
  const pc = created[0];

  await mesh.handleIce('7', 'out', { candidate: 'a' }, 'screen');
  await mesh.handleIce('7', 'out', { candidate: 'b' }, 'screen');
  assert.deepEqual(pc.iceAdded, [], 'nada entregue enquanto a SDP remota nao chegou');

  pc.releaseRemote();
  await offerDone;

  assert.deepEqual(pc.iceAdded.map((c) => c.candidate), ['a', 'b'], 'drenado na ordem de chegada');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('candidato que chega com remoteDescription presente vai direto (#A1)', async () => {
  const created = installFakeWebRTCWithDeferredRemote();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');

  const offerDone = mesh.handleOffer('7', { type: 'offer', sdp: 'v=0' }, 'screen');
  const pc = created[0];
  pc.releaseRemote();
  await offerDone;

  await mesh.handleIce('7', 'out', { candidate: 'c' }, 'screen');
  assert.deepEqual(pc.iceAdded.map((x) => x.candidate), ['c']);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('o buffer de ICE tem teto e descarta o mais antigo (#A1)', async () => {
  const created = installFakeWebRTCWithDeferredRemote();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');

  const offerDone = mesh.handleOffer('7', { type: 'offer', sdp: 'v=0' }, 'screen');
  const pc = created[0];

  const TOTAL = 70; // MAX_PENDING_ICE (64) + folga
  for (let i = 0; i < TOTAL; i += 1) {
    await mesh.handleIce('7', 'out', { candidate: `c${i}` }, 'screen');
  }

  pc.releaseRemote();
  await offerDone;

  assert.equal(pc.iceAdded.length, 64);
  // Sobraram os 64 MAIS RECENTES, ainda em ordem.
  assert.equal(pc.iceAdded[0].candidate, `c${TOTAL - 64}`);
  assert.equal(pc.iceAdded[63].candidate, `c${TOTAL - 1}`);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('handleAnswer tambem drena os candidatos guardados da outConn (#A1)', async () => {
  const created = installFakeWebRTCWithDeferredRemote();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');

  const track = { kind: 'video' };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  await mesh.offerTo('7', stream, { bitrate: 1_000_000, fps: 30, codec: 'video/H264' }, 'screen');
  const pc = created[0];

  // 'ice' do outro lado chega antes de a 'answer' ser processada: dir 'in'
  // aponta pra outConn.
  await mesh.handleIce('7', 'in', { candidate: 'a' }, 'screen');
  assert.deepEqual(pc.iceAdded, []);

  const answerDone = mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'screen');
  pc.releaseRemote();
  await answerDone;

  assert.deepEqual(pc.iceAdded.map((c) => c.candidate), ['a']);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// Opus sem linha a=fmtp: o Chromium normalmente manda uma, mas nada na
// spec obriga -- e o caminho de CRIAR a linha precisa de teste igual.
const SDP_SEM_FMTP_OPUS = [
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'a=rtpmap:96 VP8/90000',
].join('\r\n');

test('opus: estereo e bitrate entram no fmtp existente', () => {
  const out = withOpusParams(SDP, { maxAverageBitrate: 160000 });
  assert.match(out, /a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=160000/);
});

test('opus: cria o fmtp logo depois do rtpmap quando nao existe', () => {
  const out = withOpusParams(SDP_SEM_FMTP_OPUS, { maxAverageBitrate: 160000 }).split('\r\n');
  const i = out.indexOf('a=rtpmap:111 opus/48000/2');
  assert.equal(out[i + 1], 'a=fmtp:111 stereo=1;sprop-stereo=1;maxaveragebitrate=160000');
});

test('opus: nao toca na secao de video', () => {
  const out = withOpusParams(SDP, { maxAverageBitrate: 160000 });
  assert.match(out, /a=fmtp:98 level-asymmetry-allowed=1;profile-level-id=42e01f(\r\n|$)/);
  assert.doesNotMatch(out, /a=fmtp:9[68] .*stereo/);
});

test('opus: idempotente -- duas passadas nao duplicam parametro', () => {
  const uma = withOpusParams(SDP, { maxAverageBitrate: 160000 });
  const duas = withOpusParams(uma, { maxAverageBitrate: 160000 });
  assert.equal(uma, duas);
});

test('opus: sdp sem opus volta identico', () => {
  const semOpus = SDP.replace('a=rtpmap:111 opus/48000/2', 'a=rtpmap:111 PCMU/8000');
  assert.equal(withOpusParams(semOpus, { maxAverageBitrate: 160000 }), semOpus);
});

test('opus: preserva a quebra de linha do sdp original', () => {
  assert.ok(withOpusParams(SDP, {}).includes('\r\n'));
  assert.ok(!withOpusParams(SDP.replace(/\r\n/g, '\n'), {}).includes('\r'));
});

test('opus: convive com o start bitrate de video na mesma sdp', () => {
  const out = withOpusParams(withStartBitrate(SDP, 6000), {});
  assert.match(out, /a=fmtp:98 .*x-google-start-bitrate=6000/);
  assert.match(out, /a=fmtp:111 .*stereo=1/);
});

// --- Negociacao que falha nao pode virar conexao morta em silencio ---
//
// Log de 2026-09-05, 04:57:21-22, na maquina do mateu, no instante exato em
// que um peer reentrou na sala:
//
//   [signaling] falha processando 'offer'  de #1 (kind=screen):   [object DOMException]
//   [signaling] falha processando 'answer' de #8 (kind=screen@1): [object DOMException]
//
// O catch de app.js logava e parava ai. A pc ficava aberta, sem
// remoteDescription, sem nunca conectar -- e como connectionstatechange
// nunca chega em 'failed', a maquina de recuperacao (onPeerState com
// failed:true) nunca rodava. Pra quem estava na sala isso e "a tela de
// alguem simplesmente sumiu e nao voltou".

const QUALIDADE = { bitrate: 1_000_000, fps: 30, codec: 'video/H264' };

function streamFalsa() {
  const track = { kind: 'video' };
  return { getTracks: () => [track], getVideoTracks: () => [track] };
}

test("'answer' fora de have-local-offer e ignorada, sem lancar e sem matar a pc", async () => {
  installFakeWebRTC();
  const estados = [];
  const mesh = createMesh({
    send() {},
    onTrack() {},
    onPeerState: (peerId, info) => estados.push({ peerId, ...info }),
  });
  mesh.addPeer('8', 'Carla');
  await mesh.offerTo('8', streamFalsa(), QUALIDADE, 'screen');
  const pc = mesh.peers.get('8').outConns.screen;

  // A primeira resposta fecha a negociacao: a pc volta pra 'stable'.
  await mesh.handleAnswer('8', { type: 'answer', sdp: 'v=0' }, 'screen');
  assert.equal(pc.signalingState, 'stable');

  // A segunda (duplicada, ou atrasada de uma oferta ja substituida) nao
  // pode lancar nem derrubar a conexao que esta funcionando.
  await assert.doesNotReject(() => mesh.handleAnswer('8', { type: 'answer', sdp: 'v=0' }, 'screen'));
  assert.equal(pc.closed, undefined, 'a pc boa continua aberta');
  assert.equal(mesh.peers.get('8').outConns.screen, pc, 'e continua no slot');
  assert.equal(estados.some((e) => e.failed === true), false, 'nada de recuperacao: nao houve falha');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test("'answer' valida segue sendo aplicada", async () => {
  installFakeWebRTC();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('8', 'Carla');
  await mesh.offerTo('8', streamFalsa(), QUALIDADE, 'screen');

  await mesh.handleAnswer('8', { type: 'answer', sdp: 'v=0' }, 'screen');

  const pc = mesh.peers.get('8').outConns.screen;
  assert.equal(pc.remoteDescription.type, 'answer');
  assert.equal(pc.signalingState, 'stable');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test("'offer' que nao aplica derruba a conexao e pede recuperacao", async () => {
  installFakeWebRTC();
  const estados = [];
  const mesh = createMesh({
    send() {},
    onTrack() {},
    onPeerState: (peerId, info) => estados.push({ peerId, ...info }),
  });
  mesh.addPeer('1', 'Ana');

  // SDP que a pc recusa (aqui: tipo trocado -- no mundo real, SDP de uma
  // negociacao que ja nao existe mais). O importante e o QUE ACONTECE
  // DEPOIS, nao a causa.
  await assert.rejects(() => mesh.handleOffer('1', { type: 'answer', sdp: 'v=0' }, 'screen', false));

  const falha = estados.find((e) => e.failed === true);
  assert.ok(falha, 'a falha tem de chegar em onPeerState');
  assert.equal(falha.peerId, '1');
  assert.equal(falha.kind, 'screen');
  assert.equal(falha.dir, 'in');
  assert.equal(falha.removedTile, true, 'o tile morto sai da tela');
  assert.equal(mesh.peers.get('1').inConns.screen, null, 'o slot fica livre pra uma conexao nova');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// --- Uma negociacao de saida por vez, por conexao ---
//
// Log de 2026-09-05, 18:47:35 / 18:51:27 / 18:52:15, sala de 4 pessoas:
//
//   [signaling] falha processando 'offer' de #4 (kind=screen): InvalidAccessError:
//   Failed to set local offer sdp: The order of m-lines in subsequent offer
//   doesn't match order from previous offer/answer.
//
// A causa nao estava na 'offer' que o log nomeia. Ao processar uma 'offer' da
// origem, app.js dispara flushPendingRelay DUAS vezes com os mesmos
// argumentos: uma de dentro do onTrack (que o Chromium chama durante o
// setRemoteDescription, antes da promise resolver) e outra no fim do
// case 'offer'. A guarda `state.relayed` e lida antes do await e escrita
// depois, entao as duas passam e chamam relayTo pro MESMO filho.
//
// Dois offerTo concorrentes na mesma pc fazem addTransceiver duas vezes: dois
// encoders pro mesmo filho, duas ofertas, e duas createOffer cujas SDP
// descrevem numeros diferentes de m-lines. Aplicada fora de ordem, a menor
// leva o InvalidAccessError acima -- e a pc fica aberta, meio negociada, com
// um encoder orfao. Pra quem esta na sala: "entrei e a tela ficou preta, e
// continuou preta mesmo ele reiniciando o compartilhamento".

test('offerTo concorrente na mesma conexao nao empilha um segundo encoder', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('folha', 'gg');

  const results = await Promise.all([
    mesh.offerTo('folha', streamFalsa(), QUALIDADE, 'screen@origem'),
    mesh.offerTo('folha', streamFalsa(), QUALIDADE, 'screen@origem'),
  ]);

  const pc = mesh.peers.get('folha').outConns['screen@origem'];
  assert.equal(pc.getSenders().length, 1, 'um encoder por filho, nao dois');
  assert.equal(sent.filter((m) => m.type === 'offer').length, 1, 'uma oferta, nao duas');
  assert.deepEqual(results, [true, false], 'a segunda chamada sabe que nao enviou oferta');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('offerTo volta a ser aceito depois que a negociacao anterior fecha', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('folha', 'gg');

  // Uma renegociacao DE VERDADE (religar a camera, trocar a track) continua
  // valendo: o bloqueio e so enquanto ha oferta em voo.
  await mesh.offerTo('folha', streamFalsa(), QUALIDADE, 'screen');
  await mesh.handleAnswer('folha', { type: 'answer', sdp: 'v=0' }, 'screen');
  await mesh.offerTo('folha', streamFalsa(), QUALIDADE, 'screen');

  assert.equal(sent.filter((m) => m.type === 'offer').length, 2, 'a segunda oferta sai');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('relayTo devolve false quando a oferta do filho ja esta em voo', async () => {
  installFakeWebRTC();
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('origem', 'Ana');
  mesh.addPeer('folha', 'Bruno');
  const track = { kind: 'video' };
  mesh.peers.get('origem').inStreams = {
    screen: { getTracks: () => [track], getVideoTracks: () => [track] },
  };

  const pending = new Promise(() => {});
  global.RTCPeerConnection.prototype.createOffer = () => pending;
  const first = mesh.offerTo('folha', streamFalsa(), QUALIDADE, 'screen@origem');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(mesh.isNegotiating('folha', 'screen@origem'), true);
  assert.equal(await mesh.relayTo('folha', 'origem', 'screen', QUALIDADE), false);
  mesh.closeOut('folha', 'screen@origem');
  assert.equal(await first, false);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('religar camera espera a resposta da remocao antes de ofertar', async () => {
  installFakeWebRTC();
  const sent = [];
  const mesh = createMesh({ send: (msg) => sent.push(msg), onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const quality = { bitrate: 1_000_000, fps: 30, codec: 'video/VP8' };
  const oldTrack = { kind: 'video' };
  const newTrack = { kind: 'video' };

  await mesh.offerTo('7', { getTracks: () => [oldTrack] }, quality, 'camera');
  await mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'camera');
  await mesh.removeTrack('7', oldTrack, 'camera');
  const religa = mesh.offerTo('7', { getTracks: () => [newTrack] }, quality, 'camera', { waitForStable: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 2, 'a oferta da camera nao pode sair em have-local-offer');

  await mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'camera');
  assert.equal(await religa, true);
  assert.equal(sent.length, 3);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('offerTo que nao aplica derruba a conexao e pede recuperacao', async () => {
  installFakeWebRTC();
  const estados = [];
  const mesh = createMesh({
    send() {},
    onTrack() {},
    onPeerState: (peerId, info) => estados.push({ peerId, ...info }),
  });
  mesh.addPeer('folha', 'gg');

  // A pc recusa a SDP local -- no mundo real, a oferta que perdeu a corrida
  // de m-lines. Sem tratamento, offerTo deixava a pc ABERTA e meio
  // negociada: nenhum connectionstatechange, nenhuma recuperacao, e um
  // encoder pago por um filho que nunca recebeu um frame.
  const err = new Error('Failed to set local offer sdp: The order of m-lines...');
  err.name = 'InvalidAccessError';
  global.RTCPeerConnection.prototype.setLocalDescription = () => Promise.reject(err);

  await assert.rejects(() => mesh.offerTo('folha', streamFalsa(), QUALIDADE, 'screen@origem'));

  const falha = estados.find((e) => e.failed === true);
  assert.ok(falha, 'a falha tem de chegar em onPeerState');
  assert.equal(falha.dir, 'out');
  assert.equal(falha.kind, 'screen@origem');
  assert.equal(
    mesh.peers.get('folha').outConns['screen@origem'], null,
    'o slot fica livre pra uma conexao nova, sem encoder orfao'
  );

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// ---------- C5: reinicio de ICE antes de derrubar a conexao ----------

/** Fake de installFakeWebRTC com o que o reinicio de ICE usa: estado de
 * conexao mutavel, restartIce, createOffer que registra as opcoes, e
 * rollback voltando pra 'stable', como o navegador. */
function installFakeWebRTCComReinicio() {
  installFakeWebRTC();
  const pcs = [];
  const Base = global.RTCPeerConnection;
  global.RTCPeerConnection = class extends Base {
    constructor() {
      super();
      this.connectionState = 'new';
      this.restarts = 0;
      this.offerOptions = [];
      pcs.push(this);
    }
    restartIce() { this.restarts += 1; }
    createOffer(options) {
      this.offerOptions.push(options || null);
      return super.createOffer();
    }
    setLocalDescription(desc) {
      if (desc.type === 'rollback') {
        this.signalingState = 'stable';
        this.rolledBack = (this.rolledBack || 0) + 1;
        return Promise.resolve();
      }
      return super.setLocalDescription(desc);
    }
    mudarEstado(state) {
      this.connectionState = state;
      this.emit('connectionstatechange');
    }
  };
  return pcs;
}

async function saidaConectada({ send }) {
  const pcs = installFakeWebRTCComReinicio();
  const events = [];
  const mesh = createMesh({ send, onTrack() {}, onPeerState: (peerId, p) => events.push({ peerId, ...p }) });
  mesh.addPeer('7', 'Bruno');
  await mesh.offerTo('7', streamFalsa(), { bitrate: 1_000_000, fps: 30, codec: 'video/H264' }, 'screen');
  await mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'screen');
  const pc = pcs.at(-1);
  pc.mudarEstado('connected');
  return { mesh, pc, events };
}

const esvaziar = () => new Promise((resolve) => setImmediate(resolve));

function cenarioNegociacao(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  installFakeWebRTC();
  t.after(() => {
    delete global.RTCPeerConnection;
    delete global.RTCRtpSender;
  });
  const enviadas = [];
  const eventos = [];
  const mesh = createMesh({
    negotiationTimeoutMs: 30,
    send: (msg) => enviadas.push(msg),
    onTrack() {},
    onPeerState: (id, evento) => eventos.push(evento),
    ...options,
  });
  return { mesh, enviadas, eventos };
}

for (const [etapa, fechamento] of [
  ['createOffer', 'closeOut'], ['setLocalDescription', 'removePeer'], ['replaceTrack', 'closeAllOut'],
]) {
  for (const desfecho of ['resolve', 'reject']) {
    test(`negociacao obsoleta: ${fechamento} durante ${etapa}, seguido de ${desfecho}`, async (t) => {
      const { mesh, enviadas, eventos } = cenarioNegociacao(t);
      const peer = mesh.addPeer('7', 'Ana');
      const antiga = new global.RTCPeerConnection();
      peer.outConns.screen = antiga;
      const pendente = Promise.withResolvers();
      if (etapa === 'replaceTrack') {
        const canal = fakeTransceiver('video');
        canal.sender.replaceTrack = () => pendente.promise;
        antiga.getTransceivers = () => [canal];
      } else {
        antiga[etapa] = () => pendente.promise;
      }
      const primeira = mesh.offerTo('7', streamFalsa(), QUALIDADE, 'screen');
      const resultado = Promise.allSettled([primeira]);
      await esvaziar();
      assert.equal(mesh.isNegotiating('7', 'screen'), true);
      if (fechamento === 'removePeer') mesh.removePeer('7');
      if (fechamento === 'closeAllOut') mesh.closeAllOut('screen');
      if (fechamento === 'closeOut') mesh.closeOut('7', 'screen');
      assert.equal(mesh.isNegotiating('7', 'screen'), false, 'fechar solta a trava imediatamente');
      const novaOferta = Promise.withResolvers();
      global.RTCPeerConnection.prototype.createOffer = () => novaOferta.promise;
      const segunda = mesh.offerTo('7', streamFalsa(), QUALIDADE, 'screen');
      const nova = mesh.peers.get('7').outConns.screen;
      assert.notEqual(nova, antiga);
      if (desfecho === 'reject') pendente.reject(new Error('falha tardia'));
      else pendente.resolve({ type: 'offer', sdp: 'antiga' });
      await esvaziar();
      assert.equal((await resultado)[0].value, false);
      assert.equal(mesh.isNegotiating('7', 'screen'), true, 'a trava nova continua ocupada');
      assert.equal(nova.closed, undefined);
      assert.deepEqual(enviadas, []);
      assert.deepEqual(eventos, []);
      novaOferta.resolve({ type: 'offer', sdp: 'nova' });
      assert.equal(await segunda, true);
      assert.equal(enviadas[0].sdp.sdp, 'nova');
    });
  }
}

test('prazo da negociacao limpa slot e avisa na etapa presa mesmo sem a Promise nativa terminar', async (t) => {
  const { mesh, eventos, enviadas } = cenarioNegociacao(t);
  const travada = Promise.withResolvers();
  const original = global.RTCPeerConnection.prototype.createOffer;
  global.RTCPeerConnection.prototype.createOffer = () => travada.promise;
  const resultado = Promise.allSettled([mesh.offerTo('7', streamFalsa(), QUALIDADE, 'screen')]);
  const pc = mesh.peers.get('7').outConns.screen;
  t.mock.timers.tick(30);
  await esvaziar();
  assert.equal(mesh.isNegotiating('7', 'screen'), false);
  assert.equal(pc.closed, true);
  assert.equal(mesh.peers.get('7').outConns.screen, null);
  assert.equal(eventos.filter((e) => e.failed).length, 1);
  assert.match((await resultado)[0].reason.message, /createOffer/);
  global.RTCPeerConnection.prototype.createOffer = original;
  assert.equal(await mesh.offerTo('7', streamFalsa(), QUALIDADE, 'screen'), true);
  travada.resolve({ type: 'offer', sdp: 'velha' });
  await esvaziar();
  assert.equal(enviadas.length, 1);
});

test('troca de entrada interrompe resposta antiga mesmo que setRemoteDescription rejeite depois', async (t) => {
  const { mesh, eventos } = cenarioNegociacao(t);
  const travada = Promise.withResolvers();
  const base = global.RTCPeerConnection.prototype;
  const original = base.setRemoteDescription;
  base.setRemoteDescription = () => travada.promise;
  const oferta = { type: 'offer', sdp: 'v=0' };
  const antiga = Promise.allSettled([mesh.handleOffer('7', oferta, 'screen')]);
  base.setRemoteDescription = original;
  assert.equal((await mesh.handleOffer('7', oferta, 'screen')).type, 'answer');
  const nova = mesh.peers.get('7').inConns.screen;
  travada.reject(new Error('antiga'));
  assert.equal((await antiga)[0].status, 'rejected', 'o app so envia respostas da entrada vigente');
  assert.equal(mesh.peers.get('7').inConns.screen, nova);
  assert.equal(nova.closed, undefined);
  assert.equal(eventos.some((e) => e.failed), false);
});

test('falha no callback de recuperacao nao retém a trava nem fecha a oferta iniciada por ele', async (t) => {
  const travada = Promise.withResolvers();
  let substituta;
  let recuperacoes = 0;
  const { mesh } = cenarioNegociacao(t, {
    onPeerState() {
      recuperacoes++;
      assert.equal(mesh.isNegotiating('7', 'screen'), false);
      substituta = mesh.offerTo('7', streamFalsa(), QUALIDADE, 'screen');
      throw new Error('callback interrompido');
    },
  });
  const pc = new global.RTCPeerConnection();
  mesh.addPeer('7', 'Ana').outConns.screen = pc;
  pc.createOffer = () => travada.promise;
  const antiga = Promise.allSettled([mesh.offerTo('7', streamFalsa(), QUALIDADE, 'screen')]);
  t.mock.timers.tick(30);
  assert.equal((await antiga)[0].status, 'rejected');
  assert.equal(await substituta, true);
  const nova = mesh.peers.get('7').outConns.screen;
  assert.notEqual(nova, pc);
  travada.reject(new Error('rejeicao tardia'));
  t.mock.timers.tick(100);
  await esvaziar();
  assert.equal(nova.closed, undefined);
  assert.equal(mesh.isNegotiating('7', 'screen'), false);
  assert.equal(recuperacoes, 1);
});

test('resposta pendente da saida fechada nao derruba sua substituta', async (t) => {
  const { mesh, eventos } = cenarioNegociacao(t);
  await mesh.offerTo('7', streamFalsa(), QUALIDADE, 'screen');
  const travada = Promise.withResolvers();
  mesh.peers.get('7').outConns.screen.setRemoteDescription = () => travada.promise;
  const antiga = Promise.allSettled([mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'screen')]);
  mesh.closeOut('7', 'screen');
  await mesh.offerTo('7', streamFalsa(), QUALIDADE, 'screen');
  const nova = mesh.peers.get('7').outConns.screen;
  travada.reject(new Error('antiga'));
  await antiga;
  assert.equal(mesh.peers.get('7').outConns.screen, nova);
  assert.equal(nova.closed, undefined);
  assert.equal(eventos.some((e) => e.failed), false);
});

test('fechar a camera esperando estabilidade encerra a espera mesmo sem evento de sinalizacao', async (t) => {
  const { mesh, enviadas } = cenarioNegociacao(t);
  await mesh.offerTo('7', streamFalsa(), QUALIDADE, 'camera');
  const pc = mesh.peers.get('7').outConns.camera;
  pc.close = () => { pc.signalingState = 'closed'; };
  const pendente = mesh.offerTo('7', streamFalsa(), QUALIDADE, 'camera', { waitForStable: true });
  mesh.closeOut('7', 'camera');
  assert.equal(await pendente, false);
  assert.equal(pc.listeners.signalingstatechange.length, 0);
  assert.equal(mesh.peers.get('7').outConns.camera, null);
  assert.equal(enviadas.length, 1);
});

test('removeTrack interrompido depois de criar a oferta nao envia a SDP da camera antiga', async (t) => {
  const { mesh, enviadas } = cenarioNegociacao(t);
  const stream = streamFalsa();
  await mesh.offerTo('7', stream, QUALIDADE, 'camera');
  await mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'camera');
  const pc = mesh.peers.get('7').outConns.camera;
  const travada = Promise.withResolvers();
  pc.setLocalDescription = () => travada.promise;
  const remocao = mesh.removeTrack('7', stream.getTracks()[0], 'camera');
  await esvaziar();
  mesh.closeOut('7', 'camera');
  assert.equal(await remocao, false);
  await mesh.offerTo('7', stream, QUALIDADE, 'camera');
  travada.resolve();
  await esvaziar();
  assert.equal(enviadas.length, 2);
  assert.equal(enviadas[1].renegotiate, false);
});

test('fechar durante setLocalDescription do reinicio de ICE impede enviar a oferta antiga', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const enviadas = [];
  const { mesh, pc } = await saidaConectada({ send: (m) => enviadas.push(m) });
  t.after(() => {
    delete global.RTCPeerConnection;
    delete global.RTCRtpSender;
  });
  const travada = Promise.withResolvers();
  pc.setLocalDescription = () => travada.promise;
  pc.mudarEstado('disconnected');
  t.mock.timers.tick(1000);
  await esvaziar();
  assert.equal(pc.restarts, 1);
  mesh.closeOut('7', 'screen');
  assert.equal(await mesh.offerTo('7', streamFalsa(), QUALIDADE, 'screen'), true);
  travada.resolve();
  await esvaziar();
  assert.equal(enviadas.length, 2);
  assert.equal(enviadas[1].renegotiate, false);
});

test('saida em disconnected por 1 s reinicia o ICE na mesma conexao e renegocia (C5)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const enviadas = [];
  const { mesh, pc, events } = await saidaConectada({ send: (m) => { enviadas.push(m); return true; } });
  enviadas.length = 0;

  pc.mudarEstado('disconnected');
  t.mock.timers.tick(999);
  assert.equal(pc.restarts, 0, 'nem todo disconnected precisa de reinicio');
  t.mock.timers.tick(1);
  await esvaziar();

  assert.equal(pc.restarts, 1);
  assert.deepEqual(pc.offerOptions.at(-1), { iceRestart: true });
  assert.equal(enviadas.length, 1);
  assert.equal(enviadas[0].type, 'offer');
  assert.equal(enviadas[0].renegotiate, true, 'o receptor reaproveita a pc');
  assert.equal(mesh.peers.get('7').outConns.screen, pc, 'a conexao nao foi trocada');

  // A resposta chega e o ICE volta: nenhuma falha, nada refeito.
  await mesh.handleAnswer('7', { type: 'answer', sdp: 'v=0' }, 'screen');
  pc.mudarEstado('connected');
  t.mock.timers.tick(20000);
  assert.equal(events.filter((e) => e.failed).length, 0);
  assert.equal(pc.signalingState, 'stable');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('sem sinalizacao o reinicio desfaz a oferta e a carencia continua valendo (C5)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  let aberta = true;
  const { pc, events } = await saidaConectada({ send: () => aberta });
  aberta = false;

  pc.mudarEstado('disconnected');
  t.mock.timers.tick(3000);
  await esvaziar();
  assert.equal(pc.rolledBack, 1, 'a oferta que nao saiu foi desfeita');
  assert.equal(pc.signalingState, 'stable');

  t.mock.timers.tick(12000);
  const falhas = events.filter((e) => e.failed);
  assert.equal(falhas.length, 1, 'passada a carencia, cai e e refeita como antes');
  assert.equal(falhas[0].dir, 'out');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('resposta do reinicio perdida numa conexao que voltou sozinha e desfeita (C5)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const { pc } = await saidaConectada({ send: () => true });

  pc.mudarEstado('disconnected');
  t.mock.timers.tick(3000);
  await esvaziar();
  assert.equal(pc.signalingState, 'have-local-offer');

  pc.mudarEstado('connected'); // voltou sem a resposta
  t.mock.timers.tick(10000);
  assert.equal(pc.rolledBack, 1, 'sem isto a pc ficava presa e toda renegociacao seguinte desistia');
  assert.equal(pc.signalingState, 'stable');

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

test('so quem oferta reinicia o ICE, e voltar antes de 1 s nao reinicia nada (C5)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pcs = installFakeWebRTCComReinicio();
  const mesh = createMesh({ send: () => true, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  await mesh.handleOffer('7', { type: 'offer', sdp: 'v=0' }, 'screen');
  const entrada = pcs.at(-1);
  entrada.mudarEstado('connected');
  entrada.mudarEstado('disconnected');
  t.mock.timers.tick(5000);
  await esvaziar();
  assert.equal(entrada.restarts, 0, 'a entrada nao oferta');

  const saida = await saidaConectada({ send: () => true });
  saida.pc.mudarEstado('disconnected');
  t.mock.timers.tick(500);
  saida.pc.mudarEstado('connected');
  t.mock.timers.tick(5000);
  await esvaziar();
  assert.equal(saida.pc.restarts, 0);

  delete global.RTCPeerConnection;
  delete global.RTCRtpSender;
});

// H-A6 (rodada 1 do Codex): audio -> null -> audio tocava zero senders na segunda troca.
test('replaceLocalTrack: o canal de audio esvaziado segue achavel; PC sem canal vem em semCanal', async () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  mesh.addPeer('8', 'Carla');
  const audio7 = fakeTransceiver('audio', { kind: 'audio' });
  mesh.peers.get('7').outConns.screen = fakeRenegotiablePc([fakeTransceiver('video', { kind: 'video' }), audio7]);
  mesh.peers.get('8').outConns.screen = fakeRenegotiablePc([fakeTransceiver('video', { kind: 'video' })]);
  let troca = mesh.replaceLocalTrack('screen', 'audio', null); // a troca em que o audio da fonte nova falhou
  assert.deepEqual(await troca.aplicado, []);
  assert.equal(audio7.sender.track, null);
  const novo = { kind: 'audio' };
  troca = mesh.replaceLocalTrack('screen', 'audio', novo); // a seguinte, ja com som
  assert.equal(troca.tocados, 1, 'o sender sem track continua sendo o canal de audio');
  assert.deepEqual(troca.semCanal, ['8'], 'a PC que nasceu sem audio nao tem canal: replaceTrack nao resolve');
  assert.deepEqual(await troca.aplicado, []);
  assert.equal(audio7.sender.track, novo);
});

test('replaceLocalTrack: canal desativado conta como sem canal e a rejeicao aparece em aplicado', async () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  mesh.addPeer('8', 'Carla');
  const inativo = fakeTransceiver('audio', null);
  inativo.direction = 'inactive';
  const recusa = fakeTransceiver('audio', { kind: 'audio' });
  recusa.sender.replaceTrack = () => Promise.reject(Object.assign(new Error('fechou'), { name: 'InvalidStateError' }));
  mesh.peers.get('7').outConns.screen = fakeRenegotiablePc([inativo]);
  mesh.peers.get('8').outConns.screen = fakeRenegotiablePc([recusa]);
  const avisos = [];
  const warn = console.warn;
  console.warn = (...args) => avisos.push(args.join(' '));
  try {
    const troca = mesh.replaceLocalTrack('screen', 'audio', { kind: 'audio' });
    assert.deepEqual(troca.semCanal, ['7']);
    assert.equal(troca.tocados, 1);
    assert.deepEqual(await troca.aplicado, ['8']);
  } finally {
    console.warn = warn;
  }
  assert.ok(avisos.some((linha) => /trocar track local falhou 8 screen audio InvalidStateError/.test(linha)), avisos);
});

// H-A6, rodada 5 do Codex: som pedido sem track de audio no momento da oferta (a captura falhou no inicio,
// ou a troca caiu numa fonte sem som). replaceTrack nao cria canal: sem a reserva, o som que voltasse numa
// troca seguinte so alcancaria quem entrasse depois.
test('som pedido sem track de audio: a oferta leva um canal de audio sendonly vazio', async () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const pc = fakeRenegotiablePc([]);
  mesh.peers.get('7').outConns.screen = pc;
  const stream = { getTracks: () => [{ kind: 'video', id: 'v' }] };
  await mesh.offerTo('7', stream, QUALIDADE_REUSO, 'screen', { reservarAudio: true });
  const canal = pc.getTransceivers().find((t) => t.receiver.track.kind === 'audio');
  assert.ok(canal, 'o canal de audio vai na oferta');
  assert.equal(canal.direction, 'sendonly');
  assert.equal(canal.sender.track, null);
  assert.deepEqual(canal.streams, [stream], 'no stream do video: quem recebe (e o relay) ganha as duas juntas');
  const som = { kind: 'audio' };
  const troca = mesh.replaceLocalTrack('screen', 'audio', som);
  assert.deepEqual(troca.semCanal, []);
  await troca.aplicado;
  assert.equal(canal.sender.track, som, 'o som que chega depois so faz replaceTrack');
});

test('renegociar sem track de audio, com som pedido, preserva o canal em vez de desativa-lo', async () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const audio = fakeTransceiver('audio', { kind: 'audio', id: 'a-velho' });
  const pc = fakeRenegotiablePc([fakeTransceiver('video', { kind: 'video', id: 'v' }), audio]);
  mesh.peers.get('7').outConns.screen = pc;
  const stream = { getTracks: () => [{ kind: 'video', id: 'v2' }] };
  await mesh.offerTo('7', stream, QUALIDADE_REUSO, 'screen', { reservarAudio: true });
  assert.equal(pc.added, 0, 'reaproveita o canal em vez de empilhar outro');
  assert.equal(audio.direction, 'sendonly');
  assert.equal(audio.sender.track, null, 'a track velha, que saiu do stream, para de ir');
});

test('sem som pedido, a oferta continua so com as tracks do stream', async () => {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const pc = fakeRenegotiablePc([]);
  mesh.peers.get('7').outConns.screen = pc;
  await mesh.offerTo('7', { getTracks: () => [{ kind: 'video', id: 'v' }] }, QUALIDADE_REUSO, 'screen');
  assert.deepEqual(pc.getTransceivers().map((t) => t.receiver.track.kind), ['video']);
});

// Rodada 6 do Codex: a troca de fonte pode tirar ou por o audio do stream durante os awaits da reoferta.
function reofertaComTrocaNoMeio(tracksIniciais, trocar) {
  const mesh = createMesh({ send() {}, onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const video = fakeTransceiver('video', { kind: 'video', id: 'v' });
  const audio = fakeTransceiver('audio', tracksIniciais.audioNoSender);
  const pc = fakeRenegotiablePc([video, audio]);
  mesh.peers.get('7').outConns.screen = pc;
  const tracks = tracksIniciais.stream.slice();
  video.sender.replaceTrack = function (next) {
    trocar(tracks, audio); // a troca de fonte roda enquanto a oferta espera o canal de video
    this.track = next;
    return Promise.resolve();
  };
  const oferta = mesh.offerTo('7', { getTracks: () => tracks.slice() }, QUALIDADE_REUSO, 'screen',
    { reservarAudio: true });
  return { oferta, pc, audio };
}

test('audio que sai do stream no meio da reoferta nao cria um segundo canal de audio', async () => {
  const somVelho = { kind: 'audio', id: 'a' };
  const f = reofertaComTrocaNoMeio({ stream: [somVelho, { kind: 'video', id: 'v2' }], audioNoSender: somVelho },
    (tracks, audio) => {
      tracks.splice(tracks.indexOf(somVelho), 1); // a fonte nova nao tem som
      audio.sender.track = null; // o replaceLocalTrack(null) da troca
    });
  await f.oferta;
  assert.equal(f.pc.added, 0, 'o canal reaproveitado continua sendo o unico de audio');
  assert.equal(f.audio.direction, 'sendonly');
  assert.equal(f.audio.sender.track, null);
});

test('audio que volta ao stream no meio da reoferta fica no canal, sem virar sobra desativada', async () => {
  const somNovo = { kind: 'audio', id: 'a2' };
  const f = reofertaComTrocaNoMeio({ stream: [{ kind: 'video', id: 'v2' }], audioNoSender: null },
    (tracks, audio) => {
      tracks.push(somNovo); // a troca seguinte trouxe o som
      audio.sender.track = somNovo; // o replaceLocalTrack achou o canal, ainda sendonly
    });
  await f.oferta;
  assert.equal(f.audio.direction, 'sendonly', 'desativado, o som novo nao saia para esse espectador');
  assert.equal(f.audio.sender.track, somNovo);
  assert.equal(f.pc.added, 0);
});

test('troca de fonte no meio da reoferta: o canal de audio termina com o som novo, nao o antigo', async () => {
  const somVelho = { kind: 'audio', id: 'a' };
  const somNovo = { kind: 'audio', id: 'a2' };
  const f = reofertaComTrocaNoMeio({ stream: [{ kind: 'video', id: 'v2' }, somVelho], audioNoSender: null },
    (tracks, audio) => {
      tracks.splice(tracks.indexOf(somVelho), 1, somNovo);
      audio.sender.track = somNovo;
    });
  await f.oferta;
  assert.equal(f.audio.sender.track, somNovo, 'o laco reinstalava a track antiga, ja parada pela troca');
  assert.equal(f.pc.added, 0);
});

// Rodada 6 do Codex: com o som pedido, o audio nao pode derrubar a reoferta, e a falha nao pode sumir.
test('com o som pedido, a falha ao por a track no canal de audio nao derruba a reoferta', async () => {
  const sent = [];
  const mesh = createMesh({ send: (m) => sent.push(m), onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const audio = fakeTransceiver('audio', { kind: 'audio', id: 'velho' });
  audio.sender.replaceTrack = function (next) {
    if (next) return Promise.reject(Object.assign(new Error('recusou'), { name: 'InvalidModificationError' }));
    this.track = null;
    return Promise.resolve();
  };
  const video = fakeTransceiver('video', { kind: 'video', id: 'v' });
  mesh.peers.get('7').outConns.screen = fakeRenegotiablePc([video, audio]);
  const avisos = [];
  const warn = console.warn;
  console.warn = (...args) => avisos.push(args.join(' '));
  try {
    const tracks = [{ kind: 'video', id: 'v2' }, { kind: 'audio', id: 'a2' }]; // como no MediaStream: mesmos objetos
    const stream = { getTracks: () => tracks };
    await mesh.offerTo('7', stream, QUALIDADE_REUSO, 'screen', { reservarAudio: true });
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    console.warn = warn;
  }
  assert.equal(sent.at(-1)?.type, 'offer', 'a oferta sai mesmo assim');
  assert.equal(audio.sender.track, null, 'sem a track nova, o canal fica mudo em vez de seguir com a anterior');
  assert.ok(avisos.some((linha) => /canal de audio da oferta: replaceTrack falhou 7 screen InvalidModificationError/
    .test(linha)), avisos.join('\n'));
});

test('replaceLocalTrack chama o replaceTrack na hora, nao numa microtarefa depois', () => {
  const chamadas = [];
  const sender = { track: { kind: 'audio' }, replaceTrack(next) { chamadas.push(next); return Promise.resolve(); } };
  const mesh = meshWithPeer([sender]);
  const novo = { kind: 'audio' };
  mesh.replaceLocalTrack('screen', 'audio', novo);
  assert.deepEqual(chamadas, [novo], 'quem para a captura antiga logo depois nao pode chegar antes do replaceTrack');
});

test('falha atrasada no canal de audio da oferta nao cala o som que uma troca de fonte ja pos', async () => {
  const sent = [];
  const mesh = createMesh({ send: (m) => sent.push(m), onTrack() {}, onPeerState() {} });
  mesh.addPeer('7', 'Bruno');
  const chamadas = [];
  let rejeitar = null;
  const audio = fakeTransceiver('audio', { kind: 'audio', id: 'velho' });
  audio.sender.replaceTrack = function (next) {
    chamadas.push(next?.id ?? null);
    if (next?.id === 'a2') return new Promise((_resolve, reject) => { rejeitar = reject; });
    this.track = next;
    return Promise.resolve();
  };
  const video = fakeTransceiver('video', { kind: 'video', id: 'v' });
  mesh.peers.get('7').outConns.screen = fakeRenegotiablePc([video, audio]);
  const tracks = [{ kind: 'video', id: 'v2' }, { kind: 'audio', id: 'a2' }];
  const stream = { getTracks: () => tracks };
  const warn = console.warn;
  console.warn = () => {};
  try {
    await mesh.offerTo('7', stream, QUALIDADE_REUSO, 'screen', { reservarAudio: true });
    const novo = { kind: 'audio', id: 'a3' };
    tracks[1] = novo; // a troca de fonte entra antes de o replaceTrack da oferta responder
    mesh.replaceLocalTrack('screen', 'audio', novo);
    rejeitar(Object.assign(new Error('recusou'), { name: 'InvalidStateError' }));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(chamadas, ['a2', 'a3'], 'um replaceTrack(null) depois do a3 calaria a fonte nova');
});
