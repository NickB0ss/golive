'use strict';
// Receptor de bancada do video nativo (P2.5), no Electron do projeto:
//
//   npx electron tools/media-nativo/receptor-bancada.js --arquivo lab-out/media-nativo/amostra-1080p60.h264
//        [--segundos 20] [--fps 60] [--perda 0] [--host 127.0.0.1]
//   npx electron tools/media-nativo/receptor-bancada.js --ao-vivo [--tamanho 1280x720] [--kbps 6000]
//        [--parada <s>]   (P2.7: a janela para de animar aos <s> s e a sessao so abre 2 s depois,
//                          como quem entra na sala com a tela parada; tem que chegar keyframe)
//
// Sobe a porta UDP do main (src/main/videonativo/porta.js) com uma sessao de chave aleatoria, abre
// uma janela com um <video> alimentado pelo decodificador do renderer (src/renderer/videonativo.js),
// e entrega os quadros remontados por MessagePort, como o app vai fazer no P2.6. Com --arquivo,
// roda o emissor de bancada (enviar-h264.js) contra a porta, repetindo o arquivo. Com --ao-vivo
// (P2.6), abre a janela animada e o golive-media capturando ela, e manda ao exe pelo stdin o comando
// de sessao para esta porta: e o caminho inteiro (captura, encode, UDP, remontagem, decode) num PC.
// stdout: uma linha JSON por segundo (exibidos, decodificados, remontagem) e um resumo no fim.
// O host padrao e 127.0.0.1: a porta nao abre para a rede (sem aviso do firewall).

const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, MessageChannelMain } = require('electron');

const raiz = path.join(__dirname, '..', '..');
const { PortaVideo } = require(path.join(raiz, 'src', 'main', 'videonativo', 'porta'));

const argv = process.argv.slice(2);
const arg = (nome, padrao) => {
  const i = argv.indexOf(nome);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : padrao;
};
const arquivo = arg('--arquivo');
const segundos = Number(arg('--segundos', '20'));
const fps = arg('--fps', '60');
const perda = arg('--perda', '0');
const host = arg('--host', '127.0.0.1');
const aoVivo = argv.includes('--ao-vivo');
const tamanho = arg('--tamanho', '1280x720');
const kbps = arg('--kbps', '6000');
const parada = Number(arg('--parada', '0'));
const readline = require('node:readline');
const fs = require('node:fs');

