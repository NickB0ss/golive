/*
 * A porta UDP de recepcao do video nativo no main (P2.5).
 * Contrato: docs/superpowers/specs/2026-11-25-protocolo-video-nativo.md, secoes 5.3-5.8 e 9.1-9.2.
 *
 * Junta o socket (`dgram`) ao `ReceptorVideo` (remontar.js) e responde no sentido de volta:
 *   - OLA de volta a cada OLA recebido (no maximo 10 por segundo por sessao, 5.6);
 *   - NACK e PEDIR_KEYFRAME que o Remontador pede (5.3, 5.4);
 *   - RELATORIO a cada INTERVALO_RELATORIO_MS (5.5, medido por `MedidorRelatorio` de taxa.js);
 *   - silencio de SILENCIO_MAX_MS: TCHAU motivo 5 e fim da sessao (5.8);
 *   - nenhum quadro em SILENCIO_MAX_MS desde a abertura, fora o tempo em pausa (o OLA diz), mesmo com
 *     OLA chegando: TCHAU motivo 2 e fim "falha" (P2.7, D-09). Depois do primeiro quadro, a falta de
 *     quadro nao conta: o WGC nao entrega quadro com a tela parada;
 *   - TCHAU recebido: fim da sessao (5.7);
 *   - a cada DIAG_MS, uma linha `[diag] nativo-recepcao` por sessao com o que chegou no intervalo (P4.4).
 * Tudo sai deste mesmo socket, para o endereco do ultimo pacote de ida que avancou a janela de
 * replay (9.2). Os quadros inteiros vao para `aoQuadro(sessao, {quadro, keyframe, dados})`; quem
 * usa (main.js no P2.6, a bancada no P2.5) repassa ao renderer.
 *
 * Abre na primeira porta livre de 9020-9030 (9.1), `udp6` com `ipv6Only: false` e, se o sistema
 * nao tiver IPv6, `udp4`. Relogio, socket e timer sao injetaveis: os testes rodam sem rede.
 * Puro Node, sem Electron.
 */

'use strict';

const dgram = require('node:dgram');
const C = require('./constantes');
const { montarDatagrama, payloadNack, payloadPedirKeyframe, payloadRelatorio, payloadOla,
  payloadTchau } = require('./pacote');
const { ReceptorVideo } = require('./remontar');
const { MedidorRelatorio } = require('./taxa');

const { TIPO, FLAG, MOTIVO_TCHAU, MOTIVO_FIM_TEXTO } = C;

const PORTAS_PADRAO = Array.from({ length: 11 }, (_, i) => 9020 + i);
const OLAS_POR_S = 10;
const TCHAU_REPETICOES = 3;
const TCHAU_INTERVALO_MS = 20;
const BUFFER_RECEPCAO = 4 * 1024 * 1024; // ~30 keyframes 1080p de folga
const DIAG_MS = 10000; // mesmo passo do `[diag] nativo-envio` de quem transmite (gerente.js)
// Contadores do Remontador que vao para a linha [diag], como delta do intervalo: nome na linha -> contador.
const CAMPOS_DIAG = [['vencidos', 'quadros_vencidos'], ['descartados', 'quadros_descartados'], ['nacks', 'nacks'],
  ['fec', 'recuperados_fec'], ['fec_tardio', 'fec_tardio'], ['atrasados', 'atrasados']];

const us32 = (ms) => Math.floor(ms * 1000) >>> 0;

/** "ip:porta" -> {host, porta}; o ip pode ser IPv6 (com ':'). */
function separarEndereco(endereco) {
  const i = endereco.lastIndexOf(':');
  return { host: endereco.slice(0, i), porta: Number(endereco.slice(i + 1)) };
}

function socketPadrao(tipo) {
  return dgram.createSocket({ type: tipo, ipv6Only: tipo === 'udp6' ? false : undefined });
}

