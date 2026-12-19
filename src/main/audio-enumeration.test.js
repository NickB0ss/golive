'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Executa os handlers reais sem iniciar Electron nem enumerar audio pessoal.
function handlers(audioAddon) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf("ipcMain.handle('audio:findDiscordPid'");
  const end = source.indexOf("ipcMain.handle('audio:pidForSource'", start);
  const result = new Map();
  vm.runInNewContext(source.slice(start, end), {
    audioAddon, process: { pid: 99 }, ipcMain: { handle: (name, fn) => result.set(name, fn) },
    noMain: (_nome, fn) => fn(), // cronometro do main.js (travadiag): fora do trecho recortado
  });
  return result;
}

test('IPC diferencia enumeracao valida vazia de falha e addon ausente', () => {
  for (const [channel, method] of [['audio:listRenderPids', 'listAudioRenderPids'],
    ['audio:listProcessNames', 'listProcessNames']]) {
    const empty = handlers({ [method]: () => [] }).get(channel)();
    assert.equal(empty.ok, true);
    assert.equal(empty.items.length, 0);
    const failure = handlers({ [method]() { throw new Error('API failed'); } }).get(channel)();
    assert.equal(failure.ok, false);
    assert.equal(failure.error, 'API failed');
    assert.equal(handlers(null).get(channel)().ok, false);
  }
});

// servicoAudio: o gerente do servico de audio (audioservico.js); por padrao indisponivel, o caminho antigo.
function captureHandlers(audioAddon, servicoAudio = { disponivel: false }) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf("ipcMain.handle('audio:startCapture'");
  const stop = source.indexOf("ipcMain.handle('audio:stopCapture'", start);
  const end = source.indexOf('\n});', stop) + 4;
  const activeCaptures = new Map();
  const result = new Map();
  vm.runInNewContext(source.slice(start, end), { audioAddon, activeCaptures, capturaDonos: new WeakMap(), nextCaptureId: 1,
    console, ipcMain: { handle: (name, fn) => result.set(name, fn) },
    noMain: (_nome, fn) => fn(), logger: { log() {} }, servicoAudio });
  return { result, activeCaptures };
}

test('IPC propaga falha depois de ready por captureId e libera registro uma vez', async () => {
  let notify;
  let stopped = 0;
  const sent = [];
  const { result, activeCaptures } = captureHandlers({ LoopbackCapture: class {
    constructor(_pid, _exclude, _onData, onReady) { notify = onReady; }
    stop() { stopped += 1; }
  } });
  const starting = result.get('audio:startCapture')({ sender: {
    isDestroyed: () => false, send: (...args) => sent.push(args),
  } }, { pid: 12 });
  notify(true, '');
  const activation = await starting;
  assert.equal(activation.ok, true);
  notify(false, 'GetBuffer HRESULT');
  assert.deepEqual(sent, [['audio:ended', activation.captureId, 'GetBuffer HRESULT']]);
  assert.equal(activeCaptures.size, 0);
  assert.equal(stopped, 1);
  notify(false, 'duplicado');
  result.get('audio:stopCapture')({}, activation.captureId);
  assert.equal(stopped, 1);
  assert.equal(sent.length, 1);
});

// Servico de audio (dez/2026): a captura roda no utilityProcess e o PCM vai por uma porta direto a worklet.
function servicoFalso(respostas) {
  const s = { disponivel: true, pedidos: [], paradas: [], iniciar(op) {
    s.pedidos.push(op);
    return respostas.shift()(op);
  }, parar(id) { s.paradas.push(id); } };
  return s;
}
const remetente = (enviados) => ({ isDestroyed: () => false, send: (...a) => enviados.push(['send', ...a]),
  postMessage: (...a) => enviados.push(['postMessage', ...a]) });

