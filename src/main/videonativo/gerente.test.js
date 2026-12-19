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

/** Oferta a um espectador e a resposta aceita: com ela o exe sobe (se nao estava no ar). */
async function aceita(g, peerId = '7', endereco = '192.168.0.9', porta = 9021) {
  const o = g.novaSessaoEnvio(peerId);
  assert.equal(await g.respostaEnvio({ sessao: o.sessao, aceita: true, porta, endereco }), true);
  return o;
}

test('destinoDe: IPv6 entre colchetes', () => {
  assert.equal(destinoDe('192.168.0.5', 9020), '192.168.0.5:9020');
  assert.equal(destinoDe('fe80::1', 9021), '[fe80::1]:9021');
});

test('iniciarEnvio: janela vai para --janela, tela casa o monitor pelo retangulo', async () => {
  const { g, filhos } = montar();
  assert.deepEqual(await g.iniciarEnvio({ sourceId: 'window:2820498:0', fps: 60, kbps: 8000 }), { ok: true,
    geracao: 1 });
  assert.equal(filhos.length, 0, 'o exe so sobe com alguem aceitando');
  await aceita(g);
  assert.deepEqual(filhos[0].args, ['--janela', '2820498', '--fps', '60', '--kbps', '4000', '--altura', '0',
    '--prioridade-gpu', 'off']);
  await g.iniciarEnvio({ sourceId: 'screen:0:0' }); // troca: para o anterior antes
  assert.equal(filhos[0].comandos.at(-1).cmd, 'parar');
  await aceita(g);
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
  assert.equal(await g.respostaEnvio({ sessao: o.sessao, aceita: true, porta: 9021, endereco: '192.168.0.9' }), true);
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'sessao', sessao: o.sessao,
    chave: Buffer.from(o.chave, 'base64').toString('hex'), destino: '192.168.0.9:9021', fecN: 10 });
  assert.deepEqual(g.sessoesDoPeer('7'), [o.sessao]);
  assert.equal(g.fimEnvio(o.sessao, 'fim'), true);
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'fim', sessao: o.sessao, motivo: 1 });
});

test('resposta recusada ou de sessao desconhecida nao sobe o exe', async () => {
  // 18/12/2026: com o espectador recusando ("desligado"), o exe capturava e codificava 720p60 a
  // transmissao inteira com sessoes=0/0.
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = g.novaSessaoEnvio('7');
  assert.equal(await g.respostaEnvio({ sessao: o.sessao, aceita: false, motivo: 'desligado' }), false);
  assert.equal(await g.respostaEnvio({ sessao: 999, aceita: true, porta: 9020, endereco: '1.2.3.4' }), false);
  assert.equal(filhos.length, 0);
  assert.equal(g.exeNoAr, false);
  assert.equal(g.transmitindo, true, 'o envio segue pronto para o proximo que aceitar');
  assert.deepEqual(g.sessoesDoPeer('7'), []);
});

test('RELATORIO com perda corta a taxa; o exe recebe o menor alvo entre as sessoes aceitas', async () => {
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 6000 });
  const a = await aceita(g, '7');
  const b = await aceita(g, '8');
  g.novaSessaoEnvio('9'); // oferta sem resposta: nao conta no alvo
  filhos[0].linha({ evento: 'relatorio', sessao: a.sessao, esperados: 100, recebidos: 80, kbps: 3000,
    atrasoMedioUs: 0, ecoTempo: 0, ecoEsperaUs: 0 });
  await tick();
  // min(4000 * 0.8, 3000 * 0.85) = 2550 para a sessao a; a b segue em 4000 (partida): vale o menor.
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'kbps', valor: 2550 });
  // Sem a sessao a, o alvo volta ao da b.
  g.fimEnvio(a.sessao);
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'kbps', valor: 4000 });
  assert.ok(b.sessao);
});

