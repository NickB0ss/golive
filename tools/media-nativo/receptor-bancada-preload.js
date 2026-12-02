'use strict';
// Preload do receptor de bancada (P2.5): passa a MessagePort do main para a pagina. Com
// contextIsolation, o window.postMessage do preload chega ao mundo da pagina com a porta junto.
/* global window */
const { ipcRenderer } = require('electron');

ipcRenderer.on('videonativo:porta', (evento) => {
  window.postMessage('videonativo:porta', '*', evento.ports);
});
