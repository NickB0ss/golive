'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readReceiverReport, lossPercent, jitterBufferMs, readAudioReport, audioWindow } = require('./rxstats');

// RTCStatsReport e um Map-like com forEach -- um Array serve de duble.
const REPORT = [
  { type: 'inbound-rtp', kind: 'video', framesPerSecond: 58, frameWidth: 1920, frameHeight: 1080,
    packetsReceived: 10000, packetsLost: 25, freezeCount: 2, framesDecoded: 3400, bytesReceived: 8000, framesReceived: 3450,
    jitterBufferDelay: 6.4, jitterBufferEmittedCount: 3400, decoderImplementation: 'ExternalDecoder' },
  { type: 'inbound-rtp', kind: 'audio', packetsReceived: 5000, packetsLost: 1 },
  { type: 'codec', mimeType: 'video/H264' },
  { type: 'outbound-rtp', kind: 'video', framesPerSecond: 12 },
];

test('le so o inbound-rtp de video', () => {
  const s = readReceiverReport(REPORT);
  assert.equal(s.fps, 58);
  assert.equal(s.width, 1920);
  assert.equal(s.framesDecoded, 3400);
  assert.equal(s.bytesReceived, 8000);
  assert.equal(s.framesReceived, 3450);
  assert.equal(s.decoder, 'ExternalDecoder');
  assert.equal(s.codec, 'H264');
});

test('nao confunde audio nem outbound com o video recebido', () => {
  const s = readReceiverReport(REPORT);
  assert.equal(s.packetsReceived, 10000, 'o audio nao pode somar aqui');
});

test('perda em porcentagem do total oferecido', () => {
  const s = readReceiverReport(REPORT);
  // 25 perdidos de 10025 oferecidos
  assert.ok(Math.abs(lossPercent(s) - 0.2494) < 0.001);
});

test('perda e null quando nada chegou -- zero por cento seria mentira', () => {
  assert.equal(lossPercent(readReceiverReport([])), null);
});

test('lossPercent: packetsLost negativo (reordem/duplicata) nao vira porcentagem negativa', () => {
  assert.equal(lossPercent({ packetsReceived: 100, packetsLost: -5 }), 0);
});

test('buffer de jitter usa delta recente e nao media desde o inicio', () => {
  const prev = { jitterBufferDelay: 20, jitterBufferEmittedCount: 1000 };
  const cur = { jitterBufferDelay: 21, jitterBufferEmittedCount: 1010 };
  assert.equal(jitterBufferMs(cur, prev), 100);
  assert.equal(jitterBufferMs(cur), null);
  assert.equal(jitterBufferMs({ jitterBufferDelay: 0, jitterBufferEmittedCount: 1 }, prev), null);
  assert.equal(jitterBufferMs({ jitterBufferDelay: 20, jitterBufferEmittedCount: 1010 }, prev), 0);
});

test('buffer e null sem quadro emitido, nao zero', () => {
  assert.equal(jitterBufferMs(readReceiverReport([])), null);
});

test('relatorio vazio nao lanca', () => {
  const s = readReceiverReport([]);
  assert.equal(s.fps, null);
  assert.equal(s.freezeCount, null);
});

test('RX segue codecId e preserva ausencia em vez de escolher RTX', () => {
  const s = readReceiverReport([
    { id: 'in', type: 'inbound-rtp', kind: 'video', codecId: 'h', framesDecoded: 0 },
    { id: 'h', type: 'codec', mimeType: 'video/H264' },
    { id: 'r', type: 'codec', mimeType: 'video/rtx' },
  ]);
  assert.equal(s.codec, 'H264');
  assert.equal(s.framesDecoded, 0);
  assert.equal(s.packetsLost, null);
  assert.equal(lossPercent({ packetsReceived: 100, packetsLost: null }), null);
});

test('tracker RX troca PC e kind sem herdar delta ou relogio', () => {
  const tracker = require('./rxstats').createTracker();
  const pc = {}, pc2 = {};
  const prev = { framesDecoded: 10, packetsReceived: 100, packetsLost: 0, freezeCount: 0,
    jitterBufferDelay: 1, jitterBufferEmittedCount: 10 };
  const cur = { ...prev, framesDecoded: 20, freezeCount: 1, jitterBufferDelay: 2, jitterBufferEmittedCount: 20 };
  assert.equal(tracker.measure('p:screen@a', pc, prev, 1000).bufferMs, null);
  assert.equal(tracker.measure('p:screen@b', pc, cur, 1500).health, null);
  assert.equal(tracker.measure('p:screen@a', pc, cur, 3000).health.freezeRate, 30);
  assert.equal(tracker.measure('p:screen@a', pc2, cur, 4000).bufferMs, null);
});

