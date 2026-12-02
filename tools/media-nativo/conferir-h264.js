'use strict';
// Bancada do encoder H.264 do golive-media (P1.5), sem jogo:
//
//   node tools/media-nativo/conferir-h264.js [--fps 60] [--exe caminho]
//
// Abre a janela animada com a faixa de ruido (para o encoder precisar de taxa), grava pelo
// --janela com --saida, e no meio: t=2 pede keyframe, t=3 baixa a taxa de 6000 para 2000 kbps,
// a janela muda de tamanho uns 10 s depois de abrir (o encoder e recriado), t=12 manda parar.
// Depois confere:
//   - saida 0, encode perto do teto de FPS, encode_ms p95 < 8 ms (criterio do P1.5);
//   - keyframe sob pedido (>= 2 IDR antes da troca de tamanho) e a taxa acompanhando o pedido;
//   - no arquivo: todo IDR com SPS e PPS na frente, nenhum quadro B, os dois tamanhos;
//   - com ffmpeg/ffprobe no PATH (so ferramenta de bancada): decodifica sem erro, cor BT.709
//     limitada sinalizada, e o primeiro quadro decodificado tem o fundo #111111 e o quadrado
//     vermelho.
// Sai com 1 se algo nao bateu.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const { acharNals, unidadesDeAcesso } = require('./h264');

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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'golive-h264-'));
const arquivo = path.join(dir, 'saida.h264');

