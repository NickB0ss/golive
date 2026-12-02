'use strict';
// Grava uma amostra H.264 com o golive-media, para a bancada do receptor (P2.5):
//
//   node tools/media-nativo/gravar-amostra.js [--tamanho LxA] [--segundos 10] [--fps 60]
//        [--kbps 8000] [--saida lab-out/media-nativo/amostra-1080p60.h264]
//
// Abre a janela animada em tela cheia no monitor principal (ou sem moldura, com --tamanho), por
// cima do que estiver la durante a gravacao, com a faixa de ruido, e grava pelo --janela com um keyframe a
// cada 2 s (para o envio ter para onde pular num PEDIR_KEYFRAME). Confere no fim o tamanho e os
// keyframes do arquivo.

const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { dividirQuadros } = require('./h264');

const raiz = path.join(__dirname, '..', '..');
const arg = (nome, padrao) => {
  const i = process.argv.indexOf(nome);
  return i > 0 ? process.argv[i + 1] : padrao;
};
const tamanho = arg('--tamanho', '1920x1080');
const segundos = Number(arg('--segundos', '10'));
const fps = arg('--fps', '60');
const kbps = arg('--kbps', '8000');
const saida = path.resolve(raiz, arg('--saida', path.join('lab-out', 'media-nativo', 'amostra-1080p60.h264')));
const exe = arg('--exe', path.join(raiz, 'build', 'Release', 'golive-media.exe'));
fs.mkdirSync(path.dirname(saida), { recursive: true });

// Tela cheia: a janela sai no tamanho exato do monitor principal; com outro --tamanho, janela sem
// moldura (o Windows pode encolher para caber acima da barra de tarefas).
const modo = arg('--tamanho') ? ['--sem-moldura', '--tamanho', tamanho] : ['--tela-cheia'];
const janela = spawn(require('electron'), [path.join(__dirname, 'janela-animada.js'), '--ruido', ...modo,
  '--fechar', String(segundos + 15)], { stdio: ['ignore', 'pipe', 'inherit'] });

const hwnd = new Promise((resolve, reject) => {
  readline.createInterface({ input: janela.stdout }).on('line', (l) => {
    try {
      const m = JSON.parse(l);
      if (m.hwnd) resolve(m.hwnd);
    } catch { /* outra saida */ }
  });
  janela.on('exit', () => reject(new Error('a janela fechou antes do hwnd')));
});

(async () => {
  const h = await hwnd;
  // Meio segundo para a janela pintar antes de gravar.
  await new Promise((r) => { setTimeout(r, 500); });
  const media = spawn(exe, ['--janela', h, '--fps', fps, '--kbps', kbps, '--segundos', String(segundos),
    '--saida', saida], { stdio: ['pipe', 'pipe', 'inherit'] });
  readline.createInterface({ input: media.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    console.log(`t=${m.t} captura=${m.captura} encode=${m.encode} saida=${m.saida} kbps=${m.kbps_reais}`);
    if (m.t % 2 === 0) media.stdin.write('{"cmd":"keyframe"}\n');
  });
  const codigo = await new Promise((r) => { media.on('close', r); });
  janela.kill();
  const quadros = dividirQuadros(fs.readFileSync(saida));
  const keys = quadros.filter((q) => q.keyframe).length;
  console.log(`saiu com ${codigo}: ${saida}`);
  console.log(`${quadros.length} quadros, ${keys} keyframes`);
  process.exit(codigo === 0 && keys >= 2 ? 0 : 1);
})().catch((e) => {
  console.error(e.message);
  janela.kill();
  process.exit(1);
});
