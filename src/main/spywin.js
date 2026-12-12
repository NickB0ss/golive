'use strict';

function validBounds(bounds) {
  return bounds && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(bounds[key])) && bounds.width > 0 && bounds.height > 0;
}

function parseStoredBounds(json) {
  try {
    const bounds = JSON.parse(json);
    return validBounds(bounds) ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } : null;
  } catch {
    return null;
  }
}

function clampBounds(bounds, displays, fallback) {
  if (!validBounds(bounds) || !Array.isArray(displays) || !displays.length) return fallback;
  const display = displays.find((item) => {
    const box = item?.bounds;
    return box && bounds.x < box.x + box.width && bounds.x + bounds.width > box.x && bounds.y < box.y + box.height && bounds.y + bounds.height > box.y;
  });
  if (!display?.bounds) return fallback;
  const box = display.bounds;
  return {
    x: Math.max(box.x, Math.min(bounds.x, box.x + box.width - bounds.width)),
    y: Math.max(box.y, Math.min(bounds.y, box.y + box.height - bounds.height)),
    width: Math.min(bounds.width, box.width),
    height: Math.min(bounds.height, box.height),
  };
}

const ESPACO_PX = 12;

function sobrepoe(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** Lugar de mais uma janela Espiar (12/2026: agora pode haver varias). A geometria salva, se nao cair em
 * cima de uma ja aberta; senao a primeira vaga ao lado dela -- para a esquerda, depois a fileira de cima --
 * sempre dentro de um monitor. Sem vaga, em cascata, para a de baixo continuar a vista. */
function posicaoLivre(base, abertas, displays, fallback) {
  const inicio = clampBounds(base, displays, fallback);
  const livre = (b) => !abertas.some((aberta) => validBounds(aberta) && sobrepoe(aberta, b));
  for (let fila = 0; fila < 3; fila += 1) {
    for (let coluna = 0; coluna < 4; coluna += 1) {
      // Fora de todo monitor o clampBounds devolveria o fallback, do outro lado da tela: nao vale como vaga.
      const candidata = clampBounds({
        ...inicio,
        x: inicio.x - coluna * (inicio.width + ESPACO_PX),
        y: inicio.y - fila * (inicio.height + ESPACO_PX),
      }, displays, null);
      if (candidata && livre(candidata)) return candidata;
    }
  }
  // Encostada no canto, o +passo e cortado de volta para cima da outra: ai anda para dentro.
  const passo = 24 * abertas.length;
  const mesmoLugar = (b) => abertas.some((aberta) => aberta.x === b.x && aberta.y === b.y);
  const cascata = clampBounds({ ...inicio, x: inicio.x + passo, y: inicio.y + passo }, displays, inicio);
  if (!mesmoLugar(cascata)) return cascata;
  return clampBounds({ ...inicio, x: inicio.x - passo, y: inicio.y - passo }, displays, inicio);
}

module.exports = { clampBounds, parseStoredBounds, posicaoLivre };
