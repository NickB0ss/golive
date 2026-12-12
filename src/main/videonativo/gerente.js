/*
 * O video nativo dentro do app (P2.6): o que o main faz pelos dois lados de uma sala.
 * Contrato: docs/superpowers/specs/2026-11-25-protocolo-video-nativo.md, secao 9 (sinalizacao,
 * porta, endereco) e o plano P2.6.
 *
 *   Quem transmite:
 *     - `iniciarEnvio`: sobe o golive-media.exe na fonte escolhida (origem.js casa a fonte do app
 *       com --janela/--monitor), le as linhas do stdout (metricas e eventos);
 *     - `novaSessaoEnvio(peerId)`: sessao e chave novas para um espectador; o renderer manda a
 *       `nativo-oferta` pela sinalizacao;
 *     - `respostaEnvio`: o espectador aceitou -> comando `sessao` ao exe com `endereco:porta`;
 *     - RELATORIO de cada sessao (evento do exe) -> ControleTaxa (taxa.js); o encoder e um so, entao
 *       o alvo e o menor entre as sessoes, mandado ao exe com `{"cmd":"kbps"}`;
 *     - fim de sessao no exe (silencio, TCHAU) -> evento ao renderer, que manda `nativo-fim`.
 *   Quem assiste:
 *     - `aceitarOferta`: abre a porta UDP da sala (porta.js) e a regra do firewall, abre a sessao e
 *       devolve a porta para a `nativo-resposta`;
 *     - cada quadro remontado vai ao renderer por `entregarQuadro` (MessagePort, main.js);
 *     - fim da sessao (TCHAU, silencio) -> evento ao renderer.
 *
 * Tudo injetavel (spawn, porta, firewall, monitores): os testes rodam sem exe e sem rede.
 * Puro Node, sem Electron.
 */

'use strict';

const crypto = require('node:crypto');
const readline = require('node:readline');
const C = require('./constantes');
const { argsDaOrigem, lerMonitores } = require('./origem');
const { ControleTaxa } = require('./taxa');

const { MOTIVO_TCHAU, MOTIVO_FIM_TEXTO } = C;

const ESPERA_PARAR_MS = 2000; // o exe drena o encoder e manda TCHAU; depois disso, kill
const FECHAR_PORTA_OCIOSA_MS = 10000;
const DIAG_A_CADA_S = 10;
// O exe manda uma metrica por segundo. Mais velha que isto, o kbps dela nao diz o que o encoder produz
// agora (exe travado ou trocado): a taxa volta a julgar so pelo que chega (revisao do Codex, 12/2026).
const METRICA_VALIDA_MS = 3000;

/** "ip:porta" para o exe; IPv6 vai entre colchetes. */
function destinoDe(endereco, porta) {
  return endereco.includes(':') ? `[${endereco}]:${porta}` : `${endereco}:${porta}`;
}

class GerenteNativo {
  /**
   * @param {{exePath:string, spawn:Function, criarPorta:(op:object) => object,
   *   garantirFirewall?:(porta:number) => Promise<any>, retanguloDaFonte?:(sourceId:string) => object|null,
   *   listarMonitores?:() => Promise<string>, aoEvento?:(e:object) => void,
   *   entregarQuadro?:(q:object) => void, log?:(l:string) => void, esperar?:Function, cancelar?:Function}} op
   */
  constructor({ exePath, spawn, criarPorta, garantirFirewall = async () => {}, retanguloDaFonte = () => null,
    listarMonitores = async () => '', aoEvento = () => {}, entregarQuadro = () => {}, log = () => {},
    esperar = setTimeout, cancelar = clearTimeout, agora = Date.now }) {
    Object.assign(this, { exePath, spawn, criarPorta, garantirFirewall, retanguloDaFonte, listarMonitores, aoEvento,
      entregarQuadro, log, esperar, cancelar, agora });
    this.exe = null;
    this.parando = false;
    this.envio = new Map(); // sessao -> {peerId, chave, taxa}
    this.kbpsTeto = 6000;
    this.kbpsAtual = 6000;
    this.ultimaMetrica = null;
    this.ultimaMetricaEm = -Infinity;
    this.porta = null;
    this.abrindoPorta = null;
    this.recepcao = new Map(); // sessao -> {origem}
    this._fecharPortaTimer = null;
    this._firewallOk = false;
  }

  // ------------------------------------------------------------------ envio