class PortaVideo {
  /**
   * @param {{criarSocket?:(tipo:'udp6'|'udp4') => import('node:dgram').Socket,
   *   agora?:() => number, agendar?:(fn:Function, ms:number) => any, desagendar?:(t:any) => void,
   *   esperar?:(fn:Function, ms:number) => any, log?:(l:string) => void,
   *   aoQuadro?:(sessao:number, q:{quadro:number, keyframe:boolean, dados:Buffer}) => void,
   *   aoFim?:(sessao:number, motivo:string) => void}} [op]
   */
  constructor({ criarSocket = socketPadrao, agora = () => performance.now(), agendar = setInterval,
    desagendar = clearInterval, esperar = setTimeout, log = () => {}, aoQuadro = () => {},
    aoFim = () => {} } = {}) {
    this.criarSocket = criarSocket;
    this.agora = agora;
    this.agendar = agendar;
    this.desagendar = desagendar;
    this.esperar = esperar;
    this.log = log;
    this.aoQuadro = aoQuadro;
    this.aoFim = aoFim;
    this.socket = null;
    this.porta = null;
    this._timer = null;
    this._estado = new Map(); // sessao -> {chave, seq, medidor, olas[], relatorioEm, teveQuadro, semQuadroDesde}
    this.receptor = new ReceptorVideo({
      agora,
      log,
      aoQuadro: (sessao, q) => {
        const e = this._estado.get(sessao);
        if (e) e.teveQuadro = true;
        this.aoQuadro(sessao, q);
      },
      aoNack: (sessao, entradas) => this._mandar(sessao, TIPO.NACK, payloadNack(entradas)),
      aoPedirKeyframe: (sessao, p) => {
        const e = this._estado.get(sessao);
        if (e) e.diag.keyframes += 1;
        this._mandar(sessao, TIPO.PEDIR_KEYFRAME, payloadPedirKeyframe(p));
      },
      aoOla: (sessao, ola) => this._responderOla(sessao, ola),
      aoFim: (sessao, motivo) => this._terminar(sessao, MOTIVO_FIM_TEXTO[motivo] || 'fim', false),
    });
  }

  /**
   * Abre o socket na primeira porta livre. Devolve a porta.
   * @param {{portas?:number[], host?:string}} [op] host: so para teste (ex: '127.0.0.1')
   */
  async abrir({ portas = PORTAS_PADRAO, host } = {}) {
    if (this.socket) return this.porta;
    let ultimoErro = null;
    for (const tipo of host && !host.includes(':') ? ['udp4'] : ['udp6', 'udp4']) {
      for (const porta of portas) {
        const s = this.criarSocket(tipo);
        try {
          await new Promise((resolve, reject) => {
            s.once('error', reject);
            s.bind(porta, host, () => {
              s.off('error', reject);
              resolve();
            });
          });
        } catch (e) {
          ultimoErro = e;
          try { s.close(); } catch { /* ja fechado */ }
          // Sem IPv6 no sistema: tenta a familia seguinte; porta ocupada: a porta seguinte.
          if (e && (e.code === 'EAFNOSUPPORT' || e.code === 'EPROTONOSUPPORT')) break;
          continue;
        }
        this.socket = s;
        this.porta = s.address().port; // porta 0 (teste): a efemera que o sistema deu
        // Um keyframe 1080p chega em rajada (~100+ datagramas, mesmo espalhado em ~2 ms pelo exe), e
        // o buffer padrao do Windows (~64 KB) transbordava: a bancada do P2.5 via ~100 NACKs por
        // keyframe ate no 127.0.0.1. O sistema pode dar menos que o pedido; segue com o que der.
        try { s.setRecvBufferSize(BUFFER_RECEPCAO); } catch { /* fica o padrao */ }
        s.on('message', (buf, rinfo) => this._chegou(buf, rinfo));
        s.on('error', (e) => this.log(`[videonativo] socket: ${e.message}`));
        this._timer = this.agendar(() => this.tick(), C.ESPERA_NACK_MS);
        this.log(`[videonativo] porta UDP ${this.porta} (${tipo})`);
        return this.porta;
      }
    }
    throw ultimoErro || new Error('nenhuma porta UDP livre');
  }

