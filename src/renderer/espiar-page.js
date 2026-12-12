'use strict';

const video = document.getElementById('video');
const tileName = document.getElementById('tile-name');
let tileId = null;
let controlsTimer = 0;

function showControls() {
  document.body.classList.add('spy-controls');
  window.clearTimeout(controlsTimer);
  controlsTimer = window.setTimeout(() => document.body.classList.remove('spy-controls'), 1800);
}

/** Aplica as cores do tema da janela principal (ver espiar.js). */
function setTheme(vars) {
  const clean = window.GoLive.espiar.sanitizeSpyTheme(vars);
  for (const [name, value] of Object.entries(clean)) {
    document.documentElement.style.setProperty(name, value);
  }
}

window.GoLiveSpy = {
  setStream(id, stream, title) {
    tileId = id;
    const { t } = window.GoLive.i18n;
    document.title = title ? t('sistema.espiarTitulo', { titulo: title }) : t('pagina.espiar');
    tileName.textContent = title || t('pagina.transmissao');
    video.srcObject = stream;
    video.play().catch(() => {});
  },
  setTheme,
  setPaused() {
    // A janela Espiar e so a imagem: a pausa fica no tile original, sem HUD
    // sobre o video da janela auxiliar.
  },
};

// Tema ja no primeiro quadro: busca na janela principal em vez de esperar
// o `load` de la (que chegaria depois da primeira pintura, com o Papel
// piscando escuro). Mudancas com a janela aberta chegam por setTheme.
try {
  setTheme(window.opener?.GoLive?.__espiarTheme?.());
} catch {
  /* sem opener (janela recarregada): fica o padrao ate o proximo setTheme */
}

document.getElementById('close').addEventListener('click', () => window.close());
document.addEventListener('pointermove', showControls, { passive: true });
document.addEventListener('pointerdown', showControls, { passive: true });
document.addEventListener('focusin', showControls);
// O nome da janela (golive-espiar-N) a distingue das outras Espiar abertas: ver __espiarClosed no ui.js.
window.addEventListener('pagehide', () => window.opener?.GoLive?.__espiarClosed?.(tileId, window.name));
