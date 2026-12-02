'use strict';
// H.264 Annex B em JS, so o necessario para conferir a saida do golive-media (P1.5): achar as
// unidades NAL e checar que todo IDR vem com SPS e PPS na mesma unidade de acesso. Tambem divide
// um arquivo em quadros para o script de envio da bancada (P2.5).

/** Unidades NAL de `buf` (Buffer/Uint8Array em Annex B): [{ tipo, codigo, inicio, fim }], `codigo`
 * no primeiro byte do codigo de inicio (3 ou 4 bytes) e `inicio` no cabecalho da NAL. */
function acharNals(buf) {
  const nals = [];
  const n = buf.length;
  let i = 0;
  let atual = null;
  while (i + 2 < n) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      // Um 00 00 00 01 deixa um zero a mais no fim da NAL anterior; uma NAL nunca termina em 0.
      if (atual) {
        let fim = i;
        while (fim > atual.inicio && buf[fim - 1] === 0) fim -= 1;
        atual.fim = fim;
        nals.push(atual);
      }
      const codigo = i > 0 && buf[i - 1] === 0 ? i - 1 : i;
      atual = { codigo, inicio: i + 3, tipo: (i + 3 < n ? buf[i + 3] : 0) & 0x1f, fim: n };
      i += 3;
    } else {
      i += 1;
    }
  }
  if (atual) nals.push(atual);
  return nals;
}

/**
 * Agrupa em unidades de acesso: cada fatia (tipo 1 ou 5) fecha uma unidade com as NALs de
 * parametro (7, 8) e delimitadores (9) que vieram antes dela. Devolve, por unidade,
 * { idr, sps, pps }. Serve para o formato do encoder (uma fatia por quadro).
 */
function unidadesDeAcesso(nals) {
  const unidades = [];
  let sps = false;
  let pps = false;
  for (const nal of nals) {
    if (nal.tipo === 7) sps = true;
    else if (nal.tipo === 8) pps = true;
    else if (nal.tipo === 1 || nal.tipo === 5) {
      unidades.push({ idr: nal.tipo === 5, sps, pps });
      sps = false;
      pps = false;
    }
  }
  return unidades;
}

/**
 * Quadros de um arquivo Annex B do encoder (uma fatia por quadro): cada um vai do codigo de inicio
 * da primeira NAL dele (AUD, SPS, PPS, SEI...) ate o fim da fatia, como o exe manda pela rede.
 * @returns {{keyframe:boolean, dados:Buffer}[]}
 */
function dividirQuadros(buf) {
  const quadros = [];
  let comeco = null;
  for (const nal of acharNals(buf)) {
    if (comeco === null) comeco = nal.codigo;
    if (nal.tipo === 1 || nal.tipo === 5) {
      quadros.push({ keyframe: nal.tipo === 5, dados: Buffer.from(buf.subarray(comeco, nal.fim)) });
      comeco = null;
    }
  }
  return quadros;
}

module.exports = { acharNals, unidadesDeAcesso, dividirQuadros };
