'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const audioCapture = require('./audio-capture');
const sourceswap = require('./sourceswap');
const pcmPlanar = require('./pcm-planar');
const capturequality = require('./capturequality');
const screenrelay = require('./screenrelay');
// Sala nativa (P2.6, videonativo-sala.js) que nao faz nada: as funcoes do app avisam a ela, mas estes
// testes nao tratam do video nativo.
const SALA_NATIVA_NULA = Object.freeze({
  ofertar: async () => {}, pararEnvio: async () => {}, iniciarEnvio: async () => false, pausar() {}, peerSaiu() {},
  encerrarRecepcoes() {}, aoMensagem: async () => {}, streamParaTile: (_tileId, stream) => stream, enviando: false,
  cobre: () => false,
});
const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\r\n/g, '\n');

function functionSource(name) {
  const match = new RegExp(`  (?:async )?function ${name}\\(`).exec(source);
  if (!match) return '';
  return source.slice(match.index, source.indexOf('\n  }', match.index) + 4);
}

function setup({ windowPid = 12, refuse = [], videoFailure = false } = {}) {
  const tracks = [];
  const stopped = [];
  const selected = [];
  const toasts = [];
  function track(kind) {
    const result = { kind, readyState: 'live', stop() { this.readyState = 'ended'; },
      applyConstraints: async () => {}, addEventListener() {}, removeEventListener() {} };
    tracks.push(result);
    return result;
  }
  function stream() {
    const list = [track('video')];
    return { getTracks: () => list, getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
      getVideoTracks: () => list.filter((t) => t.kind === 'video'),
      addTrack: (t) => list.push(t), removeTrack: (t) => list.splice(list.indexOf(t), 1) };
  }
  const noop = () => {};
  const ctx = vm.createContext({ salaNativa: SALA_NATIVA_NULA, audioCapture, sourceswap, AbortController, Map, Set, console,
    sharing: false, swapping: false, localStream: null, currentSourceId: '', shareEpoch: 1, swapEpoch: 1,
    pendingShareAudioCaptures: new Set(), shareAudioCapture: null, stopNativeAudioFns: [],
    currentAudioMode: 'none', currentShareSound: false, somPedido: false, discordPedido: false,
    avisoSomSemFonte: null, PRAZO_TROCA_AUDIO_MS: 50, aposentadoriasPendentes: new Set(),
    currentSession: { sig: { isOpen: () => true, send: noop }, mesh: { peers: new Map(),
      replaceLocalTrack: () => ({ tocados: 0, semCanal: [], aplicado: Promise.resolve([]) }) } },
    cfg: { quality: { fps: 60 }, annotations: { allow: false }, reactions: { allow: true } },
    config: { videoConstraints: () => ({ width: { max: 1920 }, height: { max: 1080 } }) },
    broadcastguards: { isCurrentEpoch: (a, b) => a === b },
    window: { golive: { pidForSource: async () => windowPid, findDiscordPid: async () => 20,
      selectSource: async (...args) => { selected.push(args); },
      listAudioRenderPids: async () => ({ ok: true, items: [] }),
      listProcessNames: async () => ({ ok: true, items: [] }) } },
    getOwnPidCached: async () => 99,
    ensurePcmWorklet: async () => ({ createMediaStreamDestination() {
      const audio = track('audio');
      return { stream: { getTracks: () => [audio], getAudioTracks: () => [audio] }, disconnect: noop };
    } }),
    startNativeProcessAudioNode: async (_ctx, pid) => refuse.includes(pid) ? null : {
      node: { connect: noop }, stop: () => stopped.push(pid) },
    navigator: { mediaDevices: { getDisplayMedia: async () => {
      if (videoFailure) throw new Error('video');
      return stream();
    } } },
    t: (key) => key, showToast: (key) => toasts.push(key),
    screenrelay: { create: () => null }, screenRelay: null, captureTrack: null,
    captureQuality: capturequality.create(),
    startSoundMeter: noop, watchCaptureTrack: noop, stopShare: noop, persist: noop,
    startAnnotOverlay: async () => {}, stopAnnotOverlay: noop, sendCameraState: noop, cameraStream: null,
    broadcastWatchers: noop, recomputeTree: noop, renderMembersPanel: noop, startStatsLoop: noop,
    qualityFor: noop, reapplyAudienceQuality: noop,
    annotate: { surfaceKey: noop }, myId: 'me',
    ui: { grid: { showTile: noop }, annotations: { setSurface: noop, clearSurface: noop },
      reactions: { setSurface: noop }, setToggleState: noop },
    $: () => ({ classList: { remove: noop } }), INCLUDE_LIST_POLL_MS: 5000,
    setTimeout, clearTimeout,
  });
  const names = ['showShareAudioState', 'aposentarAudioAntigo', 'drenarAposentadorias', 'createShareAudioCapture',
    'createScreenRelay',
    'startShare', 'showShareControls', 'swapShare', 'stopShare'];
  vm.runInContext(names.map(functionSource).join('\n'), ctx);
  return { ctx, stopped, selected, toasts, tracks };
}