// ---------- receiveHealth ----------
const { receiveHealth } = require('./rxstats');

const RX = (over = {}) => ({
  framesDecoded: 0, packetsReceived: 0, packetsLost: 0, freezeCount: 0, decoder: '', ...over,
});

test('receiveHealth: sem prev devolve null -- uma amostra nao e uma taxa', () => {
  assert.equal(receiveHealth(RX({ framesDecoded: 100 }), null, 1000), null);
});

test('receiveHealth: nenhum quadro decodificado na janela devolve null', () => {
  const s = RX({ framesDecoded: 100 });
  assert.equal(receiveHealth(s, s, 1000), null);
});

test('receiveHealth: dtMs invalido devolve null', () => {
  const prev = RX({ framesDecoded: 100 });
  const cur = RX({ framesDecoded: 130 });
  assert.equal(receiveHealth(cur, prev, 0), null);
  assert.equal(receiveHealth(cur, prev, -5), null);
});

test('receiveHealth: travadas viram taxa por minuto', () => {
  const prev = RX({ framesDecoded: 100, freezeCount: 2 });
  const cur = RX({ framesDecoded: 130, freezeCount: 5 });
  // 3 travadas em 1s = 180/min
  assert.equal(receiveHealth(cur, prev, 1000).freezeRate, 180);
});

test('receiveHealth: perda e da JANELA, nao acumulada', () => {
  const prev = RX({ framesDecoded: 100, packetsReceived: 9000, packetsLost: 1000 });
  const cur = RX({ framesDecoded: 130, packetsReceived: 9990, packetsLost: 1010 });
  // janela: 10 perdidos de 1000 oferecidos = 1%
  assert.ok(Math.abs(receiveHealth(cur, prev, 1000).lossPct - 1) < 1e-9);
});

test('receiveHealth: contadores que andam pra tras nao viram numero negativo', () => {
  const prev = RX({ framesDecoded: 100, packetsLost: 50, freezeCount: 5 });
  const cur = RX({ framesDecoded: 130, packetsLost: 40, freezeCount: 3 });
  const h = receiveHealth(cur, prev, 1000);
  assert.ok(h.lossPct >= 0);
  assert.ok(h.freezeRate >= 0);
});

test('receiveHealth: decoder em software sinalizado', () => {
  const prev = RX({ framesDecoded: 100 });
  assert.equal(receiveHealth(RX({ framesDecoded: 130, decoder: 'FFmpegVideoDecoder' }), prev, 1000).softwareDecoder, true);
  assert.equal(receiveHealth(RX({ framesDecoded: 130, decoder: 'libvpx' }), prev, 1000).softwareDecoder, true);
  assert.equal(receiveHealth(RX({ framesDecoded: 130, decoder: 'DXVAVideoDecoder' }), prev, 1000).softwareDecoder, false);
  assert.equal(receiveHealth(RX({ framesDecoded: 130, decoder: '' }), prev, 1000).softwareDecoder, false);
});

// ---------- Audio recebido (logs de 12/2026) ----------
//
// "O som para e volta" so se localiza com o que o receptor ve do audio: RTP parado (transporte),
// amostras inventadas pelo NetEq (concealment: o pacote nao chegou a tempo) ou silencio inventado.

test('le so o inbound-rtp de audio', () => {
  const a = readAudioReport([
    { type: 'inbound-rtp', kind: 'video', id: 'v', packetsReceived: 9, totalSamplesReceived: 1 },
    { type: 'inbound-rtp', kind: 'audio', id: 'A1', packetsReceived: 500, packetsLost: 2, bytesReceived: 40000,
      totalSamplesReceived: 480000, concealedSamples: 4800, silentConcealedSamples: 960, concealmentEvents: 3 },
    { type: 'outbound-rtp', kind: 'audio', id: 'o', packetsSent: 7 },
  ]);
  assert.equal(a.rtpIds, 'A1');
  assert.equal(a.packetsReceived, 500);
  assert.equal(a.concealedSamples, 4800);
  assert.equal(a.concealmentEvents, 3);
});

