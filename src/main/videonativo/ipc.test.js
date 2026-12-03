'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { nativoHabilitado, caminhoDoExe } = require('./ipc');

test('habilitado: ligado por padrao quando o exe existe; GOLIVE_VIDEO_NATIVO=0 desliga', () => {
  const existe = () => true;
  assert.equal(nativoHabilitado({}, 'x.exe', existe), true);
  assert.equal(nativoHabilitado({ GOLIVE_VIDEO_NATIVO: '1' }, 'x.exe', existe), true);
  assert.equal(nativoHabilitado({ GOLIVE_VIDEO_NATIVO: '0' }, 'x.exe', existe), false);
  assert.equal(nativoHabilitado({}, 'x.exe', () => false), false, 'sem o exe (instalador antigo) fica no WebRTC');
});

test('caminho do exe: no app empacotado sai do asar para o app.asar.unpacked', () => {
  const raiz = path.join('C:', 'GoLive', 'resources', 'app.asar');
  assert.equal(caminhoDoExe(raiz),
    path.join('C:', 'GoLive', 'resources', 'app.asar.unpacked', 'build', 'Release', 'golive-media.exe'));
});