// O adapter e o lifecycle sao reais; apenas transporte IPC e Web Audio
// ficam simulados para nao iniciar captura pessoal durante os testes.
function nativeSetup() {
  const f = setup();
  const listeners = new Set();
  Object.assign(f.ctx.window.golive, {
    onProcessAudioEnded(callback) { listeners.add(callback); return () => listeners.delete(callback); },
    startProcessAudioCapture: async (pid) => ({ ok: true, captureId: pid }),
    stopProcessAudioCapture: async (id) => f.stopped.push(id),
  });
  f.ctx.window.GoLive = { pcmPlanar };
  Object.assign(f.ctx, { PCM_DROP_LOG_MS: 10000, pcmNodesByCapture: new Map(), pcmPoolsByCapture: new Map(),
    pcmAvisoFinal: new Map(), pcmPortasPendentes: new Map(), PCM_PORTAS_PENDENTES_MAX: 8,
    AudioWorkletNode: class {
      constructor() { this.port = { onmessage: null, close() {} }; }
      connect() {}
      disconnect() {}
    },
  });
  vm.runInContext(functionSource('startNativeProcessAudioNode'), f.ctx);
  vm.runInContext(functionSource('receberPortaAudio'), f.ctx);
  return { ...f, fail: (id) => [...listeners].forEach((callback) => callback(id, 'HRESULT')) };
}

test('evento IPC terminal da base depois do start atualiza currentShareSound e libera PCM', async () => {
  const f = nativeSetup();
  await f.ctx.startShare('window:1', true, false);
  assert.equal(f.ctx.currentShareSound, true);
  f.fail(12);
  assert.equal(f.ctx.currentShareSound, false);
  assert.equal(f.ctx.shareAudioCapture.state.status, 'unavailable');
  assert.equal(f.ctx.pcmNodesByCapture.size, 0);
  assert.equal(f.ctx.localStream.getAudioTracks()[0].readyState, 'ended');
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
  f.fail(12);
  assert.deepEqual(f.stopped, [12]);
});

test('eventos terminais Discord e base nao mantem aviso de fonte ativa depois de perder ambas', async () => {
  const f = nativeSetup();
  await f.ctx.startShare('window:1', true, true);
  f.fail(20);
  assert.equal(f.ctx.currentShareSound, true);
  assert.equal(f.ctx.shareAudioCapture.state.status, 'partial');
  assert.equal(f.toasts.at(-1), 'erro.capturarSomDiscord');
  f.fail(12);
  assert.equal(f.ctx.currentShareSound, false);
  assert.equal(f.ctx.shareAudioCapture.state.status, 'unavailable');
  assert.equal(f.toasts.at(-1), 'erro.capturarSomFonte');
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
});

test('start real permite video com base recusada sem anunciar audio nem anexar silencio', async () => {
  const f = setup({ refuse: [12] });
  await f.ctx.startShare('window:1', true, true);
  assert.ok(f.ctx.localStream);
  assert.equal(f.ctx.localStream.getAudioTracks().length, 0);
  assert.equal(f.ctx.currentShareSound, false);
  assert.ok(f.toasts.includes('erro.capturarSomFonte'));
});

test('start real nao amplia janela sem PID para sistema inteiro', async () => {
  const f = setup({ windowPid: 0 });
  await f.ctx.startShare('window:1', true, true);
  assert.deepEqual(f.selected, [['window:1', 'none']]);
  assert.equal(f.ctx.currentShareSound, false);
});

