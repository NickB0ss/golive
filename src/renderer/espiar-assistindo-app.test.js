'use strict';
// O tile aberto no Espiar continua "assistido" com a janela principal coberta
// (video do navegador em tela cheia por cima): sem isso o view-state ia
// watching=false, quem transmite soltava o encoder e o Espiar congelava.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
require('./networktiming');
const { parseKind } = require('./mesh');

const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\r\n/g, '\n');
function fn(name) {
  const start = source.search(new RegExp(`  (?:async )?function ${name}\\(`));
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n  }', start) + 4);
}

function setup({ visivel, espiado }) {
  const messages = [];
  const receiving = [{ peerId: 'a', kind: 'camera' }, { peerId: 'b', kind: 'camera' }, { peerId: 'a', kind: 'screen' }];
  const ctx = vm.createContext({
    parseKind, KINDS: ['screen', 'camera'], String,
    currentSession: { mesh: { receivingFrom: () => receiving }, sig: { isOpen: () => true, send: (m) => messages.push(m) } },
    isAppWatching: () => visivel,
    ui: { grid: { isSpied: (id) => [].concat(espiado ?? []).includes(id) } },
    lastViewStateSent: new Map(), folhaAssistindo: () => false, wantsMedia: () => true, mesaView: null,
    tetoRecebido: { larguraEscolhida: () => null, combinar: () => null },
    encodeHealthForInput: () => null, receiveHealthForInput: () => null, relayLoad: () => 0,
    console: { info() {} },
  });
  vm.runInContext([fn('tileAssistido'), fn('broadcastViewState')].join('\n'), ctx);
  ctx.broadcastViewState();
  const por = (peer, kind) => messages.find((m) => m.to === peer && m.kind === kind);
  return { por };
}

test('janela coberta: so a camera espiada segue com watching=true', () => {
  const { por } = setup({ visivel: false, espiado: 'cam-a' });
  assert.equal(por('a', 'camera').watching, true);
  assert.equal(por('a', 'camera').looking, true);
  assert.equal(por('b', 'camera').watching, false);
  assert.equal(por('a', 'screen').watching, false, 'a tela do mesmo peer nao esta no Espiar');
});

test('janela coberta: tela espiada usa o id do tile de tela (id do peer)', () => {
  const { por } = setup({ visivel: false, espiado: 'a' });
  assert.equal(por('a', 'screen').watching, true);
  assert.equal(por('a', 'camera').watching, false);
});

test('sem Espiar e janela coberta: ninguem assistido', () => {
  const { por } = setup({ visivel: false, espiado: null });
  assert.equal(por('a', 'camera').watching, false);
  assert.equal(por('a', 'screen').watching, false);
});

test('janela coberta: com duas telas no Espiar, as duas seguem assistidas', () => {
  const { por } = setup({ visivel: false, espiado: ['a', 'cam-b'] });
  assert.equal(por('a', 'screen').watching, true);
  assert.equal(por('b', 'camera').watching, true);
  assert.equal(por('a', 'camera').watching, false);
});