  get transmitindo() {
    return this.exe !== null;
  }

  /**
   * @param {{sourceId:string, fps?:number, kbps?:number, altura?:number}} op
   * @returns {Promise<{ok:true} | {ok:false, erro:string}>}
   */
  async iniciarEnvio({ sourceId, fps = 60, kbps = 6000, altura = 0 }) {
    if (this.exe) await this.pararEnvio();
    let monitores = [];
    if (typeof sourceId === 'string' && sourceId.startsWith('screen:')) {
      monitores = lerMonitores(await this.listarMonitores());
    }
    const origem = argsDaOrigem(sourceId, { retangulo: this.retanguloDaFonte(sourceId), monitores });
    if (!origem) return { ok: false, erro: 'origem' };
    const args = [...origem, '--fps', String(fps), '--kbps', String(kbps), '--altura', String(altura)];
    let filho;
    try {
      filho = this.spawn(this.exePath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return { ok: false, erro: `spawn: ${e.message}` };
    }
    // P2.7: exe que nao sobe (ENOENT, EACCES) nao lanca: o pid fica vazio, o 'error' vem no tick
    // seguinte e o 'exit' nunca vem. Sem isto o envio ficava "no ar" com um exe que nao existe.
    if (filho.pid === undefined) {
      const erro = await new Promise((resolve) => {
        filho.once('error', (e) => resolve(e.code || e.message));
        setImmediate(() => resolve('sem pid'));
      });
      this.log(`[nativo] golive-media nao subiu: ${erro}`);
      return { ok: false, erro: `spawn: ${erro}` };
    }
    this.exe = filho;
    this.parando = false;
    this.kbpsTeto = kbps;
    this.kbpsAtual = kbps;
    this.ultimaMetrica = null; // a do exe anterior nao vale para este
    this.log(`[nativo] golive-media ${args.join(' ')}`);
    // So o exe no ar fala por aqui: uma linha atrasada do anterior gravaria a metrica dele no lugar da do
    // novo (rodada 4 do Codex). As sessoes do anterior ja sairam em _exeSaiu.
    readline.createInterface({ input: filho.stdout }).on('line', (l) => {
      if (this.exe === filho) this._linhaDoExe(l);
    });
    readline.createInterface({ input: filho.stderr }).on('line', (l) => this.log(`[nativo] exe: ${l}`));
    filho.on('error', (e) => this.log(`[nativo] exe: ${e.message}`));
    filho.on('exit', (codigo) => this._exeSaiu(filho, codigo));
    return { ok: true };
  }

  /** Sessao e chave para um espectador; null sem exe no ar. */
  novaSessaoEnvio(peerId) {
    if (!this.exe) return null;
    let sessao;
    do sessao = crypto.randomInt(1, 0xffffffff); while (this.envio.has(sessao));
    const chave = crypto.randomBytes(C.TAM_CHAVE);
    const taxa = new ControleTaxa({ kbps: this.kbpsAtual, teto: this.kbpsTeto, log: this.log });
    this.envio.set(sessao, { peerId: String(peerId), chave, taxa, entregando: false });
    return { sessao, chave: chave.toString('base64'), fecN: C.FEC_N_PADRAO, protocolo: C.VERSAO_PROTOCOLO };
  }

  /** A `nativo-resposta` do espectador. @returns {boolean} se a sessao foi ao exe */
  respostaEnvio({ sessao, aceita, porta, endereco, motivo }) {
    const s = this.envio.get(sessao);
    if (!s || !this.exe) return false;
    if (!aceita) {
      this.log(`[nativo] sessao ${sessao} recusada por ${s.peerId}: ${motivo}`);
      this._apagarEnvio(sessao);
      return false;
    }
    this._comando({ cmd: 'sessao', sessao, chave: s.chave.toString('hex'), destino: destinoDe(endereco, porta),
      fecN: C.FEC_N_PADRAO });
    return true;
  }

  /** Fim pedido pelo espectador (`nativo-fim`) ou pelo app (saiu da sala, parou de assistir). */
  fimEnvio(sessao, motivo = 'fim') {
    if (!this.envio.has(sessao)) return false;
    const codigo = MOTIVO_TCHAU[String(motivo).toUpperCase()] || MOTIVO_TCHAU.FIM;
    this._comando({ cmd: 'fim', sessao, motivo: codigo });
    this._apagarEnvio(sessao);
    return true;
  }

  /** Sessoes de envio de um espectador (para o fim quando ele sai da sala). */
  sessoesDoPeer(peerId) {
    return [...this.envio].filter(([, s]) => s.peerId === String(peerId)).map(([sessao]) => sessao);
  }

  pausarEnvio(pausado) {
    this._comando({ cmd: 'pausa', valor: pausado ? 1 : 0 });
  }

  /** Teto novo (qualidade escolhida no app). */
  definirTeto(kbps) {
    this.kbpsTeto = kbps;
    for (const s of this.envio.values()) s.taxa.definirTeto(kbps);
    this._aplicarTaxa();
  }

  /** Para o exe: ele manda TCHAU a cada sessao; se nao sair em 2 s, kill. */
  pararEnvio() {
    const filho = this.exe;
    if (!filho) return Promise.resolve();
    this.parando = true;
    this._comando({ cmd: 'parar' });
    this.envio.clear();
    return new Promise((resolve) => {
      const t = this.esperar(() => {
        try { filho.kill(); } catch { /* ja saiu */ }
        resolve();
      }, ESPERA_PARAR_MS);
      filho.once('exit', () => {
        this.cancelar(t);
        resolve();
      });
    });
  }

  _comando(obj) {
    if (!this.exe || !this.exe.stdin || this.exe.stdin.destroyed) return;
    try {
      this.exe.stdin.write(`${JSON.stringify(obj)}\n`);
    } catch (e) {
      this.log(`[nativo] stdin do exe: ${e.message}`);
    }
  }

  _apagarEnvio(sessao) {
    this.envio.delete(sessao);
    this._aplicarTaxa();
  }

  /** O encoder e um so: o alvo e o menor entre as sessoes (ou o teto, sem sessao). */
  _aplicarTaxa() {
    let alvo = this.kbpsTeto;
    for (const s of this.envio.values()) alvo = Math.min(alvo, s.taxa.kbps);
    if (alvo !== this.kbpsAtual) {
      this.kbpsAtual = alvo;
      this._comando({ cmd: 'kbps', valor: alvo });
    }
  }

  _linhaDoExe(linha) {
    let m;
    try {
      m = JSON.parse(linha);
    } catch {
      return;
    }
    if (m.evento) {
      this._eventoDoExe(m);
      return;
    }
    this.ultimaMetrica = m;
    this.ultimaMetricaEm = this.agora();
    if (m.t % DIAG_A_CADA_S === 0) {
      const r = m.rede || {};
      this.log(`[diag] nativo-envio: captura=${m.captura}fps encode=${m.encode}fps p95=${m.encode_ms_p95}ms `
        + `kbps=${m.kbps_reais}/${m.kbps_alvo} saida=${m.saida} sessoes=${r.ativas ?? 0}/${r.sessoes ?? 0} `
        + `reenviados=${r.reenviados ?? 0} descartados=${m.descartados}`);
    }
  }

  _eventoDoExe(m) {
    const s = this.envio.get(m.sessao);
    if (m.evento === 'relatorio') {
      if (!s) return;
      // O que o encoder produziu no ultimo segundo: com a tela parada, o kbps recebido e baixo porque
      // saiu pouco, nao porque a rede estrangulou (taxa.js, 0.30.1).
      const fresca = this.agora() - this.ultimaMetricaEm <= METRICA_VALIDA_MS;
      const kbpsEnviado = fresca && this.ultimaMetrica && typeof this.ultimaMetrica.kbps_reais === 'number'
        ? this.ultimaMetrica.kbps_reais : undefined;
      if (s.taxa.relatorio(m, { kbpsEnviado }) !== null) this._aplicarTaxa();
      // Primeiro RELATORIO com quadros completos: o video nativo chega ao espectador. O renderer
      // suspende o video WebRTC dele (os dois juntos dobravam a banda, 1a rodada de 2 PCs).
      if (!s.entregando && m.quadrosCompletos > 0) {
        s.entregando = true;
        this.aoEvento({ tipo: 'envio-entregando', sessao: m.sessao, peerId: s.peerId });
      }
    } else if (m.evento === 'sessao-ativa') {
      this.log(`[nativo] sessao ${m.sessao} ativa (${s ? s.peerId : '?'})`);
    } else if (m.evento === 'sessao-fim') {
      // Fim que o exe decidiu (silencio, TCHAU do espectador, limite): o renderer avisa o outro lado.
      if (!s) return;
      this._apagarEnvio(m.sessao);
      this.aoEvento({ tipo: 'envio-fim', sessao: m.sessao, peerId: s.peerId,
        motivo: MOTIVO_FIM_TEXTO[m.motivo] || 'falha' });
    }
  }

  _exeSaiu(filho, codigo) {
    if (this.exe !== filho) return;
    this.exe = null;
    this.ultimaMetrica = null;
    const sessoes = [...this.envio].map(([sessao, s]) => ({ sessao, peerId: s.peerId }));
    this.envio.clear();
    if (this.parando) return;
    // Caiu no meio: o renderer volta para o WebRTC (P2.7) e avisa cada espectador.
    this.log(`[nativo] golive-media saiu com ${codigo} no meio da transmissao`);
    this.aoEvento({ tipo: 'envio-caiu', codigo, sessoes });
  }

  // -------------------------------------------------------------- recepcao

  /**
   * A `nativo-oferta` de quem transmite.
   * @returns {Promise<{aceita:true, porta:number} | {aceita:false, motivo:string}>}
   */
  async aceitarOferta({ sessao, chave, fecN, origem, protocolo }) {
    if (protocolo !== C.VERSAO_PROTOCOLO) return { aceita: false, motivo: 'protocolo' };
    try {
      await this._garantirPorta();
    } catch (e) {
      this.log(`[nativo] porta UDP: ${e.message}`);
      return { aceita: false, motivo: 'desligado' };
    }
    let r;
    try {
      r = this.porta.abrirSessao({ sessao, chave: Buffer.from(chave, 'base64'), fecN, origem: String(origem) });
    } catch (e) {
      this.log(`[nativo] sessao ${sessao} recusada: ${e.message}`);
      return { aceita: false, motivo: 'sessao' };
    }
    if (!r.aceita) return { aceita: false, motivo: 'sessao' };
    if (this._fecharPortaTimer) {
      this.cancelar(this._fecharPortaTimer);
      this._fecharPortaTimer = null;
    }
    this.recepcao.set(sessao, { origem: String(origem) });
    this.log(`[nativo] recebendo sessao ${sessao} de ${origem} na porta ${this.porta.porta}`);
    return { aceita: true, porta: this.porta.porta };
  }

  fimRecepcao(sessao, motivo = 'fim') {
    if (!this.porta) return false;
    return this.porta.fecharSessao(sessao, motivo);
  }

  pedirKeyframe(sessao, motivo) {
    if (this.porta) this.porta.pedirKeyframe(sessao, motivo);
  }

  async _garantirPorta() {
    if (this.porta) return;
    if (!this.abrindoPorta) {
      this.abrindoPorta = (async () => {
        const porta = this.criarPorta({
          log: this.log,
          aoQuadro: (sessao, q) => this.entregarQuadro({ sessao, quadro: q.quadro, keyframe: q.keyframe, dados: q.dados }),
          aoFim: (sessao, motivo) => this._fimRecepcao(sessao, motivo),
        });
        const numero = await porta.abrir();
        this.porta = porta;
        if (!this._firewallOk) {
          // A porta abre de qualquer jeito; sem a regra, o espectador so recebe na mesma maquina ou
          // numa rede que nao filtra. O renderer fica sabendo pelo silencio do outro lado.
          try {
            const r = await this.garantirFirewall(numero);
            this._firewallOk = !r || r.ok !== false;
          } catch (e) {
            this.log(`[nativo] firewall: ${e.message}`);
          }
        }
      })().finally(() => {
        this.abrindoPorta = null;
      });
    }
    await this.abrindoPorta;
  }

  _fimRecepcao(sessao, motivo) {
    if (!this.recepcao.delete(sessao)) return;
    this.aoEvento({ tipo: 'recepcao-fim', sessao, motivo });
    if (this.recepcao.size === 0 && this.porta && !this._fecharPortaTimer) {
      this._fecharPortaTimer = this.esperar(() => {
        this._fecharPortaTimer = null;
        if (this.recepcao.size === 0 && this.porta) {
          this.porta.fechar();
          this.porta = null;
        }
      }, FECHAR_PORTA_OCIOSA_MS);
    }
  }

  // ------------------------------------------------------------------ fim

  async encerrar() {
    await this.pararEnvio();
    if (this.porta) {
      this.porta.fechar();
      this.porta = null;
    }
    this.recepcao.clear();
  }
}

module.exports = { GerenteNativo, destinoDe };