test('start real anuncia Discord parcial e preserva base valida', async () => {
  const f = setup({ refuse: [20] });
  await f.ctx.startShare('window:1', true, true);
  assert.equal(f.ctx.localStream.getAudioTracks().length, 1);
  assert.equal(f.ctx.currentShareSound, true);
  assert.ok(f.toasts.includes('erro.capturarSomDiscord'));
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
});

test('swap real preserva video e audio anteriores quando captura de video falha', async () => {
  const f = setup({ videoFailure: true });
  const old = { getVideoTracks: () => [f.tracks[0]], getAudioTracks: () => [] };
  f.ctx.localStream = old;
  await f.ctx.swapShare('window:2', true, true);
  assert.equal(f.ctx.localStream, old);
  assert.deepEqual(f.toasts, ['erro.trocarFonteMantemAnterior']);
});

test('swap real apos fim do leitor entrega o quadro da nova captura pelo canvas ao sender', async () => {
  const { ctx } = setup();
  const escopo = {
    HTMLCanvasElement: class { captureStream() {} },
    MediaStreamTrackProcessor: class {
      constructor({ track }) {
        let entregue = false;
        this.readable = { getReader: () => ({
          read: async () => {
            if (entregue) return { done: true };
            entregue = true;
            return { value: { origem: track, displayWidth: 800, displayHeight: 600, close() {} } };
          }, cancel() {},
        }) };
      }
    },
  };
  const document = { createElement() {
    let frame;
    const output = { kind: 'video', requestFrame() { this.exibido = frame.origem; }, stop() {} };
    return {
      getContext: () => ({ drawImage(f) { frame = f; } }),
      captureStream: () => ({ getVideoTracks: () => [output] }),
    };
  } };
  ctx.screenrelay = { create: (track, opts) => screenrelay.create(track, { ...opts, escopo, document }) };
  let senderTrack;
  ctx.currentSession.mesh.replaceLocalTrack = (_kind, _media, track) => { senderTrack = track; };
  await ctx.startShare('window:1', false, false);
  const antiga = ctx.screenRelay.track;
  assert.equal(ctx.screenRelay.stats().loopRunning, false);
  assert.equal(antiga.exibido, ctx.captureTrack);
  await ctx.swapShare('window:2', false, false);
  assert.ok(senderTrack, 'a troca instalou a nova saida nos senders');
  assert.notEqual(senderTrack, antiga);
  assert.equal(ctx.localStream.getVideoTracks()[0], senderTrack);
  assert.equal(senderTrack.exibido, ctx.captureTrack, 'o frame da nova fonte saiu pelo sender de canvas');
  assert.equal(senderTrack.contentHint, 'motion');
});

test('swap real substitui audio base e avisa Discord recusado sem perder video novo', async () => {
  const f = setup({ refuse: [20] });
  await f.ctx.startShare('window:1', true, false);
  const oldVideo = f.ctx.localStream.getVideoTracks()[0];
  const oldAudio = f.ctx.localStream.getAudioTracks()[0];
  await f.ctx.swapShare('window:2', true, true);
  assert.notEqual(f.ctx.localStream.getVideoTracks()[0], oldVideo);
  assert.equal(oldVideo.readyState, 'ended');
  assert.equal(oldAudio.readyState, 'ended');
  assert.equal(f.ctx.localStream.getAudioTracks().length, 1);
  assert.equal(f.ctx.currentShareSound, true);
  assert.ok(f.toasts.includes('erro.capturarSomDiscord'));
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
});

test('stop real antes do commit cancela ativacao pendente e descarta retorno tardio', async () => {
  const f = setup();
  let resolveCapture;
  let activationStarted;
  const started = new Promise((resolve) => { activationStarted = resolve; });
  f.ctx.startNativeProcessAudioNode = () => {
    activationStarted();
    return new Promise((resolve) => { resolveCapture = resolve; });
  };
  const starting = f.ctx.startShare('window:1', true, false);
  await started;
  f.ctx.stopShare();
  resolveCapture({ node: { connect() { throw new Error('nao conectar'); } },
    stop: () => f.stopped.push(12) });
  await starting;
  assert.equal(f.ctx.localStream, null);
  assert.equal(f.ctx.pendingShareAudioCaptures.size, 0);
  assert.deepEqual(f.stopped, [12]);
  assert.ok(f.tracks.every((track) => track.readyState === 'ended'));
});