test('fim de sessao decidido pelo exe vira evento com o motivo em texto', async () => {
  const { g, filhos, eventos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = await aceita(g);
  filhos[0].linha({ evento: 'sessao-fim', sessao: o.sessao, motivo: 5 });
  await tick();
  assert.deepEqual(eventos, [{ tipo: 'envio-fim', sessao: o.sessao, peerId: '7', motivo: 'silencio' }]);
});

test('exe que cai no meio avisa com as sessoes; parar de proposito nao avisa', async () => {
  const { g, filhos, eventos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = await aceita(g);
  filhos[0].emit('exit', 3);
  assert.deepEqual(eventos, [{ tipo: 'envio-caiu', codigo: 3, sessoes: [{ sessao: o.sessao, peerId: '7' }],
    geracao: 1 }]);
  assert.equal(g.transmitindo, false);
  assert.equal(g.novaSessaoEnvio('7'), null);

  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  await aceita(g);
  await g.pararEnvio();
  assert.equal(filhos[1].comandos.at(-1).cmd, 'parar');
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
  assert.deepEqual(await g.iniciarEnvio({ sourceId: 'window:5:0' }), { ok: true, geracao: 1 });
  const o = g.novaSessaoEnvio('7');
  assert.equal(await g.respostaEnvio({ sessao: o.sessao, aceita: true, porta: 9021, endereco: '1.2.3.4' }), false);
  // A sessao aceita volta ao WebRTC pelo mesmo caminho do exe que cai; o envio nativo desliga.
  assert.deepEqual(eventos, [{ tipo: 'envio-caiu', codigo: 'spawn sem pid', sessoes: [{ sessao: o.sessao,
    peerId: '7' }], geracao: 1 }]);
  assert.equal(g.transmitindo, false);
  assert.equal(g.exeNoAr, false);
  assert.equal(g.novaSessaoEnvio('7'), null);
  await tick();
  assert.ok(logs.some((l) => /nao subiu: ENOENT/.test(l)));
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
  const o = await aceita(g);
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
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'kbps', valor: 3200 });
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
  const a = await aceita(g);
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
  const b = await aceita(g);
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

// ---------- Ciclo de vida do exe e taxa de partida (18/12/2026) ----------

test('o exe so sobe com alguem aceitando e para 10 s depois da ultima sessao; o proximo sobe outro', async () => {
  const { g, filhos, timers, eventos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = await aceita(g);
  assert.equal(filhos.length, 1);
  g.fimEnvio(o.sessao);
  const parada = timers.find((t) => t.ms === 10000);
  assert.ok(parada, 'parada agendada');
  assert.equal(g.exeNoAr, true, 'ainda no ar durante a espera');
  parada.fn();
  assert.equal(filhos[0].comandos.at(-1).cmd, 'parar');
  assert.equal(g.exeNoAr, false);
  assert.equal(g.transmitindo, true, 'o envio segue pronto');
  await tick(); // o exe sai (o falso sai no tick seguinte ao parar)
  await aceita(g, '8');
  assert.equal(filhos.length, 2);
  assert.deepEqual(filhos[1].comandos.map((c) => c.cmd), ['sessao']);
  assert.deepEqual(eventos, [], 'parada por ociosidade nao e queda');
});

test('quem aceita durante a espera cancela a parada; o timer velho nao para o exe', async () => {
  const { g, filhos, timers } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = await aceita(g);
  g.fimEnvio(o.sessao);
  const parada = timers.find((t) => t.ms === 10000);
  await aceita(g, '8');
  parada.fn(); // o cancelar falso nao desarma o timer: ele dispara e tem de ser ignorado
  assert.notEqual(filhos[0].comandos.at(-1).cmd, 'parar');
  assert.equal(g.exeNoAr, true);
  assert.equal(filhos.length, 1);
});

test('--prioridade-gpu segue a opcao do app (off por padrao); valor estranho vira off', async () => {
  let modo = 'high';
  const { g, filhos } = montar({ prioridadeGpu: () => modo });
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  await aceita(g);
  assert.deepEqual(filhos[0].args.slice(-2), ['--prioridade-gpu', 'high']);
  modo = 'turbo';
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  await aceita(g);
  assert.deepEqual(filhos[1].args.slice(-2), ['--prioridade-gpu', 'off']);
});

test('pausa feita com o exe parado vale quando ele sobe', async () => {
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  g.pausarEnvio(true);
  await aceita(g);
  assert.deepEqual(filhos[0].comandos.map((c) => c.cmd), ['pausa', 'sessao']);
  assert.equal(filhos[0].comandos[0].valor, 1);
});

test('a proxima sessao com o mesmo espectador parte de onde a anterior parou; sem medida, de 4000', async () => {
  // 17/12/2026: com 0 sessoes a taxa voltava ao teto (12000) e a sessao seguinte partia dele.
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 12000 });
  const a = await aceita(g, '7');
  assert.equal(g.envio.get(a.sessao).taxa.kbps, 4000);
  filhos[0].linha({ evento: 'relatorio', sessao: a.sessao, esperados: 100, recebidos: 80, kbps: 3000,
    atrasoMedioUs: 0, ecoTempo: 0, ecoEsperaUs: 0 });
  await tick();
  g.fimEnvio(a.sessao); // parou em min(4000 * 0.8, 3000 * 0.85) = 2550
  assert.equal(g.kbpsAtual, 2550, 'sem sessao a taxa fica onde estava');
  assert.equal(g.envio.get(g.novaSessaoEnvio('7').sessao).taxa.kbps, 2550);
  assert.equal(g.envio.get(g.novaSessaoEnvio('8').sessao).taxa.kbps, 4000);
  // Teto abaixo da partida: vale o teto.
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 2500 });
  assert.equal(g.envio.get(g.novaSessaoEnvio('9').sessao).taxa.kbps, 2500);
});

