'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { GerenteNativo, destinoDe } = require('./gerente');

/** Exe de mentira: stdout/stderr para o teste escrever, stdin que guarda os comandos. */
function filhoFalso() {
  const f = new EventEmitter();
  f.pid = 4242; // processo de verdade subiu (sem pid: o spawn falhou, P2.7)
  f.stdout = new PassThrough();
  f.stderr = new PassThrough();
  f.comandos = [];
  f.stdin = {
    destroyed: false,
    write: (l) => {
      const c = JSON.parse(l);
      f.comandos.push(c);
      // Como o exe de verdade: `parar` drena e sai.
      if (c.cmd === 'parar') setImmediate(() => f.emit('exit', 0));
    },
  };
  f.mortes = 0;
  f.kill = () => { f.mortes += 1; f.emit('exit', null); };
  f.linha = (obj) => f.stdout.write(`${JSON.stringify(obj)}\n`);
  return f;
}

function portaFalsa() {
  const p = { abertas: [], fechadas: [], pedidos: [], fechou: false, porta: 9020 };
  p.criar = (cb) => {
    p.cb = cb;
    return {
      get porta() { return p.porta; },
      abrir: async () => p.porta,
      abrirSessao: (op) => { p.abertas.push(op); return { aceita: true, substituida: null }; },
      fecharSessao: (sessao, motivo) => { p.fechadas.push({ sessao, motivo }); return true; },
      pedirKeyframe: (sessao, motivo) => p.pedidos.push({ sessao, motivo }),
      fechar: () => { p.fechou = true; },
    };
  };
  return p;
}

function montar(extra = {}) {
  const filhos = [];
  const eventos = [];
  const quadros = [];
  const timers = [];
  const porta = portaFalsa();
  let firewall = 0;
  const g = new GerenteNativo({
    exePath: 'golive-media.exe',
    spawn: (exe, args) => {
      const f = filhoFalso();
      f.args = args;
      filhos.push(f);
      return f;
    },
    criarPorta: porta.criar,
    garantirFirewall: async () => { firewall += 1; return { ok: true }; },
    listarMonitores: async () => JSON.stringify({ monitores: [
      { indice: 0, x: 0, y: 0, largura: 1920, altura: 1080 }, { indice: 1, x: -1366, y: 156, largura: 1366, altura: 768 },
    ] }),
    retanguloDaFonte: () => ({ x: -1366, y: 156, width: 1366, height: 768 }),
    aoEvento: (e) => eventos.push(e),
    entregarQuadro: (q) => quadros.push(q),
    esperar: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    cancelar: () => {},
    ...extra,
  });
  return { g, filhos, eventos, quadros, timers, porta, firewall: () => firewall };
}

const tick = () => new Promise((r) => setImmediate(r));

test('destinoDe: IPv6 entre colchetes', () => {
  assert.equal(destinoDe('192.168.0.5', 9020), '192.168.0.5:9020');
  assert.equal(destinoDe('fe80::1', 9021), '[fe80::1]:9021');
});

test('iniciarEnvio: janela vai para --janela, tela casa o monitor pelo retangulo', async () => {
  const { g, filhos } = montar();
  assert.deepEqual(await g.iniciarEnvio({ sourceId: 'window:2820498:0', fps: 60, kbps: 8000 }), { ok: true });
  assert.deepEqual(filhos[0].args, ['--janela', '2820498', '--fps', '60', '--kbps', '8000', '--altura', '0']);
  await g.iniciarEnvio({ sourceId: 'screen:0:0' }); // troca: para o anterior antes
  assert.equal(filhos[0].comandos.at(-1).cmd, 'parar');
  assert.deepEqual(filhos[1].args.slice(0, 2), ['--monitor', '1']);
});

test('iniciarEnvio: fonte que nao casa nao sobe exe', async () => {
  const { g, filhos } = montar({ retanguloDaFonte: () => null });
  assert.deepEqual(await g.iniciarEnvio({ sourceId: 'screen:0:0' }), { ok: false, erro: 'origem' });
  assert.equal(filhos.length, 0);
  assert.equal(g.novaSessaoEnvio('7'), null);
});

