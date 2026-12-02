'use strict';
/**
 * Da fonte escolhida no app para a origem do golive-media (P1.3).
 *
 * - Janela: o id do desktopCapturer no Windows e `window:<hwnd>:<n>`, e o
 *   hwnd vai direto no `--janela` (como o `audio:pidForSource` ja faz).
 * - Tela: o `<n>` de `screen:<n>:0` NAO e o indice do monitor (ver overlay.js).
 *   O casamento sai do retangulo: o main pega o display da fonte (pelo
 *   `display_id`, indice de overlay.js), converte `display.bounds` para pixels
 *   fisicos com `screen.dipToScreenRect(null, bounds)` e compara com a lista
 *   do `golive-media --listar-monitores`, que vem em pixels fisicos. Comparar
 *   retangulos fisicos evita depender do formato do `display_id`, que e
 *   interno do Chromium.
 *
 * Fica fora do main.js para o node:test carregar sem Electron.
 */

/** hwnd decimal sem sinal, como o exe espera. O Chromium pode entregar o
 * handle com sinal; o valor de 64 bits e o mesmo. */
function hwndDaFonte(sourceId) {
  const m = /^window:(-?\d+):/.exec(typeof sourceId === 'string' ? sourceId : '');
  if (!m) return null;
  const v = BigInt.asUintN(64, BigInt(m[1]));
  return v === 0n ? null : v.toString();
}

/** Lista do `--listar-monitores` (uma linha JSON). Entradas malformadas saem. */
function lerMonitores(linha) {
  let dados;
  try {
    dados = JSON.parse(linha);
  } catch {
    return [];
  }
  if (!dados || !Array.isArray(dados.monitores)) return [];
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  return dados.monitores.filter((m) => m && Number.isInteger(m.indice) && m.indice >= 0
    && num(m.x) && num(m.y) && num(m.largura) && num(m.altura) && m.largura > 0 && m.altura > 0);
}

/** Indice do monitor que corresponde ao retangulo fisico `r` ({x, y, width,
 * height}): igual primeiro; se nenhum for igual (arredondamento de escala),
 * o que contem o centro. null se nenhum. */
function monitorDoRetangulo(r, monitores) {
  if (!r || !Array.isArray(monitores)) return null;
  const igual = monitores.find((m) => m.x === r.x && m.y === r.y && m.largura === r.width && m.altura === r.height);
  if (igual) return igual.indice;
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  const contem = monitores.find((m) => cx >= m.x && cx < m.x + m.largura && cy >= m.y && cy < m.y + m.altura);
  return contem ? contem.indice : null;
}

/**
 * Argumentos de origem para o golive-media, ou null se nao der para casar
 * (a captura nativa nao sobe e o app fica no WebRTC, P2.7).
 * @param {string} sourceId id do desktopCapturer
 * @param {{ retangulo?: {x:number,y:number,width:number,height:number},
 *           monitores?: Array<{indice:number,x:number,y:number,largura:number,altura:number}> }} [ctx]
 *        `retangulo`: do display da fonte de tela, ja em pixels fisicos.
 * @returns {string[]|null}
 */
function argsDaOrigem(sourceId, { retangulo, monitores } = {}) {
  const hwnd = hwndDaFonte(sourceId);
  if (hwnd) return ['--janela', hwnd];
  if (typeof sourceId !== 'string' || !sourceId.startsWith('screen:')) return null;
  const indice = monitorDoRetangulo(retangulo, monitores);
  return indice == null ? null : ['--monitor', String(indice)];
}

module.exports = { argsDaOrigem, hwndDaFonte, lerMonitores, monitorDoRetangulo };
