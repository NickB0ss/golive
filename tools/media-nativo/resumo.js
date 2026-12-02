'use strict';
// Resumo de uma rodada do golive-media (P1.6): recebe as linhas de metricas (uma por segundo) e
// devolve medias, percentis, os minutos abaixo do limiar e o portao do P1.7. Sem E/S: rodar.js
// grava, os testes chamam direto.
//
// Percentis de tempo: o exe so manda p50/p95 por segundo, nao as amostras. O "p95 da rodada" aqui
// e o p95 dos p95 por segundo, que fica igual ou acima do p95 verdadeiro (lado conservador para
// um portao).

const num = (v) => typeof v === 'number' && Number.isFinite(v);

/** Percentil por posicao mais proxima sobre valores ja ordenados. */
function percentil(ordenados, p) {
  if (!ordenados.length) return null;
  const i = Math.max(0, Math.ceil(p * ordenados.length) - 1);
  return ordenados[Math.min(i, ordenados.length - 1)];
}

const arred = (v, casas = 1) => (v == null ? null : Number(v.toFixed(casas)));

/** media, minimo, p5, mediana, p95 e maximo dos numeros de `valores` (o resto e ignorado). */
function estatistica(valores, casas = 1) {
  const v = valores.filter(num).sort((a, b) => a - b);
  if (!v.length) return null;
  const soma = v.reduce((a, b) => a + b, 0);
  return {
    n: v.length,
    media: arred(soma / v.length, casas),
    min: arred(v[0], casas),
    p5: arred(percentil(v, 0.05), casas),
    mediana: arred(percentil(v, 0.5), casas),
    p95: arred(percentil(v, 0.95), casas),
    max: arred(v[v.length - 1], casas),
  };
}

/** Valor mais frequente (para o tamanho de saida, que so muda se a janela mudar). */
function maisFrequente(valores) {
  const conta = new Map();
  for (const v of valores) if (v != null) conta.set(v, (conta.get(v) || 0) + 1);
  let melhor = null;
  for (const [v, n] of conta) if (melhor == null || n > conta.get(melhor)) melhor = v;
  return melhor;
}

const PORTAO_P95_MS = 16;
const ALTURA_PORTAO = 1080;

/**
 * @param {object[]} linhas metricas do exe, na ordem
 * @param {{ fpsAlvo?: number }} [opcoes] fpsAlvo: se faltar, vem da primeira linha
 */
function resumirRodada(linhas, opcoes = {}) {
  const ls = linhas.filter((m) => m && Number.isInteger(m.t));
  const fpsAlvo = opcoes.fpsAlvo ?? ls[0]?.fps_alvo ?? 60;
  // 55 fps a 60 (plano P1.7); proporcional para outros alvos.
  const limiar = arred((fpsAlvo * 55) / 60, 1);
  const ultima = ls[ls.length - 1] || {};
  const tempos = (campo) => {
    const p50 = ls.map((m) => m[`${campo}_p50`]).filter(num).sort((a, b) => a - b);
    const p95 = ls.map((m) => m[`${campo}_p95`]).filter(num).sort((a, b) => a - b);
    if (!p95.length) return null;
    return {
      mediana_p50: arred(percentil(p50, 0.5), 3),
      p95_dos_p95: arred(percentil(p95, 0.95), 3),
      max_p95: arred(p95[p95.length - 1], 3),
    };
  };

  // Minutos pelo t do exe (t=1..60 e o primeiro). Minuto com menos de 30 s fica de fora do portao.
  const porMinuto = new Map();
  for (const m of ls) {
    const k = Math.floor((m.t - 1) / 60);
    if (!porMinuto.has(k)) porMinuto.set(k, []);
    porMinuto.get(k).push(m.encode);
  }
  const minutos = [...porMinuto.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => {
    const validos = v.filter(num);
    const media = validos.length ? validos.reduce((a, b) => a + b, 0) / validos.length : null;
    const conta = v.length >= 30;
    return {
      minuto: k + 1,
      segundos: v.length,
      encode_fps: arred(media),
      conta,
      abaixo: conta && (media == null || media < limiar),
    };
  });
  const abaixo = minutos.filter((x) => x.abaixo).map((x) => x.minuto);

  const saida = maisFrequente(ls.map((m) => m.saida));
  const alturaSaida = saida ? Number(String(saida).split('x')[1]) : null;
  const encodeMs = tempos('encode_ms');
  const motivos = [];
  if (alturaSaida !== ALTURA_PORTAO) motivos.push(`saida ${saida ?? 'nenhuma'}, o portao pede ${ALTURA_PORTAO}p`);
  if (!encodeMs) motivos.push('sem tempo de encode');
  else if (encodeMs.p95_dos_p95 >= PORTAO_P95_MS) {
    motivos.push(`encode p95 ${encodeMs.p95_dos_p95} ms >= ${PORTAO_P95_MS}`);
  }
  if (!minutos.some((x) => x.conta)) motivos.push('nenhum minuto completo');
  if (abaixo.length) motivos.push(`minuto(s) ${abaixo.join(', ')} abaixo de ${limiar} fps`);

  return {
    segundos: ls.length,
    fps_alvo: fpsAlvo,
    encoder: ultima.encoder ?? null,
    adaptador: ultima.gpu?.adaptador ?? null,
    prioridade_gpu: ultima.gpu?.prioridade ?? null,
    origem: maisFrequente(ls.map((m) => m.tamanho)),
    saida,
    fps: {
      chegada: estatistica(ls.map((m) => m.chegada)),
      captura: estatistica(ls.map((m) => m.captura)),
      conversao: estatistica(ls.map((m) => m.conversao)),
      encode: estatistica(ls.map((m) => m.encode)),
    },
    conversao_ms: tempos('conversao_ms'),
    encode_ms: encodeMs,
    idade_ultimo_quadro_ms: estatistica(ls.map((m) => m.idade_ultimo_quadro_ms)),
    kbps_reais: estatistica(ls.map((m) => m.kbps_reais), 0),
    descartados: ultima.descartados ?? null,
    perdidos: ultima.perdidos ?? null,
    keyframes: ultima.keyframes ?? null,
    recriacoes: ultima.recriacoes ?? null,
    limiar_fps: limiar,
    minutos,
    minutos_abaixo: abaixo.length,
    portao: {
      criterio: `${ALTURA_PORTAO}p, encode p95 < ${PORTAO_P95_MS} ms e nenhum minuto abaixo de ${limiar} fps (P1.7)`,
      passou: motivos.length === 0,
      motivos,
    },
  };
}

module.exports = { resumirRodada, estatistica, percentil };