test('sessao de envio: oferta com chave de 32 bytes, resposta aceita vira comando ao exe', async () => {
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = g.novaSessaoEnvio('7');
  assert.ok(o.sessao >= 1 && o.sessao <= 0xffffffff);
  assert.equal(Buffer.from(o.chave, 'base64').length, 32);
  assert.deepEqual([o.fecN, o.protocolo], [10, 1]);
  assert.equal(g.respostaEnvio({ sessao: o.sessao, aceita: true, porta: 9021, endereco: '192.168.0.9' }), true);
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'sessao', sessao: o.sessao,
    chave: Buffer.from(o.chave, 'base64').toString('hex'), destino: '192.168.0.9:9021', fecN: 10 });
  assert.deepEqual(g.sessoesDoPeer('7'), [o.sessao]);
  assert.equal(g.fimEnvio(o.sessao, 'fim'), true);
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'fim', sessao: o.sessao, motivo: 1 });
});

test('resposta recusada ou de sessao desconhecida nao chega ao exe', async () => {
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = g.novaSessaoEnvio('7');
  assert.equal(g.respostaEnvio({ sessao: o.sessao, aceita: false, motivo: 'sem-decoder' }), false);
  assert.equal(g.respostaEnvio({ sessao: 999, aceita: true, porta: 9020, endereco: '1.2.3.4' }), false);
  assert.equal(filhos[0].comandos.length, 0);
  assert.deepEqual(g.sessoesDoPeer('7'), []);
});

test('RELATORIO com perda corta a taxa; o exe recebe o menor alvo entre as sessoes', async () => {
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 6000 });
  const a = g.novaSessaoEnvio('7');
  const b = g.novaSessaoEnvio('8');
  filhos[0].linha({ evento: 'relatorio', sessao: a.sessao, esperados: 100, recebidos: 80, kbps: 4000,
    atrasoMedioUs: 0, ecoTempo: 0, ecoEsperaUs: 0 });
  await tick();
  // min(6000 * 0.8, 4000 * 0.85) = 3400 para a sessao a; a b segue em 6000: vale o menor.
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'kbps', valor: 3400 });
  // Sem a sessao a, o alvo volta ao da b.
  g.fimEnvio(a.sessao);
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'kbps', valor: 6000 });
  assert.ok(b.sessao);
});

test('fim de sessao decidido pelo exe vira evento com o motivo em texto', async () => {
  const { g, filhos, eventos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = g.novaSessaoEnvio('7');
  filhos[0].linha({ evento: 'sessao-fim', sessao: o.sessao, motivo: 5 });
  await tick();
  assert.deepEqual(eventos, [{ tipo: 'envio-fim', sessao: o.sessao, peerId: '7', motivo: 'silencio' }]);
});

test('exe que cai no meio avisa com as sessoes; parar de proposito nao avisa', async () => {
  const { g, filhos, eventos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = g.novaSessaoEnvio('7');
  filhos[0].emit('exit', 3);
  assert.deepEqual(eventos, [{ tipo: 'envio-caiu', codigo: 3, sessoes: [{ sessao: o.sessao, peerId: '7' }] }]);
  assert.equal(g.transmitindo, false);

  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  await g.pararEnvio();
  assert.equal(eventos.length, 1);
});

test('P2.7: exe que nao sobe (spawn sem pid, erro depois e sem exit) nao deixa envio no ar', async () => {
  const logs = [];
  const { g, eventos } = montar({
    spawn: () => {
      const f = filhoFalso();
      f.pid = undefined;
      setImmediate(() => {
        f.emit('error', Object.assign(new Error('spawn golive-media.exe ENOENT'), { code: 'ENOENT' }));
        f.emit('close', -4058, null);
      });
      return f;
    },
    log: (l) => logs.push(l),
  });
  const r = await g.iniciarEnvio({ sourceId: 'window:5:0' });
  assert.equal(r.ok, false);
  assert.match(r.erro, /ENOENT/);
  assert.equal(g.transmitindo, false);
  assert.equal(g.novaSessaoEnvio('7'), null);
  await tick();
  assert.deepEqual(eventos, []);
});

test('aceitarOferta: protocolo diferente e recusado; aceita abre a porta e o firewall uma vez', async () => {
  const { g, porta, firewall } = montar();
  assert.deepEqual(await g.aceitarOferta({ sessao: 1, chave: 'x', fecN: 10, origem: '3', protocolo: 2 }),
    { aceita: false, motivo: 'protocolo' });
  const chave = Buffer.alloc(32, 7).toString('base64');
  assert.deepEqual(await g.aceitarOferta({ sessao: 1, chave, fecN: 10, origem: '3', protocolo: 1 }),
    { aceita: true, porta: 9020 });
  assert.deepEqual(await g.aceitarOferta({ sessao: 2, chave, fecN: 10, origem: '4', protocolo: 1 }),
    { aceita: true, porta: 9020 });
  assert.equal(firewall(), 1);
  assert.equal(porta.abertas[0].chave.length, 32);
  assert.equal(porta.abertas[0].origem, '3');
});

test('recepcao: quadro vai ao renderer; fim vira evento e a porta fecha depois de ociosa', async () => {
  const { g, porta, quadros, eventos, timers } = montar();
  const chave = Buffer.alloc(32, 7).toString('base64');
  await g.aceitarOferta({ sessao: 1, chave, fecN: 10, origem: '3', protocolo: 1 });
  porta.cb.aoQuadro(1, { quadro: 1, keyframe: true, dados: Buffer.from([0, 0, 0, 1, 0x65]) });
  assert.deepEqual(quadros[0].sessao, 1);
  assert.equal(quadros[0].keyframe, true);
  g.pedirKeyframe(1, 2);
  assert.deepEqual(porta.pedidos, [{ sessao: 1, motivo: 2 }]);
  porta.cb.aoFim(1, 'silencio');
  assert.deepEqual(eventos, [{ tipo: 'recepcao-fim', sessao: 1, motivo: 'silencio' }]);
  assert.equal(porta.fechou, false);
  timers.at(-1).fn(); // passou o tempo ocioso
  assert.equal(porta.fechou, true);
  assert.equal(g.porta, null);
});

test('primeiro RELATORIO com quadros completos avisa que o nativo chega; o kbps produzido vai ao corte', async () => {
  const { g, filhos, eventos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 9600 });
  const o = g.novaSessaoEnvio('7');
  // Metrica do exe: o encoder produziu ~2 Mbps (tela parada).
  filhos[0].linha({ t: 1, kbps_reais: 2000 });
  const base = { evento: 'relatorio', sessao: o.sessao, esperados: 100, recebidos: 100, kbps: 1966, atrasoMedioUs: 0,
    ecoTempo: 0, ecoEsperaUs: 0 };
  filhos[0].linha({ ...base, quadrosCompletos: 0 });
  filhos[0].linha({ ...base, quadrosCompletos: 12 });
  filhos[0].linha({ ...base, quadrosCompletos: 12 });
  await tick();
  assert.deepEqual(eventos, [{ tipo: 'envio-entregando', sessao: o.sessao, peerId: '7' }]);
  // Perda com o recebido igual ao produzido: corte de 20 %, nao 85 % do recebido.
  const s = g.envio.get(o.sessao);
  s.taxa._ultimoEm = -Infinity; // fora da janela de 100 ms entre relatorios
  filhos[0].linha({ ...base, recebidos: 90, quadrosCompletos: 12 });
  await tick();
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'kbps', valor: 7680 });
});

