'use strict';

(function (root) {
  function unwrapEnumeration(result) {
    if (!result?.ok || !Array.isArray(result.items)) {
      throw new Error(result?.error || 'enumeration-unavailable');
    }
    return result.items;
  }

  function pidTreeSet(rootPid, processes) {
    const result = new Set(rootPid ? [rootPid] : []);
    const queue = [...result];
    const children = new Map();
    for (const process of processes) {
      if (!children.has(process.ppid)) children.set(process.ppid, []);
      children.get(process.ppid).push(process.pid);
    }
    while (queue.length) {
      for (const pid of children.get(queue.shift()) || []) {
        if (result.has(pid)) continue;
        result.add(pid);
        queue.push(pid);
      }
    }
    return result;
  }

  // A ativacao IPC nao pode ser abortada pelo renderer. Mesmo apos o abort,
  // aguardamos o captureId e o devolvemos ao main antes de criar qualquer no.
  async function startNativeNode({ api, pid, exclude, signal, isCurrent = () => true, createNode,
    register = () => {}, unregister = () => {} }) {
    const usable = () => !signal?.aborted && isCurrent();
    if (!usable()) return null;
    let node = null;
    let stopped = false;
    let captureId = null;
    let terminalFailure = null;
    const earlyFailures = new Map();
    const listeners = new Set();
    // O evento pode atravessar o IPC antes da resposta de startCapture.
    const unsubscribe = api.onProcessAudioEnded?.((id, message) => {
      if (stopped) return;
      if (captureId === null) { earlyFailures.set(id, message); return; }
      if (id !== captureId) return;
      terminalFailure = message || 'capture-ended';
      const callbacks = [...listeners];
      stop();
      for (const callback of callbacks) callback(terminalFailure);
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      unsubscribe?.();
      earlyFailures.clear();
      listeners.clear();
      if (captureId === null) return;
      void unregister(captureId);
      if (node) {
        node.port.onmessage = null;
        try { node.disconnect(); } catch { /* ja desconectado */ }
        node.port.close?.();
      }
      // Falha de parada continua observavel, sem rejeicao solta no teardown.
      void Promise.resolve(api.stopProcessAudioCapture(captureId)).catch((error) => {
        console.warn('[audio] parada nativa falhou:', error);
      });
    };
    let result;
    try {
      result = await api.startProcessAudioCapture(pid, exclude);
    } catch (error) {
      void stop();
      throw error;
    }
    if (!result?.ok) { void stop(); return null; }
    captureId = result.captureId;
    if (earlyFailures.has(captureId)) { void stop(); return null; }
    earlyFailures.clear();
    if (!usable()) { void stop(); return null; }
    try {
      // `result` diz o caminho da captura (servico: o PCM chega pela porta do servico de audio).
      node = createNode(captureId, result);
      void register(captureId, node, result);
      return { node, stop, onEnded(callback) {
        if (terminalFailure) { callback(terminalFailure); return () => {}; }
        if (!stopped) listeners.add(callback);
        return () => listeners.delete(callback);
      } };
    } catch (error) {
      void stop();
      throw error;
    }
  }

  // Lista de inclusao (logs de 12/2026). A enumeracao so devolve sessoes ATIVAS, e muitos programas param
  // o fluxo entre um som e outro: derrubar a captura no primeiro instante calado e so religar no proximo
  // poll cortava ate 5 s de som a cada vez (52 capturas novas numa transmissao continua de 117 min). A
  // captura de um processo vivo e permitido fica ate CAPTURA_OCIOSA_MS sem sessao ativa; calado, o addon
  // nao recebe pacote e quase nao custa. Uma varredura que falha tambem nao derruba nada sozinha: so
  // FALHAS_ENUMERACAO_MAX seguidas (~15 s), porque as capturas vivas ja passaram pela exclusao.
  const CAPTURA_OCIOSA_MS = 60000;
  const FALHAS_ENUMERACAO_MAX = 3;

  // Adaptadores ficam fora deste modulo: Web Audio, IPC e relogio sao
  // injetados. Active significa ativacao aceita, nunca som audivel confirmado.
  function create(options) {
    const strategy = options.strategy;
    const controller = new AbortController();
    const captures = new Map();
    const failures = new Map();
    const ociosoDesde = new Map(); // pid -> quando a sessao dele deixou de aparecer ativa
    const identidades = new Map(); // pid -> 'nome|ppid' na ativacao: PID reaproveitado nao herda a captura
    const agora = options.agora || (() => Date.now());
    let varreduraBoa = false;
    let falhasSeguidas = 0;
    let graph = null;
    let stopped = false;
    let timer = null;
    let refreshPromise = null;
    let state = { status: 'none', track: null, issues: [], activeCount: 0, mode: strategy.mode };
    const setTimer = options.setTimer || setTimeout;
    const clearTimer = options.clearTimer || clearTimeout;
    const usable = () => !stopped && !options.signal?.aborted && (options.isCurrent?.() ?? true);
    function publish(status, issues = []) {
      state = { status, track: graph?.track || null, issues, activeCount: captures.size, mode: strategy.mode };
      options.onState?.(state);
      return state;
    }
    function clearCaptures() {
      const previous = [...captures.values()];
      captures.clear();
      ociosoDesde.clear();
      identidades.clear();
      for (const capture of previous) capture.stop();
    }
    function disposeGraph() {
      graph?.stop();
      graph = null;
    }
    function stop() {
      if (stopped) return;
      stopped = true;
      controller.abort();
      options.signal?.removeEventListener('abort', stop);
      clearTimer(timer);
      timer = null;
      clearCaptures();
      disposeGraph();
      publish('cancelled');
    }
    function continueOrStop() {
      if (usable()) return true;
      stop();
      return false;
    }
    function publishCaptureHealth() {
      if (!captures.size && strategy.mode === 'process') disposeGraph();
      return publish(captures.size ? (failures.size ? 'partial' : 'active') : 'unavailable',
        [...new Set(failures.values())]);
    }
    function ended(pid, capture) {
      if (!continueOrStop() || captures.get(pid) !== capture) return;
      captures.delete(pid);
      ociosoDesde.delete(pid);
      identidades.delete(pid);
      capture.stop();
      failures.set(pid, strategy.mode === 'include-list' ? 'process-refused'
        : pid === strategy.basePid ? 'base-failed' : 'discord-refused');
      publishCaptureHealth();
    }
    async function addProcess(pid, exclude) {
      if (!continueOrStop()) return false;
      const capture = await options.startProcess(pid, exclude, controller.signal);
      if (!continueOrStop()) { capture?.stop(); return false; }
      if (!capture || !graph) { capture?.stop(); return false; }
      try {
        captures.set(pid, capture);
        failures.delete(pid);
        capture.onEnded?.(() => ended(pid, capture));
        if (captures.get(pid) !== capture) return false;
        graph.connect(capture);
        return true;
      } catch (error) {
        captures.delete(pid);
        capture.stop();
        throw error;
      }
    }
    function scheduleRefresh() {
      if (!usable()) return;
      timer = setTimer(() => {
        timer = null;
        void refresh().then(scheduleRefresh).catch((error) => {
          console.warn('[audio] varredura falhou:', error);
          scheduleRefresh();
        });
      }, options.pollMs || 5000);
    }
    async function scan() {
      if (!continueOrStop()) return state;
      let snapshot;
      try {
        snapshot = await options.enumerate();
        if (!continueOrStop()) return state;
        if (!snapshot.ownPid || !Array.isArray(snapshot.renderPids) || !Array.isArray(snapshot.processes)) {
          throw new Error('enumeration-unavailable');
        }
      } catch (error) {
        if (!continueOrStop()) return state;
        falhasSeguidas += 1;
        // Sem um snapshot valido, nao da para ativar nada novo. As capturas vivas ja passaram pela exclusao
        // e seguem ate FALHAS_ENUMERACAO_MAX falhas seguidas; antes da primeira varredura boa, nada segue.
        if (varreduraBoa && falhasSeguidas < FALHAS_ENUMERACAO_MAX) {
          const motivo = error?.message || error;
          console.warn(`[audio] varredura da lista falhou (${falhasSeguidas}/${FALHAS_ENUMERACAO_MAX}): ${motivo}`);
          return state;
        }
        clearCaptures();
        return publish('unavailable', ['enumeration-failed']);
      }
      varreduraBoa = true;
      falhasSeguidas = 0;
      const { renderPids, processes, ownPid } = snapshot;
      const excluded = pidTreeSet(ownPid, processes);
      for (const process of processes) {
        if (!/^discord.*\.exe$/i.test(process.name || '')) continue;
        for (const pid of pidTreeSet(process.pid, processes)) excluded.add(pid);
      }
      const porPid = new Map(processes.map((process) => [process.pid, process]));
      const identidade = (pid) => `${porPid.get(pid)?.name || ''}|${porPid.get(pid)?.ppid ?? ''}`;
      // O loopback leva a ARVORE do PID (INCLUDE_TARGET_PROCESS_TREE): um processo cuja arvore contem o
      // GoLive ou o Discord traria a sala de volta, entao nao entra -- nem como pai de quem toca.
      const arvoreSegura = (pid) => [...pidTreeSet(pid, processes)].every((p) => !excluded.has(p));
      // Primeiro ancestral de `pid` que esta em `conjunto`, ou null (a cadeia de ppid pode ter ciclo).
      const ancestralEm = (pid, conjunto) => {
        const vistos = new Set([pid]);
        for (let p = porPid.get(pid)?.ppid; p && !vistos.has(p); p = porPid.get(p)?.ppid) {
          if (conjunto.has(p)) return p;
          vistos.add(p);
        }
        return null;
      };
      // PID que ja morreu entre as duas enumeracoes nao pode ser ativado.
      const tocando = new Set(renderPids.filter((pid) => pid && porPid.has(pid) && arvoreSegura(pid)));
      // Captura viva: morto, PID reaproveitado por outro programa ou arvore que passou a conter um excluido
      // saem ja. Calada fica ate CAPTURA_OCIOSA_MS (ver o topo); conta como em uso enquanto alguem da arvore
      // dela toca (um jogo cujo som passou do lancador para o filho).
      const saidas = [];
      const wanted = new Set(tocando);
      const t = agora();
      for (const pid of captures.keys()) {
        if (!porPid.has(pid) || identidades.get(pid) !== identidade(pid)) saidas.push([pid, 'fim']);
        else if (!arvoreSegura(pid)) saidas.push([pid, 'excluido']);
        else if (tocando.has(pid) || [...tocando].some((p) => ancestralEm(p, new Set([pid])) !== null)) {
          ociosoDesde.delete(pid);
          wanted.add(pid);
        } else {
          if (!ociosoDesde.has(pid)) ociosoDesde.set(pid, t);
          if (t - ociosoDesde.get(pid) < CAPTURA_OCIOSA_MS) wanted.add(pid);
          else saidas.push([pid, 'calado']);
        }
      }
      // Sem sobreposicao: quem tem um ancestral no conjunto ja esta na captura dele. Ancestral recusado nesta
      // varredura nao cobre ninguem: ai os descendentes dele sao tentados no lugar (senao o ramo ficava mudo
      // enquanto o WASAPI recusasse o pai -- rodada 4 do Codex).
      const recusados = new Set();
      const topos = () => {
        const validos = new Set([...wanted].filter((pid) => !recusados.has(pid)));
        return [...validos].filter((pid) => ancestralEm(pid, validos) === null);
      };
      const final = new Set(topos());
      for (const pid of failures.keys()) {
        if (!final.has(pid)) failures.delete(pid);
      }
      const soltar = (pid, motivo) => {
        const capture = captures.get(pid);
        captures.delete(pid);
        ociosoDesde.delete(pid);
        identidades.delete(pid);
        capture?.stop();
        if (motivo) saidas.push([pid, motivo]);
      };
      for (const [pid] of saidas) soltar(pid);
      let refused = 0;
      const entradas = [];
      // Uma tentativa por PID por varredura: uma captura que terminasse sozinha durante as ativacoes nao
      // pode prender o laco.
      const tentados = new Set();
      const falta = (pid) => !captures.has(pid) && !tentados.has(pid);
      for (let pendentes = topos(); pendentes.some(falta); pendentes = topos()) {
        for (const pid of pendentes) {
          if (!falta(pid)) continue;
          tentados.add(pid);
          let ok = false;
          try {
            ok = await addProcess(pid, false);
          } catch { ok = false; }
          if (!continueOrStop()) return state;
          entradas.push([pid, ok ? 'ok' : 'recusado']);
          if (!ok) {
            refused += 1;
            recusados.add(pid);
            continue;
          }
          identidades.set(pid, identidade(pid));
          // Liga antes de soltar, por ramo: o descendente que este passou a cobrir sai ja, sem esperar as
          // outras ativacoes. O que ele ainda tem no anel (~80 ms) cobre a partida do ancestral.
          const este = new Set([pid]);
          for (const outro of [...captures.keys()]) {
            if (outro !== pid && ancestralEm(outro, este) !== null) soltar(outro, 'coberto');
          }
        }
      }
      // Resto de varredura antiga: captura com um ancestral tambem capturado poria o som dela duas vezes.
      for (const pid of [...captures.keys()]) {
        if (ancestralEm(pid, new Set(captures.keys())) !== null) soltar(pid, 'coberto');
      }
      // Uma linha por mudanca: o log passa a dizer quando e por que o som de um processo saiu ou voltou.
      if (saidas.length || entradas.length) {
        const mudancas = [...entradas.map(([p, r]) => `+${p}${r === 'ok' ? '' : ` ${r}`}`),
          ...saidas.map(([p, r]) => `-${p} ${r}`)].join(', ');
        console.info(`[audio] lista de inclusao: ${mudancas}; ${captures.size} captura(s) ativa(s)`);
      }
      if (refused) return publish(captures.size ? 'partial' : 'unavailable', ['process-refused']);
      if (failures.size) return publishCaptureHealth();
      return publish(captures.size ? 'active' : 'pending');
    }
    function refresh() {
      if (refreshPromise) return refreshPromise;
      refreshPromise = scan().finally(() => { refreshPromise = null; });
      return refreshPromise;
    }
    async function begin() {
      if (!continueOrStop()) return state;
      if (strategy.mode === 'none') {
        return publish(strategy.audioUnavailable ? 'unavailable' : 'none',
          strategy.audioUnavailable ? ['base-refused'] : []);
      }
      if (strategy.mode === 'system-loopback') {
        const track = options.loopbackTrack;
        if (!track || track.readyState === 'ended') return publish('unavailable', ['base-refused']);
        graph = { track, stop: () => track.stop() };
        return publish('active');
      }
      try {
        graph = await options.prepareGraph();
        if (!continueOrStop()) { disposeGraph(); return state; }
        if (!graph?.track || graph.track.readyState === 'ended') throw new Error('output-track-unavailable');
        if (strategy.mode === 'include-list') {
          // Addon carregado nao prova suporte. O probe da propria arvore e
          // desconectado: confirma ativacao sem entrar na mistura publicada.
          if (strategy.probePid) {
            const probe = await options.startProcess(strategy.probePid, false, controller.signal);
            probe?.stop();
            if (!continueOrStop()) return state;
            if (!probe) {
              disposeGraph();
              return publish('unavailable', ['base-refused']);
            }
          }
          await refresh();
          if (!continueOrStop()) return state;
          if (state.status === 'unavailable') {
            disposeGraph();
            return publish('unavailable', state.issues);
          }
          scheduleRefresh();
          return state;
        }
        if (!await addProcess(strategy.basePid, strategy.baseExclude)) {
          if (!continueOrStop()) return state;
          disposeGraph();
          return publish('unavailable', ['base-refused']);
        }
        let discordPid = options.discordPid || 0;
        try {
          if (options.resolveDiscordPid) discordPid = await options.resolveDiscordPid();
          if (!continueOrStop()) return state;
          if (discordPid && discordPid !== strategy.basePid && !await addProcess(discordPid, false)) {
            if (!continueOrStop()) return state;
            failures.set(discordPid, 'discord-refused');
            return publishCaptureHealth();
          }
        } catch {
          if (!continueOrStop()) return state;
          failures.set(discordPid, 'discord-refused');
          return publishCaptureHealth();
        }
        return publishCaptureHealth();
      } catch (error) {
        if (!continueOrStop()) return state;
        clearCaptures();
        disposeGraph();
        return publish('unavailable', ['base-refused']);
      }
    }
    options.signal?.addEventListener('abort', stop, { once: true });
    const ready = begin();
    return { ready, stop, refresh, get state() { return state; } };
  }
  const api = { create, startNativeNode, unwrapEnumeration, pidTreeSet };
  root.GoLive = root.GoLive || {};
  root.GoLive.audioCapture = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : global);
