'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DecodificadorNativo, acharSps, codecDeSps, MOTIVO } = require('./videonativo');

// SPS High 4.0 (67 64 00 28 ...) e PPS, como o encoder da NVIDIA manda na frente do IDR.
const SPS = [0x67, 0x64, 0x00, 0x28, 0xac, 0x2b];
const SPS_720 = [0x67, 0x64, 0x00, 0x1f, 0xac, 0x2b];
const keyframe = (sps = SPS) => Uint8Array.from([0, 0, 0, 1, ...sps, 0, 0, 0, 1, 0x68, 0xee, 0, 0, 1, 0x65, 0x88]);
const delta = () => Uint8Array.from([0, 0, 0, 1, 0x41, 0x9a]);

function montar({ maxFila, desiredSize = 1, relogio } = {}) {
  const decoders = [];
  class FakeDecoder {
    constructor({ output, error }) {
      this.output = output;
      this.error = error;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
      this.configs = [];
      this.chunks = [];
      decoders.push(this);
    }
    configure(c) {
      this.configs.push(c);
      this.state = 'configured';
    }
    decode(chunk) {
      this.chunks.push(chunk);
    }
    close() {
      this.state = 'closed';
    }
    falhar() {
      this.state = 'closed';
      this.error(new Error('decode'));
    }
  }
  class FakeChunk {
    constructor(init) {
      Object.assign(this, init);
    }
  }
  const escritos = [];
  const escritor = { desiredSize, write: async (f) => { escritos.push(f); }, close: async () => {} };
  const pedidos = [];
  let agora = 0;
  const d = new DecodificadorNativo({
    VideoDecoder: FakeDecoder,
    EncodedVideoChunk: FakeChunk,
    criarGerador: () => ({ writable: { getWriter: () => escritor }, kind: 'video' }),
    aoPedirKeyframe: (m) => pedidos.push(m),
    agora: relogio || (() => (agora += 16.7)),
    maxFila,
  });
  return { d, decoders, escritos, escritor, pedidos };
}

test('acharSps e codecDeSps: codigo de 3 ou 4 bytes, zero do codigo seguinte fora do SPS', () => {
  const sps = acharSps(keyframe());
  assert.deepEqual([...sps], SPS);
  assert.equal(codecDeSps(sps), 'avc1.640028');
  assert.deepEqual([...acharSps(Uint8Array.from([0, 0, 1, 0x67, 0x42, 0xc0, 0x1e]))], [0x67, 0x42, 0xc0, 0x1e]);
  assert.equal(acharSps(delta()), null);
  assert.equal(codecDeSps(null), null);
});

test('delta antes do primeiro keyframe e descartado, sem decode e sem pedido', () => {
  const { d, decoders, pedidos } = montar();
  d.entregar({ quadro: 1, keyframe: false, dados: delta() });
  assert.equal(decoders.length, 0);
  assert.deepEqual(pedidos, []);
  assert.equal(d.contadores.sem_referencia, 1);
});

test('keyframe configura (codec do SPS, hardware, baixa latencia) e os deltas seguintes decodificam', () => {
  const { d, decoders } = montar();
  d.entregar({ quadro: 1, keyframe: true, dados: keyframe() });
  d.entregar({ quadro: 2, keyframe: false, dados: delta() });
  d.entregar({ quadro: 3, keyframe: false, dados: delta() });
  assert.equal(decoders.length, 1);
  assert.deepEqual(decoders[0].configs, [
    { codec: 'avc1.640028', hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true },
  ]);
  assert.deepEqual(decoders[0].chunks.map((c) => c.type), ['key', 'delta', 'delta']);
  assert.ok(decoders[0].chunks[1].timestamp > decoders[0].chunks[0].timestamp);
});

test('buraco no numero: para de decodificar, pede keyframe uma vez, volta no proximo keyframe', () => {
  const { d, decoders, pedidos } = montar();
  d.entregar({ quadro: 1, keyframe: true, dados: keyframe() });
  d.entregar({ quadro: 3, keyframe: false, dados: delta() });
  d.entregar({ quadro: 4, keyframe: false, dados: delta() });
  assert.deepEqual(pedidos, [MOTIVO.SEM_REFERENCIA]);
  assert.equal(decoders[0].chunks.length, 1);
  d.entregar({ quadro: 5, keyframe: true, dados: keyframe() });
  d.entregar({ quadro: 6, keyframe: false, dados: delta() });
  assert.equal(decoders[0].chunks.length, 3);
  assert.equal(decoders[0].configs.length, 1); // mesmo SPS: sem reconfigurar
});

test('keyframe sem SPS pede keyframe com o motivo 4', () => {
  const { d, decoders, pedidos } = montar();
  d.entregar({ quadro: 1, keyframe: true, dados: Uint8Array.from([0, 0, 0, 1, 0x65, 0x88]) });
  assert.deepEqual(pedidos, [MOTIVO.SEM_SPS_PPS]);
  assert.equal(decoders.length, 0);
});

