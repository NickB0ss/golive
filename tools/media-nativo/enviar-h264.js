'use strict';
// Emissor de bancada do video nativo (P2.5): manda um .h264 gravado pelo golive-media pelo
// protocolo UDP de verdade (spec 2026-11-25-protocolo-video-nativo.md), no lugar do exe ao vivo.
//
//   node tools/media-nativo/enviar-h264.js --arquivo a.h264 --destino 127.0.0.1:9020
//        --sessao <n> --chave <64 hex> [--fps 60] [--segundos 0] [--repetir] [--fecN 10]
//        [--perda 0.02] [--kbps 8000]
//
// - OLA a cada 250 ms ate o OLA de volta, e so entao VIDEO (5.6); depois OLA a cada 1 s.
// - Um quadro do arquivo a cada 1/fps, fragmentado com FEC (fragmentarQuadro), numeracao sem buracos.
// - NACK: reenvia pelo BufferReenvio (5.3). PEDIR_KEYFRAME: pula para o proximo keyframe do arquivo
//   (o primeiro, se nao houver outro a frente). O primeiro quadro mandado e sempre keyframe.
// - --perda: descarta de proposito essa fracao dos VIDEO/FEC de ida (nunca reenvio), para ver o NACK
//   e o FEC trabalharem.
// - Fim (fim do arquivo sem --repetir, --segundos, Ctrl+C ou TCHAU do receptor): TCHAU 3 vezes.
// stdout: uma linha JSON por segundo com o que saiu e o ultimo RELATORIO recebido.
// Os quadros vao em rajada (sem o espalhamento de ~2 ms do exe): para bancada local isso basta.

const fs = require('node:fs');
const dgram = require('node:dgram');
const path = require('node:path');
const raiz = path.join(__dirname, '..', '..');
const C = require(path.join(raiz, 'src', 'main', 'videonativo', 'constantes'));
const { montarDatagrama, fragmentarQuadro, payloadOla, payloadTchau, Verificador } = require(
  path.join(raiz, 'src', 'main', 'videonativo', 'pacote'));
const { BufferReenvio } = require(path.join(raiz, 'src', 'main', 'videonativo', 'reenvio'));
const { dividirQuadros } = require('./h264');

const { TIPO } = C;
const argv = process.argv.slice(2);
const arg = (nome, padrao) => {
  const i = argv.indexOf(nome);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : padrao;
};

function falhar(msg) {
  console.error(`enviar-h264: ${msg}`);
  process.exit(2);
}

const arquivo = arg('--arquivo');
const destino = arg('--destino');
const sessao = Number(arg('--sessao'));
const chave = Buffer.from(String(arg('--chave', '')), 'hex');
const fps = Number(arg('--fps', '60'));
const segundos = Number(arg('--segundos', '0'));
const repetir = argv.includes('--repetir');
const fecN = Number(arg('--fecN', String(C.FEC_N_PADRAO)));
const perda = Number(arg('--perda', '0'));
const kbps = Number(arg('--kbps', '8000'));
if (!arquivo || !fs.existsSync(arquivo)) falhar(`--arquivo nao encontrado: ${arquivo}`);
if (!destino || !destino.includes(':')) falhar('--destino host:porta');
if (!(sessao > 0 && sessao <= 0xffffffff)) falhar('--sessao 1..2^32-1');
if (chave.length !== C.TAM_CHAVE) falhar('--chave com 64 digitos hex (32 bytes)');

const quadros = dividirQuadros(fs.readFileSync(arquivo));
const primeiroKey = quadros.findIndex((q) => q.keyframe);
if (primeiroKey < 0) falhar('o arquivo nao tem keyframe');
const i = destino.lastIndexOf(':');
const host = destino.slice(0, i).replace(/^\[|\]$/g, '');
const porta = Number(destino.slice(i + 1));

const socket = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
socket.bind(0, () => {
  // O keyframe sai em rajada: buffer de envio folgado para nao perder antes do fio.
  try { socket.setSendBufferSize(4 * 1024 * 1024); } catch { /* fica o padrao */ }
});
const verificador = new Verificador();
verificador.adicionarSessao(sessao, { chave, papel: 'emissor', fecN });
const reenvio = new BufferReenvio();
const t0 = performance.now();
const us32 = () => Math.floor((performance.now() - t0) * 1000) >>> 0;

let seq = 0;
let numero = 0; // ultimo quadro mandado (a rede numera a partir de 1)
let indice = primeiroKey; // proximo quadro do arquivo
let pedirKey = false;
let olaDeVolta = false;
let acabou = false;
const cont = { quadros: 0, pacotes: 0, bytes: 0, perdidos_de_proposito: 0, reenviados: 0, nacks: 0,
  pedidos_keyframe: 0, voltas: 0 };
