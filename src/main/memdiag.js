/*
 * Linha `[diag] memoria` no log do main: quanto cada tipo de processo do app
 * (Browser = main, Tab = renderer, GPU, Utility) tem de memoria privada.
 *
 * POR QUE EXISTE: na sessao de 04/12/2026 o Windows registrou "memoria virtual
 * insuficiente" (evento 2004 do Resource-Exhaustion-Detector) com o GoLive LAN.exe
 * em 22 GB, e a pessoa viu 50 % da RAM em uso. O log daquela sessao nao tinha
 * uma linha sobre memoria: nao dava para saber qual processo cresceu nem desde
 * quando. Com esta linha, a proxima vez diz qual processo e em que ritmo.
 *
 * Quando escreve (amostra a cada INTERVALO_MS):
 *   - na primeira amostra;
 *   - a cada PERIODO_MS, para ter a linha de base numa sessao saudavel;
 *   - logo que o total cresce SALTO_MB desde a ultima linha (vazamento aparece
 *     como uma linha por salto, com o tempo entre elas dando o ritmo).
 * Total acima de ALTA_MB sai como erro, com "ALTA".
 */

'use strict';

const INTERVALO_MS = 60 * 1000;
const PERIODO_MS = 10 * 60 * 1000;
const SALTO_MB = 512;
const ALTA_MB = 4096;

/** Soma a memoria privada (MB) por tipo de processo e acha o maior processo.
 * `metricas` e o retorno de app.getAppMetrics() (memoria em KB). */
function resumirMemoria(metricas) {
  const porTipo = {};
  let totalMB = 0;
  let maior = null;
  for (const p of metricas || []) {
    const m = p && p.memory;
    if (!m) continue;
    // privateBytes so existe no Windows; no resto vale o working set.
    const mb = Math.round((Number.isFinite(m.privateBytes) ? m.privateBytes : m.workingSetSize || 0) / 1024);
    const tipo = p.type === 'Utility' && p.serviceName ? `Utility:${p.serviceName.split('.').pop()}` : p.type;
    porTipo[tipo] = (porTipo[tipo] || 0) + mb;
    totalMB += mb;
    if (!maior || mb > maior.mb) maior = { tipo, pid: p.pid, mb };
  }
  return { totalMB, porTipo, maior };
}

function formatarLinha({ totalMB, porTipo, maior }, alta) {
  const tipos = Object.entries(porTipo)
    .sort((a, b) => b[1] - a[1])
    .map(([tipo, mb]) => `${tipo}=${mb}`)
    .join(' ');
  const maiorTxt = maior ? ` maior=${maior.tipo}#${maior.pid}:${maior.mb}MB` : '';
  return `[diag] memoria${alta ? ' ALTA' : ''}: total=${totalMB}MB ${tipos}${maiorTxt}`;
}

/**
 * @param {{ listar: () => any[], log: (s: string) => void, erro: (s: string) => void,
 *   agora?: () => number }} deps
 * @returns {{ amostrar: () => void }} `amostrar` e chamada pelo timer de quem cria.
 */
function criarVigiaMemoria({ listar, log, erro, agora = Date.now }) {
  let ultimaEm = null;
  let ultimoTotal = 0;
  return {
    amostrar() {
      let resumo;
      try {
        resumo = resumirMemoria(listar());
      } catch {
        return; // app encerrando: sem metricas nesta volta
      }
      const t = agora();
      const escrever = ultimaEm === null
        || t - ultimaEm >= PERIODO_MS
        || resumo.totalMB - ultimoTotal >= SALTO_MB;
      if (!escrever) return;
      ultimaEm = t;
      ultimoTotal = resumo.totalMB;
      const alta = resumo.totalMB >= ALTA_MB;
      (alta ? erro : log)(formatarLinha(resumo, alta));
    },
  };
}

module.exports = { resumirMemoria, formatarLinha, criarVigiaMemoria, INTERVALO_MS, PERIODO_MS, SALTO_MB, ALTA_MB };