test('caminho que nao carrega nem o piso: a sessao acaba com limite e o espectador fica fora do nativo', async () => {
  let relogio = 0;
  const { g, filhos, eventos } = montar({ agora: () => relogio });
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = await aceita(g);
  const s = g.envio.get(o.sessao);
  s.taxa.relatorio = () => {
    s.taxa.insustentavel = true;
    return null;
  };
  filhos[0].linha({ evento: 'relatorio', sessao: o.sessao, esperados: 100, recebidos: 100, kbps: 300,
    atrasoMedioUs: 900000, ecoTempo: 0, ecoEsperaUs: 0, quadrosCompletos: 3 });
  await tick();
  assert.deepEqual(filhos[0].comandos.at(-1), { cmd: 'fim', sessao: o.sessao, motivo: 4 });
  assert.deepEqual(eventos, [{ tipo: 'envio-fim', sessao: o.sessao, peerId: '7', motivo: 'limite' }]);
  assert.equal(g.novaSessaoEnvio('7'), null, 'fora do nativo por 2 min');
  assert.ok(g.novaSessaoEnvio('8'), 'os outros espectadores seguem');
  relogio = 120001;
  assert.ok(g.novaSessaoEnvio('7'));
});

test('o exe novo so sobe depois de o anterior sair (dois juntos disputariam o encoder)', async () => {
  const filhos = [];
  const { g, timers } = montar({
    spawn: (exe, args) => {
      const f = filhoFalso();
      f.args = args;
      f.stdin.write = (l) => f.comandos.push(JSON.parse(l)); // o 'parar' demora: drena o encoder
      filhos.push(f);
      return f;
    },
  });
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  const o = await aceita(g);
  g.fimEnvio(o.sessao);
  timers.find((t) => t.ms === 10000).fn(); // ocioso: manda parar
  const resposta = aceita(g, '8');
  await tick();
  assert.equal(filhos.length, 1, 'o anterior ainda esta saindo');
  filhos[0].emit('exit', 0);
  await resposta;
  assert.equal(filhos.length, 2);
  assert.equal(filhos[1].comandos.at(-1).cmd, 'sessao');
});

