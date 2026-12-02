'use strict';
// Testa o golive-media compilado. Procura o binario em GOLIVE_MEDIA_EXE e em build/Release/ (stdin fica
// aberto, como no uso real); sem binario, os testes sao pulados (o CI so de JS nao compila C++).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const raiz = path.join(__dirname, '..', '..');
const nome = process.platform === 'win32' ? 'golive-media.exe' : 'golive-media';
const candidatos = [process.env.GOLIVE_MEDIA_EXE, path.join(raiz, 'build', 'Release', nome)].filter(Boolean);
const exe = candidatos.find((f) => fs.existsSync(f));
const SEM_BINARIO = `golive-media nao compilado (procurado em: ${candidatos.join(', ')}); rode npm run build:native`;

const linhas = (s) => s.split('\n').filter(Boolean);

test('--segundos 2 sai com 0 e imprime exatamente 2 linhas JSON (t=1 e t=2)', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  const filho = spawn(exe, ['--segundos', '2', '--fps', '30', '--kbps', '4000'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  filho.stdout.on('data', (d) => { out += d; });
  const codigo = await new Promise((resolve) => filho.on('close', resolve));
  assert.equal(codigo, 0);
  const ms = linhas(out).map((l) => JSON.parse(l));
  assert.deepEqual(ms.map((m) => m.t), [1, 2]);
  assert.ok(ms.every((m) => m.fps_alvo === 30 && m.kbps_alvo === 4000));
  if (process.platform === 'win32') {
    // P1.3: captura WGC do monitor 0. A tela parada pode dar 0 fps, mas o numero existe e respeita o teto.
    // Num segundo isolado o teto por prazo deixa passar ate fps+2 (aceita meio intervalo adiantado); a
    // media longa fica no teto (medido: 29..32 por segundo a 30 fps).
    assert.ok(ms.every((m) => typeof m.captura === 'number' && m.captura <= 32 && m.redimensionamentos === 0),
      JSON.stringify(ms.map((m) => [m.captura, m.redimensionamentos])));
  } else {
    assert.ok(ms.every((m) => m.captura === null && m.tamanho === null));
  }
});

test('parar pelo stdin encerra rapido com 0', (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  const ini = Date.now();
  const r = spawnSync(exe, ['--segundos', '10'], { encoding: 'utf8', input: '{"cmd":"parar"}\n' });
  assert.equal(r.status, 0);
  // Folga para criar o dispositivo D3D11 (P1.2): ~0,6 s sozinho, ate ~4 s com a suite inteira rodando.
  // Sem o `parar` o exe ficaria os 10 s.
  assert.ok(Date.now() - ini < 8000);
  assert.equal(linhas(r.stdout).length, 0);
});

test('kbps muda a metrica; comando invalido avisa no stderr e segue', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  const filho = spawn(exe, ['--segundos', '3'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  filho.stdout.on('data', (d) => { out += d; });
  filho.stderr.on('data', (d) => { err += d; });
  filho.stdin.write('nao e json\n{"cmd":"voar"}\n{"cmd":"keyframe"}\n{ "cmd" : "kbps" , "valor" : 8000 }\n');
  const codigo = await new Promise((resolve) => filho.on('close', resolve));
  assert.equal(codigo, 0);
  const ms = linhas(out).map((l) => JSON.parse(l));
  assert.equal(ms.length, 3);
  assert.ok(ms.every((m) => m.kbps_alvo === 8000));
  assert.equal(linhas(err).length, 2);
});

test('EOF no stdin encerra com 0', (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  const r = spawnSync(exe, [], { encoding: 'utf8', input: '' });
  assert.equal(r.status, 0);
});

test('argumentos invalidos saem com 2 e mensagem no stderr', (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  const casos = [
    ['--fps', '0'], ['--fps', 'abc'], ['--kbps', '99'], ['--janela', 'xyz'], ['--monitor', '-1'],
    ['--janela', '123', '--monitor', '0'], ['--segundos'], ['--nada'], ['--prioridade-gpu', 'alta'],
    ['--altura', '100'], ['--altura', '5000'], ['--altura', 'x'], ['--quadro-nv12', ''], ['--testar-annexb', '--fps', '30'],
  ];
  for (const args of casos) {
    const r = spawnSync(exe, args, { encoding: 'utf8', input: '' });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /golive-media: /);
    assert.equal(r.stdout, '');
  }
});

// P1.2: dispositivo D3D11. So no Windows; fora dele o campo `gpu` e null.
const WIN = process.platform === 'win32';
const umaLinha = async (args) => {
  const filho = spawn(exe, ['--segundos', '1', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  filho.stdout.on('data', (d) => { out += d; });
  filho.stderr.on('data', (d) => { err += d; });
  const codigo = await new Promise((resolve) => filho.on('close', resolve));
  return { codigo, err, m: linhas(out).map((l) => JSON.parse(l))[0] };
};

test('gpu: adaptador do monitor, prioridade high (4), thread 7 e multithread', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  const { codigo, m } = await umaLinha([]);
  assert.equal(codigo, 0);
  if (!WIN) return assert.equal(m.gpu, null);
  assert.equal(typeof m.gpu.adaptador, 'string');
  assert.ok(m.gpu.adaptador.length > 0);
  assert.match(m.gpu.luid, /^[0-9a-f]{16}$/);
  assert.ok(['b000', 'b100'].includes(m.gpu.nivel), m.gpu.nivel);
  assert.ok(m.gpu.monitores >= 1);
  assert.equal(m.gpu.prioridade, 4);
  assert.equal(m.gpu.thread, 7);
  assert.equal(m.gpu.multithread, true);
});

test('gpu: --prioridade-gpu off nao mexe (normal, thread 0)', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  if (!WIN) return t.skip('so no Windows');
  const { codigo, m } = await umaLinha(['--prioridade-gpu', 'off']);
  assert.equal(codigo, 0);
  assert.equal(m.gpu.prioridade, 2);
  assert.equal(m.gpu.thread, 0);
});

test('gpu: todos os monitores enumerados abrem dispositivo no adaptador de cada um', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  if (!WIN) return t.skip('so no Windows');
  const { m } = await umaLinha([]);
  for (let i = 0; i < m.gpu.monitores; i += 1) {
    const r = await umaLinha(['--monitor', String(i)]);
    assert.equal(r.codigo, 0, `monitor ${i}: ${r.err}`);
    assert.ok(r.m.gpu.adaptador.length > 0);
  }
});

