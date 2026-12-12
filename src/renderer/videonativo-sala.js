/*
 * Video nativo numa sala (P2.6): o que o renderer faz dos dois lados.
 * Contrato: docs/superpowers/specs/2026-11-25-protocolo-video-nativo.md, secao 9.3.
 *
 * Quem transmite (com o envio nativo ligado, `api.habilitado()`):
 *   - `iniciarEnvio`: o main sobe o golive-media na mesma fonte da transmissao WebRTC;
 *   - `ofertar(peerId)`: sessao nova no main e `nativo-oferta` ao espectador (chamado para cada
 *     espectador, os de agora e os que chegam depois);
 *   - `nativo-resposta` e `nativo-fim` vindos do espectador vao ao main;
 *   - fins decididos no main (silencio, TCHAU, exe caiu) viram `nativo-fim` ao espectador.
 * Quem assiste (sempre que o navegador tem VideoDecoder e MediaStreamTrackGenerator):
 *   - `nativo-oferta`: o main abre a porta UDP e a sessao; sai a `nativo-resposta` (aceita com a
 *     porta, ou recusada com o motivo);
 *   - os quadros chegam pela MessagePort do main e vao a um DecodificadorNativo por sessao;
 *   - no primeiro quadro decodificado, o tile troca a track de VIDEO pela nativa; o audio segue o
 *     do WebRTC (D-08), que continua chegando e e reaplicado se a conexao WebRTC for refeita;
 *   - fim da sessao (qualquer lado): o tile volta ao stream WebRTC, que nunca parou (D-09).
 * Volta automatica (P2.7): o tile nunca fica sem imagem. Quem assiste desiste do nativo com o
 * decoder errando, com quadros chegando sem nenhum decodificado (~2 s antes da primeira imagem, ~5 s
 * no meio da sessao) e, no main, com 5 s de silencio ou 5 s sem quadro desde a abertura (porta.js);
 * quem transmite, com o exe que nao sobe ou cai (gerente.js). Tile que estava no nativo e volta por
 * falha ganha um aviso discreto (`d.avisarNoTile`).
 * P4.4: a cada DIAG_MS, quem assiste escreve `[diag] nativo-tela` por sessao com o que o decoder fez no
 * intervalo (a linha `[diag] nativo-recepcao` do main diz o que chegou pela rede).
 * `d.ligado()` e a opcao "Video nativo" das Configuracoes (0.30.2, ligada por padrao): desligada, a
 * pessoa nao transmite pelo nativo e recusa as ofertas com "desligado" (fica so no WebRTC).
 *
 * Dependencias injetadas: os testes rodam no node sem DOM nem Electron.
 */