const MONITORES = JSON.stringify({ monitores: [
  { indice: 0, x: 0, y: 0, largura: 1920, altura: 1080 }, { indice: 1, x: -1366, y: 156, largura: 1366, altura: 768 },
] });

/** Exe cujo `parar` demora (drena o encoder) e, com `semKill`, que nem o kill tira logo. */
function montarLento({ semKill = false, ...extra } = {}) {
  const filhos = [];
  const m = montar({
    spawn: (exe, args) => {
      const f = filhoFalso();
      f.args = args;
      f.stdin.write = (l) => f.comandos.push(JSON.parse(l));
      if (semKill) f.kill = () => { f.mortes += 1; }; // TerminateProcess e assincrono
      filhos.push(f);
      return f;
    },
    ...extra,
  });
  return { ...m, filhos };
}

// Revisao do Codex (18/12/2026): a lista de monitores leva centenas de ms. Parar (ou trocar de fonte) nesse
// meio tempo deixava a partida antiga voltar depois e armar a fonte que a pessoa ja tinha parado.
test('parar ou trocar enquanto a partida lista os monitores: a partida vencida nao arma nada', async () => {
  let soltar = null;
  const { g, filhos } = montar({ listarMonitores: () => new Promise((r) => { soltar = r; }) });
  const parada = g.iniciarEnvio({ sourceId: 'screen:0:0' });
  await tick();
  await g.pararEnvio();
  soltar(MONITORES);
  assert.deepEqual(await parada, { ok: false, erro: 'parado' });
  assert.equal(g.transmitindo, false);
  assert.equal(g.novaSessaoEnvio('7'), null);
  // Monitor lento, depois janela rapida: fica a janela.
  const trocada = g.iniciarEnvio({ sourceId: 'screen:0:0' });
  await tick();
  // Cada partida (e cada parar) abre uma geracao: 1 a vencida, 2 o parar, 3 a monitor lenta, 4 esta.
  assert.deepEqual(await g.iniciarEnvio({ sourceId: 'window:5:0' }), { ok: true, geracao: 4 });
  soltar(MONITORES);
  assert.deepEqual(await trocada, { ok: false, erro: 'parado' });
  await aceita(g);
  assert.equal(filhos.length, 1);
  assert.deepEqual(filhos[0].args.slice(0, 2), ['--janela', '5']);
});

test('troca de fonte em pausa: o exe da fonte nova sobe pausado', async () => {
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0', pausado: true });
  await aceita(g);
  assert.deepEqual(filhos[0].comandos.map((c) => c.cmd), ['pausa', 'sessao']);
  assert.equal(filhos[0].comandos[0].valor, 1);
});

test('exe que nao sai nem com o kill: o proximo espera o exit, ou mais 2 s, antes de subir', async () => {
  const { g, filhos, timers } = montarLento({ semKill: true });
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  g.fimEnvio((await aceita(g)).sessao);
  timers.find((t) => t.ms === 10000).fn(); // ocioso: manda parar
  const resposta = aceita(g, '8');
  await tick();
  timers.filter((t) => t.ms === 2000)[0].fn(); // 2 s sem sair: kill
  assert.equal(filhos[0].mortes, 1);
  await tick();
  assert.equal(filhos.length, 1, 'kill pedido, processo ainda de pe');
  filhos[0].emit('exit', 1);
  await resposta;
  assert.equal(filhos.length, 2);
  // Agora um que nem depois do kill sai: o segundo prazo libera o proximo.
  g.fimEnvio([...g.envio.keys()][0]);
  timers.filter((t) => t.ms === 10000).at(-1).fn();
  const outra = aceita(g, '9');
  await tick();
  timers.filter((t) => t.ms === 2000).at(-1).fn(); // kill
  await tick();
  assert.equal(filhos.length, 2);
  timers.filter((t) => t.ms === 2000).at(-1).fn(); // mais 2 s: desiste de esperar
  await outra;
  assert.equal(filhos.length, 3);
});

