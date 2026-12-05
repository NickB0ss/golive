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
    ['--testar-ritmo', '--fps', '30'],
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

test('--testar-ritmo: autoteste do planejador do ritmo de envio passa', (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  const r = spawnSync(exe, ['--testar-ritmo'], { encoding: 'utf8', input: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(linhas(r.stdout)[0]), { ritmo: 'ok' });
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

// Janela animada das bancadas (tools/media-nativo/janela-animada.js) no Electron do projeto: devolve o
// processo e o hwnd para o --janela. Sem o Electron, null (o teste e pulado).
function electronOuNull() {
  try {
    return require('electron');
  } catch {
    return null;
  }
}

async function abrirJanelaAnimada(electron, args) {
  const readline = require('node:readline');
  const janela = spawn(electron, [path.join(raiz, 'tools', 'media-nativo', 'janela-animada.js'), ...args],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  const hwnd = await new Promise((resolve, reject) => {
    readline.createInterface({ input: janela.stdout }).on('line', (l) => {
      try {
        const m = JSON.parse(l);
        if (m.hwnd) resolve(m.hwnd);
      } catch { /* outra saida do Electron */ }
    });
    janela.on('exit', () => reject(new Error('a janela de teste fechou antes de mostrar o hwnd')));
    setTimeout(() => reject(new Error('a janela de teste nao abriu em 20 s')), 20000);
  });
  return { janela, hwnd };
}

// Tela parada (rodada de 03/12/2026): o WGC so entrega quadro quando a imagem muda. Sem quadro novo o exe
// ficava mudo, o vigia de quem assiste (stallwatch.js, 6 s sem quadro exibido e sem RTP) via "congelou" e
// pedia para refazer a conexao a cada 20 s. Como o relay do WebRTC (screenrelay.js, REPETIR_MS), o exe
// recodifica a ultima imagem a cada ~200 ms: ~5 quadros/s com a tela parada.
test('tela parada: o exe repete a ultima imagem (~5 quadros/s codificados sem quadro novo da captura)', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  if (!WIN) return t.skip('so no Windows');
  const electron = electronOuNull();
  if (!electron) return t.skip('sem o Electron para abrir a janela de teste');
  // Anima 3 s e para (o exe so pega o primeiro quadro depois de criar o dispositivo, ~0,6 s ou mais com a
  // maquina carregada); fecha sozinha se o teste cair no meio. Pequena, sem moldura e no canto (0,0): longe
  // do cursor, que entra na captura e geraria quadro novo.
  const { janela, hwnd } = await abrirJanelaAnimada(electron,
    ['--parar', '3', '--fechar', '30', '--sem-moldura', '--tamanho', '320x180']);
  try {
    const filho = spawn(exe, ['--janela', hwnd, '--segundos', '8', '--fps', '60', '--kbps', '2000'],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    filho.stdout.on('data', (d) => { out += d; });
    filho.stderr.on('data', (d) => { err += d; });
    const codigo = await new Promise((resolve) => { filho.on('close', resolve); });
    assert.equal(codigo, 0, err);
    const ms = linhas(out).map((l) => JSON.parse(l));
    const resumo = JSON.stringify(ms.map((m) => [m.t, m.captura, m.encode]));
    // Sem imagem nenhuma ainda nao ha o que repetir: conta do segundo seguinte ao primeiro quadro.
    const primeiro = ms.findIndex((m) => m.encode > 0);
    assert.ok(primeiro >= 0, `nenhum quadro codificado: ${resumo}`);
    // A janela para por volta do t=3. Depois disso, quadro novo da captura so vem do cursor (a captura
    // inclui o cursor) passando por cima dela; nunca pode passar um segundo com menos de ~5 codificados.
    const depois = ms.slice(primeiro + 1);
    assert.ok(depois.filter((m) => m.captura <= 2).length >= 2, `a janela devia ter ficado parada: ${resumo}`);
    assert.ok(depois.every((m) => m.encode >= 3), `tela parada sem repeticao: ${resumo}`);
    // Sem quadro novo nenhum, so a repeticao: ~5 por segundo, nao a taxa cheia.
    assert.ok(depois.filter((m) => m.captura === 0).every((m) => m.encode <= 7), `repeticao demais: ${resumo}`);
  } finally {
    janela.kill();
  }
});

// Tela ja parada quando o exe abre (quem comeca a assistir uma tela parada): o WGC entrega um quadro so, logo
// depois do StartCapture, e o encoder recem-criado ainda nao aceita entrada (o MFT assincrono so pede entrada
// depois). Ate 04/12/2026 esse quadro era descartado: zero quadros codificados, e quem assistia caia no WebRTC
// em 5 s. Agora ele fica pendente ate o encoder aceitar, e dai vale a repeticao de ~5 quadros/s.
test('tela ja parada ao abrir: o unico quadro da captura e codificado e repetido', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  if (!WIN) return t.skip('so no Windows');
  const electron = electronOuNull();
  if (!electron) return t.skip('sem o Electron para abrir a janela de teste');
  const { janela, hwnd } = await abrirJanelaAnimada(electron,
    ['--parar', '0.5', '--fechar', '30', '--sem-moldura', '--tamanho', '320x180']);
  try {
    await new Promise((r) => { setTimeout(r, 3000); }); // parada ha ~2,5 s quando o exe abre
    const filho = spawn(exe, ['--janela', hwnd, '--segundos', '4', '--fps', '60', '--kbps', '2000'],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    filho.stdout.on('data', (d) => { out += d; });
    filho.stderr.on('data', (d) => { err += d; });
    const codigo = await new Promise((resolve) => { filho.on('close', resolve); });
    assert.equal(codigo, 0, err);
    const ms = linhas(out).map((l) => JSON.parse(l));
    const resumo = JSON.stringify(ms.map((m) => [m.t, m.captura, m.encode]));
    // Com a suite inteira rodando outra janela pode passar por cima da de teste num segundo ou outro: a
    // repeticao so e conferida nos segundos em que ela ficou parada, e eles tem de ser a maioria.
    assert.ok(ms[0].captura <= 2, `a janela devia estar parada quando o exe abriu: ${resumo}`);
    assert.ok(ms[0].encode >= 1, `o primeiro quadro nao foi codificado no 1o segundo: ${resumo}`);
    const parados = ms.slice(1).filter((m) => m.captura <= 2);
    assert.ok(parados.length >= 2, `a janela devia ter ficado parada: ${resumo}`);
    assert.ok(parados.every((m) => m.encode >= 3), `tela parada sem repeticao: ${resumo}`);
  } finally {
    janela.kill();
  }
});

// Ritmo do envio (rodada de 03/12/2026): cada quadro saia inteiro em ~2 ms. Um keyframe 1080p virava uma
// rajada de ~1 Gbps, que estoura a fila do Wi-Fi ou do modem (Radmin pela internet): perda de 5-40 % mesmo
// com a taxa no piso. O exe agora espalha os pacotes de cada quadro pela taxa alvo (com teto de tempo por
// quadro, abaixo dos 100 ms que quem recebe espera um quadro incompleto, VENCIMENTO_QUADRO_MS).
test('ritmo: keyframe espalhado (>= 30 ms) e nenhum quadro com mais de 60 ms do 1o ao ultimo pacote', async (t) => {
  if (!exe) return t.skip(SEM_BINARIO);
  if (!WIN) return t.skip('so no Windows');
  const electron = electronOuNull();
  if (!electron) return t.skip('sem o Electron para abrir a janela de teste');
  const crypto = require('node:crypto');
  const dgram = require('node:dgram');
  const { PortaVideo } = require('../../src/main/videonativo/porta');
  // Cada datagrama que chega: hora, tamanho, tipo (1 VIDEO, 2 FEC) e numero do quadro (cabecalho, 4.2).
  const chegadas = [];
  let inteiros = 0;
  const porta = new PortaVideo({
    criarSocket: (tipo) => {
      const s = dgram.createSocket({ type: tipo });
      s.on('message', (b) => chegadas.push({
        em: performance.now(), n: b.length, tipo: b[3], quadro: b.readUInt32BE(16),
      }));
      return s;
    },
    aoQuadro: () => { inteiros += 1; },
  });
  const numero = await porta.abrir({ host: '127.0.0.1' });
  const sessao = crypto.randomInt(1, 0xffffffff);
  const chave = crypto.randomBytes(32);
  porta.abrirSessao({ sessao, chave, origem: 'teste' });
  // Ruido num quarto da janela: o keyframe fica grande (~50-150 KB), como o de um jogo.
  const { janela, hwnd } = await abrirJanelaAnimada(electron, ['--ruido', '--tamanho', '1280x720', '--fechar', '40']);
  try {
    const filho = spawn(exe, ['--janela', hwnd, '--segundos', '6', '--fps', '60', '--kbps', '4000'],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    filho.stderr.on('data', (d) => { err += d; });
    filho.stdout.resume();
    filho.stdin.write(`${JSON.stringify({ cmd: 'sessao', sessao, chave: chave.toString('hex'),
      destino: `127.0.0.1:${numero}`, fecN: 10 })}
`);
    const codigo = await new Promise((resolve) => { filho.on('close', resolve); });
    assert.equal(codigo, 0, err);
  } finally {
    janela.kill();
    porta.fechar();
  }
  const quadros = new Map();
  for (const c of chegadas) {
    if (c.tipo !== 1 && c.tipo !== 2) continue;
    const q = quadros.get(c.quadro) || { bytes: 0, de: c.em, ate: c.em };
    q.bytes += c.n;
    q.ate = c.em;
    quadros.set(c.quadro, q);
  }
  assert.ok(inteiros > 30, `poucos quadros inteiros: ${inteiros}`);
  const lista = [...quadros.entries()].map(([quadro, q]) => ({
    quadro, kb: Math.round(q.bytes / 1024), ms: +(q.ate - q.de).toFixed(1),
  }));
  const maior = lista.reduce((a, b) => (b.kb > a.kb ? b : a));
  const resumo = JSON.stringify({ maior, maisLentos: [...lista].sort((a, b) => b.ms - a.ms).slice(0, 5) });
  assert.ok(maior.kb >= 40, `o maior quadro devia ser um keyframe grande: ${resumo}`);
  // A 4000 kbps o ritmo e ~10 Mbps: ~127 KB levariam ~100 ms, e o teto por quadro e 40 ms. Antes: ~9 ms
  // (~114 Mbps, so o custo de selar e mandar cada pacote).
  assert.ok(maior.ms >= 30, `keyframe em rajada: ${resumo}`);
  assert.ok(lista.every((q) => q.ms <= 60), `quadro espalhado demais: ${resumo}`);
});
