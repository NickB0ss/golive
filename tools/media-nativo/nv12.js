'use strict';
// Analise de um quadro NV12 cru (plano Y, depois UV intercalado, sem preenchimento), como o
// `golive-media --quadro-nv12` grava. Usada pela bancada conferir-nv12.js e pelos testes.

/** Cor esperada em YCbCr BT.709 faixa limitada (16-235 / 16-240), a partir de RGB 0-255. */
function ycbcr709Limitado(r, g, b) {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
  return {
    y: Math.round(16 + 219 * y),
    u: Math.round(128 + 224 * ((B - y) / 1.8556)),
    v: Math.round(128 + 224 * ((R - y) / 1.5748)),
  };
}

const mediana = (v) => {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Valor mais frequente de uma lista de inteiros 0-255. */
function moda(valores) {
  const h = new Uint32Array(256);
  for (const x of valores) h[x] += 1;
  let melhor = 0;
  for (let i = 1; i < 256; i += 1) if (h[i] > h[melhor]) melhor = i;
  return melhor;
}

/**
 * Le o quadro e devolve: faixa de Y/U/V, a cor do fundo (moda de cada amostra de croma com o
 * Y do canto dela) e a cor mediana das amostras que passam no filtro `ehAlvo(y, u, v)`.
 */
function analisarNv12(buf, largura, altura, ehAlvo = () => false) {
  if (buf.length !== largura * altura * 1.5) {
    throw new Error(`tamanho ${buf.length} nao bate com ${largura}x${altura} NV12 (${largura * altura * 1.5})`);
  }
  const y = buf.subarray(0, largura * altura);
  const uv = buf.subarray(largura * altura);
  const ys = [];
  const us = [];
  const vs = [];
  const alvo = { y: [], u: [], v: [] };
  let yMin = 255;
  let yMax = 0;
  let cMin = 255;
  let cMax = 0;
  for (const v of y) {
    if (v < yMin) yMin = v;
    if (v > yMax) yMax = v;
  }
  for (let j = 0; j < altura / 2; j += 1) {
    for (let i = 0; i < largura / 2; i += 1) {
      const u = uv[j * largura + 2 * i];
      const v = uv[j * largura + 2 * i + 1];
      const yy = y[2 * j * largura + 2 * i];
      cMin = Math.min(cMin, u, v);
      cMax = Math.max(cMax, u, v);
      ys.push(yy);
      us.push(u);
      vs.push(v);
      if (ehAlvo(yy, u, v)) {
        alvo.y.push(yy);
        alvo.u.push(u);
        alvo.v.push(v);
      }
    }
  }
  return {
    faixa: { yMin, yMax, cMin, cMax },
    fundo: { y: moda(ys), u: moda(us), v: moda(vs) },
    alvo: { amostras: alvo.y.length, y: mediana(alvo.y), u: mediana(alvo.u), v: mediana(alvo.v) },
  };
}

module.exports = { analisarNv12, ycbcr709Limitado };
