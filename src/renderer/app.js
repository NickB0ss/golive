// src/renderer/app.js
'use strict';

(function () {
  const {
    config, theme, signaling, mesh: meshModule, ui, sound, soundevents, livenotify, tree, queue, status,
    autoquality, txstats, rxstats, conndiag, peerquality, tetoRecebido, encodehealth, version, emoji, chatmedia,
    annotate, screenrelay, sourceswap, reconnect, resume, screenres, succession,
    migration: migrationPlan, stallwatch, capturewatch, networktiming, meshfallbackquality, broadcastguards,
    health, audiometer, viewhold, warnings: warningsModule, reactionsPermission, qualitypolicy, audioCapture,
    capturequality,
  } = window.GoLive;
  const { t } = window.GoLive.i18n;
  const warningRegistry = warningsModule.create();

  // Faixa de titulo propria (Windows). Antes de qualquer render pra nao
  // haver salto de layout quando o padding-top entra.
  window.GoLive.titlebar.init(window.golive.win, document);
  ui.warnings.onDismiss((id) => {
    warningRegistry.dismiss(id);
    renderWarningCenter();
  });
  ui.warnings.onAction((id, actionId) => {
    if (id === 'firewall' && actionId === 'firewall:retry') void retryFirewallWarning();
    if (id === 'tailscale' && actionId === 'tailscale:join-address') {
      ui.dialogs.openJoinRoom({ onConnect: handleJoinConnect });
    }
  });

  let cfg = config.load(localStorage.getItem('golive'));
  localStorage.setItem('golive', config.serialize(cfg)); // grava de imediato -- garante que um clientId novo sobrevive ao proximo reinicio
  theme.apply(cfg.theme); // antes de qualquer render -- e o que evita um flash do tema padrao
  sound.setEnabled(cfg.soundsEnabled); // aplica a preferencia salva antes de qualquer som tocar
  // O main nasce com a prioridade de GPU desligada; a opcao salva vale ja.
  window.golive?.setPrioridadeGpu?.(cfg.gpuPriority === true);

  function playSoundEvent(event, context) {
    const name = soundevents.soundForEvent(event, context);
    if (name) sound.play(name);
  }

  // Versao deste app (a do package.json, via IPC). Vale pra tres coisas: o
  // rotulo no topo, o toast do "ja esta na mais recente" e -- a que importa
  // pro protocolo -- o campo `appVersion` do 'join': a sala so aceita quem
  // estiver na MESMA versao de quem a criou (ver server/signaling-core.js).
  // Fica numa promessa que nunca rejeita: quem manda o 'join' espera por ela
  // em vez de mandar `null` e tomar uma recusa que nao explica nada.
  let appVersion = null;
  const appVersionReady = Promise.resolve(window.golive.getVersion?.())
    .then((v) => {
      appVersion = typeof v === 'string' && v.trim() ? v.trim() : null;
      return appVersion;
    })
    .catch(() => null);
  // `currentSession` is the single source of truth for "the session that is
  // live right now". Every async callback (WS messages, WebRTC events,
  // capture promises) captures the specific `session` object it belongs to
  // and checks `currentSession !== session` before touching anything — that
  // way a late event from a torn-down or superseded session is a no-op
  // instead of throwing on stale/null state.
  let currentSession = null; // { sig, mesh } | null
  let idiomaPendente = false;
  // Sessao orfa (H1): a sinalizacao caiu, mas as RTCPeerConnection P2P
  // seguem vivas entregando video. A sinalizacao so e necessaria pra
  // ESTABELECER conexao -- depois pode sumir por minutos sem consequencia.
  // Enquanto `orphanSession` existe, `currentSession` e null (todo `mesh.send`
  // e callback tardio vira no-op, entao a orfa e muda por construcao e nunca
  // ha duas sessoes transmitindo), mas os tiles e o mesh dela continuam.
  // Descartada em exatamente tres pontos: welcome que recusa a retomada
  // (teardownPeers -- preserva a captura), leaveRoom e troca de sala (ambos
  // teardownSession completo).
  let orphanSession = null;

  function aplicarIdiomaPendente() {
    if (idiomaPendente && !currentSession && !orphanSession) window.location.reload();
  }
  // Credencial rotativa da cadeia de reconexao da sala atual. Nunca vai pra
  // UI nem log; o proximo welcome substitui o valor antes de qualquer retry.
  let resumeToken = null;
  // So pode haver UM retry de reconexao pendente por vez (o timer que
  // dispara joinRoom da tentativa n+1 e agendado no onClose da tentativa n,
  // que ja e sequencial). Modulo-level porque quem precisa cancela-lo --
  // leaveRoom, um joinRoom deliberado, o onOpen de uma reconexao que abriu
  // -- nao tem acesso ao objeto `session` que o agendou (pode ser a sessao
  // B, C... de uma cadeia de tentativas que ninguem mais referencia). Sem
  // cancelar, um Desconectar durante o "Reconectando…" era desfeito pelo
  // timer, que so testa `if (currentSession)`.
  let retryTimer = null;
  let myId = null;
  let ownerId = null; // 'me' quando EU sou o dono, ou o id do peer marcado owner:true
  // Mesa (spec 2026-09-24): a vista e de cada pessoa. `mesaView` e o
  // controlador de mesa-view.js (criado mais abaixo, junto dos outros
  // ganchos da grade); `mesaViewers` e quem esta na vista Mesa agora e
  // `mesaLocks` as travas -- as duas coisas chegam antes de a Mesa abrir (welcome,
  // mesa-viewers, mesa-count).
  let mesaView = null;
  let mesaPor = null; // "Pôr na mesa" do chat e da Galeria (mesa-por.js)
  // As imagens que o historico do chat ainda guarda (espelho das regras do
  // servidor), por id: e onde as janelas `imagem` e `galeria` da Mesa acham
  // a imagem, que nunca vai no estado da janela.
  const chatImagens = window.GoLive.chatImagensLib.createStore({ isImage: window.GoLive.chatmedia.isImageDataUrl });
  window.GoLive.chatImagens = chatImagens;
  let mesaViewers = [];
  let mesaLocks = null;
  // Tipo da sala vindo do welcome: false = "so transmissoes" (sem Mesa). Zera
  // ao sair da sala (golive:room-hidden).
  let roomMesa = true;
  let joinedAtMs = null;
  let notifyTracker = livenotify.createTracker();
  let roomId = null;
  let hostId = null;
  // Nome da sala tal como o servidor mandou no welcome (P1 da auditoria
  // 2026-09-18: antes disto o cabecalho so tinha o proprio nome de quem
  // olha). Guardado aqui pra sobreviver a uma migracao sem servidor --
  // becomeMigrationHost precisa semear a sala nova com o nome de hoje mesmo
  // quando a queda foi abrupta e nenhum 'room-migrating' explicito chegou.
  let currentRoomName = null;
  let joinedPin = null;
  let localChatTail = [];
  let migrationState = null;
  let migrationBeaconTimer = null;
  // Itens B/C da auditoria 2026-09-18. O que ESTA sessao sabe, ANTES de
  // qualquer queda, pra achar o sucessor sem depender de broadcast UDP:
  // o segredo de migracao atual (rotaciona a cada entrada/saida; autentica o
  // beacon), o IP de cada membro como o servidor o ve e a porta da sala (o
  // sucessor sobe na mesma). `roomDropAt` e o instante da queda (relogio
  // monotonico), a ancora comum dos prazos -- nao a desistencia de cada um.
  let migrationSecret = null;
  let peerAddresses = {};
  let roomPort = null;
  let roomDropAt = null;
  // O beacon de migracao continua no ar depois que o proprio sucessor entra
  // na sala nova (e quem chega DEPOIS que precisa dele); so para no Sair.
  let migrationBeaconActive = false;

  const KINDS = ['screen', 'camera'];
  const { relayKindFor, parseKind } = meshModule;
  const { isSoftwareEncoder, summarizeScreenEncodeHealth } = encodehealth;
  const { encodediag } = window.GoLive;
  const { leaderloss } = window.GoLive;

  // Log da sala (0.30.5, src/renderer/logsala.js e src/main/logsala.js): o
  // log deste PC vai para a sala a cada LOG_SALA_MS, so com a sessao ja
  // aceita (welcome) e o socket aberto. Fora disso as linhas esperam na fila
  // do main; o que foi mandado pouco antes de uma queda volta a ser mandado
  // no welcome seguinte.
  const LOG_SALA_MS = 3000;
  const envioLogSala = window.GoLive.logsala.criarEnvioLog({
    pegar: () => window.golive.logSala?.pegar?.(),
    enviar: (msg) => {
      if (currentSession?.sig?.isOpen()) currentSession.sig.send(msg);
    },
  });
  setInterval(() => {
    if (currentSession?.welcomed && currentSession.sig?.isOpen()) envioLogSala.tick();
  }, LOG_SALA_MS);

  // Topologia da arvore de retransmissao (F2), por kind -- so significativa
  // quando ESTA sessao e a origem daquele kind (localStream/cameraStream
  // existe). epoch so sobe quando a topologia REALMENTE muda (ver
  // recomputeTree): antes ele subia a cada recalculo, e como o 'tree'
  // resultante zera o registro de repasse de cada relay, qualquer
  // entra-e-sai na sala fazia todo relay repassar de novo pros mesmos
  // filhos -- um encoder a mais por vez.
  const originTree = {
    screen: { epoch: 0, assignments: new Map() },
    camera: { epoch: 0, assignments: new Map() },
  };
  // Papel que ESTA sessao recebeu de alguma origem, por kind -- so
  // relevante quando esta sessao NAO e a origem daquele kind.
  //
  // A chave e a ORIGEM, nao so o kind: a sala permite varias pessoas
  // transmitindo ao mesmo tempo, e cada origem tem seu PROPRIO contador de
  // epoch (a spec: "epoch e por-origem: ignorar tree com epoch menor que o
  // ultimo visto DAQUELA origem"). Com um estado unico por kind, a origem B
  // no epoch 1 tinha seu 'tree' descartado pelo epoch 5 da origem A -- ou
  // sobrescrevia o papel dela.
  //
  // Cada entrada: { epoch, role, paiId, filhosIds, relayed }. 'relayed'
  // registra pra quais filhos ja repassamos NESTE epoch, pra relayTo nao
  // ser chamado duas vezes pro mesmo filho (duplicaria transceivers) --
  // ver o retry em 'offer' no handleSignal.
  const myRole = { screen: new Map(), camera: new Map() };

  function roleFor(kind, origem) {
    const byOrigin = myRole[kind];
    if (!byOrigin) return null;
    let state = byOrigin.get(origem);
    if (!state) {
      state = { epoch: 0, role: 'direct', paiId: null, filhosIds: [], relayed: new Set() };
      byOrigin.set(origem, state);
    }
    return state;
  }

  // Quem falhou como relay ha pouco, por kind: peerId -> timestamp. Ver
  // RELAY_FAILURE_COOLDOWN_MS e recoverFromRelayLoss.
  const recentRelayFailures = { screen: new Map(), camera: new Map() };

  // Modo malha degradada, por kind (auditoria H3): true quando QUERIAMOS
  // arvore (cfg.network.tree ligado) e computeTree so devolveu 'direct' por
  // falta de relay elegivel. `qualityFor` consulta isto pra somar UM degrau
  // ao que a Task 3 ja degrada -- sem isso a malha volta em qualidade cheia,
  // os N encoders da origem derrubam o NVENC pra software, o jitter veta
  // mais relays e a malha se realimenta. So muda de valor pela transicao
  // (ver setMeshFallback): ligar-desligar-ligar a cada recalculo viraria
  // spam de toast e de setParameters.
  const meshFallback = { screen: false, camera: false };
  const meshFallbackQuality = {
    screen: meshfallbackquality.createMeshFallbackQuality(),
    camera: meshfallbackquality.createMeshFallbackQuality(),
  };
  const deferredMeshFallbackRestore = { screen: null, camera: null };
  const requestedMeshFallback = { screen: false, camera: false };

  // Histerese da re-eleicao, por kind (Parte B): instante da ultima
  // re-eleicao aplicada e o handle de um recalculo comum que caiu dentro da
  // janela e foi adiado. Ver REELECTION_HYSTERESIS_MS e recomputeTree.
  // Declarado aqui em cima, longe do resto do estado de audiencia: o
  // renderRoomStatus (chamado ja na carga, via renderMembersPanel) le
  // watchedScreens.size pro powerSaveBlocker, e um `const` declarado mais
  // abaixo dava ReferenceError de TDZ e abortava o resto da inicializacao.
  const watchedScreens = new Set(); // ids de quem transmite a tela que eu assisto
  const reelectionAt = { screen: 0, camera: 0 };
  const deferredRecompute = { screen: null, camera: null };

  // Todo o estado de arvore morre com a sessao. Sem isto, o epoch guardado
  // de uma sala anterior (digamos, 7) descarta pra sempre os 'tree' de uma
  // origem nova numa sala nova, cujo contador comeca em 1 -- este no nunca
  // mais aprenderia seu papel, ate reiniciar o app.
  function resetTreeState() {
    plannedScreenOffers.clear();
    relayRetry.clear();
    pendingTrees.clear();
    for (const kind of KINDS) {
      myRole[kind].clear();
      originTree[kind].epoch = 0;
      originTree[kind].assignments = new Map();
      recentRelayFailures[kind].clear();
      // Estado degradado e histerese morrem com a sessao pelo mesmo motivo
      // que o resto: carregados pra sala seguinte, aplicariam um preset
      // baixo (ou adiariam o primeiro recalculo) sem causa nenhuma. Zera
      // direto, sem setMeshFallback: nao ha conexao pra retunar nem toast a
      // dar num teardown.
      meshFallback[kind] = false;
      requestedMeshFallback[kind] = false;
      meshFallbackQuality[kind] = meshfallbackquality.createMeshFallbackQuality();
      if (deferredMeshFallbackRestore[kind]) {
        clearTimeout(deferredMeshFallbackRestore[kind]);
        deferredMeshFallbackRestore[kind] = null;
      }
      reelectionAt[kind] = 0;
      if (deferredRecompute[kind]) {
        clearTimeout(deferredRecompute[kind]);
        deferredRecompute[kind] = null;
      }
    }
    // myId so tem sentido dentro de UMA sessao (e o id que o servidor nos
    // deu no 'welcome' daquela sala). Zerar aqui junto com o resto do
    // estado de arvore -- ele nao e usado fora de contexto de sessao ativa
    // hoje, mas deixa-lo sobreviver seria exatamente o tipo de estado
    // fantasma que esta funcao existe pra evitar.
    myId = null;
    ownerId = null;
    roomId = null;
    hostId = null;
    joinedPin = null;
    localChatTail = [];
    migrationSecret = null;
    peerAddresses = {};
    roomPort = null;
    roomDropAt = null;
    // O beacon do sucessor sobrevive a troca de sessao: o proprio welcome
    // da sala migrada passa por aqui, e quem ainda nao chegou precisa dele.
    // Quem para o beacon e o Sair (leaveRoom).
    clearMigrationState({ keepBeacon: true });
    screenResolution.clear();
    appliedScreenEncoding.clear();
  }
  let localStream = null;
  /** Track de CAPTURA de tela, crua. Quando o relay esta ligado ela NAO e a
   * track que vai pros senders (essa e a do canvas) -- mas continua sendo a
   * unica que `applyConstraints` sabe reconfigurar, entao a escada de
   * qualidade fala com esta aqui. Ver screenrelay.js. */
  let captureTrack = null;
  /** Relay por canvas, ou null quando ele nao pode ser montado (browser sem
   * MediaStreamTrackProcessor) e a captura vai crua pros senders. */
  let screenRelay = null;
  // R-05: relays refeitos depois de erro nesta transmissao (recoverScreenRelay).
  const SCREEN_RELAY_MAX_RECOVERIES = 3;
  let screenRelayRecoveries = 0;
  // Pausa da transmissao: a tela continua capturada e as conexoes de pe, so
  // param de receber quadro. Diferente de parar de compartilhar, que fecha
  // tudo e obriga a escolher a fonte de novo.
  let sharePaused = false;
  let sharing = false; // in-flight latch: true while startShare() is mid-flight
  let swapping = false;
  let openingSwapPicker = false;
  let swapEpoch = 0;
  let currentSourceId = null;
  let currentShareSound = false;
  // O que o usuario pediu, separado do que esta saindo (currentShareSound). A caixa de som da troca de fonte vem
  // travada; seguindo o estado, uma fonte sem som no meio do caminho tirava o som de todas as trocas
  // seguintes, e ele so voltava reiniciando a transmissao (H-A6).
  let somPedido = false;
  let discordPedido = false;
  // Problema de som ja avisado no inicio ou na ultima troca, como 'status:issues' do ciclo de captura (ex.:
  // 'unavailable:base-refused'). Com o som pedido, cada troca tenta de novo; sem o addon, o mesmo aviso saia a
  // cada troca (rodada 6 do Codex). O som que volta a funcionar limpa (rodada 7).
  let avisoSomSemFonte = null;
  // Capturas de som de fontes anteriores esperando os senders irem para a nova (aposentarAudioAntigo).
  const aposentadoriasPendentes = new Set();
  let cameraStream = null;
  let cameraStarting = false; // in-flight latch: true while startCamera() is mid-flight
  // Sobe a cada teardown de midia. startCamera guarda o valor de quando
  // comecou e desiste se ele mudou: abrir a camera depende do driver e pode
  // levar segundos, e nesse meio-tempo a pessoa pode ter saido da sala --
  // sem isto, a captura terminava DEPOIS do teardown, criava o tile 'cam-me'
  // numa sala que nao existe mais e deixava a camera ligada.
  let mediaEpoch = 0;
  // Igual ao mediaEpoch da câmera, mas limitado ao ciclo de vida da tela:
  // stopShare pode chegar durante a negociação serializada das ofertas.
  let shareEpoch = 0;
  // Esta transmissao aceita rabisco? Decidido no dialogo de compartilhar,
  // antes de a captura comecar, e valido so enquanto ela durar (spec de
  // 2026-09-04, secao 5.1). Viaja no 'broadcast-state'.
  let shareAnnotations = false;
  // Reacoes seguem o mesmo ciclo da transmissao de tela, mas nao o da
  // camera: a permissao e decidida no seletor e some quando a tela para.
  let shareReactions = false;
  // Funcoes de parada das capturas nativas de audio por processo (WASAPI
  // Process Loopback) ligadas ao compartilhamento de tela atual, se houver
  // -- ver startShare/stopShare. Vazio quando nao ha nenhuma rodando (sem
  // "compartilhar som", ou addon nativo indisponivel nesta maquina).
  let stopNativeAudioFns = [];
  let shareAudioCapture = null;
  const pendingShareAudioCaptures = new Set();
  let hostInfo = null;
  let activeRoomAddress = null;
  let statsTimer = null;
  // Amostra anterior por sender (`${peerId}:${kind}`), pra derivar taxas a
  // partir dos contadores acumulados do getStats: Mbps a partir de
  // bytesSent, e ms de encode por frame a partir de totalEncodeTime e
  // framesEncoded. Sem a amostra anterior so daria pra ver a media desde o
  // inicio da conexao, que esconde exatamente o momento em que o encoder
  // comeca a sofrer.
  const statsPrev = txstats.createTracker();
  // Aviso derivado das estatisticas (encoder em software). Fica separado do
  // aviso de host porque cada fonte ocupa seu proprio item na central.
  let encoderWarning = '';
  // A captura e mais acionavel que encoder em software: quando os dois
  // ocorrem, este aviso ganha o unico slot do palco.
  let captureWarning = '';
  let captureWatch = null;
  let captureWatchTimer = null;
  let captureWatchTrack = null;
  let captureWatchListeners = null;
  let captureSurface = '?';
  // P7: aviso de silencio absoluto (audio pedido, nada saindo). Mesmo slot
  // somavel do encoder -- ver renderHostWarning.
  let soundWarning = '';
  // AnalyserNode ligado na track de audio da transmissao atual + o buffer
  // reaproveitado entre leituras (evita alocar um Uint8Array a cada 100ms).
  // null enquanto nao ha audio compartilhado.
  let soundAnalyser = null;
  let soundMeterTimer = null;
  // Historico de { atMs, peak } pro silenceVerdict de audiometer.js --
  // podado a cada leitura (ver readSoundMeter) pra nao crescer sem teto
  // numa transmissao de horas.
  let soundHistory = [];
  // Resumo da NOSSA saude de encode ({ softwareEncoder, msPerFrame }), o
  // ultimo derivado por updateStats. Sobe junto do 'view-state' pra que a
  // origem nao eleja relay quem ja esta com o encoder afogado (H2). null
  // enquanto nao estivermos codificando nada -- reportar valor inventado e
  // pior que reportar ausencia.
  let myEncodeHealth = null;
  const myEncodeHealthByKind = new Map();
  // Ofertas explicitas cobrem tambem reconexao temporaria de folha direta.
  const plannedScreenOffers = new Map();
  // Saude local de cada entrada, chave 'peerId:kind', com PC e peer que
  // produziram a medida. Alimenta tiles e view-state sem herdar reconexao.
  const rxHealthByPeer = new Map();
  // P4 (auditoria 2026-09-18): ultimo `limit` que ESTE no anunciou no
  // proprio 'broadcast-state' -- guardado pra so reanunciar quando o valor
  // MUDA (ver updateStats), em vez de repetir a cada tick de 1-5s. null no
  // arranque: o primeiro startShare ja manda null explicito.
  let lastAnnouncedLimit = null;
  // Veredito de saude por TILE que estamos assistindo (chave = tileId,
  // mesmo espaco de ui.grid.showTile) -- histerese de health.js, avancada a
  // cada updateStats. Espelha peerQuality (por-conexao, do lado de quem
  // transmite): este e por-tile, do lado de quem assiste.
  const viewerHealth = new Map();
  // P2.7: o tile voltou do video nativo para o WebRTC por falha -> aviso discreto no mesmo chip da
  // saude, por alguns segundos (tileId -> ate quando, em performance.now()). Um veredito de saude ruim
  // de verdade tem prioridade sobre o aviso.
  const avisoNativo = new Map();
  const AVISO_NATIVO_MS = 8000;
  function chipComAviso(tileId, st, now = performance.now()) {
    const ate = avisoNativo.get(tileId);
    if (ate === undefined) return st;
    if (now >= ate) {
      avisoNativo.delete(tileId);
      return st;
    }
    if (st && st.text && st.level !== 'ok') return st;
    return { ...(st || {}), text: t('ui.tile.nativoVoltou'), level: 'warn' };
  }
  // Mesma historese, do lado de quem transmite: por peerId, alimentada pelo
  // receiveHealth que AQUELE peer reportou sobre a NOSSA tela (ou a que
  // repassamos). So o nivel importa aqui -- o member row so mostra um chip
  // "travando", sem culpado (ver buildMemberRow).
  const senderHealth = new Map();
  // Escada de degradacao POR CONEXAO. Chave 'peerId:kind completo'. Parte do
  // piso global (qualityFor) e desce mais para quem esta sofrendo sozinho.
  // Zerada ao parar de compartilhar: os degraus descrevem uma conexao, nao
  // a nossa maquina.
  const peerQuality = new Map();
  // Estado de BWE e resolucao por sender de tela (peerId + kind composto).
  // Nao mistura com peerQuality: aquela escada e saude do espectador; esta
  // aqui e so a banda do transporte que alimenta ESTE sender.
  const screenResolution = new Map();
  // So entra depois de setParameters resolver. O diagnostico le daqui em
  // vez de recalcular o fator e mentir quando uma aplicacao foi rejeitada.
  const appliedScreenEncoding = new Map();
  // Amostra anterior de readReceiverReport por 'peerId:kind', pra derivar a
  // taxa da janela (freezeCount e cumulativo).
  const rxPrevSample = rxstats.createTracker();
  const RX_HEALTH_TTL_MS = 6000;
  // Audio recebido por entrada (logs de 12/2026): a amostra anterior por PC (conexao nova recomeca), o
  // ultimo aviso, e um numero curto por PC pra o log dizer QUAL geracao de conexao perdeu o som.
  const rxAudioPrev = new WeakMap(); // pc -> Map(rxKey -> amostra de readAudioReport)
  const rxAudioAviso = new Map(); // rxKey -> instante do ultimo aviso (ms)
  const pcNumero = new WeakMap();
  let proximoPcNumero = 1;
  const RX_AUDIO_AVISO_MS = 10000;
  const RX_AUDIO_INVENTADO_PCT = 5;
  // Som esperando isto no buffer do NetEq chega bem atrasado (dez/2026): com o video nativo, que nao se
  // sincroniza com o audio, fica atras da tela; no WebRTC o video espera junto. Numa LAN saudavel ele fica
  // perto do alvo minimo (jitterBufferTarget, 50 ms); sobe com rede instavel ou fila cheia.
  const RX_AUDIO_BUFFER_ALTO_MS = 150;

  // Uma linha quando o audio de uma entrada falhou na janela (~2 s, refreshStallTransport): RTP parado,
  // mais de 5 % do que tocou inventado pelo NetEq (pacote que nao chegou a tempo), ou o som esperando
  // 150 ms ou mais no buffer dele. No maximo uma a cada 10 s por entrada, com o estado da PC. Devolve a janela
  // (null sem ela), com ou sem aviso: a sincronia do video nativo usa a espera do som.
  function logAudioRecebido(rxKey, pc, peerId, kind, sample) {
    if (!pcNumero.has(pc)) pcNumero.set(pc, proximoPcNumero++);
    let porEntrada = rxAudioPrev.get(pc);
    if (!porEntrada) rxAudioPrev.set(pc, porEntrada = new Map());
    const janela = rxstats.audioWindow(sample, porEntrada.get(rxKey));
    porEntrada.set(rxKey, sample);
    const bufferAlto = janela?.bufferMs != null && janela.bufferMs >= RX_AUDIO_BUFFER_ALTO_MS;
    if (!janela || (!janela.rtpParado && janela.concealedPct < RX_AUDIO_INVENTADO_PCT && !bufferAlto)) return janela;
    const agora = Date.now();
    const ultimo = rxAudioAviso.get(rxKey);
    if (ultimo !== undefined && agora - ultimo < RX_AUDIO_AVISO_MS) return janela;
    rxAudioAviso.set(rxKey, agora);
    const estado = pc.connectionState ? `, ${pc.connectionState}` : '';
    const alvo = janela.alvoMs != null ? ` (alvo ${Math.round(janela.alvoMs)} ms)` : '';
    const buffer = janela.bufferMs != null ? `, buffer ${Math.round(janela.bufferMs)} ms${alvo}` : '';
    console.warn(`[diag] audio recebido de #${peerId} ${kind} (pc ${pcNumero.get(pc)}${estado}): `
      + `${Math.round(janela.concealedPct)}% inventado (${Math.round(janela.silentPct)}% silencio), `
      + `${janela.eventos} buraco(s)${janela.rtpParado ? ', RTP parado' : ''}${buffer}`);
    return janela;
  }
  // Saude local so pertence a PC que a produziu. Reconexao ou falta de
  // medida valida nao podem renovar a amostra anterior no view-state.
  function receiveHealthForInput(activeMesh, peerId, kind) {
    const key = `${peerId}:${kind}`;
    const entry = rxHealthByPeer.get(key);
    const peer = activeMesh.peers.get(peerId);
    const pc = peer?.inConns?.[kind];
    if (!entry || !pc || entry.pc !== pc || entry.peerRef !== peer
      || (pc.connectionState && pc.connectionState !== 'connected')) {
      rxHealthByPeer.delete(key);
      return null;
    }
    return entry.health;
  }
  /** receiveHealth do peer pra um kind completo, ou null se velha demais -- um
   * stream congelado para de reportar, e o valor velho faria a escada
   * "recuperar" um peer travado. */
  function freshReceiveHealth(peer, kind) {
    const e = peer?.receiveHealth?.[kind];
    if (!e || e.pc !== peer.outConns?.[kind] || Date.now() - e.atMs > RX_HEALTH_TTL_MS) return null;
    const { atMs, pc, ...rh } = e;
    return rh;
  }

  /** P4: avanca o chip de saude de recepcao de cada TILE que estamos
   * assistindo. `rxHealthByPeer` ja e a nossa propria receiveHealth por
   * conexao (o mesmo dado que broadcastViewState reporta pro peer) --
   * aqui e so o outro consumidor dela: em vez de sair pela rede, vira
   * pixel no tile. `tileSource` traduz tileId (id de exibicao) pra
   * conexao real, que pode ser um RELAY (kind composto 'screen@origem');
   * o `limit` que importa pro culpado e sempre o da ORIGEM, nunca o do
   * relay que so entrega. So tiles de TELA entram: `limit` nao existe
   * pra camera (ver summarizeScreenEncodeHealth). */
  function updateViewerHealth(activeMesh, now) {
    const seen = new Set();
    for (const [tileId, connKey] of tileSource) {
      const [peerId, kind] = connKey.split('|');
      const { baseKind, sourceId } = parseKind(kind);
      if (baseKind !== 'screen') continue;
      seen.add(tileId);
      const ownerId = sourceId || peerId;
      const owner = activeMesh.peers.get(ownerId);
      const rh = receiveHealthForInput(activeMesh, peerId, kind);
      const prev = viewerHealth.get(tileId) || health.initialState();
      const st = health.next(prev, rh, owner?.limit ?? null, now);
      viewerHealth.set(tileId, st);
      ui.grid.setHealthChip(tileId, chipComAviso(tileId, st, now));
    }
    // Tile que saiu do ar (dropTile ja limpou tileSource) nao pode segurar
    // um veredicto velho pra o proximo tile que reusar o mesmo id.
    for (const tileId of [...viewerHealth.keys()]) {
      if (!seen.has(tileId)) viewerHealth.delete(tileId);
    }
    for (const tileId of [...avisoNativo.keys()]) {
      if (!seen.has(tileId)) avisoNativo.delete(tileId);
    }
  }
  // Escada de degradacao automatica da TELA, alimentada pela telemetria de
  // encode em updateStats. Zerada ao parar de compartilhar: os degraus
  // descrevem uma transmissao especifica, nao a maquina.
  let autoQuality = autoquality.initialState();
  // Ultima linha [diag] emitida por sender de tela ({ sig, atMs }), pra nao
  // repetir a mesma no log a 1 linha/s. Zerada junto do loop de stats.
  const diagPrev = new Map();
  // Salas descobertas agora mesmo via broadcast UDP na LAN (main process,
  // src/main/discovery.js) -- nao ha historico local salvo em disco.
  let discoveredRooms = [];

  // Cooldown de 2s pra entrar/sair da mesma sala repetidamente: endereco ->
  // timestamp da ultima transicao (entrada ou saida).
  const roomCooldowns = new Map();

  function cooldownRemaining(address) {
    if (!address) return 0;
    const last = roomCooldowns.get(address);
    if (last == null) return 0;
    return Math.max(0, 2000 - (Date.now() - last));
  }

  function clearCooldown(address) {
    if (address) roomCooldowns.delete(address);
  }

  function markCooldown(address) {
    if (!address) return;
    roomCooldowns.set(address, Date.now());
    setTimeout(() => {
      renderRoomList();
      updateDisconnectButtonState();
    }, 2000);
  }

  function updateDisconnectButtonState() {
    const btn = $('btn-disconnect');
    btn.disabled = !!activeRoomAddress && cooldownRemaining(activeRoomAddress) > 0;
  }

  const $ = (id) => document.getElementById(id);

  function persist() {
    localStorage.setItem('golive', config.serialize(cfg));
  }

  /** Id do tile de um peer naquele kind. `kind` aqui e sempre o kind BASE
   * ('screen'/'camera'), nunca o composto de repasse -- ver parseKind.
   *
   * O proprio id de conexao cai em 'me'/'cam-me': e como showTile chama os
   * tiles locais, e sem esta traducao um relay contando os filhos dele da
   * NOSSA tela escreveria a audiencia num tile que nao existe. */
  function tileIdFor(peerId, kind) {
    const meu = myId != null && String(peerId) === String(myId);
    if (kind === 'camera') return meu ? 'cam-me' : `cam-${peerId}`;
    return meu ? 'me' : String(peerId);
  }

  // Qual conexao (peer + kind EXATO, composto inclusive) esta alimentando
  // cada tile agora. Durante uma troca de topologia a mesma origem chega
  // por dois caminhos ao mesmo tempo -- a oferta direta nova ('screen') e o
  // repasse antigo que ainda nao fechou ('screen@origem') -- e os dois
  // desenham no MESMO tile. Sem saber de quem e o tile, o fechamento do
  // caminho velho apagaria o tile que o caminho novo acabou de preencher, e
  // nada mais o traria de volta.
  const tileSource = new Map(); // tileId -> `${peerId}|${kind}`
  // Video nativo (P2.6, videonativo-sala.js): o stream WebRTC de cada tile remoto e os argumentos do
  // ultimo showTile, para a sala nativa trocar so a track de video e devolver o tile ao WebRTC no fim.
  const webrtcDoTile = new Map(); // tileId -> MediaStream do WebRTC
  const argsDoTile = new Map(); // tileId -> {displayName, opts}
  const salaNativa = window.GoLive.videonativoSala.criarSalaNativa({
    api: window.golive.nativo,
    ligado: () => cfg.videoNativo !== false,
    enviarSinal: (m) => {
      if (currentSession?.sig?.isOpen()) currentSession.sig.send(m);
    },
    meuId: () => myId,
    tileIdFor: (peerId, kind) => tileIdFor(peerId, kind),
    streamWebrtc: (tileId) => webrtcDoTile.get(tileId) || null,
    mostrarNoTile: (tileId, stream) => {
      const a = argsDoTile.get(tileId);
      if (a) ui.grid.showTile(tileId, a.displayName, stream, a.opts);
    },
    criarDecodificador: (op) => new window.GoLive.videonativo.DecodificadorNativo(op),
    criarStream: (tracks) => new MediaStream(tracks),
    podeReceber: () => typeof window.VideoDecoder === 'function'
      && typeof window.MediaStreamTrackGenerator === 'function',
    // O video nativo chegou (ou parou de chegar) a um espectador: suspende ou religa o video WebRTC
    // dele, pelo mesmo caminho da pausa (0.30.1: os dois juntos dobravam a banda).
    // O relay dele na arvore tambem: um relay coberto so dispensa o WebRTC enquanto todos os filhos
    // recebem o nativo (telaLiberadaPara).
    aoCobertura: (peerId) => {
      const session = currentSession;
      if (!session || !localStream) return;
      const pai = paiNaArvore('screen', peerId);
      for (const id of pai == null ? [peerId] : [peerId, String(pai)]) {
        const wanted = demandaDaTela(session, id);
        if (session.mesh.setPeerDemand(id, 'screen', wanted, trackForKind('screen'))) {
          reapplyAudienceQuality();
          console.info(`[nativo] video WebRTC de #${id}: ${wanted ? 'religado' : 'suspenso'}`);
        }
      }
    },
    // P2.7: o tile voltou ao WebRTC por falha do nativo; o updateStats mantem o aviso por alguns segundos.
    avisarNoTile: (tileId) => {
      avisoNativo.set(tileId, performance.now() + AVISO_NATIVO_MS);
      ui.grid.setHealthChip(tileId, chipComAviso(tileId, viewerHealth.get(tileId)));
    },
    log: (l) => console.log(l),
  });
  window.golive.nativo?.onEvento((e) => salaNativa.aoEventoMain(e));
  // A porta dos quadros vem do preload por postMessage (nao atravessa o contextBridge).
  window.addEventListener('message', (ev) => {
    if (ev.data === 'golive:nativo-porta' && ev.ports && ev.ports.length) salaNativa.aoPorta(ev.ports[0]);
    // A porta de uma captura de som no servico de audio (preload.js): vai a worklet dela.
    if (ev.source === window && ev.data?.tipo === 'golive:audio-porta' && ev.ports?.length) {
      receberPortaAudio(ev.data.captureId, ev.ports[0]);
    }
  });

  function connKeyOf(peerId, kind) {
    return `${peerId}|${kind}`;
  }

  function dropTile(tileId) {
    tileSource.delete(tileId);
    webrtcDoTile.delete(tileId);
    argsDoTile.delete(tileId);
    ui.grid.removeTile(tileId);
  }

  /** Aceita tanto o kind cru quanto o composto de repasse. Tudo que chega
   * pela rede passa por aqui antes de virar chave de conexao ou indice de
   * estado -- um `kind` inventado por um cliente nao pode nos fazer
   * indexar em undefined. */
  function isKnownKind(kind) {
    return KINDS.includes(parseKind(kind).baseKind);
  }

  function isKnownReofferKind(session, kind) {
    if (typeof kind !== 'string') return false;
    const { baseKind, sourceId } = parseKind(kind);
    if (!KINDS.includes(baseKind)) return false;
    if (!sourceId) return kind === baseKind;
    return kind === `${baseKind}@${sourceId}` && session?.mesh.peers.has(sourceId);
  }

  /** Snapshot independente de qualidade/stats: o custo e de quem codifica.
   * A suspensao desejada ja e sincrona na mesh, inclusive durante resume. */
  function localScreenLoad() {
    return qualitypolicy.screenSenderLoad({
      peers: currentSession?.mesh.peers,
      localScreen: Boolean(localStream) && !sharePaused,
      assignments: originTree.screen.assignments,
      relays: myRole.screen,
      offers: sharePaused ? [] : plannedScreenOffers.values(),
    });
  }

  /** Qualidade de encode daquele kind. Usa o kind BASE, pra que uma
   * conexao de repasse ('camera@<origem>') nao caia no preset de tela.
   *
   * A tela degrada com os encodes locais efetivos/planejados, incluindo
   * repasses de outras origens. Cada relay paga seu proprio custo.
   *
   * A camera fica como esta: 720p30 a 2 Mbps ja e o piso, degradar nao
   * resolve nada. */
  function qualityFor(kind) {
    const baseKind = parseKind(kind).baseKind;
    if (baseKind === 'camera') return { ...cfg.camera, codec: 'video/VP8' };
    const effective = config.qualityForLoad(cfg.quality.preset, localScreenLoad().total);
    // Dois degraus somam sobre o que a carga local ja pediu:
    //  - malha degradada (H3): a origem paga N encoders em vez de 1;
    //  - escada automatica: a telemetria disse que nao esta dando conta.
    // degradePreset para no piso e nunca lanca, entao isto e seguro no
    // caminho de encode.
    const extraSteps = (meshFallback[baseKind] ? 1 : 0) + autoQuality.steps;
    if (!extraSteps) return effective;
    return config.qualityFromPreset(config.degradePreset(effective.preset, extraSteps));
  }

  /** Qualidade efetiva para UM destinatario: o piso menos os degraus que a
   * conexao DELE pediu. Pra um FILHO de relay, o piso e o MENOR entre o piso
   * global e o teto de uplink do relay (config.qualityForRelay) -- o relay
   * sobe uma copia por filho e nao pode passar do proprio orcamento. */
  function qualityForPeer(peerId, kind) {
    const { baseKind, sourceId } = parseKind(kind);
    let floor = qualityFor(kind);

    if (sourceId && baseKind === 'screen') {
      // Protecao estatica por filhos ativos/planejados. BWE independente
      // permanece no screenResolution deste sender, nunca vira uplink global.
      const filhos = localScreenLoad().byKind.get(kind) || 1;
      const relayCap = config.qualityForRelay(floor.preset, filhos);
      // menor preset entre os dois (comparar pelo bitrate da cadeia)
      if (relayCap.bitrate < floor.bitrate) floor = relayCap;
    }

    const saved = peerQuality.get(`${peerId}:${kind}`);
    const pc = currentSession?.mesh?.peers.get(peerId)?.outConns?.[kind];
    const st = saved?.pc && saved.pc !== pc ? null : saved;
    const steps = st?.steps || 0;
    const degraded = steps ? config.degradePreset(floor.preset, steps) : floor.preset;
    // Mesa: a janela desta tela na vista de quem assiste tem N pixels de
    // largura -- nao ha por que codificar mais que isso (so a resolucao
    // desce; o fps fica).
    const width = baseKind === 'screen' ? currentSession?.mesh?.peers.get(peerId)?.viewWidth?.[kind] ?? null : null;
    const capped = peerquality.capForWidth(degraded, width, config.QUALITY_PRESETS);
    if (capped === floor.preset) return floor;
    return config.qualityFromPreset(capped);
  }

  /** Reaplica o teto de encode E o formato da captura nas conexoes abertas
   * daquele kind. `applyEncoding` mexe em maxBitrate/maxFramerate via
   * setParameters; `applyConstraints` reconfigura o proprio capturador --
   * os dois sem renegociacao e sem tela preta.
   *
   * Sem a parte da captura, degradar so fazia o encoder DESCARTAR quadros
   * que a captura continuava produzindo a 1080p60: o custo de capturar e
   * escalar ficava pago inteiro, na maquina que ja nao esta dando conta.
   *
   * O controlador deduplica alvos ja aplicados e repete falhas sem depender
   * de outro evento de sala. O estado so e confirmado quando a API resolve. */
  const captureQuality = capturequality.create({
    onError: (err, context) => {
      console.error('[qualidade] applyConstraints na captura falhou:'
        + ` ${err?.name || 'Erro'}: ${err?.message || err}`
        + ` constraint=${err?.constraint || '?'} tentativa=${context.attempt}`
        + ` retryMs=${context.retryMs} alvo=${JSON.stringify(context.constraints)}`);
    },
  });

  /** Estamos repassando video pra alguem agora? Um relay paga 2 encodes e
   * um decode sem necessariamente transmitir nada proprio -- entao ainda
   * precisa do loop de estatisticas ligado. */
  function isRelaying() {
    for (const kind of KINDS) {
      for (const state of myRole[kind].values()) {
        if (state.role === 'relay' && state.filhosIds.length) return true;
      }
    }
    return false;
  }

  // Numero de transmissoes que esta maquina repassa agora, somando origens.
  // Viaja em view-state para que outra origem nao concentre seus filhos aqui.
  function relayLoad() {
    let total = 0;
    for (const kind of KINDS) {
      for (const state of myRole[kind].values()) {
        if (state.role === 'relay') total += state.filhosIds.length;
      }
    }
    return total;
  }

  // O lado de quem LE o relayLoad: quantos filhos esta sessao, como origem,
  // pendurou em `peerId` (somando kinds, como relayLoad() soma do lado dele).
  function filhosQueDemosA(peerId) {
    let total = 0;
    for (const kind of KINDS) {
      const a = originTree[kind].assignments.get(peerId);
      if (a?.role === 'relay') total += a.filhosIds.length;
    }
    return total;
  }

  // Filhos de um relay na arvore que ESTA origem montou para `kind` ([] se ele nao e relay nosso).
  function filhosNaArvore(kind, peerId) {
    const a = originTree[kind].assignments.get(String(peerId));
    return a?.role === 'relay' ? a.filhosIds : [];
  }

  // "#4 repassa a #11; #7 direto": a topologia de uma atribuicao, para o log.
  function resumoArvore(assignments) {
    const partes = [];
    for (const [id, a] of assignments) {
      if (a.role === 'relay') partes.push(`#${id} repassa a ${a.filhosIds.map((f) => `#${f}`).join(',') || 'ninguem'}`);
      else if (a.role === 'direct') partes.push(`#${id} direto`);
    }
    return partes.join('; ') || 'vazia';
  }

  // O relay que serve `peerId` na nossa arvore de `kind`, ou null.
  function paiNaArvore(kind, peerId) {
    const a = originTree[kind].assignments.get(String(peerId));
    return a?.role === 'folha' ? a.paiId : null;
  }

  // A NOSSA tela pode ir por WebRTC a este espectador: transmissao nao pausada, e o video nativo nao o
  // dispensa. O nativo so dispensa quem o recebe junto com todos os filhos dele na arvore: um relay
  // coberto ainda repassa video WebRTC a uma folha sem nativo.
  function telaLiberadaPara(peerId) {
    return !sharePaused && !salaNativa.dispensaWebrtc(peerId, filhosNaArvore('screen', peerId));
  }

  // Demanda completa da NOSSA tela para um espectador com conexao direta: ele quer (ultimo
  // 'view-state'; sem nenhum ainda, quer) e a tela esta liberada para ele. O 'view-state' de um relay ja
  // vem agregado com as folhas dele (folhaAssistindo), e ele o reanuncia ao ganhar filhos
  // (RELAY_LOAD_BROADCAST_GAP_MS): um "nao quer" dele vale para a sub-arvore inteira (rodada 4 do Codex).
  function demandaDaTela(session, peerId) {
    const quer = session.mesh.peers.get(String(peerId))?.querVideo?.screen !== false;
    return quer && telaLiberadaPara(peerId);
  }

  function screenSourceSize(kind, floor) {
    const { sourceId } = parseKind(kind);
    const sourceTrack = sourceId
      ? currentSession?.mesh?.peers.get(sourceId)?.inStreams?.screen?.getVideoTracks?.()[0]
      : captureTrack;
    const settings = sourceTrack?.getSettings?.() || {};
    const constraints = config.videoConstraints(floor);
    const width = Number(settings.width) || constraints.width.max;
    const height = Number(settings.height) || constraints.height.max;
    if (sourceId) {
      // O repasse le a track remota, que ja chega par da origem do relay.
      return { width, height };
    }
    // A captura direta passa pelo canvas do relay: espelha o arredondamento
    // dele para que a decisao do encoder nunca volte a pedir quadro impar.
    return {
      width: Math.max(2, Math.floor(width / 2) * 2),
      height: Math.max(2, Math.floor(height / 2) * 2),
    };
  }

  function screenEncodingForPeer(peerId, kind, quality, floor) {
    const key = `${peerId}:${kind}`;
    const source = screenSourceSize(kind, floor);
    const maxHeight = quality.height;
    const saved = screenResolution.get(key);
    const pc = currentSession?.mesh?.peers.get(peerId)?.outConns?.[kind];
    const state = saved && (!saved.pc || saved.pc === pc) ? saved : screenres.initialState(maxHeight);
    const targetHeight = state.height || maxHeight;
    // P1 ainda e a rede de seguranca para a escada por espectador. O fator
    // novo so e aceito se tambem nao fica abaixo daquele degrau inteiro.
    const p1Scale = config.scaleFactorFor(source.width, quality.width);
    const selected = screenres.nearestAcceptableScale(
      source.width, source.height, targetHeight, maxHeight, p1Scale
    );
    return {
      ...selected,
      source,
      bweBps: state.bweBps,
      maxBitrate: screenres.bitrateCap(quality.bitrate, state.bweBps),
    };
  }

  function applyScreenEncoding(mesh, peerId, kind, quality, floor) {
    const encoding = screenEncodingForPeer(peerId, kind, quality, floor);
    if (encoding.fallback) {
      const warned = applyScreenEncoding.warnedFallbacks || (applyScreenEncoding.warnedFallbacks = new Set());
      const sourceKey = `${kind}:${encoding.source.width}x${encoding.source.height}`;
      if (!warned.has(sourceKey)) {
        warned.add(sourceKey);
        console.warn(`[qualidade] sem escala H.264 segura para ${encoding.source.width}x${encoding.source.height}; usando fator ${encoding.scaleDownBy}`);
      }
    }
    mesh.applyEncodingToPeer(peerId, { ...quality, bitrate: encoding.maxBitrate }, kind, encoding.scaleDownBy, (applied) => {
      // A promise resolveu: este e o ultimo valor que o sender aceitou, nao
      // uma estimativa refeita na hora de escrever o [diag].
      appliedScreenEncoding.set(`${peerId}:${kind}`, { ...applied, height: encoding.height, bweBps: encoding.bweBps });
    });
  }

  function updateScreenResolution(rows, now) {
    let needsReapply = false;
    const floor = qualityFor('screen');
    for (const row of rows) {
      if (parseKind(row.kind).baseKind !== 'screen') continue;
      const key = `${row.peerId}:${row.kind}`;
      const quality = qualityForPeer(row.peerId, row.kind);
      const maxHeight = quality.height;
      const saved = screenResolution.get(key);
      const previous = saved && (!saved.pc || saved.pc === row.pc) ? saved : screenres.initialState(maxHeight, now);
      // Tela pausada so silencia o alvo DIRETO (o repasse segue), como no
      // bloco do peerquality; demanda suspensa nao codifica para este peer.
      const isRelayChild = Boolean(parseKind(row.kind).sourceId);
      const ativo = !(sharePaused && !isRelayChild) && !currentSession.mesh.isPeerSuspended(row.peerId, row.kind);
      const nextState = screenres.next(previous, screenres.observacao(row, { ativo }), now, maxHeight);
      if (nextState.motivo) {
        console.log(`[qualidade] tela->${row.name}: ${previous.height}p -> ${nextState.height}p (${nextState.motivo})`);
      }
      screenResolution.set(key, { ...nextState, pc: row.pc });

      const wanted = screenEncodingForPeer(row.peerId, row.kind, quality, floor);
      const applied = appliedScreenEncoding.get(key);
      if (!applied) {
        needsReapply = true;
        continue;
      }
      const bitrateChanged = Math.abs(wanted.maxBitrate - applied.maxBitrate) / Math.max(applied.maxBitrate, 1) >= 0.1;
      if (wanted.height !== applied.height || wanted.scaleDownBy !== applied.scaleDownBy || bitrateChanged) {
        needsReapply = true;
      }
    }
    return needsReapply;
  }

  function reapplyAudienceQuality() {
    if (!currentSession) return;
    const mesh = currentSession.mesh;
    const floor = qualityFor('screen'); // piso global -- nao depende de localStream

    if (localStream) {
      // Espectadores diretos: uma escada por conexao.
      for (const peerId of mesh.peers.keys()) {
        const q = qualityForPeer(peerId, 'screen');
        applyScreenEncoding(mesh, peerId, 'screen', q, floor);
      }

      // A CAPTURA continua guiada pelo piso global -- ela e comum a todas as
      // conexoes, entao segue o denominador comum.
      const captureConstraints = config.videoConstraints(floor);
      // A track de CAPTURA, nao a do relay: reconfigurar o canvas nao faz
      // nada, e e a captura que precisa parar de produzir 1080p60 quando a
      // escada desce. O relay acompanha o tamanho sozinho (screenrelay.js).
      const track = captureTrack || localStream.getVideoTracks()[0];
      captureQuality.request(track, captureConstraints);
    }

    // Filhos de relay: valem MESMO sem localStream (relay puro). Os filhos
    // vivem sob kind composto e o encode deles e pago aqui de qualquer jeito.
    for (const [sourceId, state] of myRole.screen) {
      if (state.role !== 'relay') continue;
      const ck = relayKindFor('screen', sourceId);
      for (const childId of state.filhosIds) {
        const q = qualityForPeer(childId, ck);
        applyScreenEncoding(mesh, childId, ck, q, floor);
      }
    }

    if (cameraStream) {
      for (const peerId of mesh.peers.keys()) applyCameraEncoding(mesh, peerId);
    }
  }

  /** Encode da minha camera para UM espectador: o de sempre, ou com teto
   * pela largura da janela dela na Mesa dele (peerquality.cameraEncodingFor).
   * Um sender por conexao, entao o teto de um nao muda o dos outros. */
  function cameraEncodingForPeer(peerId) {
    const quality = qualityFor('camera');
    const width = currentSession?.mesh?.peers.get(peerId)?.viewWidth?.camera ?? null;
    const settings = cameraStream?.getVideoTracks?.()[0]?.getSettings?.() || {};
    const e = peerquality.cameraEncodingFor(quality, Number(settings.width) || quality.width, width, config.scaleFactorFor);
    return { quality: { ...quality, bitrate: e.bitrate }, scaleDownBy: e.scaleDownBy };
  }

  // Fator que cada sender de camera recebeu por ultimo. Sender novo (offerTo)
  // nasce em 1: startCamera e a re-oferta do welcome reaplicam logo depois.
  const cameraScaleApplied = new Map(); // peerId -> scaleDownBy

  function applyCameraEncoding(mesh, peerId) {
    const e = cameraEncodingForPeer(peerId);
    cameraScaleApplied.set(peerId, e.scaleDownBy);
    mesh.applyEncodingToPeer(peerId, e.quality, 'camera', e.scaleDownBy);
  }

  /** Liga/desliga o modo malha degradada de um kind. So faz algo na
   * TRANSICAO: fora dela seria um setParameters e um toast a cada recalculo
   * da arvore (varios por evento de sala). Na transicao: retune das conexoes
   * ja abertas pra seguirem o preset novo, e -- so quando ENTRA no modo
   * degradado -- um toast. Sair do modo nao interrompe ninguem: e boa
   * noticia e o encode ja subiu sozinho via applyEncoding. */
  function scheduleMeshFallbackRestore(kind) {
    clearTimeout(deferredMeshFallbackRestore[kind]);
    deferredMeshFallbackRestore[kind] = setTimeout(() => {
      deferredMeshFallbackRestore[kind] = null;
      if (!requestedMeshFallback[kind]) setMeshFallback(kind, false);
    }, meshFallbackQuality[kind].remainingMs());
  }

  function setMeshFallback(kind, value) {
    requestedMeshFallback[kind] = value;
    if (!value && meshFallback[kind] && !meshFallbackQuality[kind].canRestore()) {
      scheduleMeshFallbackRestore(kind);
      return;
    }
    if (meshFallback[kind] === value) return;
    clearTimeout(deferredMeshFallbackRestore[kind]);
    deferredMeshFallbackRestore[kind] = null;
    meshFallback[kind] = value;
    if (value) meshFallbackQuality[kind].enter();
    else meshFallbackQuality[kind].restore();
    // qualityFor le meshFallback[kind], entao ja devolve o preset certo aqui.
    // Unico ponto de retune: preserva bitrate/fps/scale por-peer em vez de
    // varrer todos os senders com o piso global.
    reapplyAudienceQuality();
    if (value && kind === 'screen') {
      // So a tela tem cadeia de degradacao; a camera ja esta no piso, entao
      // avisar que "baixei a qualidade" dela seria mentira.
      showToast(t('aviso.semNinguemRetransmitir'));
    }
    renderRoomStatus();
  }

  // Sessao "efetiva" pra UI (painel de membros): a
  // que tem tiles na tela agora. Numa reconexao automatica `currentSession`
  // ja existe (e criada antes de o socket abrir) mas ainda esta com zero
  // peers, enquanto a orfa da queda anterior segue com video na tela.
  // Preferir a que abriu de verdade -- e so cair na nova quando ela abrir --
  // evita um "so voce por aqui" desenhado sob uma tela cheia de video durante
  // a janela do retry.
  function displaySession() {
    if (currentSession?.opened) return currentSession;
    return orphanSession || currentSession;
  }

  // ---------- Painel do usuario (so exibicao -- edicao mora em Configuracoes > Perfil) ----------

  const nameDisplay = $('user-panel-name');
  const avatarBtn = $('user-panel-avatar');
  const avatarImg = $('user-panel-avatar-img');
  const avatarFallback = $('user-panel-avatar-fallback');

  function renderUserPanel() {
    nameDisplay.textContent = cfg.name || t('sala.anonimo');
    if (cfg.avatar) {
      avatarImg.src = cfg.avatar;
      avatarImg.classList.remove('hidden');
      avatarFallback.textContent = '';
    } else {
      avatarImg.classList.add('hidden');
      avatarImg.src = '';
      avatarFallback.textContent = (cfg.name || '?').trim().charAt(0).toUpperCase() || '?';
    }
    renderHomeIdentity();
  }

  function renderHomeIdentity() {
    const greeting = $('home-greeting');
    const whoami = $('home-whoami');
    const nameInput = $('home-name');
    if (!greeting || !whoami || !nameInput) return;
    const name = (cfg.name || '').trim();
    const hour = new Date().getHours();
    const salutation = hour >= 5 && hour <= 11 ? t('lobby.bomDia')
      : hour >= 12 && hour <= 17 ? t('lobby.boaTarde') : t('lobby.boaNoite');
    greeting.textContent = name ? t('lobby.saudacao', { saudacao: salutation, nome: name })
      : t('lobby.comoVaoVer');
    greeting.hidden = false;
    whoami.hidden = Boolean(name);
    if (document.activeElement !== nameInput) nameInput.value = name;
  }
  renderUserPanel();

  avatarBtn.addEventListener('click', openSettingsOnProfile);
  nameDisplay.addEventListener('click', openSettingsOnProfile);

  // Deve acompanhar MAX_AVATAR_CHARS em server/signaling-core.js: o servidor
  // recebe o data URL inteiro, não apenas os bytes do arquivo original.
  const MAX_AVATAR_BYTES = 64 * 1024;
  const AVATAR_TOO_LARGE = 'avatar-too-large';

  // GIFs animados nao sobrevivem ao redimensionamento via canvas (drawImage +
  // toDataURL so capturam um frame estatico) -- pra manter a animacao, GIF
  // vai direto como data URL, sem passar pelo canvas.
  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('load failed'));
      reader.readAsDataURL(file);
    });
  }

  function resizeImageToAvatar(file) {
    if (file.type === 'image/gif') {
      return readFileAsDataUrl(file).then((dataUrl) => {
        if (dataUrl.length > MAX_AVATAR_BYTES) throw new Error(AVATAR_TOO_LARGE);
        return dataUrl;
      });
    }
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        let size = 128;
        let quality = 0.82;
        while (size >= 32) {
          canvas.width = size;
          canvas.height = size;
          const scale = Math.max(size / img.width, size / img.height);
          const w = img.width * scale;
          const h = img.height * scale;
          ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          if (dataUrl.length <= MAX_AVATAR_BYTES) {
            resolve(dataUrl);
            return;
          }
          if (quality > 0.42) quality = Math.max(0.42, quality - 0.1);
          else size = Math.floor(size * 0.75);
        }
        reject(new Error(AVATAR_TOO_LARGE));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('load failed'));
      };
      img.src = url;
    });
  }

  async function saveAvatar(file) {
    if (!file) return;
    if (file.type === 'image/gif' && file.size > MAX_AVATAR_BYTES) {
      showToast(t('erro.gifMuitoGrande'));
      return;
    }
    try {
      const dataUrl = await resizeImageToAvatar(file);
      cfg = { ...cfg, avatar: dataUrl };
      persist();
      renderUserPanel();
    } catch (err) {
      showToast(err?.message === AVATAR_TOO_LARGE
        ? t('erro.avatarMuitoGrande')
        : t('erro.processarImagem'));
    }
  }

  const homeAvatarButton = $('home-avatar');
  const homeAvatarInput = $('home-avatar-input');
  const homeNameInput = $('home-name');
  homeAvatarButton?.addEventListener('click', () => homeAvatarInput?.click());
  homeAvatarInput?.addEventListener('change', (event) => {
    const [file] = event.target.files;
    event.target.value = '';
    void saveAvatar(file);
  });
  function saveHomeName() {
    const name = homeNameInput?.value.trim() || '';
    if (name === cfg.name) return;
    cfg = { ...cfg, name };
    persist();
    renderUserPanel();
  }
  homeNameInput?.addEventListener('blur', saveHomeName);
  homeNameInput?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    saveHomeName();
  });

  function openSettingsOnProfile() {
    openSettings();
    document.querySelector('.settings-cat[data-cat="profile"]')?.click();
  }

  function openSettings() {
    ui.settings.open(cfg, {
      getConfig: () => cfg,
      onNameChange: (name) => {
        cfg = { ...cfg, name };
        persist();
        renderUserPanel();
      },
      onAvatarChange: saveAvatar,
      onCameraDeviceChange: (deviceId) => {
        cfg = { ...cfg, camera: { ...cfg.camera, deviceId } };
        persist();
        if (cameraStream) {
          restartCamera().catch((err) => console.error('[camera] troca de dispositivo falhou:', err));
        }
      },
      onSoundsChange: (enabled) => {
        cfg = { ...cfg, soundsEnabled: enabled };
        persist();
        sound.setEnabled(enabled);
      },
      // Fora da sala recarrega na hora; dentro, recarregar derrubaria a conexao
      // -- grava e aplica ao sair (spec 2.3).
      onIdiomaChange: async (preferencia) => {
        await window.golive.setIdioma(preferencia);
        if (!currentSession && !orphanSession) {
          window.location.reload();
          return;
        }
        idiomaPendente = true;
        const nota = document.getElementById('settings-language-note');
        if (nota) nota.textContent = window.GoLive.i18n.t('config.idioma.aoSair');
      },
      onLiveNotifyChange: (enabled) => {
        cfg = { ...cfg, liveNotifyEnabled: enabled };
        persist();
      },
      onGpuPriorityChange: (enabled) => {
        cfg = { ...cfg, gpuPriority: enabled };
        persist();
        window.golive.setPrioridadeGpu?.(enabled);
      },
      // Vale na proxima transmissao e nas proximas ofertas recebidas (videonativo-sala.js).
      onVideoNativoChange: (enabled) => {
        cfg = { ...cfg, videoNativo: enabled };
        persist();
      },
      getRecentSounds: () => sound.getRecent(),
      onTestSounds: async (onProgress) => {
        const names = ['entrou', 'saiu', 'chat', 'ao vivo', 'parou', 'interrompido', 'removido'];
        onProgress(names[0]);
        const sequence = await sound.playSequence(names, { ignoreChatFocus: true });
        names.slice(1).forEach((name, index) => {
          setTimeout(() => onProgress(name), (index + 1) * 450);
        });
        await new Promise((resolve) => {
          setTimeout(resolve, sequence.durationMs);
        });
      },
      onThemeChange: (themeCfg) => {
        cfg = { ...cfg, theme: themeCfg };
        persist();
        theme.apply(themeCfg);
      },
      onThemesChange: (lista) => {
        cfg = { ...cfg, themes: lista };
        persist();
      },
      isLive: () => Boolean(localStream),
      onToast: showToast,
    });
  }

  $('btn-open-settings').addEventListener('click', openSettings);
  $('btn-room-settings').addEventListener('click', openSettings);

  /** Diagnostico: os numeros de cada fonte (saude da cabeca, menu da sala). */
  function openDiagnostics() {
    openSettings();
    document.querySelector('.settings-cat[data-cat="stats"]')?.click();
  }
  $('btn-room-health').addEventListener('click', openDiagnostics);

  async function applyLiveQuality() {
    // O piso efetivo guia captura e encode pelo mesmo controlador; aplicar
    // antes o teto escolhido criava uma segunda reconfiguracao concorrente.
    reapplyAudienceQuality();
  }

  // Escolhida no dialogo de compartilhar (ver ui.picker.open, no clique de
  // "Compartilhar tela"), nao mais nas Configuracoes -- e a qualidade que
  // vai valer pra transmissao que esta prestes a comecar.
  function onQualityPresetChange(quality) {
    cfg = { ...cfg, quality };
    persist();
    if (localStream) applyLiveQuality().catch((err) => console.error('[qualidade] applyLiveQuality falhou:', err));
  }

  // ---------- Lista de salas ----------

  function renderRoomList() {
    ui.rooms.render({
      activeAddress: activeRoomAddress,
      // A lista do lobby e somente o que o beacon UDP viu agora. A sonda
      // abaixo existe exclusivamente para a migracao e nao descobre salas.
      liveRooms: discoveredRooms,
      isOnCooldown: (address) => cooldownRemaining(address) > 0,
      appVersion,
      onSelect: (room) => {
        if (room.address === activeRoomAddress) return; // já conectado nessa sala
        if (cooldownRemaining(room.address) > 0) return;
        // Trava de versao: o card ja vem sem clique quando as versoes nao
        // batem, mas o beacon pode ter mudado entre o render e o clique --
        // e conectar pra tomar um 'join-denied' e pior do que nao conectar.
        if (appVersion && room.version && !version.same(appVersion, room.version)) {
          showLobbyError(version.mismatchText({ mine: appVersion, theirs: room.version }));
          return;
        }
        hostInfo = null;
        renderHostWarning();
        // Sala com PIN (B3): em vez de conectar e tomar 'join-denied', abre
        // o formulario de entrar-por-endereco ja preenchido, com o foco no
        // campo de PIN. Quem criou a sala passa o PIN por fora (voz, chat).
        if (room.protected) {
          // O campo de PIN ja explica de onde ele vem; nao e um erro.
          ui.dialogs.openJoinRoom({
            address: room.address, showPinField: true, onConnect: handleJoinConnect, roomName: room.name || room.hostName || '',
          });
          return;
        }
        joinRoom(room.address, cfg.name);
      },
    });
  }
  renderRoomList();
  renderMembersPanel();

  // A migracao nao pode depender do broadcast: quando o lider cai, cada
  // sobrevivente consulta candidatos diretamente para achar a mesma sala.
  const ROOM_PROBE_TIMEOUT_MS = 1500;

  /** Sonda pontual da migracao. `roomId` pede so a confirmacao sameRoom,
   * sem o servidor revelar o id da sala encontrada. */
  function probeRoomAt(address, roomId) {
    return new Promise((resolve) => {
      let settled = false;
      let conn = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        try { conn?.close(); } catch { /* ja fechando */ }
        resolve(result);
      };
      // O connectTimeoutMs de signaling.connect so cobre a fase CONNECTING
      // (some assim que abre): sem um prazo proprio aqui, uma maquina que
      // aceita o TCP mas nunca fala o protocolo (porta ocupada por outra
      // coisa, servidor travado) prenderia esta sonda pra sempre, e com ela
      // a rodada inteira (Promise.all do batch).
      const deadline = setTimeout(() => finish(null), ROOM_PROBE_TIMEOUT_MS);
      try {
        conn = signaling.connect(normalizeRoomUrl(address), {
          onOpen: () => conn.send({ type: 'probe', roomId }),
          onMessage: (msg) => {
            if (!msg || msg.type !== 'probe-ok') return;
            finish({
              address,
              sameRoom: msg.sameRoom === true,
            });
          },
          onError: () => finish(null),
          onClose: () => finish(null),
        }, { connectTimeoutMs: ROOM_PROBE_TIMEOUT_MS });
      } catch {
        finish(null);
      }
    });
  }

  // Endereco desta maquina na rede virtual, mostrado no rodape da coluna de
  // acoes do lobby. Relido no botao de atualizar porque o Radmin/Tailscale
  // pode ter subido DEPOIS do app (caso comum: abrir o app, ver "sem rede",
  // ligar a VPN).
  function refreshNetworkStatus() {
    return Promise.resolve(window.golive.getNetworkAddress?.())
      .then((info) => {
        ui.rooms.setNetworkStatus(info || null);
        renderTailscaleWarning(info || null);
      })
      .catch(() => {
        ui.rooms.setNetworkStatus(null);
        renderTailscaleWarning(null);
      });
  }
  // Guardada para o marcador de fim do boot (o smoke espera a primeira resposta).
  const primeiraRede = refreshNetworkStatus();

  // Assina a lista de salas descobertas ao vivo na LAN (main process manda
  // sempre que a lista muda: sala nova anunciada ou sala expirou).
  window.golive.onRoomsDiscovered((rooms) => {
    discoveredRooms = Array.isArray(rooms) ? rooms : [];
    renderRoomList();
  });

  window.golive.onMigrationBeacon?.((beacon) => {
    void handleMigrationBeacon(beacon);
  });

  // Atualizacao. A abertura (tela de carregamento, src/main/boot.js) ja
  // baixa e instala sozinha SEM perguntar antes de existir janela nenhuma.
  // Com o app ja aberto o fluxo continua explicito: uma checagem periodica
  // de 60 min (main.js) e a busca manual acendem a faixa do lobby; baixar so
  // acontece no clique nela. Quando o download termina fora da sala, instala
  // e reinicia; dentro da sala fica pronto e so instala no proximo clique,
  // ja no lobby (ver src/main/update-policy.js).
  void appVersionReady.then(() => {  // appVersionReady nunca rejeita (ja tem .catch)
    if (appVersion) $('app-version').textContent = `v${appVersion}`;
    renderRoomList(); // a lista da rede so sabe marcar sala incompativel com a nossa versao em maos
  });

  const btnCheckUpdate = $('btn-check-update');
  const btnUpdateAvailable = $('btn-update-available');
  const spinCheck = (on) => {
    btnCheckUpdate.classList.remove('spin');
    if (on) {
      void btnCheckUpdate.offsetWidth; // reflow: reinicia a animacao
      btnCheckUpdate.classList.add('spin');
    }
  };

  // Texto do toast quando a busca por atualizacao falha. O `reason` e um
  // codigo estavel que vem do main (`src/main/updater.js`); a copia mora
  // aqui, que e onde vive todo o texto de interface. Sem motivo conhecido,
  // cai no generico -- melhor que despejar a mensagem crua do updater.
  const UPDATE_ERROR_TEXT = {
    'release-incompleto': 'atualizacao.releaseIncompleto',
    'sem-release': 'atualizacao.semRelease',
    'sem-rede': 'atualizacao.semRede',
    limite: 'atualizacao.limite',
    'feed-quebrado': 'atualizacao.feedQuebrado',
  };
  const updateErrorText = (reason) =>
    t(UPDATE_ERROR_TEXT[reason] || 'atualizacao.verificarErro');

  // Um lugar so, trocando de estado (spec 2026-09-15, decisao 1). O banner
  // do canto inferior direito saiu: dentro da sala nada de atualizacao
  // aparece (decisao 3), e a faixa mora no #lobby-view, entao isso vale de
  // graca -- a view inteira some ao entrar numa sala.
  const updateBarEl = $('update-bar');
  let lastUpdateVersion = null;
  let updateBarState = null;

  function renderUpdateBar(estado, { version = null, progress = null } = {}) {
    // Um evento "available" que ficou enfileirado antes de o pacote terminar
    // nao pode apagar o estado pronto ja mostrado. So uma nova transferencia
    // ou a confirmacao de que nao ha update muda essa faixa.
    if (estado === 'disponivel' && updateBarState === 'pronta') return;
    updateBarState = estado;
    if (!estado) {
      updateBarEl.classList.add('hidden');
      return;
    }
    const v = version || 'nova';
    const textos = {
      disponivel: [t('atualizacao.disponivel', { versao: v }), t('atualizacao.reinicia'), t('atualizacao.atualizarAgora')],
      baixando: [t('atualizacao.baixando'), t('atualizacao.progresso', { versao: v, progresso: progress ?? 0 }),
        t('atualizacao.atualizarAgora')],
      pronta: [t('atualizacao.pronta'), t('atualizacao.instalaAoReiniciar', { versao: v }),
        t('atualizacao.reiniciarInstalar')],
    };
    const [titulo, sub, rotulo] = textos[estado];
    $('update-bar-title').textContent = titulo;
    $('update-bar-sub').textContent = sub;
    btnUpdateAvailable.textContent = rotulo;
    btnUpdateAvailable.hidden = estado === 'baixando';
    $('update-bar-progress').classList.toggle('hidden', estado !== 'baixando');
    if (estado === 'baixando') {
      $('update-bar-progress').style.setProperty('--pct', `${Math.max(0, Math.min(100, progress ?? 0))}%`);
    }
    updateBarEl.classList.remove('hidden');
  }

  window.golive.onUpdateStatus?.((payload) => {
    const { status, manual, version, progress, reason, ready } = payload || {};
    switch (status) {
      case 'checking':
        if (manual) spinCheck(true);
        break;
      case 'available':
        spinCheck(false);
        if (version) lastUpdateVersion = version;
        renderUpdateBar(ready === true ? 'pronta' : 'disponivel', { version });
        if (manual) showToast(t('atualizacao.disponivelPonto', { versao: version || t('atualizacao.nova') }));
        break;
      case 'downloading':
        renderUpdateBar('baixando', { version: version || lastUpdateVersion, progress: progress ?? 0 });
        break;
      case 'downloaded':
      case 'installing':
        renderUpdateBar('pronta', { version: version || lastUpdateVersion });
        break;
      case 'not-available':
        spinCheck(false);
        renderUpdateBar(null);
        if (manual) showToast(t('atualizacao.versaoMaisRecente', { versao: appVersion || '' }));
        break;
      case 'error':
        spinCheck(false);
        if (manual) showToast(updateErrorText(reason));
        break;
      case 'busy':
        spinCheck(false);
        if (manual) {
          showToast(reason === 'atualizacao-ja-baixada'
            ? t('atualizacao.jaBaixada')
            : t('atualizacao.jaBaixando'));
        }
        break;
      default:
        break;
    }
  });

  btnUpdateAvailable.addEventListener('click', () => {
    renderUpdateBar('baixando', { progress: 0 });
    window.golive.downloadUpdate?.();
  });

  btnCheckUpdate.addEventListener('click', () => {
    spinCheck(true);
    window.golive.checkForUpdates?.();
  });

  // Erro no nivel do LOBBY (fora de qualquer dialogo). O #setup-error mora
  // dentro do #dialog-join-room e so aparece com esse dialogo aberto -- a
  // maioria das falhas de conexao acontece com ele ja fechado (host caiu,
  // reconexao, endereco invalido), entao essas vao pra ca.
  function showLobbyError(msg) {
    const el = $('lobby-error');
    if (el) el.textContent = msg || '';
  }

  // Canal separado do erro: "Conectando..." nao e uma falha, e pintar de
  // vermelho com role="alert" (como o #lobby-error) faz progresso soar
  // como erro -- ver A6 na auditoria de 2026-09-18.
  function showLobbyStatus(msg) {
    const el = $('lobby-status');
    if (el) el.textContent = msg || '';
  }

  let toastTimer = null;
  let toastDeadline = 0;
  let toastRemaining = 0;
  function hideToast() {
    $('toast').classList.add('hidden');
    toastTimer = null;
  }
  function showToast(msg, ms = 5000) {
    $('toast-text').textContent = msg;
    $('toast').classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastRemaining = ms;
    toastDeadline = Date.now() + ms;
    toastTimer = setTimeout(hideToast, ms);
  }
  $('toast').addEventListener('mouseenter', () => {
    if (!toastTimer) return;
    toastRemaining = Math.max(0, toastDeadline - Date.now());
    clearTimeout(toastTimer);
    toastTimer = null;
  });
  $('toast').addEventListener('mouseleave', () => {
    if ($('toast').classList.contains('hidden') || toastTimer) return;
    toastDeadline = Date.now() + toastRemaining;
    toastTimer = setTimeout(hideToast, toastRemaining);
  });

  $('btn-refresh-discovery').addEventListener('click', () => {
    const btn = $('btn-refresh-discovery');
    btn.classList.remove('spin');
    void btn.offsetWidth; // força reflow pra reiniciar a animacao mesmo se clicado de novo dentro dos 600ms
    btn.classList.add('spin');
    window.golive.refreshDiscovery();
    refreshNetworkStatus();
  });

  // Corpo compartilhado do "Conectar" do dialogo de entrar numa sala -- usado
  // pelo botao do lobby, pela sala protegida da lista e pela reabertura do
  // dialogo apos um 'join-denied'. O #btn-connect do dialogo e ligado dentro
  // de ui.js, que chama este onConnect e AGUARDA a promessa devolvida pra
  // manter o botao ocupado ate a tentativa se resolver (ver A6). Quem
  // fecha o dialogo agora e o proprio joinRoom, em cada desfecho que faz
  // sentido fechar -- esta funcao so dispara a tentativa.
  function handleJoinConnect({ address, pin }) {
    const addr = (address || '').trim();
    if (!addr) {
      $('setup-error').textContent = t('erro.informeEnderecoServidor');
      return;
    }
    hostInfo = null;
    renderHostWarning();
    const url = addr.startsWith('ws://') || addr.startsWith('wss://') ? addr : `ws://${addr}`;
    return new Promise((resolve) => {
      joinRoom(url, cfg.name, undefined, resolve, 0, pin || null);
    });
  }

  $('join-address').addEventListener('input', () => $('join-address').removeAttribute('aria-invalid'));
  $('join-address-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const address = $('join-address').value.trim();
    const valido = /^(?:wss?:\/\/)?[^\s:]+:\d+$/.test(address);
    $('join-address').setAttribute('aria-invalid', String(!valido));
    if (!address) {
      showLobbyError(t('erro.digiteEnderecoSala'));
      return;
    }
    if (!valido) {
      showLobbyError(t('erro.enderecoInvalido'));
      return;
    }
    showLobbyError('');
    // Direto, sem dialogo: ele so aparece se a sala pedir PIN (o joinRoom o
    // reabre com o campo depois do 'join-denied').
    handleJoinConnect({ address });
  });

  $('btn-copy-network')?.addEventListener('click', () => {
    const address = $('lobby-net-addr')?.textContent?.trim();
    if (!address) return;
    navigator.clipboard.writeText(address).then(() => {
      const button = $('btn-copy-network');
      button.setAttribute('aria-label', t('lobby.copiado'));
      showToast(t('lobby.copiado'), 1500);
      setTimeout(() => button.setAttribute('aria-label', t('lobby.copiarEndereco')), 1500);
    }).catch(() => {});
  });

  // Sobe (ou re-sobe) o servidor embutido e entra nele como host. Usada tanto
  // pelo botao "Criar sala" quanto ao reconectar numa sala propria que estava
  // salva em "Recentes" (ver isOwn em onSelect, acima).
  // `protect` vem por argumento (nao relido do DOM): o dialogo de criar pode
  // ja ter fechado quando isto resolve. Devolve { ok } | { ok:false, error }
  // -- quem chama decide se fecha o dialogo ou mostra o erro nele.
  /** Texto do erro do room:host para o dialogo de criar sala. */
  function hostErrorText(code) {
    if (code === 'PORTS_EXHAUSTED') {
      return t('erro.portasOcupadas');
    }
    if (code === 'PIN_INVALIDO') return t('erro.pinSeisDigitos');
    return t('erro.subirSalaCodigo', { codigo: code });
  }

  async function hostRoomFlow(protect, advertise, seed = {}, preserveMigrationOrphan = false, canContinue = null) {
    showLobbyError('');
    let result;
    try {
      result = await window.golive.hostRoom({ name: cfg.name || t('sala.anonimo'), advertise, protect, ...seed });
    } catch {
      return { ok: false, error: t('erro.subirSalaInesperado') };
    }
    if (!result.ok) {
      // M-08 (auditoria 2026-11-25): o abortHosting da migracao no meio do
      // room:host volta como CANCELLED. E cancelamento, nao erro de subir.
      if (result.cancelled === true || result.error === 'CANCELLED') return { ok: false, cancelled: true };
      return {
        ok: false,
        error: hostErrorText(result.error),
      };
    }
    // A criacao pode ter esperado uma decisao UAC. A migracao pode ter sido
    // abandonada nesse intervalo; fecha o servidor recem-criado ANTES de
    // publicar hostInfo, entrar nele ou iniciar qualquer beacon.
    if (typeof canContinue === 'function' && !canContinue()) {
      window.golive.abortHosting?.().catch(() => {});
      return { ok: false, cancelled: true, port: result.port };
    }
    hostInfo = { port: result.port, address: result.address, pin: result.pin || null, ownerToken: result.ownerToken || null, firewall: result.firewall, addressWarning: result.addressWarning };
    renderHostWarning();
    joinRoom(`ws://127.0.0.1:${result.port}`, cfg.name, hostInfo.address, undefined, 0, result.pin || null, preserveMigrationOrphan);
    return { ok: true, port: result.port };
  }

  // `keepBeacon`: o welcome da propria sala nova tira o estado de migracao,
  // mas o beacon do sucessor segue a janela dele (45 s) pra quem ainda vem.
  function clearMigrationState({ keepBeacon = false } = {}) {
    clearTimeout(migrationBeaconTimer);
    migrationBeaconTimer = null;
    migrationState = null;
    if (!keepBeacon && migrationBeaconActive) {
      migrationBeaconActive = false;
      window.golive.stopMigrationBeacon?.().catch(() => {});
    }
  }

  /** Segredo de migracao + IPs dos membros, vindos do welcome ou de um
   * 'migration-info' (o servidor rotaciona a cada entrada/saida). Campo
   * ausente (servidor antigo) nao apaga o que ja se sabia. O segredo nunca
   * vai pro log. */
  function applyMigrationInfo(msg) {
    if (typeof msg.migrationSecret === 'string' && msg.migrationSecret && msg.migrationSecret.length <= 200) {
      migrationSecret = msg.migrationSecret;
    }
    if (msg.peerAddresses && typeof msg.peerAddresses === 'object' && !Array.isArray(msg.peerAddresses)) {
      const next = {};
      for (const [id, addr] of Object.entries(msg.peerAddresses)) {
        if (typeof addr === 'string' && addr && addr.length <= 64 && /^[0-9a-fA-F.:]+$/.test(addr)) next[id] = addr;
      }
      peerAddresses = next;
    }
  }

  function portOfRoomUrl(url) {
    const m = /:(\d{1,5})(?:\/.*)?$/.exec(String(url || ''));
    const port = m ? Number(m[1]) : NaN;
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  }

  /** Quem estava na sala na queda. Vem da ultima lista de enderecos do
   * servidor, que e a MESMA pra todos os sobreviventes (a ordem de sucessao
   * precisa bater em todas as maquinas); a malha so entra se o servidor for
   * de versao sem essa lista. */
  function migrationCandidates(sess) {
    const ids = Object.keys(peerAddresses);
    if (!ids.length) ids.push(...(sess?.mesh?.peers?.keys?.() || []));
    if (myId && !ids.includes(myId)) ids.push(myId);
    return ids;
  }

  /** Monta o estado de migracao comum aos dois gatilhos (room-migrating e
   * desistencia) e ja da o primeiro passo. `dropAt`/`baseMs` definem o prazo
   * absoluto de cada candidato -- ver src/renderer/migration.js. */
  function startMigration(fields, { candidates, announcedSuccessor = null, dropAt, abrupt }) {
    migrationState = {
      ...fields,
      order: migrationPlan.successionOrder(candidates, hostId, announcedSuccessor),
      dropAt,
      baseMs: migrationPlan.baseDelayMs({ abrupt, worstCaseReconnectMs: reconnect.worstCaseReconnectMs(MAX_RECONNECT) }),
      // Fotografia do que se sabia na queda: o segredo que assina o beacon
      // e os enderecos onde procurar os candidatos.
      secret: migrationSecret,
      addresses: { ...peerAddresses },
      port: roomPort,
      becoming: false,
      attemptToken: 0,
      dialing: false,
      dialPromise: null,
      joining: false,
      round: 0,
    };
    migrationTick();
  }

  /** Um passo da migracao: ou e a MINHA vez (sobe o servidor), ou procura
   * direto os candidatos ate o da vez. Reagenda sozinho a cada
   * DIAL_INTERVAL_MS ate a sala nova dar welcome ou a pessoa sair. */
  function migrationTick() {
    clearTimeout(migrationBeaconTimer);
    migrationBeaconTimer = null;
    const migration = migrationState;
    if (!migration) return;
    const step = migrationPlan.decide({
      order: migration.order, myId, dropAt: migration.dropAt, baseMs: migration.baseMs, now: performance.now(),
    });
    if (step.action === 'none') return;
    // Uma entrada na sala migrada ja em curso: espera ela terminar (welcome
    // limpa o estado; falha devolve currentSession a null e a procura volta).
    const joiningMigrated = Boolean(migration.joining && currentSession);
    if (step.action === 'host' && !joiningMigrated && !migration.becoming) {
      console.info(`[migracao] minha vez (posicao ${step.myRank}) -- assumindo a sala`);
      void becomeMigrationHost();
    }
    // Mesmo enquanto o UAC/hostRoomFlow esta pendurado, o relogio segue:
    // quando a vez passa, B continua procurando C em vez de congelar aqui.
    if (step.action === 'dial' && (!currentSession || migration.becoming)) void dialMigrationTargets(migration, step.targets);
    scheduleMigrationTick();
  }

  function scheduleMigrationTick() {
    clearTimeout(migrationBeaconTimer);
    migrationBeaconTimer = setTimeout(migrationTick, migrationPlan.DIAL_INTERVAL_MS);
  }

  /** Sonda o IP de cada candidato na porta da sala (e, de tempos em tempos,
   * na faixa inteira). O primeiro que responder que e A MESMA sala leva
   * todo mundo pra ele -- sem broadcast nenhum. */
  async function dialMigrationTargets(migration, targets) {
    const found = await probeMigrationTargets(migration, targets);
    if (!found || migrationState !== migration) return;
    if (migration.becoming) {
      yieldMigrationHost(migration, found.address, 'conexao direta');
      return;
    }
    joinMigratedRoom(migration, found.address, 'conexao direta');
  }

  async function probeMigrationTargets(migration, targets) {
    if (migration.dialing) return migration.dialPromise;
    migration.dialing = true;
    const round = migration.round;
    migration.round += 1;
    migration.dialPromise = (async () => {
      const addresses = migrationPlan.dialAddresses({ targets, addresses: migration.addresses, port: migration.port, round });
      if (!addresses.length) return null;
      const results = await Promise.all(addresses.map((address) => probeRoomAt(address, migration.roomId)));
      return results.find((r) => r && r.sameRoom === true) || null;
    })();
    try {
      return await migration.dialPromise;
    } finally {
      migration.dialing = false;
      migration.dialPromise = null;
    }
  }

  function joinMigratedRoom(migration, address, via) {
    if (migrationState !== migration || currentSession) return;
    migration.joining = true;
    console.info(`[migracao] sala encontrada por ${via}, entrando`);
    const pin = joinedPin || migration.pin || null;
    joinRoom(`ws://${address}`, cfg.name, address, undefined, 0, pin, true);
  }

  function isCurrentMigrationAttempt(migration, token) {
    return migrationState === migration && migration.attemptToken === token;
  }

  /** Derruba apenas o servidor que ESTE hostRoomFlow acabou de subir. O
   * guard pela porta impede uma promessa velha de interferir numa hospedagem
   * manual que a pessoa tenha iniciado depois. */
  function discardMigrationHost(port) {
    if (!Number.isInteger(port) || hostInfo?.port !== port) return;
    const localSession = currentSession;
    currentSession = null;
    activeRoomAddress = null;
    hostInfo = null;
    localSession?.sig?.close();
    renderHostWarning();
    window.golive.abortHosting?.().catch(() => {});
  }

  function yieldMigrationHost(migration, address, via) {
    if (migrationState !== migration) return;
    migration.attemptToken += 1; // invalida hostRoomFlow/UAC que ainda resolver
    migration.becoming = false;
    migration.joining = false;
    // Normalmente o servidor ja subiu antes de pedir UAC; fecha-o agora. Se
    // ainda nao subiu, o guard `canContinue` em hostRoomFlow o fecha assim
    // que a promessa lenta voltar, antes de ele tocar em hostInfo/sessao.
    window.golive.abortHosting?.().catch(() => {});
    discardMigrationHost(hostInfo?.port);
    joinMigratedRoom(migration, address, via);
  }

  async function becomeMigrationHost() {
    const migration = migrationState;
    if (!migration || migration.becoming) return;
    migration.becoming = true;
    const attemptToken = migration.attemptToken + 1;
    migration.attemptToken = attemptToken;
    clearTimeout(migrationBeaconTimer);
    migrationBeaconTimer = null;
    const seed = {
      roomId: migration.roomId,
      pin: joinedPin ?? migration.pin ?? null,
      // Hash da chave de lider (o servidor antigo o mandou a todos): quem
      // apresentar a chave no join vira lider da sala nova. Ver S-02 da
      // auditoria 2026-11-25 em server/signaling-core.js.
      initialTransferredTo: migration.leaderKeyHash || null,
      initialBans: migration.bans,
      initialChatHistory: migration.chat.length ? migration.chat : localChatTail,
      // Mesa: o retrato que o servidor antigo mandou no room-migrating.
      // Queda abrupta nao tem retrato: a mesa recomeca vazia.
      initialMesa: migration.mesa || null,
      // O tipo da sala segue o host: "so transmissoes" continua assim depois
      // de trocar de host (o cliente sabe pelo welcome; o servidor tambem avisa).
      mesa: roomMesa && migration.mesaEnabled !== false,
      // P1: o sucessor preserva o nome da sala em vez de a sala nova cair
      // no proprio nome de quem assumiu.
      roomName: migration.roomName || currentRoomName || null,
      // Item B: a mesma porta da sala que caiu, onde os outros me procuram.
      preferredPort: Number.isInteger(migration.port) ? migration.port : undefined,
    };
    const result = await hostRoomFlow(
      Boolean(migration.pin || joinedPin), false, seed, true,
      () => isCurrentMigrationAttempt(migration, attemptToken),
    );
    if (!result.ok) {
      if (result.cancelled) return;
      showLobbyError(result.error);
      if (isCurrentMigrationAttempt(migration, attemptToken)) {
        migration.becoming = false;
        // Nao conseguiu subir: volta a procurar (e a tentar de novo na vez).
        scheduleMigrationTick();
      }
      return;
    }
    // A promessa pode ter ficado parada no UAC. Se, enquanto isso, uma sonda
    // achou o sucessor da vez, este servidor novo e lixo: fecha sem beacon.
    if (migrationPlan.hostSuccessAction({
      attemptToken, currentAttemptToken: isCurrentMigrationAttempt(migration, attemptToken) ? migration.attemptToken : null,
    }) === 'discard') {
      discardMigrationHost(result.port);
      return;
    }

    // Defesa em profundidade: mesmo que o tick nao tenha visto a sala, a
    // conclusao do host sempre reavalia o relogio real antes de anunciar.
    const check = migrationPlan.hostSuccessCheck({
      order: migration.order, myId, dropAt: migration.dropAt, baseMs: migration.baseMs, now: performance.now(),
    });
    if (check.action === 'probe') {
      const found = await probeMigrationTargets(migration, check.targets);
      const action = migrationPlan.hostSuccessAction({
        attemptToken,
        currentAttemptToken: isCurrentMigrationAttempt(migration, attemptToken) ? migration.attemptToken : null,
        check,
        found,
      });
      if (action === 'discard') {
        discardMigrationHost(result.port);
        return;
      }
      if (action === 'yield') {
        yieldMigrationHost(migration, found.address, 'validacao apos assumir');
        return;
      }
    }
    if (migrationPlan.hostSuccessAction({
      attemptToken, currentAttemptToken: isCurrentMigrationAttempt(migration, attemptToken) ? migration.attemptToken : null,
    }) === 'discard') {
      discardMigrationHost(result.port);
      return;
    }
    // O beacon agora e so um atalho (LAN com broadcast); sem o segredo da
    // sala ele sairia sem prova e ninguem o seguiria, entao nem sai.
    if (!migration.secret) return;
    migrationBeaconActive = true;
    window.golive.startMigrationBeacon({
      roomId: migration.roomId,
      address: hostInfo.address,
      port: hostInfo.port,
      protect: Boolean(hostInfo.pin),
      secret: migration.secret,
    }).catch(() => {});
  }

  async function handleMigrationBeacon(beacon) {
    const migration = migrationState;
    if (!migration || migration.becoming || beacon?.roomId !== migration.roomId) return;
    // Item C: roomId todo ex-membro conhece. So segue quem provar o segredo
    // que ESTA sala tinha na queda, com carimbo recente.
    let ok = false;
    try {
      ok = await migrationPlan.verifyMigrationBeacon({ beacon, roomId: migration.roomId, secret: migration.secret, now: Date.now() });
    } catch (err) {
      console.warn('[migracao] falha ao conferir beacon:', err?.message || err);
    }
    if (!ok) {
      if (!migration.warnedBadBeacon) console.warn('[migracao] beacon de migracao sem prova valida ignorado');
      migration.warnedBadBeacon = true;
      return;
    }
    joinMigratedRoom(migration, beacon.address, 'beacon');
  }

  $('btn-create-room').addEventListener('click', () => {
    ui.dialogs.openCreateRoom({
      // Ultima escolha do usuario vira o padrao da caixa "anunciar" -- quem
      // sempre anuncia (ou nunca) nao precisa marcar nada de novo.
      advertise: cfg.network.advertise,
      // Ultimo tipo de sala escolhido (Mesa ou so transmissoes), como o "anunciar".
      mesa: cfg.network.roomMesa !== false,
      // P1: padrao do campo "Nome da sala" -- quem nao digita nada mantem o
      // comportamento de sempre (a sala se chama "Sala de <seu nome>").
      roomNameDefault: t('sala.nomePadrao', { nome: cfg.name || t('sala.anonimo') }),
      // O dialogo so fecha quando hostRoomFlow resolve com sucesso -- uma
      // falha (porta ocupada, erro inesperado) mantem o dialogo aberto com
      // a mensagem, em vez de fechar e escrever num #setup-error invisivel.
      onConfirm: async ({ protect, pin, mesa, advertise, roomName }) => {
        ui.dialogs.setCreateRoomError('');
        // Persistido ANTES do resultado: a preferencia e da pessoa, nao da
        // sala que talvez nem suba.
        if (advertise !== cfg.network.advertise || mesa !== (cfg.network.roomMesa !== false)) {
          cfg = { ...cfg, network: { ...cfg.network, advertise, roomMesa: mesa } };
          persist();
        }
        // O PIN so vai quando a sala e protegida; o main valida de novo.
        // O renderer resolve no idioma ativo; main e servidor mantem os fallbacks defensivos em pt-BR.
        const nome = cfg.name || t('sala.anonimo');
        const nomePadrao = t('sala.nomePadrao', { nome });
        const res = await hostRoomFlow(protect, advertise, {
          roomName: (roomName || '').trim() || nomePadrao, mesa, ...(protect ? { pin } : {}),
        });
        if (res.ok) ui.dialogs.closeCreateRoom();
        else if (!res.cancelled) ui.dialogs.setCreateRoomError(res.error);
      },
    });
  });

  // ---------- Central de avisos ----------

  // As seis fontes mantem seu proprio id. Assim captura, rede, encoder e
  // som podem coexistir sem uma mensagem apagar a outra na apresentacao.
  let firewallRetryDetail = '';

  function renderWarningCenter() {
    ui.warnings.render(warningRegistry.list(), warningRegistry.summary());
  }

  function setWarning(id, aviso) {
    warningRegistry.set(id, aviso);
    renderWarningCenter();
  }

  function renderTailscaleWarning(info) {
    setWarning('tailscale', info?.kind === 'tailscale'
      ? {
        severidade: 'info',
        titulo: t('aviso.salasTailscale'),
        detalhe: t('aviso.tailscaleEndereco'),
        acao: { id: 'tailscale:join-address', texto: t('aviso.entrarEndereco') },
        dispensavel: true,
      }
      : null);
  }

  function renderHostWarning() {
    const firewallBroken = !!(hostInfo?.firewall && !hostInfo.firewall.ok);
    if (!firewallBroken) firewallRetryDetail = '';
    setWarning('captura', captureWarning
      ? {
        severidade: 'grave',
        titulo: t('aviso.falhaCaptura'),
        detalhe: captureWarning,
        rotuloCurto: t('aviso.semImagem'),
        dispensavel: false,
      }
      : null);
    setWarning('endereco', hostInfo?.addressWarning
      ? {
        severidade: 'atencao',
        titulo: t('aviso.enderecoRedeLocal'),
        // O main devolve so um codigo ('sem-rede-virtual'): o texto e daqui, no idioma ativo.
        detalhe: t('sistema.enderecoSoRedeLocal'),
        dispensavel: true,
      }
      : null);
    setWarning('encoder', encoderWarning
      ? {
        severidade: 'atencao',
        titulo: t('aviso.encoderSoftware'),
        detalhe: encoderWarning.replace(t('aviso.encoderSoftwareInicio'), ''),
        dispensavel: true,
      }
      : null);
    setWarning('som', soundWarning
      ? {
        severidade: 'atencao',
        titulo: t('aviso.silencioAudio'),
        detalhe: soundWarning,
        dispensavel: true,
      }
      : null);
    setWarning('firewall', firewallBroken
      ? {
        severidade: 'grave',
        titulo: t('aviso.portaFirewall'),
        detalhe: t('aviso.portaFirewallDetalhe', { detalhe: firewallRetryDetail }),
        rotuloCurto: 'Firewall',
        acao: { id: 'firewall:retry', texto: t('aviso.permitirRede') },
        dispensavel: false,
      }
      : null);
  }

  // Mantem a tentativa de elevacao no app porque ela depende do IPC. O painel
  // so encaminha a acao, sem conhecer portas ou comandos administrativos.
  async function retryFirewallWarning() {
    firewallRetryDetail = '';
    let res;
    try {
      res = await window.golive.retryFirewall();
    } catch (err) {
      res = { ok: false, error: err?.message };
    }
    if (res?.ok) {
      if (hostInfo) hostInfo.firewall = { ok: true };
      renderHostWarning();
      return;
    }
    const cmd = res?.manualCommand || hostInfo?.firewall?.manualCommand;
    firewallRetryDetail = cmd
      ? t('erro.firewallComando', { comando: cmd })
      : t('erro.liberarPorta');
    renderHostWarning();
  }
  renderHostWarning();

  // ---------- Encerramento de sessao (desconexao ou troca de sala) ----------

  // Limpa o estado de UI/mesh associado a uma sessao especifica. Chamada so
  // depois que `currentSession` ja deixou de apontar pra ela, entao qualquer
  // callback tardio dessa sessao ja vai ter parado de agir sozinho.
  // Derruba SO a captura local (tela + camera). Separada de teardownSession
  // por causa do A3: a reconexao automatica precisa desmontar a sessao morta
  // sem matar o que a pessoa estava transmitindo -- so a saida deliberada e a
  // desistencia do retry chamam isto.
  function teardownMedia() {
    shareEpoch += 1;
    captureQuality.reset();
    for (const capture of pendingShareAudioCaptures) capture.stop();
    pendingShareAudioCaptures.clear();
    drenarAposentadorias();
    shareAudioCapture = null;
    if (localStream) {
      stopCaptureWatch();
      screenRelay?.stop();
      screenRelay = null;
      captureTrack?.stop(); // fora do localStream quando o relay esta ligado
      captureTrack = null;
      localStream.getTracks().forEach((t) => t.stop());
      localStream = null;
      stopNativeAudioFns.forEach((stop) => stop());
      stopNativeAudioFns = [];
      shareAnnotations = false;
      shareReactions = false;
      ui.annotations.setSurface('me', { allowed: false });
      ui.reactions.setSurface('me', { allowed: false });
      ui.laser.drop(annotate.surfaceKey(myId, 'screen'));
      stopAnnotOverlay();
      ui.grid.removeTile('me');
    }
    // A tela parou: o envio nativo dela tambem, inclusive uma partida ainda no main (sem isto ela terminava e
    // ofertava com a sinalizacao da sala seguinte, onde os mesmos ids sao outras pessoas). Sem aviso: a sala
    // ja esta sendo desmontada, e numa reconexao a sinalizacao corrente e a da sessao nova. Depois do
    // localStream = null, para a devolucao do WebRTC (aoCobertura) nao mexer na malha de outra sessao.
    salaNativa.pararEnvio({ avisar: false }).catch((err) => console.warn('[nativo] parar falhou:', err));
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
      ui.grid.removeTile('cam-me');
    }
    // Fora do `if`: um startCamera EM ANDAMENTO deixou o botao em
    // 'loading' (que e `disabled`) sem que `cameraStream` exista ainda --
    // e ai o botao ficava girando pra sempre, sem clique possivel. O
    // 'share' logo abaixo sempre foi incondicional pelo mesmo motivo.
    ui.setToggleState('camera', 'off');
    mediaEpoch += 1;
    ui.setToggleState('share', 'off');
    resetShareState();
  }

  // Derruba as conexoes P2P e o estado de tiles dos peers dessa sessao. A
  // captura local NAO e tocada aqui.
  function teardownPeers(session) {
    salaNativa.encerrarRecepcoes();
    if (session?.mesh) {
      for (const peerId of Array.from(session.mesh.peers.keys())) {
        session.mesh.removePeer(peerId);
        dropTile(peerId);
        dropTile(`cam-${peerId}`);
        ui.grid.forgetWatched(peerId);
      }
    }
    tileSource.clear();
    viewerHealth.clear();
    for (const peerId of watchedScreens) tetoRecebido.limpar(`${peerId}:screen`);
    watchedScreens.clear();
    autoWatchSuppressed = false;
    notifyTracker = livenotify.createTracker();
    unwatchedCameras.clear();
    watchersByTile.clear();
    lookingByViewer.clear();
  }

  function teardownSession(session) {
    resetRoomTabs();
    stopStatsLoop();
    resetTreeState();
    teardownMedia();
    teardownPeers(session);
    stallWatch.reset();
    stallTransportByInput.clear();
    stallTransportPending.clear();
    stallDiagByInput.clear();
    stallNotes.clear();
    routeLogged.clear();
    lastReofferAt.clear();
    relayInputReofferAt.clear();
    reofferByLeaf.clear();
    lastViewStateSent.clear();
    renderMembersPanel();
  }

  // ---------- Painel "Na sala" (membros + eu) ----------

  // `currentSession` so passa a existir com id/nome depois do 'welcome' (ver
  // handleSignal), mas mostramos o proprio usuario assim que a sessao existe
  // -- sem isso a coluna direita fica em branco enquanto o handshake nao
  // termina, e ele nunca aparece pra si mesmo mesmo depois.
  function currentSelfInfo() {
    // currentSession || orphanSession: enquanto a sinalizacao esta caida e o
    // video P2P continua, o painel segue mostrando voce e a sala -- some so
    // quando nao ha nem sessao viva nem orfa.
    if (!currentSession && !orphanSession) return null;
    return { name: cfg.name || t('sala.anonimo'), avatar: cfg.avatar || null, live: !!localStream };
  }

  // Chamada pelo menu de moderacao das linhas de membro (ui.js). "Silenciar"
  // NAO passa por aqui -- e resolvido inteiramente dentro do ui.js (GainNode
  // local). So chega 'stop-share', 'kick' ou 'ban'. 'ban' pede confirmacao;
  // os outros dois vao direto pro servidor.
  function sendModerate(action, targetId, targetName) {
    if (!currentSession) return;
    if (action === 'ban') {
      ui.dialogs.openBan({
        name: targetName,
        onConfirm: () => currentSession.sig.send({ type: 'moderate', action: 'ban', target: targetId }),
      });
      return;
    }
    // Passar a lideranca e irreversivel pelo SEU lado (so quem recebeu pode
    // devolver), entao pede confirmacao como o banimento -- mas sem o tom
    // destrutivo: e uma delegacao, nao uma punicao.
    if (action === 'transfer-owner') {
      ui.dialogs.openTransferOwner({
        name: targetName,
        onConfirm: () => currentSession.sig.send({ type: 'moderate', action: 'transfer-owner', target: targetId }),
      });
      return;
    }
    currentSession.sig.send({ type: 'moderate', action, target: targetId });
  }

  function renderMembersPanel() {
    const session = displaySession();
    // Mapa peerId -> preset efetivo, so pra quem esta recebendo um preset
    // degradado (steps > 0). Sem isso a degradacao por-peer nao tem sinal
    // nenhum no lado de quem transmite.
    const tags = new Map();
    // Vale tambem pro relay puro (sem tela nossa): ele degrada os filhos e a
    // tag e o unico sinal disso no painel dele. isRelaying() cobre TODOS os
    // kinds, entao pode abrir o bloco pra quem so repassa camera -- nesse
    // caso os dois lacos abaixo simplesmente nao acham nada de tela.
    if (session && (localStream || isRelaying())) {
      // Espectadores diretos: so quem tem out-conn de tela nossa (quem
      // servimos via relay nao tem escada nossa -- a tag seria mentira).
      if (localStream) {
        for (const [peerId, peer] of session.mesh.peers) {
          if (!peer.outConns?.screen) continue;
          if (peerQuality.get(`${peerId}:screen`)?.steps > 0) {
            tags.set(peerId, qualityForPeer(peerId, 'screen').preset);
          }
        }
      }
      // Filhos de relay: sempre que retransmitimos, com ou sem tela propria.
      for (const [sourceId, state] of myRole.screen) {
        if (state.role !== 'relay') continue;
        for (const childId of state.filhosIds) {
          if (peerQuality.get(`${childId}:${relayKindFor('screen', sourceId)}`)?.steps > 0) {
            tags.set(childId, qualityForPeer(childId, relayKindFor('screen', sourceId)).preset);
          }
        }
      }
    }
    // P4: peerId -> chip "travando" -- alimentado em updateStats
    // (senderHealth), so pra quem de fato esta sendo servido (nivel != ok).
    const healthTags = new Set();
    for (const [key, st] of senderHealth) if (st.level !== 'ok') healthTags.add(key.split(':')[0]);
    ui.members.render(session ? session.mesh.peers : new Map(), currentSelfInfo(), tags, {
      ownerId,
      myId: 'me',
      onModerate: (action, targetId, targetName) => sendModerate(action, targetId, targetName),
      healthTags,
      mesaPeople: new Set(mesaViewers),
    });
    const people = (session ? session.mesh.peers.size : 0) + (currentSelfInfo() ? 1 : 0);
    $('room-people-count').textContent = String(people);
    $('stage-member-count').textContent = t('sala.contagemPessoas', { n: people });
    renderRoomStatus();
  }

  /** Traduz o estado espalhado do app pro { level, label } do cabecalho.
   * Ponto unico: qualquer coisa que mude transmissao, sala ou qualidade
   * termina chamando isto. */
  function renderRoomStatus() {
    const session = displaySession();
    const live = Boolean(localStream)
      || Array.from(session?.mesh.peers.values() ?? []).some((p) => p.live);
    const effective = qualityFor('screen');
    const roomHealth = status.roomStatus({
      inRoom: Boolean(session),
      // orphanSession so existe quando a sinalizacao caiu com a midia
      // viva -- e exatamente o estado "reconectando" (H1).
      reconnecting: Boolean(orphanSession),
      weAreLive: Boolean(localStream),
      anyoneLive: live,
      paused: sharePaused,
      presetDegraded: effective.preset !== cfg.quality.preset,
      autoDegraded: autoQuality.steps > 0,
      meshFallback: Boolean(meshFallback.screen),
      softwareEncoder: Boolean(myEncodeHealth?.softwareEncoder),
      effectivePreset: effective.preset,
    });
    ui.stageHeader.setStatus(roomHealth);
    const health = $('btn-room-health')?.querySelector('.health');
    if (health) {
      // Saude e da CONEXAO: sala sem ninguem ao vivo ou pausada esta bem.
      const nivel = { offline: 'none', reconnecting: 'bad', degraded: 'warn' }[roomHealth.level] || 'ok';
      health.dataset.level = nivel;
      const rotulo = { none: t('sala.semConexao'), bad: t('sala.reconectando'),
        warn: t('sala.qualidadeReduzida', { qualidade: roomHealth.label }) };
      $('btn-room-health').setAttribute('aria-label', rotulo[nivel] || t('sala.conexaoBoa'));
      $('btn-room-health').title = rotulo[nivel] || t('sala.conexaoBoa');
    }
    // Chat: o compose so aceita texto enquanto a sinalizacao esta viva. Com a
    // sessao orfa (H1) `currentSession` e null e o `currentSession?.sig.send`
    // do onSend vira no-op silencioso -- entao desabilita o campo e mostra a
    // faixa ambar "Reconectando...". Este render roda em TODA troca de estado
    // de conexao (queda: orphanSession set + renderRoomStatus logo abaixo;
    // volta: reconexao/welcome -> renderMembersPanel -> renderRoomStatus),
    // cobre os dois sentidos e `ui.chat.setEnabled` e idempotente.
    ui.chat.setEnabled(!orphanSession || Boolean(currentSession?.preserveMigrationOrphan && currentSession.opened));
    // P5: o main decide (shouldKeepAwake) se prende a maquina acordada.
    // watchedScreens.size > 0 ja cobre "largou todas as telas" (autoWatchSuppressed
    // so liga quando o set esvazia, entao os dois nunca discordam aqui).
    window.golive.setKeepAwake?.({
      inRoom: Boolean(session),
      sharing: Boolean(localStream),
      watching: watchedScreens.size > 0,
    });
  }

  // ---------- Conexao de sinalizacao ----------

  // Aceita endereco cru ("192.168.1.5:9000", como vem da lista de salas ou
  // do historico) alem de URL ja completa (ws://... vindo de "Criar sala").
  // Sem isso, `new WebSocket()` estoura sincronamente com endereco sem esquema.
  function normalizeRoomUrl(url) {
    let out = url;
    if (!/^wss?:\/\//.test(out)) out = `ws://${out}`;
    if (!/:\d+$/.test(out)) out += ':9000';
    return out;
  }

  // Endereco "canonico" (sem esquema ws://) usado como chave em
  // activeRoomAddress/roomCooldowns. Sem isso, entrar numa sala pelo
  // endereco cru ("192.168.1.5:9000", vindo da lista ou digitado a mao) e
  // entrar na MESMA sala hospedada por voce (que guarda o endereco sem
  // esquema) seriam tratados como enderecos distintos -- um com "ws://" e
  // outro sem.
  function canonicalAddress(url) {
    return url.replace(/^wss?:\/\//, '');
  }

  // Quantas reconexoes automaticas seguidas tentar antes de desistir e
  // devolver o controle pro usuario (a conta fica em reconnect.js: ~2 min
  // no pior caso, pra uma queda de rota da VPN se curar sozinha), e a folga
  // de conexao estavel que zera essa contagem (uma queda isolada horas
  // depois nao deve herdar o contador de uma sequencia de quedas antiga).
  const { MAX_RECONNECT } = reconnect;
  const STABLE_MS = 20000;

  // Checagens TCP da porta da sala desde a queda atual (leaderloss.js): duas
  // recusas seguidas (o PC do lider responde, o app dele nao) encurtam a
  // escada; timeout nao muda nada. A chave (queda + URL) descarta sozinha o
  // que sobrou de outra queda ou de outra sala.
  let leaderPortChecks = { dropAt: null, url: null, results: [] };
  function leaderPortResults(dropAt, url) {
    const c = leaderPortChecks;
    return dropAt != null && c.dropAt === dropAt && c.url === url ? c.results : [];
  }
  function checkLeaderPort(dropAt, url) {
    const target = leaderloss.hostPortOf(url);
    if (dropAt == null || !target || typeof window.golive.checkTcpPort !== 'function') return;
    if (leaderPortChecks.dropAt !== dropAt || leaderPortChecks.url !== url) leaderPortChecks = { dropAt, url, results: [] };
    const checks = leaderPortChecks;
    Promise.resolve(window.golive.checkTcpPort(target.host, target.port)).then((result) => {
      if (leaderPortChecks !== checks || !leaderloss.isResult(result)) return;
      checks.results.push(result);
      console.info(`[signaling] porta da sala: ${leaderloss.describe(result)}`);
    }, () => {});
  }

  function joinRoom(rawUrl, name, publicAddress, onSettled, reconnectAttempt = 0, pin = null, preserveMigrationOrphan = false) {
    if (!reconnectAttempt) {
      // Nova intencao nao pode apresentar a credencial da sala anterior.
      resumeToken = null;
      joinedPin = typeof pin === 'string' && pin ? pin : null;
      $('setup-error').textContent = '';
      // Tentativa deliberada -- o dialogo de entrar continua aberto (ou
      // nunca abriu, no caso de hospedar / clicar numa sala da lista),
      // entao o feedback vai pro lobby tambem (ledger T17), num canal
      // NEUTRO: isto e progresso, nao erro (A6). Limpo no onOpen; trocado
      // pela mensagem de falha no onError/onClose. Numa reconexao
      // automatica (reconnectAttempt > 0) o countdown fica: e ele que
      // informa o progresso.
      showLobbyStatus('Conectando…');
    }
    // Join deliberado do usuario: qualquer retry pendente de uma queda
    // anterior morre aqui (esta chamada e por si so a nova intencao). O
    // retry automatico (reconnectAttempt > 0) e a propria continuacao do
    // timer -- ele nao se cancela.
    if (!reconnectAttempt) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const url = normalizeRoomUrl(rawUrl);
    const roomAddress = publicAddress || canonicalAddress(url);

    if (currentSession) {
      const oldSession = currentSession;
      currentSession = null; // invalida a sessao antiga imediatamente
      activeRoomAddress = null;
      oldSession.sig?.close();
      if (preserveMigrationOrphan) {
        // Migracao de servidor: a pessoa continua na sala, entao o main
        // NAO recebe setRoomActive(false) -- senao uma atualizacao pronta
        // poderia instalar no meio da troca.
        orphanSession = oldSession;
        stopStatsLoop();
      } else {
        ui.stageHeader.clear();
        window.golive.setRoomActive?.(false);
        teardownSession(oldSession);
      }
    }

    // H1, descarte da orfa gatilho 3: entrar noutra sala e saida deliberada
    // da anterior -- teardownSession completo (mesh, PCs, captura, arvore).
    // So numa chamada do usuario (reconnectAttempt 0): a reconexao automatica
    // tambem passa por aqui com a orfa viva, e nesse caso ela e desmontada
    // no onOpen (teardownPeers, que preserva a captura), nao agora.
    if (orphanSession && !reconnectAttempt && !preserveMigrationOrphan) {
      teardownSession(orphanSession);
      orphanSession = null;
      console.info('[signaling] sessao orfa descartada (entrada deliberada noutra sala)');
      renderRoomStatus();
    }

    // Sessao nova, arvore nova: nenhum epoch, papel ou atribuicao da sala
    // anterior pode sobreviver ate aqui (teardownSession ja limpa quando
    // havia sessao; isto cobre a primeira entrada e o caminho em que a
    // conexao anterior nunca chegou a abrir).
    //
    // EXCETO com uma orfa viva (reconexao automatica): o epoch/papel dela
    // ainda descreve peers reais recebendo video agora, e onPeerState segue
    // ativo pra orfa. Zera so quando a orfa for desmontada -- no onOpen desta
    // sessao, logo antes do 'welcome' reconstruir tudo.
    if (!orphanSession) resetTreeState();

    // A fila de sinalizacao e da SESSAO: morre com ela, entao nenhuma
    // mensagem de uma sala anterior fica encadeada na frente das novas.
    const session = {
      sig: null,
      mesh: null,
      signalQueue: queue.createSerialQueue(),
      preserveMigrationOrphan,
      url,
      bootstrapExistingShare: false,
      joinPin: typeof pin === 'string' && pin ? pin : null,
    };

    // Contador de reconexoes que sobrevive entre as chamadas de joinRoom
    // (o parametro reseta a cada chamada); zera quando a conexao fica de
    // pe por STABLE_MS.
    let attempts = reconnectAttempt;
    let stableTimer = null;
    // So pro log do onOpen: quanto o handshake levou separa rede lenta de
    // servidor fora do ar quando se le o arquivo de log de um usuario.
    const connectStartedAt = performance.now();

    let connHandle;
    try {
      connHandle = signaling.connect(url, {
        onOpen: () => {
          if (currentSession !== session) return;
          session.opened = true;
          // Tentativa 1 e a entrada; 2+ sao as reconexoes automaticas (o
          // "Reconectando… (1/N)" da tela corresponde a tentativa 2).
          console.info(`[signaling] conexao aberta (tentativa ${reconnectAttempt + 1}, ${Math.round(performance.now() - connectStartedAt)} ms ate abrir)`);

          // A orfa so e descartada DEPOIS do welcome: o servidor pode ter
          // preservado o mesmo peer, caso em que adotamos mesh e PCs vivos.
          // Esta reconexao abriu: nao ha mais retry a disparar.
          clearTimeout(retryTimer);
          retryTimer = null;
          session.reconnectWithOrphan = Boolean(orphanSession);

          activeRoomAddress = roomAddress;
          markCooldown(activeRoomAddress);
          updateDisconnectButtonState();
          renderRoomList();
          // O 'join' e a PRIMEIRA mensagem da conexao (o servidor nao manda
          // nada antes dele), entao esperar a versao aqui nao reordena nada.
          // Na pratica a promessa ja resolveu no boot -- isto so cobre o
          // caso raro do IPC ainda estar no ar quando alguem clica rapido.
          void appVersionReady.then(() => {
            if (currentSession !== session) return;
            session.sig.send({
              type: 'join', room: 'geral', name: name || t('sala.anonimo'), avatar: cfg.avatar || null,
              pin: pin || undefined, clientId: cfg.clientId, ownerToken: hostInfo?.ownerToken || undefined,
              ...(reconnectAttempt > 0 && resumeToken ? { resumeToken } : {}),
              // Lider escolhido numa migracao: a chave que so ele recebeu no
              // room-migrating e o que o faz lider da sala nova (S-02).
              ...(migrationState?.leaderKey ? { leaderKey: migrationState.leaderKey } : {}),
              appVersion: appVersion || undefined,
            });
          });
          ui.stageHeader.set({ name: t('sala.nomePadrao', { nome: name || t('sala.anonimo') }), address: roomAddress, pin: hostInfo?.pin || null });
          window.golive.setRoomActive?.(true);
          if (attempts > 0) $('setup-error').textContent = '';
          showLobbyError(''); // limpa erro/countdown de reconexao pendente
          showLobbyStatus(''); // conectou -- limpa "Conectando…"
          // Conectou de verdade: fecha o dialogo se ele ainda estava
          // aberto (join deliberado). closeJoinRoom e idempotente -- em
          // hospedar sala / reconexao automatica o dialogo nunca abriu.
          ui.dialogs.closeJoinRoom();
          stableTimer = setTimeout(() => { attempts = 0; }, STABLE_MS);
          // A retomada nao e uma nova entrada. O som, nesse caso, espera o
          // welcome decidir se a orfa foi adotada ou renegociada do zero.
          playSoundEvent('join', { reconnectWithOrphan: session.reconnectWithOrphan });
          onSettled?.();
        },
        // handleSignal e async e ninguem aguardava seu retorno: duas
        // mensagens seguidas do WebSocket rodavam concorrentes, e uma 'ice'
        // atropelava o `await setRemoteDescription` da 'offer' anterior --
        // candidato descartado, ICE que nunca fecha. A fila serial devolve
        // ao tratamento a mesma ordem total em que o WebSocket entregou.
        // Ver a auditoria de 2026-08-27, item A1.
        onMessage: (msg) => session.signalQueue.push(() => handleSignal(session, msg)),
        onError: () => {
          if (currentSession === session && attempts === 0) {
            // O erro vai pro lobby (nao pro #setup-error, que so aparece
            // com o dialogo aberto) E fecha o dialogo, se ainda estivesse
            // aberto esperando esta tentativa.
            showLobbyStatus('');
            showLobbyError(
              t('erro.conectar')
            );
            ui.dialogs.closeJoinRoom();
          }
          onSettled?.();
        },
        onClose: (detail) => {
          if (currentSession !== session) return; // conexao antiga, ja substituida
          clearTimeout(stableTimer);

          // B3: a sala recusou a entrada por PIN. Nunca chegamos a entrar --
          // sem video a preservar, sem reconexao (o PIN errado seria o mesmo
          // na proxima). Volta pro lobby com o aviso, e libera o cooldown
          // que o onOpen marcou pra que a pessoa possa tentar de novo na
          // hora com o PIN certo.
          if (session.joinDenied) {
            // Recusado pela sala migrada (PIN, ban, versao): procurar de
            // novo daria a mesma recusa em laco.
            if (migrationState) clearMigrationState();
            resumeToken = null;
            clearTimeout(retryTimer);
            retryTimer = null;
            currentSession = null;
            activeRoomAddress = null;
            clearCooldown(roomAddress);
            teardownSession(session);
            if (!orphanSession) {
              ui.stageHeader.clear();
              window.golive.setRoomActive?.(false);
            }
            const reason = session.joinDenied;
            // Versoes diferentes: nao ha o que redigitar (nem PIN, nem
            // endereco) -- tentar de novo agora daria exatamente a mesma
            // recusa. Em vez de reabrir o dialogo, o lobby explica qual
            // lado precisa atualizar e o botao de buscar atualizacao fica a
            // um clique dali, na barra do topo.
            if (reason === 'version') {
              const info = session.joinDeniedInfo || {};
              const aviso = version.mismatchText({ mine: info.yourVersion || appVersion, theirs: info.hostVersion || null });
              showLobbyStatus('');
              showLobbyError(aviso);
              showToast(aviso, 8000);
              ui.dialogs.closeJoinRoom();
              renderMembersPanel();
              renderRoomList();
              aplicarIdiomaPendente();
              onSettled?.();
              return;
            }
            // #dialog-join-room substituiu o #join-address-form inline (Task 8) --
            // reabre ja preenchido com o endereco pra pessoa nao redigitar.
            // openJoinRoom ja zera o estado ocupado do botao.
            ui.dialogs.openJoinRoom({
              address: roomAddress,
              showPinField: reason === 'pin',
              onConnect: handleJoinConnect,
            });
            showLobbyStatus('');
            showLobbyError(''); // o aviso vai pro #setup-error do dialogo reaberto
            $('setup-error').textContent =
              reason === 'pin' ? t('erro.pinIncorreto')
              : reason === 'banned' ? t('erro.banido')
              : reason === 'full' ? t('erro.salaCheia')
              : t('erro.salaRecusou');
            renderMembersPanel();
            renderRoomList();
            aplicarIdiomaPendente();
            onSettled?.();
            return;
          }

          // A sala acabou (o host saiu): nao ha reconexao possivel nem video
          // a preservar de forma util -- teardown completo e de volta pro
          // lobby, em vez do modo orfao do H1 (que e pra queda da NOSSA
          // conexao numa sala que segue viva). Reconhecido tanto pela
          // mensagem 'room-closed' ja processada quanto pelo close limpo
          // 1001 'host-left', caso o socket caia antes da fila drenar.
          const migratingRoomClosed = migrationState?.roomId === roomId;
          const roomClosed = !migratingRoomClosed && (session.roomClosed
            || (detail?.code === 1001 && detail?.reason === 'host-left'));
          if (roomClosed) {
            resumeToken = null;
            clearTimeout(retryTimer);
            retryTimer = null;
            currentSession = null;
            activeRoomAddress = null;
            const wasHostingRoom = !!hostInfo;
            hostInfo = null;
            if (orphanSession) {
              teardownSession(orphanSession);
              orphanSession = null;
              console.info('[signaling] sessao orfa descartada (host encerrou a sala)');
            }
            renderRoomStatus();
            if (wasHostingRoom) window.golive.stopHosting?.().catch(() => {});
            teardownSession(session);
            stopStatsLoop();
            ui.stageHeader.clear();
            window.golive.setRoomActive?.(false);
            renderHostWarning();
            showLobbyStatus('');
            showLobbyError(t('erro.criadorEncerrou'));
            ui.dialogs.closeJoinRoom();
            renderMembersPanel();
            renderRoomList();
            aplicarIdiomaPendente();
            onSettled?.();
            return;
          }
          // Fomos expulsos ou banidos pelo dono. O servidor manda 'moderated' e
          // logo fecha o socket com 1008 kick/ban -- um close LIMPO, entao nem o
          // ramo 'abnormal' (1006/wasClean:false, que tentaria reconectar) nem o
          // 'roomClosed' (1001 host-left) pegam este caso. Sem sala a preservar
          // pra nos: teardown completo e de volta pro lobby, espelhando o ramo
          // roomClosed acima. O aviso ("fulano expulsou/baniu voce") ja saiu como
          // toast no case 'moderated' (roda antes deste onClose -- mesma cadeia
          // serial da signalQueue), entao aqui nao mexemos em setup-error.
          const moderatedOut = detail?.code === 1008 && (detail?.reason === 'kick' || detail?.reason === 'ban');
          if (moderatedOut) {
            resumeToken = null;
            clearTimeout(retryTimer);
            retryTimer = null;
            currentSession = null;
            activeRoomAddress = null;
            if (orphanSession) {
              teardownSession(orphanSession);
              orphanSession = null;
              console.info('[signaling] sessao orfa descartada (expulso/banido pelo dono)');
            }
            teardownSession(session);
            stopStatsLoop();
            ui.stageHeader.clear();
            window.golive.setRoomActive?.(false);
            showLobbyStatus('');
            ui.dialogs.closeJoinRoom();
            renderMembersPanel();
            renderRoomList();
            aplicarIdiomaPendente();
            onSettled?.();
            return;
          }

          // O code/reason do WebSocket diz se foi um close limpo (1000/1001,
          // ex: o proprio host fechando o app) ou uma queda anormal de
          // rede/processo (1006, sem handshake de close) -- tipico de NAT de
          // LAN virtual descartando um fluxo ocioso.
          console.error(`[signaling] conexao fechada: code=${detail?.code} reason="${detail?.reason}" wasClean=${detail?.wasClean}`);

          const abnormal = detail?.code === 1006 || detail?.wasClean === false;
          // Diagnostico da rota ate a sala (src/main/quedadiag.js): so na queda
          // de uma conexao que chegou a abrir, nao em cada tentativa da escada.
          if (abnormal && session.opened) {
            const alvo = leaderloss.hostPortOf(url);
            if (alvo) {
              window.golive.diagQueda?.({
                host: alvo.host,
                port: alvo.port,
                motivo: detail?.reason === 'silence' ? 'silencio' : 'queda',
                code: detail?.code,
              });
            }
          }
          // Desistir da escada: ou ela acabou, ou a porta da sala recusou
          // duas vezes seguidas (o app do lider morreu; ver leaderloss.js).
          const inLadder = abnormal && (session.opened || attempts > 0);
          const leaderLoss = leaderloss.decide({ attempts, maxAttempts: MAX_RECONNECT, results: leaderPortResults(roomDropAt, url) });
          const canRetry = inLadder && !leaderLoss.giveUp;

          currentSession = null;
          activeRoomAddress = null;

          // H1: perder a sinalizacao NAO pode matar a midia. A sinalizacao so
          // e necessaria pra ESTABELECER conexao; as RTCPeerConnection P2P ja
          // abertas continuam entregando video sem ela. Antes, este onClose
          // chamava teardownPeers/teardownSession e fechava todas as conexoes
          // -- o host fechando o app derrubava o video de todo mundo com os
          // links P2P intactos. Agora a sessao vira ORFA: mesh e conexoes
          // preservados, tiles ficam na tela. `currentSession` ja foi pra
          // null acima, entao `mesh.send` e todo callback tardio viram no-op
          // -- a orfa e muda por construcao, nunca ha duas sessoes mandando
          // coisa. Vale tanto pro retry quanto pra desistencia: o retry
          // desistiu da SINALIZACAO, nao da midia.
          //
          // resetTreeState NAO roda aqui: enquanto a orfa vive, seu
          // epoch/papel ainda descreve peers reais recebendo video, e
          // onPeerState (que segue ativo pra orfa) precisa deles pra fechar
          // repasses de um peer que morra. Ele roda no descarte da orfa.
          //
          // Loop de stats: PARA. updateStats ja e guardado por
          // currentSession === session e viraria no-op de qualquer forma;
          // manter o timer vivo so queima ciclo. Levar a telemetria pra orfa
          // esta fora do escopo do H1 (manter o VIDEO no ar, nao as metricas).
          //
          // Se ESTA conexao nunca abriu (session.opened falso, ex: tentativa
          // de reconexao com o servidor ainda fora do ar), nao ha nada a
          // orfanizar -- e uma orfa ANTERIOR, se houver, fica de pe (a
          // cadeia de retry continua tentando por ela). So uma sessao que
          // chegou a abrir vira orfa.
          // A tentativa pode abrir e cair ANTES do welcome. Nao deixa a
          // casca vazia substituir a orfa que ainda segura os PCs vivos.
          if (session.opened && !session.reconnectWithOrphan) {
            orphanSession = session;
            // Item B: o instante da queda e a ancora comum dos prazos da
            // migracao. So a PRIMEIRA queda conta (as tentativas seguintes
            // nao reabrem a sessao); o welcome seguinte zera.
            if (roomDropAt == null) roomDropAt = performance.now();
            console.info(`[signaling] sessao orfa criada (code=${detail?.code}, retry=${canRetry ? 'sim' : 'nao'})`);
            stopStatsLoop();
            renderRoomStatus();
          }

          if (canRetry) checkLeaderPort(roomDropAt, url);

          if (canRetry) {
            // Queda anormal, nao saida deliberada (leaveRoom zera
            // currentSession antes de fechar, entao nunca chega aqui):
            // volta pra mesma sala sozinho, com backoff. `retryTimer` e
            // modulo-level: e o UNICO retry pendente (o proximo so e agendado
            // no onClose da tentativa seguinte), e leaveRoom / um join
            // deliberado / o onOpen de uma reconexao que abriu o cancelam.
            const next = attempts + 1;
            showLobbyError(
              t('erro.conexaoCaiuReconectando', { tentativa: next, maximo: MAX_RECONNECT })
            );
            renderMembersPanel();
            renderRoomList();
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (currentSession) return; // usuario ja entrou noutra sala/saiu
              joinRoom(rawUrl, name, publicAddress, undefined, next, pin);
            }, reconnect.reconnectDelayMs(attempts));
            return;
          }

          if (inLadder && leaderLoss.giveUp) {
            resumeToken = null;
            if (leaderLoss.reason === 'recusa') {
              console.info(`[migracao] a porta da sala recusou ${leaderloss.REFUSED_STREAK} vezes seguidas (o app do lider fechou): migrando sem esperar a escada (tentativa ${attempts + 1} de ${MAX_RECONNECT})`);
            }
            // Item B: `session` aqui e a ULTIMA tentativa de reconexao, cuja
            // malha nasceu vazia -- contar por ela fazia cada sobrevivente se
            // achar o unico candidato e subir a propria sala. A lista vem da
            // ultima fotografia do servidor (igual pra todos), com a malha da
            // orfa de reserva.
            const candidates = migrationCandidates(orphanSession || session);
            const successorId = succession.chooseSuccessor(candidates, hostId);
            if (successorId && roomId) {
              const survivors = candidates.filter((id) => id !== hostId);
              const currentOwnerId = ownerId === 'me' ? myId : ownerId;
              const newOwnerConnectionId = succession.chooseNewOwner(survivors, currentOwnerId, successorId);
              // O cliente nao conhece o clientId de terceiros, entao nao pode
              // semear a lideranca deles no servidor novo depois de uma queda.
              showLobbyError(t('erro.liderSumiu'));
              // Prazo absoluto desde a QUEDA (roomDropAt, gravado quando a
              // sessao virou orfa), nao desde esta desistencia: cada maquina
              // desiste num tempo diferente (60-116 s), mas todas contam a
              // vez de cada candidato a partir do mesmo evento.
              startMigration({
                roomId,
                successor: successorId,
                successorName: null,
                leaderKeyHash: null,
                leaderKey: null,
                newOwnerConnectionId,
                pin: null,
                // Sem 'room-migrating' explicito (a queda foi abrupta demais
                // pro host mandar), o nome vem do que o welcome anterior ja
                // tinha ensinado -- e o servidor novo cai no proprio padrao
                // se nem isso existir.
                roomName: currentRoomName,
                bans: [],
                chat: [],
              }, { candidates, dropAt: roomDropAt ?? performance.now(), abrupt: true });
            } else {
              showLobbyError(
                t('erro.perdiConexao')
              );
            }
          } else if (session.opened && !abnormal && !migratingRoomClosed) {
            resumeToken = null;
            // Fecho limpo (1000/1001) -- o proprio host fechando o app, que e
            // o cenario tipico do H1. Sem retry, mas a sessao virou orfa
            // acima: o video segue e o usuario precisa saber disso e que o
            // botao Desconectar e a saida.
            showLobbyError(
              t('erro.conexaoEncerrada')
            );
          }

          // Cabecalho da sala: limpa SO quando nao sobrou orfa nenhuma. Se
          // esta sessao virou orfa (retry ou desistencia), ou se uma orfa
          // ANTERIOR segue viva (esta tentativa fechou sem abrir mas a queda
          // de antes ainda tem video na tela), o cabecalho fica -- peers e
          // video continuam visiveis. So limpa quando esta e uma tentativa
          // que nunca abriu E nao ha orfa anterior: ai nao ha sala nenhuma.
          if (!orphanSession) {
            ui.stageHeader.clear();
            window.golive.setRoomActive?.(false);
          }
          renderMembersPanel();
          renderRoomList();
          aplicarIdiomaPendente();
        },
      });
    } catch {
      // Endereco malformado (ex: porta nao numerica) faz `new WebSocket`
      // estourar de forma sincrona. Sem isso o botao que chamou joinRoom
      // ficava travado em "Conectando…" pra sempre.
      showLobbyError(t('erro.enderecoConectarInvalido'));
      onSettled?.();
      return;
    }
    session.sig = connHandle;

    session.mesh = meshModule.createMesh({
      // Devolve se a mensagem saiu: o reinicio de ICE (mesh.js) nao manda
      // oferta por uma sinalizacao morta.
      send: (payload) => {
        if (currentSession !== session || !session.sig.isOpen()) return false;
        session.sig.send(payload);
        return true;
      },
      // O tile pertence a quem PRODUZIU o video, nao a quem o entregou. Numa
      // conexao de repasse (kind composto 'screen@<origem>') quem entrega e
      // o relay, mas o conteudo e da origem -- desenhar sob o id do relay
      // mostraria a tela da origem com o nome e o avatar do relay, e ainda
      // brigaria pelo mesmo tile com o compartilhamento proprio do relay.
      onTrack: (peerId, peerName, stream, kind) => {
        // Orfa incluida (H1): os tiles vivem do P2P direto enquanto a
        // sinalizacao esta caida, e uma stream nova/substituida ainda
        // precisa pintar. mesh.send segue mudo (guardado por
        // currentSession === session), entao nenhum sinal vaza daqui.
        if (!isActiveSession(session)) return;
        const { baseKind, sourceId } = parseKind(kind);
        const ownerId = sourceId || peerId;
        const owner = session.mesh.peers.get(ownerId);
        const displayName = owner?.name || (sourceId ? `#${ownerId}` : peerName);
        const tileId = tileIdFor(ownerId, baseKind);
        tileSource.set(tileId, connKeyOf(peerId, kind));
        const opts = { avatar: owner?.avatar || null, kind: baseKind };
        webrtcDoTile.set(tileId, stream);
        argsDoTile.set(tileId, { displayName, opts });
        // Com sessao nativa ativa neste tile, o video segue o nativo e so o audio vem daqui (P2.6).
        ui.grid.showTile(tileId, displayName, salaNativa.streamParaTile(tileId, stream), opts);
        // Camera tambem tem portao de "assistir": se o usuario ja optou sair
        // desta camera, o tile nasce com o cartao em vez do video, e o
        // view-state que sai daqui avisa quem transmite pra soltar o encoder.
        if (baseKind === 'camera') syncWatchedCamera(ownerId);
        // A stream chegou: se somos relay dela, e a hora de repassar. Este
        // e o gatilho CERTO pro repasse -- antes ele dependia de a
        // mensagem 'tree' ou uma 'offer' chegarem depois da stream, e como
        // a origem agora so re-emite 'tree' quando a topologia muda de
        // verdade, um repasse que perdeu a corrida nao teria segunda
        // chance. flushPendingRelay ignora quem nao e relay e nao repassa
        // duas vezes pro mesmo filho.
        //
        // Numa orfa nao ha repasse a fazer: sem sinalizacao o relayTo nunca
        // negocia. Deixa a sub-arvore como esta -- so a sessao viva repassa.
        const activeSession = session.adoptedInto || session;
        if (!sourceId && currentSession === activeSession) {
          flushPendingRelay(activeSession, baseKind, peerId).catch(() => {});
        }
      },
      onPeerState: (peerId, { removedTile, kind, dir, failed }) => {
        // Orfa incluida (H1): e ESTE callback que tira da tela um peer cujo
        // connectionstatechange disse que morreu de verdade (mesh.js reporta
        // com failed:true apos a carencia de 15s de A2) -- o unico gatilho que
        // derruba peer numa sessao orfa. Sem isto, um peer que some de
        // verdade ficaria congelado na tela pra sempre.
        if (!isActiveSession(session)) return;
        const activeSession = session.adoptedInto || session;
        const { baseKind, sourceId } = parseKind(kind);
        // Uma oferta enviada ainda nao prova nada: o contador de retry so
        // zera quando A outConn deste filho e kind chegou mesmo a connected.
        // Consultar o slot atual tambem impede que uma PC velha zere o ciclo
        // de uma PC nova que a substituiu.
        if (dir === 'out' && !failed && activeSession === currentSession
            && session.mesh.peers.get(peerId)?.outConns[kind]?.connectionState === 'connected') {
          const relayState = sourceId && myRole[baseKind].get(sourceId);
          const isChild = relayState?.filhosIds.some((id) => String(id) === String(peerId));
          if (!sourceId || (relayState?.role === 'relay' && isChild)) {
            relayRetry.connectionState(relayRetryKey(peerId, kind), 'connected');
          }
        }
        if (removedTile) {
          // So apaga se o tile ainda for DESTA conexao: um caminho novo pro
          // mesmo conteudo pode ja te-lo assumido (ver tileSource).
          const tileId = tileIdFor(sourceId || peerId, baseKind);
          if (tileSource.get(tileId) === connKeyOf(peerId, kind)) dropTile(tileId);
          // A stream que entrava por esta conexao morreu (ou foi
          // substituida). Se estavamos RETRANSMITINDO ela, o que sai pros
          // filhos vale tanto quanto ela: derruba os repasses e limpa o
          // registro, pra que a proxima stream desta origem seja repassada
          // de novo em conexoes novas em vez de virar um transceiver extra
          // empilhado numa conexao que ja carrega uma track morta.
          if (!sourceId) dropRelaysOf(session, baseKind, peerId);
        }
        // So a conexao DIRETA origem->relay sinaliza perda de relay. Uma
        // out-conn de repasse que falha e a nossa ponta com um filho, nao
        // com o relay -- e nesse caso nem somos a origem.
        //
        // `session === currentSession`: recoverFromRelayLoss faz
        // `const session = currentSession` e opera na sessao VIVA. Numa orfa
        // (currentSession ja e a sessao NOVA da reconexao), isso rodaria
        // closeOut/offerTo contra a mesh nova pra ids que ela nunca ouviu --
        // offerTo -> ensureOutConn -> addPeer fabricaria peers fantasma e
        // abriria RTCPeerConnection de verdade. So a sessao viva recupera
        // relay; a orfa nao tem sinalizacao pra reeleger nada.
        if (failed && dir === 'out' && !sourceId && activeSession === currentSession
            && originTree[baseKind]?.assignments.get(peerId)?.role === 'relay') {
          recoverFromRelayLoss(baseKind, peerId);
        } else if (failed && dir === 'out' && sourceId && activeSession === currentSession) {
          const state = myRole[baseKind].get(sourceId);
          const childId = state?.filhosIds.find((id) => String(id) === String(peerId));
          if (state?.role !== 'relay' || childId == null) return;
          // A reserva impedia o flush de tentar este filho outra vez. Libera
          // antes de fechar para a tentativa agendada poder criar uma PC
          // nova; o contador por filho/kind e o teto abaixo impedem loop em
          // uma folha realmente fora da rede.
          state.relayed.delete(childId);
          activeSession.mesh.closeOut(peerId, kind);
          const retry = relayRetry.failed(relayRetryKey(peerId, kind), () => {
            const current = myRole[baseKind].get(sourceId);
            const aindaEhFilho = current?.filhosIds.some((id) => String(id) === String(peerId));
            if (currentSession !== activeSession || current?.role !== 'relay' || !aindaEhFilho) return;
            flushPendingRelay(activeSession, baseKind, sourceId)
              .catch((err) => console.error(`[arvore] reoferta de repasse para #${peerId} falhou:`, err));
          });
          if (retry?.action === 'retry') {
            console.warn(`[arvore] repasse ${kind} para #${peerId} caiu; refazendo em ${retry.delayMs}ms (tentativa ${retry.attempts}/3)`);
          } else if (retry?.action === 'give-up') {
            // A arvore pertence a origem: preservar filhosIds aqui deixa um
            // reoffer explicito da folha, peer-resumed ou uma nova epoch
            // recuperar ESTA mesma aresta sem contradizer a topologia.
            console.error(`[arvore] repasse ${kind} para #${peerId} nao voltou depois de ${retry.attempts} tentativas; aguardando reoffer da folha ou nova epoch`);
          }
        } else if (failed && dir === 'out' && !sourceId && activeSession === currentSession) {
          scheduleDirectRetry(activeSession, peerId, kind);
        }
        // Sem sinalizacao (orfa) nunca chega um 'peer-left'. Uma falha de
        // conexao direta (base kind, passada a carencia de 15s de A2) e o
        // unico aviso possivel de que um peer se foi -- mas so conta como
        // "saiu da sala" se NENHUMA outra conexao com ele ainda estiver de
        // pe. Durante a orfa um peer pode ter a tela (out) caindo enquanto a
        // camera (in) segue entregando video; remove-lo ali fecharia a
        // conexao boa e mataria video vivo -- o oposto do que o H1 protege.
        // Com conexao sobrevivente, o `removedTile` acima ja cuida do tile
        // do kind que caiu e o peer fica. Sem o removePeer num peer que
        // sumiu de vez, o cadaver ficaria no painel de membros pra sempre.
        if (failed && !sourceId && session === orphanSession) {
          const peer = session.mesh.peers.get(peerId);
          const stillConnected = peer && [
            ...Object.values(peer.inConns),
            ...Object.values(peer.outConns),
          ].some((pc) => pc && pc.connectionState === 'connected');
          if (!stillConnected) {
            session.mesh.removePeer(peerId);
            // Igual ao 'peer-left': o rabisco dele na tela dos outros vai
            // junto. Sem o bloco do overlay -- uma orfa nao esta negociando
            // repasse, e a janela se corrige no proximo overlay:load normal.
            ui.annotations.forgetAuthor(peerId);
            ui.laser.dropAuthor(peerId);
            ui.reactions.dropAuthor(peerId);
            dropOverlayFxAuthor(peerId);
            dropTile(peerId);
            dropTile(`cam-${peerId}`);
          }
        }
        renderMembersPanel();
      },
    });

    currentSession = session;
  }

  // Confirmacao no lugar (motion #4): o proprio botao vira "Copiado ✓" e
  // volta sozinho. Um toast no canto pede que a pessoa olhe pra outro lugar
  // pra confirmar algo que ela acabou de fazer aqui.
  const COPIED_HOLD_MS = 1400;
  let copiedTimer = null;

  $('btn-copy-address').addEventListener('click', (event) => {
    if (!hostInfo?.address) return;
    navigator.clipboard.writeText(hostInfo.address);

    const btn = event.currentTarget;
    if (copiedTimer) clearTimeout(copiedTimer);
    else btn.dataset.label = btn.getAttribute('aria-label') || t('lobby.copiarEndereco');
    btn.setAttribute('aria-label', t('lobby.enderecoCopiado'));
    btn.title = t('lobby.enderecoCopiado');
    const copyStatus = $('copy-address-status');
    copyStatus.textContent = '';
    setTimeout(() => { copyStatus.textContent = t('lobby.enderecoCopiado'); }, 0);
    btn.classList.add('copied-flash');
    copiedTimer = setTimeout(() => {
      btn.setAttribute('aria-label', btn.dataset.label || t('lobby.copiarEndereco'));
      btn.title = btn.dataset.label || t('lobby.copiarEndereco');
      btn.classList.remove('copied-flash');
      copiedTimer = null;
    }, COPIED_HOLD_MS);
  });

  // Compose do chat: manda 'chat' pela sessao ativa (server ecoa pra sala
  // inteira, inclusive pra nos -- por isso nao damos append local aqui).
  ui.chat.render({
    onSend: (text, attachment) => {
      currentSession?.sig.send({
        type: 'chat',
        text,
        ...(attachment ? { image: attachment.dataUrl, w: attachment.w, h: attachment.h } : {}),
      });
    },
    onPickImage: async (file) => {
      try {
        const att = await prepareChatImage(file);
        if (att) ui.chat.setAttachment(att);
      } catch (err) {
        console.error('[chat] preparo da imagem falhou:', err);
        showToast(t('erro.prepararImagem'));
      }
    },
    // "Pôr na mesa" num link do YouTube ou numa imagem do chat.
    onPut: (what) => {
      if (what?.type === 'youtube') mesaPor?.put('youtube', { kind: 'load', url: what.url });
      else if (what?.type === 'imagem') mesaPor?.put('imagem', { kind: 'set', msgId: what.msgId });
    },
    getEmojiRecents: () => cfg.emojiRecents,
    onEmojiUsed: (char) => {
      cfg = { ...cfg, emojiRecents: emoji.pushRecent(cfg.emojiRecents, char) };
      persist();
    },
  });

  /** Reduz a imagem escolhida ate caber no teto do servidor e devolve o
   * anexo pendente. Desce a escada de chatmedia.ENCODE_LADDER (qualidade
   * antes de resolucao) e desiste com aviso se nem o degrau mais barato
   * couber -- melhor recusar do que mandar algo irreconhecivel. */
  async function prepareChatImage(file) {
    if (!chatmedia.isAcceptedType(file.type)) {
      showToast(t('erro.tipoImagem'));
      return null;
    }
    const limiteKB = Math.round(chatmedia.MAX_IMAGE_CHARS / 1024);

    // GIF nao passa pelo canvas: drawImage captura UM quadro e mataria a
    // animacao. Vai como esta, ou nao vai.
    if (!chatmedia.needsCanvas(file.type)) {
      const dataUrl = await readFileAsDataUrl(file);
      if (!chatmedia.fitsBudget(dataUrl)) {
        showToast(t('erro.gifChatMuitoGrande', { limite: limiteKB }));
        return null;
      }
      const dims = await imageSize(dataUrl);
      return { dataUrl, w: dims.w, h: dims.h, label: `GIF · ${Math.round(chatmedia.dataUrlBytes(dataUrl) / 1024)} KB` };
    }

    const bitmap = await loadImageElement(file);
    for (const degrau of chatmedia.ENCODE_LADDER) {
      const box = chatmedia.fitBox(bitmap.naturalWidth, bitmap.naturalHeight, degrau.maxDim);
      const canvas = document.createElement('canvas');
      canvas.width = box.w;
      canvas.height = box.h;
      canvas.getContext('2d').drawImage(bitmap, 0, 0, box.w, box.h);
      const dataUrl = canvas.toDataURL('image/jpeg', degrau.quality);
      if (chatmedia.fitsBudget(dataUrl)) {
        return { dataUrl, w: box.w, h: box.h, label: `${box.w}×${box.h} · ${Math.round(chatmedia.dataUrlBytes(dataUrl) / 1024)} KB` };
      }
    }
    showToast(t('erro.reduzirImagem', { limite: limiteKB }));
    return null;
  }

  function loadImageElement(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('load failed'));
      };
      img.src = url;
    });
  }

  function imageSize(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve({ w: null, h: null }); // sem dimensao a linha do chat so nao reserva altura
      img.src = dataUrl;
    });
  }

  // Rabisco/escrita saindo daqui pra sala. O ui.js ja aplicou localmente --
  // o servidor nao devolve a op pra quem mandou.
  ui.annotations.render({
    onOp: (surfaceId, op) => {
      if (!surfaceId) return;
      currentSession?.sig.send({ type: 'annotate', surface: surfaceId, ...op });
      // O que EU mando na minha propria tela nao volta pela rede, entao o
      // overlay precisa ouvir daqui tambem. Na pratica isto e so o "apagar
      // tudo" -- a unica op que o dono da tela pode emitir (annotate.js
      // barra o resto) --, mas passa pelo mesmo caminho de qualquer forma,
      // pra nao existirem duas regras sobre o que chega no overlay.
      pushToAnnotOverlay(surfaceId, myId, op);
    },
  });

  // Laser saindo daqui pra sala. Nunca e sobre a MINHA tela (quem e dono
  // nao tem a ferramenta -- ui.js so acende `canDraw` pra tela dos outros),
  // entao nao ha push pro proprio overlay aqui, ao contrario do rabisco.
  ui.laser.render({
    onOp: (surfaceId, op) => {
      if (!surfaceId) return;
      currentSession?.sig.send({ type: 'laser', surface: surfaceId, ...op });
    },
  });

  // Reacao saindo daqui pra sala. Ao contrario do laser, reacao na PROPRIA
  // tela e permitida (nao ha gate de `canDraw`) -- por isso, igual ao
  // rabisco, o push pro overlay acontece tambem aqui, nao so na recepcao.
  ui.reactions.render({
    onOp: (surfaceId, emoji) => {
      if (!surfaceId) return;
      currentSession?.sig.send({ type: 'reaction', surface: surfaceId, emoji });
      pushToFxOverlay('reaction', surfaceId, myId, { emoji });
    },
  });

  // --- Rabisco na tela real -------------------------------------------
  //
  // O overlay so existe pra quem esta compartilhando uma TELA inteira. Com
  // uma janela, o retangulo dela muda quando a pessoa move ou redimensiona,
  // e nao ha como acompanhar isso de forma confiavel -- entao o rabisco
  // fica dentro do app, como sempre foi, e a pessoa e avisada.
  let annotOverlayOn = false;
  // R-10 (auditoria 2026-11-25): o start espera o IPC do main, e um stop no
  // meio dessa espera via `annotOverlayOn` ainda falso e nao fazia nada --
  // a janela abria por cima do monitor sem transmissao. Cada start e cada
  // stop mudam a geracao; o start que volta numa geracao velha nao liga.
  let annotOverlayGen = 0;
  let annotOverlayStartGen = 0;

  /** O main ja sabe qual fonte foi escolhida (ele guardou no `sources:select`),
   * entao nao ha id pra passar daqui -- e melhor assim: uma fonte da verdade
   * sobre o que esta sendo capturado, do lado que decide. */
  async function startAnnotOverlay() {
    annotOverlayOn = false;
    if (!shareAnnotations && !shareReactions) return;
    const gen = ++annotOverlayGen;
    annotOverlayStartGen = gen;
    const r = await window.golive.startAnnotOverlay?.();
    if (gen !== annotOverlayGen) {
      // Parou enquanto o main abria: fecha o que abriu. Se um start mais
      // novo ja saiu, a janela e dele -- fechar aqui apagaria a dele.
      if (r?.ok && annotOverlayStartGen === gen) window.golive.stopAnnotOverlay?.();
      return;
    }
    if (r?.ok) {
      annotOverlayOn = true;
      // A lousa costuma nascer vazia aqui, mas nao sempre: reconectar sem
      // parar de transmitir mantem o que a sala ja tinha rabiscado. Mandar o
      // snapshot e o que faz a janela nova comecar de onde a lousa esta, em
      // vez de de onde ela estaria se ninguem tivesse desenhado ainda.
      const minhaTela = annotate.surfaceKey(myId, 'screen');
      window.golive.sendAnnotOverlayLoad?.({ surface: minhaTela, items: ui.annotations.snapshot(minhaTela) });
      return;
    }
    // M-09: o main recusa o start que outro mais novo ultrapassou. Nao e
    // falha do monitor nem da permissao: quem ficou com a janela e o outro.
    if (r?.reason === 'superseded') return;
    const toast = reactionsPermission.overlayUnavailableToast({
      reason: r?.reason,
      annotations: shareAnnotations,
      reactions: shareReactions,
    });
    if (toast) showToast(toast);
  }

  function stopAnnotOverlay() {
    annotOverlayGen += 1; // cancela um start ainda esperando o main
    if (!annotOverlayOn) return;
    annotOverlayOn = false;
    window.golive.stopAnnotOverlay?.();
  }

  /** Repassa uma op pro overlay, mas SO quando a superficie e a MINHA
   * TELA: a janela desenha na tela desta maquina, e rabisco na tela de
   * outra pessoa nao tem nada que fazer nela.
   *
   * O `kind === 'screen'` e a outra metade da regra, e vale mesmo pra
   * superficie minha: rabisco na minha CAMERA fica dentro do app. Pintar na
   * tela de verdade o que alguem desenhou na imagem da minha webcam nao tem
   * onde aterrissar -- as coordenadas sao do quadro da camera, nao do
   * monitor. */
  function pushToAnnotOverlay(surfaceId, from, op) {
    if (!annotOverlayOn || !shareAnnotations) return;
    const { ownerId, kind } = annotate.parseSurface(surfaceId);
    if (String(ownerId) !== String(myId) || kind !== 'screen') return;
    window.golive.sendAnnotOverlayOp?.({ surface: String(surfaceId), from: String(from), op });
  }

  /** Espelho pequeno de `pushToAnnotOverlay`, pro laser e pra reacao: os dois
   * ficam na MINHA tela, mas laser respeita o rabisco e reacao tem permissao
   * propria. Canal PROPRIO (`overlay:fx`), sem a semantica persistente da
   * lousa. */
  function pushToFxOverlay(kind, surfaceId, from, payload) {
    if (!annotOverlayOn) return;
    if (kind === 'laser' && !shareAnnotations) return;
    if (kind === 'reaction' && !shareReactions) return;
    const { ownerId, kind: surfaceKind } = annotate.parseSurface(surfaceId);
    if (String(ownerId) !== String(myId) || surfaceKind !== 'screen') return;
    window.golive.sendFxOverlay?.({ kind, surface: String(surfaceId), from: String(from), ...payload });
  }

  // Defesa em profundidade: a acao some do HUD, mas uma mensagem atrasada
  // ou forjada ainda nao pode produzir reacao numa tela que a dona fechou.
  function reactionAllowedForSurface(surfaceId) {
    const { ownerId, kind } = annotate.parseSurface(surfaceId);
    const isOwner = String(ownerId) === String(myId);
    const allowed = isOwner
      ? shareReactions
      : currentSession?.mesh?.peers.get(String(ownerId))?.reactions === true;
    return reactionsPermission.canReceiveScreenReaction({ kind, allowed });
  }

  function dropOverlayFxAuthor(peerId) {
    if (!annotOverlayOn) return;
    window.golive.sendFxOverlay?.({ kind: 'drop-author', from: String(peerId) });
  }

  const CONV_PREF = 'golive.sala.conversa';
  let convManual = null;
  // Declarado antes do primeiro setConversation(null) da carga: com a preferencia salva 'pinned', ele zera o
  // contador ja na carga, e um `let` mais abaixo dava ReferenceError de TDZ e abortava o resto da inicializacao
  // (o relayRetry nunca era criado e "Criar sala" quebrava).
  let naoLidas = 0;

  function setConversation(mode, { persist = false } = {}) {
    const app = $('app');
    const next = mode || window.GoLive.roomUi.modoConversa($('room-view').clientWidth, convManual);
    app.dataset.conv = next;
    $('btn-conv-toggle').setAttribute('aria-pressed', String(next !== 'closed'));
    if (next === 'pinned') {
      naoLidas = 0;
      $('chat-unread-dot').classList.add('hidden');
      $('btn-conv-toggle').setAttribute('aria-label', t('pagina.conversa'));
    }
    // Fixada ou fechada: o que estava espiando some junto.
    if (next !== 'peek') $('chat-peek').replaceChildren();
    if (!persist) return;
    convManual = next;
    try {
      localStorage.setItem(CONV_PREF, next);
    } catch (error) {
      console.warn('Não foi possível salvar a preferência da conversa.', error);
    }
  }

  try {
    const saved = localStorage.getItem(CONV_PREF);
    if (['pinned', 'peek', 'closed'].includes(saved)) convManual = saved;
  } catch (error) {
    console.warn('Não foi possível ler a preferência da conversa.', error);
  }
  new ResizeObserver(() => setConversation(null)).observe($('room-view'));
  setConversation(null);

  // Fixada fecha; espiando ou fechada abre fixada (05 §3.6).
  $('btn-conv-toggle').addEventListener('click', () => {
    setConversation($('app').dataset.conv === 'pinned' ? 'closed' : 'pinned', { persist: true });
  });
  $('btn-conv-peek').addEventListener('click', () => {
    setConversation('peek', { persist: true });
    // O clique tem que mostrar algo na hora: as ultimas mensagens, ou um aviso de que as novas vao surgir.
    ui.chat.espiarRecentes();
  });
  document.addEventListener('golive:conv-open', () => setConversation('pinned', { persist: true }));
  $('btn-conv-close').addEventListener('click', () => setConversation('closed', { persist: true }));
  function resetRoomTabs() {
    setConversation(null);
    $('chat-unread-dot').classList.add('hidden');
  }
  document.addEventListener('golive:chat-received', () => {
    if ($('app').dataset.conv === 'pinned') return;
    naoLidas += 1;
    $('chat-unread-dot').textContent = naoLidas > 99 ? '99+' : String(naoLidas);
    $('chat-unread-dot').classList.remove('hidden');
    $('btn-conv-toggle').setAttribute('aria-label', `Conversa, ${naoLidas} ${naoLidas === 1 ? 'mensagem nova' : 'mensagens novas'}`);
  });

  // ---------- Desconectar ----------

  function leaveRoom() {
    // `sig.close()` manda frame de close; limpar antes impede que uma cadeia
    // cancelada reapresente a credencial em outra sala.
    resumeToken = null;
    joinedPin = null;
    roomId = null;
    hostId = null;
    localChatTail = [];
    migrationSecret = null;
    peerAddresses = {};
    roomPort = null;
    roomDropAt = null;
    clearMigrationState();
    // Desconectar e a intencao final do usuario: qualquer retry de
    // reconexao pendente (o "Reconectando… (n/4)") morre aqui, seja qual for
    // a sessao que o agendou. Sem isto o timer dispararia depois, passaria
    // pelo seu unico guard `if (currentSession)` (null apos o teardown) e
    // re-entraria a sala que o usuario acabou de deixar.
    clearTimeout(retryTimer);
    retryTimer = null;

    // H1, descarte da orfa gatilho 2: a sinalizacao caiu, sobrou uma sessao
    // orfa com video no ar e `currentSession` e null -- o botao Desconectar
    // ainda tem de encerrar tudo. teardownSession completo (mesh, PCs,
    // captura, arvore): agora sim e o fim de verdade.
    if (!currentSession && orphanSession) {
      const orphan = orphanSession;
      orphanSession = null;
      renderRoomStatus();
      playSoundEvent('leave');
      const wasHosting = !!hostInfo;
      hostInfo = null;
      orphan.sig?.close();
      if (wasHosting) window.golive.stopHosting?.().catch(() => {});
      ui.stageHeader.clear();
      window.golive.setRoomActive?.(false);
      $('setup-error').textContent = '';
      showLobbyError(''); // saiu de vez -- limpa o aviso de "conexao encerrada"
      renderHostWarning();
      teardownSession(orphan);
      // Sem markCooldown: `activeRoomAddress` ja e null na orfa (o onClose
      // zerou), nao ha endereco pra marcar -- e sair de um estado quebrado
      // nao deve ficar em cooldown.
      renderRoomList();
      aplicarIdiomaPendente();
      return;
    }
    if (!currentSession) return;
    if (cooldownRemaining(activeRoomAddress) > 0) return;
    // Reconexao ja em curso (currentSession e a sessao NOVA, ainda
    // conectando) mas a orfa da queda anterior segue viva: Desconectar
    // encerra as duas.
    if (orphanSession) {
      teardownSession(orphanSession);
      orphanSession = null;
      renderRoomStatus();
    }
    playSoundEvent('leave');
    const session = currentSession;
    const leavingAddress = activeRoomAddress;
    const wasHosting = !!hostInfo;
    currentSession = null;
    activeRoomAddress = null;
    hostInfo = null;
    session.sig?.close();
    // Se a sala era nossa, derruba o servidor embutido e o anuncio UDP junto
    // -- senao ela continua aparecendo em "Ao vivo agora" pros outros mesmo
    // vazia, ate o app fechar.
    if (wasHosting) window.golive.stopHosting?.().catch(() => {});
    ui.stageHeader.clear();
    window.golive.setRoomActive?.(false);
    showLobbyError(''); // pode haver um countdown de reconexao da orfa encerrada acima
    renderHostWarning();
    teardownSession(session);
    markCooldown(leavingAddress);
    renderRoomList();
    aplicarIdiomaPendente();
  }
  $('btn-disconnect').addEventListener('click', () => {
    if (cooldownRemaining(activeRoomAddress) > 0) return;
    leaveRoom();
  });

  function outConnState(mesh, peerId, kind) {
    const pc = mesh.peers.get(String(peerId))?.outConns?.[kind];
    if (!pc) return { exists: false };
    return { exists: true, signalingState: pc.signalingState, connectionState: pc.connectionState };
  }

  // A origem so reoferta direto para 'direct' e 'relay'; uma folha recebe
  // do relay. Sem arvore ativa a malha e direta, igual ao peer-joined.
  // ---------- Tela assistida sem imagem (hotfix 2026-09-12) ----------
  //
  // O defeito relatado: "cliquei pra assistir a tela de alguem e ficou
  // preta ate a pessoa sair e entrar". O detector (stallwatch.js) olha os
  // quadros que o <video> do tile de fato exibiu; se a tela nunca mostrou
  // imagem desde que passou a ser assistida, pede a quem a serve (a origem,
  // ou o relay da arvore) pra refazer SO aquela conexao. Tudo com log
  // [assistir], pra proxima reclamacao chegar com o caminho inteiro.
  const stallWatch = stallwatch.createStallWatch();
  // A visibilidade CRUA manda na pintura; a visibilidade com carencia manda
  // em tudo que custa encode do outro lado -- o view-state e o `watched` do
  // stallwatch logo abaixo. Ver viewhold.js pro porque de serem duas; em
  // resumo, este app roda com o jogo por cima, alternar e o uso NORMAL, e
  // reagir na hora deixava a tela do outro preta pra sempre.
  //
  // Declarado aqui, e nao junto de onVisibilityChanged la embaixo, porque o
  // setInterval de checkStalledTiles e registrado poucas linhas adiante e
  // passaria a ler um `const` ainda na zona morta.
  const visibilityHold = viewhold.createVisibilityHold();
  let visibilityHoldTimer = null;

  /** A janela esta visivel o bastante pra valer a pena receber video. E o
   * que o view-state e o stallwatch perguntam -- nunca `isAppVisible()`. */
  function isAppWatching() {
    return visibilityHold.current();
  }

  /** Um tile aberto numa janela Espiar continua sendo assistido mesmo com a
   * janela principal coberta: o Espiar fica por cima de tudo (ate de video
   * em tela cheia no navegador), e com watching=false quem transmite soltava
   * o encoder -- a imagem congelava no ultimo quadro. Pode haver um Espiar
   * por tile (12/2026). */
  function tileAssistido(tileId) {
    return isAppWatching() || Boolean(ui.grid.isSpied?.(tileId));
  }

  const relayRetry = stallwatch.createRelayRetry();
  const pendingTrees = broadcastguards.createPendingTrees();
  const lastViewStateSent = new Map(); // `${peer}|${kind}` -> ultimo valor logado
  let relayLoadBroadcastTimer = null;
  let lastRelayLoadBroadcastAt = 0;
  const RELAY_LOAD_BROADCAST_GAP_MS = 500;

  // R2: relayLoad muda quando um filho entra ou sai da nossa sub-arvore, e a
  // origem depende desse numero pra nao empilhar filhos demais num relay ja
  // carregado. Esperar o tick do loop de estatisticas (ate 5s parado, ou
  // nenhum tick se este no deixou de ter algo proprio pra medir -- ver
  // syncStatsLoop) deixava a origem com um valor velho por tempo demais.
  // `broadcastRelayLoadNow` manda na hora; `scheduleRelayLoadBroadcast`
  // coalesce rajadas (varios filhos entrando/saindo em sequencia) num unico
  // envio por RELAY_LOAD_BROADCAST_GAP_MS.
  function broadcastRelayLoadNow() {
    clearTimeout(relayLoadBroadcastTimer);
    relayLoadBroadcastTimer = null;
    lastRelayLoadBroadcastAt = Date.now();
    broadcastViewState();
  }

  function scheduleRelayLoadBroadcast() {
    const decorrido = Date.now() - lastRelayLoadBroadcastAt;
    if (decorrido >= RELAY_LOAD_BROADCAST_GAP_MS) {
      broadcastRelayLoadNow();
      return;
    }
    if (relayLoadBroadcastTimer) return; // ja ha um envio agendado pra esta janela
    relayLoadBroadcastTimer = setTimeout(() => {
      relayLoadBroadcastTimer = null;
      broadcastRelayLoadNow();
    }, RELAY_LOAD_BROADCAST_GAP_MS - decorrido);
  }

  const lastReofferAt = new Map(); // `${pedinte}|${kind}` -> ms do ultimo refazer
  const REOFFER_MIN_GAP_MS = 15000;
  // R-01: ultima vez que este relay pediu a propria entrada de volta a
  // origem, por `${origem}|${kind}`. O intervalo e o do vigia: dois filhos
  // reclamando juntos geram um pedido so, e o teto de tentativas da folha
  // limita quantos pedidos um congelamento produz.
  const relayInputReofferAt = new Map();
  const MAX_REOFFER_HISTORY = 128;
  // Uma folha pode alternar camera/tela na mesma pausa da origem. So uma
  // renegociacao por vez evita fechar duas PCs e a fila de uma posicao guarda
  // apenas a intencao mais recente, que e a unica que ainda importa.
  const MAX_REOFFER_IN_FLIGHT_PER_LEAF = 1;
  const MAX_REOFFER_QUEUED_PER_LEAF = 1;
  const reofferByLeaf = new Map();
  // A leitura de getStats e assincrona; guardar a ultima amostra separa a
  // tela realmente muda de uma imagem estatica sem atrasar o loop do vigia.
  const stallTransportByInput = new Map();
  const stallTransportPending = new Set();
  // H10 (analise de 2026-09-23): as ultimas amostras de diagnostico por
  // entrada. Quando o vigia age, a mais antiga da janela contra a atual diz
  // se foi rede, origem, decoder ou pintura -- em vez de so "congelou".
  // 5 amostras de 2 s cobrem os 6 s do vigia com folga.
  const stallDiagByInput = new Map(); // `${peerId}|${kind}` -> [{ at, sample }]
  const STALL_DIAG_HISTORY = 5;
  // Aviso de congelamento mostrado no tile (D5), com o ponto de partida
  // pra saber quando a imagem voltou: tileId -> { text, frames, transport }.
  const stallNotes = new Map();
  // H7: ultima rota logada por conexao, pra so escrever quando MUDA.
  // `${in|out}|${peerId}|${kind}` -> routeKey
  const routeLogged = new Map();
  const MAX_ROUTE_LOGGED = 256;

  /** Loga a rota (par ICE selecionado) de uma conexao quando ela aparece ou
   * muda. Sem IP: so tipo de candidato e rede (radmin, tailscale, lan,
   * internet). E o que responde "o video esta indo pela VPN ou pela
   * internet, e o Radmin esta relayando?" sem ninguem abrir o
   * webrtc-internals. */
  function logRouteChange(dir, peerId, kind, pair) {
    if (!pair) return;
    const key = `${dir}|${peerId}|${kind}`;
    const rk = conndiag.routeKey(pair);
    if (routeLogged.get(key) === rk) return;
    if (!routeLogged.has(key) && routeLogged.size >= MAX_ROUTE_LOGGED) routeLogged.clear();
    routeLogged.set(key, rk);
    const nome = currentSession?.mesh?.peers.get(peerId)?.name || `#${peerId}`;
    const sentido = dir === 'in' ? `${kind} de ${nome}` : `${kind} para ${nome}`;
    // Na entrada a "banda estimada" seria a de SUBIDA de quem assiste (so
    // RTCP passa por ela): so confundiria quem le o log.
    const shown = dir === 'in' ? { ...pair, availableOutgoingBps: null } : pair;
    console.info(`[rota] ${sentido}: ${conndiag.describeRoute(shown)}`);
  }
  // Timer proprio, e nao o loop de estatisticas: aquele so roda pra quem
  // transmite ou repassa (syncStatsLoop), e quem so ASSISTE -- justamente
  // quem ve a tela preta -- nunca passaria por ele. Custa uma leitura de
  // getVideoPlaybackQuality por tela recebida a cada 2 s.
  const STALL_CHECK_MS = 2000;
  setInterval(() => checkStalledTiles(currentSession), STALL_CHECK_MS);

  function relayRetryKey(peerId, kind) {
    return `${peerId}|${kind}`;
  }

  function scheduleDirectRetry(session, peerId, kind) {
    const mesh = session.mesh;
    const peer = mesh.peers.get(peerId);
    const stream = kind === 'camera' ? cameraStream : localStream;
    if (!peer || !stream) return;
    mesh.closeOut(peerId, kind);
    const retry = relayRetry.failed(relayRetryKey(peerId, kind), () => {
      if (currentSession !== session || !session.sig.isOpen() || mesh.peers.get(peerId) !== peer) return;
      if (stream !== (kind === 'camera' ? cameraStream : localStream) || peer.outConns[kind]) return;
      if (!stream.getVideoTracks().some((track) => track.readyState === 'live')) return;
      const assignments = originTree[kind].assignments;
      // A primeira oferta direta pode falhar antes da primeira atribuicao.
      // Com a arvore publicada, so reconecta um destinatario nosso.
      if (cfg.network.tree && assignments.size && !['direct', 'relay'].includes(assignments.get(peerId)?.role)) return;
      offerOwnStreamTo(session, peerId, stream, qualityFor(kind), kind)
        .catch((err) => console.warn(`[retomada] re-oferta de ${kind} para #${peerId} falhou:`, err));
    });
    if (retry?.action === 'give-up') {
      console.warn(`[retomada] saida ${kind} para #${peerId} falhou apos ${retry.attempts} tentativas`);
    }
  }

  function refreshStallTransport(session, peerId, kind) {
    const key = `${peerId}|${kind}`;
    if (stallTransportPending.has(key)) return;
    // Direto na PC, e nao via inStatsFor: aquele so le com a conexao em
    // `connected`, e o diagnostico precisa justamente do caso em que ela
    // saiu disso (rede caindo).
    const pc = session.mesh.peers.get(peerId)?.inConns[kind];
    if (!pc || pc.connectionState === 'closed') return;
    stallTransportPending.add(key);
    pc.getStats().then((report) => {
      if (currentSession !== session || session.mesh.peers.get(peerId)?.inConns[kind] !== pc || !report) return;
      if (pc.connectionState === 'connected') {
        const sample = rxstats.readReceiverReport(report);
        // Os dois sao acumulados por PC; se qualquer um avanca, ainda ha RTP
        // chegando mesmo que a pessoa esteja mostrando uma imagem sem mudanca.
        const observed = [sample.bytesReceived, sample.framesReceived].filter((v) => v != null);
        if (observed.length) stallTransportByInput.set(key, observed.reduce((a, b) => a + b, 0));
      }
      // Audio desta entrada: aqui, e nao no laco de estatisticas, porque este roda para todo mundo que
      // recebe (o outro so para quem transmite ou repassa) e tambem com a PC fora de 'connected'
      // (revisao do Codex, 12/2026).
      const janela = logAudioRecebido(key, pc, peerId, kind, rxstats.readAudioReport(report));
      // O som da tela e o do tile da origem (num repasse, a entrada e do relay): o video nativo dela espera
      // por ele (sincronia, videonativo-sala.js).
      const { baseKind, sourceId } = parseKind(kind);
      if (baseKind === 'screen') salaNativa.audioRecebido(String(sourceId || peerId), janela);
      const diag = conndiag.readStallSample(report, pc.connectionState);
      const history = stallDiagByInput.get(key) || [];
      history.push({ at: performance.now(), sample: diag });
      if (history.length > STALL_DIAG_HISTORY) history.shift();
      stallDiagByInput.set(key, history);
      logRouteChange('in', peerId, kind, diag.pair);
    }).catch(() => {}).finally(() => stallTransportPending.delete(key));
  }

  /** Veredicto do congelamento de uma entrada, com a linha de log pronta.
   * Compara a amostra atual com a mais antiga que ainda cai DENTRO do
   * congelamento (`stalledForMs`): o que chegou antes dele nao diz nada
   * sobre ele. */
  function diagnoseStall(inputKey, stalledForMs, livePcState) {
    const history = stallDiagByInput.get(inputKey) || [];
    const last = history.at(-1) || null;
    const inicio = last ? last.at - stalledForMs : 0;
    const prev = history.slice(0, -1).find((h) => h.at >= inicio) || null;
    // A amostra mais nova pode ter ate 2 s; o estado da PC e o de AGORA (a
    // queda de rede costuma virar 'disconnected' nesse intervalo).
    const cur = last ? { ...last.sample, pcState: livePcState || last.sample.pcState } : null;
    const verdict = conndiag.classifyStall(prev?.sample || null, cur);
    const windowMs = prev && last ? last.at - prev.at : 0;
    return { cause: verdict.cause, line: conndiag.describeStall(verdict, cur, windowMs) };
  }

  function showStallNote(tileId, text, frames, transport) {
    stallNotes.set(tileId, { text, frames, transport });
    ui.grid.setStallNote(tileId, text);
  }

  function clearStallNote(tileId) {
    if (!stallNotes.delete(tileId)) return;
    ui.grid.setStallNote(tileId, null);
  }

  /** O aviso sai quando a imagem voltou (quadro novo exibido, ou RTP voltou
   * a chegar -- imagem estatica nao e pane) ou quando ninguem mais olha. Do
   * contrario e reaplicado: o tile pode ter sido recriado sem ele. */
  function syncStallNote(tileId, { watched, frames, transport }) {
    const note = stallNotes.get(tileId);
    if (!note) return;
    // Tile ou PC recriados (a propria reoferta faz isso) zeram os
    // contadores: o ponto de partida passa a ser o da conexao nova, como no
    // stallwatch.
    if (typeof frames === 'number' && (typeof note.frames !== 'number' || frames < note.frames)) note.frames = frames;
    if (typeof transport === 'number' && (typeof note.transport !== 'number' || transport < note.transport)) note.transport = transport;
    const framesBack = typeof frames === 'number' && typeof note.frames === 'number' && frames > note.frames;
    const transportBack = typeof transport === 'number' && typeof note.transport === 'number' && transport > note.transport;
    if (!watched || framesBack || transportBack) {
      clearStallNote(tileId);
      return;
    }
    ui.grid.setStallNote(tileId, note.text);
  }

  function checkStalledInput(session, { peerId, kind, hasInbound, now }) {
    const { baseKind, sourceId } = parseKind(kind);
    if (!KINDS.includes(baseKind)) return;
    const origem = sourceId || peerId;
    const tileId = baseKind === 'camera' ? `cam-${origem}` : String(origem);
    const originPeer = session.mesh.peers.get(origem);
    const querendo = wantsMedia(baseKind, origem);
    // A decisao pura do vigia separa ausencia legitima de demanda da
    // carencia: nesta ultima o sender ainda esta reservado, mas o relogio
    // pausa para uma piscada nao apagar o progresso acumulado.
    const inViewHold = visibilityHold.pending();
    const demand = stallwatch.stallDemand({
      wanted: querendo,
      watching: tileAssistido(tileId),
      paused: originPeer?.paused,
      live: originPeer?.live,
      inViewHold,
      // Sem a conexao de entrada o audio (que vem pelo WebRTC) tambem sumiu: ai o vigia segue valendo.
      nativo: hasInbound && salaNativa.tileNoNativo(tileId),
    });
    const inputKey = `${peerId}|${kind}`;
    const frames = demand.watched && hasInbound ? ui.grid.framesShown(tileId) : null;
    const r = stallWatch.observe(inputKey, {
      ...demand,
      frames,
      transport: stallTransportByInput.get(inputKey),
      hasInbound,
      now,
    });
    const transport = stallTransportByInput.get(inputKey);
    syncStallNote(tileId, { watched: demand.watched || demand.keepWaiting, frames, transport });
    if (hasInbound) refreshStallTransport(session, peerId, kind);
    if (!r) return;
    const nome = originPeer?.name || `#${origem}`;
    const via = sourceId ? ` via relay #${peerId}` : '';
    if (r.action === 'heal' || r.action === 'give-up') {
      // Diagnostico ANTES do reoffer: a reoferta fecha esta PC e leva junto
      // os contadores que dizem o que aconteceu.
      const pcState = session.mesh.peers.get(peerId)?.inConns[kind]?.connectionState;
      const diag = hasInbound
        ? diagnoseStall(inputKey, r.stalledFor, pcState)
        : { cause: 'desconhecido', line: 'sem conexao de entrada (a arvore diz que devia haver uma)' };
      // Com "rede", a conexao nova precisaria da mesma rede: segura a
      // reoferta e deixa o reinicio de ICE de quem transmite (C5) agir. O
      // vigia devolve a tentativa e refaz a pergunta na proxima olhada.
      const decision = r.action === 'heal'
        ? conndiag.reofferDecision({ cause: diag.cause, frozen: r.reason === 'frozen', pcState, stalledForMs: r.stalledFor })
        : null;
      if (decision?.hold) {
        if (stallWatch.defer(inputKey)) {
          console.warn(`[assistir] diagnostico da tela de ${nome}${via}: ${diag.line}`);
          console.warn(`[assistir] segurando reoferta: rede -- tela de ${nome}${via} parada ha ${Math.round(r.stalledFor / 1000)}s (pc ${pcState}); esperando o reinicio de ICE de quem transmite, refaz so depois de ${conndiag.NETWORK_HOLD_MAX_MS / 1000}s`);
          showStallNote(tileId, conndiag.stallNotice(diag.cause, nome), frames, transport);
        }
        return;
      }
      console.warn(`[assistir] diagnostico da tela de ${nome}${via}: ${diag.line}`);
      if (decision?.reason === 'limite') {
        console.warn(`[assistir] tela de ${nome}${via} sem contato ha ${Math.round(r.stalledFor / 1000)}s, passou do prazo do reinicio de ICE (${conndiag.NETWORK_HOLD_MAX_MS / 1000}s): soltando a reoferta`);
      }
      showStallNote(tileId, conndiag.stallNotice(diag.cause, nome, { gaveUp: r.action === 'give-up' }), frames, transport);
    }
    if (r.action === 'heal') {
      const motivo = r.reason === 'frozen'
        ? 'congelou depois de mostrar imagem'
        : 'segue sem imagem desde que passou a ser assistida';
      console.warn(`[assistir] tela de ${nome}${via} ${motivo} ha ${Math.round(r.stalledFor / 1000)}s com demanda ativa -- pedindo pra refazer a conexao (${kind}), tentativa ${r.attempts}`);
      session.sig.send({ type: 'reoffer', to: peerId, kind });
    } else if (r.action === 'give-up') {
      console.error(`[assistir] tela de ${nome}${via} continua sem imagem depois de ${r.attempts} tentativas`);
    } else if (r.action === 'recovered') {
      clearStallNote(tileId);
      console.info(r.attempts
        ? `[assistir] tela de ${nome}${via} voltou a mostrar imagem depois de ${r.attempts} tentativa(s)`
        : `[assistir] tela de ${nome}${via} voltou a mostrar imagem sem refazer a conexao (reoferta segurada: rede)`);
    }
  }

  function checkStalledTiles(session) {
    if (!session?.mesh || !session.sig?.isOpen()) return;
    const now = performance.now();
    const seen = new Set();
    for (const { peerId, kind } of session.mesh.receivingFrom()) {
      seen.add(`${peerId}|${kind}`);
      checkStalledInput(session, { peerId, kind, hasInbound: true, now });
    }
    // `receivingFrom` so enxerga slots que ainda existem. Depois de uma
    // falha, porem, a arvore continua dizendo de quem deveriamos receber;
    // sem olhar essa expectativa, nao ha tile nem PC para o hotfix antigo
    // medir e a folha fica preta para sempre.
    // A orfa (H1) ainda pinta tiles pelo P2P dela enquanto a sinalizacao
    // volta: as entradas dela tambem contam como caminho vivo.
    const vivas = new Set(seen);
    for (const { peerId, kind } of orphanSession?.mesh?.receivingFrom() || []) vivas.add(connKeyOf(peerId, kind));
    for (const baseKind of KINDS) {
      for (const [origem, state] of myRole[baseKind]) {
        if (state.paiId == null || String(origem) === String(myId)) continue;
        const peerId = String(state.paiId);
        const kind = String(state.paiId) === String(origem)
          ? baseKind
          : relayKindFor(baseKind, origem);
        const key = `${peerId}|${kind}`;
        if (seen.has(key)) continue;
        const tileId = baseKind === 'camera' ? `cam-${origem}` : String(origem);
        // Outro caminho ainda pode estar pintando o mesmo conteudo. So a
        // ausencia dos dois (inConn e tile) e falha que merece reoferta.
        // R-03: o tile so conta se a conexao que o pinta ainda existe; um
        // relay que saiu deixava a fonte apontando para uma PC fechada.
        if (tileSource.has(tileId) && vivas.has(tileSource.get(tileId))) continue;
        checkStalledInput(session, { peerId, kind, hasInbound: false, now });
      }
    }
  }

  /** Pede a quem serve uma entrada que a retomada fechou que a oferte de
   * novo, e repete enquanto ela nao volta (resume.reofferStillNeeded). */
  function requestResumeReoffer(session, req, attempt) {
    const stillNeeded = () => currentSession === session
      && resume.reofferStillNeeded({ peer: session.mesh.peers.get(req.to), kind: req.kind });
    if (!stillNeeded()) return; // voltou por outro caminho, peer saiu ou a sessao mudou
    console.info(`[retomada] entrada ${req.kind} de #${req.to} caiu na retomada; pedindo a oferta de volta (${attempt}/${resume.RESUME_REOFFER_ATTEMPTS})`);
    session.sig.send({ type: 'reoffer', to: req.to, kind: req.kind });
    setTimeout(() => {
      if (attempt < resume.RESUME_REOFFER_ATTEMPTS) requestResumeReoffer(session, req, attempt + 1);
      else if (stillNeeded()) console.error(`[retomada] entrada ${req.kind} de #${req.to} nao voltou depois de ${attempt} pedidos`);
    }, resume.RESUME_REOFFER_RETRY_MS);
  }

  /** Refaz so a conexao de saida `kind` pra `peerId` (fecha e oferta de
   * novo). Kind composto: somos relay daquele filho e repassamos de novo. */
  async function reofferOne(session, peerId, kind) {
    if (currentSession !== session || !session?.sig?.isOpen()) return false;
    peerId = String(peerId);
    const mesh = session.mesh;
    const peer = mesh.peers.get(peerId);
    if (!peer) return false;
    const { baseKind, sourceId } = parseKind(kind);
    if (!KINDS.includes(baseKind)) return false;
    if (!sourceId) {
      if (kind !== baseKind) return false;
      const stream = baseKind === 'camera' ? cameraStream : localStream;
      if (!stream?.getVideoTracks().some((track) => track.readyState === 'live')) return false;
      // O vigia pede reoferta tambem quando a conexao SUMIU. A atribuicao
      // confirma que devemos servir esse peer; uma folha continua no relay.
      // Antes da primeira arvore, so refazemos uma saida que ja existia.
      const assignment = originTree[baseKind].assignments.get(peerId);
      if (cfg.network.tree && (assignment
        ? !['direct', 'relay'].includes(assignment.role)
        : !peer.outConns[kind])) return false;
      if (mesh.isNegotiating(peerId, kind)) return false;
      mesh.closeOut(peerId, kind);
      const offered = await offerOwnStreamTo(session, peerId, stream, qualityFor(baseKind), kind);
      if (!offered || currentSession !== session) return false;
      if (baseKind === 'screen') enforceSharePauseFor(mesh, peerId);
      return true;
    }
    const state = myRole[baseKind].get(sourceId);
    if (state?.role !== 'relay' || !state.filhosIds.map(String).includes(peerId)) return false;
    // R-01: com a entrada parada, refazer so esta perna repassaria a mesma
    // track congelada. Quem conserta e a origem: a entrada nova derruba os
    // repasses (removedTile -> dropRelaysOf) e o onTrack repassa de novo a
    // todos os filhos.
    if (askOriginForRelayInput(session, sourceId, baseKind)) return true;
    // A folha pediu esta reoferta explicitamente: mesmo apos o teto do
    // backoff, ela pode iniciar um ciclo novo. Cancela tambem uma tentativa
    // automatica pendente para nao negociar duas PCs em paralelo.
    relayRetry.restart(relayRetryKey(peerId, kind));
    if (mesh.isNegotiating(peerId, kind)) return false;
    mesh.closeOut(peerId, kind);
    // Reserva antes do await, como flushPendingRelay: sem isso um flush
    // concorrente repassaria de novo pro mesmo filho.
    state.relayed.add(peerId);
    let ok = false;
    try {
      ok = await mesh.relayTo(peerId, sourceId, baseKind, qualityForPeer(peerId, kind));
    } finally {
      if (!ok) state.relayed.delete(peerId);
    }
    return ok;
  }

  /** R-01: uma folha acusou congelamento de `kind@sourceId`. O vigia deste
   * relay so mede a entrada quando ele mesmo olha a tela (quadros exibidos);
   * escondido ou assistindo outra, quem enxerga o problema sao os filhos. Se
   * as amostras da entrada mostram que nada decodifica aqui (ou a entrada
   * nem existe), pede a reoferta a origem. Devolve true quando a entrada e o
   * defeito, mesmo que o pedido ja tenha saido ha pouco: refazer a perna do
   * filho com a mesma track parada nao adiantaria. Sem laco: so um pedido de
   * folha chega aqui, e a folha tem teto de tentativas. */
  function askOriginForRelayInput(session, sourceId, baseKind) {
    const inputKey = `${sourceId}|${baseKind}`;
    const stalled = stallwatch.relayInputStalled({
      hasInbound: Boolean(session.mesh.peers.get(sourceId)?.inConns[baseKind]),
      history: stallDiagByInput.get(inputKey),
      now: performance.now(),
    });
    if (!stalled) return false;
    const agora = Date.now();
    if (agora - (relayInputReofferAt.get(inputKey) || 0) < stallwatch.DEFAULTS.cooldownMs) return true;
    relayInputReofferAt.set(inputKey, agora);
    const nome = session.mesh.peers.get(sourceId)?.name || `#${sourceId}`;
    console.warn(`[arvore] folha acusou ${baseKind} de ${nome} parada e a entrada deste relay esta sem quadros`);
    console.warn(`[arvore] pedindo a ${nome} para refazer a entrada ${baseKind} deste relay`);
    session.sig.send({ type: 'reoffer', to: sourceId, kind: baseKind });
    return true;
  }

  function runLeafReoffer(session, peerId, kind, state) {
    Promise.resolve().then(async () => {
      if (currentSession !== session) return;
      const refeito = await reofferOne(session, peerId, kind);
      console.info(`[assistir] #${peerId} pediu para refazer ${kind}: ${refeito ? 'refeito' : 'nada a refazer'}`);
    }).catch((err) => {
      console.warn('[assistir] reoffer falhou', peerId, kind, err?.name || err);
    }).finally(() => {
      const next = state.queued;
      state.queued = null;
      if (next && currentSession === next.session) {
        runLeafReoffer(next.session, next.peerId, next.kind, state);
      } else if (reofferByLeaf.get(peerId) === state) {
        reofferByLeaf.delete(peerId);
      }
    });
  }

  function queueLeafReoffer(session, peerId, kind) {
    const state = reofferByLeaf.get(peerId);
    if (state) {
      if (MAX_REOFFER_QUEUED_PER_LEAF < 1) return false;
      // A fila tem uma vaga e sobrescreve a anterior: renegociar uma tela
      // antiga depois da intencao mais nova so recriaria trabalho perdido.
      state.queued = { session, peerId, kind };
      return true;
    }
    if (MAX_REOFFER_IN_FLIGHT_PER_LEAF < 1) return false;
    const next = { queued: null };
    reofferByLeaf.set(peerId, next);
    runLeafReoffer(session, peerId, kind, next);
    return true;
  }

  async function reofferForResumedPeer(session, peerId) {
    const mesh = session.mesh;
    const id = String(peerId);
    const directStates = {};
    for (const kind of KINDS) {
      const stream = kind === 'camera' ? cameraStream : localStream;
      const role = originTree[kind].assignments.get(id)?.role || 'direct';
      if (stream && (role === 'direct' || role === 'relay')) directStates[kind] = outConnState(mesh, id, kind);
    }

    const reoffered = [];
    for (const kind of resume.kindsToReoffer({ outConnStates: directStates })) {
      const stream = kind === 'camera' ? cameraStream : localStream;
      if (mesh.isNegotiating(id, kind)) continue;
      mesh.closeOut(id, kind);
      if (await offerOwnStreamTo(session, id, stream, qualityFor(kind), kind)) reoffered.push(kind);
    }

    for (const kind of KINDS) {
      for (const [sourcePeerId, state] of myRole[kind]) {
        if (state.role !== 'relay' || !state.filhosIds.map(String).includes(id)) continue;
        const relayKind = relayKindFor(kind, sourcePeerId);
        if (!resume.kindsToReoffer({ outConnStates: { [relayKind]: outConnState(mesh, id, relayKind) } }).length) continue;
        if (mesh.isNegotiating(id, relayKind)) continue;
        // Reusa relayTo para manter o kind composto e o teto por-filho; sem
        // reservar o filho, o proximo flush criaria outro transceiver.
        mesh.closeOut(id, relayKind);
        state.relayed.add(id);
        let relayed = false;
        try {
          relayed = await mesh.relayTo(id, sourcePeerId, kind, qualityForPeer(id, relayKind));
        } finally {
          if (!relayed) state.relayed.delete(id);
        }
        if (relayed) reoffered.push(kind);
      }
    }
    return [...new Set(reoffered)];
  }

  async function handleSignal(session, msg) {
    if (currentSession !== session) return;
    let mesh = session.mesh;
    const sig = session.sig;
    try {
    switch (msg.type) {
      case 'welcome': {
        // Primeiro de tudo: o historico do chat e as vistas abaixo ja dependem do tipo.
        roomMesa = msg.mesa !== false;
        // O Modo teatro e do palco: uma sala Mesa nunca herda o da sala anterior.
        if (roomMesa) document.getElementById('app').removeAttribute('data-theater');
        const waitingOrphan = session.reconnectWithOrphan ? orphanSession : null;
        const welcomePeers = Array.isArray(msg.peers) ? msg.peers : [];
        const migratedRoom = Boolean(waitingOrphan && session.preserveMigrationOrphan
          && typeof msg.roomId === 'string' && msg.roomId === roomId);
        const plan = resume.planResume({
          resumed: Boolean(waitingOrphan) && msg.resumed === true && String(msg.id) === String(myId),
          welcomePeerIds: welcomePeers.map((p) => p.id),
          meshPeerIds: waitingOrphan ? Array.from(waitingOrphan.mesh.peers.keys()) : [],
        });
        if (!plan.adopt) resetRoomTabs();
        // O servidor entrega um token novo em TODO welcome, inclusive quando
        // recusou a retomada. Ausente nunca conserva o token anterior.
        resumeToken = typeof msg.resumeToken === 'string' && msg.resumeToken ? msg.resumeToken : null;
        if (plan.adopt) {
          // Os callbacks dos PCs antigos continuam pertencendo a orfa; esta
          // marca faz eles reconhecerem a sessao nova que agora a adotou.
          waitingOrphan.adoptedInto = session;
          session.mesh = waitingOrphan.mesh;
          mesh = session.mesh;
          mesh.setSend((payload) => {
            if (currentSession !== session || !session.sig.isOpen()) return false;
            session.sig.send(payload);
            return true;
          });
          orphanSession = null;
          for (const peerId of plan.dropPeers) await handleSignal(session, { type: 'peer-left', id: peerId });
          console.info(`[signaling] sessao retomada (#${msg.id}, ${welcomePeers.length - plan.offerTo.length} peers mantidos, +${plan.offerTo.length} novos, -${plan.dropPeers.length} sairam)`);
        } else if (waitingOrphan) {
          // O sucessor entrega ids novos e nao retoma a sessao anterior.
          // Adotar PCs velhos deixaria roteamento e tiles dos ids antigos em
          // paralelo; desmonta so a malha e preserva a captura para reofertar.
          teardownPeers(waitingOrphan);
          resetTreeState();
          joinedPin = session.joinPin;
          // Ids novos, conexoes novas: a autocura recomeca do zero, igual ao
          // teardownSession -- senao um id reaproveitado herdaria tentativas
          // e o teto de reoferta da sessao morta.
          stallWatch.reset();
          stallTransportByInput.clear();
          stallTransportPending.clear();
          stallDiagByInput.clear();
          stallNotes.clear();
          routeLogged.clear();
          lastReofferAt.clear();
          relayInputReofferAt.clear();
          reofferByLeaf.clear();
          lastViewStateSent.clear();
          orphanSession = null;
          console.info(migratedRoom
            ? '[signaling] sala migrada, renegociando a malha'
            : '[signaling] retomada recusada, renegociando tudo');
          renderMembersPanel();
          if (!migratedRoom) playSoundEvent('join');
        }
        roomId = typeof msg.roomId === 'string' ? msg.roomId : null;
        hostId = typeof msg.hostId === 'string' ? msg.hostId : null;
        // P1: nome real da sala, escolhido por quem a criou -- nao o nosso
        // proprio nome. Servidor de versao antiga (sem o campo) preserva o
        // texto otimista que joinRoom ja escreveu no cabecalho.
        if (typeof msg.roomName === 'string' && msg.roomName) {
          currentRoomName = msg.roomName;
          ui.stageHeader.setName(currentRoomName);
        }
        if (migrationState && roomId === migrationState.roomId) clearMigrationState({ keepBeacon: true });
        // Itens B/C: o que precisamos pra achar o proximo sucessor se ESTA
        // sala cair. A porta sai da URL que de fato conectou.
        migrationSecret = null;
        peerAddresses = {};
        applyMigrationInfo(msg);
        roomPort = portOfRoomUrl(session.url);
        roomDropAt = null;
        myId = msg.id;
        joinedAtMs = Date.now();
        session.welcomed = true;
        window.golive.logSala?.eu?.({ nome: cfg.name || '', id: msg.id });
        envioLogSala.reconectou();
        session.bootstrapExistingShare = migratedRoom && Boolean(localStream);
        // "host" = este PC roda o servidor da sala; "dono" = quem manda
        // agora (muda com a lideranca passada). O id e o de conexao, que
        // muda a cada reconexao -- e ele que casa com o log do servidor.
        console.info(`[signaling] welcome: sou #${msg.id}, host=${hostInfo ? 'sim' : 'nao'}, dono=${msg.owner ? 'sim' : 'nao'}, ${welcomePeers.length} peer(s) na sala`);
        // A cor do pincel sai do id de conexao, entao ela so existe depois
        // do welcome -- e muda numa reconexao, que e o comportamento certo:
        // o resto da sala tambem passa a te ver com a cor nova.
        ui.annotations.setSelf(myId);
        showLobbyError(''); // entrou de verdade -- nada de erro pendente no lobby
        ownerId = msg.owner ? 'me' : (welcomePeers.find((p) => p.owner)?.id ?? null);
        for (const p of welcomePeers) mesh.addPeer(p.id, p.name, p.avatar);
        renderMembersPanel();
        renderRoomStatus();
        // O servidor novo nasce sem estado live. Todo transmissor o anuncia
        // no welcome da migracao para inclusive o ultimo entrar ser visivel.
        if (localStream && sig.isOpen()) {
          sig.send({ type: 'broadcast-state', live: true, paused: sharePaused, annotate: shareAnnotations,
            reactions: shareReactions, bootstrap: session.bootstrapExistingShare,
            limit: myEncodeHealthByKind.get('screen')?.limit ?? null });
        }
        // Historico do chat (ate 50 linhas) + lista de banidos (so pro dono).
        if (!plan.adopt) {
          const chatHistory = (msg.chat || []).map((entry) => (entry.system
            ? entry
            : { ...entry, avatar: mesh.peers.get(entry.from)?.avatar || (entry.from === myId ? cfg.avatar : null) }));
          ui.chat.setHistory(chatHistory);
          chatImagens.setHistory(msg.chat || []);
          localChatTail = chatHistory.slice(-50);
        }
        if (msg.owner) {
          ui.members.renderBanned(msg.banned || [], {
            onUnban: (key) => currentSession?.sig.send({ type: 'moderate', action: 'unban', target: key }),
          });
        }
        // A3: numa reconexao automatica a captura local sobreviveu (o retry
        // do onClose nao chama mais teardownMedia), mas as conexoes P2P foram
        // refeitas do zero. Sem re-ofertar aqui, quem reconectou fica "ao
        // vivo" pra si mesmo e mudo pra sala inteira. Espelha o 'peer-joined',
        // so que pra cada peer do welcome. Numa entrada normal localStream e
        // cameraStream sao nulos e nada disto roda.
        if (localStream) {
          // O id de conexao muda na reconexao, e a superficie da MINHA tela
          // e justamente esse id -- sem re-registrar, a sala inteira passa a
          // desenhar num id que nao existe mais.
          ui.annotations.setSurface('me', { surfaceId: annotate.surfaceKey(myId, 'screen'), allowed: shareAnnotations, canClearAll: true, canDraw: false });
          const offerPeerIds = new Set(plan.adopt ? plan.offerTo : welcomePeers.map((p) => String(p.id)));
          for (const p of welcomePeers) {
            if (!offerPeerIds.has(String(p.id))) continue;
            if (currentSession !== session) return; // sinalizacao morreu no meio do welcome: para de erguer pcs mortas
            try {
              await offerOwnStreamTo(session, p.id, localStream, qualityFor('screen'), 'screen');
            } catch (err) {
              // uma oferta isolada que falha (peer que ja sumiu, glare) nao
              // pode abortar as demais nem o resto do handshake do welcome
              console.error(`[reconexao] re-oferta de tela para ${p.id} falhou:`, err);
            }
          }
          broadcastWatchers('screen');
          recomputeTree('screen');
        }
        if (cameraStream) {
          const offerPeerIds = new Set(plan.adopt ? plan.offerTo : welcomePeers.map((p) => String(p.id)));
          for (const p of welcomePeers) {
            if (!offerPeerIds.has(String(p.id))) continue;
            if (currentSession !== session) return;
            try {
              await mesh.offerTo(p.id, cameraStream, qualityFor('camera'), 'camera');
            } catch (err) {
              console.error(`[reconexao] re-oferta de camera para ${p.id} falhou:`, err);
            }
          }
          // Senders novos nascem em fator 1; o teto da Mesa (se houver) volta.
          for (const p of welcomePeers) if (offerPeerIds.has(String(p.id))) applyCameraEncoding(mesh, String(p.id));
          broadcastWatchers('camera');
          recomputeTree('camera');
        }
        // A orfa parou o loop; ao adota-la a telemetria volta a usar o mesh
        // mantido. PCs que ficaram no meio de SDP/ICE sao fechadas pelo
        // caminho de falha existente, que re-oferta somente as saidas vivas.
        if (plan.adopt) {
          // Entrada fechada aqui so volta se quem a serve ofertar de novo;
          // sem o pedido, a tela sumia ate a pessoa sair e entrar da sala
          // (log de 2026-09-15, 21:46:37). Ver resume.reofferRequests.
          for (const req of resume.reofferRequests(mesh.recoverUnstable())) {
            setTimeout(() => requestResumeReoffer(session, req, 1), req.delayMs);
          }
          renderRoomStatus();
          // As PCs mantidas nao geram oferta nova, e e a oferta que reanuncia o que assistimos: a janela
          // pode ter mudado de visibilidade com a sinalizacao fora (revisao do Codex, 12/2026).
          broadcastViewState();
        }
        // Reconexao automatica: startStatsLoop so e chamado por startShare. Aqui
        // a captura sobreviveu ao retry (Task 5) e os blocos acima re-ofertaram
        // -- estamos transmitindo de novo -- mas o loop de stats foi parado no
        // onClose que orfanou a sessao anterior. Sem religa-lo: myEncodeHealth
        // fica null (todo view-state passa a carregar encodeHealth null e a
        // eleicao de relay da origem degenera pra este no), peer.rtt para de ser
        // escrito (a ordenacao por RTT some), a aba Estatisticas fica vazia e
        // updateEncoderWarning nunca mais dispara. startStatsLoop chama
        // stopStatsLoop antes, entao e seguro chamar mesmo ja parado.
        if (localStream || cameraStream) startStatsLoop();
        // Mesa: o welcome nao traz a mesa, so quantas janelas e quem esta
        // nela. Quem estava na vista Mesa pede o retrato de novo (depois de
        // QUALQUER welcome -- o servidor tira a pessoa da Mesa ao retomar).
        mesaViewers = Array.isArray(msg.mesaViewers) ? msg.mesaViewers.map(String) : [];
        mesaLocks = typeof msg.mesaLocks?.leaderOnly === 'boolean' && typeof msg.mesaLocks?.lockSize === 'boolean'
          ? { leaderOnly: msg.mesaLocks.leaderOnly, lockSize: msg.mesaLocks.lockSize }
          : null;
        renderViewSwitch();
        renderRoomMore();
        // Sala Mesa: a Mesa abre sozinha em QUALQUER welcome (entrada, retomada, migracao) e nao fecha ate
        // sair da sala. Ja aberta, o welcome so pede o retrato de novo.
        if (roomMesa && !mesaView?.isOpen()) setRoomView('mesa');
        else mesaView?.afterWelcome();
        mesaView?.onViewers();
        mesaView?.onLeaderChange();
        break;
      }
      case 'peer-joined': {
        mesh.addPeer(msg.id, msg.name, msg.avatar);
        if (msg.owner) ownerId = msg.id;
        renderMembersPanel();
        mesaView?.onPeersChange();
        playSoundEvent('join');
        // O novo destino entra no plano antes da oferta. Reaplica o custo
        // local aos senders existentes sem esperar stats do recem-chegado.
        reapplyAudienceQuality();
        if (localStream) {
          try {
            await offerOwnStreamTo(session, msg.id, localStream, qualityFor('screen'), 'screen');
          } catch (err) {
            // uma oferta de tela que rejeita (peer que ja saiu, glare) nao pode
            // pular a oferta de camera, o broadcastWatchers nem o recomputeTree
            // -- mesmo racional do try/catch por-peer do welcome (Task 5).
            console.error(`[peer-joined] oferta de tela para ${msg.id} falhou:`, err);
          }
          // O recem-chegado recebeu o welcome antes deste evento e ainda nos
          // enxerga como nao-live. A tree tem de vir depois deste estado.
          if (sig.isOpen()) sig.send({
            type: 'broadcast-state', live: true, paused: sharePaused, annotate: shareAnnotations,
            reactions: shareReactions, bootstrap: session.bootstrapExistingShare,
            limit: myEncodeHealthByKind.get('screen')?.limit ?? null,
          });
          broadcastWatchers('screen'); // novo espectador -- entra "assistindo" por padrao
          recomputeTree('screen');
        }
        if (cameraStream) {
          try {
            cameraScaleApplied.delete(msg.id); // sender novo nasce em fator 1
            await mesh.offerTo(msg.id, cameraStream, qualityFor('camera'), 'camera');
          } catch (err) {
            console.error(`[peer-joined] oferta de camera para ${msg.id} falhou:`, err);
          }
          broadcastWatchers('camera');
          recomputeTree('camera');
        }
        // Mesmo motivo, pra camera: ela nao passa pelo broadcast-state, e
        // sem isto quem entrou depois nunca saberia que pode rabiscar nela.
        if (cameraStream) sendCameraState(session);
        // Quem acabou de entrar nao viu o que ja foi desenhado. Sem este
        // snapshot ele ve a tela limpa enquanto a sala inteira discute uma
        // seta que, pra ele, nao existe (spec, secao 5.5).
        if (localStream && shareAnnotations && sig.isOpen()) {
          sig.send({
            type: 'annotate-sync',
            to: msg.id,
            surface: annotate.surfaceKey(myId, 'screen'),
            items: ui.annotations.snapshot(annotate.surfaceKey(myId, 'screen')),
          });
        }
        break;
      }
      case 'peer-resumed': {
        // Uma autocura pedida antes da queda deixaria a carencia do 'reoffer'
        // valendo, e o pedido que a retomada manda logo depois (entrada que
        // ela fechou) seria descartado sem nova tentativa. O servidor entrega
        // este aviso antes de qualquer frame novo do peer retomado.
        for (const chave of [...lastReofferAt.keys()]) {
          if (chave.startsWith(`${msg.id}|`)) lastReofferAt.delete(chave);
        }
        for (const chave of [...stallTransportByInput.keys()]) {
          if (chave.startsWith(`${msg.id}|`)) stallTransportByInput.delete(chave);
        }
        for (const chave of [...stallTransportPending]) {
          if (chave.startsWith(`${msg.id}|`)) stallTransportPending.delete(chave);
        }
        // Amostras de uma PC que a retomada fechou comparariam contadores
        // de duas conexoes diferentes.
        for (const chave of [...stallDiagByInput.keys()]) {
          if (chave.startsWith(`${msg.id}|`)) stallDiagByInput.delete(chave);
        }
        reofferByLeaf.delete(String(msg.id));
        // A retomada pode receber a tree antes de reaprender que nossa tela
        // continua ao vivo, entao reanuncia antes de qualquer reoferta.
        if (localStream && sig.isOpen()) sig.send({
          type: 'broadcast-state', live: true, paused: sharePaused, annotate: shareAnnotations,
          reactions: shareReactions, bootstrap: session.bootstrapExistingShare,
          limit: myEncodeHealthByKind.get('screen')?.limit ?? null,
        });
        const kinds = await reofferForResumedPeer(session, msg.id);
        console.info(`[signaling] peer #${msg.id} retomou; re-ofertando: ${kinds.length ? kinds.join(',') : 'nada a re-ofertar'}`);
        break;
      }
      case 'peer-left': {
        // Se quem saiu era o dono, zera ownerId -- senao a coroa e o "iAmOwner"
        // ficam presos num id que nao esta mais na sala.
        if (msg.id === ownerId) ownerId = null;
        mesaViewers = mesaViewers.filter((id) => id !== String(msg.id));
        relayRetry.clearPeer(msg.id);
        pendingTrees.forgetOrigin(msg.id);
        // R-03 (auditoria 2026-11-25): removePeer fecha as PCs sem avisar
        // onPeerState (pc.close() nao dispara connectionstatechange). O que
        // passava por quem saiu sai aqui: como origem, os repasses que
        // fazemos da tela dele e a entrada de repasse dele vinda de outro
        // relay; como relay, os tiles que ele entregava -- sem isso o vigia
        // achava que o tile ainda tinha conexao e nunca pedia reoferta.
        for (const kind of KINDS) {
          dropRelaysOf(session, kind, msg.id, { ended: true });
          const viaRelay = relayKindFor(kind, msg.id);
          for (const peerId of mesh.peers.keys()) mesh.closeIn(peerId, viaRelay);
        }
        for (const [tileId, conn] of [...tileSource]) {
          if (conn.startsWith(`${msg.id}|`)) dropTile(tileId);
        }
        mesh.removePeer(msg.id);
        salaNativa.peerSaiu(msg.id);
        for (const k of rxHealthByPeer.keys()) if (k.startsWith(msg.id + ':')) rxHealthByPeer.delete(k);
        for (const k of peerQuality.keys()) if (k.startsWith(msg.id + ':')) peerQuality.delete(k);
        ui.annotations.setSurface(msg.id, { allowed: false });
        ui.annotations.setSurface(`cam-${msg.id}`, { allowed: false });
        // O ponto de laser dele some com ele -- mesma logica do rabisco
        // orfao (forgetAuthor), so que sem nada pra recarregar no overlay: o
        // laser ja tinha prazo de validade proprio, nunca fez parte de
        // snapshot nenhum.
        ui.laser.dropAuthor(msg.id);
        ui.reactions.dropAuthor(msg.id);
        dropOverlayFxAuthor(msg.id);
        // O que ele rabiscou na tela dos OUTROS sai com ele (a tela dele ja
        // some com o tile logo abaixo). Se algum traco apagado estava na
        // MINHA tela real, o overlay tem a copia -- recarrega do snapshot ja
        // podado, pelo caminho overlay:load que ja existe.
        const surfacesLimpas = ui.annotations.forgetAuthor(msg.id);
        if (annotOverlayOn) {
          const minhaTela = annotate.surfaceKey(myId, 'screen');
          if (surfacesLimpas.some((s) => String(s) === minhaTela)) {
            window.golive.sendAnnotOverlayLoad?.({ surface: minhaTela, items: ui.annotations.snapshot(minhaTela) });
          }
        }
        dropTile(msg.id);
        dropTile(`cam-${msg.id}`);
        // Ele levou junto duas coisas: as telas dele (e a audiencia delas) e
        // tudo que ele CONTAVA sobre a tela dos outros, se era relay.
        dropWatchers(msg.id);
        dropWatchers(`cam-${msg.id}`);
        dropReporter(msg.id);
        unwatchScreen(msg.id);
        unwatchedCameras.delete(msg.id); // id reaproveitado nao herda a opcao
        // Ele some das duas pontas: como espectador de qualquer tela, e como
        // tela de qualquer espectador.
        for (const k of lookingByViewer.keys()) {
          const [espectador, origem] = k.split('|');
          if (espectador === msg.id || origem === msg.id) lookingByViewer.delete(k);
        }
        renderMembersPanel();
        playSoundEvent('leave');
        // Quem saiu pode ter sido um espectador -- em qualquer uma das
        // telas que esta maquina serve, propria ou repassada.
        broadcastAllWatchers();
        // A sala encolheu: quem ficou pode voltar pro preset de cima.
        reapplyAudienceQuality();
        for (const kind of KINDS) {
          // Quem saiu nao e mais origem de nada: descarta o papel que ele
          // nos deu, junto com o epoch dele. Sem isto o mapa por-origem so
          // cresce, e um id reaproveitado herdaria um epoch alto.
          myRole[kind].delete(msg.id);
          recentRelayFailures[kind].delete(msg.id);
          if (originTree[kind].assignments.get(msg.id)?.role === 'relay') {
            recoverFromRelayLoss(kind, msg.id);
          } else {
            recomputeTree(kind);
          }
        }
        reapplyAudienceQuality(); // origens removidas tambem sairam do plano
        break;
      }
      case 'offer': {
        // msg.kind pode ser composto ('screen@<origem>') quando quem oferta
        // e um relay -- handleOffer usa a chave como veio, pra nao atropelar
        // o slot do compartilhamento proprio do relay.
        if (!broadcastguards.canAcceptOffer({ kind: msg.kind, from: msg.from, knownKinds: KINDS, rolesByKind: myRole })) {
          console.warn('[rede] oferta de vídeo recusada: origem ou relay não autorizado');
          break;
        }
        // msg.renegotiate (A8): oferta na conexao que ja existe, nao uma
        // conexao nova. Peer em versao antiga nao manda o campo, e ai
        // handleOffer segue recriando, como sempre fez.
        const answerSdp = await mesh.handleOffer(msg.from, msg.sdp, msg.kind, msg.renegotiate === true);
        if (currentSession !== session) return; // sessao caiu enquanto negociava
        sig.send({ type: 'answer', to: msg.from, sdp: answerSdp, kind: msg.kind });
        // Toda PC nova nasce "assistindo" do lado de quem transmite, entao a
        // demanda real sai na hora -- do contrario ele paga um encode que
        // ninguem esta vendo ate o proximo evento de visibilidade ou escolha.
        // R-04 (auditoria 2026-11-25): a conta e a do broadcastViewState
        // (janela, tela escolhida e folhas atras de nos), nao so a janela.
        broadcastViewState();
        // So uma oferta DIRETA da origem destrava um repasse pendente: a
        // stream que vamos repassar e a que acabou de chegar por ela.
        if (!parseKind(msg.kind).sourceId) await flushPendingRelay(session, msg.kind, msg.from);
        break;
      }
      case 'answer': {
        if (!isKnownKind(msg.kind)) break;
        await mesh.handleAnswer(msg.from, msg.sdp, msg.kind);
        if (currentSession !== session) return;
        // Retune por-peer (tela e camera): nao orfana o scaleResolutionDownBy.
        reapplyAudienceQuality();
        break;
      }
      case 'ice': {
        await mesh.handleIce(msg.from, msg.dir, msg.candidate, msg.kind);
        break;
      }
      // Itens B/C: alguem entrou ou saiu -- segredo novo e IPs atualizados.
      case 'migration-info': {
        applyMigrationInfo(msg);
        break;
      }
      // ---- Mesa: quem esta nela e quantas janelas tem (chega a todos) ----
      case 'mesa-viewers': {
        mesaViewers = Array.isArray(msg.peers) ? msg.peers.map(String) : [];
        mesaView?.onViewers();
        break;
      }
      case 'mesa-count': {
        if (typeof msg.leaderOnly === 'boolean' && typeof msg.lockSize === 'boolean') {
          mesaLocks = { leaderOnly: msg.leaderOnly, lockSize: msg.lockSize };
        }
        renderViewSwitch();
        renderRoomMore();
        break;
      }
      // O resto da Mesa so chega a quem esta na vista Mesa (ou e resposta a
      // um pedido dela): a vista cuida.
      case 'mesa':
      case 'mesa-sync':
      case 'mesa-denied':
      case 'mesa-grab':
      case 'mesa-release':
      case 'mesa-drag':
      case 'mesa-ack':
      case 'cursor':
      case 'time': {
        // O "Pôr na mesa" do chat fica com o que e dele (o id da janela que
        // pediu, a recusa do `add`); o resto segue para a vista.
        if (mesaPor?.handle(msg)) break;
        mesaView?.handle(msg);
        break;
      }
      case 'room-migrating': {
        clearTimeout(migrationBeaconTimer);
        migrationBeaconTimer = null;
        // P1: server antigo sem o campo cai no que o welcome anterior ja
        // ensinou (mesmo padrao do ramo de queda abrupta acima).
        if (typeof msg.roomName === 'string' && msg.roomName) currentRoomName = msg.roomName;
        showLobbyError(t('sala.liderSaiuAssumindo', { nome: msg.successorName || t('sala.alguem') }));
        renderRoomStatus();
        // Caminho gracioso: todos recebem isto no mesmo instante, entao a
        // queda e agora e a base do prazo e zero (tempos iguais aos de
        // antes: o sucessor assume ja, o proximo aos 15 s, e assim por diante).
        startMigration({
          roomId: msg.roomId,
          successor: msg.successor,
          successorName: msg.successorName,
          // S-02: o hash vai pra todos; a chave, so pro lider escolhido.
          leaderKeyHash: typeof msg.leaderKeyHash === 'string' ? msg.leaderKeyHash : null,
          leaderKey: typeof msg.leaderKey === 'string' ? msg.leaderKey : null,
          pin: msg.pin ?? null,
          roomName: currentRoomName,
          bans: Array.isArray(msg.bans) ? msg.bans : [],
          chat: Array.isArray(msg.chat) ? msg.chat : [],
          // A mesa da sala (retrato + idFloor): o sucessor a semeia.
          mesa: msg.mesa && typeof msg.mesa === 'object' ? msg.mesa : null,
          mesaEnabled: msg.mesaEnabled !== false,
        }, {
          candidates: migrationCandidates(session),
          announcedSuccessor: typeof msg.successor === 'string' ? msg.successor : null,
          dropAt: performance.now(),
          abrupt: false,
        });
        break;
      }
      // O host encerrou a sala (fechou o app ou clicou em Desconectar). O
      // servidor de sinalizacao morre com o processo dele: nao ha pra onde
      // reconectar nem como entrar mais ninguem. Diferente de uma queda da
      // NOSSA conexao (H1, que preserva o video P2P e tenta reconectar) --
      // aqui a sala acabou. Marca a sessao pra que o onClose faca teardown
      // completo e volte pro lobby, em vez de orfanizar. O onClose tambem
      // reconhece o close limpo (1001 'host-left') caso ele chegue antes
      // desta mensagem ser processada pela fila.
      case 'room-closed': {
        if (migrationState?.roomId === roomId) break;
        resumeToken = null;
        session.roomClosed = true;
        break;
      }
      // A sala recusou a entrada: PIN errado/ausente (B3), banido, ou versao
      // diferente da de quem criou a sala. O servidor fecha o socket logo
      // depois (1008); o onClose le esta marca pra voltar pro lobby com o
      // aviso certo, sem tentar reconectar e sem orfanizar -- nunca chegamos
      // a entrar. `joinDeniedInfo` carrega as duas versoes do caso 'version',
      // que sao o que permite dizer QUEM precisa atualizar.
      case 'join-denied': {
        session.joinDenied = msg.reason || 'pin';
        session.joinDeniedInfo = msg;
        break;
      }
      // Chat: mensagem de texto de um peer OU linha de sistema (entrada/saida,
      // moderacao). O servidor manda pra sala inteira, inclusive quem enviou.
      case 'chat': {
        if (msg.system) {
          // Kick/ban/stop-share ja sao tratados do lado do ALVO via
          // 'moderated' (abaixo) -- esta linha de sistema e so o registro
          // visivel pra sala inteira, sem acao adicional aqui.
          ui.chat.append(msg);
          chatImagens.push(msg);
          localChatTail.push(msg);
          if (localChatTail.length > 50) localChatTail.shift();
          break;
        }
        // msg.from e o id de conexao carimbado pelo SERVIDOR -- compara com o
        // myId de modulo, nao com a chave local fixa 'me'.
        const isMine = msg.from === myId;
        const chatPeer = isMine ? null : mesh.peers.get(msg.from);
        const chatEntry = { ...msg, avatar: isMine ? cfg.avatar : (chatPeer?.avatar || null) };
        ui.chat.append(chatEntry, { received: !isMine });
        chatImagens.push(msg);
        localChatTail.push(chatEntry);
        if (localChatTail.length > 50) localChatTail.shift();
        playSoundEvent('chat', { isMine });
        break;
      }
      // Chegou uma acao de moderacao contra NOS (o dono da sala agiu).
      case 'moderated': {
        if (msg.action === 'stop-share') {
          if (localStream) stopShare(); // reusa o caminho que ja para de compartilhar
          playSoundEvent('moderated', { action: msg.action });
          showToast(t('sala.parouTransmissao', { nome: msg.by }));
        } else {
          resumeToken = null;
          playSoundEvent('moderated', { action: msg.action });
          // 'kick'/'ban': o servidor fecha o socket em seguida (1008) -- o
          // onClose padrao (room-closed) cuida de voltar pro lobby.
          showToast(t(msg.action === 'ban' ? 'sala.baniuVoce' : 'sala.expulsouVoce', { nome: msg.by }));
        }
        break;
      }
      // Rabisco/escrita de alguem numa tela. `msg.from` e carimbado pelo
      // servidor: e dele que sai a cor do pincel, entao nao da pra desenhar
      // com a cor de outra pessoa.
      case 'annotate': {
        // Rabisco em janela da Mesa (contrato, secao 10, "Quadro"):
        // superficie 'mesa:<id>', tratada inteiramente pela vista (ela nao
        // tem tela real pra empurrar pro overlay, nem lousa no annotStore
        // global de tela/camera).
        if (mesaView?.handleAnnotate(msg)) break;
        ui.annotations.applyOp(msg.surface, msg.from, msg);
        pushToAnnotOverlay(msg.surface, msg.from, msg);
        break;
      }
      // Ponteiro laser: mesma superficie e mesma permissao do rabisco (ver
      // spec de 2026-09-12, secao 2) -- ui.js ja confere isso antes de
      // desenhar (o tile so aceita se estiver registrado com ESTA
      // superficie). Nada de sync: o ponto morre sozinho por idade.
      case 'laser': {
        ui.laser.apply(msg.surface, msg.from, msg);
        pushToFxOverlay('laser', msg.surface, msg.from, { x: msg.x, y: msg.y });
        break;
      }
      // Reacao rapida: livre no tile (nenhuma permissao), so pede permissao
      // pra aparecer na tela REAL de quem transmite (mesma checagem de
      // `pushToFxOverlay`, mesma logica de `pushToAnnotOverlay`).
      // Log da sala: lote de outro membro, para o arquivo da sala deste PC.
      case 'log': {
        window.golive.logSala?.gravar?.({
          de: msg.from, nome: msg.nome, sessao: msg.sessao, seq: msg.seq, linhas: msg.linhas, perdidas: msg.perdidas,
        });
        break;
      }
      case 'reaction': {
        if (!reactionAllowedForSurface(msg.surface)) break;
        ui.reactions.apply(msg.surface, msg.from, msg.emoji);
        pushToFxOverlay('reaction', msg.surface, msg.from, { emoji: msg.emoji });
        break;
      }
      // Snapshot da lousa pra quem entrou no meio. So o DONO da tela manda
      // (`from === surface`): sem esta checagem, qualquer um podia
      // reescrever a lousa inteira de qualquer tela com um sync forjado.
      case 'annotate-sync': {
        // Janela da Mesa: ver o comentario do caso 'annotate' acima.
        if (mesaView?.handleAnnotateSync(msg)) break;
        // O dono sai da chave COMPOSTA ('7:screen'), nao da chave inteira --
        // senao um sync legitimo seria descartado. parseSurface aceita
        // tambem a chave sem kind, que e o que um cliente antigo manda.
        if (String(msg.from) !== String(annotate.parseSurface(msg.surface).ownerId)) break;
        ui.annotations.load(msg.surface, msg.items);
        break;
      }
      // A lideranca da sala mudou (alguem passou, ou o lider saiu e ela
      // voltou pro dono original). `id` nulo = sala sem dono.
      case 'owner-changed': {
        ownerId = msg.id == null ? null : (msg.id === myId ? 'me' : msg.id);
        const souEu = ownerId === 'me';
        if (!souEu) ui.members.renderBanned([], {}); // a lista de banidos e ferramenta de dono
        if (msg.id != null) {
          showToast(t(souEu ? 'sala.voceELiderAgora' : 'sala.eLiderAgora', { nome: msg.name }));
        }
        renderMembersPanel();
        mesaView?.onLeaderChange();
        renderRoomMore();
        break;
      }
      // Lista de banidos atualizada (so o dono recebe).
      case 'banned-list': {
        ui.members.renderBanned(msg.list, {
          onUnban: (key) => currentSession?.sig.send({ type: 'moderate', action: 'unban', target: key }),
        });
        break;
      }
      // Camera de outro peer: ligada/desligada e se a sala pode rabiscar
      // nela. Separado do broadcast-state porque camera e tela sao
      // independentes -- ver sendCameraState.
      case 'camera-state': {
        const peer = mesh.peers.get(msg.id);
        if (peer) peer.cameraOn = msg.on === true;
        if (peer) peer.cameraAnnotate = msg.on && msg.annotate === true;
        ui.annotations.setSurface(`cam-${msg.id}`, {
          surfaceId: annotate.surfaceKey(msg.id, 'camera'),
          allowed: Boolean(peer?.cameraAnnotate),
          canClearAll: false, // a camera e da outra pessoa
          canDraw: true,
        });
        // R-02 (auditoria 2026-11-25): desligar a camera renegocia na MESMA
        // PC (removeTrack, A8), e por esse caminho o mesh nao avisa tile
        // removido. Sem isto o tile ficava preto ou congelado ate a pessoa
        // sair. Religar a camera manda oferta nova, e o onTrack recria o tile.
        if (msg.on !== true && msg.id != null) {
          dropTile(`cam-${msg.id}`);
          dropWatchers(`cam-${msg.id}`);
        }
        break;
      }
      case 'broadcast-state': {
        const peer = mesh.peers.get(msg.id);
        const wasLive = peer?.live;
        const bootstrap = msg.bootstrap === true;
        if (peer) peer.live = msg.live;
        if (peer) peer.paused = Boolean(msg.paused);
        // Quem transmite decide o que a sala pode fazer na tela dele. Peer
        // em versao antiga nao manda os campos -> falso.
        if (peer) peer.annotate = msg.live && msg.annotate === true;
        if (peer) peer.reactions = msg.live && msg.reactions === true;
        // P4: a limitacao de encode que a ORIGEM anunciou sobre a propria
        // tela -- alimenta o culpado do chip de saude de quem assiste (ver
        // updateViewerHealth). Zera quando a tela sai do ar: um `limit`
        // velho nao pode sobreviver a transmissao que o gerou.
        if (peer) peer.limit = msg.live ? normalizeLimit(msg.limit) : null;
        const pendingTree = msg.live === true
          ? pendingTrees.takeWhenLive({ origin: msg.id, kind: 'screen', live: peer?.live === true, latestEpoch: roleFor('screen', msg.id).epoch })
          : null;
        ui.annotations.setSurface(msg.id, {
          surfaceId: annotate.surfaceKey(msg.id, 'screen'),
          allowed: Boolean(peer?.annotate),
          canClearAll: false, // a tela e do outro; apagar tudo e so de quem e dono dela
          canDraw: true, // ... e desenhar e justamente o que so quem assiste faz
        });
        ui.reactions.setSurface(msg.id, { allowed: Boolean(peer?.reactions) });
        if (!msg.live) {
          // Encerramento definitivo invalida tambem filhos ainda planejados.
          // Uma queda de entrada so fecha senders e preserva esse plano.
          dropRelaysOf(session, 'screen', msg.id, { ended: true });
          reapplyAudienceQuality();
          // So soa na transicao live -> parou (wasLive), nunca num
          // broadcast-state repetido nem no estado inicial de quem entra. O
          // alvo de uma acao de moderacao nao tem entrada propria em
          // mesh.peers, entao nao ha risco de dobrar com o playStoppedSound.
          playSoundEvent('broadcast-state', { live: false, wasLive, bootstrap });
          // Tile some por inteiro -- nao ha o que pausar num tile ausente.
          ui.grid.removeTile(msg.id);
          dropWatchers(msg.id);
          unwatchScreen(msg.id);
        } else {
          playSoundEvent('broadcast-state', { live: true, wasLive, bootstrap });
          if (!wasLive) maybeNotifyLive(peer, msg.id, { bootstrap });
          ui.grid.setPaused(msg.id, peer.paused, {
            title: t('sala.transmissaoPausadaTitulo'),
            subtitle: t('sala.pausouTela', { nome: peer.name || t('sala.alguem') }),
          });
        }
        // A sala mudou de "quantas telas ha pra escolher": pode ser a
        // primeira (que vira a escolhida sozinha), ou a que estava sendo
        // assistida saindo do ar.
        syncWatchedScreens();
        renderMembersPanel();
        // Reentra pelo caminho normal da tree: preserva as validacoes e o
        // flush do relay sem duplicar a maquina de estados.
        if (pendingTree) await handleSignal(session, pendingTree);
        break;
      }
      // Um espectador avisando que parou (ou voltou) de assistir. Suspender
      // o encode dele libera um encoder inteiro no PC de quem transmite.
      // Ver a spec de 2026-08-23, F1.3.
      case 'view-state': {
        if (!isKnownKind(msg.kind)) break;
        // H2: guarda a saude de encode que o peer anexou (ausente ==> null,
        // o caso neutro de tree.js). A eleicao de relay le o slot unico
        // peer.encodeHealth, que so vale para a ENTRADA DIRETA de tela ('screen'):
        // a saude de encode so mede tela (a camera repassada tambem e recodificada,
        // mas fica fora desse resumo) e 'screen@origem' e a saude do peer como
        // relay de OUTRA origem. Se qualquer kind gravasse ali, a ordem dos
        // view-states decidiria a eleicao. A escada por peer usa encodeHealthByKind.
        // Limite conhecido: sem view-state de tela (tela parada, camera ligada) o
        // slot fica com o ultimo valor de tela ate a proxima mensagem 'screen'.
        const vsPeer = mesh.peers.get(msg.from);
        // O que ele quer fica guardado ANTES de qualquer recalculo que esta mensagem dispare (relayLoad
        // abaixo): a eleicao (tree.suspendedForElection) e as religacoes pelo nativo (demandaDaTela)
        // precisam separar "nao quer" de "suspenso pelo nativo ou pela pausa".
        if (vsPeer) (vsPeer.querVideo ||= {})[msg.kind] = Boolean(msg.watching);
        if (vsPeer) {
          const vsHealth = normalizeEncodeHealth(msg.encodeHealth);
          if (msg.kind === 'screen') vsPeer.encodeHealth = vsHealth;
          (vsPeer.encodeHealthByKind ||= {})[msg.kind] = vsHealth;
          // Campo novo e opcional: cliente antigo e dado invalido valem carga
          // zero, o caso neutro da eleicao de relay.
          //
          // Guardamos so a carga ALHEIA: o que o peer repassa pra OUTRAS
          // origens. O numero anunciado inclui os filhos que NOS demos a ele;
          // contado inteiro, o nosso proprio relay ia pro fim da fila no
          // recalculo seguinte, a arvore trocava de relay, o novo anunciava
          // carga, e ela trocava de novo a cada janela de histerese. Com dois
          // relays por origem isso batia nos dois ao mesmo tempo.
          const relayLoadAntes = vsPeer.relayLoad;
          const anunciada = Number.isInteger(msg.relayLoad) && msg.relayLoad >= 0 && msg.relayLoad <= 16
            ? msg.relayLoad
            : 0;
          vsPeer.relayLoad = Math.max(0, anunciada - filhosQueDemosA(msg.from));
          // R2: a carga deste peer mudou -- se somos origem de algo, o
          // recalculo pode escolher outro relay. recomputeTree ja tem sua
          // propria historese (REELECTION_HYSTERESIS_MS); so disparamos o
          // mecanismo existente, sem inventar um debounce novo aqui.
          if (vsPeer.relayLoad !== relayLoadAntes) {
            for (const k of KINDS) recomputeTree(k);
          }
        }
        // Slot por kind completo: cada origem conserva saude e largura.
        if (vsPeer) {
          // Mesa: largura da janela desta tela na vista dele. So reaplica o
          // encode quando o teto MUDA de preset (andar pela mesa nao pode
          // reconfigurar o encoder a cada passo).
          const vsBaseKind = parseKind(msg.kind).baseKind;
          if (vsBaseKind === 'screen') {
            const antes = qualityForPeer(msg.from, msg.kind).preset;
            (vsPeer.viewWidth ||= {})[msg.kind] = peerquality.normViewWidth(msg.maxWidth);
            if (qualityForPeer(msg.from, msg.kind).preset !== antes) reapplyAudienceQuality();
          } else if (msg.kind === 'camera') {
            // A minha camera, direto para ele (repasse de camera fica com o
            // encode que o relayTo escolheu): so mexe no sender dele, e so
            // quando o fator de escala muda.
            (vsPeer.viewWidth ||= {}).camera = peerquality.normViewWidth(msg.maxWidth);
            if (cameraStream && cameraEncodingForPeer(msg.from).scaleDownBy !== (cameraScaleApplied.get(msg.from) ?? 1)) {
              applyCameraEncoding(mesh, msg.from);
            }
          }
          const rh = normalizeReceiveHealth(msg.receiveHealth);
          (vsPeer.receiveHealth ||= {})[msg.kind] =
            rh ? { ...rh, atMs: Date.now(), pc: vsPeer.outConns?.[msg.kind] } : null;
        }
        const track = trackForKind(msg.kind);
        // Pausa manual manda mais que a demanda do espectador: enquanto
        // pausado, 'watching: true' nao pode religar o encode da tela.
        // So a NOSSA tela (kind 'screen' exato) -- nao os kinds compostos
        // 'screen@<origem>' que retransmitimos pra outro: pausar a propria
        // transmissao nao pode congelar o que a gente so repassa.
        // O nativo ja leva o video (0.30.1), salvo para os filhos sem nativo de um relay (telaLiberadaPara).
        const wanted = msg.kind === 'screen' ? demandaDaTela(session, msg.from) : Boolean(msg.watching);
        // A lista de "quem esta assistindo" e da ORIGEM daquela tela -- mas
        // quem serve o espectador que acabou de mudar pode ser um RELAY, e
        // ai a contagem certa e a dele. Anunciar so no kind cru (o que se
        // fazia aqui) escondia toda folha da arvore.
        const { baseKind: vsBase, sourceId: vsOrigem } = parseKind(msg.kind);
        const vsOrigemId = vsOrigem || myId;
        if (KINDS.includes(vsBase)) {
          // `looking` e ausente em cliente antigo: ai vale o `watching`, que
          // era o unico sinal que existia e queria dizer as duas coisas.
          const olhando = msg.looking === undefined ? Boolean(msg.watching) : msg.looking === true;
          const chave = lookingKey(msg.from, vsOrigemId, vsBase);
          // Fora do `if (setPeerDemand)` de proposito: um relay que larga a
          // tela mas continua repassando pros filhos NAO muda a demanda de
          // encode -- e e exatamente esse o caso em que a lista muda.
          if (lookingByViewer.get(chave) !== olhando) {
            lookingByViewer.set(chave, olhando);
            broadcastWatchers(vsBase, vsOrigemId);
          }
        }
        if (mesh.setPeerDemand(msg.from, msg.kind, wanted, track)) {
          reapplyAudienceQuality(); // intencao sincrona, inclusive sem stats
          // O describeOut so conta a verdade DEPOIS que a troca chegou nos
          // senders -- ver demandApplied em mesh.js.
          await mesh.demandApplied(msg.from, msg.kind);
          if (currentSession !== session) return; // sessao caiu enquanto aplicava
          reapplyAudienceQuality(); // sender retomado ja tem track para setParameters
          console.info(`[assistir] demanda de #${msg.from} kind=${msg.kind}: ${wanted ? 'religado' : 'suspenso'} (${mesh.describeOut(msg.from, msg.kind)})`);
          renderMembersPanel();
          if (KINDS.includes(vsBase)) broadcastWatchers(vsBase, vsOrigemId);
          broadcastViewState(); // se formos relay, isto pode mudar o que reportamos rio acima
        }
        break;
      }
      // Um espectador cuja tela assistida nunca mostrou quadro pede pra
      // refazer SO aquela conexao -- o "sair e entrar" automatico e
      // localizado (hotfix 2026-09-12, ver stallwatch.js).
      // Video nativo (P2.6): oferta, resposta e fim de uma sessao UDP (spec do protocolo, 9.3).
      case 'nativo-oferta':
      case 'nativo-resposta':
      case 'nativo-fim':
        salaNativa.aoMensagem(msg).catch((err) => console.warn('[nativo] mensagem falhou:', err));
        break;
      case 'reoffer': {
        if (!isKnownReofferKind(session, msg.kind)) break;
        const chave = `${msg.from}|${msg.kind}`;
        const agora = Date.now();
        if (agora - (lastReofferAt.get(chave) || 0) < REOFFER_MIN_GAP_MS) break;
        if (!lastReofferAt.has(chave) && lastReofferAt.size >= MAX_REOFFER_HISTORY) {
          lastReofferAt.delete(lastReofferAt.keys().next().value);
        }
        lastReofferAt.set(chave, agora);
        queueLeafReoffer(session, String(msg.from), msg.kind);
        break;
      }
      // Recebido de QUALQUER peer da sala que esteja servindo video (nao so
      // de quem transmite: um relay tambem conta os filhos dele). `origin`
      // diz de quem e a TELA; `from`, carimbado pelo servidor, diz quem esta
      // contando -- e a lista final e a uniao dos dois. Cliente antigo nao
      // manda `origin`, e ai ele so pode estar falando da propria tela.
      //
      // Inclusive sobre a NOSSA tela: um relay contando os filhos dele cai
      // no tile 'me'/'cam-me', que ate agora so era escrito localmente.
      case 'watchers': {
        const origin = msg.origin == null ? msg.from : String(msg.origin);
        applyWatchers(tileIdFor(origin, msg.kind === 'camera' ? 'camera' : 'screen'), msg.from, msg.watchers);
        break;
      }
      // Atribuicao de papel na arvore de retransmissao (F2), mandada pela
      // origem daquele kind. epoch descarta atribuicao velha (mensagens
      // cruzando) -- mesmo padrao do currentSession !== session usado no
      // resto deste arquivo. Ver a spec de 2026-08-23, secao F2.
      case 'tree': {
        const kind = msg.kind;
        if (kind !== 'screen' && kind !== 'camera') break;
        // `msg.from` e carimbado pelo servidor (signaling-core.js) e nao da
        // pra forjar; `msg.origem` vem do cliente e deveria ser identico.
        // Usar o carimbado como CHAVE do estado impede que uma origem
        // (mesmo por engano) mexa no papel que outra nos deu.
        const origem = msg.from;
        if (origem == null) break;
        if (!broadcastguards.canAcceptTree({ kind, peer: mesh.peers.get(origem) })) {
          // Defesa em profundidade do R6: a origem deveria reanunciar
          // 'broadcast-state' antes desta 'tree', mas se a ordem de rede
          // ainda assim inverter, guardamos a atribuicao mais recente e a
          // reaplicamos quando o live daquela origem chegar (ver
          // broadcastguards.createPendingTrees e o case 'broadcast-state').
          pendingTrees.remember(msg);
          console.warn('[arvore] tree recusada: origem não está ao vivo', origem);
          break;
        }
        // R-07: epoch inteiro, pai conhecido e filhos que estao na sala.
        const tree = broadcastguards.sanitizeTree({
          msg, origem, myId, isKnownPeer: (id) => mesh.peers.has(id),
        });
        if (!tree) {
          console.warn('[arvore] tree recusada: epoch ou pai invalido', origem);
          break;
        }
        const state = roleFor(kind, origem);
        // epoch e por-origem: cada origem tem seu proprio contador, entao a
        // comparacao so faz sentido contra o ultimo visto DAQUELA origem.
        if (tree.epoch < state.epoch) break;
        const changedEpoch = tree.epoch > state.epoch;
        const filhosIds = tree.filhosIds;
        // R2: carga ANTES da mutacao, pra comparar com o total depois que
        // este 'tree' for aplicado (relayLoad soma todos os kinds e origens).
        const relayLoadBefore = relayLoad();
        // `relayed` NAO e zerado aqui. Ele registra pra quais filhos ja
        // existe uma conexao de repasse viva, e um 'tree' novo nao mata
        // essas conexoes -- zerar fazia o flush abaixo chamar relayTo de
        // novo pros MESMOS filhos, e cada chamada empilha um transceiver
        // (um encoder) a mais na conexao que ja existe. Sai do conjunto
        // quem realmente perdeu a conexao: os filhos removidos logo abaixo,
        // e todos eles quando a stream da origem se vai (ver onPeerState).
        //
        // Filhos que saem da nossa lista precisam ter o repasse FECHADO --
        // seja porque a arvore mudou, seja porque ela foi dissolvida (o
        // interruptor desligado manda todo mundo pra 'direct'). Sem isto o
        // relay segue pagando um encoder por um filho que a origem ja
        // reassumiu, e o filho recebe o mesmo video por dois caminhos
        // brigando pelo mesmo tile.
        const oldChildren = state.filhosIds;
        const dropped = oldChildren.filter((id) => !filhosIds.includes(id));
        for (const childId of dropped) {
          mesh.closeOut(childId, relayKindFor(kind, origem));
          state.relayed.delete(childId);
          relayRetry.cancel(relayRetryKey(childId, relayKindFor(kind, origem)));
        }
        // A sub-arvore mudou de tamanho: a contagem que anunciamos daquela
        // tela mudou junto.
        if (dropped.length) broadcastWatchers(kind, origem);

        state.epoch = tree.epoch;
        state.paiId = tree.paiId;
        state.filhosIds = filhosIds;
        // Uma topologia nova pode recolocar um filho que antes esgotou as
        // tentativas. O novo epoch e a autorizacao para tentar de novo; uma
        // duplicata do mesmo epoch nao reabre o loop que acabamos de cortar.
        if (changedEpoch) {
          for (const childId of new Set([...oldChildren, ...filhosIds])) {
            relayRetry.reset(relayRetryKey(childId, relayKindFor(kind, origem)));
          }
        }
        state.role = filhosIds.length
          ? 'relay'
          : tree.paiId === origem ? 'direct' : 'folha';

        // Virar (ou deixar de ser) relay muda se ha algo nosso codificando
        // -- o loop de estatisticas e quem mede isso.
        syncStatsLoop();
        reapplyAudienceQuality(); // novo plano de repasse antes do primeiro sender

        // R2: a origem que nos usa como relay precisa saber da nova carga
        // sem esperar o tick de ate 5s (ou nenhum tick, se syncStatsLoop
        // acabou de desligar o loop porque este 'tree' nos tirou de
        // relay e nao sobrou nada proprio pra medir). Perder o ultimo filho
        // (carga cai a zero) sai na hora; qualquer outra mudanca de carga
        // fica coalescida em RELAY_LOAD_BROADCAST_GAP_MS pra nao virar
        // tempestade quando varios filhos entram/saem em sequencia.
        const relayLoadAfter = relayLoad();
        if (relayLoadAfter !== relayLoadBefore) {
          if (relayLoadAfter === 0) broadcastRelayLoadNow();
          else scheduleRelayLoadBroadcast();
        }

        if (state.role === 'relay') await flushPendingRelay(session, kind, origem);
        break;
      }
    }
    } catch (err) {
      // Qualquer await acima pode rejeitar (setRemoteDescription com SDP
      // inesperado, createAnswer numa conexao ja fechada, etc). Sem este
      // catch a rejeicao virava unhandledrejection sem contexto nenhum de
      // qual mensagem causou -- so o texto solto do erro no log. Ver a
      // auditoria de 2026-08-27, item A6.
      // `err` interpolado direto vira "[object DOMException]" no
      // console-message do Electron, e o log de 2026-09-05 tem exatamente
      // isso: duas falhas de negociacao sem nome nem mensagem, ou seja, sem
      // como saber QUAL erro foi. name + message de proposito, nos dois:
      // `name` diz a classe (InvalidStateError, OperationError) e `message`
      // diz o estado em que a pc estava.
      const causa = err instanceof Error || err?.name
        ? `${err.name || 'Erro'}: ${err.message || '(sem mensagem)'}`
        : String(err);
      console.error(`[signaling] falha processando '${msg.type}' de #${msg.from ?? '?'} (kind=${msg.kind ?? '-'}): ${causa}`);
    }
  }

  // ---------- Audio por processo (WASAPI Process Loopback) ----------
  //
  // Alternativa ao loopback de sistema padrao do Electron: em vez de pegar
  // TODO o audio da maquina, o addon nativo (src/main.js + native/) captura
  // (ou exclui) o audio de um processo especifico. So existe de verdade no
  // Windows com ativacao aceita (documentada a partir do build 20348; nao ha
  // bloqueio por build, o app tenta e avisa). Uma recusa nunca amplia
  // a captura de uma janela para o sistema inteiro.
  //
  // O audio chega como PCM float32 cru, nao como uma MediaStreamTrack pronta --
  // pcm-injector-worklet.js e a ponte que injeta essas amostras num
  // AudioWorkletNode de verdade, que da pra conectar num grafo do Web Audio (e
  // dali, misturar e virar uma track). Pelo servico de audio (dez/2026,
  // src/main/audioservico.js) o PCM vem por uma MessagePort direto a worklet,
  // sem passar por esta thread; pelo caminho antigo, via IPC (main -> renderer).

  let pcmAudioContext = null;
  let pcmWorkletModule = null; // promise, carregado uma unica vez
  const PCM_DROP_LOG_MS = 10000;
  const pcmNodesByCapture = new Map(); // captureId -> AudioWorkletNode
  const pcmPoolsByCapture = new Map(); // captureId -> planos reutilizados no renderer
  const pcmAvisoFinal = new Map(); // captureId -> emite o aviso pendente e desliga o timer dele
  const pcmPortasPendentes = new Map(); // captureId -> porta do servico que chegou antes do node
  const PCM_PORTAS_PENDENTES_MAX = 8;

  function getPcmAudioContext() {
    if (!pcmAudioContext) pcmAudioContext = new AudioContext({ sampleRate: 48000 });
    return pcmAudioContext;
  }

  async function ensurePcmWorklet() {
    const ctx = getPcmAudioContext();
    if (!pcmWorkletModule) pcmWorkletModule = ctx.audioWorklet.addModule('pcm-injector-worklet.js');
    await pcmWorkletModule;
    return ctx;
  }

  /** A porta do servico de audio de uma captura: vai a worklet do node dela, que le o PCM direto dali. Pode
   * chegar antes do node (a resposta do startCapture e a porta vem por caminhos diferentes) e de novo para o
   * mesmo id, se o servico cair e religar a captura (a worklet troca de porta). */
  function receberPortaAudio(captureId, porta) {
    const node = pcmNodesByCapture.get(captureId);
    if (node) {
      node.port.postMessage({ tipo: 'porta', porta }, [porta]);
      return;
    }
    pcmPortasPendentes.get(captureId)?.close();
    pcmPortasPendentes.set(captureId, porta);
    // Porta de uma captura que acabou antes do node nao fica guardada para sempre.
    if (pcmPortasPendentes.size > PCM_PORTAS_PENDENTES_MAX) {
      const [id, velha] = pcmPortasPendentes.entries().next().value;
      velha.close();
      pcmPortasPendentes.delete(id);
    }
  }

  window.golive.onAudioChunk((captureId, samples, channels) => {
    const node = pcmNodesByCapture.get(captureId);
    const pool = pcmPoolsByCapture.get(captureId);
    if (!node || !pool || !channels) return;
    const frames = samples.length / channels;
    const planes = pool.acquire(frames);
    pool.deinterleave(samples, planes, frames);
    // O pool preserva estes buffers. Transferir exigiria outra mensagem para
    // devolve-los e mediu mais caro que este unico clone no bloco de 10 ms.
    node.port.postMessage({ planes, channels, frames });
    pool.release(planes);
  });

  // Sobe uma captura nativa por processo e devolve o AudioWorkletNode ainda
  // desconectado (quem chama decide pra onde ligar -- normalmente direto
  // num MediaStreamAudioDestinationNode, sozinho ou junto de outro node
  // pra misturar), mais uma funcao `stop()`. Devolve null se indisponivel
  // ou a ativacao falhar (ex: processo sumiu entre escolher e confirmar).
  function startNativeProcessAudioNode(ctx, pid, exclude, signal) {
    return audioCapture.startNativeNode({
      api: window.golive, pid, exclude, signal,
      // Pelo servico, o ring usa o alvo menor (RING_SERVICO na worklet): a porta quase nao tem jitter.
      createNode: (_captureId, r) => new AudioWorkletNode(ctx, 'pcm-injector', {
        outputChannelCount: [2], processorOptions: { servico: Boolean(r?.servico) } }),
      register(captureId, node, r) {
        const caminho = r?.servico ? 'servico' : 'main';
        const pool = new window.GoLive.pcmPlanar.PcmPlanarPool();
        let ultimoAvisoPcm = 0;
        let avisoPendente = null;
        let timerAvisoPcm = null;
        let ultimoRelatorio = null; // o mais novo, de rotina ou de evento: base do resumo do fim
        const ms = (quadros) => Math.round(((quadros || 0) / 48000) * 1000);
        const avisar = (d) => {
          ultimoAvisoPcm = Date.now();
          const via = d.via || caminho; // a do servico que seguiu no main sai como main
          // Contadores acumulados da captura: corte = sobra descartada pelo
          // teto; falta = o ring secou e o som voltou em ate 1 s (buracos, ms
          // somados); pausa = a fonte calou por mais que isso, nao e falta;
          // deriva = quadros tirados/postos pelo ajuste de relogio; alvo = o do ring agora (no servico, sobe
          // com a falta ate 60 ms).
          console.warn(`[diag] audio nativo: atraso ${ms(d.backlogFrames)}ms (alvo ${ms(d.alvoFrames)}ms), `
            + `${d.droppedFrames} cortes, ${d.underruns || 0} faltas (${ms(d.underrunFrames)}ms), `
            + `${d.pausas || 0} pausas, `
            + `deriva +${d.aceleradoFrames || 0}/-${d.esticadoFrames || 0} (captura ${captureId}, ${via})`);
        };
        node.port.onmessage = (event) => {
          const d = event.data || {};
          if (typeof d.droppedFrames !== 'number') return;
          ultimoRelatorio = d;
          if (d.rotina) return; // sem corte, falta nem pausa nova: so o atraso, para o resumo
          const espera = ultimoAvisoPcm + PCM_DROP_LOG_MS - Date.now();
          if (espera <= 0) {
            avisoPendente = null;
            avisar(d);
            return;
          }
          // Dentro da janela: guarda o ultimo e emite no fim dela. Descartar
          // perdia um buraco unico que caisse ali, porque a worklet so reenvia
          // quando o numero muda (revisao do Codex, 12/2026).
          avisoPendente = d;
          if (timerAvisoPcm) return;
          timerAvisoPcm = setTimeout(() => {
            timerAvisoPcm = null;
            const pendente = avisoPendente;
            avisoPendente = null;
            if (pendente) avisar(pendente);
          }, espera);
          timerAvisoPcm?.unref?.();
        };
        // Na parada, o saldo pendente sai na hora e o timer morre junto: nada de aviso de uma captura que
        // ja acabou (rodada 4 do Codex).
        pcmAvisoFinal.set(captureId, () => {
          clearTimeout(timerAvisoPcm);
          timerAvisoPcm = null;
          const pendente = avisoPendente;
          avisoPendente = null;
          if (pendente) avisar(pendente);
          // Resumo da captura (dez/2026): o atraso que o ring somou ao som de quem transmite, e o saldo.
          const d = ultimoRelatorio;
          if (!d?.quanta) return;
          const duracao = Math.round((d.quanta * 128) / 48000);
          const via = d.via || caminho; // o caminho no fim: a do servico que seguiu no main sai como main
          console.info(`[diag] audio nativo: fim da captura ${captureId} (${via}), ${duracao} s, atraso medio `
            + `${ms(d.backlogMedioFrames)}ms (max ${ms(d.backlogMaxFrames)}ms), ${d.droppedFrames} cortes, `
            + `${d.underruns || 0} faltas (${ms(d.underrunFrames)}ms), ${d.pausas || 0} pausas, `
            + `alvo ${ms(d.alvoFrames)}ms`);
        });
        pcmNodesByCapture.set(captureId, node);
        pcmPoolsByCapture.set(captureId, pool);
        const porta = pcmPortasPendentes.get(captureId);
        if (porta) {
          pcmPortasPendentes.delete(captureId);
          node.port.postMessage({ tipo: 'porta', porta }, [porta]);
        }
      },
      unregister(captureId) {
        pcmAvisoFinal.get(captureId)?.();
        pcmAvisoFinal.delete(captureId);
        pcmPortasPendentes.get(captureId)?.close();
        pcmPortasPendentes.delete(captureId);
        pcmNodesByCapture.delete(captureId);
        pcmPoolsByCapture.delete(captureId);
      },
    });
  }

  const INCLUDE_LIST_POLL_MS = 5000;
  // Quanto a captura de som antiga espera, numa troca de fonte, os senders irem para a nova antes de parar mesmo
  // assim. O replaceTrack responde em milissegundos; sem resposta, segurar as duas capturas nao ajuda ninguem.
  const PRAZO_TROCA_AUDIO_MS = 2000;

  // O pid do proprio GoLive nao muda durante a execucao, e findDiscordPid()
  // varre a tabela de processos inteira. Os dois eram chamados a cada ciclo
  // do poll -- duas varreduras completas a cada 2 segundos, durante o jogo.
  let ownPidCache = null;
  async function getOwnPidCached() {
    if (ownPidCache === null) ownPidCache = await window.golive.getOwnPid();
    return ownPidCache;
  }

  /** Avisa o estado do som e devolve o problema, como 'status:issues', ou null se o som esta bem. `calar` e o
   * problema que nao e avisado de novo: a troca de fonte passa o ultimo (avisoSomSemFonte). */
  function showShareAudioState(state, calar = null) {
    let aviso = null;
    if (state.status === 'partial' && state.issues.includes('discord-refused')) aviso = 'discord';
    else if (state.issues.includes('enumeration-failed')) aviso = 'enumerar';
    else if (state.status === 'unavailable' || state.status === 'partial') aviso = 'fonte';
    if (!aviso) return null;
    const problema = `${state.status}:${state.issues.join(',')}`;
    if (problema === calar) return problema;
    if (aviso === 'discord') showToast(t('erro.capturarSomDiscord'));
    else if (aviso === 'enumerar') showToast(t('erro.enumerarSomFonte'));
    else showToast(t('erro.capturarSomFonte'));
    return problema;
  }

  /** Troca de fonte com som: a captura antiga para quando os senders ja estao na nova, ou no prazo, se algum
   * replaceTrack nao responder. Parar antes abria um buraco no som de quem assiste (rodada 6 do Codex). */
  function aposentarAudioAntigo(aplicado, aposentar) {
    let prazo = null;
    const fim = () => {
      if (!aposentadoriasPendentes.delete(fim)) return;
      clearTimeout(prazo);
      aposentar();
    };
    aposentadoriasPendentes.add(fim);
    prazo = setTimeout(() => {
      if (!aposentadoriasPendentes.has(fim)) return;
      console.warn(`[som] troca de fonte: audio trocado, replaceTrack sem resposta em ${PRAZO_TROCA_AUDIO_MS} ms`);
      fim();
    }, PRAZO_TROCA_AUDIO_MS);
    prazo?.unref?.();
    // aplicado nao rejeita (mesh.replaceLocalTrack).
    void aplicado.then(fim);
  }

  /** Para na hora as capturas de som que ainda esperavam os senders. Uma troca seguinte, Parar e sair da sala nao
   * podem deixar o som de uma fonte anterior vivo ate o prazo (rodada 7 do Codex). */
  function drenarAposentadorias() {
    for (const fim of [...aposentadoriasPendentes]) fim();
  }

  // Inicio e troca usam o mesmo ciclo cancelavel; ele possui o destino mesmo
  // enquanto worklet ou ativacao IPC ainda estao pendentes.
  function createShareAudioCapture(strategy, stream, includeDiscord, isWindowSource, canContinue) {
    let ctx;
    let lifecycle;
    let lastIssue = '';
    lifecycle = audioCapture.create({
      strategy, isCurrent: () => shareAudioCapture === lifecycle || canContinue(),
      loopbackTrack: stream.getAudioTracks()[0], pollMs: INCLUDE_LIST_POLL_MS,
      async prepareGraph() {
        ctx = await ensurePcmWorklet();
        const dest = ctx.createMediaStreamDestination();
        return { track: dest.stream.getAudioTracks()[0],
          connect: (capture) => capture.node.connect(dest),
          stop() {
            dest.stream.getTracks().forEach((track) => track.stop());
            dest.disconnect();
          },
        };
      },
      startProcess: (pid, exclude, signal) => startNativeProcessAudioNode(ctx, pid, exclude, signal),
      resolveDiscordPid: isWindowSource && includeDiscord ? () => window.golive.findDiscordPid() : null,
      async enumerate() {
        const [render, processes, ownPid] = await Promise.all([
          window.golive.listAudioRenderPids(), window.golive.listProcessNames(), getOwnPidCached(),
        ]);
        return { renderPids: audioCapture.unwrapEnumeration(render),
          processes: audioCapture.unwrapEnumeration(processes), ownPid };
      },
      onState(state) {
        if (!lifecycle || shareAudioCapture !== lifecycle || state.status === 'cancelled') return;
        currentShareSound = Boolean(state.track) && ['active', 'partial', 'pending'].includes(state.status);
        const issue = state.issues.join(',');
        if (issue && issue !== lastIssue) showShareAudioState(state);
        // O som voltou a funcionar: a proxima falha numa troca de fonte e avisada de novo (rodada 7 do Codex).
        if (!issue) avisoSomSemFonte = null;
        lastIssue = issue;
      },
    });
    pendingShareAudioCaptures.add(lifecycle);
    return lifecycle;
  }

  // ---------- Compartilhar tela ----------

  // Presenca do addon para o picker; o ciclo confirma ativacao real.
  // PID diferente de zero nao comprova suporte da API.
  let nativeAudioAvailable = null;
  async function isNativeAudioAvailable() {
    if (nativeAudioAvailable === null) {
      nativeAudioAvailable = (await getOwnPidCached()) !== 0;
    }
    return nativeAudioAvailable;
  }

  $('btn-toggle-share').addEventListener('click', async () => {
    if (localStream) return stopShare();
    if (sharing) return; // ja tem um startShare() em andamento, ignora o duplo clique
    if (!currentSession || !currentSession.sig.isOpen()) return;
    ui.picker.open({
      onGoLive: startShare,
      nativeAudioAvailable: await isNativeAudioAvailable(),
      quality: cfg.quality,
      onQualityChange: onQualityPresetChange,
      allowAnnotations: cfg.annotations.allow,
      allowReactions: cfg.reactions.allow,
    });
  });

  // R-05 (auditoria 2026-11-25): qualquer excecao no laco do relay (drawImage
  // com a GPU soluçando, erro do Processor) mata o laco, e a saida continua
  // viva e parada: todo mundo congela e a reoferta repete a mesma track. O
  // relay e refeito a partir da captura, como na troca de fonte; esgotadas
  // as tentativas desta transmissao, segue com a captura crua (pior encoder,
  // mas com imagem). Captura morta tambem nao tem o que refazer: para.
  function recoverScreenRelay(failed) {
    if (!failed || screenRelay !== failed || !localStream) return;
    const capture = captureTrack;
    if (capture?.readyState !== 'live') {
      console.error('[diag] relay de tela: a captura tambem acabou -- encerrando a transmissao');
      stopShare();
      return;
    }
    screenRelayRecoveries += 1;
    const novo = screenRelayRecoveries <= SCREEN_RELAY_MAX_RECOVERIES ? createScreenRelay(capture) : null;
    const output = novo?.track || capture;
    if (!novo) capture.contentHint = 'motion';
    const anterior = localStream.getVideoTracks()[0];
    if (anterior) localStream.removeTrack(anterior);
    localStream.addTrack(output);
    (currentSession || orphanSession)?.mesh.replaceLocalTrack('screen', 'video', output);
    screenRelay = novo;
    failed.stop();
    const vez = `${screenRelayRecoveries}/${SCREEN_RELAY_MAX_RECOVERIES}`;
    if (novo) console.warn(`[diag] relay de tela refeito depois do erro (${vez})`);
    else console.warn('[diag] relay de tela: seguindo com a captura crua (encode pode cair em software)');
  }

  function createScreenRelay(track) {
    const relay = screenrelay.create(track, {
      onFrameError: (err) => {
        console.error('[diag] relay de tela falhou:', err?.message || err);
        // Fora do laco que acabou de morrer (e com `relay` ja atribuido).
        Promise.resolve().then(() => recoverScreenRelay(relay)).catch((e) => {
          console.error('[diag] relay de tela: recuperacao falhou:', e?.message || e);
        });
      },
      // GPU caiu e o relay refez o canvas: os senders precisam da nova saida.
      // Quem esta pausado volta com a track do localStream quando religar.
      onTrackChange: (nova, antiga) => {
        console.warn('[diag] relay de tela: contexto do canvas perdido -- saida refeita');
        if (!localStream?.getVideoTracks().includes(antiga)) return;
        localStream.removeTrack(antiga);
        localStream.addTrack(nova);
        (currentSession || orphanSession)?.mesh.replaceLocalTrack('screen', 'video', nova);
      },
    });
    return relay;
  }

  async function startShare(sourceId, shareSound, includeDiscord, allowAnnotations = false, allowReactions = true) {
    if (sharing || localStream) return;
    const session = currentSession;
    if (!session || !session.sig.isOpen()) return;
    // Uma transmissao iniciada nesta sessao sempre e nova, mesmo que a sala
    // tenha acabado de migrar.
    session.bootstrapExistingShare = false;

    sharing = true;
    const epoch = shareEpoch;
    const startedNativeStops = [];
    let stream = null;
    let audioLifecycle = null;
    let controlsShown = false;
    const canContinue = () => currentSession === session && broadcastguards.isCurrentEpoch(epoch, shareEpoch);
    const discardPendingCapture = (stream) => {
      stream?.getTracks().forEach((track) => track.stop());
      startedNativeStops.forEach((stop) => stop());
      pendingShareAudioCaptures.delete(audioLifecycle);
    };
    try {
      const isWindowSource = typeof sourceId === 'string' && sourceId.startsWith('window:');
      const windowPid = shareSound && isWindowSource ? await window.golive.pidForSource(sourceId) : 0;
      if (!canContinue()) return;
      const ownPid = shareSound && !isWindowSource ? await getOwnPidCached() : 0;
      if (!canContinue()) return;
      const strategy = sourceswap.decideAudioStrategy({ shareSound, isWindowSource, includeDiscord,
        windowPid, ownPid, allowSystemLoopback: true });
      if (strategy.mode === 'include-list') strategy.probePid = ownPid;
      const useElectronLoopback = strategy.mode === 'system-loopback';

      await window.golive.selectSource(sourceId, useElectronLoopback ? 'system' : 'none');
      if (!canContinue()) return; // sessão caiu ou compartilhamento foi parado antes de capturar qualquer coisa

      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: config.videoConstraints(cfg.quality),
          audio: useElectronLoopback,
        });
      } catch (err) {
        // AbortError e a recusa do main: a fonte escolhida sumiu da lista
        // (janela fechada, captura que nao iniciou). "Invalid capture
        // constraints", o texto do Chromium, nao diz o que fazer.
        showToast(err?.name === 'AbortError'
          ? t('erro.capturarTelaJanela')
          : t('erro.capturarTela', { erro: err.message }));
        return;
      }

      if (!canContinue()) {
        discardPendingCapture(stream); // sessão caiu durante o picker do SO, não deixa a captura órfã rodando
        return;
      }

      if (!sourceswap.canUseCapturedVideo(stream.getVideoTracks()[0])) {
        discardPendingCapture(stream);
        showToast(t('erro.capturarTelaJanela'));
        return;
      }
      audioLifecycle = createShareAudioCapture(strategy, stream, includeDiscord, isWindowSource, canContinue);
      startedNativeStops.push(audioLifecycle.stop);
      const audioState = await audioLifecycle.ready;
      if (!canContinue()) {
        discardPendingCapture(stream);
        return;
      }
      if (!sourceswap.canUseCapturedVideo(stream.getVideoTracks()[0])) {
        discardPendingCapture(stream);
        showToast(t('erro.capturarTelaJanela'));
        return;
      }
      if (audioState.track && strategy.mode !== 'system-loopback') stream.addTrack(audioState.track);
      pendingShareAudioCaptures.delete(audioLifecycle);
      shareAudioCapture = audioLifecycle;
      avisoSomSemFonte = showShareAudioState(audioState);

      localStream = stream;
      currentSourceId = sourceId;
      currentShareSound = Boolean(audioState.track);
      somPedido = Boolean(shareSound);
      discordPedido = somPedido && Boolean(includeDiscord);
      const captureConstraints = config.videoConstraints(cfg.quality);
      stopNativeAudioFns = startedNativeStops;
      const track = localStream.getVideoTracks()[0];
      captureTrack = track || null;
      if (track) {
        captureQuality.request(track, captureConstraints);
        track.addEventListener('ended', stopShare);
        watchCaptureTrack(track);
      }

      // RELAY: troca a track de video que vai pros senders por uma de canvas.
      //
      // Sem isto o `contentHint = 'motion'` numa track de getDisplayMedia
      // derruba o encoder de hardware (medido: HW.Status 16, zero quadros) e
      // a tela codifica sempre em OpenH264. Com o relay o mesmo 'motion'
      // vive numa track de canvas e o MediaFoundation aceita: 28,7% -> 12,8%
      // de CPU com 3 espectadores, mesmo framerate. Ver screenrelay.js pro
      // porque de cada detalhe.
      //
      // Entra ANTES da primeira oferta de proposito: `replaceTrack` NAO faz
      // o WebRTC reavaliar o encoder, entao ligar o relay depois nao
      // resgataria um sender que ja caiu em software.
      screenRelay = track ? createScreenRelay(track) : null;
      if (screenRelay) {
        localStream.removeTrack(track);
        localStream.addTrack(screenRelay.track);
        console.log('[diag] relay de tela: ligado (canvas -> encoder)');
      } else {
        // Sem relay a track crua segue pros senders, e ela precisa do hint.
        if (track) track.contentHint = 'motion';
        console.warn('[diag] relay de tela: indisponivel -- encode deve cair em software');
      }
      const audioTrack = localStream.getAudioTracks()[0];
      if (audioTrack) audioTrack.contentHint = 'music';
      // P7: medidor de som -- so faz sentido com audio de fato saindo.
      startSoundMeter(audioTrack || null);

      ui.grid.showTile('me', t('sala.vocePrevia'), localStream, { muted: true, avatar: cfg.avatar || null, kind: 'screen', displayName: cfg.name || t('sala.anonimo') });

      // A escolha vale pra ESTA transmissao e fica lembrada pra proxima.
      shareAnnotations = Boolean(allowAnnotations);
      shareReactions = Boolean(allowReactions);
      // A permissao mudou: a camera anuncia por conta propria (a tela vai
      // no broadcast-state logo abaixo, no startShare).
      if (cameraStream) sendCameraState();
      if (cfg.annotations.allow !== shareAnnotations) {
        cfg = { ...cfg, annotations: { allow: shareAnnotations } };
        persist();
      }
      if (cfg.reactions.allow !== shareReactions) {
        cfg = { ...cfg, reactions: { allow: shareReactions } };
        persist();
      }
      // A superficie e o MEU id de conexao (nao 'me'): e a chave que todo
      // mundo na sala usa pra falar da minha tela. `canClearAll` porque a
      // tela e minha -- so o dono da lousa apaga o traco dos outros.
      ui.annotations.setSurface('me', { surfaceId: annotate.surfaceKey(myId, 'screen'), allowed: shareAnnotations, canClearAll: true, canDraw: false });
      ui.reactions.setSurface('me', { allowed: shareReactions });
      await startAnnotOverlay();
      if (!canContinue()) return;

      // qualityFor, nao cfg.quality: este e o cenario principal do H4 --
      // voce entra numa sala que ja tem 4 pessoas e clica "Compartilhar
      // tela". Corrigir depois com applyEncoding nao basta, porque offerTo
      // grava o x-google-start-bitrate no SDP (ver withStartBitrate em
      // mesh.js) e setParameters nao reescreve SDP: o alvo de ramp-up
      // ficaria nos 12 Mbps nao degradados pelo resto da conexao.
      const quality = qualityFor('screen');
      for (const peerId of session.mesh.peers.keys()) {
        await offerOwnStreamTo(session, peerId, localStream, quality, 'screen');
        if (!canContinue()) return;
      }
      if (!canContinue()) return;
      broadcastWatchers('screen'); // lista inicial: todo mundo conta como assistindo
      // O peer precisa conhecer o estado live antes de receber a tree, pois
      // tree de origem que não está ao vivo é descartada como mensagem forjada.
      session.sig.send({ type: 'broadcast-state', live: true, paused: false, annotate: shareAnnotations,
        reactions: shareReactions, limit: null });
      recomputeTree('screen');
      showShareControls();
      controlsShown = true;
      // Video nativo (P2.6; ligado por padrao desde a 0.30.2, opcao nas Configuracoes): o golive-media
      // transmite a mesma fonte por UDP; quem assiste troca o video do tile quando o nativo chega, e o
      // video WebRTC dele fica suspenso enquanto isso (0.30.1).
      salaNativa.iniciarEnvio({ sourceId, fps: quality.fps, kbps: Math.round(quality.bitrate / 1000),
        altura: quality.height, peers: [...session.mesh.peers.keys()].map(String) })
        .catch((err) => console.warn('[nativo] envio falhou:', err));
    } catch (err) {
      if (localStream !== stream) discardPendingCapture(stream);
      showToast(t('erro.capturarTela', { erro: err.message }));
    } finally {
      sharing = false;
      // R-08 (auditoria 2026-11-25): a sinalizacao caiu depois de a captura
      // virar `localStream` (overlay ou ofertas em voo). A captura continua
      // e o welcome da reconexao reoferta e anuncia ao vivo; so stopShare ou
      // a saida (shareEpoch mudou) cancelam de verdade. Sem isto o botao
      // ficava em "Compartilhar", sem Pausar nem Trocar fonte, e o clique
      // nele parava a transmissao.
      if (!controlsShown && stream && localStream === stream && broadcastguards.isCurrentEpoch(epoch, shareEpoch)) {
        showShareControls();
      }
    }
  }

  /** Controles da transmissao ao vivo: o botao em "ligado", Pausar e
   * Trocar fonte visiveis, e o loop de estatisticas de quem codifica. */
  function showShareControls() {
    ui.setToggleState('share', 'on');
    $('btn-pause-share').classList.remove('hidden');
    $('btn-swap-share').classList.remove('hidden');
    renderMembersPanel();
    startStatsLoop();
  }

  async function swapShare(newSourceId, shareSound, includeDiscord) {
    if (swapping || !localStream) return;
    const session = currentSession;
    if (!session || !session.sig.isOpen()) return;
    const streamAtStart = localStream;
    const epoch = ++swapEpoch;

    swapping = true;
    const startedNativeStops = [];
    let stream = null;
    let pendingAudioTrack = null;
    let audioLifecycle = null;
    let capturePromoted = false;
    const canContinue = () => sourceswap.canContinueSwap({
      currentSession,
      session,
      currentStream: localStream,
      streamAtStart,
      activeEpoch: swapEpoch,
      swapEpoch: epoch,
    });
    const stopNewCapture = () => {
      if (!sourceswap.shouldStopTemporaryCapture({ promoted: capturePromoted })) return;
      pendingAudioTrack?.stop();
      stream?.getTracks().forEach((track) => track.stop());
      startedNativeStops.forEach((stop) => stop());
      pendingShareAudioCaptures.delete(audioLifecycle);
    };
    try {
      const isWindowSource = newSourceId.startsWith('window:');
      const windowPid = shareSound && isWindowSource ? await window.golive.pidForSource(newSourceId) : 0;
      if (!canContinue()) {
        stopNewCapture();
        return;
      }
      const ownPid = shareSound && !isWindowSource ? await getOwnPidCached() : 0;
      if (!canContinue()) {
        stopNewCapture();
        return;
      }
      const strategy = sourceswap.decideAudioStrategy({
        shareSound,
        isWindowSource,
        includeDiscord,
        windowPid,
        ownPid,
        allowSystemLoopback: true,
      });
      if (strategy.mode === 'include-list') strategy.probePid = ownPid;
      await window.golive.selectSource(newSourceId, strategy.mode === 'system-loopback' ? 'system' : 'none');
      if (!canContinue()) {
        stopNewCapture();
        return;
      }

      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: config.videoConstraints(cfg.quality),
          audio: strategy.mode === 'system-loopback',
        });
      } catch (err) {
        showToast(t('erro.trocarFonteMantemAnterior'));
        return;
      }
      if (!canContinue()) {
        stopNewCapture();
        return;
      }

      const newCaptureTrack = stream.getVideoTracks()[0];
      const captureCommit = sourceswap.decideSwapCommit({
        videoReady: sourceswap.canUseCapturedVideo(newCaptureTrack),
        audioRequested: shareSound,
        audioReady: false,
      });
      if (!captureCommit.commitVideo) {
        stopNewCapture();
        showToast(t('erro.trocarFonteMantemAnterior'));
        return;
      }

      if (!canContinue()) {
        stopNewCapture();
        return;
      }
      let commit = captureCommit;
      if (shareSound) {
        audioLifecycle = createShareAudioCapture(strategy, stream, includeDiscord, isWindowSource, canContinue);
        startedNativeStops.push(audioLifecycle.stop);
        const audioState = await audioLifecycle.ready;
        if (!canContinue()) {
          stopNewCapture();
          return;
        }
        pendingAudioTrack = audioState.track;
        commit = sourceswap.decideSwapCommit({ videoReady: true, audioRequested: true,
          audioReady: Boolean(pendingAudioTrack) });
      }

      // A fonte pode fechar enquanto a ativacao de audio esta em andamento.
      if (!sourceswap.canUseCapturedVideo(newCaptureTrack)) {
        stopNewCapture();
        showToast(t('erro.trocarFonteMantemAnterior'));
        return;
      }
      const oldCaptureTrack = captureTrack;
      const oldOutputTrack = localStream.getVideoTracks()[0];
      if (!screenRelay?.swapSource(newCaptureTrack)) {
        const anterior = screenRelay;
        screenRelay = createScreenRelay(newCaptureTrack);
        const output = screenRelay?.track || newCaptureTrack;
        if (!screenRelay) newCaptureTrack.contentHint = 'motion';
        localStream.removeTrack(oldOutputTrack);
        localStream.addTrack(output);
        session.mesh.replaceLocalTrack('screen', 'video', output);
        anterior?.stop();
      }
      oldCaptureTrack?.removeEventListener('ended', stopShare);
      newCaptureTrack.addEventListener('ended', stopShare);
      captureTrack = newCaptureTrack;
      // A troca conserva a saida do relay, mas a entrada que pode travar e
      // outra. O observador anterior nao pode continuar medindo a fonte ja
      // descartada nem deixar o aviso dela sobreviver nesta transmissao.
      watchCaptureTrack(newCaptureTrack);
      if (commit.discardOldVideo) oldCaptureTrack?.stop();
      // A nova captura pode nascer no teto, mesmo com a escada ja reduzida.
      captureQuality.reset();
      reapplyAudienceQuality();
      let avisouSom = false;
      if (shareSound) {
        const oldAudioTrack = localStream.getAudioTracks()[0];
        if (commit.discardOldAudio && oldAudioTrack) localStream.removeTrack(oldAudioTrack);
        if (commit.audio === 'replace' && pendingAudioTrack) {
          pendingAudioTrack.contentHint = 'music';
          localStream.addTrack(pendingAudioTrack);
        }
        const novoAudio = commit.audio === 'replace' ? pendingAudioTrack : null;
        const troca = session.mesh.replaceLocalTrack('screen', 'audio', novoAudio);
        // A troca de fonte nao deixava rastro no log, nem o resultado por conexao (rodada 1 do Codex). A linha
        // sai quando os replaceTrack terminam e conta so os que trocaram de fato (rodada 5).
        const estado = novoAudio ? 'trocado' : 'desligado';
        const total = troca.tocados;
        const semCanal = troca.semCanal.length;
        // aplicado nao rejeita: cada falha ja vira o id do peer (mesh.replaceLocalTrack).
        void troca.aplicado.then((falhas) => {
          const ok = total - falhas.length;
          console.info(`[som] troca de fonte: audio ${estado} em ${ok}/${total} conexoes, ${semCanal} sem canal`);
        });
        shareAudioCapture = null;
        drenarAposentadorias();
        const capturaAntiga = stopNativeAudioFns;
        const aposentar = () => {
          if (commit.discardOldAudio) oldAudioTrack?.stop();
          capturaAntiga.forEach((stop) => stop());
        };
        // Desligar o som corta na hora; trocar espera os senders irem para a captura nova.
        if (novoAudio) aposentarAudioAntigo(troca.aplicado, aposentar);
        else aposentar();
        pendingShareAudioCaptures.delete(audioLifecycle);
        if (commit.audio === 'replace') shareAudioCapture = audioLifecycle;
        stopNativeAudioFns = commit.audio === 'replace' ? startedNativeStops : [];
        currentShareSound = commit.audio === 'replace';
        somPedido = true;
        discordPedido = Boolean(includeDiscord);
        pendingAudioTrack = null;

        const aviso = showShareAudioState(audioLifecycle.state, avisoSomSemFonte);
        avisouSom = Boolean(aviso) && aviso !== avisoSomSemFonte;
        avisoSomSemFonte = aviso;
      }
      // P7: a troca pode ter trocado, adicionado ou removido a track de
      // audio -- reconecta o medidor na track que sobreviveu (ou desliga,
      // se nao sobrou nenhuma).
      startSoundMeter(localStream.getAudioTracks()[0] || null);
      capturePromoted = true;

      const plan = sourceswap.planSwap({ fromSourceId: currentSourceId || '', toSourceId: newSourceId });
      stopAnnotOverlay();
      ui.annotations.clearSurface('me');
      currentSourceId = newSourceId;
      if (salaNativa.enviando) {
        // O exe captura a fonte por conta propria: troca de fonte e sobe de novo, com oferta nova. Direto, sem
        // `pararEnvio().then(...)`: um Parar no meio desse encadeamento ligava a fonte nova depois dele, e
        // outra troca no meio nao via envio nenhum e deixava a primeira ligar (revisao de 18/12/2026).
        const q = qualityFor('screen');
        const peers = [...(currentSession?.mesh.peers.keys() ?? [])].map(String);
        salaNativa.iniciarEnvio({ sourceId: newSourceId, fps: q.fps, kbps: Math.round(q.bitrate / 1000),
          altura: q.height, peers, pausado: sharePaused })
          .catch((err) => console.warn('[nativo] troca de fonte falhou:', err));
      }
      if (plan.overlayShouldReopen) {
        await startAnnotOverlay();
      } else if (!plan.fromIsWindow && plan.toIsWindow) {
        const toast = reactionsPermission.overlayUnavailableToast({
          reason: 'window',
          annotations: shareAnnotations,
          reactions: shareReactions,
        });
        if (toast) showToast(toast);
      }
      if (!canContinue()) {
        stopNewCapture();
        return;
      }
      // Sem som, o aviso de som indisponivel ocupa o lugar do "fonte trocada"; repetido e calado, a troca e avisada.
      if (!shareSound || currentShareSound || !avisouSom) showToast(t('sala.fonteTrocada'));
    } catch (err) {
      if (!capturePromoted) stopNewCapture();
      showToast(t('erro.trocarFonte', { erro: err.message }));
    } finally {
      // eslint-disable-next-line require-atomic-updates -- latch pertence a esta troca serializada
      swapping = false;
    }
  }

  function stopShare() {
    salaNativa.pararEnvio().catch((err) => console.warn('[nativo] parar falhou:', err));
    shareEpoch += 1;
    swapEpoch += 1;
    captureQuality.reset();
    for (const capture of pendingShareAudioCaptures) capture.stop();
    pendingShareAudioCaptures.clear();
    drenarAposentadorias();
    shareAudioCapture = null;
    if (!localStream) return;
    // cancelAll() cancelava TAMBEM os retries de repasse de origens
    // alheias (ex.: B retransmitindo a tela de A pra C): B parar a PROPRIA
    // tela nao pode derrubar a recuperacao de A->C, que B continua devendo
    // como relay. So a nossa propria origem (myId) e o kind que esta
    // parando ('screen') entram no corte.
    relayRetry.cancelWhere((key) => {
      const { baseKind, sourceId } = parseKind(key.slice(key.indexOf('|') + 1));
      return baseKind === 'screen' && sourceId === String(myId);
    });
    stopCaptureWatch();
    stopSoundMeter();
    screenRelay?.stop();
    screenRelay = null;
    captureTrack?.stop(); // fora do localStream quando o relay esta ligado
    captureTrack = null;
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
    stopNativeAudioFns.forEach((stop) => stop());
    stopNativeAudioFns = [];
    currentSession?.mesh?.closeAllOut('screen');
    // Alcancavel durante uma orfa: o check de localStream la em cima vem antes
    // do de !currentSession, e o listener 'ended' da track dispara sem checar
    // sessao. Nesse caso currentSession e null e o closeAllOut acima e no-op,
    // deixando as out-conns da orfa abertas com senders mortos -- fecha as dela
    // tambem.
    orphanSession?.mesh?.closeAllOut('screen');
    forgetOriginTree('screen');
    // A lousa morre com a tela (spec, secao 8): parar de compartilhar apaga
    // o que estava desenhado, aqui e -- via broadcast-state -- em todo mundo.
    shareAnnotations = false;
    shareReactions = false;
    ui.annotations.setSurface('me', { allowed: false });
    ui.reactions.setSurface('me', { allowed: false });
    ui.laser.drop(annotate.surfaceKey(myId, 'screen'));
    stopAnnotOverlay();
    ui.grid.removeTile('me');
    if (currentSession?.sig?.isOpen()) currentSession.sig.send({ type: 'broadcast-state', live: false });
    ui.setToggleState('share', 'off');
    renderMembersPanel();
    // syncStatsLoop, nao stopStatsLoop: parar de compartilhar nao quer dizer
    // parar de codificar -- este no pode seguir sendo relay de outra pessoa.
    syncStatsLoop();
    resetShareState();
    reapplyAudienceQuality(); // repasses restantes deixam de pagar a nossa tela
  }

  /** Estado da transmissao que tem de zerar em QUALQUER fim de captura --
   * saida deliberada (teardownMedia) ou parar de compartilhar (stopShare).
   * Ficava so no stopShare e vazava pela outra porta. */
  function resetShareState() {
    swapEpoch += 1;
    // R-06 (auditoria 2026-11-25): sair da sala (teardownMedia) nao parava o
    // medidor: o timer lia silencio e 20 s depois o lobby acusava "silencio
    // no audio" de uma transmissao que ja tinha acabado.
    stopSoundMeter();
    screenRelayRecoveries = 0;
    autoQuality = autoquality.initialState();
    sharePaused = false;
    ui.grid.setPaused('me', false, {});
    ui.setToggleState('pause', 'off');
    $('btn-pause-share').classList.add('hidden');
    $('btn-swap-share').classList.add('hidden');
    currentSourceId = null;
    currentShareSound = false;
    somPedido = false;
    discordPedido = false;
    avisoSomSemFonte = null;
    lastAnnouncedLimit = null;
    rxHealthByPeer.clear();
    rxPrevSample.clear();
    stallTransportByInput.clear();
    stallTransportPending.clear();
    peerQuality.clear();
    senderHealth.clear();
    // Os kinds compostos sao repasses que podem continuar vivos mesmo sem a
    // nossa tela; so a telemetria dos senders diretos morre com esta captura.
    for (const key of screenResolution.keys()) if (key.endsWith(':screen')) screenResolution.delete(key);
    for (const key of appliedScreenEncoding.keys()) if (key.endsWith(':screen')) appliedScreenEncoding.delete(key);
  }

  function handleCaptureTransition(transition) {
    if (transition.state === 'instavel') {
      console.warn(`[captura] instavel: ${transition.mutes} quedas em 20 s (surface=${captureSurface})`);
      captureWarning = t('aviso.capturaFalhando');
    } else {
      console.info('[captura] estavel de novo');
      captureWarning = '';
    }
    renderHostWarning();
  }

  function stopCaptureWatch() {
    if (captureWatchTimer) clearInterval(captureWatchTimer);
    captureWatchTimer = null;
    if (captureWatchTrack && captureWatchListeners) {
      captureWatchTrack.removeEventListener('mute', captureWatchListeners.mute);
      captureWatchTrack.removeEventListener('unmute', captureWatchListeners.unmute);
    }
    captureWatchTrack = null;
    captureWatchListeners = null;
    captureWatch = null;
    captureSurface = '?';
    if (!captureWarning) return;
    captureWarning = '';
    renderHostWarning();
  }

  function watchCaptureTrack(track) {
    stopCaptureWatch();
    // Diagnostico: uma track de captura que entra em 'mute' para de
    // entregar quadros (fonte sumiu, GPU perdeu o contexto, WGC
    // engasgou) -- o encoder fica em 0 fps sem erro nenhum.
    const s = track.getSettings();
    console.log(`[diag] captura de tela: ${s.width || '?'}x${s.height || '?'}@${s.frameRate ? Math.round(s.frameRate) : '?'} surface=${s.displaySurface || '?'}`);
    captureSurface = s.displaySurface || '?';
    captureWatch = capturewatch.createCaptureWatch();
    const observeCapture = (event) => {
      if (captureTrack !== track || !captureWatch) return;
      const transition = captureWatch.event(event, Date.now());
      if (transition) handleCaptureTransition(transition);
    };
    const onMute = () => {
      console.warn('[diag] captura de tela: MUTE -- parou de entregar quadros');
      observeCapture('mute');
    };
    const onUnmute = () => {
      console.log('[diag] captura de tela: UNMUTE -- voltou a entregar quadros');
      observeCapture('unmute');
    };
    captureWatchTrack = track;
    captureWatchListeners = { mute: onMute, unmute: onUnmute };
    track.addEventListener('mute', onMute);
    track.addEventListener('unmute', onUnmute);
    captureWatchTimer = setInterval(() => {
      if (captureTrack !== track || !captureWatch) return;
      const transition = captureWatch.tick(Date.now());
      if (transition) handleCaptureTransition(transition);
    }, 1000);
  }

  // ---------- Medidor de som (P7) ----------

  const SOUND_METER_POLL_MS = 100;
  // Historico podado logo depois do maior limiar que silenceVerdict usa --
  // sem isto uma transmissao de horas acumularia uma leitura a cada 100ms
  // pra sempre.
  const SOUND_HISTORY_MAX_MS = audiometer.SILENCE_MS_DEFAULT + 5000;

  function stopSoundMeter() {
    clearInterval(soundMeterTimer);
    soundMeterTimer = null;
    try {
      soundAnalyser?.source.disconnect();
    } catch {
      /* ja desconectado */
    }
    soundAnalyser = null;
    soundHistory = [];
    ui.soundMeter.setVisible(false);
    ui.soundMeter.setLevel(0);
    if (soundWarning) {
      soundWarning = '';
      renderHostWarning();
    }
  }

  /** `track` e a track de audio que vai pro mesh, ou null (sem audio
   * compartilhado -- o medidor simplesmente nao aparece). Reaproveita o
   * MESMO AudioContext que a captura nativa por processo ja usa
   * (getPcmAudioContext cria uma unica vez e devolve sempre a mesma
   * instancia) -- nunca um segundo AudioContext so pro medidor. */
  function startSoundMeter(track) {
    stopSoundMeter();
    if (!track) return;
    const ctx = getPcmAudioContext();
    let source;
    try {
      source = ctx.createMediaStreamSource(new MediaStream([track]));
    } catch (err) {
      // O medidor e so um extra -- nunca pode derrubar a transmissao por
      // causa dele (track ja parada, WebAudio recusou etc).
      console.warn('[diag] medidor de som: nao consegui conectar a track:', err?.message || err);
      return;
    }
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512; // so precisamos de pico/rms, nao espectro -- o menor tamanho valido
    source.connect(analyser);
    soundAnalyser = { source, analyser, buffer: new Uint8Array(analyser.fftSize) };
    soundHistory = [];
    ui.soundMeter.setVisible(true);
    // Intervalo, nao requestAnimationFrame: o dock pode estar fora da tela
    // (janela minimizada) e rAF para de disparar nesse caso -- exatamente
    // quando MAIS importa continuar contando o silencio (ver readSoundMeter).
    soundMeterTimer = setInterval(readSoundMeter, SOUND_METER_POLL_MS);
  }

  function readSoundMeter() {
    if (!soundAnalyser) return;
    const ctx = getPcmAudioContext();
    // Contexto suspenso (janela minimizada) devolve silencio FALSO -- nao
    // empilha amostra nenhuma, e o relogio do silenceVerdict simplesmente
    // para de andar em vez de "recuperar o atraso" quando o contexto volta
    // (o sound.js ja aprendeu isso na 0.12.1; ver o comentario em
    // audiometer.js).
    if (ctx.state !== 'running') return;
    soundAnalyser.analyser.getByteTimeDomainData(soundAnalyser.buffer);
    const { peak } = audiometer.level(soundAnalyser.buffer);
    ui.soundMeter.setLevel(peak);
    const now = Date.now();
    soundHistory.push({ atMs: now, peak });
    const cutoff = now - SOUND_HISTORY_MAX_MS;
    while (soundHistory.length && soundHistory[0].atMs < cutoff) soundHistory.shift();
    const silent = audiometer.silenceVerdict(soundHistory, now);
    const next = silent
      ? t('aviso.somSemAudio')
      : '';
    if (next === soundWarning) return;
    soundWarning = next;
    renderHostWarning();
  }

  function isActiveSession(session) {
    return session === currentSession || session === orphanSession || session.adoptedInto === currentSession;
  }

  /** Pausa manual tambem vale para todo sender de tela criado depois dela. */
  function enforceSharePauseFor(m, peerId) {
    if (!sharePaused || !localStream) return;
    m.setPeerDemand(peerId, 'screen', false, localStream.getVideoTracks()[0] || null);
  }

  function offerOwnStreamTo(session, peerId, stream, quality, kind) {
    const key = JSON.stringify([peerId, kind]);
    const plan = { peerId, kind };
    if (kind === 'screen') {
      // Espectador novo (ou reconectado) tambem recebe a oferta nativa; sem envio nativo, nada.
      salaNativa.ofertar(peerId).catch((err) => console.warn('[nativo] oferta falhou:', err));
      plannedScreenOffers.set(key, plan);
      quality = qualityForPeer(peerId, kind);
      reapplyAudienceQuality();
    }
    const videoPaused = sourceswap.shouldPauseNewScreenSender({
      kind, sharePaused, hasLocalStream: Boolean(localStream),
    }) || (kind === 'screen' && salaNativa.dispensaWebrtc(peerId, filhosNaArvore('screen', peerId))); // ja no nativo
    // Som pedido: o canal de audio vai na oferta mesmo sem track agora, para a troca de fonte poder religa-lo so
    // com replaceTrack (H-A6; ver negotiateOffer).
    const reservarAudio = kind === 'screen' && somPedido;
    const offer = session.mesh.offerTo(peerId, stream, quality, kind, { videoPaused, reservarAudio });
    return offer.finally(() => {
      if (kind !== 'screen') return;
      if (plannedScreenOffers.get(key) === plan) plannedScreenOffers.delete(key);
      if (currentSession === session) reapplyAudienceQuality();
    });
  }

  function setSharePaused(paused) {
    if (!localStream || sharePaused === paused) return;
    sharePaused = paused;
    salaNativa.pausar(paused);
    const track = localStream.getVideoTracks()[0] || null;
    const session = currentSession || orphanSession;
    for (const peerId of session?.mesh.peers.keys() ?? []) {
      // `!paused` como demanda: religar entrega a track de volta pros
      // MESMOS senders que foram suspensos (ver setPeerDemand).
      session.mesh.setPeerDemand(peerId, 'screen', demandaDaTela(session, peerId), track);
    }
    reapplyAudienceQuality();
    if (session) {
      Promise.all([...session.mesh.peers.keys()].map((id) => session.mesh.demandApplied(id, 'screen')))
        .then(() => { if (currentSession === session) reapplyAudienceQuality(); })
        .catch((err) => console.warn('[qualidade] reaplicar demanda da pausa falhou:', err));
    }
    if (session?.sig?.isOpen()) {
      session.sig.send({ type: 'broadcast-state', live: true, paused, annotate: shareAnnotations,
        reactions: shareReactions, limit: paused ? null : (myEncodeHealthByKind.get('screen')?.limit ?? null) });
    }
    ui.grid.setPaused('me', paused, {
      title: paused ? t('sala.vocePausou') : '',
      subtitle: paused ? t('sala.ninguemVendo') : '',
    });
    ui.setToggleState('pause', paused ? 'on' : 'off');
    showToast(paused ? t('sala.transmissaoPausada') : t('sala.transmissaoRetomada'));
    renderMembersPanel();
    renderRoomStatus();
  }

  $('btn-pause-share').addEventListener('click', () => setSharePaused(!sharePaused));
  $('btn-swap-share').addEventListener('click', async () => {
    if (!localStream || swapping || openingSwapPicker) return;
    openingSwapPicker = true;
    try {
      const nativeAudioAvailable = await isNativeAudioAvailable();
      if (!localStream || swapping) return;
      ui.picker.open({
        mode: 'swap',
        onGoLive: swapShare,
        nativeAudioAvailable,
        quality: cfg.quality,
        allowAnnotations: shareAnnotations,
        allowReactions: shareReactions,
        // A escolha do inicio, nao o estado: ver somPedido.
        currentShareSound: somPedido,
        currentIncludeDiscord: discordPedido,
      });
    } finally {
      // eslint-disable-next-line require-atomic-updates -- protege apenas a abertura do seletor
      openingSwapPicker = false;
    }
  });
  window.golive.onShortcut?.(() => setSharePaused(!sharePaused));

  // ---------- Câmera ----------

  $('btn-toggle-camera').addEventListener('click', () => {
    if (cameraStream) return stopCamera();
    if (cameraStarting) return; // ja tem um startCamera() em andamento, ignora o duplo clique
    startCamera().catch((err) => console.error('[camera] startCamera falhou:', err));
  });

  // Teto pra abrir a camera. `getUserMedia` normalmente REJEITA quando algo
  // da errado (sem permissao, sem dispositivo), mas ha um caso em que ela
  // simplesmente nao volta: driver travado ou outro app segurando a webcam em
  // modo exclusivo. Sem teto, o `finally` de startCamera nunca roda e o botao
  // fica em "Abrindo…", desabilitado, pra sempre.
  const CAMERA_OPEN_TIMEOUT_MS = 15000;

  /** Desiste da promessa depois de `ms`. A captura que chegar ATRASADA e
   * parada aqui mesmo -- senao a webcam fica com a luzinha acesa servindo um
   * stream que ninguem mais espera. */
  function withCameraTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      let timer = setTimeout(() => {
        timer = null;
        promise.then((stream) => stream.getTracks().forEach((t) => t.stop()), () => {});
        reject(new Error(t('erro.cameraNaoRespondeu')));
      }, ms);
      promise.then(
        (stream) => { if (timer !== null) { clearTimeout(timer); resolve(stream); } },
        (err) => { if (timer !== null) { clearTimeout(timer); reject(err); } }
      );
    });
  }

  async function startCamera() {
    if (cameraStream || cameraStarting) return;
    cameraStarting = true;
    const epoch = mediaEpoch;
    // A camera leva um tempo pra abrir (o driver e quem manda nisso), entao
    // o botao acusa o clique na hora em vez de ficar parecendo que nada
    // aconteceu ate o primeiro frame chegar.
    ui.setToggleState('camera', 'loading');
    try {
      const constraints = config.cameraConstraints(cfg.camera);
      if (cfg.camera.deviceId) constraints.deviceId = { exact: cfg.camera.deviceId };

      let stream;
      try {
        stream = await withCameraTimeout(
          navigator.mediaDevices.getUserMedia({ video: constraints, audio: false }),
          CAMERA_OPEN_TIMEOUT_MS
        );
      } catch (err) {
        showToast(t('erro.acessarCamera', { erro: err.message }));
        return; // o finally devolve o botao pro estado real
      }

      // Saiu da sala (ou trocou de sala) enquanto o driver abria: a captura
      // que acabou de nascer nao tem mais dono. Para tudo aqui, senao ela
      // fica ligada -- com a luzinha acesa na webcam -- servindo um tile
      // numa sala que ja acabou.
      if (epoch !== mediaEpoch) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      cameraStream = stream;
      const track = cameraStream.getVideoTracks()[0];
      if (track) track.addEventListener('ended', stopCamera);

      ui.grid.showTile('cam-me', t('sala.voceCamera'), cameraStream, { muted: true, avatar: cfg.avatar || null, kind: 'camera', displayName: cfg.name || t('sala.anonimo') });
      ui.setToggleState('camera', 'on');
      // Mesmos papeis do tile da propria tela: a camera e minha, entao eu
      // limpo a lousa inteira e nao desenho nela.
      ui.annotations.setSurface('cam-me', {
        surfaceId: annotate.surfaceKey(myId, 'camera'),
        allowed: annotationsAllowed(),
        canClearAll: true,
        canDraw: false,
      });
      sendCameraState();

      if (currentSession) {
        // Hoje isto e identico a `{ ...cfg.camera, codec: 'video/VP8' }`,
        // mas nada bruto de `cfg` deve chegar na mesh: qualityFor e a unica
        // porta. Foi passando por fora dela que o startShare acima ficou
        // sem degradacao.
        const quality = qualityFor('camera');
        for (const peerId of currentSession.mesh.peers.keys()) {
          await currentSession.mesh.offerTo(peerId, cameraStream, quality, 'camera', { waitForStable: true });
        }
        // Quem ja esta com a minha camera numa janela pequena da Mesa: teto.
        for (const peerId of currentSession?.mesh?.peers.keys() || []) applyCameraEncoding(currentSession.mesh, peerId);
        broadcastWatchers('camera'); // lista inicial: todo mundo conta como assistindo
        recomputeTree('camera');
      }
    } finally {
      cameraStarting = false;
      // Uma so linha decide o botao, a partir do estado REAL da captura:
      // qualquer saida da funcao -- sucesso, permissao negada, sessao
      // encerrada no meio, ou uma excecao inesperada de showTile/offerTo --
      // passa por aqui. Antes, cada saida cuidava do botao por conta
      // propria, e a que faltava deixava o spinner girando pra sempre num
      // botao desabilitado.
      ui.setToggleState('camera', cameraStream ? 'on' : 'off');
    }
  }

  // Aquece a pilha de captura de midia do Chromium logo na abertura do app:
  // a primeira chamada de enumerateDevices/getUserMedia e a que paga por
  // enumerar os dispositivos, e fazer isso aqui tira esse custo do clique
  // no botao da camera.
  navigator.mediaDevices?.enumerateDevices().catch(() => {});

  // Para a captura local e renegocia com cada peer pra remover a track de
  // camera da outConn (sem derrubar outras tracks ativas na mesma conexao,
  // como o compartilhamento de tela). Sem isso, o peer remoto continuava
  // vendo o ultimo frame da camera congelado indefinidamente mesmo depois
  // de desligada aqui — a conexao WebRTC seguia "viva" com aquela track.
  /** "Deixar a sala rabiscar" e uma preferencia PERSISTIDA do usuario
   * (cfg.annotations.allow), nao um estado da transmissao de tela. A tela
   * le ela via `shareAnnotations`, que nasce no startShare e morre no
   * stopShare; a camera le direto daqui, porque camera e tela sao
   * independentes -- da pra estar so com a camera ligada. Uma chave so pro
   * usuario, dois consumidores. */
  function annotationsAllowed() {
    return Boolean(cfg.annotations?.allow);
  }

  /** Avisa a sala do estado da camera. Idempotente: quem ja sabia so
   * regrava. Sai em toda mudanca que altere a resposta -- ligar/desligar a
   * camera, mexer na permissao, e alguem entrar na sala depois. */
  function sendCameraState(session = currentSession) {
    if (!session?.sig?.isOpen()) return;
    session.sig.send({ type: 'camera-state', on: Boolean(cameraStream), annotate: annotationsAllowed() });
  }

  async function stopCamera() {
    if (!cameraStream) return;
    const track = cameraStream.getVideoTracks()[0];
    cameraStream.getTracks().forEach((t) => t.stop());
    cameraStream = null;
    forgetOriginTree('camera');
    ui.grid.removeTile('cam-me');
    ui.setToggleState('camera', 'off');
    ui.annotations.setSurface('cam-me', { allowed: false });
    ui.laser.drop(annotate.surfaceKey(myId, 'camera'));
    sendCameraState();

    if (currentSession && track) {
      const session = currentSession;
      await Promise.all(
        Array.from(session.mesh.peers.keys()).map((peerId) =>
          session.mesh.removeTrack(peerId, track, 'camera').catch(() => {})
        )
      );
    }
  }

  async function restartCamera() {
    await stopCamera();
    await startCamera();
  }

  // ---------- Visibilidade da janela ----------

  // Duas fontes pro mesmo estado, porque nenhuma cobre tudo sozinha:
  // document.visibilityState pega troca de aba/ocultacao do documento, e os
  // eventos de minimize/restore da janela vem do main (ver createWindow) --
  // disable-renderer-backgrounding faz o Chromium tratar o renderer como
  // visivel em situacoes em que ele nao esta.
  //
  // O que este estado desliga e PINTURA, nada mais: os <video> param de
  // compor frames e o painel de estatisticas desacelera. A captura e o
  // encode do WebRTC vivem no processo de GPU e seguem intactos -- os
  // espectadores nao veem diferenca nenhuma. Ver a spec de 2026-08-23, F1.4.
  let windowVisible = true;

  function isAppVisible() {
    return windowVisible && document.visibilityState !== 'hidden';
  }

  // Instrumentacao da causa do flapping (log de 2026-09-19). Aquele log
  // provou o EFEITO -- 70 mudancas de visibilidade em 90 min, 27 delas a
  // menos de 2 s -- e nao dizia nada sobre a CAUSA: nao da pra saber se quem
  // virou foi o minimize/restore do main ou o document.visibilityState, que
  // no Windows tambem segue a deteccao de oclusao nativa do Chromium (o jogo
  // por cima conta como oculto).
  //
  // NAO desliguei CalculateNativeWinOcclusion, que era a primeira ideia: a
  // oclusao e justamente o que faz o app parar de pintar quando o jogo cobre
  // a janela, e essa economia de GPU e deliberada (F1.4). Oclusao SUSTENTADA
  // e sinal legitimo de "ninguem esta olhando" -- o defeito era so reagir a
  // piscada, e disso cuida o viewhold.
  const VIS_LOG_MIN_GAP_MS = 15000;
  let visFlips = 0;
  let visLastLogAt = 0;

  function logVisibilityFlip() {
    visFlips += 1;
    const agora = Date.now();
    if (agora - visLastLogAt < VIS_LOG_MIN_GAP_MS) return; // acumula; o proximo log conta
    const desde = visLastLogAt ? Math.round((agora - visLastLogAt) / 1000) : 0;
    visLastLogAt = agora;
    const resumo = visFlips > 1 ? ` (${visFlips} mudancas em ${desde}s)` : '';
    console.info(`[visibilidade] janela=${windowVisible} documento=${document.visibilityState} efetivo=${isAppVisible()} assistindo=${isAppWatching()}${resumo}`);
    visFlips = 0;
  }

  function onVisibilityChanged() {
    const visible = isAppVisible();
    logVisibilityFlip();
    ui.grid.setPainting(visible);
    // Pausa o pulso de "ao vivo" (motion #10): animacao em laco queima GPU
    // mesmo invisivel, e e a Parte I desta mesma spec que diz isso.
    document.body.classList.toggle('no-paint', !visible);
    if (statsTimer) scheduleStatsLoop();
    settleVisibilityHold();
  }

  /** Empurra a visibilidade atual pra carencia e reage so quando ela de fato
   * muda. Quando ha pendencia, reagenda a si mesma: o evento de visibilidade
   * ja passou, entao sem este timer o `false` nunca sairia. */
  function settleVisibilityHold() {
    clearTimeout(visibilityHoldTimer);
    visibilityHoldTimer = null;
    const r = visibilityHold.observe({ visible: isAppVisible(), now: Date.now() });
    if (r.changed) broadcastViewState();
    if (r.recheckInMs != null) visibilityHoldTimer = setTimeout(settleVisibilityHold, r.recheckInMs);
  }

  /** A track de video local daquele kind, ou null. E o que volta pro sender
   * quando um espectador avisa que voltou a assistir. */
  function trackForKind(kind) {
    const { baseKind, sourceId } = parseKind(kind);
    // Kind composto: quem voltou a assistir e um filho NOSSO, e o que
    // devolvemos ao sender e a track que RECEBEMOS da origem -- nao a
    // captura local, que num relay pode nem existir.
    if (sourceId) {
      const inbound = currentSession?.mesh?.peers.get(sourceId)?.inStreams?.[baseKind];
      return inbound?.getVideoTracks()[0] || null;
    }
    const stream = baseKind === 'camera' ? cameraStream : localStream;
    return stream?.getVideoTracks()[0] || null;
  }

  // ---------- Qual tela eu estou assistindo ----------
  //
  // Ate aqui todo mundo recebia TODAS as telas ao mesmo tempo, e isso nunca
  // foi uma escolha de ninguem: era o que sobrava de nao haver escolha. Cada
  // tela a mais e um decode de 1080p60 aqui E um encoder inteiro na maquina
  // de quem transmite (cada RTCRtpSender do Chromium instancia o seu). Numa
  // sala em que tres pessoas compartilham, quem assiste paga tres.
  //
  // Agora e escolha: uma tela por padrao, e o botao "+ Ver junto" empilha as
  // que a pessoa quiser. Sem teto -- o teto e a decisao dela, e ela ja tem a
  // conta na frente (o quadro some, o botao volta).
  //
  // SO TELAS. Camera continua sempre ligada: e 720p num tile pequeno, e
  // some-la enquanto se olha a tela de outro tira justamente o rosto de quem
  // esta explicando.
  //
  // A economia nao acontece aqui, e sim do outro lado: a tela nao escolhida
  // vira `view-state {watching:false}` no broadcastViewState logo abaixo, e
  // quem transmite solta o encoder daquele espectador (mesh.setPeerDemand,
  // F1.3). O caminho ja existia -- era usado so pra janela minimizada.
  // (watchedScreens e declarado no topo do modulo: renderRoomStatus o le
  // durante a carga, antes deste ponto -- ver comentario la.)

  // Uma vez que o usuario para de assistir DE PROPOSITO (menu de botao
  // direito) e fica sem nenhuma tela, a auto-escolha nao repoe outra: ele
  // pediu pra nao ver nada. Volta a repor quando ele escolhe uma tela de
  // novo (`only`/`add`). Resetado a cada sessao em teardownPeers.
  let autoWatchSuppressed = false;

  // Camera e opt-OUT: por padrao a gente assiste (e 720p num tile pequeno).
  // Este Set guarda os donos de camera de que o usuario optou SAIR pelo
  // menu de botao direito. Resetado em teardownPeers.
  const unwatchedCameras = new Set();

  function watchingCamera(originId) {
    return !unwatchedCameras.has(String(originId));
  }

  /** Reaplica o portao do tile de uma camera e reconta pra quem transmite.
   * Chamado quando a track da camera chega (onTrack) e quando o usuario
   * muda a escolha pelo menu. */
  function syncWatchedCamera(ownerId) {
    const id = String(ownerId);
    const peer = currentSession?.mesh?.peers.get(id);
    ui.grid.setWatched(`cam-${id}`, watchingCamera(id), {
      name: peer?.name || t('sala.alguem'),
      avatar: peer?.avatar || null,
      kind: 'camera',
    });
    broadcastViewState();
  }

  /** Telas ao vivo agora, na ordem em que a sala as conhece. */
  function liveScreenIds() {
    const session = currentSession;
    if (!session?.mesh) return [];
    return [...session.mesh.peers.values()].filter((p) => p.live).map((p) => p.id);
  }

  function watchingScreen(originId) {
    return watchedScreens.has(String(originId));
  }

  /** Toda mudanca de escolha passa por aqui: poda o que nao esta mais no ar,
   * garante que sempre haja UMA tela escolhida quando ha tela no ar, e so
   * entao redesenha e conta pra quem transmite.
   *
   * A auto-escolha e o que preserva o caso comum: uma pessoa compartilhando
   * numa sala de quatro nao pode virar um card com um botao "Assistir" --
   * seria uma etapa nova pra todo mundo em troca de uma economia que, com
   * uma tela so, nem existe. */
  function syncWatchedScreens() {
    const vivas = liveScreenIds();
    const vivasSet = new Set(vivas);
    for (const id of [...watchedScreens]) if (!vivasSet.has(id)) watchedScreens.delete(id);
    if (!watchedScreens.size && !autoWatchSuppressed && vivas.length) watchedScreens.add(vivas[0]);

    const session = currentSession;
    for (const id of vivas) {
      const peer = session?.mesh?.peers.get(id);
      const assistindo = watchingScreen(id);
      ui.grid.setWatched(id, assistindo, {
        name: peer?.name || t('sala.alguem'),
        avatar: peer?.avatar || null,
        // "+ Ver junto" so faz sentido havendo outra tela ja no ar; largar
        // uma so faz sentido havendo outra pra ficar.
        canAdd: watchedScreens.size > 0,
        canDrop: watchedScreens.size > 1,
      });
    }
    broadcastViewState();
    // O powerSaveBlocker (P5) depende de watchedScreens.size -- toda troca de
    // escolha de tela (inclusive largar a ultima) precisa recalcular.
    renderRoomStatus();
  }

  /** A tela de alguem saiu do ar (parou de transmitir, ou a pessoa saiu). */
  function unwatchScreen(originId) {
    const id = String(originId);
    watchedScreens.delete(id);
    tetoRecebido.limpar(`${id}:screen`);
    ui.grid.forgetWatched(id);
  }

  function maybeNotifyLive(peer, peerId, { bootstrap = false } = {}) {
    const enabled = cfg.liveNotifyEnabled;
    const ok = livenotify.shouldNotify(notifyTracker, peerId, {
      enabled,
      appFocused: document.hasFocus(),
      joinedAtMs,
      nowMs: Date.now(),
      bootstrap,
    });
    if (!ok) return;
    livenotify.markNotified(notifyTracker, peerId, Date.now());
    const n = new Notification(t('sala.ficouAoVivo', { nome: peer?.name || t('sala.alguem') }), {
      icon: peer?.avatar || undefined,
      silent: true, // o app ja tem tom proprio (playLiveSound); o ding nativo dobraria o aviso
    });
    n.onclick = () => {
      window.golive.win.show();
      applyWatchIntent(peerId, 'only');
      document.getElementById(`tile-${peerId}`)?.scrollIntoView({ block: 'center' });
    };
  }

  function applyWatchIntent(tileId, mode) {
    const id = String(tileId);
    console.info(`[assistir] intencao ${mode} tile=${id}`);

    // Camera: tile 'cam-<dono>', escolha binaria (sem 'add', sem
    // multi-watch). 'only' volta a assistir, 'remove' para.
    if (id.startsWith('cam-')) {
      const dono = id.slice(4);
      if (mode === 'remove') unwatchedCameras.add(dono);
      else unwatchedCameras.delete(dono); // 'only' (e qualquer outro) religa
      syncWatchedCamera(dono);
      return;
    }

    if (mode === 'only') {
      for (const watchedId of watchedScreens) {
        if (watchedId !== id) tetoRecebido.limpar(`${watchedId}:screen`);
      }
      watchedScreens.clear();
      watchedScreens.add(id);
      autoWatchSuppressed = false;
    } else if (mode === 'add') {
      watchedScreens.add(id);
      autoWatchSuppressed = false;
    } else if (mode === 'remove') {
      watchedScreens.delete(id);
      tetoRecebido.limpar(`${id}:screen`);
      // Ficou sem nenhuma tela: foi uma escolha explicita de nao ver nada
      // (o menu de botao direito, ou largar a ultima). A auto-escolha para
      // de repor ate o usuario pedir uma tela de novo.
      if (!watchedScreens.size) autoWatchSuppressed = true;
    }
    syncWatchedScreens();
  }

  ui.grid.onWatchIntent(applyWatchIntent);

  /** Quero o video desta tela/camera? Na vista Mesa, manda a mesa: a janela
   * aparece na tela (com a carencia de 2 s para sair, mesa-vista.js) -- e a
   * camera que a pessoa largou pelo menu continua largada. Na Transmissao,
   * a regra de sempre (uma tela por vez, cameras opt-out). */
  function wantsMedia(baseKind, origem) {
    const naMesa = mesaView?.wants(baseKind === 'camera' ? 'camera' : 'screen', origem) ?? null;
    if (naMesa !== null) return naMesa && (baseKind !== 'camera' || watchingCamera(origem));
    return baseKind === 'camera' ? watchingCamera(origem) : watchingScreen(origem);
  }

  // ---------- Mesa: a vista de cada pessoa ----------
  //
  // Transmissao e Mesa sao VISTAS (decisoes do dono no contrato da Mesa,
  // secao 0): cada um troca na propria tela, sem afetar ninguem. Na
  // Transmissao nada da Mesa existe no DOM nem roda; `mesaView.open()` monta
  // tudo e pede o retrato, `close()` desmonta e devolve as telas ao palco.

  /** Id do tile do palco para a tela/camera de alguem (o mesmo espaco de
   * ids de showTile: 'me'/'cam-me' para as minhas). */
  function mesaTileId(kind, peerId) {
    const mine = String(peerId) === String(myId);
    if (kind === 'camera') return mine ? 'cam-me' : `cam-${peerId}`;
    return mine ? 'me' : String(peerId);
  }

  function mesaPeerName(id) {
    if (id == null) return t('sala.alguem');
    if (String(id) === String(myId)) return cfg.name || t('sala.voce');
    const peer = (currentSession || orphanSession)?.mesh?.peers.get(String(id));
    return peer?.name || t('sala.alguem');
  }

  mesaView = window.GoLive.mesaView.create({
    grid: ui.grid.element(),
    send: (msg) => {
      const session = currentSession;
      if (!session?.sig?.isOpen()) return false;
      session.sig.send(msg);
      return true;
    },
    me: () => myId,
    isLeader: () => ownerId === 'me',
    peers: () => {
      const out = myId != null ? [{ id: String(myId), name: cfg.name || t('sala.voce') }] : [];
      for (const p of currentSession?.mesh?.peers.values() || []) out.push({ id: String(p.id), name: p.name });
      return out;
    },
    nameOf: mesaPeerName,
    colorFor: (id) => annotate.colorFor(id),
    avatarOf: (id) => (String(id) === String(myId) ? cfg.avatar || null : currentSession?.mesh?.peers.get(String(id))?.avatar || null),
    viewers: () => mesaViewers,
    peopleSlot: () => $('stage-mesa-people'),
    dockEl: () => document.querySelector('.bus'),
    tileIdFor: mesaTileId,
    tileFor: (kind, peerId) => ui.grid.tileEl(mesaTileId(kind, peerId)),
    returnTile: ui.grid.returnTile,
    openTileMenu: (id, x, y) => ui.grid.openTileMenu(id, x, y, { mesa: true }),
    resyncGrid: ui.grid.resync,
    onWatchChange: () => broadcastViewState(),
    onOpenChange: (on) => {
      document.body.classList.toggle('mesa-open', on);
      $('btn-mesa-add').classList.toggle('hidden', !on || !roomMesa);
      renderViewSwitch();
      renderRoomMore();
    },
    onLocksChange: () => renderRoomMore(),
    setFullScreen: (on) => window.golive.setFullScreen(on),
  });
  ui.grid.onTileShown((id) => mesaView.onTile(id));
  window.golive.onFullScreenChange((on) => mesaView.onFullScreenChange(on));

  // "Pôr na mesa" (link do YouTube ou imagem do chat, imagem da Galeria):
  // funciona nas duas vistas; na Transmissao a janela nasce no meio da mesa.
  mesaPor = window.GoLive.mesaPorLib.create({
    send: (msg) => {
      const session = currentSession;
      if (!session?.sig?.isOpen()) return false;
      session.sig.send(msg);
      return true;
    },
    me: () => myId,
    view: { isOpen: () => mesaView.isOpen(), spot: (type) => mesaView.spot(type) },
    toast: (text) => showToast(text),
    registry: () => window.GoLive.mesaRegistry,
  });
  window.GoLive.mesaPor = { put: (type, action) => mesaPor.put(type, action) };

  // Os tipos de sala sao exclusivos: sala Mesa so tem a Mesa (abre sozinha no welcome e so fecha ao sair da
  // sala), sala "so transmissoes" so tem o palco. Nao ha vista para alternar; a vista e de cada pessoa.
  function setRoomView(view) {
    if (!window.GoLive.roomUi.vistaPermitida(view, roomMesa)) return;
    if (view === 'mesa') mesaView.open();
    renderViewSwitch();
  }

  function renderViewSwitch() {
    ui.grid.refreshWatchGates();
  }

  /** Clique numa fonte do barramento numa sala Mesa: leva ate a janela dela (mesa-view.js). */
  function focusMedia(tileId) {
    const { kind, peerId } = window.GoLive.roomUi.fonteDoTile(tileId);
    mesaView.focusMedia(kind, peerId);
  }

  window.GoLive.salaVista = {
    setRoomView,
    focusMedia,
    isMesa: () => Boolean(mesaView?.isOpen()),
    temMesa: () => roomMesa,
  };

  $('btn-mesa-add').addEventListener('click', (e) => {
    e.stopPropagation();
    mesaView.openAddMenu($('btn-mesa-add'));
  });

  // Menu "..." da sala: as duas travas do lider (so aparecem para ele) e os
  // ponteiros das pessoas (de cada um).
  const MESA_CURSORS_KEY = 'golive.mesa.ponteiros';
  try {
    if (localStorage.getItem(MESA_CURSORS_KEY) === '0') mesaView.setShowCursors(false);
  } catch {
    // armazenamento indisponivel: fica o padrao (mostrar)
  }

  function renderRoomMore() {
    const leader = ownerId === 'me';
    const locks = mesaView?.locks() || mesaLocks;
    // Sala "so transmissoes": o bloco inteiro da Mesa some do menu.
    for (const id of ['room-more-mesa-sep', 'room-more-mesa-label', 'opt-mesa-cursors-row',
      'opt-mesa-leader-only-row', 'opt-mesa-lock-size-row', 'opt-mesa-locks-hint']) {
      $(id).hidden = !roomMesa;
    }
    $('opt-mesa-leader-only-row').classList.toggle('hidden', !leader);
    $('opt-mesa-lock-size-row').classList.toggle('hidden', !leader);
    // Servidores antigos nao mandam as travas para a Transmissao: so nesse
    // caso o motivo ocupa o lugar dos controles.
    $('opt-mesa-locks-hint').classList.toggle('hidden', !leader || Boolean(locks));
    for (const [id, key] of [['opt-mesa-leader-only', 'leaderOnly'], ['opt-mesa-lock-size', 'lockSize']]) {
      const box = $(id);
      box.disabled = !locks;
      box.checked = Boolean(locks?.[key]);
      box.parentElement?.setAttribute('aria-checked', String(box.checked));
    }
    // Modo teatro (o palco em tela cheia) nao existe na sala Mesa.
    const teatro = $('room-more').querySelector('[data-room-action="theater"]');
    teatro.hidden = !window.GoLive.roomUi.controlesDoPalco(roomMesa);
    $('opt-mesa-cursors').checked = Boolean(mesaView?.showsCursors());
    $('opt-mesa-cursors').parentElement?.setAttribute('aria-checked', String($('opt-mesa-cursors').checked));
  }

  function setRoomMoreOpen(open) {
    $('room-more').classList.toggle('hidden', !open);
    $('btn-room-more').setAttribute('aria-expanded', String(open));
    if (!open) return;
    renderRoomMore();
    $('room-copy-pin').classList.toggle('hidden', !hostInfo?.pin && !$('stage-room-pin').textContent);
    roomMoreItems()[0]?.focus();
  }

  /** Itens do menu da sala que estao a mostra, na ordem, para as setas. `getClientRects` pega tambem o que o CSS
   * esconde por largura ("Copiar endereço" so existe abaixo de 1024 px), nao so a classe `.hidden`. */
  function roomMoreItems() {
    return [...$('room-more').querySelectorAll('.menu__item')]
      .filter((el) => !el.classList.contains('hidden') && el.getClientRects().length > 0);
  }

  $('btn-room-more').addEventListener('click', (e) => {
    e.stopPropagation();
    setRoomMoreOpen($('room-more').classList.contains('hidden'));
  });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest?.('#room-more, #btn-room-more')) setRoomMoreOpen(false);
  });
  $('room-more').addEventListener('keydown', (e) => {
    const itens = roomMoreItems();
    const i = itens.indexOf(document.activeElement);
    const vai = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: itens.length - 1 }[e.key];
    if (vai !== undefined) {
      e.preventDefault();
      itens[(vai + itens.length) % itens.length]?.focus();
      return;
    }
    // Label com checkbox dentro: Enter/Espaco alterna, como um menuitemcheckbox.
    if ((e.key === 'Enter' || e.key === ' ') && document.activeElement?.matches('label.menu__item')) {
      e.preventDefault();
      document.activeElement.querySelector('input')?.click();
      return;
    }
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    setRoomMoreOpen(false);
    $('btn-room-more').focus();
  });
  $('opt-mesa-leader-only').addEventListener('change', (e) => mesaView.setLock('leaderOnly', e.target.checked));
  $('opt-mesa-lock-size').addEventListener('change', (e) => mesaView.setLock('lockSize', e.target.checked));
  $('opt-mesa-cursors').addEventListener('change', (e) => {
    mesaView.setShowCursors(e.target.checked);
    e.target.parentElement?.setAttribute('aria-checked', String(e.target.checked));
    try {
      localStorage.setItem(MESA_CURSORS_KEY, e.target.checked ? '1' : '0');
    } catch {
      // sem armazenamento: vale so ate fechar o app
    }
  });
  $('room-more').addEventListener('click', (event) => {
    const copy = event.target.closest('[data-copy]')?.dataset.copy;
    if (copy) {
      const texto = copy === 'pin' ? (hostInfo?.pin || $('stage-room-pin').textContent.replace(/\D/g, ''))
        : $('stage-room-address').textContent;
      if (texto) navigator.clipboard.writeText(texto).then(() => showToast(t(copy === 'pin' ? 'sala.pinCopiado' : 'sala.enderecoCopiado'), 1500)).catch(() => {});
      setRoomMoreOpen(false);
      return;
    }
    const action = event.target.closest('[data-room-action]')?.dataset.roomAction;
    if (action) setRoomMoreOpen(false);
    if (action === 'theater') document.getElementById('app').toggleAttribute('data-theater');
    if (action === 'diagnostics') openDiagnostics();
  });
  document.addEventListener('keydown', (event) => {
    const field = event.target?.matches?.('input, textarea, select, [contenteditable="true"]');
    if (field || document.getElementById('app').dataset.place !== 'room') return;
    // Modo teatro e do palco; a sala Mesa nao tem palco. Nao ha atalho para alternar Mesa e palco.
    const teatroLivre = window.GoLive.roomUi.controlesDoPalco(roomMesa);
    if (teatroLivre && (event.key === 't' || event.key === 'T')) {
      document.getElementById('app').toggleAttribute('data-theater');
    }
    if (event.key === 'Escape' && document.getElementById('app').hasAttribute('data-theater')) {
      document.getElementById('app').removeAttribute('data-theater');
    }
    if (event.key === 'c' || event.key === 'C') {
      const app = document.getElementById('app');
      app.dataset.conv = app.dataset.conv === 'closed' ? window.GoLive.roomUi.modoConversa(window.innerWidth) : 'closed';
    }
  });
  document.addEventListener('pointermove', (event) => {
    const app = document.getElementById('app');
    if (!app.hasAttribute('data-theater')) return;
    if (event.clientY <= 8) app.dataset.reveal = 'top';
    else if (event.clientY >= window.innerHeight - 8) app.dataset.reveal = 'bottom';
    else delete app.dataset.reveal;
  });

  // A sala saiu da tela (Sair da sala, sala fechada, entrada recusada): a
  // Mesa desmonta sem avisar ninguem; a proxima sala abre no que o welcome disser.
  document.addEventListener('golive:room-hidden', () => {
    mesaView.close({ silent: true });
    mesaPor.reset();
    chatImagens.clear();
    mesaViewers = [];
    mesaView.onViewers();
    mesaLocks = null;
    roomMesa = true;
    setRoomMoreOpen(false);
    renderViewSwitch();
  });
  renderViewSwitch();

  // Avisa cada transmissor de quem estamos recebendo se ainda estamos ou nao
  // olhando. Peer que nunca recebeu um 'view-state' conta como assistindo --
  // padrao seguro. Quando esta sessao e RELAY do peer em questao (F2), o
  // watching mandado pra cima e agregado: continua "sim" se qualquer folha
  // da nossa sub-arvore ainda estiver olhando, mesmo que esta janela esteja
  // minimizada -- um relay que minimizou mas tem espectadores atras nao pode
  // cortar o encode de quem esta assistindo de verdade. Ver a spec de
  // 2026-08-23, secao "Demanda propaga pra cima".
  /** Sou relay da origem `peerId` naquele tipo, com alguma folha assistindo?
   * So vale em conexao direta: num kind composto somos folha. */
  function folhaAssistindo(session, baseKind, peerId) {
    const state = myRole[baseKind].get(peerId);
    // As out-conns pros nossos filhos vivem sob o kind COMPOSTO (foi
    // assim que relayTo as criou) -- consultar isPeerSuspended com o
    // kind cru olharia o slot errado e nunca acharia ninguem assistindo.
    const childKind = relayKindFor(baseKind, peerId);
    return state?.role === 'relay'
      && state.filhosIds.some((id) => !session.mesh.isPeerSuspended(id, childKind));
  }

  function broadcastViewState() {
    const session = currentSession;
    if (!session?.mesh || !session.sig.isOpen()) return;
    for (const { peerId, kind } of session.mesh.receivingFrom()) {
      const { baseKind, sourceId } = parseKind(kind);
      if (!KINDS.includes(baseKind)) continue;
      // Num kind composto quem esta rio acima e o RELAY que nos serve, e
      // nos somos folha: nao ha sub-arvore nossa pra agregar. Numa conexao
      // direta, `peerId` E a origem -- que e exatamente a chave do estado
      // por-origem, entao a pergunta "sou relay DESTE peer?" vira uma
      // consulta direta.
      const anyFolhaWatching = !sourceId && folhaAssistindo(session, baseKind, peerId);
      // A escolha de assistir e por ORIGEM: num kind composto quem esta rio
      // acima e o relay, mas o video continua sendo o de `sourceId`. Tela e
      // camera tem defaults opostos -- tela e opt-in (watchedScreens),
      // camera e opt-out (unwatchedCameras) -- mas dos dois da pra sair.
      const origem = sourceId || peerId;
      const querendo = wantsMedia(baseKind, origem);
      // Um relay que nao esta assistindo continua RECEBENDO: cortar aqui
      // cortaria junto os filhos que estao. E o mesmo motivo de a janela
      // minimizada nao poder cortar -- so que agora vale pra duas causas.
      const tileId = baseKind === 'camera' ? `cam-${origem}` : String(origem);
      const watching = (tileAssistido(tileId) && querendo) || Boolean(anyFolhaWatching);
      // `watching` e sobre o ENCODER (mantenha mandando, alguem atras de mim
      // precisa). `looking` e sobre MEUS OLHOS. Eram a mesma coisa enquanto o
      // unico motivo de parar era minimizar a janela; deixaram de ser quando
      // um relay passou a poder repassar uma tela que ele mesmo nao escolheu
      // assistir. Sem separar os dois, esse relay aparecia na lista de "quem
      // esta assistindo" de uma tela que ele nao esta vendo.
      // H2: carona no canal que ja existe -- a origem daquele kind usa isto
      // pra eleger relay por saude de encode, nao so por RTT. null quando
      // nao estamos codificando nada.
      const vsChave = `${peerId}|${kind}`;
      // `looking` segue a MESMA carencia do `watching`: deixa-lo no sinal
      // cru faria a chave abaixo mudar a cada piscada de janela e devolveria
      // pelo broadcastWatchers todo o flapping que a carencia tirou do
      // encode. A lista de "quem esta assistindo" fica ate 2,5 s velha, e
      // isso e barato perto de uma tela preta.
      const looking = tileAssistido(tileId) && querendo;
      const vsValor = `${watching}/${looking}`;
      if (lastViewStateSent.get(vsChave) !== vsValor) {
        lastViewStateSent.set(vsChave, vsValor);
        console.info(`[assistir] view-state -> #${peerId} kind=${kind} watching=${watching} looking=${looking}`);
      }
      // Mesa: a largura da janela desta tela (ou camera) na minha vista vira
      // teto de qualidade do lado de quem manda (peerquality.capForWidth e
      // cameraEncodingFor). Fora da Mesa (ou relay com filhos atras de mim),
      // sem teto. Em tela, o teto escolhido no menu do video ("Qualidade que
      // voce recebe") entra junto: vale o menor dos dois.
      const larguraMesa = mesaView?.widthFor(baseKind, origem) ?? null;
      const larguraDaEscolha = baseKind === 'screen'
        ? tetoRecebido.larguraEscolhida(`${origem}:screen`)
        : null;
      const maxWidth = (baseKind === 'screen' || baseKind === 'camera') && !anyFolhaWatching
        ? tetoRecebido.combinar(larguraDaEscolha, larguraMesa)
        : null;
      session.sig.send({
        type: 'view-state',
        to: peerId,
        kind,
        watching,
        looking,
        maxWidth,
        encodeHealth: encodeHealthForInput(peerId, kind),
        receiveHealth: receiveHealthForInput(session.mesh, peerId, kind),
        relayLoad: relayLoad(),
      });
    }
  }

  // Pressao de relay pertence aos filhos desta origem recebida. O resumo
  // da maquina serve ao diagnostico, mas outra tela nao degrada este uplink.
  // A saude de encode so mede tela: o view-state de camera leva a saude da TELA
  // da mesma origem, como o par 0.25.0 (que le um slot unico) espera.
  function encodeHealthForInput(peerId, kind) {
    const { sourceId } = parseKind(kind);
    return myEncodeHealthByKind.get(relayKindFor('screen', sourceId || peerId)) || null;
  }

  // O menu do video chama o modulo direto; a troca republica o view-state
  // pelo mesmo caminho que a Mesa usa ao redimensionar.
  tetoRecebido.definirAoMudar(() => broadcastViewState());
  // Repassando a tela para folhas, o teto nao vale (ver broadcastViewState):
  // o menu mostra o item desabilitado.
  tetoRecebido.definirBloqueio((tileId) => {
    const session = currentSession;
    const chave = String(tileId);
    if (!session?.mesh || !chave.endsWith(':screen')) return false;
    return folhaAssistindo(session, 'screen', chave.slice(0, -':screen'.length));
  });

  document.addEventListener('visibilitychange', onVisibilityChanged);
  // Abrir/fechar o Espiar muda o que conta como assistido (tileAssistido).
  ui.grid.onSpyChange?.(() => broadcastViewState());
  window.golive.onWindowVisibilityChange?.((visible) => {
    windowVisible = visible;
    onVisibilityChanged();
  });

  // ---------- Quem esta assistindo cada tela ----------
  //
  // A lista de um tile e a UNIAO do que varios remetentes reportam, e nao a
  // ultima mensagem que chegou. Com a arvore de retransmissao (fanout 1 na
  // origem) uma sala de tres ja tem uma folha que a ORIGEM nao serve: quem
  // manda video pra ela e o relay. A origem, que so olhava a propria tabela
  // de conexoes, anunciava um espectador so -- e o outro simplesmente nao
  // aparecia. Nao era intermitente: era todo mundo alem do primeiro.
  //
  // Entao cada no anuncia o pedaco que ele mesmo serve (`origin` diz de quem
  // e a tela; `from`, carimbado pelo servidor, diz quem esta contando), e
  // cada cliente funde por tile. Guardar por REMETENTE e o que faz um relay
  // que perde os filhos apagar so a contribuicao dele.
  const watchersByTile = new Map(); // tileId -> Map<reporterId, watcher[]>

  // Quem, entre os que RECEBEM video desta maquina, esta de fato olhando.
  // Chave `${espectador}|${origem}|${kind}` -- a mesma pessoa pode estar
  // olhando a tela de um e nao a de outro, e e disso que a lista trata.
  // Ausente vale como olhando: cliente de versao antiga nao manda o campo, e
  // "assistindo" sempre foi o padrao seguro (ver broadcastViewState).
  const lookingByViewer = new Map();

  function lookingKey(viewerId, originId, baseKind) {
    return `${viewerId}|${originId}|${baseKind}`;
  }

  function isLooking(viewerId, originId, baseKind) {
    return lookingByViewer.get(lookingKey(viewerId, originId, baseKind)) !== false;
  }

  function ownerOfTile(tileId) {
    if (tileId === 'me' || tileId === 'cam-me') return String(myId);
    return tileId.startsWith('cam-') ? tileId.slice(4) : tileId;
  }

  function applyWatchers(tileId, reporterId, list) {
    let porRemetente = watchersByTile.get(tileId);
    if (!porRemetente) watchersByTile.set(tileId, (porRemetente = new Map()));
    porRemetente.set(String(reporterId), Array.isArray(list) ? list : []);
    ui.grid.setWatchers(tileId, mergeWatchers(tileId));
  }

  /** Uniao das listas, sem repetido e sem o dono da tela. O dono aparecia
   * quando ele proprio era relay de outra pessoa e a fusao nao filtrava --
   * "voce esta assistindo a sua propria tela" nao e informacao. */
  function mergeWatchers(tileId) {
    const dono = ownerOfTile(tileId);
    const vistos = new Map();
    for (const lista of watchersByTile.get(tileId)?.values() || []) {
      for (const w of lista) {
        const id = w?.id == null ? null : String(w.id);
        if (!id || id === dono || vistos.has(id)) continue;
        vistos.set(id, w);
      }
    }
    return [...vistos.values()];
  }

  /** Esquece tudo que se sabia sobre a audiencia de um tile (a tela saiu do
   * ar, ou a pessoa saiu da sala). */
  function dropWatchers(tileId) {
    watchersByTile.delete(tileId);
    ui.grid.setWatchers(tileId, []);
  }

  /** Esquece o que UM remetente dizia de todos os tiles -- ele saiu da sala,
   * e com ele os filhos que ele servia. */
  function dropReporter(reporterId) {
    for (const [tileId, porRemetente] of watchersByTile) {
      if (porRemetente.delete(String(reporterId))) ui.grid.setWatchers(tileId, mergeWatchers(tileId));
    }
  }

  /** Anuncia pra sala inteira quem ESTA MAQUINA esta servindo daquela tela
   * agora. Dois papeis chamam isto:
   *
   *   - a ORIGEM, pelos peers que ela serve direto (kind cru);
   *   - cada RELAY, pelos filhos que ele serve (kind composto
   *     'screen@<origem>') -- `originId` e quem transmite, nao quem conta.
   */
  function broadcastWatchers(baseKind, originId = myId) {
    const session = currentSession;
    if (!session?.mesh) return;
    const souAOrigem = String(originId) === String(myId);
    if (souAOrigem) {
      const hasStream = baseKind === 'camera' ? Boolean(cameraStream) : Boolean(localStream);
      if (!hasStream) return;
    }
    const kind = souAOrigem ? baseKind : relayKindFor(baseKind, originId);
    // O filtro por `looking` vem DEPOIS de watchersOf, e nao dentro dele:
    // watchersOf responde "pra quem estou mandando video" (transporte), e um
    // relay que nao esta olhando continua recebendo. Sao duas perguntas.
    const watchers = session.mesh.watchersOf(kind)
      .filter((w) => isLooking(w.id, originId, baseKind));
    applyWatchers(tileIdFor(originId, baseKind), myId, watchers);
    if (session.sig.isOpen()) {
      session.sig.send({ type: 'watchers', kind: baseKind, origin: String(originId), watchers });
    }
  }

  /** Reanuncia a audiencia de tudo que esta maquina serve: a propria tela e
   * camera, e cada origem de que somos relay. Chamado quando a topologia
   * pode ter mudado sem passar por um caminho especifico (entrou gente,
   * saiu gente, a arvore foi recalculada). */
  function broadcastAllWatchers() {
    broadcastWatchers('screen');
    broadcastWatchers('camera');
    for (const kind of KINDS) {
      for (const [origemId, state] of myRole[kind]) {
        if (state?.role === 'relay') broadcastWatchers(kind, origemId);
      }
    }
  }

  // ---------- Arvore de retransmissao (F2, spec de 2026-08-23) ----------

  /** Fecha todo repasse do conteudo de `sourcePeerId` naquele kind e
   * esquece que ele existiu. Chamado quando a stream que alimentava esses
   * repasses acabou. */
  function dropRelaysOf(session, kind, sourcePeerId, { ended = false } = {}) {
    if (!KINDS.includes(kind)) return;
    const state = myRole[kind].get(sourcePeerId);
    if (!state) return;
    const childKind = relayKindFor(kind, sourcePeerId);
    const children = new Set([...state.relayed, ...(ended ? state.filhosIds : [])]);
    for (const childId of children) {
      session.mesh.closeOut(childId, childKind);
      relayRetry.cancel(relayRetryKey(childId, childKind));
    }
    state.relayed = new Set();
    if (ended) {
      // Conserva epoch para rejeitar tree antiga, mas nao ha mais demanda.
      state.role = 'direct';
      state.filhosIds = [];
    }
  }

  // Tenta repassar (relayTo) pros filhos que ainda nao temos servindo.
  // Chamado ao receber 'tree' (o caso comum), depois de processar uma
  // 'offer' daquela origem, e -- o gatilho mais confiavel -- quando a
  // stream da origem de fato chega (onTrack): a 'tree' pode ganhar a
  // corrida da 'offer', e nesse caso relayTo devolve false na hora. Ver
  // Task 3. 'relayed' evita repassar duas vezes pro mesmo filho.
  async function flushPendingRelay(session, kind, sourcePeerId) {
    // `kind` chega da rede (msg.kind de uma 'offer') -- sem esta guarda,
    // um kind malformado indexaria myRole em undefined e estouraria uma
    // promise rejeitada sem dono.
    if (!KINDS.includes(kind) || sourcePeerId == null) return;
    // O estado e por-origem: so repassamos o que veio DAQUELA origem, e
    // `paiId === sourcePeerId` e implicito na chave (um relay tem sempre a
    // origem como pai -- profundidade maxima 2).
    const state = myRole[kind].get(sourcePeerId);
    if (!state || state.role !== 'relay') return;
    // Kind COMPOSTO no qualityForPeer, nao o cru: e o sourceId dele que faz
    // qualityForPeer aplicar o teto de uplink do relay (config.qualityForRelay).
    // Com o kind cru, parseKind devolve sourceId null, o teto nao entra, e o
    // encoder do filho novo ja nasce no preset cheio da origem -- exatamente
    // a rajada de sobre-assinatura que o orcamento existe pra evitar. A chave
    // da escada por-peer nao muda: ela usa baseKind.
    const childKind = relayKindFor(kind, sourcePeerId);
    for (const childId of state.filhosIds) {
      if (state.relayed.has(childId)) continue;
      // RESERVA antes do await, nao depois. Esta funcao roda duas vezes com
      // os mesmos argumentos ao processar uma 'offer' da origem: uma de
      // dentro do onTrack (que o Chromium dispara DURANTE o
      // setRemoteDescription, antes de a promise resolver) e outra no fim do
      // case 'offer'. Escrevendo `relayed` so depois do await, as duas
      // passavam pela guarda e repassavam pro MESMO filho -- dois
      // transceivers, dois encoders e duas SDP concorrentes na mesma pc.
      // Ver o log de 2026-09-05, 18:47:35, e a guarda de offerTo em mesh.js,
      // que segura o caso pela outra ponta.
      state.relayed.add(childId);
      let ok = false;
      try {
        ok = await session.mesh.relayTo(childId, sourcePeerId, kind, qualityForPeer(childId, childKind));
      } finally {
        // Repasse que nao aconteceu (stream ainda nao chegou) ou que falhou
        // no meio nao pode ficar reservado: seria um filho sem video que
        // nenhum flush futuro tentaria de novo.
        if (!ok) state.relayed.delete(childId);
      }
      if (ok) {
        // Enviar a oferta nao confirma o transporte. O reset do retry e
        // feito somente por onPeerState quando esta outConn chega a
        // connectionState === 'connected'.
        // Um filho novo e um espectador novo daquela tela, e so NOS sabemos
        // disso -- a origem nao tem conexao com ele.
        broadcastWatchers(kind, sourcePeerId);
      }
    }
  }

  // So a origem chama isto, e so quando aquele kind esta ao vivo. Junta os
  // candidatos (todo peer da sala, com o RTT mais recente medido nas
  // estatisticas -- ver updateStats na Task 8) e delega o calculo puro pro
  // modulo tree.js. Recalculo e discreto: peer entrou/saiu, ou comecamos a
  // transmitir -- NAO a cada amostra de RTT (evitaria trocar de papel toda
  // hora). Ver "Fora de escopo" no cabecalho deste plano.

  // Quanto tempo um relay que acabou de falhar fica fora da lista de
  // candidatos. Precisa cobrir com folga a deteccao de falha do ICE (o
  // Chromium leva alguns segundos entre 'disconnected' e 'failed'), senao a
  // re-eleicao imediata reelege o mesmo no -- ele continua na sala, nao
  // transmitindo, e com o MELHOR RTT lembrado justamente porque esteve
  // conectado -- e a arvore fica batendo entre os mesmos dois estados. E
  // precisa ser curto o bastante pra que uma queda passageira nao exile o
  // melhor candidato da sala por muito tempo: o veto expira sozinho e ele
  // volta a concorrer no proximo evento discreto (alguem entra ou sai).
  // 8s atende os dois lados; nao vale um ajuste em Configuracoes.
  const RELAY_FAILURE_COOLDOWN_MS = 8000;

  function isRelayOnCooldown(kind, peerId) {
    const at = recentRelayFailures[kind].get(peerId);
    if (at == null) return false;
    if (Date.now() - at >= RELAY_FAILURE_COOLDOWN_MS) {
      recentRelayFailures[kind].delete(peerId); // expirou: volta a concorrer
      return false;
    }
    return true;
  }

  /** Parar de transmitir desmonta a arvore daquele kind (closeAllOut ja
   * fechou todas as conexoes). O registro precisa sumir junto: guardado, a
   * comparacao de recomputeTree acharia a topologia "inalterada" na
   * proxima transmissao e nao aplicaria nada -- ninguem receberia papel. */
  function forgetOriginTree(kind) {
    const session = currentSession || orphanSession;
    for (const peerId of session?.mesh?.peers.keys() || []) relayRetry.reset(relayRetryKey(peerId, kind));
    originTree[kind].assignments = new Map();
  }

  /** Ha alguma arvore montada agora naquele kind (alguem que nao seja
   * 'direct')? Usado pra decidir se vale dissolver quando o interruptor
   * e desligado no meio da sessao. */
  function hasActiveTree(kind) {
    for (const assignment of originTree[kind].assignments.values()) {
      if (assignment.role !== 'direct') return true;
    }
    return false;
  }

  // Janela de histerese da re-eleicao (Parte B). Precisa ser MAIOR que a
  // carencia de 'disconnected' do mesh (DISCONNECT_GRACE_MS, networktiming.js):
  // dentro dessa carencia um soluco de ICE ainda pode se resolver sozinho
  // sem virar falha, entao re-eleger antes disso troca de relay por causa de
  // uma queda que ia passar -- e cada troca custa uma renegociacao nas
  // folhas. 8s da folga sobre os 5s sem deixar a topologia velha no ar tempo
  // demais. So freia o recalculo COMUM; `force` (recoverFromRelayLoss)
  // passa reto -- ver abaixo.
  const REELECTION_HYSTERESIS_MS = networktiming.REELECTION_HYSTERESIS_MS;

  // `force` pula a comparacao com a topologia anterior: usado na
  // recuperacao de falha, onde a conexao morta precisa ser re-ofertada
  // mesmo que o resultado do calculo tenha dado igual.
  function recomputeTree(kind, { force = false } = {}) {
    const session = currentSession;
    if (!session?.mesh) return;
    const stream = kind === 'camera' ? cameraStream : localStream;
    if (!stream) return;

    // Histerese: um recalculo comum dentro da janela da ultima re-eleicao
    // nao roda agora -- agenda UM recalculo pro fim da janela (adiar, nao
    // descartar: descartar perderia a ultima mudanca de topologia, que e a
    // que vale). O guard do handle impede empilhar um segundo timer. `force`
    // nunca cai aqui: e o caminho que reconecta orfas, atrasa-lo deixa gente
    // sem video.
    if (!force) {
      const since = Date.now() - reelectionAt[kind];
      if (since < REELECTION_HYSTERESIS_MS) {
        if (!deferredRecompute[kind]) {
          deferredRecompute[kind] = setTimeout(() => {
            deferredRecompute[kind] = null;
            recomputeTree(kind);
          }, REELECTION_HYSTERESIS_MS - since);
        }
        return;
      }
    }
    // Com o interruptor desligado nao ha nada a calcular -- EXCETO quando
    // ele acabou de ser desligado com uma arvore no ar: ai precisamos
    // dissolve-la (todo mundo 'direct'), senao as folhas ficam cortadas da
    // origem e sem relay. Quando nunca houve arvore, isto e zero-op e o
    // comportamento de malha segue igual ao de sempre.
    if (!cfg.network.tree && !hasActiveTree(kind)) return;

    const candidates = [];
    for (const [id, peer] of session.mesh.peers) {
      candidates.push({
        id,
        // LIMITACAO CONHECIDA (F2): `peer.rtt[kind]` so e alimentado por
        // updateStats, que le statsFor -- e statsFor exige uma out-conn
        // CONECTADA daquele kind. Assim que um peer vira 'folha', a origem
        // fecha essa out-conn (closeOut) e para de medir: o RTT dele
        // congela no ultimo valor visto (ou fica null, se ele virou folha
        // antes da primeira amostra). Uma re-eleicao futura, portanto,
        // julga as folhas por dado velho. Reotimizacao continua esta
        // explicitamente fora de escopo no plano ("Fora de escopo:
        // recomputo continuo por RTT"), e nao ha outra fonte de RTT
        // origem->folha disponivel aqui (o caminho passa pelo relay). Fica
        // registrado pra nao ser redescoberto como bug.
        rtt: peer.rtt?.[kind] ?? null,
        joinedAt: peer.joinedAt || 0,
        transmitting: Boolean(peer.live),
        // F1.3 so veta quem disse que nao quer o video: a suspensao pelo nativo ou pela pausa so existe
        // enquanto ele tem conexao direta conosco, e vetar por ela alternava o relay a cada recalculo.
        suspended: tree.suspendedForElection({
          senderSuspended: session.mesh.isPeerSuspended(id, kind),
          wantsVideo: peer.querVideo?.[kind],
        }),
        relayIneligible: isRelayOnCooldown(kind, id),
        // Ausente em cliente antigo vale 0 (carga desconhecida), preservando
        // o comportamento anterior sem tornar esse peer inelegivel.
        relayLoad: peer.relayLoad ?? 0,
        // H2: ultimo resumo de encode que o peer subiu no 'view-state'.
        // Ausente ate ele reportar -- tree.js trata undefined/null como
        // neutro (nem veto, nem favorecimento).
        encodeHealth: peer.encodeHealth ?? null,
      });
    }
    if (!candidates.length) return;

    // `anterior`: com dois relays, e isto que impede um recalculo (alguem
    // entrou, um dos relays caiu) de trocar de pai as folhas do relay que
    // continua de pe. Ver tree.js computeTree.
    const assignments = cfg.network.tree
      ? tree.computeTree(myId, candidates, { anterior: originTree[kind].assignments })
      : tree.allDirect(myId, candidates);

    // H3: a malha degenerada e o modo de FALHA, nao um estado neutro. So
    // conta como fallback quando QUERIAMOS arvore (cfg.network.tree) e mesmo
    // assim todo mundo saiu 'direct' -- malha por escolha (interruptor
    // desligado) nao degrada nada. Roda ANTES do short-circuit de
    // sameAssignments: o estado precisa seguir o ultimo calculo mesmo quando
    // a topologia em si nao mudou. setMeshFallback so age na transicao.
    //
    // Guarda de espectadores: all-direct so e o modo de FALHA quando uma
    // arvore PODERIA ter ajudado, e ela so ajuda com 2+ espectadores reais --
    // a origem pagaria N encoders em vez de 1. Com 0 ou 1 espectador (ex: um
    // compartilhamento 1-a-1) nenhum relay pouparia encoder nenhum: ali
    // all-direct e o estado normal, nao degradacao, e baixar o preset +
    // mostrar toast seria mentira. `transmitting` marca quem ja e origem
    // (nao codificariamos pra ele); o resto e espectador daquele kind.
    const espectadores = candidates.filter((c) => !c.transmitting).length;
    const fallbackWanted = cfg.network.tree && espectadores >= 2 && tree.isAllDirect(assignments);
    if (!tree.sameAssignments(assignments, originTree[kind].assignments) && meshFallback[kind]) {
      meshFallbackQuality[kind].topologyChanged();
      if (!fallbackWanted) scheduleMeshFallbackRestore(kind);
    }
    setMeshFallback(kind, fallbackWanted);

    // Topologia identica a que ja esta no ar: nao mexe em nada. Antes o
    // epoch subia de qualquer jeito e o 'tree' resultante mandava cada
    // relay repassar de novo pros MESMOS filhos -- um transceiver (um
    // encoder) a mais por evento de sala, e uma renegociacao (tela preta)
    // em cada folha a cada entra-e-sai que nao tinha nada a ver com ela.
    if (!force && tree.sameAssignments(assignments, originTree[kind].assignments)) return;

    // Aplicamos uma topologia nova: e ISTO uma re-eleicao. Marca o instante
    // pra que os recalculos comuns dos proximos REELECTION_HYSTERESIS_MS
    // sejam adiados em vez de trocarem o relay de novo. `force` tambem marca:
    // recoverFromRelayLoss ja elegeu, nao faz sentido reeleger logo atras.
    reelectionAt[kind] = Date.now();
    const epoch = ++originTree[kind].epoch;
    // Uma linha por topologia nova: sem ela o log nao dizia quando o relay trocou (logs de 12/2026).
    console.info(`[arvore] ${kind} epoch ${epoch}${force ? ' (recuperacao)' : ''}: ${resumoArvore(assignments)}`);
    originTree[kind].assignments = assignments;
    applyOriginAssignments(session, kind, assignments, epoch);
  }

  // Um relay saiu da sala (ou a conexao origem->relay caiu): as folhas dele
  // ficam orfas. Reconecta direto (malha) PRIMEIRO -- o video volta rapido
  // -- e SO DEPOIS recalcula a arvore (que pode escolher um relay novo).
  // Ver a spec de 2026-08-23, tabela de Recuperacao em F2.
  function recoverFromRelayLoss(kind, relayId) {
    const session = currentSession;
    const stream = kind === 'camera' ? cameraStream : localStream;
    if (!session?.mesh || !stream) return;

    // PRIMEIRA coisa, antes de qualquer outra: zerar o slot da out-conn pro
    // relay. Quando a causa e falha de CONEXAO (e nao o relay ter saido da
    // sala), ninguem chamou removePeer -- a RTCPeerConnection morta continua
    // em outConns[kind]. applyOriginAssignments so oferta pra quem NAO tem
    // out-conn, entao, com o cadaver ali, uma re-eleicao que mantivesse este
    // mesmo relay nunca mais lhe mandaria uma oferta, e as folhas que
    // acabamos de reconectar seriam cortadas de novo pelo papel 'folha'.
    // Resultado: todo mundo sem video, e nenhum evento restante pra
    // consertar. closeOut aqui e o oposto de setPeerDemand: a conexao morre
    // de verdade porque ela ja esta morta.
    session.mesh.closeOut(relayId, kind);
    // E veta este no como relay por um tempo, senao a re-eleicao logo abaixo
    // o escolhe de novo (ver RELAY_FAILURE_COOLDOWN_MS).
    recentRelayFailures[kind].set(relayId, Date.now());

    const orphans = originTree[kind].assignments.get(relayId)?.filhosIds || [];
    if (!orphans.length) {
      recomputeTree(kind, { force: true });
      return;
    }
    // Reconecta as orfas direto (malha) PRIMEIRO -- o video volta rapido --
    // e so depois recalcula. `force` porque a conexao com o relay acabou de
    // ser fechada: mesmo que a topologia calculada saia igual, ela precisa
    // ser reaplicada pra que a oferta seja refeita.
    const quality = qualityFor(kind);
    Promise.all(orphans.map((id) => offerOwnStreamTo(session, id, stream, quality, kind).catch(() => {})))
      .then(() => recomputeTree(kind, { force: true }))
      .catch((err) => console.error('[arvore] reconexao das orfas do relay falhou:', err));
  }

  // Distribui os papeis calculados: manda 'tree' pra todo mundo (protocolo
  // exato da spec: { type, to, kind, origem, paiId, filhos, epoch }), e
  // ajusta as outConns desta sessao pra bater com o papel de cada um.
  // 'direct' e 'relay' recebem oferta direta (se ainda nao tiverem); quem
  // virou 'folha' e cortado daqui -- quem vai mandar pra ele e o relay, via
  // relayTo (Task 5).
  function applyOriginAssignments(session, kind, assignments, epoch) {
    const stream = kind === 'camera' ? cameraStream : localStream;
    const quality = qualityFor(kind);

    for (const [peerId, assignment] of assignments) {
      session.sig.send({
        type: 'tree', to: peerId, kind,
        origem: myId, paiId: assignment.paiId, filhos: assignment.filhosIds, epoch,
      });

      const hasOutConn = Boolean(session.mesh.peers.get(peerId)?.outConns[kind]);
      if (assignment.role === 'direct' || assignment.role === 'relay') {
        if (!hasOutConn) offerOwnStreamTo(session, peerId, stream, quality, kind).catch(() => {});
      } else {
        session.mesh.closeOut(peerId, kind);
        // Folha manda o view-state ao relay, nao a nos: o "quer" guardado aqui envelheceria e valeria
        // de novo quando ele voltasse a ser direto ou relay. Sem valor, vale o padrao seguro (quer).
        const folha = session.mesh.peers.get(peerId);
        if (folha?.querVideo) delete folha.querVideo[kind];
      }
    }

    // Os filhos de cada relay podem ter mudado: um relay coberto pelo nativo volta a precisar do video
    // WebRTC quando ganha uma folha sem nativo, e o dispensa de novo quando ela sai.
    if (kind === 'screen' && localStream) {
      for (const [peerId, assignment] of assignments) {
        if (assignment.role !== 'relay') continue;
        const wanted = demandaDaTela(session, peerId);
        if (session.mesh.setPeerDemand(peerId, 'screen', wanted, trackForKind('screen'))) {
          console.info(`[nativo] video WebRTC do relay #${peerId}: ${wanted ? 'religado' : 'suspenso'}`);
        }
      }
    }

    reapplyAudienceQuality(); // custo reconciliado apos fechar folhas e planejar ofertas
    broadcastWatchers(kind);
  }

  // ---------- Estatisticas ----------

  // isSoftwareEncoder e summarizeScreenEncodeHealth vivem em encodehealth.js
  // (com testes). O resumo e SO da tela: a camera e sempre VP8/libvpx e
  // contaminava a escada global e a eleicao de relay -- ver o comentario la.

  // 'view-state' de cliente antigo nao traz encodeHealth: ausencia (ou lixo)
  // vira null -- o caso NEUTRO de tree.js -- nunca zero nem "saudavel".
  function normalizeEncodeHealth(raw) {
    return qualitypolicy.normalizeEncodeHealth(raw);
  }

  // 'broadcast-state' de cliente antigo (ou lixo de cliente hostil) nao traz
  // `limit` valido: vira null -- o caso NEUTRO do health.js (ver
  // health.blameFor), nunca um culpado inventado. Espelha sanitizeLimit do
  // servidor (server/signaling-core.js); revalidado aqui porque o cliente
  // nao pode confiar cegamente no que o servidor repassou.
  const BROADCAST_LIMIT_VALUES = new Set(['bandwidth', 'cpu', 'other']);
  function normalizeLimit(raw) {
    return typeof raw === 'string' && BROADCAST_LIMIT_VALUES.has(raw) ? raw : null;
  }

  // 'view-state' de cliente antigo nao traz receiveHealth: ausencia (ou
  // lixo) vira null -- o caso neutro da escada por-peer, nunca "saudavel".
  function normalizeReceiveHealth(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
    if (num(raw.lossPct) == null || num(raw.freezeRate) == null) return null;
    return {
      lossPct: num(raw.lossPct),
      freezeRate: num(raw.freezeRate),
      softwareDecoder: raw.softwareDecoder === true,
    };
  }

  // Joga uma linha compacta por sender de TELA no log em arquivo (via
  // console -> main.js console-message). So quando algo categorico muda
  // (encoder, eficiencia, limitacao, degraus) ou a cada ~15s -- ver
  // encodediag.js. E o artefato que a gente pede pra quem esta com
  // "fps baixo / encoder em software" e nao da pra reproduzir aqui.
  function logEncodeDiag(rows, nowMs) {
    for (const r of rows) {
      if (parseKind(r.kind).baseKind !== 'screen') continue;
      const applied = appliedScreenEncoding.get(`${r.peerId}:${r.kind}`);
      if (!applied) continue; // ainda nao ha valor que o sender tenha aceitado
      const ctx = {
        software: isSoftwareEncoder(r.encoder),
        targetBitrate: applied.maxBitrate,
        scaleDownBy: applied.scaleDownBy,
        resolutionHeight: applied.height,
        bweBps: applied.bweBps,
        steps: {
          global: autoQuality.steps,
          peer: peerQuality.get(`${r.peerId}:${r.kind}`)?.steps || 0,
        },
        // kind composto ('screen@<origem>') so existe em linha de repasse
        // (F2) -- ver relayKindFor. null pra captura direta, o caso comum.
        relayOf: parseKind(r.kind).sourceId,
      };
      const key = `${r.peerId}:${r.kind}`;
      // Escada de resolucao: perda da janela dela, RTT (do RTCP, senao do par)
      // e uso da BWE, e o motivo da ultima troca de degrau se ainda recente.
      const escada = screenResolution.get(key);
      ctx.perda = escada?.perda ?? null;
      ctx.rttMs = r.rttRtcp ?? r.rtt ?? null;
      ctx.uso = r.mbps != null && r.availableBps > 0 ? (r.mbps * 1e6) / r.availableBps : null;
      ctx.motivo = screenres.motivoRecente(escada, nowMs);
      const sig = encodediag.signature(r, ctx);
      const prev = diagPrev.get(key);
      if (!encodediag.shouldLog(prev, sig, nowMs)) continue;
      ctx.changed = Boolean(prev) && prev.sig !== sig;
      diagPrev.set(key, { sig, atMs: nowMs });
      (ctx.software ? console.warn : console.log)(encodediag.line(r, ctx));
    }
  }

  // Mede o trecho local antes do encoder. "entrada" conta os frames lidos
  // pelo Processor; "canvas" conta os desenhos solicitados para a track.
  // Nao mede a captura WGC nativa nem a conclusao do trabalho na GPU.
  let captureDiagPrev = null;
  function logCaptureDiag() {
    if (!screenRelay?.stats) {
      captureDiagPrev = null;
      return;
    }
    const sample = screenRelay.stats();
    const previous = captureDiagPrev?.relay === screenRelay ? captureDiagPrev.sample : null;
    const dt = previous ? sample.nowMs - previous.nowMs : 0;
    if (previous && dt >= 0 && dt < encodediag.HEARTBEAT_MS
      && previous.contextResets === sample.contextResets && previous.loopRunning === sample.loopRunning) return;
    const delta = (key) => previous && dt > 0 && sample[key] >= previous[key]
      ? sample[key] - previous[key] : null;
    const rate = (key) => delta(key) == null ? '?' : Math.round(delta(key) * 1000 / dt);
    const input = delta('sourceFrames');
    const draw = delta('drawMsTotal');
    const drawMs = input > 0 && draw != null ? (draw / input).toFixed(1) : '?';
    const age = (at) => at == null || at > sample.nowMs ? '?' : Math.round(sample.nowMs - at);
    console.info('[diag] captura-local:'
      + ` entrada=${rate('sourceFrames')}fps canvas=${rate('drawnFrames')}fps`
      + ` repete=${rate('repeatedFrames')}fps desenhoMs=${drawMs}`
      + ` entradaHa=${age(sample.lastSourceFrameAtMs)}ms saidaHa=${age(sample.lastOutputFrameAtMs)}ms`
      + ` loop=${sample.loopRunning ? 'rodando' : 'parado'} contextosRefeitos=${sample.contextResets}`);
    captureDiagPrev = { relay: screenRelay, sample };
  }

  // Com a janela oculta o painel de estatisticas nao esta na tela de
  // ninguem, mas getStats() + reescrita do innerHTML continuavam rodando a
  // cada segundo -- durante o jogo. Ver a spec de 2026-08-23, F1.4-c.
  const STATS_POLL_VISIBLE_MS = 1000;
  const STATS_POLL_HIDDEN_MS = 5000;

  function startStatsLoop() {
    stopStatsLoop();
    statsPrev.clear();
    diagPrev.clear();
    scheduleStatsLoop();
  }

  function scheduleStatsLoop() {
    clearInterval(statsTimer);
    statsTimer = setInterval(updateStats, isAppVisible() ? STATS_POLL_VISIBLE_MS : STATS_POLL_HIDDEN_MS);
  }

  function stopStatsLoop() {
    clearInterval(statsTimer);
    statsTimer = null;
    statsPrev.clear();
    captureDiagPrev = null;
    myEncodeHealth = null; // paramos de medir: nao ha saude a reportar
    myEncodeHealthByKind.clear();
    rxPrevSample.clear();
    rxHealthByPeer.clear();
    if (encoderWarning) {
      encoderWarning = '';
      renderHostWarning();
    }
    ui.settings.setStatsHtml('');
  }

  /** Liga o loop de estatisticas se ele ja nao estiver rodando, e desliga
   * quando nao ha mais nada nosso sendo codificado (nem transmissao propria,
   * nem repasse de relay).
   *
   * Ate aqui o loop so subia com localStream/cameraStream -- quem era SO
   * relay nunca media nada: nao reportava saude de encode (a eleicao do H2
   * recebia null), nao rodava a escada por-filho (Task 5.5), nao mandava
   * cadencia de view-state. startStatsLoop chama stopStatsLoop antes (zera
   * statsPrev), entao a guarda por statsTimer evita apagar a amostra
   * anterior a cada 'tree' recebida. */
  function syncStatsLoop() {
    const precisa = Boolean(localStream) || Boolean(cameraStream) || isRelaying();
    if (precisa && !statsTimer) startStatsLoop();
    else if (!precisa && statsTimer) stopStatsLoop();
  }

  const LIMITATION_LABELS = {
    bandwidth: 'diag.limiteBanda',
    cpu: 'diag.limiteCpu',
    other: 'diag.limiteEncoder',
  };

  async function updateStats() {
    const session = currentSession;
    if (!session?.mesh) return;
    logCaptureDiag(); // antes dos awaits de getStats: o trecho local pode ter parado
    const activeMesh = session.mesh;

    let rows = [];
    const senderObservations = [];
    const now = performance.now();

    // Uma linha por sender -- peer x kind. Agregar aqui (como antes) esconde
    // o caso tipico: a degradacao atinge UM sender so, e a media dos tres
    // continua parecendo saudavel.
    for (const [peerId, peer] of activeMesh.peers) {
      for (const kind of ['screen', 'camera']) {
        if (currentSession !== session) return; // sessao encerrou enquanto aguardavamos as stats
        const pc = peer.outConns?.[kind];
        if (!pc) continue;
        const report = await activeMesh.statsFor(peerId, kind);
        if (currentSession !== session) return;
        if (activeMesh.peers.get(peerId) !== peer || peer.outConns?.[kind] !== pc || !report) continue;
        const sample = txstats.readSenderReport(report);
        senderObservations.push({ peerId, kind, pc, peerRef: peer, sample,
          pair: conndiag.readSelectedPair(report) });
        const rates = statsPrev.rates(`${peerId}:${kind}`, pc, sample, performance.now());
        if (!sample.framesEncoded && !sample.bytesSent) continue;
        rows.push({ peerId, kind, pc, peerRef: peer, name: peer.name || `#${peerId}`, ...sample, ...rates });
      }
    }

    // Repasses. As conexoes de relay usam kind COMPOSTO ('screen@<origem>'),
    // que o laco acima -- fixo em ['screen','camera'] -- nunca consultava.
    // Sem isto o painel de um relay puro fica vazio, myEncodeHealth sobe
    // null pra origem, e o senderBandwidthLimited do filho de relay nunca
    // dispara.
    for (const kind of KINDS) {
      for (const [sourceId, state] of myRole[kind]) {
        if (state.role !== 'relay') continue;
        const childKind = relayKindFor(kind, sourceId);
        for (const childId of state.filhosIds) {
          if (currentSession !== session) return;
          const child = activeMesh.peers.get(childId);
          const pc = child?.outConns?.[childKind];
          if (!pc) continue;
          const report = await activeMesh.statsFor(childId, childKind);
          if (currentSession !== session) return;
          if (activeMesh.peers.get(childId) !== child || child.outConns?.[childKind] !== pc || !report) continue;
          const sample = txstats.readSenderReport(report);
          senderObservations.push({ peerId: childId, kind: childKind, pc, peerRef: child, sample,
            pair: conndiag.readSelectedPair(report) });
          const rates = statsPrev.rates(`${childId}:${childKind}`, pc, sample, performance.now());
          if (!sample.framesEncoded && !sample.bytesSent) continue;
          const childName = activeMesh.peers.get(childId)?.name || `#${childId}`;
          rows.push({ peerId: childId, kind: childKind, pc, peerRef: child, name: childName, ...sample, ...rates });
        }
      }
    }

    // Do outro lado do fio: o que estamos RECEBENDO. receivingFrom ja
    // enumera os pares (peerId, kind) das conexoes de entrada.
    let rxRows = [];
    for (const { peerId, kind } of activeMesh.receivingFrom()) {
      if (currentSession !== session) return;
      const rxKey = `${peerId}:${kind}`;
      const peer = activeMesh.peers.get(peerId);
      const pc = peer?.inConns?.[kind];
      // A entrada so sai nos caminhos de falha: apagada antes do await, um
      // view-state disparado durante o getStats anunciaria null para uma PC
      // saudavel. Troca de PC no meio ja e barrada por receiveHealthForInput.
      if (!pc) { rxHealthByPeer.delete(rxKey); continue; }
      const report = await activeMesh.inStatsFor(peerId, kind);
      if (currentSession !== session) return;
      if (activeMesh.peers.get(peerId) !== peer || peer.inConns?.[kind] !== pc || !report) {
        rxHealthByPeer.delete(rxKey);
        continue;
      }
      const sample = rxstats.readReceiverReport(report);
      const { health, bufferMs } = rxPrevSample.measure(rxKey, pc, sample, performance.now());
      // Sem medida nesta janela (framesDelta <= 0: o stream congelou de vez)
      // o valor VELHO tem de sair. Guardado, broadcastViewState o reenviaria
      // a cada tick com carimbo novo -- e o freshReceiveHealth do outro lado,
      // que so expira quando o view-state PARA de chegar, nunca veria nada
      // vencer: a origem "recuperaria" um peer travado achando que ele vai
      // bem. Ausencia e a informacao correta aqui.
      if (health) rxHealthByPeer.set(rxKey, { health, pc, peerRef: peer });
      else rxHealthByPeer.delete(rxKey);
      rxRows.push({
        peerId,
        kind,
        pc,
        peerRef: peer,
        name: activeMesh.peers.get(peerId)?.name || `#${peerId}`,
        ...sample,
        loss: rxstats.lossPercent(sample),
        bufferMs,
      });
    }

    if (currentSession !== session) return;
    // Outra PC pode trocar enquanto aguardamos o restante do lote. Validar
    // todas as identidades antes de resumo, politica, diagnostico ou UI.
    const currentOut = (row) => activeMesh.peers.get(row.peerId) === row.peerRef
      && row.peerRef.outConns?.[row.kind] === row.pc;
    rows = rows.filter(currentOut);
    rxRows = rxRows.filter((row) => activeMesh.peers.get(row.peerId) === row.peerRef
      && row.peerRef.inConns?.[row.kind] === row.pc);
    for (const key of rxHealthByPeer.keys()) {
      const [peerId, kind] = key.split(':');
      receiveHealthForInput(activeMesh, peerId, kind);
    }
    for (const observation of senderObservations.filter(currentOut)) {
      const { peerId, kind, peerRef, sample, pair } = observation;
      logRouteChange('out', peerId, kind, pair);
      if (kind === 'screen' || kind === 'camera') (peerRef.rtt ||= {})[kind] = sample.rtt;
    }

    if (currentSession !== session) return; // sessao caiu enquanto aguardavamos as stats

    // H2: guarda o resumo pra proxima subida de 'view-state'. Fora do laco
    // acima porque some todos os senders num numero so.
    myEncodeHealth = summarizeScreenEncodeHealth(rows, (r) => qualityForPeer(r.peerId, r.kind).fps);
    myEncodeHealthByKind.clear();
    for (const kind of new Set(rows.map((r) => r.kind))) {
      myEncodeHealthByKind.set(kind, summarizeScreenEncodeHealth(rows.filter((r) => r.kind === kind),
        (r) => qualityForPeer(r.peerId, r.kind).fps));
    }

    // P4: reanuncia o 'broadcast-state' SO quando o `limit` de fato mudou --
    // ele so viaja nas transicoes normais (startShare, peer entrando etc);
    // sem isto, uma origem que passa a ser limitada por banda no MEIO de
    // uma transmissao longa nunca contaria isso a quem assiste. Guarda por
    // mudanca (nao um timer) pelo mesmo motivo de updateEncoderWarning
    // logo abaixo: comparar e mais barato que reenviar toda hora.
    if (localStream && session.sig.isOpen()) {
      const nextLimit = myEncodeHealthByKind.get('screen')?.limit ?? null;
      if (nextLimit !== lastAnnouncedLimit) {
        lastAnnouncedLimit = nextLimit;
        session.sig.send({ type: 'broadcast-state', live: true, paused: sharePaused, annotate: shareAnnotations,
          reactions: shareReactions, limit: nextLimit });
      }
    }

    // BWE pertence ao transporte da linha. Nunca inferimos upload global
    // pelo minimo de estimativas de PeerConnections independentes.
    let needsQualityReapply = updateScreenResolution(rows, now);

    if (localStream && !sharePaused) {
      // Pausado nao codifica nada: myEncodeHealth e null e cada tick contaria
      // como folga observada, "recuperando" um degrau de graca. Pular o tick
      // enquanto pausado preserva o estado da escada.
      //
      // M3: a escada GLOBAL reage so a NOSSA saude de encode. Antes ela
      // fundia a saude dos relays -- mas isso derrubava os espectadores
      // DIRETOS da origem quando era o relay que sofria. A saude ruim de um
      // relay chega pela escada POR-PEER abaixo e degrada so a conexao
      // origem->relay: como receiveHealth do view-state dele e, desde a
      // Task 9, tambem como peerEncodeSaturated (encodeHealth reportado no
      // view-state), que cobre o relay que afoga o encoder mas decodifica em
      // hardware -- caso que antes so a eleicao de relay (tree.js) via.
      const before = autoQuality.steps;
      autoQuality = autoquality.next(autoQuality, {
        atMs: now,
        health: autoquality.worstHealth([myEncodeHealthByKind.get('screen')]),
      }, {
        // Orcamento por quadro do ALVO que esta valendo agora, nao um 16,6
        // fixo: a 30fps ha 33,3ms entre quadros. Ver autoquality.budgetMsFor
        // e o log de 2026-09-05, 04:54:50 (1080p a 43fps e 9,5 Mbps, o
        // Chromium sem reclamar de nada, e a escada derrubando dois degraus
        // em cinco segundos).
        budgetMs: autoquality.budgetMsFor(qualityFor('screen').fps),
      });
      if (autoQuality.steps !== before) {
        console.log(`[qualidade] escada global: ${before} -> ${autoQuality.steps} degraus`);
        needsQualityReapply = true;
      }
    }

    // Escada POR CONEXAO -- vale pra quem origina E pra relay puro. Um relay
    // sem tela propria ainda paga encode por filho, entao ainda precisa da
    // escada por filho movida pela receiveHealth deles. isRelaying() cobre
    // TODOS os kinds: quem so repassa camera tambem entra e nao acha alvo de
    // tela nenhum -- o bloco inteiro roda em vazio, sem custo.
    // P4: se o chip "travando" de algum membro mudar de estado, o painel de
    // pessoas precisa re-renderizar pra mostrar (ou tirar) o chip -- fora do
    // `if` de baixo porque tambem cobre o caso "parou de servir todo mundo"
    // no `else` (senderHealth.clear()).
    let anyHealthChanged = false;
    if (localStream || isRelaying()) {
      // Sinais: banda (das nossas proprias stats de envio) e a receiveHealth
      // que o peer reportou.
      const limByPeer = new Map();
      for (const r of rows) limByPeer.set(`${r.peerId}:${r.kind}`, r.limitation);

      let anyPeerChanged = false;
      const targets = new Set();
      // Diretos: so quando originamos (um relay puro nao manda 'screen' cru
      // pra ninguem). Filhos de relay: sempre.
      // So peers com uma out-conn de tela DIRETA nossa: quem servimos via
      // relay nao tem escada nossa (applyEncodingToPeer seria no-op) e nao
      // pode ganhar a tag de "preset menor" no painel.
      if (localStream) for (const [peerId, peer] of activeMesh.peers) {
        if (peer.outConns?.screen) targets.add(`${peerId}:screen`);
      }
      // Cada origem tem a propria escada, mesmo quando o filho e o mesmo.
      for (const [sourceId, state] of myRole.screen) {
        if (state.role !== 'relay') continue;
        for (const childId of state.filhosIds) {
          targets.add(`${childId}:${relayKindFor('screen', sourceId)}`);
        }
      }

      for (const key of targets) {
        const [peerId, kind] = key.split(':');
        const peer = activeMesh.peers.get(peerId);
        const isRelayChild = Boolean(parseKind(kind).sourceId);
        // Sem nenhuma linha de sender de TELA pra este peer nao ha encode
        // acontecendo, entao nao ha "folga observada" -- pular o tick
        // preserva o estado (nem sobe nem desce). So linhas de baseKind
        // 'screen' (direta ou 'screen@origem') contam: uma linha de camera
        // nao diz nada sobre a tela que esta escada regula.
        //
        // sharePaused so silencia o alvo DIRETO: pausar a propria tela nao
        // interrompe o repasse (ver a carve-out no 'view-state'), entao o
        // filho de relay segue recebendo encode nosso e tem de continuar
        // adaptando.
        const hasSenderRow = rows.some((r) => r.peerId === peerId && r.kind === kind);
        if ((sharePaused && !isRelayChild) || !hasSenderRow) continue;
        const pc = peer?.outConns?.[kind];
        const previous = peerQuality.get(key);
        const samePc = previous?.pc === pc;
        const st = samePc ? previous : peerquality.initialState();
        // Mesma amostra alimenta a escada por-peer (abaixo) e o chip de
        // saude do lado de quem transmite (P4, depois do peerQuality.set).
        const rh = freshReceiveHealth(peer, kind);
        const nextSt = peerquality.next(st, {
          atMs: now,
          // Banda so da linha desta origem, sem contaminar outro sender.
          // Logo depois de uma tentativa da escada de resolucao (e da descida
          // que a desfaz), 'bandwidth' e a propria tentativa sendo testada:
          // a escada resolve primeiro, sem somar um degrau de preset.
          senderBandwidthLimited: limByPeer.get(key) === 'bandwidth'
            && !screenres.emCarencia(screenResolution.get(key), now),
          receiveHealth: rh,
          // Encoder do relay afogado: a saude de encode que ELE reportou no
          // 'view-state', na mesma escala do autoquality. null (nao
          // reportou) nao e ruim.
          //
          // So o relay da nossa arvore usa pressao de encode, e o slot
          // recebido corresponde aos filhos desta origem, sem outras telas.
          // O orcamento segue o FPS alvo desta conexao.
          peerEncodeSaturated: kind === 'screen' && originTree.screen.assignments.get(peerId)?.role === 'relay'
            && autoquality.isBad(peer?.encodeHealthByKind?.[kind],
              autoquality.budgetMsFor(qualityFor(kind).fps)),
        });
        if (nextSt.steps !== st.steps) {
          anyPeerChanged = true;
          console.log(`[qualidade] escada de ${peer?.name || peerId}: ${st.steps} -> ${nextSt.steps} degraus`);
        }
        peerQuality.set(key, { ...nextSt, pc });
        // P4: SEM culpado aqui de proposito -- `blame` so importa do lado
        // de quem assiste (updateViewerHealth abaixo); a lista de pessoas
        // so precisa saber QUEM esta recebendo mal, ver buildMemberRow.
        const healthPrev = samePc ? senderHealth.get(key) || health.initialState() : health.initialState();
        const healthNext = health.next(healthPrev, rh, null, now);
        senderHealth.set(key, healthNext);
        if (healthNext.level !== healthPrev.level) anyHealthChanged = true;
      }
      // Quem saiu dos alvos (parou de assistir, deixamos de servir) nao
      // pode segurar um chip "travando" congelado pra sempre.
      for (const key of [...senderHealth.keys()]) {
        if (!targets.has(key)) { senderHealth.delete(key); anyHealthChanged = true; }
      }
      for (const key of [...peerQuality.keys()]) if (!targets.has(key)) peerQuality.delete(key);
      if (anyPeerChanged) needsQualityReapply = true;
    } else if (senderHealth.size) {
      senderHealth.clear();
      anyHealthChanged = true;
    }
    if (anyHealthChanged) renderMembersPanel();

    if (needsQualityReapply) reapplyAudienceQuality();

    updateViewerHealth(activeMesh, now);
    logEncodeDiag(rows, now);
    renderStats(rows, rxRows);
    // Cadencia que fecha a escada por-peer: sem isto o 'view-state' so sai
    // em mudanca de visibilidade e a receiveHealth computada a cada segundo
    // nunca sai da maquina. updateStats ja roda 1s visivel / 5s oculto --
    // a mesma janela de amostragem. Auto-guarda em !session.mesh.
    broadcastViewState();
    updateEncoderWarning(rows);
    renderRoomStatus();
  }

  // O orcamento de encode a 60 fps e 16,6 ms POR QUADRO, somando todos os
  // senders -- eles disputam o mesmo encoder. Por isso o resumo soma
  // ms/frame em vez de tirar media.
  function renderStats(rows, rxRows = []) {
    // O relay disputa a mesma thread do renderer com a atualizacao desta
    // tabela. Fechada, ela nao tem valor visual: nem formatamos HTML.
    if (!ui.settings.isStatsVisible()) return;
    const esc = ui.escapeHtml;

    // A tabela "Recebendo" existe mesmo sem nenhum sender nosso: um espectador
    // puro tem rows vazio e e justamente quem precisa deste painel.
    const rxHtml = !rxRows.length ? '' : `
      <h4 class="stats-subtitle">${t('diag.recebendo')}</h4>
      <table class="stats-table">
        <tr><th>${t('diag.colDe')}</th><th>fps</th><th>${t('diag.resolucao')}</th><th>${t('diag.colPerda')}</th><th>${t('diag.colTravadas')}</th><th>buffer</th></tr>
        ${rxRows.map((r) => `
          <tr>
            <td>${esc(r.name)}</td>
            <td>${r.fps ?? '-'}</td>
            <td>${r.width != null && r.height != null ? `${r.width}x${r.height}` : '-'}</td>
            <td class="${r.loss != null && r.loss > 1 ? 'warn-text' : ''}">${r.loss != null ? `${r.loss.toFixed(2)}%` : '-'}</td>
            <td class="${r.freezeCount > 0 ? 'warn-text' : ''}">${r.freezeCount ?? '-'}</td>
            <td>${r.bufferMs != null ? `${r.bufferMs.toFixed(0)} ms` : '-'}</td>
          </tr>`).join('')}
      </table>`;

    if (!rows.length) {
      ui.settings.setStatsHtml(
        rxHtml || `<div class="stat"><span>${t('diag.enviandoPra')}</span><b>${t('diag.zeroPessoas')}</b></div>`
      );
      return;
    }

    const totalMbps = rows.every((r) => r.mbps != null) ? rows.reduce((sum, r) => sum + r.mbps, 0) : null;
    const encodeMsRows = rows.filter((r) => r.msPerFrame != null);
    const totalEncodeMs = encodeMsRows.reduce((sum, r) => sum + r.msPerFrame, 0);
    const anySoftware = rows.some((r) => isSoftwareEncoder(r.encoder));
    const allHardware = rows.every((r) => encodehealth.encoderType(r.encoder) === 'hardware');
    const budget = autoquality.budgetMsFor(qualityFor(rows[0].kind).fps);
    const first = rows[0];

    const bwRows = rows.filter((r) => r.availableBps != null);
    const minAvailableBps = bwRows.length ? Math.min(...bwRows.map((r) => r.availableBps)) : null;
    const targetBitrate = qualityFor(rows[0].kind).bitrate;

    const summary = `
      <div class="stat"><span>${t('diag.enviandoPra')}</span><b>${t('diag.senders', { n: rows.length })}</b></div>
      <div class="stat"><span>${t('diag.resolucao')}</span><b>${
        first.width != null && first.height != null ? `${first.width}x${first.height}` : '-'
      }</b></div>
      <div class="stat"><span>${t('diag.saidaTotal')}</span><b>${
        totalMbps != null ? `${totalMbps.toFixed(1)} Mbps` : '-'
      }</b></div>
      <div class="stat"><span>codec</span><b>${esc(first.codec || '-')}</b></div>
      <div class="stat"><span>encoder</span><b class="${anySoftware ? 'warn-text' : allHardware ? 'good' : ''}">${
        t(anySoftware ? 'diag.encoderSoftwareCpu' : allHardware ? 'diag.encoderHardware' : 'diag.encoderDesconhecido')
      }</b></div>
      <div class="stat"><span>${t('diag.encodeSomado')}</span><b class="${
        encodeMsRows.length && totalEncodeMs > budget ? 'warn-text' : 'good'
      }">${encodeMsRows.length === rows.length ? `${totalEncodeMs.toFixed(1)} / ${budget.toFixed(1)} ms` : '-'}</b></div>
      <div class="stat"><span>${t('diag.bandaMinimaConexao')}</span><b class="${
        minAvailableBps != null && minAvailableBps < targetBitrate ? 'warn-text' : ''
      }">${minAvailableBps != null ? `${(minAvailableBps / 1_000_000).toFixed(1)} Mbps` : '-'}</b></div>`;

    const body = rows
      .map((r) => {
        const software = isSoftwareEncoder(r.encoder);
        const dropped = r.framesEncoded != null && r.framesSent != null
          ? Math.max(r.framesEncoded - r.framesSent, 0) : null;
        return `<tr>
          <td>${esc(r.name)}<span class="stats-kind">${t(r.kind === 'camera' ? 'diag.kindCamera' : 'diag.kindTela')}</span></td>
          <td class="${r.fps == null ? '' : r.fps >= 50 ? 'good' : 'warn-text'}">${
            r.fps != null ? Math.round(r.fps) : '-'
          }${
            r.captureFps != null ? `<span class="stats-kind">cap ${Math.round(r.captureFps)}</span>` : ''
          }</td>
          <td class="${r.msPerFrame != null && r.msPerFrame > budget ? 'warn-text' : ''}">${
            r.msPerFrame != null ? `${r.msPerFrame.toFixed(1)} ms` : '-'
          }</td>
          <td class="${software ? 'warn-text' : ''}">${esc(r.encoder || '-')}${
            r.powerEfficient === false ? `<span class="stats-kind">${t('diag.naoEficiente')}</span>` : ''
          }</td>
          <td>${r.mbps != null ? r.mbps.toFixed(1) : '-'}</td>
          <td>${r.rtt != null ? `${Math.round(r.rtt)} ms` : '-'}</td>
          <td class="${r.fractionLost != null && r.fractionLost > 0.01 ? 'warn-text' : ''}">${
            r.fractionLost != null ? `${(r.fractionLost * 100).toFixed(2)}%` : '-'
          }</td>
          <td class="${dropped ? 'warn-text' : ''}">${dropped ?? '-'}</td>
        </tr>`;
      })
      .join('');

    const limited = rows.filter((r) => r.limitation);
    const limitWarn = limited.length
      ? `<div class="stat-warn">${t('diag.limitadoPor')} ${limited
          .map((r) => `${esc(r.name)} — ${LIMITATION_LABELS[r.limitation] ? t(LIMITATION_LABELS[r.limitation]) : esc(r.limitation)}`)
          .join('; ')}</div>`
      : '';

    ui.settings.setStatsHtml(`${summary}
      <table class="stats-table">
        <thead><tr><th>${t('diag.colPessoa')}</th><th>fps</th><th>encode</th><th>encoder</th><th>Mbps</th><th>rtt</th><th>${t('diag.colPerdaRede')}</th><th>${t('diag.colPerdidos')}</th></tr></thead>
        <tbody>${body}</tbody>
      </table>
      ${limitWarn}
      ${rxHtml}`);
  }

  // O aviso so aparece com mais de um sender de TELA ativo: com um sender so,
  // encoder de software e desconfortavel mas nao e o problema que a spec
  // persegue -- e a queda silenciosa por estouro do limite de sessoes do
  // NVENC. Linhas de camera ficam de fora: a camera e sempre VP8/libvpx,
  // entao conta-la faria o aviso aparecer pra qualquer um com a webcam
  // ligada e um espectador so.
  function updateEncoderWarning(rows) {
    const screen = rows.filter((r) => parseKind(r.kind).baseKind === 'screen');
    const software = screen.filter((r) => isSoftwareEncoder(r.encoder));
    const next =
      software.length && screen.length > 1
        ? t('aviso.encoderSoftwareDetalhe')
        : '';
    if (next === encoderWarning) return;
    encoderWarning = next;
    renderHostWarning();
  }

  // Fim do boot do renderer: so chega aqui se todo o corpo acima executou sem
  // lancar, a versao do app respondeu pelo IPC e a primeira consulta de rede
  // terminou (a continuacao dela tambem e boot). O smoke de abertura
  // (src/main/smoke.js) espera este marcador; nada no app le o atributo.
  void Promise.all([appVersionReady, primeiraRede]).then(() => {
    window.GoLive.boasVindas.init({
      doc: document, storage: localStorage, bridge: window.golive, clipboard: navigator.clipboard, t,
    });
    document.documentElement.dataset.golivePronto = '1';
  });
})();
