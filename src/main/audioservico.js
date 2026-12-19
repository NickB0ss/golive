/*
 * Servico de audio (dez/2026): a captura de som por processo (golive_audio.node) num utilityProcess proprio.
 *
 * Antes, cada bloco de 10 ms saia do addon na thread do main, ia por IPC a thread da pagina, era
 * desintercalado la e so entao chegava a AudioWorklet. As duas threads travam por centenas de ms (216
 * avisos "main atrasado" e milhares de cortes no ring em 17-18/12/2026; a causa das travadas segue aberta):
 * o som de quem transmite cortava e secava, e o ring precisava de 80 ms de colchao, que do outro lado viram
 * audio atrasado em relacao a tela. Aqui o addon roda num processo que so faz isso, e cada captura tem uma
 * MessagePort (MessageChannelMain) que vai do servico direto a AudioWorklet (pcm-injector-worklet.js).
 *
 * O main segue dono do ciclo (ids, donos, parada na troca de pagina) e das enumeracoes, que sao rapidas.
 * Servico que nao roda aqui (fork falhou, saiu ao subir, addon nao carregou nele, sem resposta,
 * GOLIVE_AUDIO_SERVICO=0) fica desligado e a captura vai pelo caminho antigo, no main (`semServico`): la o
 * addon ja carregou e responde as enumeracoes. Servico que CAI com captura no ar e outra coisa: o defeito
 * tende a ser do addon com aquele processo, e no main ele derrubaria o app (e a sala de quem hospeda). As
 * ativas religam num servico novo, com portas novas para os mesmos ids, e a que subia tenta nele de novo;
 * com QUEDAS_MAX quedas em QUEDAS_JANELA_MS ele desliga sem voltar ao main (`recusaMain`).
 *
 * Protocolo com o filho (audioservico-filho.js), pelo parentPort:
 *   main -> filho  {tipo:'iniciar', captureId, pid, excluir} + [MessagePort]; {tipo:'parar', captureId}
 *   filho -> main  {tipo:'servico', addon, erro?, prioridade?}; {tipo:'pronto', captureId, ok, erro?};
 *                  {tipo:'fim', captureId, erro}; {tipo:'log', linha}
 *   filho -> pagina (pela porta)  {samples: Float32Array entrelacado, channels, frames}
 * Toda 'iniciar' recebe uma 'pronto', mesmo se parada antes de ativar (erro 'parada').
 *
 * Puro Node: o Electron entra por injecao (os testes rodam sem ele).
 */

'use strict';

// Todo texto daqui e linha de log (pt-BR, spec 2.4), nunca texto de tela.
// i18n: dados

const readline = require('node:readline');

// O addon desiste da ativacao em 5 s e responde (loopback_capture.cc); passado disto, o servico travou.
const ESPERA_RESPOSTA_MS = 8000;
const QUEDAS_MAX = 3;
const QUEDAS_JANELA_MS = 60000;
const PARADA = Object.freeze({ ok: false, erro: 'parada', semServico: false });

/**
 * @param {{utilityProcess:{fork:Function}, MessageChannelMain:Function, script:string,
 *   log?:(l:string) => void, env?:object, esperar?:Function, cancelar?:Function, agora?:() => number}} op
 */
