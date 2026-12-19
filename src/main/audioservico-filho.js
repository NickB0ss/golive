/*
 * O processo do servico de audio (dez/2026): so a captura por processo (golive_audio.node), cada bloco de
 * 10 ms entregue pela MessagePort da captura direto a AudioWorklet da pagina. Nada mais roda aqui: o laco
 * de eventos so atende o addon, entao a fila nativa (200 ms) nao enche. Contrato e protocolo:
 * src/main/audioservico.js. Roda num utilityProcess; nao carrega no node:test.
 */

'use strict';

// Todo texto daqui e linha de log (pt-BR, spec 2.4), nunca texto de tela.
// i18n: dados

const os = require('node:os');
const path = require('node:path');

const AVISO_DESCARTE_MS = 10000;
// Captura parada antes de a ativacao responder: o stop() dela espera (join) a thread, que pode passar ate 5 s
// na ativacao (loopback_capture.cc), e com este laco parado as outras capturas deixam de entregar (revisao do
// Codex, 18/12/2026). Ela so para quando a ativacao responder, nunca por prazo: as chamadas COM em volta da
// espera de 5 s (Initialize, GetService, Start) nao tem limite, e um join por prazo podia travar o servico
// inteiro. Passado este tanto sem resposta, so uma linha no log.
const ESPERA_ATIVACAO_MS = 6000;

let addon = null;
let erroAddon = null;
try {
  addon = require(path.join(__dirname, '..', '..', 'build', 'Release', 'golive_audio.node'));
} catch (e) {
  erroAddon = e.message;
}

// Acima do normal: com um jogo ocupando a CPU, a thread deste processo ainda acorda a tempo de entregar
// cada bloco (o consumidor, a thread de audio da pagina, ja roda em tempo real). Gasta quase nada de CPU.
let prioridade = 'normal';
try {
  os.setPriority(os.constants.priority.PRIORITY_ABOVE_NORMAL);
  prioridade = 'acima do normal';
} catch (e) {
  prioridade = `normal (${e.code || e.message})`;
}

const pai = process.parentPort;
const capturas = new Map(); // captureId -> {captura, porta, descarte, respondida, aposAtivar}
// Paradas ainda ativando: a referencia segura o objeto nativo, cujo destrutor (no GC) faria o mesmo join.
const paradasAtivando = new Set();

const enviar = (m) => pai.postMessage(m);

/** Descarte da fila nativa: no maximo uma linha a cada 10 s, com o total desde o inicio da captura. */
function contadorDeDescarte(captureId) {
  let perdidos = 0;
  let avisados = 0;
  let ultimoAviso = -Infinity;
  let timer = null;
  let taxa = 48000;
  const avisar = (encerrada) => {
    ultimoAviso = Date.now();
    avisados = perdidos;
    const ms = Math.round((perdidos / taxa) * 1000);
    const como = encerrada ? '(encerrada)' : 'servico atrasado,';
    const linha = `[som] captura nativa ${captureId} ${como} ${perdidos} quadros descartados (${ms} ms)`;
    enviar({ tipo: 'log', linha });
  };
  return {
    contar(quadros, sampleRate) {
      perdidos += quadros;
      taxa = sampleRate || taxa;
      const espera = ultimoAviso + AVISO_DESCARTE_MS - Date.now();
      if (espera <= 0) avisar(false);
      else if (!timer) {
        timer = setTimeout(() => {
          timer = null;
          if (perdidos > avisados) avisar(!capturas.has(captureId));
        }, espera);
      }
    },
    /** Na parada: o saldo pendente sai na hora. */
    fechar() {
      clearTimeout(timer);
      timer = null;
      if (perdidos > avisados) avisar(true);
    },
  };
}

function pararThread(captura) {
  try { captura.stop(); } catch { /* thread ja encerrada */ }
}

function parar(captureId) {
  const c = capturas.get(captureId);
  if (!c) return;
  capturas.delete(captureId);
  c.descarte.fechar();
  try { c.porta.close(); } catch { /* ja fechada */ }
  if (c.respondida) {
    pararThread(c.captura); // no laco de captura: o join leva um Sleep(5)
    return;
  }
  // Ainda ativando: a thread para depois (onReady). O main espera a resposta dessa 'iniciar'.
  paradasAtivando.add(c);
  c.aposAtivar = setTimeout(() => {
    const linha = `[som] captura nativa ${captureId} parada segue presa na ativacao ha ${ESPERA_ATIVACAO_MS / 1000} s `
      + '(as outras seguem; ela para quando a ativacao responder)';
    enviar({ tipo: 'log', linha });
  }, ESPERA_ATIVACAO_MS);
  enviar({ tipo: 'pronto', captureId, ok: false, erro: 'parada' });
}

function iniciar({ captureId, pid, excluir }, porta) {
  if (!addon || !porta) {
    try { porta?.close(); } catch { /* ja fechada */ }
    enviar({ tipo: 'pronto', captureId, ok: false, erro: addon ? 'sem porta' : `addon: ${erroAddon}` });
    return;
  }
  parar(captureId); // id repetido (nao deve acontecer): a nova substitui
  const c = { captura: null, porta, descarte: contadorDeDescarte(captureId), respondida: false, aposAtivar: null };
  const onData = (samples, channels, sampleRate, droppedFrames = 0) => {
    if (capturas.get(captureId) !== c || !channels) return;
    if (droppedFrames) c.descarte.contar(droppedFrames, sampleRate);
    porta.postMessage({ samples, channels, frames: samples.length / channels });
  };
  const onReady = (ok, mensagem) => {
    if (paradasAtivando.has(c)) {
      // Parada enquanto ativava (a resposta ja saiu): agora a thread saiu da ativacao e o join e curto.
      paradasAtivando.delete(c);
      clearTimeout(c.aposAtivar);
      c.aposAtivar = null;
      pararThread(c.captura);
      return;
    }
    if (capturas.get(captureId) !== c) return;
    if (c.respondida) {
      if (ok) return;
      parar(captureId);
      enviar({ tipo: 'fim', captureId, erro: mensagem || 'capture-ended' });
      return;
    }
    c.respondida = true;
    if (!ok) parar(captureId);
    enviar({ tipo: 'pronto', captureId, ok: Boolean(ok), erro: ok ? undefined : mensagem });
  };
  try {
    c.captura = new addon.LoopbackCapture(pid, Boolean(excluir), onData, onReady);
    capturas.set(captureId, c);
  } catch (e) {
    try { porta.close(); } catch { /* ja fechada */ }
    enviar({ tipo: 'pronto', captureId, ok: false, erro: e.message });
  }
}

pai.on('message', (e) => {
  const m = e.data || {};
  if (m.tipo === 'iniciar') iniciar(m, e.ports && e.ports[0]);
  else if (m.tipo === 'parar') parar(m.captureId);
  else if (m.tipo === 'sair') sair();
});

/** O pai nao conseguiu o kill (audioservico.js): para as capturas e sai por conta propria. */
function sair() {
  for (const captureId of [...capturas.keys()]) parar(captureId);
  process.exit(0);
}

enviar({ tipo: 'servico', addon: Boolean(addon), erro: erroAddon || undefined, prioridade });

// i18n: fim dos dados