(function (root) {
  'use strict';

  // Quem assiste desiste do nativo (e quem transmite religa o WebRTC) com o decoder errando seguido
  // ou ~2 s de quadros a 60 fps sem nenhum chegar a tela.
  const MAX_ERROS_DECODER = 3;
  const MAX_QUADROS_SEM_IMAGEM = 120;
  // No meio da sessao (tile ja no nativo): ~5 s a 60 fps chegando sem nenhum quadro decodificado. Conta
  // quadros e nao tempo: na pausa nada chega e nada conta. Decodificado e nao entregue: com a janela
  // escondida o gerador recusa quadros, e isso nao e falha da rede.
  const MAX_QUADROS_SEM_DECODIFICAR = 300;
  // Fins que sao falha (e nao alguem parando): o tile que volta ao WebRTC por um deles ganha o aviso.
  const MOTIVOS_FALHA = new Set(['falha', 'silencio', 'limite']);
  const DIAG_MS = 10000;
  // Contadores do DecodificadorNativo na linha [diag], como delta do intervalo: nome na linha -> contador.
  const CAMPOS_DIAG = [['recebidos', 'recebidos'], ['decodificados', 'decodificados'], ['na_tela', 'entregues'],
    ['descartados', 'frames_descartados'], ['sem_referencia', 'sem_referencia'], ['fila_cheia', 'fila_cheia'],
    ['erros', 'erros'], ['keyframes_pedidos', 'pedidos_keyframe']];

  /**
   * @param {{api:object, enviarSinal:(m:object) => void, meuId:() => string,
   *   tileIdFor:(peerId:string, kind:string) => string, streamWebrtc:(tileId:string) => any,
   *   mostrarNoTile:(tileId:string, stream:any) => void, criarDecodificador:(op:object) => any,
   *   criarStream:(tracks:any[]) => any, podeReceber:() => boolean, log?:(l:string) => void,
   *   avisarNoTile?:(tileId:string, motivo:string) => void, agora?:() => number}} d
   */
  function criarSalaNativa(d) {
    const logger = { log: d.log || (() => {}) };
    const ligado = d.ligado || (() => true);
    const envio = { ativo: false, sessoes: new Map() }; // sessao -> peerId
    // Espectadores que ja recebem o video nativo: o app suspende o video WebRTC deles (0.30.1).
    const cobertos = new Set();
    const aoCobertura = d.aoCobertura || (() => {});
    const avisarNoTile = d.avisarNoTile || (() => {});
    const agora = d.agora || (() => Date.now());
    function cobrir(peerId, sim) {
      const id = String(peerId);
      if (sim === cobertos.has(id)) return;
      if (sim) cobertos.add(id);
      else cobertos.delete(id);
      aoCobertura(id, sim);
    }
    /** Tira a sessao de envio e devolve o WebRTC ao espectador, se nenhuma outra o cobre. */
    function soltarEnvio(sessao) {
      const peerId = envio.sessoes.get(sessao);
      envio.sessoes.delete(sessao);
      if (peerId !== undefined && sessaoDoPeer(peerId) === null) cobrir(peerId, false);
    }
    const recepcao = new Map(); // sessao -> {origem, de, tileId, dec, ativo, stream}
    let porta = null;

    function sessaoDoPeer(peerId) {
      for (const [sessao, p] of envio.sessoes) if (p === String(peerId)) return sessao;
      return null;
    }

    // ---------------------------------------------------------------- envio

    async function iniciarEnvio({ sourceId, fps, kbps, altura, peers = [] }) {
      if (!ligado() || !(await d.api.habilitado())) return false;
      const r = await d.api.iniciarEnvio({ sourceId, fps, kbps, altura });
      if (!r || !r.ok) {
        logger.log(`[nativo] envio nao subiu: ${r ? r.erro : '?'}`);
        return false;
      }
      envio.ativo = true;
      logger.log(`[nativo] envio ligado (${sourceId}, ${kbps} kbps)`);
      for (const p of peers) await ofertar(p);
      return true;
    }

    async function ofertar(peerId) {
      const id = String(peerId);
      if (!envio.ativo || sessaoDoPeer(id) !== null) return;
      const o = await d.api.novaSessao(id);
      if (!o || !envio.ativo) return;
      envio.sessoes.set(o.sessao, id);
      d.enviarSinal({ type: 'nativo-oferta', to: id, kind: 'screen', origem: String(d.meuId()), sessao: o.sessao,
        chave: o.chave, protocolo: o.protocolo, fecN: o.fecN });
    }

    async function pararEnvio({ avisar = true } = {}) {
      if (!envio.ativo) return;
      envio.ativo = false;
      if (avisar) {
        for (const [sessao, peerId] of envio.sessoes) {
          d.enviarSinal({ type: 'nativo-fim', to: peerId, sessao, motivo: 'fim' });
        }
      }
      envio.sessoes.clear();
      for (const peerId of [...cobertos]) cobrir(peerId, false);
      await d.api.pararEnvio();
    }

    function pausar(pausado) {
      if (envio.ativo) d.api.pausar(Boolean(pausado));
    }

    // ------------------------------------------------------------ recepcao

    function podeReceber() {
      try {
        return d.podeReceber();
      } catch {
        return false;
      }
    }

    async function receberOferta(msg) {
      const responder = (r) => d.enviarSinal({ type: 'nativo-resposta', to: String(msg.from), sessao: msg.sessao, ...r });
      if (!ligado()) {
        responder({ aceita: false, motivo: 'desligado' });
        return;
      }
      if (!podeReceber()) {
        responder({ aceita: false, motivo: 'sem-decoder' });
        return;
      }
      // 9.3: uma sessao por (origem, kind); a nova substitui a velha.
      for (const [sessao, e] of recepcao) if (e.origem === String(msg.origem)) encerrarRecepcao(sessao, 'substituida');
      const r = await d.api.aceitarOferta({ sessao: msg.sessao, chave: msg.chave, fecN: msg.fecN,
        origem: String(msg.origem), protocolo: msg.protocolo });
      if (!r || !r.aceita) {
        responder({ aceita: false, motivo: (r && r.motivo) || 'desligado' });
        return;
      }
      const sessao = msg.sessao;
      const dec = d.criarDecodificador({
        aoPedirKeyframe: (motivo) => {
          if (porta) porta.postMessage({ tipo: 'pedirKeyframe', sessao, motivo });
        },
      });
      recepcao.set(sessao, { origem: String(msg.origem), de: String(msg.from), tileId: d.tileIdFor(String(msg.origem),
        'screen'), dec, ativo: false, stream: null, decodificados: 0, recebidosNoDecode: 0,
        diag: { em: agora(), anterior: {} } });
      responder({ aceita: true, porta: r.porta });
    }

    /** Video nativo + audio do WebRTC (D-08) no tile. */
    function montarStream(e) {
      const webrtc = d.streamWebrtc(e.tileId);
      const audio = webrtc && webrtc.getAudioTracks ? webrtc.getAudioTracks() : [];
      return d.criarStream([e.dec.track, ...audio]);
    }

    function ativar(e) {
      e.ativo = true;
      e.stream = montarStream(e);
      d.mostrarNoTile(e.tileId, e.stream);
      logger.log(`[nativo] tile ${e.tileId} no caminho nativo`);
    }

    function encerrarRecepcao(sessao, motivo, { avisar = false, contarAoMain = true } = {}) {
      const e = recepcao.get(sessao);
      if (!e) return;
      recepcao.delete(sessao);
      try { e.dec.fechar(); } catch { /* ja fechado */ }
      if (e.ativo) {
        const webrtc = d.streamWebrtc(e.tileId);
        if (webrtc) d.mostrarNoTile(e.tileId, webrtc);
        logger.log(`[nativo] tile ${e.tileId} de volta ao WebRTC (${motivo})`);
        if (MOTIVOS_FALHA.has(motivo)) avisarNoTile(e.tileId, motivo);
      }
      if (contarAoMain) d.api.fimRecepcao(sessao, motivo);
      if (avisar) d.enviarSinal({ type: 'nativo-fim', to: e.de, sessao, motivo });
    }

    /** P4.4: linha [diag] da sessao a cada DIAG_MS (so quando chega quadro: pausada, nao escreve). */
    function diag(sessao, e) {
      const t = agora();
      if (t - e.diag.em < DIAG_MS) return;
      const c = e.dec.contadores;
      const campos = CAMPOS_DIAG.map(([nome, k]) => `${nome}=${(c[k] || 0) - (e.diag.anterior[k] || 0)}`).join(' ');
      logger.log(`[diag] nativo-tela: tile=${e.tileId} sessao=${sessao} ${campos}`);
      e.diag = { em: t, anterior: { ...c } };
    }

    /** A MessagePort dos quadros (uma por pagina). */
    function aoPorta(p) {
      porta = p;
      p.onmessage = (ev) => {
        const q = ev.data;
        const e = q && recepcao.get(q.sessao);
        if (!e) return;
        e.dec.entregar(q);
        diag(q.sessao, e);
        if (!e.ativo && e.dec.contadores.entregues > 0) ativar(e);
        // Nunca ficar sem imagem: decoder que erra em seguida, ~2 s de quadros sem nenhum na tela, ou,
        // ja no nativo, ~5 s de quadros sem nenhum decodificado, encerra a sessao e quem transmite
        // religa o video WebRTC deste espectador.
        const c = e.dec.contadores;
        if (c.decodificados > e.decodificados) {
          e.decodificados = c.decodificados;
          e.recebidosNoDecode = c.recebidos;
        }
        const travou = e.ativo && c.recebidos - e.recebidosNoDecode >= MAX_QUADROS_SEM_DECODIFICAR;
        if (c.erros >= MAX_ERROS_DECODER || (!e.ativo && c.recebidos >= MAX_QUADROS_SEM_IMAGEM) || travou) {
          const conta = `erros=${c.erros}, recebidos=${c.recebidos}, decodificados=${c.decodificados}`;
          logger.log(`[nativo] sessao ${q.sessao} sem imagem (${conta}); volta ao WebRTC`);
          encerrarRecepcao(q.sessao, 'falha', { avisar: true });
        }
      };
      if (p.start) p.start();
    }

    /** Stream para o tile quando o WebRTC entrega (ou refaz) a conexao: com sessao nativa ativa,
     * o video continua o nativo e so o audio vem da conexao nova. */
    function streamParaTile(tileId, webrtcStream) {
      for (const e of recepcao.values()) {
        if (e.tileId === tileId && e.ativo) {
          const audio = webrtcStream && webrtcStream.getAudioTracks ? webrtcStream.getAudioTracks() : [];
          e.stream = d.criarStream([e.dec.track, ...audio]);
          return e.stream;
        }
      }
      return webrtcStream;
    }

    // ------------------------------------------------------------ mensagens

    async function aoMensagem(msg) {
      const de = String(msg.from);
      if (msg.type === 'nativo-oferta') {
        await receberOferta(msg);
      } else if (msg.type === 'nativo-resposta') {
        if (envio.sessoes.get(msg.sessao) !== de) return;
        if (!msg.aceita) soltarEnvio(msg.sessao);
        await d.api.resposta({ sessao: msg.sessao, aceita: msg.aceita, porta: msg.porta, endereco: msg.endereco,
          motivo: msg.motivo });
      } else if (msg.type === 'nativo-fim') {
        if (envio.sessoes.get(msg.sessao) === de) {
          soltarEnvio(msg.sessao);
          await d.api.fimEnvio(msg.sessao, msg.motivo);
        }
        const e = recepcao.get(msg.sessao);
        if (e && e.de === de) encerrarRecepcao(msg.sessao, msg.motivo);
      }
    }

    /** Eventos do main: fins que ele decidiu (exe, silencio, TCHAU) e queda do exe. */
    function aoEventoMain(ev) {
      if (!ev) return;
      if (ev.tipo === 'envio-entregando') {
        if (envio.sessoes.get(ev.sessao) === String(ev.peerId)) {
          cobrir(ev.peerId, true);
          // A demanda aplicada ao WebRTC sai do app (aoCobertura): um relay com filho sem nativo continua nele.
          logger.log(`[nativo] video nativo chegando a ${ev.peerId}`);
        }
      } else if (ev.tipo === 'envio-fim') {
        if (envio.sessoes.has(ev.sessao)) {
          soltarEnvio(ev.sessao);
          d.enviarSinal({ type: 'nativo-fim', to: ev.peerId, sessao: ev.sessao, motivo: ev.motivo });
        }
      } else if (ev.tipo === 'envio-caiu') {
        logger.log(`[nativo] golive-media caiu (${ev.codigo}); a transmissao segue pelo WebRTC`);
        for (const [sessao, peerId] of envio.sessoes) {
          d.enviarSinal({ type: 'nativo-fim', to: peerId, sessao, motivo: 'falha' });
        }
        envio.sessoes.clear();
        envio.ativo = false;
        for (const peerId of [...cobertos]) cobrir(peerId, false);
      } else if (ev.tipo === 'recepcao-fim') {
        // O main ja fechou a sessao dele: so avisa quem transmite e devolve o tile.
        encerrarRecepcao(ev.sessao, ev.motivo, { avisar: true, contarAoMain: false });
      }
    }

    /** Alguem saiu da sala: as sessoes com ele acabam sem mensagem (ele nao esta la para ouvir). */
    function peerSaiu(peerId) {
      const id = String(peerId);
      for (const [sessao, p] of [...envio.sessoes]) {
        if (p === id) {
          envio.sessoes.delete(sessao);
          d.api.fimEnvio(sessao, 'fim');
        }
      }
      cobertos.delete(id); // saiu: nada a religar
      for (const [sessao, e] of [...recepcao]) if (e.origem === id || e.de === id) encerrarRecepcao(sessao, 'fim');
    }

    /** As conexoes da sala foram desmontadas: solta as recepcoes (o envio segue a transmissao,
     * que pode sobreviver a uma reconexao da sinalizacao; quem para o envio e o stopShare). */
    function encerrarRecepcoes() {
      for (const sessao of [...recepcao.keys()]) encerrarRecepcao(sessao, 'fim');
    }

    /** Saiu da sala: para o envio e solta todas as recepcoes. */
    async function encerrarTudo() {
      encerrarRecepcoes();
      await pararEnvio({ avisar: false });
    }

    return {
      iniciarEnvio, ofertar, pararEnvio, pausar, aoMensagem, aoEventoMain, aoPorta, streamParaTile, peerSaiu,
      encerrarRecepcoes, encerrarTudo,
      /** O video nativo ja chega a este espectador (o app mantem o WebRTC de video dele suspenso). */
      cobre: (peerId) => cobertos.has(String(peerId)),
      /** O nativo dispensa o video WebRTC deste espectador: ele E os filhos dele na arvore recebem o
       * nativo. Um relay coberto ainda precisa do WebRTC pra repassar a uma folha sem nativo. */
      dispensaWebrtc: (peerId, filhosIds = []) => cobertos.has(String(peerId))
        && filhosIds.every((f) => cobertos.has(String(f))),
      /** O tile ja mostra o video nativo (do 1o quadro na tela ate o fim da sessao): o vigia de tela
       * congelada do WebRTC deixa ele para os vigias do nativo (stallwatch.stallDemand). */
      tileNoNativo: (tileId) => [...recepcao.values()].some((e) => e.ativo && e.tileId === String(tileId)),
      get enviando() { return envio.ativo; },
      get sessoesEnvio() { return new Map(envio.sessoes); },
      get sessoesRecepcao() { return new Map(recepcao); },
    };
  }

  const api = { criarSalaNativa, MAX_ERROS_DECODER, MAX_QUADROS_SEM_IMAGEM, MAX_QUADROS_SEM_DECODIFICAR };
  root.GoLive = root.GoLive || {};
  root.GoLive.videonativoSala = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : global);
