/*
 * O video nativo dentro do app (P2.6): o que o main faz pelos dois lados de uma sala.
 * Contrato: docs/superpowers/specs/2026-11-25-protocolo-video-nativo.md, secao 9 (sinalizacao,
 * porta, endereco) e o plano P2.6.
 *
 *   Quem transmite:
 *     - `iniciarEnvio`: prepara o envio na fonte escolhida (origem.js casa a fonte do app com
 *       --janela/--monitor); o golive-media.exe ainda nao sobe;
 *     - `novaSessaoEnvio(peerId)`: sessao e chave novas para um espectador; o renderer manda a
 *       `nativo-oferta` pela sinalizacao;
 *     - `respostaEnvio`: o espectador aceitou -> o exe sobe, se nao estava no ar, e recebe o comando
 *       `sessao` com `endereco:porta`; le as linhas do stdout dele (metricas e eventos);
 *     - sem nenhuma sessao aceita por OCIOSO_PARAR_MS, o exe para (dez/2026: ele capturava e codificava
 *       720p60 a transmissao inteira com 0 sessoes quando todos recusavam o nativo);
 *     - RELATORIO de cada sessao (evento do exe) -> ControleTaxa (taxa.js); o encoder e um so, entao
 *       o alvo e o menor entre as sessoes aceitas, mandado ao exe com `{"cmd":"kbps"}`;
 *     - fim de sessao no exe (silencio, TCHAU) ou caminho que nao carrega nem o piso (taxa.js) ->
 *       evento ao renderer, que manda `nativo-fim`.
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
// O kill no Windows termina o processo de forma assincrona: o proximo exe so sobe com o anterior fora, ou
// depois deste tanto, para um que nem o kill tira (dois juntos disputariam o encoder e a captura).
const ESPERA_MATAR_MS = 2000;
// Sem sessao aceita por este tempo, o exe para. Cobre quem sai e volta logo, e a sessao substituida, sem
// pagar de novo a subida do exe (dispositivo D3D11 + encoder, ~0,6 s; segundos com a maquina carregada).
const OCIOSO_PARAR_MS = 10000;
const FECHAR_PORTA_OCIOSA_MS = 10000;
// A sessao de quem assiste espera a regra do firewall da porta (a consulta e, faltando a regra, o UAC) no maximo
// isto, contado do INICIO do pedido: o exec do PowerShell nao tem prazo, e o UAC pode ficar na tela. Passado o
// prazo, toda sessao abre sem a regra (como quando a regra falha), e a regra, quando vier, vale para as
// seguintes. Um prazo por pedido, nao por oferta: quem transmite desiste de cada oferta em 15 s
// (videonativo-sala.js, ESPERA_RESPOSTA_MS) e manda outra, que espera so o que falta e responde a tempo. Com
// 20 s para cada oferta, nenhuma respondia enquanto o pedido seguisse no ar (consulta travada, UAC esquecido),
// nem numa rede em que o UDP passa sem a regra (rodada 7 do Codex, 19/12/2026).
const ESPERA_FIREWALL_MS = 20000;
// Taxa de partida de uma sessao com espectador sem caminho medido (dez/2026). Partir do teto (12000 kbps)
// num caminho que entregava 46-1821 kbps encheu a fila por 2-3,6 s antes do segundo corte, e o audio
// WebRTC, que passa na mesma fila, chegou 92 % inventado do outro lado. Sobe pela folga (taxa.js).
const KBPS_PARTIDA = 4000;
// Caminho que nao carregou nem o piso (taxa.js, `insustentavel`): o espectador fica no WebRTC por este
// tempo, mesmo que a oferta nativa se repita (as reconexoes do WebRTC refazem a oferta).
const ESPERA_INSUSTENTAVEL_MS = 120000;
// --prioridade-gpu do exe. O padrao dele e high (0.30.0), que a P0.3 tinha desligado no app por custar
// ~10 fps ao jogo de quem transmite; agora vale a mesma opcao "Prioridade de GPU" do app (off por padrao).
const MODOS_PRIORIDADE = new Set(['off', 'high', 'realtime']);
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
   *   entregarQuadro?:(q:object) => void, log?:(l:string) => void, esperar?:Function, cancelar?:Function,
   *   agora?:() => number, prioridadeGpu?:() => string}} op
   */
  constructor({ exePath, spawn, criarPorta, garantirFirewall = async () => {}, retanguloDaFonte = () => null,
    listarMonitores = async () => '', aoEvento = () => {}, entregarQuadro = () => {}, log = () => {},
    esperar = setTimeout, cancelar = clearTimeout, agora = Date.now, prioridadeGpu = () => 'off' }) {
    Object.assign(this, { exePath, spawn, criarPorta, garantirFirewall, retanguloDaFonte, listarMonitores, aoEvento,
      entregarQuadro, log, esperar, cancelar, agora, prioridadeGpu });
    this.armado = null; // {origem, fps, altura}: a transmissao com envio nativo, de iniciarEnvio a pararEnvio
    this.exe = null; // o golive-media no ar (so com sessao aceita, e OCIOSO_PARAR_MS depois da ultima)
    this.pausado = false;
    this.envio = new Map(); // sessao -> {peerId, chave, taxa, entregando, aceita}
    this.kbpsTeto = 6000;
    this.kbpsAtual = 6000;
    this.taxaPorPeer = new Map(); // peerId -> kbps em que a ultima sessao com ele acabou
    this.esperaPorPeer = new Map(); // peerId -> ate quando fica sem oferta (caminho insustentavel)
    // Os ids sao da sala em que a sessao nasceu; esquecerPeers abre outra epoca, e sessao de epoca velha que
    // acaba depois nao grava nada (revisao do Codex, 18/12/2026: repovoava a memoria ja limpa).
    this._epocaPeers = 0;
    this.ultimaMetrica = null;
    this.ultimaMetricaEm = -Infinity;
    this._geracao = 0; // cada pararEnvio vence a partida que ainda esperava (fonte parada ou trocada)
    this._subindo = null; // Promise<boolean> do exe subindo
    this._saindo = null; // Promise do exe anterior saindo (parar drena o encoder)
    this._ociosoTimer = null;
    this.porta = null;
    this.abrindoPorta = null;
    this.recepcao = new Map(); // sessao -> {origem}
    this._ofertaPorOrigem = new Map(); // origem -> sessao da oferta mais nova
    // Cada encerrar (a pagina saiu) abre outra: a porta que terminar de abrir para uma oferta da pagina
    // anterior fecha em vez de ficar no ar sem sessao (rodada 4 do Codex, 18/12/2026).
    this._geracaoPorta = 0;
    this._fecharPortaTimer = null;
    this._firewallOk = false;
    this._firewall = null; // pedido da regra em curso (o UAC pode ficar na tela)
    this._firewallPrazo = null; // o mesmo pedido, ate ESPERA_FIREWALL_MS do inicio dele
  }

  // ------------------------------------------------------------------ envio

  /** Ha uma transmissao com envio nativo (o exe pode estar parado, esperando alguem aceitar). */
  get transmitindo() {
    return this.armado !== null;
  }

  get exeNoAr() {
    return this.exe !== null;
  }

  /**
   * Prepara o envio nativo da fonte; o exe so sobe quando um espectador aceitar (`respostaEnvio`).
   * `pausado`: a transmissao ja esta pausada (troca de fonte em pausa); o exe sobe pausado.
   * @param {{sourceId:string, fps?:number, kbps?:number, altura?:number, pausado?:boolean}} op
   * @returns {Promise<{ok:true, geracao:number} | {ok:false, erro:string}>} geracao: a desta fonte, que o
   *   `envio-caiu` dela repete (o renderer separa a queda de uma fonte que a troca ja passou)
   */
  async iniciarEnvio({ sourceId, fps = 60, kbps = 6000, altura = 0, pausado = false }) {
    const parado = this.pararEnvio();
    const geracao = this._geracao;
    // Parada ou outra partida enquanto esta esperava (a lista de monitores leva centenas de ms): armar
    // agora poria no ar a fonte que a pessoa ja parou ou trocou (revisao do Codex, 18/12/2026).
    const vencida = () => geracao !== this._geracao;
    await parado;
    if (vencida()) return { ok: false, erro: 'parado' };
    let monitores = [];
    if (typeof sourceId === 'string' && sourceId.startsWith('screen:')) {
      monitores = lerMonitores(await this.listarMonitores());
      if (vencida()) return { ok: false, erro: 'parado' };
    }
    const origem = argsDaOrigem(sourceId, { retangulo: this.retanguloDaFonte(sourceId), monitores });
    if (!origem) return { ok: false, erro: 'origem' };
    this.armado = { origem, fps, altura, geracao };
    this.kbpsTeto = kbps;
    this.kbpsAtual = Math.min(kbps, KBPS_PARTIDA);
    this.pausado = Boolean(pausado);
    this.log(`[nativo] envio pronto (${sourceId}, teto ${kbps} kbps): o golive-media sobe quando alguem aceitar`);
    return { ok: true, geracao };
  }

  /** Sessao e chave para um espectador; null sem envio nativo (ou com o caminho dele em espera). */
  novaSessaoEnvio(peerId) {
    if (!this.armado) return null;
    const id = String(peerId);
    if ((this.esperaPorPeer.get(id) ?? -Infinity) > this.agora()) return null;
    let sessao;
    do sessao = crypto.randomInt(1, 0xffffffff); while (this.envio.has(sessao));
    const chave = crypto.randomBytes(C.TAM_CHAVE);
    // Parte do que o caminho ate este espectador ja mostrou aguentar; sem medida, de KBPS_PARTIDA.
    const partida = Math.min(this.kbpsTeto, this.taxaPorPeer.get(id) ?? KBPS_PARTIDA);
    const taxa = new ControleTaxa({ kbps: partida, teto: this.kbpsTeto, log: this.log });
    this.envio.set(sessao, { peerId: id, chave, taxa, entregando: false, aceita: false, epoca: this._epocaPeers });
    return { sessao, chave: chave.toString('base64'), fecN: C.FEC_N_PADRAO, protocolo: C.VERSAO_PROTOCOLO };
  }

  /**
   * A `nativo-resposta` do espectador; aceita, sobe o exe se ele nao estava no ar.
   * @returns {Promise<boolean>} se a sessao foi ao exe
   */
  async respostaEnvio({ sessao, aceita, porta, endereco, motivo }) {
    const s = this.envio.get(sessao);
    if (!s || !this.armado) return false;
    if (!aceita) {
      this.log(`[nativo] sessao ${sessao} recusada por ${s.peerId}: ${motivo}`);
      this._apagarEnvio(sessao);
      return false;
    }
    s.aceita = true;
    this._cancelarOcioso();
    const noAr = await this._garantirExe();
    // Enquanto o exe subia, a sessao pode ter acabado (fim, troca de fonte, fim da transmissao).
    if (!noAr || this.envio.get(sessao) !== s) {
      this._revisarOcioso();
      return false;
    }
    this._aplicarTaxa();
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
    const novo = Boolean(pausado);
    // A taxa recomeca a conta da fila na pausa e na volta: o exe segue codificando na pausa (a metrica dele
    // segue positiva), e o relatorio medido nela chega depois da volta (rodada 7 do Codex, 19/12/2026).
    if (novo !== this.pausado) for (const s of this.envio.values()) s.taxa.pausaMudou();
    this.pausado = novo;
    this._comando({ cmd: 'pausa', valor: this.pausado ? 1 : 0 });
  }

  /** Teto novo (qualidade escolhida no app). */
  definirTeto(kbps) {
    this.kbpsTeto = kbps;
    for (const s of this.envio.values()) s.taxa.definirTeto(kbps);
    this._aplicarTaxa();
  }

  /** Fim da transmissao (ou troca de fonte): para o exe, se estiver no ar, e esquece as sessoes. */
  pararEnvio() {
    this._geracao += 1;
    for (const s of this.envio.values()) this._guardarTaxa(s); // a troca de fonte parte de onde estava
    this.armado = null;
    this.pausado = false;
    this.envio.clear();
    return this._pararExe();
  }

  /** Saiu da sala (ou a sala foi desmontada): os ids dos espectadores eram dela e podem voltar em outra. */
  esquecerPeers() {
    this._epocaPeers += 1;
    this.taxaPorPeer.clear();
    this.esperaPorPeer.clear();
  }

  /** O exe no ar, subindo agora se preciso (depois de o anterior terminar de sair). */
  _garantirExe() {
    if (this.exe) return Promise.resolve(true);
    if (!this._subindo) {
      this._subindo = (async () => {
        // Dois exes juntos disputariam o encoder (sessoes NVENC tem limite) e a captura.
        if (this._saindo) await this._saindo;
        if (this.exe) return true;
        // A sessao que pediu pode ter acabado enquanto o anterior saia: sem ninguem, nao sobe.
        return this.armado && this._algumaAceita() ? this._subirExe() : false;
      })().finally(() => {
        this._subindo = null;
      });
    }
    return this._subindo;
  }

  _subirExe() {
    const { origem, fps, altura } = this.armado;
    const alvo = this._alvoTaxa();
    if (alvo !== null) this.kbpsAtual = alvo;
    const modo = this.prioridadeGpu();
    const args = [...origem, '--fps', String(fps), '--kbps', String(this.kbpsAtual), '--altura', String(altura),
      '--prioridade-gpu', MODOS_PRIORIDADE.has(modo) ? modo : 'off'];
    let filho;
    try {
      filho = this.spawn(this.exePath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      this._exeNaoSubiu(`spawn: ${e.message}`);
      return false;
    }
    // P2.7: exe que nao sobe (ENOENT, EACCES) nao lanca: o pid fica vazio, o 'error' vem no tick
    // seguinte e o 'exit' nunca vem. Sem isto a sessao ficava "no ar" com um exe que nao existe.
    if (filho.pid === undefined) {
      filho.once('error', (e) => this.log(`[nativo] golive-media nao subiu: ${e.code || e.message}`));
      this._exeNaoSubiu('spawn sem pid');
      return false;
    }
    this.exe = filho;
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
    if (this.pausado) this._comando({ cmd: 'pausa', valor: 1 });
    return true;
  }

  /** O exe nao subiu: as sessoes voltam ao WebRTC (P2.7) e o envio nativo desliga ate a proxima transmissao. */
  _exeNaoSubiu(erro) {
    const sessoes = [...this.envio].map(([sessao, s]) => ({ sessao, peerId: s.peerId }));
    const geracao = this.armado ? this.armado.geracao : null;
    this.envio.clear();
    this.armado = null;
    this.log(`[nativo] golive-media nao subiu (${erro}); a transmissao segue pelo WebRTC`);
    this.aoEvento({ tipo: 'envio-caiu', codigo: erro, sessoes, geracao });
  }

  /** Para o exe no ar: ele manda TCHAU a cada sessao; se nao sair em 2 s, kill. */
  _pararExe() {
    this._cancelarOcioso();
    const filho = this.exe;
    if (!filho) return this._saindo || Promise.resolve();
    this._comando({ cmd: 'parar' });
    // Daqui em diante e um exe de saida: as linhas, os eventos e o exit dele nao contam mais.
    this.exe = null;
    this.ultimaMetrica = null;
    const saindo = new Promise((resolve) => {
      let saiu = false;
      let t = null;
      filho.once('exit', () => {
        saiu = true;
        this.cancelar(t);
        resolve();
      });
      t = this.esperar(() => {
        if (saiu) return;
        try { filho.kill(); } catch { /* ja saiu */ }
        if (saiu) return;
        t = this.esperar(() => {
          this.log(`[nativo] golive-media anterior (pid ${filho.pid}) nao saiu ${ESPERA_MATAR_MS / 1000} s depois `
            + 'do kill; o proximo pode subir com ele ainda no ar');
          resolve();
        }, ESPERA_MATAR_MS);
      }, ESPERA_PARAR_MS);
    }).finally(() => {
      if (this._saindo === saindo) this._saindo = null;
    });
    this._saindo = saindo;
    return saindo;
  }

  _algumaAceita() {
    for (const s of this.envio.values()) if (s.aceita) return true;
    return false;
  }

  /** Sem sessao aceita, o exe para depois de OCIOSO_PARAR_MS; uma aceita no meio tempo cancela. */
  _revisarOcioso() {
    if (!this.exe || this._algumaAceita()) {
      this._cancelarOcioso();
      return;
    }
    if (this._ociosoTimer) return;
    const t = this.esperar(() => {
      if (this._ociosoTimer !== t) return;
      this._ociosoTimer = null;
      if (!this.exe || this._algumaAceita()) return;
      this.log(`[nativo] ninguem recebe o video nativo ha ${OCIOSO_PARAR_MS / 1000} s: golive-media parado `
        + '(sobe de novo quando alguem aceitar)');
      this._pararExe();
    }, OCIOSO_PARAR_MS);
    this._ociosoTimer = t;
  }

  _cancelarOcioso() {
    if (!this._ociosoTimer) return;
    this.cancelar(this._ociosoTimer);
    this._ociosoTimer = null;
  }

  _comando(obj) {
    if (!this.exe || !this.exe.stdin || this.exe.stdin.destroyed) return;
    try {
      this.exe.stdin.write(`${JSON.stringify(obj)}\n`);
    } catch (e) {
      this.log(`[nativo] stdin do exe: ${e.message}`);
    }
  }

  /** Onde a taxa deste caminho parou vale como partida da proxima sessao com o mesmo espectador. */
  _guardarTaxa(s) {
    if (s.epoca !== this._epocaPeers) return; // o id e de uma sala que ja foi
    if (s.aceita && s.taxa.contadores.relatorios > 0) this.taxaPorPeer.set(s.peerId, s.taxa.kbps);
  }

  _apagarEnvio(sessao) {
    const s = this.envio.get(sessao);
    if (!s) return;
    this.envio.delete(sessao);
    this._guardarTaxa(s);
    this._aplicarTaxa();
    this._revisarOcioso();
  }

  /** O encoder e um so: o alvo e o menor entre as sessoes aceitas (null sem nenhuma). */
  _alvoTaxa() {
    let alvo = null;
    for (const s of this.envio.values()) {
      if (s.aceita) alvo = alvo === null ? s.taxa.kbps : Math.min(alvo, s.taxa.kbps);
    }
    return alvo;
  }

  /** Sem sessao aceita, a taxa fica onde estava: voltar ao teto fazia a proxima sessao partir dele. */
  _aplicarTaxa() {
    const alvo = this._alvoTaxa();
    if (alvo !== null && alvo !== this.kbpsAtual) {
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
      if (s.taxa.relatorio(m, { kbpsEnviado, pausado: this.pausado }) !== null) this._aplicarTaxa();
      if (s.taxa.insustentavel) {
        this._desistirDoCaminho(m.sessao, s);
        return;
      }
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

  /** O caminho nao carrega nem o piso: a sessao acaba e o espectador fica no WebRTC por um tempo. */
  _desistirDoCaminho(sessao, s) {
    this.log(`[nativo] sessao ${sessao} (${s.peerId}): o caminho nao carrega nem ${s.taxa.piso} kbps; `
      + `volta ao WebRTC e fica fora do nativo por ${ESPERA_INSUSTENTAVEL_MS / 1000} s`);
    if (s.epoca === this._epocaPeers) this.esperaPorPeer.set(s.peerId, this.agora() + ESPERA_INSUSTENTAVEL_MS);
    this._comando({ cmd: 'fim', sessao, motivo: MOTIVO_TCHAU.LIMITE });
    this._apagarEnvio(sessao);
    this.aoEvento({ tipo: 'envio-fim', sessao, peerId: s.peerId, motivo: 'limite' });
  }

  _exeSaiu(filho, codigo) {
    if (this.exe !== filho) return; // parada pedida (ocioso, troca de fonte, fim): nada a avisar
    this.exe = null;
    this.ultimaMetrica = null;
    this._cancelarOcioso();
    const sessoes = [...this.envio].map(([sessao, s]) => ({ sessao, peerId: s.peerId }));
    const geracao = this.armado ? this.armado.geracao : null;
    for (const s of this.envio.values()) this._guardarTaxa(s);
    this.envio.clear();
    this.armado = null;
    // Caiu no meio: o renderer volta para o WebRTC (P2.7) e avisa cada espectador.
    this.log(`[nativo] golive-media saiu com ${codigo} no meio da transmissao`);
    this.aoEvento({ tipo: 'envio-caiu', codigo, sessoes, geracao });
  }

  // -------------------------------------------------------------- recepcao

  /**
   * A `nativo-oferta` de quem transmite.
   * @returns {Promise<{aceita:true, porta:number} | {aceita:false, motivo:string}>}
   */
  async aceitarOferta({ sessao, chave, fecN, origem, protocolo }) {
    if (protocolo !== C.VERSAO_PROTOCOLO) return { aceita: false, motivo: 'protocolo' };
    // A oferta mais nova de uma origem vence. A primeira espera a porta e a regra do firewall (segundos, na
    // primeira vez); a da fonte nova, que chega nesse meio tempo, espera a mesma regra. Abrir a velha depois
    // poria na porta, no lugar da nova, uma sessao que quem transmite ja encerrou (revisao do Codex, 18/12/2026).
    const de = String(origem);
    const geracao = this._geracaoPorta;
    this._ofertaPorOrigem.set(de, sessao);
    try {
      await this._garantirPorta(geracao);
    } catch (e) {
      this.log(`[nativo] porta UDP: ${e.message}`);
      return { aceita: false, motivo: 'desligado' };
    }
    // A pagina que pediu saiu enquanto a porta abria (encerrar): a porta, se ficou, e da pagina nova.
    if (geracao !== this._geracaoPorta || !this.porta) return { aceita: false, motivo: 'desligado' };
    if (this._ofertaPorOrigem.get(de) !== sessao) {
      this.log(`[nativo] sessao ${sessao} de ${de} nao abre: chegou outra oferta dela enquanto a porta abria`);
      this._agendarFecharPorta();
      return { aceita: false, motivo: 'substituida' };
    }
    let r;
    try {
      r = this.porta.abrirSessao({ sessao, chave: Buffer.from(chave, 'base64'), fecN, origem: String(origem) });
    } catch (e) {
      this.log(`[nativo] sessao ${sessao} recusada: ${e.message}`);
      this._agendarFecharPorta();
      return { aceita: false, motivo: 'sessao' };
    }
    if (!r.aceita) {
      this._agendarFecharPorta();
      return { aceita: false, motivo: 'sessao' };
    }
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

  /** A porta UDP aberta para a pagina da `geracao` (a corrente, salvo se ela sair no meio), e a regra do firewall
   * dela, se ainda corre (ate ESPERA_FIREWALL_MS do inicio do pedido). Toda sessao espera a regra, nao so a que
   * abriu a porta: a que entrasse antes dela (a oferta seguinte de quem transmite, sem resposta da primeira)
   * receberia o video barrado pelo firewall e cairia por silencio. */
  async _garantirPorta(geracao = this._geracaoPorta) {
    let esperouFirewall = false;
    for (;;) {
      while (!this.porta && geracao === this._geracaoPorta) {
        if (!this.abrindoPorta) this.abrindoPorta = this._abrirPorta(geracao);
        await this.abrindoPorta;
      }
      const prazo = this._firewall ? this._firewallPrazo : null;
      if (!prazo || esperouFirewall || geracao !== this._geracaoPorta) return;
      esperouFirewall = true;
      await prazo;
      // Volta ao laco: a porta pode ter fechado (ociosa) nesse meio tempo.
    }
  }

  /** O pedido do firewall, ate ESPERA_FIREWALL_MS do inicio dele: um prazo (e uma linha) para todas as ofertas. */
  _prazoDoPedido(pedido) {
    return new Promise((resolve) => {
      const t = this.esperar(() => {
        this.log(`[nativo] firewall sem resposta em ${ESPERA_FIREWALL_MS / 1000} s; a sessao abre sem a regra`);
        resolve();
      }, ESPERA_FIREWALL_MS);
      void pedido.then(() => { // nao rejeita: _pedirFirewall trata o erro
        this.cancelar(t);
        resolve();
      });
    });
  }

  _abrirPorta(geracao) {
    const abrindo = (async () => {
      const porta = this.criarPorta({
        log: this.log,
        aoQuadro: (sessao, q) => this.entregarQuadro({ sessao, quadro: q.quadro, keyframe: q.keyframe, dados: q.dados }),
        aoFim: (sessao, motivo) => this._fimRecepcao(sessao, motivo),
      });
      const numero = await porta.abrir();
      if (geracao !== this._geracaoPorta) {
        porta.fechar(); // a pagina que pediu saiu enquanto o bind esperava
        return;
      }
      this.porta = porta;
      // A porta abre de qualquer jeito; sem a regra, o espectador so recebe na mesma maquina ou numa rede que nao
      // filtra. O renderer fica sabendo pelo silencio do outro lado. A regra corre por fora (`_firewall`): presa
      // no UAC dentro desta abertura, ela segurava o reabrir da porta para toda oferta seguinte, mesmo depois de
      // a porta fechar ociosa (rodada 5 do Codex, 18/12/2026).
      if (!this._firewallOk && !this._firewall) {
        this._firewall = this._pedirFirewall(numero);
        this._firewallPrazo = this._prazoDoPedido(this._firewall);
      }
    })().finally(() => {
      if (this.abrindoPorta === abrindo) this.abrindoPorta = null;
    });
    return abrindo;
  }

  _pedirFirewall(numero) {
    const pedido = (async () => {
      try {
        const r = await this.garantirFirewall(numero);
        this._firewallOk = !r || r.ok !== false;
      } catch (e) {
        this.log(`[nativo] firewall: ${e.message}`);
      }
    })().finally(() => {
      if (this._firewall === pedido) this._firewall = null; // o prazo dele so vale com ele no ar
    });
    return pedido;
  }

  _fimRecepcao(sessao, motivo) {
    if (!this.recepcao.delete(sessao)) return;
    this.aoEvento({ tipo: 'recepcao-fim', sessao, motivo });
    this._agendarFecharPorta();
  }

  /** Porta sem sessao fecha depois de FECHAR_PORTA_OCIOSA_MS, salvo sessao nova antes. Tambem depois de uma
   * oferta recusada com a porta ja aberta: sem isto ela ficava no ar ate a proxima sessao. */
  _agendarFecharPorta() {
    if (this.recepcao.size > 0 || !this.porta || this._fecharPortaTimer) return;
    this._fecharPortaTimer = this.esperar(() => {
      this._fecharPortaTimer = null;
      if (this.recepcao.size === 0 && this.porta) {
        this.porta.fechar();
        this.porta = null;
      }
    }, FECHAR_PORTA_OCIOSA_MS);
  }

  // ------------------------------------------------------------------ fim

  async encerrar() {
    // A recepcao fecha antes de esperar o exe de envio sair (ate 4 s): a pagina nova pode aceitar oferta
    // nesse meio tempo, e fechar a porta depois derrubava a sessao dela (rodada 4 do Codex, 18/12/2026).
    // Sem `recepcao-fim`: a pagina que tinha essas sessoes ja saiu.
    this._geracaoPorta += 1;
    this.abrindoPorta = null;
    this.recepcao.clear();
    this._ofertaPorOrigem.clear();
    if (this._fecharPortaTimer) {
      this.cancelar(this._fecharPortaTimer);
      this._fecharPortaTimer = null;
    }
    if (this.porta) {
      this.porta.fechar();
      this.porta = null;
    }
    await this.pararEnvio();
  }
}

module.exports = { GerenteNativo, destinoDe };