  /**
   * Sessao de ida aceita na sinalizacao (9.3). Mesmo contrato de `ReceptorVideo.abrirSessao`.
   * @param {{sessao:number, chave:Buffer, fecN?:number, origem:string, kind?:string}} op
   */
  abrirSessao(op) {
    const r = this.receptor.abrirSessao(op);
    if (!r.aceita) return r;
    if (r.substituida !== null) this._terminar(r.substituida, 'substituida', true);
    this._estado.set(op.sessao, {
      chave: Buffer.from(op.chave),
      seq: 0,
      medidor: new MedidorRelatorio({ agora: this.agora }),
      olas: [],
      relatorioEm: this.agora(),
      teveQuadro: false,
      semQuadroDesde: this.agora(), // reinicia enquanto pausado
      diag: { em: this.agora(), bytes: 0, keyframes: 0, anterior: {} },
    });
    return r;
  }

  /** Fim pedido por este lado (saiu da sala, trocou de fonte...): TCHAU 3 vezes e apaga. */
  fecharSessao(sessao, motivo = 'fim') {
    return this._terminar(sessao, motivo, true);
  }

  /** O decoder do renderer perdeu a referencia (P2.5): motivo de MOTIVO_KEYFRAME. */
  pedirKeyframe(sessao, motivo) {
    const s = this.receptor.sessao(sessao);
    if (s) s.remontador.pedirKeyframe(motivo);
  }

  /** Vencimentos, NACK e FEC (a cada 5 ms), RELATORIO, silencio e sessao sem quadro. */
  tick() {
    this.receptor.tick();
    const agora = this.agora();
    for (const [sessao, e] of [...this._estado]) {
      const s = this.receptor.sessao(sessao);
      if (!s) continue;
      // Antes do primeiro pacote o exe de quem transmite ainda pode estar subindo (PRIMEIRO_QUADRO_MAX_MS).
      if (agora - s.ultimoEm >= (s.endereco ? C.SILENCIO_MAX_MS : C.PRIMEIRO_QUADRO_MAX_MS)) {
        this._terminar(sessao, 'silencio', true);
        continue;
      }
      if (!e.teveQuadro) {
        if (s.estado === 1) {
          e.semQuadroDesde = agora;
        } else if (agora - e.semQuadroDesde >= C.PRIMEIRO_QUADRO_MAX_MS) {
          this.log(`[videonativo] sessao ${sessao}: nenhum quadro em ${C.PRIMEIRO_QUADRO_MAX_MS} ms`);
          this._terminar(sessao, 'falha', true);
          continue;
        }
      }
      if (agora - e.diag.em >= DIAG_MS) this._diag(sessao, s, e, agora);
      if (s.endereco && agora - e.relatorioEm >= C.INTERVALO_RELATORIO_MS) {
        e.relatorioEm = agora;
        const r = e.medidor.gerar(s.remontador.contadores);
        this._mandar(sessao, TIPO.RELATORIO, payloadRelatorio(r));
      }
    }
  }

  /** Fecha todas as sessoes (TCHAU motivo 1) e o socket. */
  fechar() {
    for (const sessao of [...this._estado.keys()]) this._terminar(sessao, 'fim', true);
    if (this._timer !== null) this.desagendar(this._timer);
    this._timer = null;
    const s = this.socket;
    this.socket = null;
    // Da tempo aos TCHAU repetidos antes de soltar o socket.
    if (s) this.esperar(() => { try { s.close(); } catch { /* ja fechado */ } }, TCHAU_REPETICOES * TCHAU_INTERVALO_MS);
  }