test('IPC pelo servico de audio: registra na partida, manda a porta, avisa o fim uma vez', async () => {
  const enviados = [];
  let registradaNaPartida = null;
  let ativa;
  const servico = servicoFalso([(op) => {
    ativa = op;
    registradaNaPartida = handlers.activeCaptures.has(op.captureId);
    return Promise.resolve({ ok: true });
  }]);
  const handlers = captureHandlers({ LoopbackCapture: class { constructor() { assert.fail('nao vai pelo main'); } } },
    servico);
  const r = await handlers.result.get('audio:startCapture')({ sender: remetente(enviados) },
    { pid: 12, exclude: true });
  assert.deepEqual({ ...r }, { ok: true, captureId: 1, servico: true });
  assert.equal(registradaNaPartida, true, 'a limpeza da pagina alcanca a captura que ainda sobe');
  assert.equal(ativa.excluir, true);
  const porta = { close() {} };
  ativa.entregarPorta(porta);
  // Objetos criados na VM: compara campo a campo (deepStrictEqual olha o prototipo).
  const [como, canal, dados, portas] = enviados[0];
  assert.deepEqual([como, canal, dados.captureId, portas.length, portas[0]],
    ['postMessage', 'audio:porta', 1, 1, porta]);
  ativa.aoFim('AUDCLNT_E_DEVICE_INVALIDATED');
  ativa.aoFim('duplicado');
  assert.deepEqual(enviados.slice(1), [['send', 'audio:ended', 1, 'AUDCLNT_E_DEVICE_INVALIDATED']]);
  assert.equal(handlers.activeCaptures.size, 0);
  // A parada pedida pela pagina vai ao servico.
  const servico2 = servicoFalso([() => Promise.resolve({ ok: true })]);
  const h2 = captureHandlers({}, servico2);
  const r2 = await h2.result.get('audio:startCapture')({ sender: remetente([]) }, { pid: 12 });
  h2.result.get('audio:stopCapture')({}, r2.captureId);
  assert.deepEqual(servico2.paradas, [r2.captureId]);
  assert.equal(h2.activeCaptures.size, 0);
});

test('IPC pelo servico: sem servico recua ao main; recusa e parada na subida nao recuam', async () => {
  const noMain = []; // onReady de cada LoopbackCapture criada pelo caminho antigo
  const addon = { LoopbackCapture: class { constructor(_p, _e, _d, onReady) { noMain.push(onReady); } stop() {} } };
  const semServico = captureHandlers(addon, servicoFalso([() => Promise.resolve({ ok: false, erro: 'addon',
    semServico: true })]));
  const indo = semServico.result.get('audio:startCapture')({ sender: remetente([]) }, { pid: 12 });
  await new Promise((r) => setImmediate(r));
  noMain[0](true, '');
  const r = await indo;
  assert.equal(r.ok, true);
  assert.equal(r.servico, undefined, 'caminho antigo');
  assert.equal(r.captureId, 2, 'o id da tentativa no servico nao e reaproveitado');
  assert.deepEqual([...semServico.activeCaptures.keys()], [2]);

  const recusa = captureHandlers(addon, servicoFalso([() => Promise.resolve({ ok: false, erro: 'processo sumiu',
    semServico: false })]));
  const r2 = await recusa.result.get('audio:startCapture')({ sender: remetente([]) }, { pid: 12 });
  assert.deepEqual({ ...r2 }, { ok: false, error: 'processo sumiu' });
  assert.equal(noMain.length, 1, 'recusa do processo nao tenta de novo pelo main');
  assert.equal(recusa.activeCaptures.size, 0);

  // A pagina foi limpa enquanto a captura subia: mesmo sem servico, nada de recomecar pelo main.
  let limpar;
  const limpa = captureHandlers(addon, servicoFalso([() => new Promise((resolve) => {
    limpar = () => resolve({ ok: false, erro: 'servico caiu', semServico: true });
  })]));
  const indo3 = limpa.result.get('audio:startCapture')({ sender: remetente([]) }, { pid: 12 });
  await new Promise((r) => setImmediate(r));
  limpa.activeCaptures.clear(); // pararCapturasDe
  limpar();
  assert.deepEqual({ ...(await indo3) }, { ok: false, error: 'parada' });
  assert.equal(noMain.length, 1);
});

test('IPC deixa falha ao localizar Discord chegar ao resultado parcial do renderer', () => {
  const failure = handlers({ findDiscordRootPid() { throw new Error('snapshot'); } });
  assert.throws(() => failure.get('audio:findDiscordPid')(), /snapshot/);
});

