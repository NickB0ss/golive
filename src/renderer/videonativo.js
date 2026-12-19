/*
 * Decodificador do video nativo em quem assiste (P2.5, D-07).
 *
 * Recebe do main os quadros ja remontados (H.264 Annex B, em ordem, um por vez) e decodifica na
 * placa com o VideoDecoder do WebCodecs (`prefer-hardware`). Cada VideoFrame vai para um
 * MediaStreamTrackGenerator: o resultado e uma MediaStreamTrack comum, que entra no `<video>` do
 * tile como a do WebRTC, entao tela cheia, rabisco e estatisticas nao mudam.
 *
 *   - O codec sai do SPS do keyframe (`avc1.PPCCLL`). Sem `description`, o Chromium le Annex B.
 *   - SPS diferente (troca de tamanho da janela, P1.5) reconfigura o decoder no keyframe.
 *   - Delta sem referencia (buraco no numero, decoder em erro, fila cheia) nao vai ao decoder: o
 *     estado volta a esperar keyframe e `aoPedirKeyframe(motivo)` avisa o main, que manda o
 *     PEDIR_KEYFRAME respeitando os 500 ms da 5.4.
 *   - Sem fila: com mais de `maxFila` quadros esperando no decoder, o delta novo e descartado (e
 *     pede keyframe) em vez de acumular atraso; quadro decodificado que o gerador ainda nao
 *     consumiu e fechado em vez de enfileirado. O limite so vale depois do primeiro quadro
 *     decodificado desde a ultima configuracao: o decoder de hardware leva uns 300 ms para subir,
 *     e cortar ai so trocava a espera por um keyframe pedido a toa (bancada do P2.5).
 *
 * Classes do navegador sao injetaveis: os testes rodam no node com imitacoes.
 */
