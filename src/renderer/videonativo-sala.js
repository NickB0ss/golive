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
 * no meio da sessao) e, no main, com 5 s de silencio ou 10 s sem quadro desde a abertura (porta.js; o
 * golive-media de quem transmite so sobe com a sessao aceita);
 * quem transmite, com o exe que nao sobe ou cai (gerente.js). Tile que estava no nativo e volta por
 * falha ganha um aviso discreto (`d.avisarNoTile`).
 * P4.4: a cada DIAG_MS, quem assiste escreve `[diag] nativo-tela` por sessao com o que o decoder fez no
 * intervalo (a linha `[diag] nativo-recepcao` do main diz o que chegou pela rede).
 * Sincronia (dez/2026): o audio do tile vem do WebRTC, que espera no NetEq e na saida do som; o video nativo
 * nao. Com a medida do audio (`audioRecebido`, da janela do getStats a cada ~2 s), cada quadro espera antes do
 * decoder o atraso do audio menos o do decode (`seguraDoVideo`, ate 300 ms; nada sem audio no tile), e a linha
 * `[nativo] sincronia` diz o atraso aplicado; a `[diag] nativo-tela` traz ele e a diferenca que sobra.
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
  // Oferta sem resposta (aceita ou recusada) em ESPERA_RESPOSTA_MS: ela ou a resposta se perdeu (sinalizacao
  // caida no meio; a retomada adota a malha e nao oferta de novo a quem ficou). A sessao sai do main e vai
  // outra, ate TENTATIVAS_OFERTA seguidas por espectador; sem isto a sessao sem resposta barrava toda oferta
  // nova a ele nesta transmissao (rodada 5 do Codex, 18/12/2026). A primeira porta de quem assiste espera a
  // regra do firewall, que pode pedir o UAC: as tentativas cobrem uns 45 s ate a pessoa responder.
  const ESPERA_RESPOSTA_MS = 15000;
  const TENTATIVAS_OFERTA = 3;
  // Depois delas, uma oferta a cada ESPERA_LENTA_MS enquanto nenhuma tiver resposta: o UAC pode ficar na tela
  // do outro lado por minutos (a pessoa longe do PC), e quando ela responde a proxima oferta entra. Antes, as
  // tres venciam e ninguem mais oferecia (rodada 6 do Codex, 19/12/2026).
  const ESPERA_LENTA_MS = 60000;
  // Ofertas ja vistas de cada origem (a sessao e sorteada a cada oferta): repetida ou copia atrasada nao conta
  // como nova (rodadas 5 e 6). Por origem, para que as de outra nao empurrem as dela para fora; 1024 cobrem horas
  // de ofertas lentas (com 64, a copia velha voltava depois de 64 fins da mesma origem, rodada 7).
  const OFERTAS_VISTAS_POR_ORIGEM = 1024;
  // A sinalizacao repassa ate 10 mensagens nativo-* por segundo de cada um, numa janela fixa, e descarta o resto
  // calada (server/signaling-core.js, MAX_NATIVO_PER_SECOND). A partida para mais de 10 espectadores e as
  // tentativas que vencem juntas (nativo-fim e oferta nova de cada) passavam disto (rodada 6): saem por uma fila,
  // uma a cada ESPACO_NATIVO_MS. Espacadas, nao em lotes de 8 por segundo: o TCP que trava e solta (uma
  // retransmissao) junta na chegada o que saiu separado, e dois lotes caiam na mesma janela do servidor (rodada
  // 7). A 200 ms, a janela so passa de 10 se a sinalizacao juntar mais de 1 s de mensagens.
  const ESPACO_NATIVO_MS = 200;
  // Sincronia com o audio (dez/2026). O video nativo nao passa pelo NetEq nem pela saida do som, e chegava a tela
  // antes do audio WebRTC do mesmo tile: cada quadro espera, antes do decoder, o atraso medido do audio menos o
  // que o proprio decode ja leva. Segura o quadro codificado, e nao o VideoFrame: quadro decodificado preso
  // esgota os buffers do decoder de hardware. Ate SEGURA_MAX_MS (mais que isso e o audio com rede ruim, e
  // segurar viraria fila); muda so com DEGRAU_MS de diferenca (cada mudanca e um tranco na imagem); medida sem
  // renovacao por AUDIO_VALIDO_MS nao vale (a conexao do audio caiu ou e outra). FILA_MAX_QUADROS: com os timers
  // da pagina escondida estrangulados, o mais velho sai na hora em vez de a fila crescer sem fim.
  const SEGURA_MAX_MS = 300;
  const DEGRAU_MS = 10;
  const AUDIO_VALIDO_MS = 15000;
  const FILA_MAX_QUADROS = 64;
  // O que o som ja esperou em quem transmite antes de entrar no WebRTC: o alvo do ring da worklet do servico
  // de audio (RING_SERVICO em pcm-injector-worklet.js). O resto do caminho de la (captura, quadro de 20 ms do
  // Opus, contra captura e encoder do golive-media) fica perto de empatar. E estimativa: a linha da sincronia
  // mostra a parte dela separada, para calibrar com os logs.
  const AUDIO_NA_ORIGEM_MS = 40;
  // Contadores do DecodificadorNativo na linha [diag], como delta do intervalo: nome na linha -> contador.
  const CAMPOS_DIAG = [['recebidos', 'recebidos'], ['decodificados', 'decodificados'], ['na_tela', 'entregues'],
    ['descartados', 'frames_descartados'], ['sem_referencia', 'sem_referencia'], ['fila_cheia', 'fila_cheia'],
    ['erros', 'erros'], ['keyframes_pedidos', 'pedidos_keyframe']];

  /** Quanto segurar o video nativo (ms): o atraso do audio menos o do decode, de 0 a SEGURA_MAX_MS; 0 sem audio
   * no tile ou sem medida dele. */
  function seguraDoVideo({ temAudio, audioMs, videoMs }) {
    if (!temAudio || !Number.isFinite(audioMs)) return 0;
    const ms = Math.round(audioMs - (Number.isFinite(videoMs) ? videoMs : 0));
    return Math.min(SEGURA_MAX_MS, Math.max(0, ms));
  }

  /**
   * @param {{api:object, enviarSinal:(m:object) => void, meuId:() => string,
   *   tileIdFor:(peerId:string, kind:string) => string, streamWebrtc:(tileId:string) => any,
   *   mostrarNoTile:(tileId:string, stream:any) => void, criarDecodificador:(op:object) => any,
   *   criarStream:(tracks:any[]) => any, podeReceber:() => boolean, log?:(l:string) => void,
   *   avisarNoTile?:(tileId:string, motivo:string) => void, agora?:() => number,
   *   relogioVideo?:() => number}} d
   */
  function criarSalaNativa(d) {
    const logger = { log: d.log || (() => {}) };
    const ligado = d.ligado || (() => true);
    const envio = { ativo: false, sessoes: new Map() }; // sessao -> peerId
    // Partida em curso (o main arma a fonte e lista os monitores, centenas de ms): parar ou trocar no meio
    // vence ela, que entao nao liga nada (revisao do Codex, 18/12/2026: ligava a fonte ja parada).
    let geracao = 0;
    let partindo = false;
    let pausado = false; // a ultima pausa pedida, chegue ela antes ou depois de o envio subir
    const ofertasNaPartida = new Set(); // espectadores que chegaram enquanto o envio subia
    // O main pode ter uma fonte armada por esta pagina (pedida e nao parada). Quem solta o envio sem armar
    // outra fonte (nativo desligado numa troca, partida que falhou) tem de para-la: sem isto o exe da fonte
    // antiga ficava armado e o Parar seguinte nem chegava ao main (revisao do Codex, 18/12/2026).
    let mainArmado = false;
    // A geracao que o main deu a fonte armada (resposta do iniciarEnvio); null na partida e sem fonte. O
    // `envio-caiu` diz de qual fonte e: o de uma fonte que a troca ja passou desarmava a nova no meio da
    // partida, e o Parar seguinte nao chegava ao main (rodada 4 do Codex, 18/12/2026).
    let geracaoMain = null;
    // Os espectadores a que a partida em curso vai ofertar: quem sai da sala (peerSaiu) ou a malha desmontada
    // (encerrarRecepcoes) sai daqui, e a partida nao oferta a ninguem que ja nao esta la.
    let filaDaPartida = new Set();
    // Espectador -> marca da oferta esperando a sessao no main: duas chamadas juntas (a partida e a oferta
    // WebRTC a ele) davam duas ofertas ao mesmo espectador. A marca e tambem o que vale a oferta: a troca de
    // fonte, a malha desmontada e a saida dele a tiram, e a sessao que volta do main sem ela nao sai.
    const ofertando = new Map();
    const semResposta = new Map(); // sessao de envio -> timer da ESPERA_RESPOSTA_MS
    const tentativas = new Map(); // espectador -> ofertas sem resposta seguidas
    const lentas = new Map(); // espectador -> timer da proxima oferta (ESPERA_LENTA_MS)
    const ofertasVistas = new Map(); // origem -> Set das sessoes ja vistas dela
    const saida = []; // mensagens nativo-* esperando a vez: {m, vale, aoSair, urgente}
    let saidaEm = -Infinity; // quando saiu a ultima (ESPACO_NATIVO_MS entre uma e outra)
    let saidaTimer = null;
    const esperar = d.esperar || ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t?.unref?.();
      return t;
    });
    const cancelar = d.cancelar || ((t) => clearTimeout(t));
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

    /**
     * Manda pela fila (ESPACO_NATIVO_MS). `vale`: conferido na saida (falso, a mensagem cai); `aoSair`: na saida;
     * `urgente`: passa na frente (a resposta, que quem transmite espera com prazo).
     */
    function sinal(m, { vale, aoSair, urgente = false } = {}) {
      saida.push({ m, vale, aoSair, urgente });
      escoar();
    }
    // Relogio monotonico: com o Date.now, um ajuste do relogio para tras deixava a fila parada o tempo do ajuste.
    const agoraFila = d.relogioFila || (() => performance.now());
    function escoar() {
      if (saidaTimer !== null) return;
      while (saida.length) {
        const t = agoraFila();
        if (t < saidaEm) saidaEm = -Infinity; // o relogio voltou: a ultima saida conta como antiga
        const falta = saidaEm + ESPACO_NATIVO_MS - t;
        if (falta > 0) {
          saidaTimer = esperar(() => {
            saidaTimer = null;
            escoar();
          }, falta);
          return;
        }
        // A resposta passa na frente: a ordem que importa e a de cada sessao, e a resposta e a primeira mensagem
        // da sua (o nativo-fim de uma recepcao so sai depois do aceite dela).
        const i = saida.findIndex((x) => x.urgente);
        const [it] = saida.splice(i < 0 ? 0 : i, 1);
        if (it.vale && !it.vale()) continue;
        saidaEm = t;
        try {
          d.enviarSinal(it.m);
        } catch (err) {
          // Perdida como na sinalizacao fora: o prazo (aoSair) cobre a oferta, e o resto da fila segue.
          logger.log(`[nativo] ${it.m.type} nao saiu: ${err && err.message}`);
        }
        if (it.aoSair) it.aoSair();
      }
    }
    function esquecerLenta(id) {
      const t = lentas.get(id);
      if (t === undefined) return;
      cancelar(t);
      lentas.delete(id);
    }
    function esquecerLentas() {
      for (const t of lentas.values()) cancelar(t);
      lentas.clear();
    }
    function esquecerEspera(sessao) {
      const t = semResposta.get(sessao);
      if (t === undefined) return;
      cancelar(t);
      semResposta.delete(sessao);
    }
    function esquecerEsperas() {
      for (const t of semResposta.values()) cancelar(t);
      semResposta.clear();
    }
    /** Tira a sessao de envio e devolve o WebRTC ao espectador, se nenhuma outra o cobre. */
    function soltarEnvio(sessao) {
      const peerId = envio.sessoes.get(sessao);
      envio.sessoes.delete(sessao);
      esquecerEspera(sessao);
      if (peerId !== undefined && sessaoDoPeer(peerId) === null) cobrir(peerId, false);
    }
    const recepcao = new Map(); // sessao -> {origem, de, tileId, dec, ativo, stream, fila, filaTimer, segura}
    // Sincronia com o audio: a ultima medida do audio de cada tile ({bufferMs, saidaMs, ms, em}), e o relogio
    // monotonico dos quadros segurados.
    const audioDoTile = new Map();
    const agoraVideo = d.relogioVideo || (() => performance.now());
    // Ofertas esperando o main (porta UDP e firewall, que podem levar segundos na primeira vez): um
    // nativo-fim delas, ou uma oferta mais nova da mesma origem, chega antes de elas entrarem em `recepcao`.
    const pendentes = new Map(); // sessao -> {origem, de, cancelada}
    const ultimaOferta = new Map(); // origem -> sessao da oferta mais nova
    let porta = null;

    function sessaoDoPeer(peerId) {
      for (const [sessao, p] of envio.sessoes) if (p === String(peerId)) return sessao;
      return null;
    }

    // ---------------------------------------------------------------- envio

    /** Solta as sessoes de envio deste lado (avisando os espectadores) e devolve o WebRTC a quem cobria. */
    function soltarEnvios(avisar) {
      envio.ativo = false;
      if (avisar) {
        for (const [sessao, peerId] of envio.sessoes) {
          sinal({ type: 'nativo-fim', to: peerId, sessao, motivo: 'fim' });
        }
      }
      envio.sessoes.clear();
      esquecerEsperas();
      for (const peerId of [...cobertos]) cobrir(peerId, false);
    }

    /**
     * Liga o envio na fonte; tambem e a troca de fonte (as sessoes da fonte velha acabam aqui e o main para
     * o exe dela ao armar a nova). Direto, sem esperar um parar antes: um Parar ou outra troca que chegue no
     * meio vence esta partida. `pausado`: a transmissao ja esta pausada (troca de fonte em pausa).
     */
    async function iniciarEnvio({ sourceId, fps, kbps, altura, peers = [], pausado: emPausa = false }) {
      const minha = ++geracao;
      const vencida = () => minha !== geracao;
      if (envio.ativo) soltarEnvios(true);
      pausado = Boolean(emPausa);
      partindo = true;
      geracaoMain = null; // a fonte anterior sai aqui (no main, ao armar esta)
      ofertasNaPartida.clear();
      ofertando.clear();
      tentativas.clear();
      esquecerLentas(); // a partida oferta de novo a todos
      const fila = new Set(peers.map(String));
      filaDaPartida = fila;
      try {
        if (!ligado() || !(await d.api.habilitado())) {
          // Troca com o nativo desligado: a fonte velha ja saiu das sessoes, falta o main.
          if (!vencida() && mainArmado) {
            mainArmado = false;
            geracaoMain = null;
            await d.api.pararEnvio();
          }
          return false;
        }
        if (vencida()) return false;
        const pedida = pausado;
        mainArmado = true;
        const r = await d.api.iniciarEnvio({ sourceId, fps, kbps, altura, pausado: pedida });
        if (vencida()) return false; // o pararEnvio que venceu ja desarmou o main
        if (!r || !r.ok) {
          mainArmado = false; // o main parou a anterior e nao armou esta
          logger.log(`[nativo] envio nao subiu: ${r ? r.erro : '?'}`);
          return false;
        }
        envio.ativo = true;
        partindo = false;
        geracaoMain = r.geracao ?? null;
        if (pausado !== pedida) d.api.pausar(pausado); // pausou ou voltou enquanto o main armava
        logger.log(`[nativo] envio ligado (${sourceId}, ${kbps} kbps)`);
        for (const p of new Set([...fila, ...ofertasNaPartida])) {
          if (vencida()) break;
          // Saiu da sala, ou a malha foi desmontada, com a partida subindo: ninguem para receber.
          if (!fila.has(p) && !ofertasNaPartida.has(p)) continue;
          await ofertar(p);
        }
        // Vencida no meio, a fila ja e da partida que venceu: limpar aqui esquecia quem chegou com ela subindo.
        if (!vencida()) {
          ofertasNaPartida.clear();
          fila.clear();
        }
        return true;
      } finally {
        if (!vencida()) partindo = false;
      }
    }

    async function ofertar(peerId) {
      const id = String(peerId);
      if (!envio.ativo) {
        if (partindo) ofertasNaPartida.add(id); // chegou enquanto o envio subia: recebe quando ele subir
        return;
      }
      if (sessaoDoPeer(id) !== null || ofertando.has(id)) return;
      const minha = geracao;
      const marca = {};
      ofertando.set(id, marca);
      let o;
      let vale = false;
      try {
        o = await d.api.novaSessao(id);
      } finally {
        vale = ofertando.get(id) === marca;
        if (vale) ofertando.delete(id);
      }
      if (!o) return;
      if (!vale || !envio.ativo) {
        // Parada ou troca no meio: a sessao era da fonte que o main ja desarmou (e apagou junto). Malha
        // desmontada ou espectador que saiu no meio: o main fica com uma sessao que ninguem vai responder.
        if (minha === geracao) d.api.fimEnvio(o.sessao, 'fim');
        return;
      }
      envio.sessoes.set(o.sessao, id);
      esquecerLenta(id); // esta e a oferta que a lenta faria
      // O prazo corre da saida (a fila pode segurar a oferta um pouco); fora da vez, ela ja nao vale.
      sinal({ type: 'nativo-oferta', to: id, kind: 'screen', origem: String(d.meuId()), sessao: o.sessao,
        chave: o.chave, protocolo: o.protocolo, fecN: o.fecN }, {
        vale: () => envio.sessoes.get(o.sessao) === id,
        aoSair: () => semResposta.set(o.sessao, esperar(() => semRespostaDe(o.sessao, id), ESPERA_RESPOSTA_MS)),
      });
    }

    /** A oferta ficou sem resposta: a sessao sai do main, e o espectador ganha outra (TENTATIVAS_OFERTA). */
    function semRespostaDe(sessao, id) {
      if (!semResposta.delete(sessao)) return; // respondida ou encerrada antes
      if (envio.sessoes.get(sessao) !== id) return;
      soltarEnvio(sessao);
      d.api.fimEnvio(sessao, 'fim');
      // Do lado de la ela pode estar esperando a porta (o firewall): sem a nativo-fim, ela abria depois, e a
      // sessao ficava sem nada chegando ate o silencio dela.
      sinal({ type: 'nativo-fim', to: id, sessao, motivo: 'fim' });
      const n = (tentativas.get(id) || 0) + 1;
      tentativas.set(id, n);
      const s = ESPERA_RESPOSTA_MS / 1000;
      if (n < TENTATIVAS_OFERTA) {
        logger.log(`[nativo] oferta ${sessao} a ${id} sem resposta em ${s} s: vai outra`);
        ofertar(id).catch(() => {});
        return;
      }
      // Fase lenta: o WebRTC segue com ele, e uma oferta por ESPERA_LENTA_MS (a linha so na primeira).
      if (n === TENTATIVAS_OFERTA) {
        logger.log(`[nativo] oferta ${sessao} a ${id} sem resposta em ${s} s: fica no WebRTC e oferta de novo `
          + `a cada ${ESPERA_LENTA_MS / 1000} s`);
      }
      armarLenta(id);
    }

    /** A oferta lenta (ESPERA_LENTA_MS). Na pausa, espera mais uma volta: aceita, ela subiria o exe (captura e
     * encoder) com a tela pausada (rodada 7 do Codex, 19/12/2026). */
    function armarLenta(id) {
      esquecerLenta(id);
      lentas.set(id, esperar(() => {
        lentas.delete(id);
        if (pausado) armarLenta(id);
        else ofertar(id).catch(() => {});
      }, ESPERA_LENTA_MS));
    }

    async function pararEnvio({ avisar = true } = {}) {
      geracao += 1;
      const tinhaPartida = partindo;
      partindo = false;
      geracaoMain = null;
      ofertasNaPartida.clear();
      filaDaPartida.clear();
      ofertando.clear();
      tentativas.clear();
      esquecerLentas();
      if (envio.ativo) soltarEnvios(avisar);
      // Com a partida ainda no main, sem este aviso ele terminava de armar a fonte parada.
      if (!mainArmado && !tinhaPartida) return;
      mainArmado = false;
      await d.api.pararEnvio();
    }

    function pausar(p) {
      pausado = Boolean(p);
      if (envio.ativo) d.api.pausar(pausado);
    }

    // ------------------------------------------------------------ recepcao

    /** Marca a oferta (origem, sessao) como vista; false se ja era. */
    function marcarVista(de, sessao) {
      const k = String(de);
      let vistas = ofertasVistas.get(k);
      if (!vistas) ofertasVistas.set(k, (vistas = new Set()));
      if (vistas.has(sessao)) return false;
      vistas.add(sessao);
      if (vistas.size > OFERTAS_VISTAS_POR_ORIGEM) vistas.delete(vistas.values().next().value);
      return true;
    }

    function podeReceber() {
      try {
        return d.podeReceber();
      } catch {
        return false;
      }
    }

    async function receberOferta(msg) {
      const responder = (r, op = {}) => sinal({ type: 'nativo-resposta', to: String(msg.from), sessao: msg.sessao,
        ...r }, { urgente: true, ...op });
      // A mesma oferta de novo (sinalizacao repetindo a mensagem): a primeira ja respondeu, espera o main ou
      // ja acabou. Tratada como nova, encerrava a propria sessao no ar, tomava o lugar da primeira em
      // `pendentes` (o nativo-fim cancelava so a copia) ou, atrasada, derrubava a da fonte nova e reabria a
      // velha (rodadas 4 e 5 do Codex, 18/12/2026).
      if (!marcarVista(msg.from, msg.sessao)) return;
      // A mesma sessao de outra origem (as duas sorteadas iguais): no UDP a sessao e o id, e as duas nao cabem
      // na porta. Tratada como nova, tomava o lugar da primeira em `pendentes` (o nativo-fim dela nao a
      // achava) e o main abria a primeira, ja encerrada (rodada 6 do Codex, 19/12/2026).
      if (pendentes.has(msg.sessao) || recepcao.has(msg.sessao)) {
        responder({ aceita: false, motivo: 'sessao' });
        return;
      }
      if (!ligado()) {
        responder({ aceita: false, motivo: 'desligado' });
        return;
      }
      if (!podeReceber()) {
        responder({ aceita: false, motivo: 'sem-decoder' });
        return;
      }
      // 9.3: uma sessao por (origem, kind); a nova substitui a velha.
      const origem = String(msg.origem);
      for (const [sessao, e] of recepcao) if (e.origem === origem) encerrarRecepcao(sessao, 'substituida');
      const pendente = { origem, de: String(msg.from), cancelada: false };
      pendentes.set(msg.sessao, pendente);
      ultimaOferta.set(origem, msg.sessao);
      let r;
      try {
        r = await d.api.aceitarOferta({ sessao: msg.sessao, chave: msg.chave, fecN: msg.fecN, origem,
          protocolo: msg.protocolo });
      } finally {
        if (pendentes.get(msg.sessao) === pendente) pendentes.delete(msg.sessao);
      }
      // Enquanto o main abria a porta, quem transmite encerrou esta (nativo-fim) ou mandou a da fonte nova:
      // abrir esta agora derrubaria a nova, que ja entrou (revisao do Codex, 18/12/2026).
      if (pendente.cancelada || ultimaOferta.get(origem) !== msg.sessao) {
        if (r && r.aceita) d.api.fimRecepcao(msg.sessao, pendente.cancelada ? 'fim' : 'substituida');
        if (!pendente.cancelada) responder({ aceita: false, motivo: 'substituida' });
        return;
      }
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
      const e = { origem: String(msg.origem), de: String(msg.from), tileId: d.tileIdFor(String(msg.origem), 'screen'),
        dec, ativo: false, stream: null, decodificados: 0, recebidosNoDecode: 0, diag: { em: agora(), anterior: {} },
        fila: [], filaTimer: null, segura: 0 };
      recepcao.set(sessao, e);
      sincronizar(sessao, e); // o tile ja medido segura desde o primeiro quadro
      // Fora da vez (a fila segurou a resposta), a recepcao pode ter acabado: o aceite dela nao sai, ou quem
      // transmite subiria o exe para uma sessao que ja nao existe deste lado (rodada 7 do Codex, 19/12/2026).
      responder({ aceita: true, porta: r.porta }, { vale: () => recepcao.get(sessao) === e });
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
      // Os quadros segurados (sincronia) eram desta sessao: nada mais vai ao decoder fechado.
      if (e.filaTimer !== null) cancelar(e.filaTimer);
      e.filaTimer = null;
      e.fila.length = 0;
      try { e.dec.fechar(); } catch { /* ja fechado */ }
      if (e.ativo) {
        const webrtc = d.streamWebrtc(e.tileId);
        if (webrtc) d.mostrarNoTile(e.tileId, webrtc);
        logger.log(`[nativo] tile ${e.tileId} de volta ao WebRTC (${motivo})`);
        if (MOTIVOS_FALHA.has(motivo)) avisarNoTile(e.tileId, motivo);
      }
      if (contarAoMain) d.api.fimRecepcao(sessao, motivo);
      if (avisar) sinal({ type: 'nativo-fim', to: e.de, sessao, motivo });
    }

    /** P4.4: linha [diag] da sessao a cada DIAG_MS (so quando chega quadro: pausada, nao escreve). No fim, o
     * atraso que a sincronia aplica ao video e a diferenca que ainda sobra para o audio (? sem medida dele). */
    function diag(sessao, e) {
      const t = agora();
      if (t - e.diag.em < DIAG_MS) return;
      const c = e.dec.contadores;
      const campos = CAMPOS_DIAG.map(([nome, k]) => `${nome}=${(c[k] || 0) - (e.diag.anterior[k] || 0)}`).join(' ');
      const a = temAudio(e.tileId) ? medidaDe(e.tileId) : null;
      const dif = a ? Math.round(a.ms - latenciaDe(e) - e.segura) : '?';
      logger.log(`[diag] nativo-tela: tile=${e.tileId} sessao=${sessao} ${campos} segurado=${e.segura} dif=${dif}`);
      e.diag = { em: t, anterior: { ...c } };
    }

    // ------------------------------------------------------------ sincronia com o audio

    function temAudio(tileId) {
      const s = d.streamWebrtc(tileId);
      return Boolean(s && s.getAudioTracks && s.getAudioTracks().length);
    }
    /** A medida do audio do tile, enquanto vale (AUDIO_VALIDO_MS). */
    function medidaDe(tileId) {
      const a = audioDoTile.get(tileId);
      return a && agoraVideo() - a.em <= AUDIO_VALIDO_MS ? a : null;
    }
    const latenciaDe = (e) => (Number.isFinite(e.dec.latenciaMs) ? e.dec.latenciaMs : 0);

    /** Recalcula quanto segurar o video da sessao; se mudou, escreve a linha e solta o que ja pode sair. */
    function sincronizar(sessao, e) {
      const com = temAudio(e.tileId);
      const a = com ? medidaDe(e.tileId) : null;
      const videoMs = latenciaDe(e);
      const alvo = seguraDoVideo({ temAudio: com, audioMs: a ? a.ms : null, videoMs });
      // Para 0 (sem audio, sem medida, video ja atrasado) muda na hora; no resto, so com DEGRAU_MS.
      if (alvo === e.segura || (alvo > 0 && Math.abs(alvo - e.segura) < DEGRAU_MS)) return;
      const era = e.segura;
      e.segura = alvo;
      let porque = com ? 'sem medida do audio' : 'tile sem audio';
      if (a) {
        const saida = a.saidaMs === null ? '?' : Math.round(a.saidaMs);
        const partes = `buffer ${Math.round(a.bufferMs)} + saida ${saida} + origem ${AUDIO_NA_ORIGEM_MS}`;
        porque = `audio ${Math.round(a.ms)} ms = ${partes}; decode ${Math.round(videoMs)} ms`;
      }
      logger.log(`[nativo] sincronia tile=${e.tileId} sessao=${sessao}: video segurado ${alvo} ms (era ${era}; `
        + `${porque})`);
      // O que ja esperou o novo atraso sai agora; o resto espera o que falta dele.
      if (e.filaTimer !== null) cancelar(e.filaTimer);
      e.filaTimer = null;
      soltarFila(sessao, e);
    }

    /** A janela do audio de uma entrada de tela (rxstats.audioWindow), pelo tile da origem: a medida que a
     * sincronia usa. Sem a espera no buffer (nada emitido na janela), nao e medida. */
    function audioRecebido(tileId, janela) {
      if (!janela || !Number.isFinite(janela.bufferMs)) return;
      const id = String(tileId);
      const saidaMs = Number.isFinite(janela.saidaMs) ? janela.saidaMs : null;
      const ms = janela.bufferMs + (saidaMs || 0) + AUDIO_NA_ORIGEM_MS;
      audioDoTile.set(id, { bufferMs: janela.bufferMs, saidaMs, ms, em: agoraVideo() });
      for (const [sessao, e] of recepcao) if (e.tileId === id) sincronizar(sessao, e);
    }

    /** Solta, em ordem, os quadros segurados que ja esperaram o atraso (e os que passam do teto da fila); arma o
     * timer do proximo, se ainda nao ha um (o que dispara cedo so olha de novo). */
    function soltarFila(sessao, e) {
      while (e.fila.length) {
        const falta = e.fila[0].chegou + e.segura - agoraVideo();
        if (falta > 0 && e.fila.length <= FILA_MAX_QUADROS) {
          if (e.filaTimer === null) {
            e.filaTimer = esperar(() => {
              e.filaTimer = null;
              if (recepcao.get(sessao) === e) soltarFila(sessao, e);
            }, falta);
          }
          return;
        }
        processar(sessao, e, e.fila.shift().q);
        if (recepcao.get(sessao) !== e) return; // a sessao acabou (falha) no meio
      }
    }

    /** O quadro vai ao decoder: o tile troca no primeiro na tela, e os vigias decidem se o nativo segue. */
    function processar(sessao, e, q) {
      e.dec.entregar(q);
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
        logger.log(`[nativo] sessao ${sessao} sem imagem (${conta}); volta ao WebRTC`);
        encerrarRecepcao(sessao, 'falha', { avisar: true });
      }
    }

    /** A MessagePort dos quadros (uma por pagina). */
    function aoPorta(p) {
      porta = p;
      p.onmessage = (ev) => {
        const q = ev.data;
        const e = q && recepcao.get(q.sessao);
        if (!e) return;
        // A medida do audio envelheceu: o video volta a sair na hora (e os segurados saem junto, em ordem).
        if (e.segura > 0 && !medidaDe(e.tileId)) sincronizar(q.sessao, e);
        if (e.segura > 0 || e.fila.length) {
          e.fila.push({ q, chegou: agoraVideo() });
          soltarFila(q.sessao, e);
        } else {
          processar(q.sessao, e, q);
        }
        if (recepcao.get(q.sessao) === e) diag(q.sessao, e);
      };
      if (p.start) p.start();
    }

    /** Stream para o tile quando o WebRTC entrega (ou refaz) a conexao: com sessao nativa ativa,
     * o video continua o nativo e so o audio vem da conexao nova. */
    function streamParaTile(tileId, webrtcStream) {
      // A conexao nova pode ter ou nao audio: a sincronia do video de cada sessao do tile segue ela.
      for (const [sessao, e] of recepcao) if (e.tileId === tileId) sincronizar(sessao, e);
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
        esquecerEspera(msg.sessao);
        tentativas.delete(de);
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
        const p = pendentes.get(msg.sessao);
        if (p && p.de === de) p.cancelada = true;
        marcarVista(de, msg.sessao); // a oferta dela, se ainda vier (atrasada), ja acabou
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
          sinal({ type: 'nativo-fim', to: ev.peerId, sessao: ev.sessao, motivo: ev.motivo });
        }
      } else if (ev.tipo === 'envio-caiu') {
        if (ev.geracao !== undefined && ev.geracao !== geracaoMain) {
          // Exe de uma fonte que a troca ja passou (caiu antes de a troca chegar ao main): a nova segue.
          logger.log(`[nativo] golive-media da fonte anterior caiu (${ev.codigo}); a fonte nova segue`);
          return;
        }
        mainArmado = false; // o main desarmou a fonte junto
        geracaoMain = null;
        logger.log(`[nativo] golive-media caiu (${ev.codigo}); a transmissao segue pelo WebRTC`);
        for (const [sessao, peerId] of envio.sessoes) {
          sinal({ type: 'nativo-fim', to: peerId, sessao, motivo: 'falha' });
        }
        envio.sessoes.clear();
        esquecerEsperas();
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
          esquecerEspera(sessao);
          d.api.fimEnvio(sessao, 'fim');
        }
      }
      // A oferta a caminho (partida, ou a sessao ainda no main) nao sai para quem ja nao esta la (rodada 5).
      filaDaPartida.delete(id);
      ofertasNaPartida.delete(id);
      ofertando.delete(id);
      tentativas.delete(id);
      esquecerLenta(id);
      cobertos.delete(id); // saiu: nada a religar
      audioDoTile.delete(d.tileIdFor(id, 'screen')); // a medida do som era da conexao dele
      for (const [sessao, e] of [...recepcao]) if (e.origem === id || e.de === id) encerrarRecepcao(sessao, 'fim');
      for (const p of pendentes.values()) if (p.origem === id || p.de === id) p.cancelada = true;
    }

    /** As conexoes da sala foram desmontadas: solta as recepcoes e as sessoes de envio, que eram com os ids
     * dela. A fonte segue armada (a transmissao pode sobreviver a uma reconexao da sinalizacao; quem para o
     * envio e o stopShare), e a malha nova recebe ofertas novas. */
    function encerrarRecepcoes() {
      // Uma reconexao sem retomada da ids novos, e um id que volta pode ser outra pessoa: com a sessao velha
      // aqui, ele nao recebia oferta e ainda nascia com o video WebRTC suspenso (rodada 4 do Codex,
      // 18/12/2026). O main encerra cada uma (TCHAU pelo UDP; a sinalizacao daqui em diante e outra), e a
      // cobertura sai sem religar nada: a malha nova negocia do zero. A partida e as ofertas a caminho nao
      // saem para os ids da malha velha.
      for (const sessao of envio.sessoes.keys()) d.api.fimEnvio(sessao, 'fim');
      envio.sessoes.clear();
      esquecerEsperas();
      cobertos.clear();
      ofertasNaPartida.clear();
      filaDaPartida.clear();
      ofertando.clear();
      tentativas.clear();
      esquecerLentas();
      // O que esperava a vez na fila e da malha velha: com ids novos, um deles pode ser outra pessoa.
      saida.length = 0;
      ofertasVistas.clear();
      audioDoTile.clear(); // medidas das conexoes da malha velha
      for (const sessao of [...recepcao.keys()]) encerrarRecepcao(sessao, 'fim');
      for (const p of pendentes.values()) p.cancelada = true;
      ultimaOferta.clear();
      // Os ids dos espectadores eram desta sessao da sala (outra sala, ou a mesma recriada, os repete): a
      // taxa e a espera que o main guarda por espectador acabam junto.
      void d.api.esquecerPeers?.();
    }

    /** Saiu da sala: para o envio e solta todas as recepcoes. */
    async function encerrarTudo() {
      encerrarRecepcoes();
      await pararEnvio({ avisar: false });
    }

    return {
      iniciarEnvio, ofertar, pararEnvio, pausar, aoMensagem, aoEventoMain, aoPorta, streamParaTile, peerSaiu,
      encerrarRecepcoes, encerrarTudo, audioRecebido,
      /** O video nativo ja chega a este espectador (o app mantem o WebRTC de video dele suspenso). */
      cobre: (peerId) => cobertos.has(String(peerId)),
      /** O nativo dispensa o video WebRTC deste espectador: ele E os filhos dele na arvore recebem o
       * nativo. Um relay coberto ainda precisa do WebRTC pra repassar a uma folha sem nativo. */
      dispensaWebrtc: (peerId, filhosIds = []) => cobertos.has(String(peerId))
        && filhosIds.every((f) => cobertos.has(String(f))),
      /** O tile ja mostra o video nativo (do 1o quadro na tela ate o fim da sessao): o vigia de tela
       * congelada do WebRTC deixa ele para os vigias do nativo (stallwatch.stallDemand). */
      tileNoNativo: (tileId) => [...recepcao.values()].some((e) => e.ativo && e.tileId === String(tileId)),
      /** Envio nativo no ar ou subindo: a troca de fonte tem de parar os dois. */
      get enviando() { return envio.ativo || partindo; },
      get sessoesEnvio() { return new Map(envio.sessoes); },
      get sessoesRecepcao() { return new Map(recepcao); },
    };
  }

  const api = { criarSalaNativa, seguraDoVideo, MAX_ERROS_DECODER, MAX_QUADROS_SEM_IMAGEM, MAX_QUADROS_SEM_DECODIFICAR,
    SEGURA_MAX_MS, AUDIO_NA_ORIGEM_MS };
  root.GoLive = root.GoLive || {};
  root.GoLive.videonativoSala = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : global);
