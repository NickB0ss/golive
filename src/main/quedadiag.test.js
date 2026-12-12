'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  motivoDaQueda, lerPing, lerArp, interfacePara, lerRede, ipv4Valido, criarDiagQueda, AMOSTRAS_MS,
} = require('./quedadiag');

test('lerPing entende a resposta em pt-BR, en e es, e a falta dela', () => {
  assert.deepEqual(lerPing('Resposta de 192.168.12.5: bytes=32 tempo=4ms TTL=128'), { ok: true, ms: 4 });
  assert.deepEqual(lerPing('Reply from 192.168.12.5: bytes=32 time<1ms TTL=128'), { ok: true, ms: 0 });
  assert.deepEqual(lerPing('Respuesta desde 192.168.12.5: bytes=32 tiempo=12ms TTL=64'), { ok: true, ms: 12 });
  assert.deepEqual(lerPing('Esgotado o tempo limite do pedido.'), { ok: false, ms: null });
  // "Host de destino inacessivel" vem do proprio PC ou de um roteador, sem TTL do alvo
  assert.deepEqual(lerPing('Resposta de 192.168.12.102: Host de destino inacessível.'), { ok: false, ms: null });
  assert.deepEqual(lerPing(''), { ok: false, ms: null });
});

test('lerArp acha o MAC do IP pedido e so dele', () => {
  const saida = [
    'Interface: 192.168.12.102 --- 0x7',
    '  Endereço IP           Endereço físico       Tipo',
    '  192.168.12.1          24-e4-c8-dd-5b-75     dinâmico',
    '  192.168.12.50         aa-bb-cc-dd-ee-ff     dinâmico',
  ].join('\r\n');
  assert.equal(lerArp(saida, '192.168.12.50'), 'aa-bb-cc-dd-ee-ff');
  assert.equal(lerArp(saida, '192.168.12.5'), null);
  assert.equal(lerArp('Nenhuma entrada ARP encontrada.', '192.168.12.50'), null);
});

test('interfacePara escolhe a interface na mesma sub-rede do alvo', () => {
  const ifs = {
    Ethernet: [{ family: 'IPv4', address: '192.168.12.102', netmask: '255.255.255.0', internal: false }],
    'Radmin VPN': [{ family: 'IPv4', address: '26.56.159.10', netmask: '255.0.0.0', internal: false }],
  };
  assert.equal(interfacePara('192.168.12.50', ifs), 'Ethernet 192.168.12.102');
  assert.equal(interfacePara('26.1.2.3', ifs), 'Radmin VPN 26.56.159.10');
  assert.equal(interfacePara('8.8.8.8', ifs), 'rota padrao');
});

test('lerRede resume perfis de rede e regras de firewall do GoLive', () => {
  const json = JSON.stringify({
    perfis: [{ a: 'Ethernet', c: 'Private' }, { a: 'Radmin VPN', c: 'Public' }],
    regras: [
      { n: 'GoLive', e: 'True', p: 'Domain, Private', a: 'Allow', d: 'Inbound', pr: 'TCP', lp: '9000' },
      { n: 'golive lan.exe', e: 'True', p: 'Public', a: 'Block', d: 'Inbound', pr: 'UDP', lp: 'Any' },
    ],
  });
  assert.equal(
    lerRede(json),
    'rede: Ethernet=Private, Radmin VPN=Public | firewall: "GoLive" Allow TCP 9000 (Domain, Private) ligada;'
      + ' "golive lan.exe" Block UDP Any (Public) ligada',
  );
  // ConvertTo-Json devolve objeto solto quando ha um so item; regra desligada aparece como tal
  const um = JSON.stringify({
    perfis: { a: 'Ethernet', c: 'Public' },
    regras: { n: 'GoLive', e: 'False', p: 'Private', a: 'Allow', d: 'Inbound', pr: 'TCP', lp: '9000' },
  });
  assert.equal(lerRede(um), 'rede: Ethernet=Public | firewall: "GoLive" Allow TCP 9000 (Private) DESLIGADA');
  assert.equal(lerRede(JSON.stringify({ perfis: [], regras: [] })), 'rede: ? | firewall: nenhuma regra GoLive');
  assert.equal(lerRede('lixo'), null);
});

test('ipv4Valido so aceita IPv4 de verdade (vai como argumento de processo)', () => {
  assert.equal(ipv4Valido('192.168.12.5'), true);
  assert.equal(ipv4Valido('26.0.0.1'), true);
  assert.equal(ipv4Valido('256.1.1.1'), false);
  assert.equal(ipv4Valido('1.2.3.4 & calc'), false);
  assert.equal(ipv4Valido('localhost'), false);
  assert.equal(ipv4Valido(null), false);
});

