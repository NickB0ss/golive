'use strict';

// Resumo do A/B de prioridade de GPU (P0.2 do plano do pipeline nativo).
// Cada rodada é uma abertura do app (um arquivo de log). Para cada log:
// modo da prioridade (linha `[gpu] prioridade <modo>:`; sem ela, `off`) e
// as linhas `[diag] tela->` da origem: média e mínimo de `cap=` e da saída.
//
// Uso: node tools/ab-gpu/resumir.js [log ...]
// Sem argumentos, lê os 8 logs mais novos de %APPDATA%/golive-lan/logs.

const fs = require('fs');
const path = require('path');

const RE_DIAG = /\[diag\] (?:MUDOU )?tela->(\S+).*? cap=(\d+|\?)fps out=(\d+|\?)x(\d+|\?)@(\d+|\?)fps/;
const RE_GPU = /\[gpu\] prioridade (high|realtime):/;
const RE_HORA = /^\[([^\]]+)\]/;
// Entrada da captura no renderer (antes do encode): mede a captura mesmo
// quando ninguem assiste e o encode fica suspenso.
const RE_LOCAL = /\[diag\] captura-local: entrada=(\d+)fps/;
const RE_KBPS = / realKbps=(\d+)/;

function resumirLog(texto) {
  let modo = 'off';
  const cap = [];
  const entrada = [];
  let enviando = 0;
  const out = [];
  const destinos = new Set();
  const resolucoes = new Set();
  let inicio = null;
  let fim = null;
  for (const linha of texto.split(/\r?\n/)) {
    const g = RE_GPU.exec(linha);
    if (g) modo = g[1];
    const l = RE_LOCAL.exec(linha);
    if (l) entrada.push(Number(l[1]));
    const d = RE_DIAG.exec(linha);
    if (!d) continue;
    if (Number(RE_KBPS.exec(linha)?.[1] || 0) > 0) enviando += 1;
    const hora = RE_HORA.exec(linha)?.[1] || null;
    if (hora) {
      inicio ??= hora;
      fim = hora;
    }
    destinos.add(d[1]);
    if (d[2] !== '?') cap.push(Number(d[2]));
    if (d[5] !== '?') out.push(Number(d[5]));
    if (d[3] !== '?') resolucoes.add(`${d[3]}x${d[4]}`);
  }
  const media = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
  const minimo = (v) => (v.length ? Math.min(...v) : null);
  const segundos = inicio && fim ? Math.round((Date.parse(fim) - Date.parse(inicio)) / 1000) : 0;
  return {
    modo,
    linhas: cap.length,
    enviando,
    entradaMedia: media(entrada),
    entradaMin: minimo(entrada),
    segundos,
    capMedia: media(cap),
    capMin: minimo(cap),
    outMedia: media(out),
    outMin: minimo(out),
    destinos: [...destinos],
    resolucoes: [...resolucoes],
  };
}

function logsPadrao() {
  const dir = path.join(process.env.APPDATA || '', 'golive-lan', 'logs');
  let nomes = [];
  try {
    nomes = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).sort();
  } catch {
    return [];
  }
  return nomes.slice(-8).map((f) => path.join(dir, f));
}

function main(args) {
  const arquivos = args.length ? args : logsPadrao();
  if (!arquivos.length) {
    console.error('Nenhum log encontrado. Passe os caminhos: node tools/ab-gpu/resumir.js <log> ...');
    process.exitCode = 1;
    return;
  }
  const n = (v) => (v == null ? '-' : v.toFixed(1));
  console.log('| Log | Modo | Captura média | Captura mín | Linhas enviando | Duração (s) | cap médio | cap mín | saída média | saída mín | Resolução |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const arq of arquivos) {
    const r = resumirLog(fs.readFileSync(arq, 'utf8'));
    console.log(`| ${path.basename(arq)} | ${r.modo} | ${n(r.entradaMedia)} | ${n(r.entradaMin)} | ${r.enviando}/${r.linhas} | ${r.segundos} | ${n(r.capMedia)} | ${n(r.capMin)}`
      + ` | ${n(r.outMedia)} | ${n(r.outMin)} | ${r.resolucoes.join(', ') || '-'} |`);
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { resumirLog };
