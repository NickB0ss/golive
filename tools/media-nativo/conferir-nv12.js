'use strict';
// Bancada da conversao BGRA -> NV12 do golive-media (P1.4), sem jogo:
//
//   node tools/media-nativo/conferir-nv12.js [--altura 0] [--exe caminho]
//
// Abre a janela animada (fundo #111111, quadrado #ee3333), captura 3 s pelo --janela com
// --quadro-nv12, e confere no ultimo quadro gravado:
//   - o tamanho do arquivo bate com o `saida` da metrica;
//   - Y em 16-235 e croma em 16-240 (faixa limitada);
//   - fundo com Y 31 (faixa cheia daria 17) e croma neutro;
//   - o quadrado com a cor do BT.709 (Y 94; o BT.601 daria 108).
// Sai com 1 se algo nao bateu.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { analisarNv12, ycbcr709Limitado } = require('./nv12');

const raiz = path.join(__dirname, '..', '..');
const arg = (nome, padrao) => {
  const i = process.argv.indexOf(nome);
  return i > 0 ? process.argv[i + 1] : padrao;
};
const altura = arg('--altura', '0');
const exe = arg('--exe', path.join(raiz, 'build', 'Release', 'golive-media.exe'));
if (!fs.existsSync(exe)) {
  console.error(`golive-media nao encontrado em ${exe}; rode npm run build:native`);
  process.exit(2);
}
const arquivo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'golive-nv12-')), 'quadro.yuv');

const electron = require('electron');
const janela = spawn(electron, [path.join(__dirname, 'janela-animada.js'), '--fechar', '15'],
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

const dentro = (v, alvo, tol) => v != null && Math.abs(v - alvo) <= tol;

(async () => {
  const hwnd = await aguardarHwnd;
  const media = spawn(exe, ['--janela', hwnd, '--segundos', '3', '--altura', altura, '--quadro-nv12', arquivo],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  const linhas = [];
  readline.createInterface({ input: media.stdout }).on('line', (l) => linhas.push(JSON.parse(l)));
  const codigo = await new Promise((resolve) => { media.on('close', resolve); });
  janela.kill();

  const ultima = linhas[linhas.length - 1] || {};
  console.log(`saiu com ${codigo}; captura=${ultima.captura} conversao=${ultima.conversao} `
    + `p50=${ultima.conversao_ms_p50}ms p95=${ultima.conversao_ms_p95}ms saida=${ultima.saida}`);
  const [l, a] = String(ultima.saida || '0x0').split('x').map(Number);
  const buf = fs.readFileSync(arquivo);
  const r = analisarNv12(buf, l, a, (y, u, v) => v > 190);
  const fundo = ycbcr709Limitado(17, 17, 17);
  const quadrado = ycbcr709Limitado(0xee, 0x33, 0x33);
  console.log(`fundo Y/U/V ${r.fundo.y}/${r.fundo.u}/${r.fundo.v} (esperado ${fundo.y}/${fundo.u}/${fundo.v}); `
    + `quadrado ${r.alvo.y}/${r.alvo.u}/${r.alvo.v} em ${r.alvo.amostras} amostras `
    + `(esperado ${quadrado.y}/${quadrado.u}/${quadrado.v}); faixa Y ${r.faixa.yMin}-${r.faixa.yMax}, `
    + `croma ${r.faixa.cMin}-${r.faixa.cMax}`);

  const checagens = [
    ['saiu com 0', codigo === 0],
    ['arquivo do tamanho da saida', buf.length === l * a * 1.5],
    ['Y dentro de 16-235 e croma dentro de 16-240', r.faixa.yMin >= 16 && r.faixa.yMax <= 235
      && r.faixa.cMin >= 16 && r.faixa.cMax <= 240],
    ['fundo em faixa limitada e neutro', dentro(r.fundo.y, fundo.y, 2) && dentro(r.fundo.u, 128, 2)
      && dentro(r.fundo.v, 128, 2)],
    ['quadrado com a cor do BT.709', r.alvo.amostras > 50 && dentro(r.alvo.y, quadrado.y, 3)
      && dentro(r.alvo.u, quadrado.u, 3) && dentro(r.alvo.v, quadrado.v, 3)],
  ];
  let ok = true;
  for (const [texto, passou] of checagens) {
    console.log(`${passou ? 'ok  ' : 'FALHOU'} ${texto}`);
    ok = ok && passou;
  }
  fs.rmSync(path.dirname(arquivo), { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e.message);
  janela.kill();
  process.exit(1);
});