test('aceite que acaba enquanto o exe anterior sai nao sobe um exe vazio', async () => {
  const { g, filhos, timers } = montarLento();
  await g.iniciarEnvio({ sourceId: 'window:5:0' });
  g.fimEnvio((await aceita(g)).sessao);
  timers.find((t) => t.ms === 10000).fn(); // ocioso: manda parar
  const o = g.novaSessaoEnvio('8');
  const resposta = g.respostaEnvio({ sessao: o.sessao, aceita: true, porta: 9021, endereco: '192.168.0.9' });
  await tick();
  g.fimEnvio(o.sessao); // desistiu antes de o anterior sair
  filhos[0].emit('exit', 0);
  assert.equal(await resposta, false);
  assert.equal(filhos.length, 1, 'nenhum exe novo');
  assert.equal(g.exeNoAr, false);
});

test('troca de fonte guarda a taxa de cada sessao; a sala desmontada esquece taxa e espera', async () => {
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 12000 });
  const a = await aceita(g, '7');
  filhos[0].linha({ evento: 'relatorio', sessao: a.sessao, esperados: 100, recebidos: 80, kbps: 3000,
    atrasoMedioUs: 0, ecoTempo: 0, ecoEsperaUs: 0 });
  await tick();
  await g.iniciarEnvio({ sourceId: 'window:6:0', kbps: 12000 }); // troca: para o envio de antes
  assert.equal(g.envio.get(g.novaSessaoEnvio('7').sessao).taxa.kbps, 2550);
  g.esperaPorPeer.set('9', Infinity);
  assert.equal(g.novaSessaoEnvio('9'), null);
  g.esquecerPeers(); // outra sala pode dar os mesmos ids a outras pessoas
  assert.equal(g.envio.get(g.novaSessaoEnvio('7').sessao).taxa.kbps, 4000);
  assert.ok(g.novaSessaoEnvio('9'));
});

test('sessao da sala anterior que acaba depois de esquecerPeers nao grava taxa nem espera no id dela', async () => {
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 12000 });
  const a = await aceita(g, '2');
  const b = await aceita(g, '3');
  const relatorio = (sessao, atrasoMedioUs = 0) => filhos[0].linha({ evento: 'relatorio', sessao, esperados: 100,
    recebidos: 80, kbps: 3000, atrasoMedioUs, ecoTempo: 0, ecoEsperaUs: 0 });
  relatorio(a.sessao);
  await tick();
  g.esquecerPeers(); // reconexao: a sala nova pode dar o id 2 a outra pessoa, e o envio continua
  filhos[0].linha({ evento: 'sessao-fim', sessao: a.sessao, motivo: 1 });
  await tick();
  assert.equal(g.taxaPorPeer.has('2'), false, 'a taxa do 2 de antes nao vale para o 2 de agora');
  assert.equal(g.envio.get(g.novaSessaoEnvio('2').sessao).taxa.kbps, 4000);
  // Um caminho velho que desiste tambem nao bloqueia o id na sala nova.
  g.envio.get(b.sessao).taxa.insustentavel = true;
  relatorio(b.sessao);
  await tick();
  assert.equal(g.esperaPorPeer.has('3'), false);
  assert.ok(g.novaSessaoEnvio('3'));
});