// Revisao do Codex (18/12/2026): a captura ativa acabava com o servico que nao voltava, e a transmissao
// ficava muda ate trocar a fonte. Agora ela segue no main, no mesmo id (a pagina continua com o mesmo no).
test('IPC pelo servico: servico que nao volta deixa a captura ativa seguir no main, no mesmo id', async () => {
  const noMain = []; // {onData, onReady} de cada LoopbackCapture do caminho antigo
  const addon = { LoopbackCapture: class {
    constructor(pid, excluir, onData, onReady) { noMain.push({ pid, excluir, onData, onReady }); }
    stop() {}
  } };
  let ativa;
  const enviados = [];
  const h = captureHandlers(addon, servicoFalso([(op) => { ativa = op; return Promise.resolve({ ok: true }); }]));
  const r = await h.result.get('audio:startCapture')({ sender: remetente(enviados) }, { pid: 12, exclude: true });
  assert.equal(r.servico, true);
  ativa.aoFim('servico de audio: saiu ao subir (codigo 1)', { semServico: true });
  assert.equal(noMain.length, 1);
  assert.deepEqual([noMain[0].pid, noMain[0].excluir], [12, true]);
  assert.deepEqual([...h.activeCaptures.keys()], [r.captureId], 'o mesmo id, ja registrado');
  noMain[0].onReady(true, '');
  await new Promise((resolve) => setImmediate(resolve));
  noMain[0].onData(new Float32Array(960), 2, 48000);
  assert.deepEqual(enviados.map((e) => e.slice(0, 3)), [['send', 'audio:chunk', r.captureId]],
    'sem audio:ended: o no da pagina segue recebendo');

  // O main tambem recusa (o processo sumiu): ai sim acaba, uma vez.
  const enviados2 = [];
  const h2 = captureHandlers(addon, servicoFalso([(op) => { ativa = op; return Promise.resolve({ ok: true }); }]));
  const r2 = await h2.result.get('audio:startCapture')({ sender: remetente(enviados2) }, { pid: 13 });
  ativa.aoFim('servico de audio: sem resposta ao subir em 8 s', { semServico: true });
  noMain.at(-1).onReady(false, 'processo sumiu');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(enviados2, [['send', 'audio:ended', r2.captureId, 'processo sumiu']]);
  assert.equal(h2.activeCaptures.size, 0);
});

test('IPC pelo servico: depois de quedas seguidas (recusaMain) a captura nova nao vai ao main', async () => {
  const addon = { LoopbackCapture: class { constructor() { assert.fail('o defeito pode ser do addon'); } } };
  const h = captureHandlers(addon, { disponivel: false, recusaMain: true });
  const r = await h.result.get('audio:startCapture')({ sender: remetente([]) }, { pid: 12 });
  assert.deepEqual({ ...r }, { ok: false, error: 'servico-caiu' });
  assert.equal(h.activeCaptures.size, 0);
});

// Rodada 3 do Codex (18/12/2026): a pagina ja sabe o id da captura que o servico deixou, entao pode para-la com
// ela ainda ativando no main. O stop() nativo esperaria a thread (join, ate 5 s) com o main parado.
test('IPC: captura que seguiu no main e e parada ativando so para a thread na resposta, sem fim a pagina',
  async () => {
    const noMain = [];
    const addon = { LoopbackCapture: class {
      constructor(pid, excluir, onData, onReady) { this.paradas = 0; noMain.push({ onData, onReady, nativa: this }); }
      stop() { this.paradas += 1; }
    } };
    for (const resposta of [true, false]) {
      let ativa;
      const enviados = [];
      const h = captureHandlers(addon, servicoFalso([(op) => { ativa = op; return Promise.resolve({ ok: true }); }]));
      const r = await h.result.get('audio:startCapture')({ sender: remetente(enviados) }, { pid: 12 });
      ativa.aoFim('servico de audio: sem resposta em 8 s', { semServico: true });
      const c = noMain.at(-1);
      h.result.get('audio:stopCapture')({}, r.captureId); // a pagina para com a do main ainda ativando
      assert.equal(c.nativa.paradas, 0, 'nada de join no main enquanto a thread ativa');
      c.onReady(resposta, resposta ? '' : 'processo sumiu');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(c.nativa.paradas, 1, 'a thread para quando a ativacao responde');
      assert.deepEqual(enviados, [], 'a pagina ja tinha parado: nem chunk, nem audio:ended');
      assert.equal(h.activeCaptures.size, 0);
    }
  });