let ultimoRelatorio = null;

function mandar(p) {
  seq += 1;
  const buf = montarDatagrama({ sessao, seq, tempo: us32(), ...p }, chave);
  cont.pacotes += 1;
  cont.bytes += buf.length;
  socket.send(buf, porta, host);
}

function mandarQuadro() {
  if (indice >= quadros.length) {
    if (!repetir) return encerrar('fim');
    indice = primeiroKey;
  }
  if (pedirKey) {
    // Proximo keyframe a frente; sem nenhum, volta ao primeiro.
    const prox = quadros.findIndex((q, k) => k >= indice && q.keyframe);
    indice = prox >= 0 ? prox : primeiroKey;
    pedirKey = false;
  }
  const q = quadros[indice];
  indice += 1;
  numero += 1;
  cont.quadros += 1;
  for (const p of fragmentarQuadro(q.dados, { quadro: numero, keyframe: q.keyframe, fecN })) {
    if (p.tipo === TIPO.VIDEO) reenvio.guardar(p);
    if (perda > 0 && Math.random() < perda) {
      cont.perdidos_de_proposito += 1;
      continue;
    }
    mandar(p);
  }
}

socket.on('message', (buf) => {
  const r = verificador.verificar(buf);
  if (!r.ok) return;
  cont.voltas += 1;
  const p = r.pacote;
  if (p.tipo === TIPO.OLA) olaDeVolta = true;
  else if (p.tipo === TIPO.NACK) {
    cont.nacks += 1;
    for (const x of reenvio.atender(p.campos.entradas, kbps * 1000)) {
      cont.reenviados += 1;
      mandar(x);
    }
  } else if (p.tipo === TIPO.PEDIR_KEYFRAME) {
    cont.pedidos_keyframe += 1;
    pedirKey = true;
  } else if (p.tipo === TIPO.RELATORIO) {
    ultimoRelatorio = p.campos;
  } else if (p.tipo === TIPO.TCHAU) {
    encerrar('tchau do receptor', false);
  }
});

// OLA: 250 ms ate o primeiro de volta, depois 1 s.
let olaEm = -Infinity;
const timerOla = setInterval(() => {
  const agora = performance.now();
  if (agora - olaEm >= (olaDeVolta ? C.OLA_MS : C.OLA_INICIAL_MS)) {
    olaEm = agora;
    mandar({ tipo: TIPO.OLA, payload: payloadOla({ estado: 0 }) });
  }
  if (!olaDeVolta && agora - t0 > C.SILENCIO_MAX_MS) encerrar('sem OLA de volta em 5 s');
}, 50);

// Quadros no relogio: o k-esimo sai em inicio + k/fps (sem acumular atraso de timer).
let inicioVideo = null;
let k = 0;
function agendarQuadro() {
  if (acabou) return;
  if (!olaDeVolta) {
    setTimeout(agendarQuadro, 5);
    return;
  }
  if (inicioVideo === null) inicioVideo = performance.now();
  const alvo = inicioVideo + (k * 1000) / fps;
  const espera = alvo - performance.now();
  if (espera > 1) {
    setTimeout(agendarQuadro, espera - 1);
    return;
  }
  k += 1;
  mandarQuadro();
  setImmediate(agendarQuadro);
}
agendarQuadro();

let ultimoSegundo = 0;
const timerLinha = setInterval(() => {
  ultimoSegundo += 1;
  console.log(JSON.stringify({ t: ultimoSegundo, ...cont, relatorio: ultimoRelatorio && {
    kbps: ultimoRelatorio.kbps, esperados: ultimoRelatorio.esperados, recebidos: ultimoRelatorio.recebidos,
    recuperados_fec: ultimoRelatorio.recuperadosFec, quadros_vencidos: ultimoRelatorio.quadrosVencidos,
  } }));
  if (segundos > 0 && ultimoSegundo >= segundos) encerrar('--segundos');
}, 1000);

function encerrar(motivo, mandarTchau = true) {
  if (acabou) return;
  acabou = true;
  clearInterval(timerOla);
  clearInterval(timerLinha);
  console.error(`enviar-h264: fim (${motivo}); ${cont.quadros} quadros, ${cont.reenviados} reenviados`);
  if (mandarTchau) {
    for (let n = 0; n < 3; n++) {
      setTimeout(() => mandar({ tipo: TIPO.TCHAU, payload: payloadTchau({ motivo: C.MOTIVO_TCHAU.FIM }) }), n * 20);
    }
  }
  setTimeout(() => {
    socket.close();
    process.exit(0);
  }, 100);
}

process.on('SIGINT', () => encerrar('Ctrl+C'));
process.on('SIGTERM', () => encerrar('SIGTERM'));