test('espectador: a oferta que esperava a porta e o firewall nao abre por cima da mais nova da mesma origem',
  async () => {
    let liberarFirewall;
    const { g, porta } = montar({ garantirFirewall: () => new Promise((r) => { liberarFirewall = r; }) });
    const chave = Buffer.alloc(16, 1).toString('base64');
    const velha = g.aceitarOferta({ sessao: 7, chave, fecN: 10, origem: '3', protocolo: 1 });
    await tick(); // a porta abriu; o firewall (a primeira vez pode levar segundos) segura a velha
    // Quem transmite trocou de fonte: a oferta nova espera a mesma regra, e entra quando ela vem.
    const nova = g.aceitarOferta({ sessao: 8, chave, fecN: 10, origem: '3', protocolo: 1 });
    await tick();
    liberarFirewall({ ok: true });
    assert.deepEqual(await nova, { aceita: true, porta: 9020 });
    assert.deepEqual(await velha, { aceita: false, motivo: 'substituida' });
    assert.deepEqual(porta.abertas.map((o) => o.sessao), [8], 'so a nova na porta');
    assert.deepEqual([...g.recepcao.keys()], [8]);
  });

// ---------- Rodada 4 do Codex (18/12/2026): a pagina que sai e a porta UDP ----------

/** Uma porta falsa por criarPorta: cada bind espera o teste (binds[i]()) quando `segurarBind`. */
function portasFalsas({ segurarBind = false } = {}) {
  const portas = [];
  const binds = [];
  const criarPorta = () => {
    const p = { numero: 9020 + portas.length, sessoes: [], fechada: false };
    portas.push(p);
    return {
      get porta() { return p.numero; },
      abrir: () => (segurarBind ? new Promise((r) => binds.push(() => r(p.numero))) : Promise.resolve(p.numero)),
      abrirSessao: (op) => { p.sessoes.push(op.sessao); return { aceita: true, substituida: null }; },
      fecharSessao: () => true,
      pedirKeyframe: () => {},
      fechar: () => { p.fechada = true; },
    };
  };
  return { portas, binds, criarPorta };
}

const CHAVE = Buffer.alloc(16, 1).toString('base64');
const oferta = (sessao, origem) => ({ sessao, chave: CHAVE, fecN: 10, origem, protocolo: 1 });

test('pagina que sai: a recepcao fecha antes de esperar o exe, e a sessao que a nova aceita nesse meio fica',
  async () => {
    const { portas, criarPorta } = portasFalsas();
    const { g } = montar({ criarPorta });
    await g.iniciarEnvio({ sourceId: 'window:5:0' });
    await aceita(g); // exe no ar: o encerrar espera ele sair (o falso sai no setImmediate do `parar`)
    assert.equal((await g.aceitarOferta(oferta(7, '3'))).aceita, true);
    const fim = g.encerrar();
    assert.equal(portas[0].fechada, true, 'a porta da pagina que saiu fecha na hora');
    assert.deepEqual(await g.aceitarOferta(oferta(8, '4')), { aceita: true, porta: 9021 });
    await fim; // o exe saiu
    assert.deepEqual([...g.recepcao.keys()], [8]);
    assert.equal(portas[1].fechada, false, 'a da pagina nova fica');
  });

test('pagina que sai com a porta ainda abrindo: a nova nao espera esse bind, e a porta da velha fecha ao abrir',
  async () => {
    const { portas, binds, criarPorta } = portasFalsas({ segurarBind: true });
    const { g } = montar({ criarPorta });
    const velha = g.aceitarOferta(oferta(7, '3'));
    await tick();
    await g.encerrar();
    const nova = g.aceitarOferta(oferta(8, '4'));
    await tick();
    assert.equal(binds.length, 2, 'a pagina nova abre a dela');
    binds[1]();
    assert.deepEqual(await nova, { aceita: true, porta: 9021 });
    binds[0](); // a da pagina que saiu termina de abrir depois
    assert.deepEqual(await velha, { aceita: false, motivo: 'desligado' });
    assert.equal(portas[0].fechada, true, 'sem sessao e sem dono, nao fica no ar');
    assert.equal(portas[1].fechada, false);
    assert.equal(g.porta.porta, 9021);
    assert.deepEqual([...g.recepcao.keys()], [8]);
  });