test('origem inexistente sai com 4 e mensagem no stderr', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  if (!WIN) return t.skip('so no Windows');
  for (const args of [['--monitor', '64'], ['--janela', '1']]) {
    const r = spawnSync(exe, [...args, '--segundos', '1'], { encoding: 'utf8', input: '' });
    assert.equal(r.status, 4, args.join(' '));
    assert.match(r.stderr, /golive-media: .*inexistente/);
    assert.equal(r.stdout, '');
  }
});

test('--listar-monitores: uma linha JSON com indice, nome e retangulo de cada monitor', (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  const r = spawnSync(exe, ['--listar-monitores'], { encoding: 'utf8', input: '' });
  assert.equal(r.status, 0);
  const ls = linhas(r.stdout);
  assert.equal(ls.length, 1);
  const { monitores } = JSON.parse(ls[0]);
  assert.ok(Array.isArray(monitores));
  if (!WIN) return assert.equal(monitores.length, 0);
  assert.ok(monitores.length >= 1);
  assert.deepEqual(monitores.map((m) => m.indice), monitores.map((_, i) => i));
  assert.equal(monitores.filter((m) => m.principal).length, 1);
  for (const m of monitores) {
    assert.ok(m.nome.startsWith('\\\\.\\') && /DISPLAY\d+$/.test(m.nome), m.nome);
    assert.ok(m.largura > 0 && m.altura > 0);
  }
  // Com outros argumentos e erro de uso.
  assert.equal(spawnSync(exe, ['--listar-monitores', '--fps', '30'], { encoding: 'utf8', input: '' }).status, 2);
});

