'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { criarServicoAudio, ESPERA_RESPOSTA_MS } = require('./audioservico');

/** utilityProcess de mentira: guarda o que o main manda e deixa o teste responder pelo filho. */
function filhoFalso() {
  const f = new EventEmitter();
  f.pid = 777;
  f.stdout = null;
  f.stderr = null;
  f.enviados = [];
  f.postMessage = (m, portas = []) => f.enviados.push({ m, portas });
  f.mortes = 0;
  f.kill = () => {
    f.mortes += 1;
    setImmediate(() => f.emit('exit', 1));
  };
  f.responder = (m) => f.emit('message', m);
  f.anunciar = () => f.responder({ tipo: 'servico', addon: true, prioridade: 'acima do normal' });
  f.ultimo = () => f.enviados.at(-1)?.m;
  return f;
}

function montar({ env = {}, fork = null } = {}) {
  const filhos = [];
  const timers = new Map();
  const logs = [];
  let canais = 0;
  let proximoTimer = 0;
  class Canal {
    constructor() {
      canais += 1;
      const porta = (lado) => ({ nome: `${lado}-${canais}`, fechada: false, close() { this.fechada = true; } });
      this.port1 = porta('p1');
      this.port2 = porta('p2');
    }
  }
  const s = criarServicoAudio({
    utilityProcess: { fork: fork || ((script, args, op) => {
      const f = filhoFalso();
      Object.assign(f, { script, args, op });
      filhos.push(f);
      return f;
    }) },
    MessageChannelMain: Canal,
    script: 'audioservico-filho.js',
    log: (l) => logs.push(l),
    env,
    esperar: (fn, ms) => {
      proximoTimer += 1;
      timers.set(proximoTimer, { fn, ms });
      return proximoTimer;
    },
    cancelar: (id) => timers.delete(id),
    agora: () => 0,
  });
  /** Dispara o timer pendente mais novo (o prazo da espera em curso). */
  const estourar = () => {
    const [id, t] = [...timers].at(-1);
    timers.delete(id);
    assert.equal(t.ms, ESPERA_RESPOSTA_MS);
    t.fn();
  };
  return { s, filhos, timers, logs, estourar };
}

const tick = () => new Promise((r) => setImmediate(r));

function pedido(m, captureId = 1, { entregarPorta } = {}) {
  const c = { portas: [], fins: [], finsOp: [] };
  c.r = m.s.iniciar({ captureId, pid: 12, excluir: false, entregarPorta: entregarPorta || ((p) => c.portas.push(p)),
    aoFim: (e, op) => { c.fins.push(e); c.finsOp.push(op); } });
  return c;
}

/** Uma captura ate a pagina receber a porta. */
async function ativa(m, captureId = 1, { anunciar = true } = {}) {
  const c = pedido(m, captureId);
  const f = m.filhos.at(-1);
  if (anunciar) f.anunciar();
  await tick();
  f.responder({ tipo: 'pronto', captureId, ok: true });
  assert.deepEqual(await c.r, { ok: true });
  return c;
}

test('a captura sobe no servico: um processo so, iniciar com a porta, a outra ponta vai a pagina', async () => {
  const m = montar();
  const a = await ativa(m, 1);
  const f = m.filhos[0];
  assert.equal(f.script, 'audioservico-filho.js');
  assert.equal(f.op.stdio, 'pipe');
  assert.deepEqual(f.enviados[0].m, { tipo: 'iniciar', captureId: 1, pid: 12, excluir: false });
  assert.equal(f.enviados[0].portas[0].nome, 'p1-1');
  assert.deepEqual(a.portas.map((p) => p.nome), ['p2-1']);
  // Segunda captura: o mesmo servico.
  await ativa(m, 2, { anunciar: false });
  assert.equal(m.filhos.length, 1);
  assert.equal(m.s.capturas, 2);
  assert.ok(m.logs.some((l) => /servico de audio no ar \(pid 777, prioridade acima do normal\)/.test(l)));
  assert.equal(m.timers.size, 0, 'nenhum prazo pendurado depois das respostas');
});

test('recusa da captura (processo sumiu) volta como erro, sem largar o servico', async () => {
  const m = montar();
  const c = pedido(m);
  m.filhos[0].anunciar();
  await tick();
  m.filhos[0].responder({ tipo: 'pronto', captureId: 1, ok: false, erro: 'processo sumiu' });
  assert.deepEqual(await c.r, { ok: false, erro: 'processo sumiu', semServico: false });
  assert.equal(m.s.disponivel, true);
  assert.equal(m.s.capturas, 0);
  assert.deepEqual(c.portas, []);
});