  _chegou(buf, rinfo) {
    const endereco = `${rinfo.address}:${rinfo.port}`;
    const r = this.receptor.receber(buf, endereco);
    if (!r.ok) return;
    const e = this._estado.get(r.sessao);
    if (e && this.receptor.sessao(r.sessao)) {
      e.medidor.aoPacote({ seq: r.pacote.seq, tempo: r.pacote.tempo, bytes: buf.length });
      e.diag.bytes += buf.length;
    }
  }

  /** P4.4: o que chegou desta sessao desde a ultima linha (quadros inteiros, kbps e os descartes). */
  _diag(sessao, s, e, agora) {
    const c = s.remontador.contadores;
    const d = e.diag;
    const delta = (k) => (c[k] || 0) - (d.anterior[k] || 0);
    const kbps = Math.round((d.bytes * 8) / Math.max(1, agora - d.em));
    const campos = CAMPOS_DIAG.map(([nome, k]) => `${nome}=${delta(k)}`).join(' ');
    this.log(`[diag] nativo-recepcao: sessao=${sessao} de=${s.origem} quadros=${delta('quadros_completos')} `
      + `kbps=${kbps} ${campos} keyframes_pedidos=${d.keyframes}${s.estado === 1 ? ' pausado' : ''}`);
    e.diag = { em: agora, bytes: 0, keyframes: 0, anterior: { ...c } };
  }

  _responderOla(sessao, ola) {
    const e = this._estado.get(sessao);
    if (!e) return;
    const agora = this.agora();
    e.olas = e.olas.filter((t) => agora - t < 1000);
    if (e.olas.length >= OLAS_POR_S) return;
    e.olas.push(agora);
    this._mandar(sessao, TIPO.OLA, payloadOla({ estado: 0, ecoTempo: ola.tempo, ecoEsperaUs: 0 }));
  }

  /** Datagrama de volta para o endereco da sessao (9.2). false se ainda nao ha para onde mandar. */
  _mandar(sessao, tipo, payload) {
    const e = this._estado.get(sessao);
    const s = this.receptor.sessao(sessao);
    const endereco = s && s.endereco;
    if (!e || !endereco || !this.socket) return false;
    e.seq += 1;
    const buf = montarDatagrama({ tipo, sessao, seq: e.seq, tempo: us32(this.agora()), flags: FLAG.VOLTA, payload },
      e.chave);
    const { host, porta } = separarEndereco(endereco);
    this.socket.send(buf, porta, host);
    return true;
  }

  _terminar(sessao, motivo, mandarTchau) {
    const e = this._estado.get(sessao);
    if (!e) return false;
    const s = this.receptor.sessao(sessao);
    const endereco = s && s.endereco;
    const sock = this.socket;
    if (mandarTchau && endereco && sock) {
      const codigo = MOTIVO_TCHAU[motivo.toUpperCase()] || MOTIVO_TCHAU.FIM;
      const { host, porta } = separarEndereco(endereco);
      // 5.7: 3 vezes, 20 ms entre elas. Os datagramas saem montados agora (cada um com sequencia
      // propria), e a chave pode ser apagada ja; `fechar()` espera esse tempo antes de soltar o socket.
      for (let i = 0; i < TCHAU_REPETICOES; i++) {
        e.seq += 1;
        const buf = montarDatagrama({ tipo: TIPO.TCHAU, sessao, seq: e.seq, tempo: us32(this.agora()),
          flags: FLAG.VOLTA, payload: payloadTchau({ motivo: codigo }) }, e.chave);
        const enviar = () => { try { sock.send(buf, porta, host); } catch { /* socket ja fechado */ } };
        if (i === 0) enviar();
        else this.esperar(enviar, i * TCHAU_INTERVALO_MS);
      }
    }
    this.receptor.fecharSessao(sessao);
    e.chave.fill(0);
    this._estado.delete(sessao);
    this.aoFim(sessao, motivo);
    return true;
  }
}

module.exports = { PortaVideo, separarEndereco, PORTAS_PADRAO };