test('janela de audio: porcentagem inventada, silencio, buracos e RTP parado', () => {
  const antes = { rtpIds: 'A1', packetsReceived: 500, totalSamplesReceived: 480000, concealedSamples: 4800,
    silentConcealedSamples: 960, concealmentEvents: 3 };
  const bom = { ...antes, packetsReceived: 600, totalSamplesReceived: 576000 };
  // Sem os campos do buffer (cliente antigo): bufferMs, alvoMs e saidaMs ficam null.
  const semBuffer = { bufferMs: null, alvoMs: null, saidaMs: null };
  assert.deepEqual(audioWindow(bom, antes), { concealedPct: 0, silentPct: 0, eventos: 0, rtpParado: false,
    ...semBuffer });
  const parado = { ...antes, totalSamplesReceived: 576000, concealedSamples: 4800 + 96000,
    silentConcealedSamples: 960 + 48000, concealmentEvents: 4 };
  assert.deepEqual(audioWindow(parado, antes), { concealedPct: 100, silentPct: 50, eventos: 1, rtpParado: true,
    ...semBuffer });
});

test('janela de audio: espera media no buffer do NetEq e o alvo dele, por amostra emitida', () => {
  const antes = { rtpIds: 'A1', packetsReceived: 500, totalSamplesReceived: 480000, concealedSamples: 0,
    silentConcealedSamples: 0, concealmentEvents: 0, jitterBufferDelay: 20000, jitterBufferEmittedCount: 400000,
    jitterBufferTargetDelay: 18000 };
  // 96000 amostras emitidas que esperaram 0,12 s cada (alvo 0,1 s).
  const agora = { ...antes, packetsReceived: 600, totalSamplesReceived: 576000, jitterBufferDelay: 20000 + 11520,
    jitterBufferEmittedCount: 496000, jitterBufferTargetDelay: 18000 + 9600 };
  const j = audioWindow(agora, antes);
  assert.equal(Math.round(j.bufferMs), 120);
  assert.equal(Math.round(j.alvoMs), 100);
  // Nada emitido na janela (RTP parado e playout parado): sem medida, nao zero.
  const parado = { ...antes, totalSamplesReceived: 576000, concealedSamples: 96000 };
  assert.equal(audioWindow(parado, antes).bufferMs, null);
});

// Dez/2026, sincronia do video nativo: o som tambem espera da saida do NetEq ate a placa de som (media-playout,
// apontado pelo playoutId do inbound-rtp), e isso soma ao buffer no atraso do audio.
test('janela de audio: espera media na saida (media-playout), por amostra tocada', () => {
  const base = { type: 'inbound-rtp', kind: 'audio', id: 'A1', playoutId: 'P', packetsReceived: 500,
    totalSamplesReceived: 480000, concealedSamples: 0, silentConcealedSamples: 0, concealmentEvents: 0 };
  const saida = (atrasoS, tocadas) => ({ type: 'media-playout', id: 'P', kind: 'audio', totalPlayoutDelay: atrasoS,
    totalSamplesCount: tocadas });
  const antes = readAudioReport([base, saida(1000, 50000), { ...saida(9, 9), id: 'Q' }]);
  assert.equal(antes.totalPlayoutDelay, 1000, 'so o media-playout do playoutId');
  assert.equal(antes.playoutIds, 'P');
  // 96000 amostras tocadas que esperaram 0,03 s cada na saida.
  const agora = readAudioReport([{ ...base, packetsReceived: 600, totalSamplesReceived: 576000 },
    saida(1000 + 2880, 146000)]);
  assert.equal(Math.round(audioWindow(agora, antes).saidaMs), 30);
  // Outra saida (troca de placa de som): os contadores sao outros, sem medida.
  const outra = readAudioReport([{ ...base, playoutId: 'Q' }, { ...saida(5000, 200000), id: 'Q' }]);
  assert.equal(audioWindow(outra, antes).saidaMs, null);
  // Sem media-playout no relatorio (Chromium antigo): so ele fica de fora.
  const sem = readAudioReport([{ ...base, playoutId: undefined, packetsReceived: 600 }]);
  assert.equal(sem.totalPlayoutDelay, null);
  assert.equal(audioWindow(sem, readAudioReport([{ ...base, playoutId: undefined }])).saidaMs, null);
});

test('janela de audio: sem anterior, outra conexao ou campo ausente nao vira diagnostico', () => {
  const a = { rtpIds: 'A1', packetsReceived: 1, totalSamplesReceived: 10, concealedSamples: 0 };
  assert.equal(audioWindow(a, null), null);
  assert.equal(audioWindow(a, { ...a, rtpIds: 'A2' }), null);
  assert.equal(audioWindow({ ...a, concealedSamples: null }, a), null);
  assert.equal(audioWindow({ rtpIds: '' }, { rtpIds: '' }), null, 'sem audio nessa conexao');
});