test('swap obsoleto descarta audio tardio e preserva captura anterior', async () => {
  const f = setup();
  await f.ctx.startShare('window:1', true, false);
  const oldVideo = f.ctx.localStream.getVideoTracks()[0];
  const oldAudio = f.ctx.localStream.getAudioTracks()[0];
  let resolveCapture;
  let activationStarted;
  const started = new Promise((resolve) => { activationStarted = resolve; });
  f.ctx.startNativeProcessAudioNode = () => {
    activationStarted();
    return new Promise((resolve) => { resolveCapture = resolve; });
  };
  const swapping = f.ctx.swapShare('window:2', true, false);
  await started;
  f.ctx.swapEpoch += 1;
  resolveCapture({ node: { connect() { throw new Error('nao conectar'); } },
    stop: () => f.stopped.push(88) });
  await swapping;
  assert.equal(f.ctx.localStream.getVideoTracks()[0], oldVideo);
  assert.equal(oldAudio.readyState, 'live');
  assert.equal(f.ctx.pendingShareAudioCaptures.size, 0);
  assert.deepEqual(f.stopped, [88]);
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
});

test('poll real distingue pending valido de falha posterior e atualiza estado de audio', async () => {
  const f = setup();
  f.ctx.window.golive.listAudioRenderPids = async () => ({ ok: true, items: [7] });
  f.ctx.window.golive.listProcessNames = async () => ({ ok: true, items: [{ pid: 7, ppid: 1 }] });
  await f.ctx.startShare('screen:1', true, false);
  try {
    assert.equal(f.ctx.shareAudioCapture.state.status, 'active');
    assert.equal(f.ctx.currentShareSound, true);
    f.ctx.window.golive.listAudioRenderPids = async () => ({ ok: false, error: 'API unavailable' });
    // Uma ou duas varreduras ruins nao derrubam o som que ja estava valido (lista de inclusao, 12/2026).
    await f.ctx.shareAudioCapture.refresh();
    await f.ctx.shareAudioCapture.refresh();
    assert.equal(f.ctx.shareAudioCapture.state.status, 'active');
    assert.equal(f.ctx.currentShareSound, true);
    assert.ok(!f.toasts.includes('erro.enumerarSomFonte'));
    assert.deepEqual(f.stopped, [99]);
    await f.ctx.shareAudioCapture.refresh();
    assert.equal(f.ctx.shareAudioCapture.state.status, 'unavailable');
    assert.equal(f.ctx.currentShareSound, false);
    assert.ok(f.toasts.includes('erro.enumerarSomFonte'));
    assert.deepEqual(f.stopped, [99, 7]);
    f.ctx.window.golive.listAudioRenderPids = async () => ({ ok: true, items: [] });
    await f.ctx.shareAudioCapture.refresh();
    assert.equal(f.ctx.shareAudioCapture.state.status, 'pending');
    assert.equal(f.ctx.currentShareSound, true, 'pending conserva ativacao valida sem prometer som audivel');
  } finally {
    f.ctx.stopNativeAudioFns.forEach((stop) => stop());
  }
});

test('video que termina durante ativacao de audio nao descarta a fonte anterior', async () => {
  const f = setup();
  await f.ctx.startShare('window:1', true, false);
  const oldVideo = f.ctx.localStream.getVideoTracks()[0];
  const oldAudio = f.ctx.localStream.getAudioTracks()[0];
  let resolveCapture;
  let activationStarted;
  const started = new Promise((resolve) => { activationStarted = resolve; });
  f.ctx.startNativeProcessAudioNode = () => {
    activationStarted();
    return new Promise((resolve) => { resolveCapture = resolve; });
  };
  const swapping = f.ctx.swapShare('window:2', true, false);
  await started;
  f.tracks.find((track) => track.kind === 'video' && track !== oldVideo).stop();
  resolveCapture({ node: { connect() {} }, stop: () => f.stopped.push(88) });
  await swapping;
  try {
    assert.equal(f.ctx.localStream.getVideoTracks()[0], oldVideo);
    assert.equal(oldVideo.readyState, 'live');
    assert.equal(oldAudio.readyState, 'live');
    assert.ok(f.toasts.includes('erro.trocarFonteMantemAnterior'));
    assert.deepEqual(f.stopped, [88]);
  } finally {
    f.ctx.stopNativeAudioFns.forEach((stop) => stop());
  }
});