// P1.4: conversao BGRA -> NV12. As cores sao conferidas pela bancada tools/media-nativo/conferir-nv12.js
// (precisa de uma janela animada); aqui, o tamanho de saida, as metricas e o arquivo do --quadro-nv12.
test('conversao: --altura 360 reduz proporcional e par, e o --quadro-nv12 tem o tamanho NV12', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  if (!WIN) return t.skip('so no Windows');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'golive-media-'));
  const arquivo = path.join(dir, 'q.yuv');
  try {
    const lista = spawnSync(exe, ['--listar-monitores'], { encoding: 'utf8', input: '' });
    const mon0 = JSON.parse(linhas(lista.stdout)[0]).monitores[0];
    const filho = spawn(exe, ['--segundos', '2', '--altura', '360', '--quadro-nv12', arquivo],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    filho.stdout.on('data', (d) => { out += d; });
    filho.stderr.on('data', (d) => { err += d; });
    const codigo = await new Promise((resolve) => { filho.on('close', resolve); });
    const ms = linhas(out).map((l) => JSON.parse(l));
    const ultima = ms[ms.length - 1];
    if (ultima.captura === 0 && ultima.saida === null) {
      // Tela parada desde o inicio: nenhum quadro para converter, e o despejo sai com 8.
      assert.equal(codigo, 8, err);
      return;
    }
    assert.equal(codigo, 0, err);
    const [l, a] = ultima.saida.split('x').map(Number);
    assert.equal(a, 360);
    assert.equal(l % 2, 0);
    // Proporcional ao monitor 0 (a origem padrao), arredondado para par.
    assert.equal(l, Math.round((mon0.largura * 360) / mon0.altura) & ~1);
    assert.ok(ms.every((m) => typeof m.conversao === 'number' && m.descartados >= 0));
    assert.equal(fs.statSync(arquivo).size, l * a * 1.5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('conversao: sem --altura a saida tem o tamanho da captura (par)', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  if (!WIN) return t.skip('so no Windows');
  // Duas linhas: no 1o segundo o encoder ainda sobe e, desde o P1.5, so se converte quando ele
  // pede quadro, entao `saida` pode vir nula ali.
  const filho = spawn(exe, ['--segundos', '2'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  filho.stdout.on('data', (d) => { out += d; });
  await new Promise((resolve) => { filho.on('close', resolve); });
  const m = linhas(out).map((l) => JSON.parse(l)).at(-1);
  if (m.tamanho === null || m.saida === null) return; // tela parada: sem quadro para converter
  const [cl, ca] = m.tamanho.split('x').map(Number);
  assert.equal(m.saida, `${cl & ~1}x${ca & ~1}`);
});

// P1.5: encoder H.264. A bancada tools/media-nativo/conferir-h264.js confere keyframe sob pedido, taxa ao vivo,
// troca de tamanho e decodificacao pelo ffmpeg; aqui, o autoteste do Annex B e um encode curto do monitor.
test('--testar-annexb: autoteste do Annex B (SPS/PPS na frente de IDR) passa', (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  const r = spawnSync(exe, ['--testar-annexb'], { encoding: 'utf8', input: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(linhas(r.stdout)[0]), { annexb: 'ok' });
});

test('encode: --saida grava H.264 que comeca com SPS, PPS e IDR, e as metricas do encoder existem', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  if (!WIN) return t.skip('so no Windows');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'golive-media-'));
  const arquivo = path.join(dir, 's.h264');
  try {
    const filho = spawn(exe, ['--segundos', '2', '--saida', arquivo], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    filho.stdout.on('data', (d) => { out += d; });
    filho.stderr.on('data', (d) => { err += d; });
    const codigo = await new Promise((resolve) => { filho.on('close', resolve); });
    assert.equal(codigo, 0, err);
    const ms = linhas(out).map((l) => JSON.parse(l));
    assert.ok(ms.every((m) => typeof m.encoder === 'string' && m.encoder.length > 0 && typeof m.encode === 'number'
      && typeof m.kbps_reais === 'number' && m.perdidos === 0));
    const ultima = ms[ms.length - 1];
    if (ultima.encode === 0 && ms.every((m) => m.captura === 0)) return; // tela parada: nada para codificar
    // Primeiras NALs do arquivo: SPS (7), PPS (8) e a fatia IDR (5), nessa ordem.
    const buf = fs.readFileSync(arquivo);
    const tipos = [];
    for (let i = 0; i + 3 < buf.length && tipos.length < 3; i += 1) {
      if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
        const tipo = buf[i + 3] & 0x1f;
        if (tipo !== 9 && tipo !== 6) tipos.push(tipo); // pula AUD e SEI
        i += 3;
      }
    }
    assert.deepEqual(tipos, [7, 8, 5]);
    assert.ok(ultima.keyframes >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
