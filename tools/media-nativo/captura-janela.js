'use strict';
// Bancada da captura de janela do golive-media (P1.3), sem jogo:
//
//   node tools/media-nativo/captura-janela.js [--fps 60] [--exe caminho]
//
// Abre a janela animada (janela-animada.js) no Electron do projeto, captura
// ela pelo --janela, muda o tamanho no meio e fecha a janela no fim. Confere:
//   - captura perto do FPS da animacao (taxa do monitor), limitada ao --fps;
//   - o pool e recriado e o `tamanho` acompanha a janela nova;
//   - fechar a janela faz o exe sair com 4.
// Imprime as linhas de metricas e um resumo; sai com 1 se algo nao bateu.

const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const raiz = path.join(__dirname, '..', '..');
const arg = (nome, padrao) => {
  const i = process.argv.indexOf(nome);
  return i > 0 ? process.argv[i + 1] : padrao;
};
const fps = Number(arg('--fps', '60'));
const exe = arg('--exe', path.join(raiz, 'build', 'Release', 'golive-media.exe'));
if (!fs.existsSync(exe)) {
  console.error(`golive-media nao encontrado em ${exe}; rode npm run build:native`);
  process.exit(2);
}

const electron = require('electron');
// Roteiro contado da hora em que a janela aparece; a captura comeca ~0,6 s
// depois (criar o dispositivo), entao a troca cai no t=4 e o fechamento no t=8.
const janela = spawn(electron, [path.join(__dirname, 'janela-animada.js'), '--redimensionar', '4', '--fechar', '8'],
  { stdio: ['ignore', 'pipe', 'inherit'] });
const aguardarHwnd = new Promise((resolve, reject) => {
  readline.createInterface({ input: janela.stdout }).on('line', (l) => {
    try {
      const m = JSON.parse(l);
      if (m.hwnd) resolve(m.hwnd);
    } catch { /* outra saida do Electron */ }
  });
  janela.on('exit', () => reject(new Error('a janela animada fechou antes de mostrar o hwnd')));
  setTimeout(() => reject(new Error('a janela animada nao abriu em 20 s')), 20000);
});

(async () => {
  const hwnd = await aguardarHwnd;
  console.log(`janela hwnd=${hwnd}, capturando a ${fps} fps`);
  const media = spawn(exe, ['--janela', hwnd, '--fps', String(fps)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const linhas = [];
  let err = '';
  media.stderr.on('data', (d) => { err += d; });
  readline.createInterface({ input: media.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    linhas.push(m);
    console.log(`t=${m.t} captura=${m.captura} chegada=${m.chegada} tamanho=${m.tamanho} `
      + `idade=${m.idade_ultimo_quadro_ms}ms redim=${m.redimensionamentos}`);
  });
  // Se o exe nao perceber o fechamento, nao fica pendurado.
  const limite = setTimeout(() => media.stdin.write('{"cmd":"parar"}\n'), 20000);
  const codigo = await new Promise((resolve) => { media.on('close', resolve); });
  clearTimeout(limite);
  if (err) process.stdout.write(`stderr: ${err}`);

  // Mediana dos segundos com a janela aberta: o segundo do fechamento (meio
  // segundo sem quadro) nao puxa o numero para baixo.
  const valores = linhas.filter((m) => m.t >= 2).slice(0, -1).map((m) => m.captura).sort((x, y) => x - y);
  const media_ = valores.length ? valores[Math.floor(valores.length / 2)] : 0;
  const tamanhos = [...new Set(linhas.map((m) => m.tamanho).filter(Boolean))];
  const redim = Math.max(0, ...linhas.map((m) => m.redimensionamentos || 0));
  const checagens = [
    [`saiu com 4 ao fechar a janela (saiu com ${codigo})`, codigo === 4],
    [`captura mediana ${media_} fps, entre 45 e ${fps + 1}`, media_ >= Math.min(45, fps * 0.9) && media_ <= fps + 1],
    [`tamanho mudou (${tamanhos.join(' -> ')})`, tamanhos.length >= 2],
    [`pool recriado (${redim}x)`, redim >= 1],
  ];
  let ok = true;
  for (const [texto, passou] of checagens) {
    console.log(`${passou ? 'ok  ' : 'FALHOU'} ${texto}`);
    ok = ok && passou;
  }
  janela.kill();
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e.message);
  janela.kill();
  process.exit(1);
});