test('aviso do audio nativo: o que cai na janela de 10 s sai no fim dela, ou na parada da captura', async () => {
  const f = nativeSetup();
  const nodes = [];
  const avisos = [];
  const timers = new Map();
  let proximo = 0;
  Object.assign(f.ctx, {
    AudioWorkletNode: class {
      constructor() { this.port = { onmessage: null, close() {} }; nodes.push(this); }
      connect() {}
      disconnect() {}
    },
    console: { ...console, warn: (linha) => avisos.push(String(linha)), info() {} },
    setTimeout: (fn) => { proximo += 1; timers.set(proximo, fn); return proximo; },
    clearTimeout: (id) => timers.delete(id),
  });
  await f.ctx.startShare('window:1', true, false);
  const relatorio = (underruns) => nodes[0].port.onmessage({ data: { droppedFrames: 0, underruns,
    underrunFrames: underruns * 480, pausas: 0, backlogFrames: 3840, aceleradoFrames: 0, esticadoFrames: 0 } });
  relatorio(1);
  relatorio(2); // dentro da janela: fica para o fim dela
  const doAudio = () => avisos.filter((l) => l.startsWith('[diag] audio nativo'));
  assert.equal(doAudio().length, 1);
  assert.match(doAudio()[0], /1 faltas \(10ms\), 0 pausas/);
  assert.equal(timers.size, 1);
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
  assert.equal(doAudio().length, 2, 'o saldo pendente sai na parada');
  assert.match(doAudio()[1], /2 faltas \(20ms\)/);
  assert.equal(timers.size, 0, 'e o timer morre junto: nada de aviso depois da captura');
});

// H-A6: a caixa de som da troca vem travada. Ela seguia o estado (currentShareSound), que uma fonte sem som
// zerava: dali em diante toda troca saia muda, mesmo para uma fonte com som.
test('troca para fonte sem som nao desliga o som das trocas seguintes', async () => {
  const f = setup();
  f.ctx.window.golive.pidForSource = async (id) => (id === 'window:2' ? 0 : 12);
  const trocas = [];
  f.ctx.currentSession.mesh.replaceLocalTrack = (kind, media, track) => {
    trocas.push([kind, media, track]);
    return { tocados: 2, semCanal: ['9'], aplicado: Promise.resolve(track ? [] : ['8']) };
  };
  const linhas = [];
  f.ctx.console = { ...console, info: (linha) => linhas.push(String(linha)) };
  await f.ctx.startShare('window:1', true, true);
  assert.equal(f.ctx.somPedido, true);
  assert.equal(f.ctx.discordPedido, true);
  await f.ctx.swapShare('window:2', f.ctx.somPedido, f.ctx.discordPedido); // janela sem som capturavel
  assert.equal(f.ctx.currentShareSound, false);
  assert.deepEqual(trocas.filter(([, media]) => media === 'audio').map(([, , track]) => track), [null]);
  assert.equal(f.ctx.somPedido, true, 'a escolha do inicio continua valendo para a proxima troca');
  assert.equal(f.ctx.discordPedido, true);
  await f.ctx.swapShare('window:3', f.ctx.somPedido, f.ctx.discordPedido);
  await new Promise((resolve) => setImmediate(resolve)); // a linha sai quando os replaceTrack terminam
  const doSom = linhas.filter((linha) => linha.startsWith('[som] troca de fonte'));
  assert.deepEqual(doSom, ['[som] troca de fonte: audio desligado em 1/2 conexoes, 1 sem canal',
    '[som] troca de fonte: audio trocado em 2/2 conexoes, 1 sem canal'], 'conta o que trocou, nao o que tentou');
  const audio = f.ctx.localStream.getAudioTracks()[0];
  assert.ok(audio, 'o som voltou com a fonte que tem som');
  assert.equal(f.ctx.currentShareSound, true);
  assert.equal(trocas.filter(([, media]) => media === 'audio').at(-1)[2], audio);
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
});

