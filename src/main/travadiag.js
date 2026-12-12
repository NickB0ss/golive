/*
 * Vigia de travamento do processo principal.
 *
 * O servidor da sala roda no processo principal de quem a criou, junto com
 * o log. Se esse processo para (disco, um comando sincrono, memoria em
 * paginacao), os membros param de receber o sinal de vida e derrubam a
 * conexao depois de 15 s -- e do lado de quem hospeda nada fica escrito,
 * porque o proprio log estava parado. Este vigia mede o atraso de um tique
 * de INTERVALO_MS: tique que chega LIMITE_MS ou mais atrasado vira linha.
 *
 * Travadas em sequencia (dentro de RESUMO_MS da ultima linha) nao viram uma
 * linha cada: a proxima linha leva quantas houve e a maior delas.
 */

'use strict';

// Todo texto daqui e linha de log (pt-BR, spec 2.4), nunca texto de tela.
// i18n: dados

const INTERVALO_MS = 500;
const LIMITE_MS = 1000;
const RESUMO_MS = 10000;

function criarVigiaTrava({ agora = Date.now, log, intervaloMs = INTERVALO_MS, limiteMs = LIMITE_MS } = {}) {
  let ultimo = agora();
  let ultimaLinhaEm = -Infinity;
  let caladas = 0;
  let maiorCalada = 0;

  function tick() {
    const t = agora();
    const atraso = t - ultimo - intervaloMs;
    ultimo = t;
    if (atraso < limiteMs) return;
    if (t - ultimaLinhaEm < RESUMO_MS) {
      caladas += 1;
      maiorCalada = Math.max(maiorCalada, atraso);
      return;
    }
    const resumo = caladas ? `, +${caladas} travadas antes desta, a maior de ${maiorCalada} ms` : '';
    log(`[diag] main travou ${atraso} ms (a sala e o log rodam aqui${resumo})`);
    ultimaLinhaEm = t;
    caladas = 0;
    maiorCalada = 0;
  }

  return {
    tick,
    iniciar() {
      ultimo = agora();
      const timer = setInterval(tick, intervaloMs);
      timer.unref?.();
      return timer;
    },
  };
}

// "main travou 36 s" nao dizia O QUE travou (logs de 12/2026). As chamadas sincronas suspeitas (addon de
// audio: enumeracao COM a cada 5 s, parada de captura que espera a thread nativa) passam por aqui e viram
// linha quando levam LIMITE_SINCRONO_MS ou mais -- inclusive quando lancam.
const LIMITE_SINCRONO_MS = 250;

function cronometrar(nome, fn, { agora = () => performance.now(), log, limiteMs = LIMITE_SINCRONO_MS } = {}) {
  const inicio = agora();
  try {
    return fn();
  } finally {
    const ms = Math.round(agora() - inicio);
    if (ms >= limiteMs) log?.(`[diag] main: ${nome} levou ${ms} ms (chamada sincrona)`);
  }
}

// i18n: fim dos dados

module.exports = { criarVigiaTrava, cronometrar, INTERVALO_MS, LIMITE_MS, RESUMO_MS, LIMITE_SINCRONO_MS };
