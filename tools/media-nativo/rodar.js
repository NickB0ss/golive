'use strict';
// Rodada de bancada do golive-media (P1.6/P1.7): sobe o exe, guarda as linhas de metricas e grava
// o resumo da rodada, sem intervencao.
//
//   node tools/media-nativo/rodar.js [--rotulo dbd-1080p] [--segundos 300]
//        [--janela-titulo "Dead by Daylight" | --janela <hwnd> | --monitor <n>]
//        [--fps 60] [--kbps 6000] [--altura 0] [--prioridade-gpu high] [--saida arquivo.h264]
//        [--exe caminho] [--pasta lab-out/media-nativo]
//
// Grava em <pasta>/<data>-<rotulo>.jsonl (as linhas cruas) e <data>-<rotulo>.json (o resumo de
// resumo.js, com o portao do P1.7). Ctrl+C para a rodada antes e ainda grava o resumo.
// --janela-titulo acha a primeira janela principal cujo titulo contem o texto (Get-Process).
// Sai com o codigo do exe (0 quando a rodada terminou normalmente, passe ou nao no portao).

const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const { resumirRodada } = require('./resumo');

const raiz = path.join(__dirname, '..', '..');
const argv = process.argv.slice(2);
const arg = (nome, padrao) => {
  const i = argv.indexOf(nome);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : padrao;
};

const rotulo = String(arg('--rotulo', 'rodada')).replace(/[^\w.-]+/g, '-');
const segundos = Number(arg('--segundos', '300'));
const exe = arg('--exe', path.join(raiz, 'build', 'Release', 'golive-media.exe'));
const pasta = path.resolve(raiz, arg('--pasta', path.join('lab-out', 'media-nativo')));

/** HWND da primeira janela principal com `titulo` no nome, ou null. O texto vai por variavel de
 * ambiente, nunca montado dentro do comando. */
function hwndPorTitulo(titulo) {
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like ("*" + $env:GOLIVE_TITULO + "*") } '
    + '| Select-Object -First 1 | ForEach-Object { "$($_.MainWindowHandle)`t$($_.MainWindowTitle)" }'],
  { encoding: 'utf8', env: { ...process.env, GOLIVE_TITULO: titulo } });
  const [hwnd, nome] = (r.stdout || '').trim().split('\t');
  return /^\d+$/.test(hwnd || '') ? { hwnd, nome } : null;
}

function argumentosDoExe() {
  const a = ['--segundos', String(segundos)];
  const titulo = arg('--janela-titulo');
  if (titulo) {
    const achada = hwndPorTitulo(titulo);
    if (!achada) {
      console.error(`nenhuma janela com "${titulo}" no titulo`);
      process.exit(2);
    }
    console.log(`janela: "${achada.nome}" (hwnd ${achada.hwnd})`);
    a.push('--janela', achada.hwnd);
  } else if (arg('--janela')) {
    a.push('--janela', arg('--janela'));
  } else if (arg('--monitor')) {
    a.push('--monitor', arg('--monitor'));
  }
  for (const nome of ['--fps', '--kbps', '--altura', '--prioridade-gpu', '--saida']) {
    if (arg(nome) != null) a.push(nome, arg(nome));
  }
  return a;
}

function main() {
  if (!fs.existsSync(exe)) {
    console.error(`golive-media nao encontrado em ${exe}; rode npm run build:native`);
    process.exit(2);
  }
  if (!(segundos > 0)) {
    console.error('--segundos precisa ser maior que 0');
    process.exit(2);
  }
  const args = argumentosDoExe();
  fs.mkdirSync(pasta, { recursive: true });
  const inicio = new Date();
  // Hora local no nome, para casar com o relogio de quem rodou (e com os logs do app).
  const p2 = (n) => String(n).padStart(2, '0');
  const carimbo = `${inicio.getFullYear()}-${p2(inicio.getMonth() + 1)}-${p2(inicio.getDate())}`
    + `_${p2(inicio.getHours())}${p2(inicio.getMinutes())}${p2(inicio.getSeconds())}`;
  const base = path.join(pasta, `${carimbo}-${rotulo}`);
  const cru = fs.createWriteStream(`${base}.jsonl`);

  console.log(`golive-media ${args.join(' ')}`);
  const media = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const linhas = [];
  let avisos = '';
  media.stderr.on('data', (d) => {
    avisos += d;
    process.stderr.write(d);
  });
  readline.createInterface({ input: media.stdout }).on('line', (l) => {
    cru.write(`${l}\n`);
    let m;
    try {
      m = JSON.parse(l);
    } catch {
      return;
    }
    linhas.push(m);
    if (m.t % 10 === 0 || m.t === 1) {
      console.log(`t=${m.t}s captura=${m.captura} encode=${m.encode} encode_p95=${m.encode_ms_p95}ms `
        + `conv_p95=${m.conversao_ms_p95}ms kbps=${m.kbps_reais} saida=${m.saida} descartados=${m.descartados}`);
    }
  });
  // Ctrl+C: pede ao exe para parar (ele drena o encoder) e o resumo sai mesmo assim.
  process.on('SIGINT', () => {
    console.log('\nparando a rodada...');
    media.stdin.write('{"cmd":"parar"}\n');
  });

  media.on('close', (codigo) => {
    cru.end();
    const resumo = {
      rotulo,
      inicio: inicio.toISOString(),
      argumentos: args,
      codigo_saida: codigo,
      avisos: avisos.trim() ? avisos.trim().split(/\r?\n/) : [],
      ...resumirRodada(linhas),
    };
    fs.writeFileSync(`${base}.json`, `${JSON.stringify(resumo, null, 2)}\n`);
    const f = resumo.fps.encode;
    console.log(`\n${resumo.segundos} s, saida ${resumo.saida}, ${resumo.encoder}`);
    if (f) console.log(`encode fps: media ${f.media}, p5 ${f.p5}, min ${f.min}`);
    if (resumo.encode_ms) {
      console.log(`encode ms: mediana ${resumo.encode_ms.mediana_p50}, p95 ${resumo.encode_ms.p95_dos_p95}`);
    }
    if (resumo.conversao_ms) {
      console.log(`conversao ms: mediana ${resumo.conversao_ms.mediana_p50}, p95 ${resumo.conversao_ms.p95_dos_p95}`);
    }
    console.log(`minutos: ${resumo.minutos.map((x) => `${x.minuto}:${x.encode_fps}${x.abaixo ? '!' : ''}`).join(' ')}`);
    console.log(`portao P1.7: ${resumo.portao.passou ? 'PASSOU' : `nao passou (${resumo.portao.motivos.join('; ')})`}`);
    console.log(`resumo: ${base}.json`);
    process.exit(codigo ?? 1);
  });
}

main();