test('oferta recusada com a porta ja aberta e nenhuma sessao: a porta fecha quando ficar ociosa', async () => {
  const base = portaFalsa();
  const criarPorta = (cb) => {
    const p = base.criar(cb);
    p.abrirSessao = () => ({ aceita: false });
    return p;
  };
  const { g, timers } = montar({ criarPorta });
  assert.deepEqual(await g.aceitarOferta(oferta(7, '3')), { aceita: false, motivo: 'sessao' });
  assert.equal(base.fechou, false);
  for (const t of timers.splice(0)) t.fn();
  assert.equal(base.fechou, true);
  assert.equal(g.porta, null);
});

// ---------- Rodada 5 do Codex (18/12/2026): a regra do firewall presa no UAC ----------

test('regra do firewall presa no UAC: a porta que fecha ociosa reabre na hora para a oferta seguinte', async () => {
  let pedidos = 0;
  const { portas, criarPorta: base } = portasFalsas();
  const criarPorta = (cb) => {
    const p = base(cb);
    const abrir = p.abrirSessao;
    p.abrirSessao = (op) => (op.sessao === 8 ? { aceita: false } : abrir(op));
    return p;
  };
  const { g, timers } = montar({ criarPorta, garantirFirewall: () => { pedidos += 1; return new Promise(() => {}); } });
  const primeira = g.aceitarOferta(oferta(7, '3')); // abre a porta e pede a regra (o UAC na tela)
  await tick();
  const segunda = g.aceitarOferta(oferta(8, '4')); // a porta ja esta aberta: espera o mesmo prazo
  await tick();
  assert.equal(timers.filter((t) => t.ms === 20000).length, 1, 'um prazo so, o do pedido');
  timers.find((t) => t.ms === 20000).fn();
  assert.deepEqual(await primeira, { aceita: true, porta: 9020 });
  assert.deepEqual(await segunda, { aceita: false, motivo: 'sessao' });
  g._fimRecepcao(7, 'fim'); // o fim que a porta avisa (aoFim): sem sessao, ela fecha ociosa
  timers.filter((t) => t.ms === 10000).at(-1).fn();
  assert.equal(g.porta, null);
  const terceira = await g.aceitarOferta(oferta(9, '5'));
  assert.equal(portas.length, 2, 'reabre sem esperar o pedido da regra que segue no UAC');
  assert.equal(pedidos, 1, 'e nao pede a regra de novo com um pedido em curso');
  assert.deepEqual(terceira, { aceita: true, porta: 9021 }, 'nem espera: o prazo do pedido ja passou');
});

test('regra do firewall que nao responde: a sessao abre sem ela depois de 20 s', async () => {
  const logs = [];
  const { g, timers } = montar({ garantirFirewall: () => new Promise(() => {}), log: (l) => logs.push(l) });
  let r = null;
  void g.aceitarOferta(oferta(7, '3')).then((x) => { r = x; });
  await tick();
  assert.equal(r, null, 'espera a regra');
  const prazo = timers.find((t) => t.ms === 20000);
  assert.ok(prazo);
  prazo.fn();
  await tick();
  assert.deepEqual(r, { aceita: true, porta: 9020 });
  assert.ok(logs.some((l) => /firewall sem resposta em 20 s; a sessao abre sem a regra/.test(l)));
});

test('regra do firewall que responde a tempo: o prazo cai e a sessao abre', async () => {
  let liberar;
  const cancelados = [];
  const { g, timers } = montar({ garantirFirewall: () => new Promise((ok) => { liberar = ok; }),
    cancelar: (t) => cancelados.push(t) });
  const p = g.aceitarOferta(oferta(7, '3'));
  await tick();
  liberar({ ok: true });
  assert.deepEqual(await p, { aceita: true, porta: 9020 });
  assert.deepEqual(cancelados, [timers.findIndex((t) => t.ms === 20000) + 1]);
});