const electron = require('electron');
const janela = spawn(electron, [path.join(__dirname, 'janela-animada.js'), '--ruido', '--redimensionar', '10', '--fechar', '30'],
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

const mediana = (v) => {
  const s = v.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const temFfmpeg = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).status === 0;

(async () => {
  const hwnd = await aguardarHwnd;
  const media = spawn(exe, ['--janela', hwnd, '--fps', String(fps), '--kbps', '6000', '--saida', arquivo],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  const linhas = [];
  let err = '';
  media.stderr.on('data', (d) => { err += d; });
  readline.createInterface({ input: media.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    linhas.push(m);
    console.log(`t=${m.t} cap=${m.captura} enc=${m.encode} p50=${m.encode_ms_p50} p95=${m.encode_ms_p95} `
      + `kbps=${m.kbps_reais} kf=${m.keyframes} sps+=${m.sps_inseridos} recriado=${m.recriacoes} `
      + `saida=${m.saida} desc=${m.descartados}`);
    if (m.t === 2) media.stdin.write('{"cmd":"keyframe"}\n');
    if (m.t === 3) media.stdin.write('{"cmd":"kbps","valor":2000}\n');
    if (m.t === 12) media.stdin.write('{"cmd":"parar"}\n');
  });
  const codigo = await new Promise((resolve) => { media.on('close', resolve); });
  janela.kill();
  if (err) process.stdout.write(`stderr: ${err}`);

  const em = (t) => linhas.find((m) => m.t === t) || {};
  const estaveis = linhas.filter((m) => m.t >= 2 && m.t <= 5);
  const p95 = Math.max(...estaveis.map((m) => m.encode_ms_p95 ?? Infinity));
  const encMed = mediana(estaveis.map((m) => m.encode));
  const kbpsAntes = mediana([em(1).kbps_reais, em(2).kbps_reais]);
  // t=4 ainda mistura o segundo do pedido; t=5..6 ja e so a taxa nova.
  const kbpsDepois = mediana([em(5).kbps_reais, em(6).kbps_reais]);
  const ultima = linhas[linhas.length - 1] || {};

  const buf = fs.readFileSync(arquivo);
  const unidades = unidadesDeAcesso(acharNals(buf));
  const idrs = unidades.filter((u) => u.idr);
  const checagens = [
    [`saiu com 0 (saiu com ${codigo})`, codigo === 0],
    [`encode mediano ${encMed} fps (t=2..5), perto de ${fps}`, encMed >= Math.min(45, fps * 0.9)],
    [`encode_ms p95 maximo ${p95} ms (t=2..5), < 8`, p95 < 8],
    [`keyframe sob pedido: ${em(3).keyframes} IDR ate t=3`, em(3).keyframes >= 2 && em(3).recriacoes === 0],
    [`taxa ${kbpsAntes} kbps -> ${kbpsDepois} kbps depois do pedido de 2000`,
      kbpsAntes > 4000 && kbpsAntes < 8000 && kbpsDepois > 1000 && kbpsDepois < 3000],
    [`encoder recriado na troca de tamanho (${ultima.recriacoes}x)`, ultima.recriacoes >= 1],
    [`${idrs.length} IDR no arquivo, todos com SPS e PPS`, idrs.length >= 3 && idrs.every((u) => u.sps && u.pps)],
    [`${unidades.length} quadros no arquivo, o primeiro e IDR`, unidades.length > fps * 5 && unidades[0]?.idr === true],
  ];

  if (temFfmpeg) {
    // compact: "width=802|height=658|pict_type=I" (o ffprobe escolhe a ordem dos campos).
    const quadros = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'frame=pict_type,width,height',
      '-of', 'compact=p=0', arquivo], { encoding: 'utf8', maxBuffer: 64 << 20 }).stdout.trim().split('\n')
      .map((q) => Object.fromEntries(q.trim().split('|').map((kv) => kv.split('='))));
    const tipos = new Set(quadros.map((q) => q.pict_type));
    const tamanhos = [...new Set(quadros.map((q) => `${q.width}x${q.height}`))];
    const fluxo = spawnSync('ffprobe', ['-v', 'error', '-show_entries',
      'stream=color_range,color_space,profile', '-of', 'default=nw=1', arquivo], { encoding: 'utf8' }).stdout;
    const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', arquivo, '-f', 'null', '-'], { encoding: 'utf8' });
    const [l, a] = tamanhos[0].split('x').map(Number);
    const rgb = spawnSync('ffmpeg', ['-v', 'error', '-i', arquivo, '-frames:v', '1', '-f', 'rawvideo',
      '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 << 20 }).stdout;
    let fundo = 0;
    let vermelho = 0;
    for (let i = 0; i + 2 < rgb.length; i += 3) {
      const [r, g, bb] = [rgb[i], rgb[i + 1], rgb[i + 2]];
      if (Math.abs(r - 17) <= 4 && Math.abs(g - 17) <= 4 && Math.abs(bb - 17) <= 4) fundo += 1;
      if (Math.abs(r - 0xee) <= 12 && Math.abs(g - 0x33) <= 12 && Math.abs(bb - 0x33) <= 12) vermelho += 1;
    }
    checagens.push(
      [`ffmpeg decodifica sem erro${decode.stderr ? `: ${decode.stderr.split('\n')[0]}` : ''}`,
        decode.status === 0 && !decode.stderr.trim()],
      [`tipos de quadro ${[...tipos].join(',')} (sem B)`, !tipos.has('B')],
      [`tamanhos no arquivo: ${tamanhos.join(', ')}`, tamanhos.length >= 2],
      [`cor sinalizada: ${fluxo.trim().split('\n').join(' ')}`, /color_range=tv/.test(fluxo) && /color_space=bt709/.test(fluxo)],
      [`1o quadro ${l}x${a}: ${Math.round((100 * fundo) / (l * a))}% fundo #111111, ${vermelho} px do quadrado`,
        rgb.length === l * a * 3 && fundo > l * a * 0.4 && vermelho > 2000], // a faixa de ruido ocupa o quarto de baixo
    );
  } else {
    console.log('(ffmpeg/ffprobe fora do PATH: pulei a decodificacao e a cor)');
  }

  let ok = true;
  for (const [texto, passou] of checagens) {
    console.log(`${passou ? 'ok  ' : 'FALHOU'} ${texto}`);
    ok = ok && passou;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e.stack || e.message);
  janela.kill();
  process.exit(1);
});