function criarServicoAudio({ utilityProcess, MessageChannelMain, script, log = () => {}, env = process.env,
  esperar = setTimeout, cancelar = clearTimeout, agora = Date.now }) {
  let filho = null;
  let aviso = null; // Promise<boolean>: o servico subiu e carregou o addon
  let desligado = env.GOLIVE_AUDIO_SERVICO === '0' ? 'GOLIVE_AUDIO_SERVICO=0' : null;
  let recusaMain = false; // desligado por quedas: nem a captura nova volta ao main
  const quedas = [];
  const pedidos = new Map(); // captureId -> {resolve, timer}: 'iniciar' esperando a 'pronto'
  // captureId -> {pid, excluir, entregarPorta, aoFim, ativa}. Entra na partida: parar() alcanca a que sobe.
  const capturas = new Map();
  const recusaramKill = new Set(); // filhos que recusaram o kill: o fim do app tenta de novo

  function linhas(stream) {
    if (!stream) return;
    readline.createInterface({ input: stream }).on('line', (l) => log(`[som] servico: ${l}`));
  }

  /** As 'iniciar' sem resposta: `caiu` (o servico saiu no meio) tenta no proximo; senao, vai ao main. */
  function soltarPedidos(erro, caiu = false) {
    for (const p of pedidos.values()) {
      cancelar(p.timer);
      p.resolve(caiu ? { ok: false, erro, semServico: false, caiu: true }
        : { ok: false, erro, semServico: !recusaMain });
    }
    pedidos.clear();
  }

  function matar(f) {
    if (!f) return;
    let aceitou = true;
    try { aceitou = f.kill() !== false; } catch { /* ja saiu */ }
    if (aceitou) return;
    // Recusado, o filho segue capturando sem ninguem ouvir (a pagina fecha a porta dele no primeiro bloco que
    // vier do main), e daqui ele sumia: nenhum parar nem o fim do app chegava a ele (rodada 5 do Codex,
    // 18/12/2026). Ele mesmo para tudo e sai, se ainda ouve; o fim do app tenta o kill de novo.
    log(`[som] servico de audio (pid ${f.pid}) recusou o kill; pedindo que ele mesmo saia`);
    recusaramKill.add(f);
    try { f.postMessage({ tipo: 'sair' }); } catch { /* o canal ja fechou */ }
  }

  /** Sem servico daqui em diante: as ativas acabam (aoFim); as que sobem vao ao main, salvo recusaMain. */
  function desligar(motivo) {
    const destino = recusaMain ? 'sem captura de som por processo ate reabrir o app' : 'a captura volta ao main';
    if (!desligado) log(`[som] servico de audio desligado (${motivo}); ${destino}`);
    desligado = desligado || motivo;
    const f = filho;
    filho = null;
    aviso = null;
    // O kill sai antes de a captura seguir no main (aoFim): ao contrario, os dois alimentavam o mesmo no da
    // pagina ate o servico sair (revisao do Codex, 18/12/2026). O Windows encerra o filho logo depois do kill,
    // nao nele: o PCM que ele mandou nesse meio tempo ainda chega, e a worklet fecha a porta dele no primeiro
    // bloco do main (pcm-injector-worklet.js).
    matar(f);
    soltarPedidos(motivo);
    for (const [id, c] of [...capturas]) {
      if (!c.ativa) continue;
      capturas.delete(id);
      c.aoFim(`servico de audio: ${motivo}`, { semServico: !recusaMain });
    }
  }

  function subir() {
    if (aviso) return aviso;
    if (desligado) return Promise.resolve(false);
    let f;
    try {
      f = utilityProcess.fork(script, [], { serviceName: 'GoLive Audio', stdio: 'pipe' });
    } catch (e) {
      desligar(`fork: ${e.message}`);
      return Promise.resolve(false);
    }
    filho = f;
    let anunciado = false;
    aviso = new Promise((resolve) => {
      const timer = esperar(() => {
        if (filho === f && !anunciado) desligar(`sem resposta ao subir em ${ESPERA_RESPOSTA_MS / 1000} s`);
        resolve(false);
      }, ESPERA_RESPOSTA_MS);
      f.on('message', (m) => {
        if (filho !== f || !m) return;
        if (m.tipo === 'servico' && !anunciado) {
          anunciado = true;
          cancelar(timer);
          if (!m.addon) {
            desligar(`addon no servico: ${m.erro || '?'}`);
            resolve(false);
            return;
          }
          log(`[som] servico de audio no ar (pid ${f.pid}, prioridade ${m.prioridade || '?'})`);
          resolve(true);
        } else if (m.tipo === 'pronto') {
          responder(m);
        } else if (m.tipo === 'fim') {
          terminou(m.captureId, m.erro);
        } else if (m.tipo === 'log' && typeof m.linha === 'string') {
          log(m.linha);
        }
      });
      f.once('exit', (codigo) => {
        cancelar(timer);
        resolve(false);
        recusaramKill.delete(f);
        if (filho !== f) return; // encerrar/desligar: ja tratado
        if (anunciado) caiu(codigo);
        else desligar(`saiu ao subir (codigo ${codigo})`);
      });
    });
    linhas(f.stdout);
    linhas(f.stderr);
    return aviso;
  }

  function responder(m) {
    const p = pedidos.get(m.captureId);
    if (!p) return;
    pedidos.delete(m.captureId);
    cancelar(p.timer);
    p.resolve(m.ok ? { ok: true } : { ok: false, erro: m.erro || 'falhou', semServico: false });
  }

  function terminou(captureId, erro) {
    const c = capturas.get(captureId);
    if (!c || !c.ativa) return;
    capturas.delete(captureId);
    c.aoFim(erro || 'capture-ended');
  }

  /** 'iniciar' no filho e a espera da 'pronto'. Falha de envio e servico quebrado: desliga. */
  function pedir(f, captureId, c, porta) {
    return new Promise((resolve) => {
      const timer = esperar(() => {
        if (pedidos.get(captureId)?.resolve !== resolve) return;
        pedidos.delete(captureId);
        resolve({ ok: false, erro: 'sem resposta', semServico: true });
        desligar(`sem resposta em ${ESPERA_RESPOSTA_MS / 1000} s`);
      }, ESPERA_RESPOSTA_MS);
      pedidos.set(captureId, { resolve, timer });
      try {
        f.postMessage({ tipo: 'iniciar', captureId, pid: c.pid, excluir: c.excluir }, [porta]);
      } catch (e) {
        pedidos.delete(captureId);
        cancelar(timer);
        resolve({ ok: false, erro: e.message, semServico: true });
        desligar(`postMessage: ${e.message}`);
      }
    });
  }

  /** Sobe (ou religa) a captura `c` no servico; so ela entrega a porta a pagina. */
  async function ativar(captureId, c) {
    const subiu = await subir();
    if (capturas.get(captureId) !== c) return PARADA;
    if (!subiu || !filho) return { ok: false, erro: desligado || 'servico indisponivel', semServico: !recusaMain };
    const f = filho;
    const { port1, port2 } = new MessageChannelMain();
    const r = await pedir(f, captureId, c, port1);
    const parada = capturas.get(captureId) !== c;
    if (r.ok && !parada && filho === f) {
      try {
        c.entregarPorta(port2);
      } catch (e) {
        // A porta nao chegou a pagina: a captura para no filho, e quem chamou a tira do mapa (iniciar) ou da o
        // fim dela a pagina (religar; antes ela sumia daqui sem fim nenhum, e o no ficava mudo).
        try { port2.close(); } catch { /* ja fechada */ }
        try { f.postMessage({ tipo: 'parar', captureId }); } catch { /* o servico ja saiu */ }
        return { ok: false, erro: `porta: ${e.message}`, semServico: false };
      }
      c.ativa = true;
      return { ok: true };
    }
    try { port2.close(); } catch { /* ja fechada */ }
    if (r.ok && filho === f) {
      try { f.postMessage({ tipo: 'parar', captureId }); } catch { /* o servico ja saiu */ }
    }
    if (parada) return PARADA;
    // O servico caiu com esta esperando: tenta no proximo. Cada queda conta, e QUEDAS_MAX encerra o laco.
    if (r.caiu || r.ok) return ativar(captureId, c);
    return r;
  }

  /** Religa uma captura ativa depois de uma queda (ativar ja tenta de novo a cada queda); sem servico, acaba. */
  function religar(captureId, c) {
    c.ativa = false;
    void ativar(captureId, c).then((r) => {
      if (r.ok || capturas.get(captureId) !== c) return;
      capturas.delete(captureId);
      c.aoFim(`servico de audio: ${r.erro}`, { semServico: Boolean(r.semServico) });
    });
  }

  /** Saida que ninguem pediu: as ativas sobem num servico novo, ou ele fica desligado. */
  function caiu(codigo) {
    filho = null;
    aviso = null;
    soltarPedidos('servico caiu', true);
    const t = agora();
    quedas.push(t);
    while (quedas.length && t - quedas[0] > QUEDAS_JANELA_MS) quedas.shift();
    const ativas = [...capturas].filter(([, c]) => c.ativa);
    log(`[som] servico de audio saiu com ${codigo} (${ativas.length} captura(s) ativa(s))`);
    if (quedas.length >= QUEDAS_MAX) {
      recusaMain = true;
      desligar(`${quedas.length} quedas em ${QUEDAS_JANELA_MS / 1000} s`);
      return;
    }
    for (const [captureId, c] of ativas) religar(captureId, c);
  }

  /**
   * Sobe a captura no servico. `entregarPorta(port)` leva a ponta da pagina (vem de novo, com outra porta, se
   * o servico cair e religar); `aoFim(erro, {semServico})` e o fim que ninguem pediu, depois de ativa.
   * semServico: acabou porque o servico nao volta (e nao por defeito da captura), e o main pode segui-la.
   * @returns {Promise<{ok:true} | {ok:false, erro:string, semServico:boolean}>} semServico: vai pelo main
   */
  async function iniciar({ captureId, pid, excluir, entregarPorta, aoFim }) {
    if (desligado) return { ok: false, erro: desligado, semServico: !recusaMain };
    const c = { pid, excluir: Boolean(excluir), entregarPorta, aoFim, ativa: false };
    capturas.set(captureId, c);
    const r = await ativar(captureId, c);
    if (!r.ok && capturas.get(captureId) === c) capturas.delete(captureId);
    return r;
  }

  /** Parada deliberada, ativa ou ainda subindo (a que sobe responde PARADA). */
  function parar(captureId) {
    const c = capturas.get(captureId);
    if (!c) return;
    capturas.delete(captureId);
    // O filho so conhece a captura depois do 'iniciar': ativa, ou esperando a 'pronto'.
    if (!filho || !(c.ativa || pedidos.has(captureId))) return;
    try {
      filho.postMessage({ tipo: 'parar', captureId });
    } catch { /* o servico ja saiu */ }
  }

  /** Fim do app. */
  function encerrar() {
    const f = filho;
    filho = null;
    aviso = null;
    desligado = desligado || 'encerrado';
    capturas.clear();
    soltarPedidos('encerrando');
    matar(f);
    for (const r of [...recusaramKill]) {
      if (r === f) continue;
      try { r.kill(); } catch { /* ja saiu */ }
    }
  }

  return {
    get disponivel() { return !desligado; },
    /** Desligado por quedas: a captura nao vai ao main (o defeito pode ser do addon). */
    get recusaMain() { return recusaMain; },
    get capturas() { return capturas.size; },
    iniciar, parar, encerrar,
  };
}

module.exports = { criarServicoAudio, ESPERA_RESPOSTA_MS, QUEDAS_MAX, QUEDAS_JANELA_MS };

// i18n: fim dos dados
