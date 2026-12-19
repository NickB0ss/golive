'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { nativoHabilitado, caminhoDoExe, registrarVideoNativo } = require('./ipc');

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

// Rodada 4 do Codex (18/12/2026): a pagina solta as sessoes da fonte anterior antes de pedir a nova; recusada
// aqui, antes do gerente, a anterior seguia armada e o renderer ja a dava por parada.
test('iniciar-envio recusado no IPC tambem desarma a fonte anterior', async () => {
  const handlers = new Map();
  const r = registrarVideoNativo({
    ipcMain: { handle: (canal, fn) => handlers.set(canal, fn) },
    MessageChannelMain: class {}, screen: {}, getWin: () => null, sourceDisplays: () => new Map(), log: () => {},
    ensureFirewallRule: async () => ({ ok: true }), raizApp: path.join('C:', 'sem-golive-media'), env: {},
  });
  assert.deepEqual(await r.gerente.iniciarEnvio({ sourceId: 'window:5:0' }), { ok: true, geracao: 1 });
  assert.equal(r.gerente.transmitindo, true);
  // O exe sumiu (ou a opcao desligou) entre o habilitado da pagina e a troca.
  assert.deepEqual(await handlers.get('nativo:iniciar-envio')({}, { sourceId: 'window:6:0' }),
    { ok: false, erro: 'desligado' });
  assert.equal(r.gerente.transmitindo, false);
});