test('addon que nao carrega no servico: esta e as proximas capturas vao ao main', async () => {
  const m = montar();
  const c = pedido(m);
  m.filhos[0].responder({ tipo: 'servico', addon: false, erro: 'The specified module could not be found.' });
  const res = await c.r;
  assert.equal(res.ok, false);
  assert.equal(res.semServico, true);
  assert.equal(m.s.disponivel, false);
  assert.equal((await pedido(m, 2).r).semServico, true);
  assert.equal(m.filhos.length, 1, 'nao tenta subir de novo');
  assert.ok(m.logs.some((l) => /desligado \(addon no servico/.test(l)));
});

test('servico que sai antes de se anunciar, ou que nao se anuncia no prazo, fica desligado', async () => {
  const saiu = montar();
  const c = pedido(saiu);
  saiu.filhos[0].emit('exit', -1073741515);
  assert.equal((await c.r).semServico, true);
  assert.equal(saiu.s.disponivel, false);
  assert.ok(saiu.logs.some((l) => /saiu ao subir \(codigo -1073741515\)/.test(l)));

  const mudo = montar();
  const d = pedido(mudo);
  mudo.estourar();
  assert.equal((await d.r).semServico, true);
  assert.equal(mudo.s.disponivel, false);
  assert.equal(mudo.filhos[0].mortes, 1);
});

test('servico sem resposta a iniciar no prazo: desiste dele e a captura vai ao main', async () => {
  const m = montar();
  const c = pedido(m);
  m.filhos[0].anunciar();
  await tick();
  m.estourar();
  assert.deepEqual(await c.r, { ok: false, erro: 'sem resposta', semServico: true });
  assert.equal(m.s.disponivel, false);
  assert.equal(m.filhos[0].mortes, 1);
  assert.ok(ESPERA_RESPOSTA_MS > 5000, 'acima dos 5 s em que o proprio addon desiste da ativacao');
});

test('GOLIVE_AUDIO_SERVICO=0 e fork que lanca: tudo pelo main, sem processo', async () => {
  const desligado = montar({ env: { GOLIVE_AUDIO_SERVICO: '0' } });
  assert.equal(desligado.s.disponivel, false);
  assert.equal((await pedido(desligado).r).semServico, true);
  assert.equal(desligado.filhos.length, 0);

  const quebrado = montar({ fork: () => { throw new Error('sem utility'); } });
  assert.equal((await pedido(quebrado).r).semServico, true);
  assert.equal(quebrado.s.disponivel, false);
});

test('parada enquanto sobe: antes do iniciar, com a resposta de parada, ou cruzando com o pronto', async () => {
  const m = montar();
  // 1. Ainda esperando o servico se anunciar: nem manda o iniciar.
  const a = pedido(m, 1);
  m.s.parar(1);
  m.filhos[0].anunciar();
  assert.deepEqual(await a.r, { ok: false, erro: 'parada', semServico: false });
  assert.equal(m.filhos[0].enviados.length, 0);
  // 2. Iniciar ja enviado: o filho para a captura e responde 'parada'.
  const b = pedido(m, 2);
  await tick();
  m.s.parar(2);
  assert.deepEqual(m.filhos[0].ultimo(), { tipo: 'parar', captureId: 2 });
  m.filhos[0].responder({ tipo: 'pronto', captureId: 2, ok: false, erro: 'parada' });
  assert.deepEqual(await b.r, { ok: false, erro: 'parada', semServico: false });
  // 3. O pronto ok cruzou com a parada: a captura que subiu para, e a pagina nao recebe porta.
  const c = pedido(m, 3);
  await tick();
  assert.deepEqual(m.filhos[0].ultimo(), { tipo: 'iniciar', captureId: 3, pid: 12, excluir: false });
  m.s.parar(3);
  m.filhos[0].responder({ tipo: 'pronto', captureId: 3, ok: true });
  assert.deepEqual(await c.r, { ok: false, erro: 'parada', semServico: false });
  assert.deepEqual(m.filhos[0].ultimo(), { tipo: 'parar', captureId: 3 });
  assert.deepEqual([a, b, c].map((x) => x.portas.length), [0, 0, 0]);
  assert.equal(m.s.capturas, 0);
  assert.equal(m.s.disponivel, true);
});

test('fim depois de ativa vira aoFim; parada pedida manda parar e nao chama aoFim', async () => {
  const m = montar();
  const a = await ativa(m, 1);
  const b = await ativa(m, 2, { anunciar: false });
  m.filhos[0].responder({ tipo: 'fim', captureId: 1, erro: 'AUDCLNT_E_DEVICE_INVALIDATED' });
  assert.deepEqual(a.fins, ['AUDCLNT_E_DEVICE_INVALIDATED']);
  m.s.parar(2);
  assert.deepEqual(m.filhos[0].ultimo(), { tipo: 'parar', captureId: 2 });
  m.filhos[0].responder({ tipo: 'fim', captureId: 2, erro: 'capture-ended' }); // atrasado: ja parada
  assert.deepEqual(b.fins, []);
  assert.equal(m.s.capturas, 0);
});

test('servico que cai religa as capturas com portas novas; 3 quedas em 1 min desligam', async () => {
  const m = montar();
  const a = await ativa(m, 1);
  const religar = async () => {
    m.filhos.at(-1).emit('exit', 3);
    const novo = m.filhos.at(-1);
    novo.anunciar();
    await tick();
    assert.deepEqual(novo.enviados[0].m, { tipo: 'iniciar', captureId: 1, pid: 12, excluir: false });
    novo.responder({ tipo: 'pronto', captureId: 1, ok: true });
    await tick();
  };
  await religar();
  assert.equal(m.filhos.length, 2);
  assert.deepEqual(a.portas.map((p) => p.nome), ['p2-1', 'p2-2'], 'a pagina recebe a porta nova, mesmo id');
  assert.deepEqual(a.fins, []);
  await religar();
  m.filhos.at(-1).emit('exit', 3); // terceira queda no minuto
  assert.equal(m.s.disponivel, false);
  assert.equal(a.fins.length, 1);
  assert.match(a.fins[0], /3 quedas em 60 s/);
  assert.equal(m.filhos.length, 3, 'nao sobe um quarto');
  // O defeito pode ser do addon: nem a ativa segue no main nem a proxima captura vai a ele.
  assert.equal(a.finsOp[0].semServico, false);
  assert.equal(m.s.recusaMain, true);
  assert.deepEqual(await pedido(m, 9).r, { ok: false, erro: '3 quedas em 60 s', semServico: false });
  assert.match(m.logs.join('\n'), /sem captura de som por processo ate reabrir o app/);
});

test('servico que nao volta depois de uma queda: a ativa acaba com semServico (o main a segue)', async () => {
  const m = montar();
  const a = await ativa(m, 1);
  m.filhos[0].emit('exit', 3);
  m.filhos[1].emit('exit', 1); // o substituto sai antes de se anunciar
  await tick();
  await tick();
  assert.equal(m.s.disponivel, false);
  assert.equal(m.s.recusaMain, false);
  assert.equal(a.fins.length, 1);
  assert.deepEqual({ ...a.finsOp[0] }, { semServico: true });
});

test('porta que nao chega a pagina (frame morto): a captura para no servico e volta como erro', async () => {
  const m = montar();
  const c = pedido(m, 1, { entregarPorta: () => { throw new Error('Render frame was disposed'); } });
  m.filhos[0].anunciar();
  await tick();
  m.filhos[0].responder({ tipo: 'pronto', captureId: 1, ok: true });
  assert.deepEqual(await c.r, { ok: false, erro: 'porta: Render frame was disposed', semServico: false });
  assert.deepEqual(m.filhos[0].ultimo(), { tipo: 'parar', captureId: 1 });
  assert.equal(m.s.capturas, 0);
});

test('porta que nao chega a pagina na religacao: a ativa acaba com o fim dela, em vez de sumir', async () => {
  const m = montar();
  let entregas = 0;
  const a = pedido(m, 1, { entregarPorta: () => {
    entregas += 1;
    if (entregas > 1) throw new Error('Render frame was disposed');
  } });
  m.filhos[0].anunciar();
  await tick();
  m.filhos[0].responder({ tipo: 'pronto', captureId: 1, ok: true });
  assert.deepEqual(await a.r, { ok: true });
  m.filhos[0].emit('exit', 3); // queda: religa num servico novo
  const novo = m.filhos[1];
  novo.anunciar();
  await tick();
  novo.responder({ tipo: 'pronto', captureId: 1, ok: true });
  await tick();
  await tick();
  assert.deepEqual(a.fins, ['servico de audio: porta: Render frame was disposed']);
  assert.deepEqual({ ...a.finsOp[0] }, { semServico: false });
  assert.deepEqual(novo.ultimo(), { tipo: 'parar', captureId: 1 });
  assert.equal(m.s.capturas, 0);
});

test('servico sem resposta com uma captura no ar: ele morre antes de ela seguir no main', async () => {
  const m = montar();
  let mortesNoFim = null;
  const a = pedido(m, 1);
  m.filhos[0].anunciar();
  await tick();
  m.filhos[0].responder({ tipo: 'pronto', captureId: 1, ok: true });
  assert.deepEqual(await a.r, { ok: true });
  m.s.iniciar({ captureId: 2, pid: 13, excluir: false, entregarPorta: () => {}, aoFim: () => {} });
  await tick();
  // A do main sobe dentro do aoFim (main.js): o servico tem de ja estar morto ali.
  a.fins.push = (e) => { mortesNoFim = m.filhos[0].mortes; Array.prototype.push.call(a.fins, e); };
  m.estourar(); // a captura 2 nao respondeu no prazo
  assert.equal(mortesNoFim, 1, 'kill antes do aoFim');
  assert.deepEqual({ ...a.finsOp[0] }, { semServico: true });
});

/** Servico no ar com a captura 1 ativa, e o filho que recusa o kill (conta as tentativas em `kills()`). */
async function comKillRecusado() {
  const m = montar();
  const a = pedido(m, 1);
  m.filhos[0].anunciar();
  await tick();
  m.filhos[0].responder({ tipo: 'pronto', captureId: 1, ok: true });
  await a.r;
  let kills = 0;
  m.filhos[0].kill = () => {
    kills += 1;
    return false;
  };
  m.s.iniciar({ captureId: 2, pid: 13, excluir: false, entregarPorta: () => {}, aoFim: () => {} });
  await tick();
  m.estourar();
  return { m, a, kills: () => kills };
}

test('servico que recusa o kill: pede que ele mesmo saia, e o fim do app tenta o kill de novo', async () => {
  const { m, a, kills } = await comKillRecusado();
  assert.ok(m.logs.some((l) => /pid 777\) recusou o kill; pedindo que ele mesmo saia/.test(l)), m.logs.join('\n'));
  assert.deepEqual(m.filhos[0].enviados.at(-1).m, { tipo: 'sair' });
  assert.deepEqual({ ...a.finsOp[0] }, { semServico: true }, 'a captura segue no main mesmo assim');
  assert.equal(kills(), 1);
  m.s.encerrar();
  assert.equal(kills(), 2, 'o fim do app tenta de novo');
});