// Rodada 6 do Codex: parar a captura antiga antes de os senders irem para a nova abria um buraco no som.
test('troca de fonte com som: a captura antiga so para depois que os senders estao no som novo', async () => {
  const f = setup();
  let concluir = null;
  f.ctx.currentSession.mesh.replaceLocalTrack = (_kind, media) => ({ tocados: 1, semCanal: [],
    aplicado: media === 'audio' ? new Promise((resolve) => { concluir = resolve; }) : Promise.resolve([]) });
  f.ctx.console = { ...console, info() {} };
  await f.ctx.startShare('window:1', true, false);
  const somAntigo = f.ctx.localStream.getAudioTracks()[0];
  await f.ctx.swapShare('window:2', true, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(somAntigo.readyState, 'live', 'parar antes abria um buraco no som de quem assiste');
  assert.deepEqual(f.stopped, [], 'a captura nativa antiga segue ate os senders trocarem');
  concluir([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(somAntigo.readyState, 'ended');
  assert.deepEqual(f.stopped, [12]);
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
});

test('troca de fonte com som: sem resposta dos senders, a captura antiga para no prazo', async () => {
  const f = setup();
  f.ctx.currentSession.mesh.replaceLocalTrack = () => ({ tocados: 1, semCanal: [], aplicado: new Promise(() => {}) });
  const avisos = [];
  f.ctx.console = { ...console, warn: (linha) => avisos.push(String(linha)), info() {} };
  await f.ctx.startShare('window:1', true, false);
  const somAntigo = f.ctx.localStream.getAudioTracks()[0];
  await f.ctx.swapShare('window:2', true, false);
  await new Promise((resolve) => setTimeout(resolve, f.ctx.PRAZO_TROCA_AUDIO_MS + 30));
  assert.equal(somAntigo.readyState, 'ended');
  assert.ok(avisos.some((linha) => /troca de fonte: audio trocado, replaceTrack sem resposta em 50 ms/.test(linha)),
    avisos.join('\n'));
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
});

test('troca para fonte sem som corta o som antigo na hora', async () => {
  const f = setup();
  f.ctx.window.golive.pidForSource = async (id) => (id === 'window:2' ? 0 : 12);
  f.ctx.currentSession.mesh.replaceLocalTrack = () => ({ tocados: 1, semCanal: [], aplicado: new Promise(() => {}) });
  f.ctx.console = { ...console, warn() {}, info() {} };
  await f.ctx.startShare('window:1', true, false);
  const somAntigo = f.ctx.localStream.getAudioTracks()[0];
  await f.ctx.swapShare('window:2', true, false);
  assert.equal(somAntigo.readyState, 'ended', 'desligar o som nao espera ninguem');
  assert.deepEqual(f.stopped, [12]);
});

test('aviso de som indisponivel nao se repete a cada troca para outra fonte sem som', async () => {
  const f = setup({ windowPid: 0 });
  f.ctx.console = { ...console, warn() {}, info() {} };
  await f.ctx.startShare('window:1', true, false); // sem som desde o inicio
  assert.ok(f.toasts.includes('erro.capturarSomFonte'));
  f.toasts.length = 0;
  await f.ctx.swapShare('window:2', true, false);
  assert.deepEqual(f.toasts, ['sala.fonteTrocada'], 'o mesmo aviso a cada troca so cansava');
  f.ctx.window.golive.pidForSource = async () => 12;
  await f.ctx.swapShare('window:3', true, false); // fonte com som: zera
  f.ctx.window.golive.pidForSource = async () => 0;
  f.toasts.length = 0;
  await f.ctx.swapShare('window:4', true, false);
  assert.deepEqual(f.toasts, ['erro.capturarSomFonte'], 'depois de uma fonte com som, a falha volta a ser avisada');
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
});

// Rodada 7 do Codex: a captura que esperava os senders sobrevivia a uma segunda troca.
test('segunda troca, para fonte sem som, para na hora a captura que ainda esperava os senders', async () => {
  const f = setup();
  const pids = { 'window:1': 12, 'window:2': 34, 'window:3': 0 };
  f.ctx.window.golive.pidForSource = async (id) => pids[id];
  f.ctx.currentSession.mesh.replaceLocalTrack = () => ({ tocados: 1, semCanal: [], aplicado: new Promise(() => {}) });
  const avisos = [];
  f.ctx.console = { ...console, warn: (linha) => avisos.push(String(linha)), info() {} };
  await f.ctx.startShare('window:1', true, false);
  const somA = f.ctx.localStream.getAudioTracks()[0];
  await f.ctx.swapShare('window:2', true, false);
  assert.deepEqual(f.stopped, [], 'A ainda espera os senders');
  await f.ctx.swapShare('window:3', true, false);
  assert.equal(somA.readyState, 'ended', 'um sender preso em A seguiria mandando o som de duas fontes atras');
  assert.deepEqual(f.stopped.slice().sort((a, b) => a - b), [12, 34], 'A e B param na hora');
  await new Promise((resolve) => setTimeout(resolve, f.ctx.PRAZO_TROCA_AUDIO_MS + 30));
  assert.ok(!avisos.some((linha) => /sem resposta/.test(linha)), 'o prazo de A nao dispara depois de drenado');
});

// Rodada 7 do Codex: o aviso calado ficava velho depois que o som se recuperava.
test('som que se recupera no meio da transmissao volta a deixar a troca avisar uma falha', async () => {
  const f = setup({ windowPid: 0 });
  let opcoes = null;
  f.ctx.audioCapture = { ...audioCapture, create: (o) => { opcoes = o; return audioCapture.create(o); } };
  f.ctx.console = { ...console, warn() {}, info() {} };
  await f.ctx.startShare('window:1', true, false);
  assert.ok(f.toasts.includes('erro.capturarSomFonte'));
  opcoes.onState({ status: 'active', track: null, issues: [], activeCount: 1, mode: 'process' }); // recuperou
  f.toasts.length = 0;
  await f.ctx.swapShare('window:2', true, false);
  assert.deepEqual(f.toasts, ['erro.capturarSomFonte'], 'a falha nova nao pode sair calada como "fonte trocada"');
});

test('aviso calado e o do mesmo problema: causas diferentes avisam, a mesma causa nao repete', () => {
  const f = setup();
  const parcial = { status: 'partial', issues: ['process-refused'] }; // um processo da lista de inclusao recusou
  const semProcesso = { status: 'unavailable', issues: ['base-refused'] }; // a janela nao tem processo de som
  const visto = f.ctx.showShareAudioState(parcial);
  assert.equal(visto, 'partial:process-refused');
  assert.equal(f.ctx.showShareAudioState(semProcesso, visto), 'unavailable:base-refused');
  assert.deepEqual(f.toasts, ['erro.capturarSomFonte', 'erro.capturarSomFonte'], 'o mesmo texto, causas diferentes');
  assert.equal(f.ctx.showShareAudioState(semProcesso, 'unavailable:base-refused'), 'unavailable:base-refused');
  assert.equal(f.toasts.length, 2, 'a mesma causa nao repete');
  assert.equal(f.ctx.showShareAudioState({ status: 'active', issues: [] }, visto), null);
});

// Servico de audio (dez/2026): o PCM vem por uma MessagePort direto a worklet. A porta chega por um caminho
// e a resposta do startCapture por outro, em qualquer ordem; nos dois casos ela vai a worklet do node certo.
test('porta do servico de audio vai a worklet do node, chegue antes ou depois dele', async () => {
  const f = nativeSetup();
  const nodes = [];
  Object.assign(f.ctx, {
    AudioWorkletNode: class {
      constructor(_ctx, _nome, op) {
        this.op = op;
        this.enviados = [];
        this.port = { onmessage: null, close() {}, postMessage: (m, t) => this.enviados.push([m, t]) };
        nodes.push(this);
      }
      connect() {}
      disconnect() {}
    },
  });
  f.ctx.window.golive.startProcessAudioCapture = async (pid) => ({ ok: true, captureId: pid, servico: true });
  const porta = (nome) => ({ nome, fechada: false, close() { this.fechada = true; } });
  const antes = porta('antes');
  f.ctx.receberPortaAudio(12, antes); // chegou antes do node da captura 12
  await f.ctx.startShare('window:1', true, false);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].op.processorOptions.servico, true, 'o ring do servico tem o alvo menor');
  // Objetos do contexto do vm: compara campo a campo (deepStrictEqual olha o prototipo).
  const entregue = (i) => {
    const [m, t] = nodes[0].enviados[i];
    return [m.tipo, m.porta, t.length, t[0]];
  };
  assert.equal(nodes[0].enviados.length, 1);
  assert.deepEqual(entregue(0), ['porta', antes, 1, antes]);
  assert.equal(f.ctx.pcmPortasPendentes.size, 0);
  // O servico caiu e religou a captura: a porta nova vai direto ao node.
  const depois = porta('depois');
  f.ctx.receberPortaAudio(12, depois);
  assert.deepEqual(entregue(1), ['porta', depois, 1, depois]);
  // Porta de captura sem node: fica no maximo PCM_PORTAS_PENDENTES_MAX; a mais velha fecha.
  const orfas = Array.from({ length: 9 }, (_v, i) => porta(`orfa${i}`));
  orfas.forEach((p, i) => f.ctx.receberPortaAudio(100 + i, p));
  assert.equal(f.ctx.pcmPortasPendentes.size, 8);
  assert.equal(orfas[0].fechada, true);
  // A captura que para fecha a porta pendente dela.
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
  assert.equal(f.ctx.pcmNodesByCapture.size, 0);
});

// Resumo do fim da captura (dez/2026): o relatorio de rotina nao vira aviso, mas guarda o atraso medio.
test('relatorio de rotina da worklet nao avisa; a parada resume a captura com o atraso medio', async () => {
  const f = nativeSetup();
  const nodes = [];
  const avisos = [];
  const infos = [];
  Object.assign(f.ctx, {
    AudioWorkletNode: class {
      constructor() { this.port = { onmessage: null, close() {} }; nodes.push(this); }
      connect() {}
      disconnect() {}
    },
    console: { ...console, warn: (l) => avisos.push(String(l)), info: (l) => infos.push(String(l)) },
  });
  f.ctx.window.golive.startProcessAudioCapture = async (pid) => ({ ok: true, captureId: pid, servico: true });
  await f.ctx.startShare('window:1', true, false);
  nodes[0].port.onmessage({ data: { droppedFrames: 0, underruns: 0, underrunFrames: 0, pausas: 0,
    backlogFrames: 1900, aceleradoFrames: 3, esticadoFrames: 0, quanta: 37500, backlogMedioFrames: 1968,
    backlogMaxFrames: 2400, alvoFrames: 2400, rotina: true } });
  assert.deepEqual(avisos.filter((l) => l.startsWith('[diag] audio nativo')), [], 'rotina nao e aviso');
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
  const resumo = infos.filter((l) => l.startsWith('[diag] audio nativo: fim'));
  assert.deepEqual(resumo, ['[diag] audio nativo: fim da captura 12 (servico), 100 s, atraso medio 41ms '
    + '(max 50ms), 0 cortes, 0 faltas (0ms), 0 pausas, alvo 50ms']);
});

// O servico que nao volta deixa a captura seguir no main (main.js), no mesmo no: a worklet diz por onde o PCM
// chega agora, e as linhas mostram isso em vez do caminho da partida.
test('captura do servico que seguiu no main: aviso e resumo dizem main', async () => {
  const f = nativeSetup();
  const nodes = [];
  const avisos = [];
  const infos = [];
  Object.assign(f.ctx, {
    AudioWorkletNode: class {
      constructor() { this.port = { onmessage: null, close() {} }; nodes.push(this); }
      connect() {}
      disconnect() {}
    },
    console: { ...console, warn: (l) => avisos.push(String(l)), info: (l) => infos.push(String(l)) },
  });
  f.ctx.window.golive.startProcessAudioCapture = async (pid) => ({ ok: true, captureId: pid, servico: true });
  await f.ctx.startShare('window:1', true, false);
  nodes[0].port.onmessage({ data: { droppedFrames: 240, underruns: 0, underrunFrames: 0, pausas: 0,
    backlogFrames: 3840, aceleradoFrames: 0, esticadoFrames: 0, quanta: 3750, backlogMedioFrames: 3840,
    backlogMaxFrames: 5760, alvoFrames: 3840, via: 'main', rotina: false } });
  assert.match(avisos.find((l) => l.startsWith('[diag] audio nativo')), /\(captura 12, main\)$/);
  f.ctx.stopNativeAudioFns.forEach((stop) => stop());
  const resumo = infos.find((l) => l.startsWith('[diag] audio nativo: fim'));
  assert.match(resumo, /^\[diag\] audio nativo: fim da captura 12 \(main\)/);
});