test('metrica velha do exe nao vale como kbps produzido; exe novo comeca sem a do anterior', async () => {
  let relogio = 0;
  const { g, filhos } = montar({ agora: () => relogio });
  const vistos = [];
  const espiar = (sessao) => {
    g.envio.get(sessao).taxa.relatorio = (_m, opcoes) => { vistos.push(opcoes.kbpsEnviado); return null; };
  };
  const relatorio = (f, sessao) => f.linha({ evento: 'relatorio', sessao, esperados: 100, recebidos: 100,
    kbps: 1966, atrasoMedioUs: 0, ecoTempo: 0, ecoEsperaUs: 0, quadrosCompletos: 12 });
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 9600 });
  const a = g.novaSessaoEnvio('7');
  espiar(a.sessao);
  filhos[0].linha({ t: 1, kbps_reais: 2000 });
  await tick();
  relogio = 1000;
  relatorio(filhos[0], a.sessao);
  await tick();
  // O exe parou de mandar metrica (encoder travado?): 5 s depois ela nao diz o que sai agora.
  relogio = 5000;
  relatorio(filhos[0], a.sessao);
  await tick();
  assert.deepEqual(vistos, [2000, undefined]);

  // O exe cai e sobe outro: a metrica do anterior nao vale para o novo.
  relogio = 5100;
  filhos[0].linha({ t: 9, kbps_reais: 3000 });
  await tick();
  filhos[0].emit('exit', 3);
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 9600 });
  const b = g.novaSessaoEnvio('7');
  espiar(b.sessao);
  relatorio(filhos[1], b.sessao);
  await tick();
  assert.deepEqual(vistos, [2000, undefined, undefined]);
  // Linha atrasada do stdout do exe antigo (rodada 4 do Codex): nao vira metrica do novo.
  filhos[0].linha({ t: 11, kbps_reais: 3000 });
  await tick();
  relatorio(filhos[1], b.sessao);
  await tick();
  assert.deepEqual(vistos, [2000, undefined, undefined, undefined]);
});
