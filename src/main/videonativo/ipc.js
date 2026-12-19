/*
 * Ligacao do video nativo ao app (P2.6): IPC do renderer, canal dos quadros e o GerenteNativo.
 * Fica fora do main.js (que nao carrega no node:test); o Electron entra por injecao.
 *
 * Canais (preload.js expoe em `window.golive.nativo`):
 *   nativo:habilitado          -> o exe existe e GOLIVE_VIDEO_NATIVO nao e '0' (ligado por padrao desde
 *                                  a 0.30.2; a opcao das Configuracoes fica no renderer)
 *   nativo:iniciar-envio       -> prepara o envio na fonte transmitida (o exe sobe com a 1a sessao aceita)
 *   nativo:nova-sessao         -> sessao + chave para a nativo-oferta a um espectador
 *   nativo:resposta            -> a nativo-resposta que chegou
 *   nativo:fim-envio           -> nativo-fim de um espectador (ou ele saiu)
 *   nativo:parar-envio / nativo:pausar
 *   nativo:esquecer-peers      -> a sala foi desmontada: a taxa e a espera guardadas por espectador acabam
 *   nativo:aceitar-oferta      -> lado de quem assiste: porta UDP, firewall, sessao
 *   nativo:fim-recepcao
 *   'nativo:evento' (main -> renderer): fins decididos aqui (exe, silencio, TCHAU) e queda do exe
 *   'nativo:porta' (main -> renderer, MessagePort): os quadros {sessao, quadro, keyframe, dados};
 *     de volta pela mesma porta, {tipo:'pedirKeyframe', sessao, motivo}
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { GerenteNativo } = require('./gerente');
const { PortaVideo } = require('./porta');

const inteiro = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const sessaoValida = (v) => inteiro(v, 1, 0xffffffff);

/** Caminho do exe: ao lado do addon em build/Release (no app empacotado, fora do asar, P4.1). */
function caminhoDoExe(raizApp) {
  return path.join(raizApp, 'build', 'Release', 'golive-media.exe').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

/** O envio nativo pode subir: o exe existe e a variavel nao o desliga ('0' desliga, para medir). */
function nativoHabilitado(env, exePath, existe = fs.existsSync) {
  return env.GOLIVE_VIDEO_NATIVO !== '0' && existe(exePath);
}

/** Saida do `golive-media --listar-monitores` (uma linha JSON). */
function listarMonitoresCom(exePath, spawn = childProcess.spawn) {
  return new Promise((resolve) => {
    let out = '';
    let filho;
    try {
      filho = spawn(exePath, ['--listar-monitores'], { windowsHide: true });
    } catch {
      resolve('');
      return;
    }
    filho.stdout.on('data', (d) => { out += d; });
    filho.on('error', () => resolve(''));
    filho.on('close', () => resolve(out.trim()));
  });
}

/**
 * @param {{ipcMain:object, MessageChannelMain:Function, screen:object, getWin:() => object|null,
 *   sourceDisplays:() => Map<string,string>, log:(l:string) => void,
 *   ensureFirewallRule:(porta:any, op:object) => Promise<any>, raizApp:string, env?:object,
 *   prioridadeGpu?:() => string}} op prioridadeGpu: o modo da opcao "Prioridade de GPU" na hora em que o
 *   exe sobe ('off', 'high', 'realtime')
 */
function registrarVideoNativo({ ipcMain, MessageChannelMain, screen, getWin, sourceDisplays, log, ensureFirewallRule,
  raizApp, env = process.env, prioridadeGpu = () => 'off' }) {
  const exePath = caminhoDoExe(raizApp);
  const habilitado = () => nativoHabilitado(env, exePath);
  let canal = null; // {porta (port1), dono (webContents)}

  const enviarAoRenderer = (canalNome, dados) => {
    const win = getWin();
    if (win && !win.isDestroyed()) win.webContents.send(canalNome, dados);
  };

  /** Um MessageChannel por pagina: criado na primeira sessao recebida, refeito se a pagina mudou. */
  function garantirCanal() {
    const win = getWin();
    if (!win || win.isDestroyed()) return null;
    if (canal && canal.dono === win.webContents) return canal;
    const { port1, port2 } = new MessageChannelMain();
    port1.on('message', (e) => {
      const m = e.data || {};
      if (m.tipo === 'pedirKeyframe' && sessaoValida(m.sessao) && inteiro(m.motivo, 1, 4)) {
        gerente.pedirKeyframe(m.sessao, m.motivo);
      }
    });
    port1.start();
    win.webContents.postMessage('nativo:porta', null, [port2]);
    canal = { porta: port1, dono: win.webContents };
    return canal;
  }

  const gerente = new GerenteNativo({
    exePath,
    spawn: childProcess.spawn,
    criarPorta: (op) => new PortaVideo(op),
    // Uma regra para a faixa inteira da 9.1, no executavel que segura o socket (o Electron).
    garantirFirewall: () => ensureFirewallRule('9020-9030', { protocolo: 'UDP' }),
    retanguloDaFonte: (sourceId) => {
      const displayId = sourceDisplays().get(sourceId);
      const display = displayId && screen.getAllDisplays().find((d) => String(d.id) === String(displayId));
      return display ? screen.dipToScreenRect(null, display.bounds) : null;
    },
    listarMonitores: () => listarMonitoresCom(exePath),
    prioridadeGpu,
    aoEvento: (e) => enviarAoRenderer('nativo:evento', e),
    entregarQuadro: (q) => {
      if (canal) canal.porta.postMessage(q);
    },
    log,
  });

  ipcMain.handle('nativo:habilitado', () => habilitado());
  ipcMain.handle('nativo:iniciar-envio', (_e, op = {}) => {
    // Recusar aqui tambem e trocar: a pagina ja soltou as sessoes da fonte anterior, e ela nao pode seguir
    // armada sem ninguem para para-la (rodada 4 do Codex, 18/12/2026).
    if (!habilitado()) {
      void gerente.pararEnvio();
      return { ok: false, erro: 'desligado' };
    }
    if (typeof op.sourceId !== 'string') {
      void gerente.pararEnvio();
      return { ok: false, erro: 'origem' };
    }
    const fps = inteiro(op.fps, 1, 240) ? op.fps : 60;
    const kbps = inteiro(op.kbps, 100, 200000) ? op.kbps : 6000;
    const altura = inteiro(op.altura, 0, 4320) ? op.altura : 0;
    return gerente.iniciarEnvio({ sourceId: op.sourceId, fps, kbps, altura, pausado: op.pausado === true });
  });
  ipcMain.handle('nativo:nova-sessao', (_e, peerId) => (typeof peerId === 'string' ? gerente.novaSessaoEnvio(peerId) : null));
  ipcMain.handle('nativo:resposta', (_e, r = {}) => {
    if (!sessaoValida(r.sessao)) return false;
    if (r.aceita === true && (!inteiro(r.porta, 1, 65535) || typeof r.endereco !== 'string')) return false;
    return gerente.respostaEnvio({ sessao: r.sessao, aceita: r.aceita === true, porta: r.porta, endereco: r.endereco,
      motivo: r.motivo });
  });
  ipcMain.handle('nativo:fim-envio', (_e, { sessao, motivo } = {}) => (sessaoValida(sessao)
    ? gerente.fimEnvio(sessao, typeof motivo === 'string' ? motivo : 'fim') : false));
  ipcMain.handle('nativo:parar-envio', () => gerente.pararEnvio());
  ipcMain.handle('nativo:esquecer-peers', () => gerente.esquecerPeers());
  ipcMain.handle('nativo:pausar', (_e, pausado) => gerente.pausarEnvio(Boolean(pausado)));
  ipcMain.handle('nativo:aceitar-oferta', async (_e, o = {}) => {
    if (!sessaoValida(o.sessao) || typeof o.chave !== 'string' || !inteiro(o.fecN, 0, 32)
      || typeof o.origem !== 'string') {
      return { aceita: false, motivo: 'sessao' };
    }
    if (!garantirCanal()) return { aceita: false, motivo: 'desligado' };
    return gerente.aceitarOferta({ sessao: o.sessao, chave: o.chave, fecN: o.fecN, origem: o.origem,
      protocolo: o.protocolo });
  });
  ipcMain.handle('nativo:fim-recepcao', (_e, { sessao, motivo } = {}) => (sessaoValida(sessao)
    ? gerente.fimRecepcao(sessao, typeof motivo === 'string' ? motivo : 'fim') : false));

  return {
    gerente,
    /** Pagina recarregou ou o app esta saindo: para o exe, fecha a porta e solta o canal. */
    async encerrar() {
      canal = null;
      await gerente.encerrar();
    },
  };
}

module.exports = { registrarVideoNativo, caminhoDoExe, listarMonitoresCom, nativoHabilitado };