(function (root) {
  'use strict';

  // Mesmos valores de MOTIVO_KEYFRAME em src/main/videonativo/constantes.js (secao 5.4 da spec).
  const MOTIVO = Object.freeze({ VENCIDO: 1, ERRO_DECODE: 2, SEM_REFERENCIA: 3, SEM_SPS_PPS: 4 });

  // Peso de cada quadro novo na media da latencia do decode (dez/2026, sincronia com o audio): a 60 fps, meio
  // segundo de quadros ja leva a media para perto do valor novo.
  const PESO_LATENCIA = 0.1;

  const hex2 = (n) => n.toString(16).padStart(2, '0');

  /** SPS (sem codigo de inicio, comecando no cabecalho da NAL) do primeiro tipo 7 de `dados`. */
  function acharSps(dados) {
    const d = dados instanceof Uint8Array ? dados : new Uint8Array(dados);
    let i = 0;
    let inicio = -1;
    while (i + 3 < d.length) {
      if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) {
        if (inicio >= 0) {
          let fim = i;
          while (fim > inicio && d[fim - 1] === 0) fim -= 1;
          return d.subarray(inicio, fim);
        }
        if ((d[i + 3] & 0x1f) === 7) inicio = i + 3;
        i += 3;
      } else {
        i += 1;
      }
    }
    return inicio >= 0 ? d.subarray(inicio) : null;
  }

  /** Codec do WebCodecs a partir do SPS: avc1 + profile_idc, flags de restricao e level_idc. */
  function codecDeSps(sps) {
    if (!sps || sps.length < 4) return null;
    return `avc1.${hex2(sps[1])}${hex2(sps[2])}${hex2(sps[3])}`;
  }

  const iguais = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);

  class DecodificadorNativo {
    /**
     * @param {{VideoDecoder?:Function, EncodedVideoChunk?:Function, criarGerador?:() => any,
     *   aoPedirKeyframe?:(motivo:number) => void, agora?:() => number, maxFila?:number}} [op]
     */
    constructor({
      VideoDecoder = root.VideoDecoder,
      EncodedVideoChunk = root.EncodedVideoChunk,
      criarGerador = () => new root.MediaStreamTrackGenerator({ kind: 'video' }),
      aoPedirKeyframe = () => {},
      agora = () => root.performance.now(),
      maxFila = 6, // 100 ms a 60 fps
    } = {}) {
      this.VideoDecoder = VideoDecoder;
      this.EncodedVideoChunk = EncodedVideoChunk;
      this.aoPedirKeyframe = aoPedirKeyframe;
      this.agora = agora;
      this.maxFila = maxFila;
      this.gerador = criarGerador();
      this.escritor = this.gerador.writable.getWriter();
      this.decoder = null;
      this.sps = null;
      this.codec = null;
      this.estado = 'esperando-keyframe';
      this.aquecido = false; // ja saiu quadro desde o ultimo configure
      this.ultimo = null;
      this.fechado = false;
      // Media movel (ms) do tempo entre a entrega e a saida do decoder; null antes do primeiro quadro que conta.
      this.latenciaMs = null;
      this.contadores = {
        recebidos: 0, decodificados: 0, entregues: 0, sem_referencia: 0, fila_cheia: 0, frames_descartados: 0,
        erros: 0, configuracoes: 0, pedidos_keyframe: 0, sem_sps: 0,
      };
    }

    /** A track para o `<video>` do tile. */
    get track() {
      return this.gerador;
    }

    /** @param {{quadro:number, keyframe:boolean, dados:ArrayBuffer|Uint8Array}} q */
    entregar({ quadro, keyframe, dados }) {
      if (this.fechado) return;
      this.contadores.recebidos += 1;
      if (keyframe) {
        const sps = acharSps(dados);
        if (!sps) {
          this.contadores.sem_sps += 1;
          this._perder(MOTIVO.SEM_SPS_PPS);
          return;
        }
        if (!this._configurar(sps)) return;
        this.estado = 'decodificando';
      } else {
        if (this.estado !== 'decodificando' || quadro !== this.ultimo + 1) {
          this.contadores.sem_referencia += 1;
          // Ja esperando keyframe: o pedido ja saiu (e o main repete a cada 500 ms).
          if (this.estado === 'decodificando') this._perder(MOTIVO.SEM_REFERENCIA);
          return;
        }
        if (this.aquecido && this.decoder.decodeQueueSize > this.maxFila) {
          this.contadores.fila_cheia += 1;
          this._perder(MOTIVO.SEM_REFERENCIA);
          return;
        }
      }
      this.ultimo = quadro;
      try {
        this.decoder.decode(new this.EncodedVideoChunk({
          type: keyframe ? 'key' : 'delta',
          timestamp: Math.round(this.agora() * 1000),
          data: dados,
        }));
      } catch {
        this._erro();
      }
    }

    /** Solta o decoder e encerra a track. */
    fechar() {
      if (this.fechado) return;
      this.fechado = true;
      try { if (this.decoder && this.decoder.state !== 'closed') this.decoder.close(); } catch { /* ja fechado */ }
      this.escritor.close().catch(() => {});
    }

    _configurar(sps) {
      const codec = codecDeSps(sps);
      const pronto = this.decoder && this.decoder.state === 'configured';
      if (pronto && codec === this.codec && iguais(sps, this.sps)) return true;
      if (!this.decoder || this.decoder.state === 'closed') {
        this.decoder = new this.VideoDecoder({
          output: (frame) => this._saida(frame),
          error: () => this._erro(),
        });
      }
      try {
        this.decoder.configure({ codec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true });
      } catch {
        this._erro();
        return false;
      }
      this.codec = codec;
      this.sps = Uint8Array.from(sps);
      this.contadores.configuracoes += 1;
      this.aquecido = false;
      return true;
    }

    _saida(frame) {
      this.contadores.decodificados += 1;
      // O timestamp do chunk e o instante da entrega (em us): a saida menos ele e o que o decode levou. O
      // primeiro quadro depois de configurar (o decoder de hardware subindo, ~300 ms) nao entra na media.
      const ms = this.agora() - Number(frame.timestamp) / 1000;
      if (this.aquecido && Number.isFinite(ms) && ms >= 0) {
        this.latenciaMs = this.latenciaMs === null ? ms : this.latenciaMs + (ms - this.latenciaMs) * PESO_LATENCIA;
      }
      this.aquecido = true;
      // Gerador atrasado (aba escondida, renderer ocupado): fecha em vez de enfileirar.
      if (this.fechado || this.escritor.desiredSize === null || this.escritor.desiredSize <= 0) {
        this.contadores.frames_descartados += 1;
        frame.close();
        return;
      }
      this.contadores.entregues += 1;
      this.escritor.write(frame).catch(() => {
        try { frame.close(); } catch { /* ja fechado */ }
      });
    }

    _erro() {
      this.contadores.erros += 1;
      this.sps = null; // forca configure no proximo keyframe
      this._perder(MOTIVO.ERRO_DECODE);
    }

    _perder(motivo) {
      this.estado = 'esperando-keyframe';
      this.contadores.pedidos_keyframe += 1;
      this.aoPedirKeyframe(motivo);
    }
  }

  const api = { DecodificadorNativo, acharSps, codecDeSps, MOTIVO };
  root.GoLive = root.GoLive || {};
  root.GoLive.videonativo = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : global);