const mediana = (v) => {
  const s = v.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

void app.whenReady().then(async () => {
  let portaMsg = null;
  const porta = new PortaVideo({
    log: (l) => console.error(l),
    aoQuadro: (_sessao, q) => {
      if (portaMsg) portaMsg.postMessage({ quadro: q.quadro, keyframe: q.keyframe, dados: q.dados });
    },
    aoFim: (sessao, motivo) => console.error(`[bancada] sessao ${sessao} terminou: ${motivo}`),
  });
  const numero = await porta.abrir({ host });
  const sessao = crypto.randomInt(1, 0xffffffff);
  const chave = crypto.randomBytes(32);
  // Com --parada, a sessao abre dos dois lados so na hora (senao o silencio de 5 s a fecha antes).
  if (!(aoVivo && parada > 0)) porta.abrirSessao({ sessao, chave, origem: 'bancada' });

  const janela = new BrowserWindow({
    width: 1280,
    height: 760,
    useContentSize: true,
    title: 'golive: receptor de bancada',
    webPreferences: {
      preload: path.join(__dirname, 'receptor-bancada-preload.js'),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  await janela.loadFile(path.join(__dirname, 'receptor-bancada.html'));

  const { port1, port2 } = new MessageChannelMain();
  portaMsg = port1;
  const linhas = [];
  port1.on('message', (e) => {
    const m = e.data;
    if (m.tipo === 'pedirKeyframe') porta.pedirKeyframe(sessao, m.motivo);
    if (m.tipo === 'metricas') {
      const s = porta.receptor.sessao(sessao);
      const linha = { ...m.metricas, remontagem: s ? { ...s.remontador.contadores } : null };
      linhas.push(linha);
      console.log(JSON.stringify(linha));
    }
  });
  port1.start();
  janela.webContents.postMessage('videonativo:porta', null, [port2]);

  let emissor = null;
  let janelaAnimada = null;
  const eventos = [];
  if (aoVivo) {
    const exe = path.join(raiz, 'build', 'Release', 'golive-media.exe');
    if (!fs.existsSync(exe)) throw new Error(`golive-media nao encontrado em ${exe}`);
    janelaAnimada = spawn(process.execPath, [path.join(__dirname, 'janela-animada.js'), '--ruido', '--tamanho', tamanho,
      '--fechar', String(segundos + parada + 20), ...(parada > 0 ? ['--parar', String(parada)] : [])],
    { stdio: ['ignore', 'pipe', 'inherit'] });
    const hwnd = await new Promise((resolve, reject) => {
      readline.createInterface({ input: janelaAnimada.stdout }).on('line', (l) => {
        try {
          const m = JSON.parse(l);
          if (m.hwnd) resolve(m.hwnd);
        } catch { /* outra saida */ }
      });
      setTimeout(() => reject(new Error('a janela animada nao abriu')), 20000);
    });
    emissor = spawn(exe, ['--janela', hwnd, '--fps', fps, '--kbps', kbps], { stdio: ['pipe', 'pipe', 'inherit'] });
    readline.createInterface({ input: emissor.stdout }).on('line', (l) => {
      const m = JSON.parse(l);
      if (!m.evento && parada > 0) {
        console.error(`[bancada] exe t=${m.t} captura=${m.captura} encode=${m.encode} keyframes=${m.keyframes}`);
      }
      if (m.evento) {
        eventos.push(m);
        if (m.evento !== 'relatorio') console.error(`[bancada] exe: ${l}`);
      }
    });
    const abrirSessao = () => {
      if (parada > 0) porta.abrirSessao({ sessao, chave, origem: 'bancada' });
      console.error('[bancada] sessao aberta no exe');
      emissor.stdin.write(`${JSON.stringify({ cmd: 'sessao', sessao, chave: chave.toString('hex'),
        destino: `${host}:${numero}`, fecN: 10 })}\n`);
    };
    if (parada > 0) setTimeout(abrirSessao, (parada + 2) * 1000);
    else abrirSessao();
  } else if (arquivo) {
    // O proprio Electron como node, para nao depender do node no PATH.
    emissor = spawn(process.execPath, [path.join(__dirname, 'enviar-h264.js'), '--arquivo', path.resolve(raiz, arquivo),
      '--destino', `${host}:${numero}`, '--sessao', String(sessao), '--chave', chave.toString('hex'), '--fps', fps,
      '--repetir', '--perda', perda], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  } else {
    console.error(`[bancada] esperando em ${host}:${numero}, sessao ${sessao}, chave ${chave.toString('hex')}`);
  }

  setTimeout(() => {
    // Os 2 primeiros segundos ficam de fora (keyframe, configure do decoder).
    const estaveis = linhas.slice(2);
    const ultima = linhas[linhas.length - 1] || {};
    const resumo = {
      resumo: true,
      segundos: linhas.length,
      tamanho: ultima.tamanho,
      codec: ultima.codec,
      exibidos_mediana: mediana(estaveis.map((l) => l.exibidos)),
      exibidos_min: Math.min(...estaveis.map((l) => l.exibidos)),
      decodificados_mediana: mediana(estaveis.map((l) => l.decodificados)),
      decoder: ultima.contadores,
      remontagem: ultima.remontagem,
      relatorios_do_exe: eventos.filter((e) => e.evento === 'relatorio').length,
      eventos_do_exe: eventos.filter((e) => e.evento !== 'relatorio').map((e) => e.evento),
    };
    console.log(JSON.stringify(resumo));
    if (emissor && aoVivo) emissor.stdin.write('{"cmd":"parar"}\n');
    else if (emissor) emissor.kill();
    if (janelaAnimada) setTimeout(() => janelaAnimada.kill(), 500);
    setTimeout(() => {
      porta.fechar();
      app.quit();
    }, aoVivo ? 1500 : 200);
  }, (segundos + (aoVivo ? parada : 0)) * 1000);
});

app.on('window-all-closed', () => app.quit());