function bancada({ pingOk = () => true, mac = () => 'aa-bb-cc-dd-ee-ff', tcp = () => 'open' } = {}) {
  const linhas = [];
  const chamadas = [];
  let amostra = 0;
  const pendentes = [];
  const exec = async (arquivo, args) => {
    chamadas.push([arquivo, ...args]);
    if (arquivo === 'ping') {
      return { stdout: pingOk(amostra) ? 'Resposta de x: bytes=32 tempo=5ms TTL=128' : 'Esgotado o tempo limite.' };
    }
    if (arquivo === 'arp') {
      const m = mac(amostra);
      return { stdout: m ? `  ${args[1]}          ${m}     dinâmico` : 'Nenhuma entrada ARP encontrada.' };
    }
    return { stdout: JSON.stringify({ perfis: [{ a: 'Ethernet', c: 'Private' }], regras: [] }) };
  };
  const diag = criarDiagQueda({
    exec,
    checarTcp: async () => tcp(amostra),
    log: (s) => linhas.push(s),
    interfaces: () => ({ Ethernet: [{ family: 'IPv4', address: '192.168.12.102', netmask: '255.255.255.0' }] }),
    esperar: (ms) => new Promise((resolve) => pendentes.push({ ms, resolve })),
  });
  return {
    diag, linhas, chamadas, pendentes,
    async proxima() {
      await new Promise((r) => setImmediate(r));
      const p = pendentes.shift();
      amostra += 1;
      p.resolve();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    },
  };
}

async function rodarTudo(b, promessa) {
  for (let i = 1; i < AMOSTRAS_MS.length; i += 1) await b.proxima();
  return promessa;
}

test('uma queda gera a serie de amostras com alvo, interface, ping, MAC e porta', async () => {
  const b = bancada({ pingOk: (n) => n >= 2, tcp: (n) => (n >= 2 ? 'open' : 'timeout') });
  const fim = b.diag.diagnosticar({ host: '192.168.12.50', port: 9000, motivo: 'sala muda' });
  await rodarTudo(b, fim);
  assert.match(b.linhas[0], /^\[queda\] sala muda: alvo 192\.168\.12\.50:9000 pela interface Ethernet 192\.168\.12\.102$/);
  assert.ok(b.linhas.some((l) => l === '[queda] rede: Ethernet=Private | firewall: nenhuma regra GoLive'));
  const amostras = b.linhas.filter((l) => l.includes('[queda] +'));
  assert.equal(amostras.length, AMOSTRAS_MS.length);
  assert.equal(amostras[0], '[queda] +0s ping=sem resposta mac=aa-bb-cc-dd-ee-ff porta=timeout');
  assert.equal(amostras[2], '[queda] +15s ping=ok 5ms mac=aa-bb-cc-dd-ee-ff porta=open');
  // O IP vai como argumento separado, nunca por shell
  assert.deepEqual(b.chamadas.find((c) => c[0] === 'ping'), ['ping', '-n', '1', '-w', '1000', '192.168.12.50']);
});

test('MAC trocando entre amostras vira aviso de IP repetido', async () => {
  const b = bancada({ mac: (n) => (n % 2 === 0 ? 'aa-bb-cc-dd-ee-ff' : '11-22-33-44-55-66') });
  await rodarTudo(b, b.diag.diagnosticar({ host: '192.168.12.50', port: 9000, motivo: 'sala muda' }));
  const aviso = b.linhas.find((l) => l.includes('ATENCAO'));
  assert.match(aviso, /aa-bb-cc-dd-ee-ff.*11-22-33-44-55-66/);
  assert.match(aviso, /IP repetido/);
});

test('sem porta (lado da sala) nao testa TCP; alvo invalido ou serie em andamento sao ignorados', async () => {
  const b = bancada();
  assert.equal(b.diag.diagnosticar({ host: 'nao-e-ip', port: 9000, motivo: 'x' }), null);
  const fim = b.diag.diagnosticar({ host: '192.168.12.50', port: null, motivo: 'membro #2 caiu' });
  assert.equal(b.diag.diagnosticar({ host: '192.168.12.50', port: null, motivo: 'de novo' }), null);
  await rodarTudo(b, fim);
  assert.equal(b.linhas.filter((l) => l.includes('[queda] +'))[0], '[queda] +0s ping=ok 5ms mac=aa-bb-cc-dd-ee-ff');
  // terminada a serie, a proxima queda do mesmo alvo e aceita
  assert.notEqual(b.diag.diagnosticar({ host: '192.168.12.50', port: null, motivo: 'outra' }), null);
});

test('falha de um comando vira "?" e nao derruba a serie', async () => {
  const linhas = [];
  const diag = criarDiagQueda({
    exec: async () => { throw new Error('spawn falhou'); },
    checarTcp: async () => { throw new Error('x'); },
    log: (s) => linhas.push(s),
    interfaces: () => ({}),
    esperar: async () => {},
  });
  await diag.diagnosticar({ host: '10.0.0.9', port: 9000, motivo: 'sala muda' });
  assert.ok(linhas.includes('[queda] +0s ping=? mac=? porta=?'));
  assert.ok(linhas.includes('[queda] rede: ?'));
});

test('motivoDaQueda traduz o codigo do renderer e nao repassa texto de fora', () => {
  assert.equal(motivoDaQueda({ motivo: 'silencio' }), 'sala muda por 15 s');
  assert.equal(motivoDaQueda({ motivo: 'queda', code: 1006 }), 'conexao com a sala caiu (code=1006)');
  assert.equal(motivoDaQueda({ motivo: 'qualquer <coisa>', code: 'x' }), 'conexao com a sala caiu (code=?)');
});
