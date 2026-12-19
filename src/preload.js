/*
 * Ponte entre o processo principal e a pagina. Mantem contextIsolation
 * ligado: o renderer so enxerga as tres funcoes abaixo, nada de Node.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('golive', {
  /** Idioma desta janela. Sincrono de proposito: i18n le isto antes de
   * qualquer texto ser montado. */
  idioma: ipcRenderer.sendSync('i18n:get'),
  /** Grava 'auto' | 'pt-BR' | 'en' | 'es'. Quem chama decide quando recarregar. */
  setIdioma: (preferencia) => ipcRenderer.invoke('i18n:set', preferencia),

  /** Lista telas e janelas capturaveis, com thumbnail em data URL. Aceita
   * um filtro de tipos (['screen'] | ['window']) pra buscar em duas etapas
   * e nao segurar o dialogo esperando o lote todo. */
  listSources: (types) => ipcRenderer.invoke('sources:list', types),

  /** Define qual fonte o getDisplayMedia vai devolver e o modo de audio
   * ('none' | 'system' | 'device'). */
  selectSource: (id, audioMode) =>
    ipcRenderer.invoke('sources:select', { id, audioMode }),

  /** Sobe o servidor de sinalizacao embutido e devolve o endereco pronto.
   * Aceita { name, advertise } e, numa migracao, os seeds opcionais { roomId,
   * pin, initialTransferredTo, initialBans, initialChatHistory, initialMesa }
   * para retomar uma sala existente em vez de criar uma sala nova do zero. */
  hostRoom: (payload) => ipcRenderer.invoke('room:host', payload),

  /** Informa ao main se a janela esta dentro de uma sala. */
  setRoomActive: (active) => ipcRenderer.send('room:active', active),

  /** Log da sala (src/main/logsala.js): `pegar` devolve o proximo lote das
   * linhas deste PC para mandar; `gravar` escreve o lote que chegou de outro
   * membro; `eu` informa nome e id deste PC na sala. */
  logSala: {
    pegar: () => ipcRenderer.invoke('logsala:pegar'),
    gravar: (lote) => ipcRenderer.send('logsala:gravar', lote),
    eu: (info) => ipcRenderer.send('logsala:eu', info),
  },

  /** A conexao com a sala caiu: o main roda a serie de diagnostico
   * (src/main/quedadiag.js) ate { host, port }. */
  diagQueda: (info) => ipcRenderer.send('net:diag-queda', info),

  /** Informa ao main o estado que decide o powerSaveBlocker (P5): dentro da
   * sala, transmitindo, assistindo algum tile. O main decide (shouldKeepAwake
   * em src/main/awake.js) e liga/desliga o bloqueio de suspensao. */
  setKeepAwake: (state) => ipcRenderer.send('power:keep-awake', state),
  setPrioridadeGpu: (ligada) => ipcRenderer.send('gpu:prioridade', ligada),

  /** Derruba a sala hospedada localmente: para o anuncio UDP e fecha o
   * servidor de sinalizacao embutido. Chamado quando o host sai da propria
   * sala, pra ela nao ficar pendurada em "Ao vivo agora" pros outros. */
  stopHosting: () => ipcRenderer.invoke('room:unhost'),
  // Cancela uma tentativa de migracao que perdeu a vez. Diferente de sair da
  // propria sala, nao avisa migracao para ninguem: o servidor novo ainda nao
  // pode virar uma sala concorrente.
  abortHosting: () => ipcRenderer.invoke('room:abort-host'),

  /** Nova tentativa de liberar a porta da sala no firewall do Windows
   * (re-dispara o pedido de elevacao). Usado pelo botao "Permitir acesso
   * à rede" quando a liberacao automatica ao criar a sala falhou. Devolve
   * { ok: true } ou { ok: false, manualCommand?, error? }. */
  retryFirewall: () => ipcRenderer.invoke('firewall:retry'),

  /** Endereco desta maquina na rede virtual (radmin > tailscale > lan), pro
   * lobby mostrar antes mesmo de existir uma sala. Devolve
   * { address, kind, iface } ou null se nao houver interface IPv4 externa. */
  getNetworkAddress: () => ipcRenderer.invoke('network:address'),

  /** Força um novo ciclo de descoberta: fecha e reabre o socket UDP,
   * limpando salas conhecidas, e reanuncia a sala hospedada se havia uma
   * sendo anunciada. */
  refreshDiscovery: () => ipcRenderer.invoke('discovery:refresh'),

  /** Inicia ou para o beacon curto que avisa os membros de uma sala migrada
   * onde o novo anfitriao esta escutando. Chamado so durante a migracao. */
  startMigrationBeacon: (payload) => ipcRenderer.invoke('room:migrate-beacon:start', payload),
  stopMigrationBeacon: () => ipcRenderer.invoke('room:migrate-beacon:stop'),

  /** Tenta um TCP cru em host:porta (a sala de quem caiu) e devolve
   * 'open' | 'refused' | 'timeout' | 'unreachable' | 'error'. So 'refused'
   * (ECONNREFUSED) prova que o PC esta la e o app do lider nao. */
  checkTcpPort: (host, port) => ipcRenderer.invoke('net:tcp-check', { host, port }),

  /** Recebe beacons de migracao da rede; o renderer filtra pela sala atual. */
  onMigrationBeacon: (callback) =>
    ipcRenderer.on('room-migrate:discovered', (_event, beacon) => callback(beacon)),

  /** Assina a lista de salas descobertas na rede via broadcast UDP. Chamado
   * sempre que a lista muda (nova sala anunciada, sala expirou). */
  onRoomsDiscovered: (callback) =>
    ipcRenderer.on('rooms:discovered', (_event, rooms) => callback(rooms)),

  /** Liga/desliga o fullscreen real da janela do app (nao so o tile dentro
   * dela). */
  setFullScreen: (enabled) => ipcRenderer.invoke('window:setFullScreen', enabled),

  /** Avisa quando o fullscreen da janela muda por qualquer via -- inclusive
   * Esc ou controles nativos do SO, que nao passam pelo nosso botao. */
  onFullScreenChange: (callback) =>
    ipcRenderer.on('window:fullscreen-changed', (_event, enabled) => callback(enabled)),

  /** Avisa quando a janela e minimizada/restaurada (ou escondida/mostrada).
   * O renderer usa isso pra parar de pintar o que ninguem esta vendo --
   * sem tocar na captura nem no encode, que rodam no processo de GPU. */
  onWindowVisibilityChange: (callback) =>
    ipcRenderer.on('window:visibility-changed', (_event, visible) => callback(visible)),

  onSpyBack: (callback) => ipcRenderer.on('spy:back', () => callback()),
  /** Uma janela Espiar fechou (o nome dela, golive-espiar-N): o main confirma, venha o fim de onde vier. */
  onSpyClosed: (callback) => ipcRenderer.on('spy:closed', (_event, nome) => callback(String(nome || ''))),

  /** Atalhos globais disparados pelo processo principal (funcionam com a
   * janela atras do jogo). Hoje so 'toggle-pause'. */
  onShortcut: (callback) =>
    ipcRenderer.on('shortcut:toggle-pause', () => callback('toggle-pause')),

  /** PID "raiz" do Discord rodando agora, ou 0 se nao estiver rodando ou o
   * addon nativo nao estiver disponivel (so existe no Windows). */
  findDiscordPid: () => ipcRenderer.invoke('audio:findDiscordPid'),

  /** PID dono da janela de um id de fonte do listSources (so faz sentido
   * pra fontes "window:..."; devolve 0 pra fontes de tela inteira). */
  pidForSource: (sourceId) => ipcRenderer.invoke('audio:pidForSource', sourceId),

  /** PID do proprio GoLive (processo principal), ou 0 se o addon nativo nao
   * estiver disponivel. Usado pra excluir o audio que o proprio GoLive
   * reproduz (voz/tela dos outros participantes) da captura de sistema --
   * sem isso, esse audio reproduzido entra na captura e volta pros outros,
   * criando um eco/loop quando duas pessoas compartilham tela e se ouvem. */
  getOwnPid: () => ipcRenderer.invoke('audio:getOwnPid'),

  /** PIDs de todo processo com audio tocando agora no dispositivo de saida
   * padrao. Devolve { ok, items/error }; [] em items e silencio valido. Base do
   * modo "lista de inclusao" usado ao compartilhar a tela SEM incluir o
   * Discord (ver startShare em app.js). */
  listAudioRenderPids: () => ipcRenderer.invoke('audio:listRenderPids'),

  /** Snapshot de processos: { ok: true, items: [{ pid, ppid, name }] }, ou
   * { ok: false, error } se a API falhar. Usado junto com
   * listAudioRenderPids pra montar a arvore do Discord/GoLive e filtrar a
   * lista de inclusao. */
  listProcessNames: () => ipcRenderer.invoke('audio:listProcessNames'),

  /** Inicia uma captura de audio nativa (WASAPI Process Loopback) por
   * processo. `exclude: true` = sistema inteiro MENOS esse processo (e
   * filhos); `exclude: false` = SO esse processo. Devolve
   * { ok, captureId } ou { ok: false, error }. Os chunks de audio chegam
   * via onAudioChunk ate stopProcessAudioCapture ser chamado. */
  startProcessAudioCapture: (pid, exclude) => ipcRenderer.invoke('audio:startCapture', { pid, exclude }),

  /** Para uma captura iniciada com startProcessAudioCapture. */
  stopProcessAudioCapture: (captureId) => ipcRenderer.invoke('audio:stopCapture', captureId),

  /** Falha terminal posterior a ativacao: (captureId, error). Devolve funcao
   * que remove a inscricao para nao deixar callbacks depois do teardown. */
  onProcessAudioEnded: (callback) => {
    const listener = (_event, captureId, error) => callback(captureId, error);
    ipcRenderer.on('audio:ended', listener);
    return () => ipcRenderer.removeListener('audio:ended', listener);
  },

  /** PCM float32 entrelacado de uma captura ativa pelo caminho antigo, no main (a do servico de audio manda
   * o PCM pela porta 'golive:audio-porta', direto a worklet):
   * (captureId, samples: Float32Array, channels: number, sampleRate: number) => void. */
  onAudioChunk: (callback) =>
    ipcRenderer.on('audio:chunk', (_event, captureId, samples, channels, sampleRate) =>
      callback(captureId, samples, channels, sampleRate)
    ),

  /** Status do updater:
   * { status, manual, version?, progress?, message?, reason? }, status em
   * 'checking' | 'available' | 'not-available' | 'downloading' |
   * 'downloaded' | 'error'. `manual` diz se o ciclo partiu do botao de
   * buscar. Em 'error', `message` e a mensagem crua do electron-updater (vai
   * pro log) e `reason` e um codigo estavel do motivo -- 'release-incompleto'
   * | 'sem-release' | 'sem-rede' | 'limite' | 'feed-quebrado' -- que o
   * renderer traduz pro toast; ausente quando o erro nao e conhecido. */
  onUpdateStatus: (callback) =>
    ipcRenderer.on('update:status', (_event, payload) => callback(payload)),

  /** Dispara uma busca manual por atualizacao (nao baixa nada). */
  checkForUpdates: () => ipcRenderer.invoke('update:check'),

  /** Comeca a baixar a atualizacao ja detectada (botao "Reiniciar e
   * instalar"). O progresso chega pelos eventos 'downloading'. */
  downloadUpdate: () => ipcRenderer.invoke('update:download'),

  /** Versao desta instalacao (ex: '0.1.6'). */
  getVersion: () => ipcRenderer.invoke('app:version'),

  /** Janelas "Spotify Jam" e "Link" da Mesa: abre o link no navegador
   * padrao. `tipo` e 'jam' ou 'link'; o processo principal confere o formato
   * (src/main/linksexternos.js, linkDaMesa). Devolve { ok } ou
   * { ok: false, reason: 'recusado' | 'rapido' | 'falhou' | 'origem' }. */
  abrirLinkDaMesa: (tipo, url) => ipcRenderer.invoke('mesa:abrir-link', { tipo, url }),

  /** Ajuda e apoio: apenas os identificadores 'sugestoes' e 'paypal'. */
  abrirApoio: (id) => ipcRenderer.invoke('comunidade:abrir', id),

  /** Abre a pasta de logs desta instalacao no explorador de arquivos, pra
   * mandar pra quem for investigar um bug depois. */
  openLogsFolder: () => ipcRenderer.invoke('logs:openFolder'),

  /** Janela transparente que desenha rabiscos e reacoes da sala na tela REAL
   * de quem esta compartilhando. `startAnnotOverlay` devolve `{ ok: true }` ou
   * `{ ok: false, reason }` -- 'window' quando a fonte e uma janela (nao da
   * pra acompanhar o retangulo dela) e 'display' quando o monitor sumiu
   * entre a escolha e o ao vivo. */
  startAnnotOverlay: () => ipcRenderer.invoke('overlay:start'),
  stopAnnotOverlay: () => ipcRenderer.invoke('overlay:stop'),
  /** Uma op de anotacao (a mesma que o app aplica no proprio deposito). */
  sendAnnotOverlayOp: (payload) => ipcRenderer.invoke('overlay:op', payload),
  /** Lousa inteira -- pra janela que nasce com a transmissao ja rabiscada. */
  sendAnnotOverlayLoad: (payload) => ipcRenderer.invoke('overlay:load', payload),
  /** Efeito efemero (laser ou reacao) da tela real, sem estado persistente. */
  sendFxOverlay: (payload) => ipcRenderer.invoke('overlay:fx', payload),

  /** Controles da janela sem moldura (Windows). `platform` deixa o renderer
   * decidir se mostra a faixa propria ou deixa a barra nativa (macOS/Linux).
   * `onMaximizeChange` troca o icone do botao maximizar/restaurar. */
  win: {
    platform: process.platform,
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
    close: () => ipcRenderer.send('window:close'),
    show: () => ipcRenderer.send('window:show'),
    onMaximizeChange: (callback) =>
      ipcRenderer.on('window:maximize-changed', (_event, isMax) => callback(isMax)),
  },

  /** Video nativo (P2.6, src/main/videonativo/ipc.js). Os quadros chegam por uma MessagePort que o
   * main manda na primeira sessao recebida; ela e repassada a pagina por window.postMessage
   * ('golive:nativo-porta'), porque a porta nao atravessa o contextBridge. */
  nativo: {
    habilitado: () => ipcRenderer.invoke('nativo:habilitado'),
    iniciarEnvio: (op) => ipcRenderer.invoke('nativo:iniciar-envio', op),
    novaSessao: (peerId) => ipcRenderer.invoke('nativo:nova-sessao', peerId),
    resposta: (r) => ipcRenderer.invoke('nativo:resposta', r),
    fimEnvio: (sessao, motivo) => ipcRenderer.invoke('nativo:fim-envio', { sessao, motivo }),
    pararEnvio: () => ipcRenderer.invoke('nativo:parar-envio'),
    esquecerPeers: () => ipcRenderer.invoke('nativo:esquecer-peers'),
    pausar: (pausado) => ipcRenderer.invoke('nativo:pausar', pausado),
    aceitarOferta: (o) => ipcRenderer.invoke('nativo:aceitar-oferta', o),
    fimRecepcao: (sessao, motivo) => ipcRenderer.invoke('nativo:fim-recepcao', { sessao, motivo }),
    onEvento: (callback) => ipcRenderer.on('nativo:evento', (_event, e) => callback(e)),
  },
});

// A MessagePort dos quadros (nativo:porta) nao passa pelo contextBridge: vai para o mundo da pagina
// por postMessage, que transfere a porta junto.
ipcRenderer.on('nativo:porta', (evento) => {
  window.postMessage('golive:nativo-porta', '*', evento.ports);
});

// A MessagePort de uma captura de som no servico de audio (src/main/audioservico.js), pelo mesmo caminho: a
// pagina a entrega a AudioWorklet da captura, e o PCM deixa de passar por esta thread.
ipcRenderer.on('audio:porta', (evento, dados) => {
  window.postMessage({ tipo: 'golive:audio-porta', captureId: dados && dados.captureId }, '*', evento.ports);
});