test('porta que fecha ociosa enquanto a oferta esperava a regra: ela reabre a porta e entra', async () => {
  const { portas, criarPorta } = portasFalsas();
  const { g, timers } = montar({ criarPorta, garantirFirewall: () => new Promise(() => {}) });
  const primeira = g.aceitarOferta(oferta(7, '3'));
  await tick();
  // A porta ociosa fecha no meio da espera (o fechamento armado por uma sessao que acabou antes).
  g._agendarFecharPorta();
  timers.find((t) => t.ms === 10000).fn();
  assert.equal(g.porta, null);
  timers.find((t) => t.ms === 20000).fn();
  assert.deepEqual(await primeira, { aceita: true, porta: 9021 });
  assert.equal(portas[0].fechada, true);
  assert.deepEqual(portas[1].sessoes, [7]);
});

test('oferta que encontra a porta aberta com a regra ainda correndo tambem espera a regra', async () => {
  let liberar;
  const { g } = montar({ garantirFirewall: () => new Promise((ok) => { liberar = ok; }) });
  void g.aceitarOferta(oferta(7, '3'));
  await tick();
  let r = null;
  void g.aceitarOferta(oferta(8, '4')).then((x) => { r = x; });
  await tick();
  assert.equal(r, null, 'o video dela viria barrado pelo firewall');
  liberar({ ok: true });
  await tick();
  assert.deepEqual(r, { aceita: true, porta: 9020 });
});

test('pedido da regra preso: o prazo e do pedido; a oferta seguinte espera so o resto, e as depois dele entram direto',
  async () => {
    const logs = [];
    const { g, timers } = montar({ garantirFirewall: () => new Promise(() => {}), log: (l) => logs.push(l) });
    const r = {};
    void g.aceitarOferta(oferta(7, '3')).then((x) => { r[7] = x; }); // abre a porta e pede a regra
    await tick();
    // 15 s depois quem transmite desiste da primeira e manda outra: ela espera o mesmo prazo, nao outros 20 s.
    void g.aceitarOferta(oferta(8, '3')).then((x) => { r[8] = x; });
    await tick();
    assert.equal(timers.filter((x) => x.ms === 20000).length, 1);
    assert.equal(r[8], undefined);
    timers.find((x) => x.ms === 20000).fn(); // 20 s do pedido: 5 s depois da segunda
    await tick();
    assert.equal(r[7].aceita, false, 'a primeira, que quem transmite ja encerrou');
    assert.equal(r[8].aceita, true, 'responde a tempo (quem transmite espera 15 s da saida dela)');
    g.fimRecepcao(8, 'fim');
    // As seguintes nem esperam, com o pedido ainda no ar.
    assert.equal((await g.aceitarOferta(oferta(9, '3'))).aceita, true);
    assert.equal(logs.filter((l) => /firewall sem resposta em 20 s/.test(l)).length, 1);
  });

test('relatorio do exe leva ao controle de taxa se a transmissao esta pausada', async () => {
  const { g, filhos } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 9600 });
  const a = await aceita(g);
  const vistos = [];
  g.envio.get(a.sessao).taxa.relatorio = (_m, opcoes) => { vistos.push(opcoes.pausado); return null; };
  const relatorio = () => filhos[0].linha({ evento: 'relatorio', sessao: a.sessao, esperados: 0, recebidos: 0,
    kbps: 0, atrasoMedioUs: 0, ecoTempo: 0, ecoEsperaUs: 0, quadrosCompletos: 0 });
  relatorio();
  g.pausarEnvio(true);
  relatorio();
  g.pausarEnvio(false);
  relatorio();
  await tick();
  assert.deepEqual(vistos, [false, true, false]);
});

test('pausa e volta recomecam a conta da taxa de cada sessao (so quando mudam)', async () => {
  const { g } = montar();
  await g.iniciarEnvio({ sourceId: 'window:5:0', kbps: 9600 });
  const a = await aceita(g);
  let vezes = 0;
  g.envio.get(a.sessao).taxa.pausaMudou = () => { vezes += 1; };
  g.pausarEnvio(true);
  g.pausarEnvio(true);
  g.pausarEnvio(false);
  assert.equal(vezes, 2);
});