test('SPS novo (troca de tamanho) reconfigura no keyframe', () => {
  const { d, decoders } = montar();
  d.entregar({ quadro: 1, keyframe: true, dados: keyframe() });
  d.entregar({ quadro: 2, keyframe: true, dados: keyframe(SPS_720) });
  assert.deepEqual(decoders[0].configs.map((c) => c.codec), ['avc1.640028', 'avc1.64001f']);
  assert.equal(d.contadores.configuracoes, 2);
});

test('erro do decoder: pede keyframe (motivo 2) e o proximo keyframe cria outro decoder', () => {
  const { d, decoders, pedidos } = montar();
  d.entregar({ quadro: 1, keyframe: true, dados: keyframe() });
  decoders[0].falhar();
  assert.deepEqual(pedidos, [MOTIVO.ERRO_DECODE]);
  d.entregar({ quadro: 2, keyframe: false, dados: delta() });
  assert.equal(decoders[0].chunks.length, 1);
  d.entregar({ quadro: 3, keyframe: true, dados: keyframe() });
  assert.equal(decoders.length, 2);
  assert.equal(decoders[1].chunks.length, 1);
});

test('fila cheia no decoder (depois de aquecido): delta novo nao entra, pede keyframe', () => {
  const { d, decoders, pedidos } = montar({ maxFila: 2 });
  d.entregar({ quadro: 1, keyframe: true, dados: keyframe() });
  decoders[0].output({ close() {} }); // primeiro quadro saiu: decoder aquecido
  decoders[0].decodeQueueSize = 3;
  d.entregar({ quadro: 2, keyframe: false, dados: delta() });
  assert.equal(decoders[0].chunks.length, 1);
  assert.equal(d.contadores.fila_cheia, 1);
  assert.deepEqual(pedidos, [MOTIVO.SEM_REFERENCIA]);
});

test('saida: vai para o gerador; com o gerador atrasado o quadro e fechado', () => {
  const { d, decoders, escritos, escritor } = montar();
  d.entregar({ quadro: 1, keyframe: true, dados: keyframe() });
  let fechados = 0;
  const frame = () => ({ close: () => { fechados += 1; } });
  decoders[0].output(frame());
  assert.equal(escritos.length, 1);
  escritor.desiredSize = 0;
  decoders[0].output(frame());
  assert.equal(escritos.length, 1);
  assert.equal(fechados, 1);
  assert.deepEqual([d.contadores.decodificados, d.contadores.entregues, d.contadores.frames_descartados], [2, 1, 1]);
});

// Dez/2026, sincronia com o audio: quanto o quadro leva da chegada a pagina ate sair do decoder (o timestamp do
// chunk e o instante da entrega), em media movel; o primeiro depois de configurar (o decoder subindo) nao conta.
test('latenciaMs: media do tempo entre a entrega e a saida do decoder, sem o quadro do decoder subindo', () => {
  let t = 1000;
  const { d, decoders } = montar({ relogio: () => t });
  const sai = (i) => decoders[0].output({ timestamp: decoders[0].chunks[i].timestamp, close() {} });
  assert.equal(d.latenciaMs, null);
  d.entregar({ quadro: 1, keyframe: true, dados: keyframe() });
  t += 300; // o decoder de hardware subindo
  sai(0);
  assert.equal(d.latenciaMs, null);
  d.entregar({ quadro: 2, keyframe: false, dados: delta() });
  t += 20;
  sai(1);
  assert.equal(d.latenciaMs, 20);
  d.entregar({ quadro: 3, keyframe: false, dados: delta() });
  t += 30;
  sai(2);
  assert.equal(Math.round(d.latenciaMs * 10) / 10, 21, 'media movel: 20 + (30 - 20) / 10');
  // Quadro sem timestamp (imitacao, ou saida estranha) nao entra na media.
  decoders[0].output({ close() {} });
  assert.equal(Math.round(d.latenciaMs * 10) / 10, 21);
});

test('fechar: solta o decoder e ignora o que chegar depois', () => {
  const { d, decoders } = montar();
  d.entregar({ quadro: 1, keyframe: true, dados: keyframe() });
  d.fechar();
  assert.equal(decoders[0].state, 'closed');
  d.entregar({ quadro: 2, keyframe: false, dados: delta() });
  assert.equal(d.contadores.recebidos, 1);
});

test('fila cheia antes do primeiro quadro decodificado (decoder subindo) nao descarta', () => {
  const { d, decoders, pedidos } = montar({ maxFila: 2 });
  d.entregar({ quadro: 1, keyframe: true, dados: keyframe() });
  decoders[0].decodeQueueSize = 10;
  d.entregar({ quadro: 2, keyframe: false, dados: delta() });
  assert.equal(decoders[0].chunks.length, 2);
  assert.deepEqual(pedidos, []);
  // Reconfigurar (SPS novo) volta a esperar o primeiro quadro.
  decoders[0].output({ close() {} });
  d.entregar({ quadro: 3, keyframe: true, dados: keyframe(SPS_720) });
  d.entregar({ quadro: 4, keyframe: false, dados: delta() });
  assert.equal(d.contadores.fila_cheia, 0);
});