test('servico que recusou o kill e saiu depois: o fim do app nao tenta de novo', async () => {
  const { m, kills } = await comKillRecusado();
  m.filhos[0].emit('exit', 0); // saiu com o 'sair'
  m.s.encerrar();
  assert.equal(kills(), 1);
});

// A partida pendente pode ser a que derrubou o servico (o addon com aquele processo): no main ela derrubaria
// o app, e a sala de quem hospeda. Ela tenta no servico novo, e QUEDAS_MAX encerra o laco.
test('queda com uma partida pendente: ela tenta no servico novo, nao no main; caindo de novo, outra vez', async () => {
  const m = montar();
  const a = await ativa(m, 1);
  const b = pedido(m, 2);
  await tick(); // iniciar da 2 enviado, sem resposta
  m.filhos[0].emit('exit', 3);
  // A 1 (ativa) religa no servico novo e a 2 tenta nele; ele cai antes de responder: as duas vao a um terceiro.
  m.filhos[1].anunciar();
  await tick();
  const iniciados = (f) => f.enviados.filter((e) => e.m.tipo === 'iniciar').map((e) => e.m.captureId);
  assert.deepEqual(iniciados(m.filhos[1]), [1, 2]);
  m.filhos[1].emit('exit', 3);
  await tick();
  assert.equal(m.filhos.length, 3);
  m.filhos[2].anunciar();
  await tick();
  assert.deepEqual(iniciados(m.filhos[2]), [1, 2]);
  m.filhos[2].responder({ tipo: 'pronto', captureId: 1, ok: true });
  m.filhos[2].responder({ tipo: 'pronto', captureId: 2, ok: true });
  assert.deepEqual(await b.r, { ok: true });
  assert.deepEqual(a.portas.map((p) => p.nome), ['p2-1', 'p2-5']);
  assert.deepEqual(b.portas.map((p) => p.nome), ['p2-6']);
  assert.deepEqual(a.fins, []);
  assert.equal(m.s.capturas, 2);
});

test('encerrar mata o servico sem tratar como queda', async () => {
  const m = montar();
  const a = await ativa(m, 1);
  m.s.encerrar();
  await tick();
  assert.equal(m.filhos[0].mortes, 1);
  assert.equal(m.filhos.length, 1, 'nao religa');
  assert.deepEqual(a.fins, []);
  assert.equal(m.s.disponivel, false);
});

test('encerrar duas vezes (window-all-closed e will-quit): a segunda nao quebra e tenta o kill recusado de novo',
  async () => {
    const { m, kills } = await comKillRecusado();
    m.s.encerrar();
    m.s.encerrar();
    assert.equal(kills(), 3);
    assert.equal(m.s.disponivel, false);
  });
