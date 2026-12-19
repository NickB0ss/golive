/*
 * Processo principal do Electron.
 *
 * Responsabilidades:
 *   1. Ligar as flags do Chromium que liberam encoder de hardware pro WebRTC.
 *   2. Listar as telas/janelas disponiveis pro renderer montar o seletor.
 *   3. Atender o pedido de getDisplayMedia devolvendo a fonte escolhida
 *      junto com o audio do sistema (loopback, so funciona no Windows).
 */

const { app, BrowserWindow, desktopCapturer, session, ipcMain, screen, shell, globalShortcut, powerMonitor, powerSaveBlocker, crashReporter, net, Menu, MessageChannelMain, utilityProcess } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { clampBounds, parseStoredBounds, posicaoLivre } = require('./main/spywin');
const { normalizarConsoleMessage } = require('./main/consolelog');
const { aplicarFlagsChromium } = require('./main/chromiumflags');
const { runtimeInfo } = require('./main/runtime-info');
const smoke = require('./main/smoke');
const { linkDeApoio } = require('./shared/comunidade');

// Smoke de abertura (scripts/smoke-app.js): ramo ANTES do lock e de qualquer
// efeito colateral deste arquivo. Abre a pagina real numa janela escondida com
// perfil temporario e sai; nao sobe sala, descoberta, firewall nem atualizador.
// Ver o cabecalho de src/main/smoke.js para o que ele valida e o que nao.
if (process.argv.includes(smoke.FLAG)) {
  smoke.run({ electron: { app, BrowserWindow, ipcMain, session, net }, argv: process.argv, rootDir: __dirname });
  return;
}

// So pode existir UM GoLive rodando por maquina: dois processos tentando abrir
// o mesmo servidor de sinalizacao/porta, escutar a mesma descoberta UDP e
// registrar o mesmo atalho global e receita pra sala fantasma e atalho que so
// funciona num dos dois. `requestSingleInstanceLock` tem que ser a PRIMEIRA
// coisa do arquivo, antes de qualquer commandLine.appendSwitch ou outro side
// effect -- se perder a lock, so falta sair.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

app.setAppUserModelId('com.golive.lan');

// TODAS as features do Chromium tem que sair daqui, numa lista so:
// appendSwitch('enable-features', ...) chamado duas vezes NAO soma -- a
// segunda chamada sobrescreve a primeira, em silencio.
//
// Uma feature que nao existe nesta versao do Chromium tambem e ignorada em
// silencio -- parece que funcionou. Os nomes de WGC abaixo mudaram de nome
// e de granularidade entre versoes; no Chromium 128 (Electron 32.3.3) eles
// foram VERIFICADOS em 2026-09-12: com --enable-logging --v=1 o log mostra
// `DesktopCaptureOptions: ... allow_wgc_screen_capturer: 1,
// allow_wgc_window_capturer: 1`, e a captura de monitor entregou ~32 fps
// numa area de trabalho parada. Na mesma maquina o caminho DXGI nem sobe
// ("Cannot initialize any DxgiOutputDuplicator instance" nos adaptadores
// 1 e 2 -- ha duas RTX 3060 com LUIDs diferentes), entao ali o app depende
// do WGC, que depende da composicao do DWM: jogo em tela cheia exclusiva
// pode deixar a captura sem quadros (track em mute/unmute). Ao subir o
// Electron, reconfirmar. Como confirmar qual capturador esta em uso:
//   1. rodar com --enable-logging --v=1 e procurar WgcCapturerWin no log
//      (o caminho lento aparece como ScreenCapturerWinGdi/WindowCapturerWinGdi);
//   2. teste decisivo: compartilhar uma janela de jogo em fullscreen
//      exclusivo -- GDI devolve tela preta, WGC devolve imagem.
// Ver a spec de 2026-08-23, F1.2.
// As features sobem logo depois do logger: se o Electron alterar os nomes
// sensiveis a maiusculas, a checagem deixa evidencia no arquivo de log.
app.commandLine.appendSwitch('force_high_performance_gpu');
// Log de 2026-08-29: duas maquinas NVIDIA (RTX 3060, GTX 1650) com driver
// recente, e getGPUFeatureStatus devolve video_encode/video_decode/
// gpu_compositing todos "disabled_software" -- a GPU nao esta sendo usada
// pra nada, entao a tela codifica sempre em OpenH264. Sem essa flag o
// Chromium respeita a propria blocklist de driver; com ela, tenta o
// caminho de hardware assim mesmo. Se a maquina realmente nao aguentar, o
// pior caso e o que ja acontece hoje (cai pro software).
app.commandLine.appendSwitch('ignore-gpu-blocklist');
// Sem isso o Chromium derruba o framerate quando a janela nao esta em foco.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

/** Fonte de captura escolhida no seletor do renderer. */
let selectedSourceId = null;
/** Modo de audio pro getDisplayMedia: 'none' | 'system'. So usado quando o
 * renderer decide usar o loopback de sistema padrao do Electron (ver
 * startShare em app.js) -- a captura por processo (excluir/incluir o
 * Discord, ou audio so de uma janela) roda por fora, via o addon nativo. */
let audioMode = 'system';
// Janelas Espiar abertas: uma por tile espiado (12/2026; antes era uma so). O renderer limita a quantas
// (espiar.js, SPY_MAX); o main confere o mesmo teto ao criar.
const spyWins = new Set();
const SPY_MAX_JANELAS = 4;
let spyBoundsTimer = null;
// O renderer da a cada janela um nome proprio (golive-espiar-N); 'golive-espiar' e o nome de antes.
const NOME_JANELA_ESPIAR = /^golive-espiar(?:-\d{1,9})?$/;
const ehJanelaEspiar = (frameName) => NOME_JANELA_ESPIAR.test(String(frameName || ''));

function spyFallbackBounds() {
  const workArea = screen.getPrimaryDisplay().workArea;
  return { x: workArea.x + workArea.width - 376, y: workArea.y + workArea.height - 242, width: 360, height: 202 };
}

function spyBoundsPath() {
  return path.join(app.getPath('userData'), 'espiar-janela.json');
}

function loadSpyBounds() {
  const fallback = spyFallbackBounds();
  try {
    const stored = parseStoredBounds(fs.readFileSync(spyBoundsPath(), 'utf8'));
    return clampBounds(stored, screen.getAllDisplays(), fallback);
  } catch {
    return fallback;
  }
}

/** Onde a proxima Espiar nasce: a geometria salva, ou a vaga mais proxima dela se ja houver uma la. */
function spyBoundsForNew() {
  const abertas = [...spyWins].filter((w) => !w.isDestroyed()).map((w) => w.getBounds());
  return posicaoLivre(loadSpyBounds(), abertas, screen.getAllDisplays(), spyFallbackBounds());
}

function saveSpyBounds(spyWin) {
  if (!spyWin || spyWin.isDestroyed()) return;
  try {
    fs.writeFileSync(spyBoundsPath(), JSON.stringify(spyWin.getBounds()), 'utf8');
  } catch (err) {
    logger.error('espiar: nao salvou geometria:', err?.message || err);
  }
}

function destroySpyWindows() {
  clearTimeout(spyBoundsTimer);
  spyBoundsTimer = null;
  for (const spyWin of spyWins) if (!spyWin.isDestroyed()) spyWin.destroy();
  spyWins.clear();
}

/** Addon nativo (WASAPI Process Loopback) pra capturar/excluir o audio de
 * um processo especifico (ex: incluir/excluir o Discord do que e
 * compartilhado). So existe no Windows com o addon compilado -- em
 * qualquer outra situacao fica null e a feature correspondente vira no-op
 * (o renderer cai pro loopback de sistema normal). */
let audioAddon = null;
/** Guardado pra logar depois que o logger existir (setupLogger roda mais
 * abaixo) -- se o addon nao carregou, e crucial que isso fique registrado:
 * a falha e completamente silenciosa pro usuario (a UI nao acusa nada, so
 * "incluir o som do Discord" e o eco/loop de audio entre duas pessoas
 * compartilhando tela param de funcionar direito). Ver a auditoria de
 * 2026-08-27, item C2 -- um build empacotado sem o .node cai exatamente
 * aqui, sem avisar ninguem. */
let audioAddonLoadError = null;
try {
  audioAddon = require(path.join(__dirname, '..', 'build', 'Release', 'golive_audio.node'));
} catch (err) {
  audioAddon = null;
  audioAddonLoadError = err;
}
/** captureId -> captura em andamento: LoopbackCapture no main, ou {stop} da que roda no servico de audio. */
const activeCaptures = new Map();
/** captura nativa -> webContents que a pediu (pra limpar quando a pagina some). */
const capturaDonos = new WeakMap();
let nextCaptureId = 1;

const { criarSlotOverlay } = require('./main/overlayslot');

let win = null;
/** Dono da janela transparente que desenha os rabiscos da sala na tela REAL
 * de quem esta compartilhando (`overlaySlot.janela`). Nasce so quando a
 * transmissao e de uma TELA inteira com anotacao ligada -- ver
 * createOverlayWindow e src/main/overlayslot.js. */
const overlaySlot = criarSlotOverlay({
  destruir: (janela) => {
    if (!janela.isDestroyed()) janela.destroy();
  },
});
/** `Map<sourceId, displayId>` montado a cada `sources:list`. E o unico jeito
 * honesto de saber que monitor cobrir: o `<n>` de `screen:<n>:0` nao e o id
 * de display do Electron (ver src/main/overlay.js). */
let sourceDisplays = new Map();
/** Display da fonte escolhida agora, ou null se for janela. */
let selectedDisplayId = null;
/** Controle do auto-updater, preenchido em whenReady (so em build empacotado). */
let updater = null;
/** Janela de carregamento da abertura (ver src/main/boot.js). Existe so
 * entre app.whenReady e a liberacao do app -- nunca depois. */
let splashWin = null;
/** Maquina de estados da abertura, criada junto da splash. */
let bootController = null;
/** setInterval da checagem periodica em segundo plano (pos-liberacao). */
let periodicUpdateTimer = null;
/** Ultima versao vista em 'available' antes da janela principal existir --
 * repassada pra ela assim que carrega, pra o botao de atualizar do lobby
 * nascer aceso mesmo se o boot liberou por timeout/erro no meio do download
 * (ver releaseApp). Null quando nao ha nenhuma vista, ou quando ja foi
 * baixada (instalar torna a pergunta "tem atualizacao?" sem sentido). */
let sawUpdateAvailable = null;
/** Estado confirmado pelo renderer para impedir instalacao dentro da sala. */
let roomActive = false;

/** Ultimo estado de sala que o renderer reportou pro powerSaveBlocker (P5).
 * inRoom/sharing/watching -- ver src/main/awake.js pra decisao pura. */
let keepAwakeState = { inRoom: false, sharing: false, watching: false };
/** Id do powerSaveBlocker em andamento, ou null. Guardado pra nunca iniciar
 * dois (start acumula bloqueios independentes -- so o stop com o id certo
 * libera). */
let keepAwakeBlockerId = null;

/** Aplica a decisao de shouldKeepAwake ao estado atual, iniciando ou parando
 * o blocker so quando muda (idempotente). */
function applyKeepAwake() {
  const deve = shouldKeepAwake(keepAwakeState);
  prioridadeGpu.definirAtivo(deve);
  const ligado = keepAwakeBlockerId !== null;
  if (deve && !ligado) {
    keepAwakeBlockerId = powerSaveBlocker.start('prevent-display-sleep');
  } else if (!deve && ligado) {
    powerSaveBlocker.stop(keepAwakeBlockerId);
    keepAwakeBlockerId = null;
  }
}

/** Libera o blocker incondicionalmente -- janela fechou ou renderer caiu, e
 * o estado que o renderer mandou por ultimo nao e mais confiavel. */
function forceStopKeepAwake() {
  keepAwakeState = { inRoom: false, sharing: false, watching: false };
  prioridadeGpu.definirAtivo(false);
  if (keepAwakeBlockerId !== null) {
    powerSaveBlocker.stop(keepAwakeBlockerId);
    keepAwakeBlockerId = null;
  }
}

// Segunda tentativa de abrir o app: em vez de deixar o SO iniciar outro
// processo (que ia falhar tentando reusar porta/UDP), o Electron dispara isto
// no processo original. So resta trazer a janela existente pra frente -- a
// principal se ja existir, senao a de carregamento.
app.on('second-instance', () => {
  const target = win && !win.isDestroyed() ? win : (splashWin && !splashWin.isDestroyed() ? splashWin : null);
  if (!target) return;
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
});

const { createSignalingServer, normalizeRoomName } = require('../server/signaling-core');
const { pickAddress } = require('./main/network');
const { ensureFirewallRule } = require('./main/firewall');
const { registrarVideoNativo } = require('./main/videonativo/ipc');
const { findFreeServer } = require('./main/ports');
const { comPrazo, PRAZO_ESGOTADO } = require('./main/prazo');
const { removerMenuPadrao } = require('./main/menu');
const { pararCapturasDe, criarLimpezaDaPagina, navegacaoDescartaPagina } = require('./main/limpezajanela');
const { checkTcpPort } = require('./main/tcpcheck');
const { createDiscovery } = require('./main/discovery');
const { criarVigiaMemoria, INTERVALO_MS: MEMORIA_INTERVALO_MS } = require('./main/memdiag');
const { resolveRoomPin, resolveRoomMesa } = require('./main/roomhost');
const { setupAutoUpdater } = require('./main/updater');
const { createBootUpdater } = require('./main/boot');
const { createUpdatePolicy } = require('./main/update-policy');
/** Politica que impede `downloaded` tardio do boot de instalar apos liberar. */
const updatePolicy = createUpdatePolicy();
const { setupLogger } = require('./main/logger');
const { criarLogSala } = require('./main/logsala');
const { criarDiagQueda, motivoDaQueda } = require('./main/quedadiag');
const { criarVigiaTrava, cronometrar } = require('./main/travadiag');
const { thumbnailDataUrl } = require('./main/thumbs');
const { mergeSourceDisplays, boundsFor } = require('./main/overlay');
const { friendlySourceNames } = require('./main/sourcename');
const { pickDisplayMediaStreams, replyOnce } = require('./main/displaymedia');
const { shouldKeepAwake } = require('./main/awake');
const { criarPrioridadeGpu, lerModo: lerModoPrioridadeGpu } = require('./main/gpupriority');
const { criarServicoAudio } = require('./main/audioservico');
const { canNavigateTo } = require('./main/navigation');
const { linkParaNavegador, linkDaMesa } = require('./main/linksexternos');
const origemLocal = require('./main/origem');
const idiomaApp = require('./main/idioma');
const i18n = require('./renderer/i18n');

// A janela principal (e a Espiar, que ela abre) vem de http://localhost,
// servido sem socket por src/main/origem.js: o YouTube recusa embed de
// pagina sem Referer (erro 153) e a Twitch exige `parent`. GOLIVE_ORIGEM=file
// volta ao file:// de antes. Splash e rabisco continuam em file://.
// Ver docs/2026-09-24-spike-origem-local.md.
const RAIZ_RENDERER = path.join(__dirname, 'renderer');
const MODO_ORIGEM = origemLocal.escolherModo(process.env);
const ORIGEM_PRINCIPAL = origemLocal.origemDoModo(MODO_ORIGEM);
/** Resolve quando o localStorage da origem ja foi migrado (ou nao precisava). */
let origemPronta = Promise.resolve();

/** Trava cada renderer na sua pagina local e nao deixa popups herdarem IPC. */
function lockNavigation(webContents, allowedUrl) {
  webContents.on('will-navigate', (event, url) => {
    if (!canNavigateTo(url, allowedUrl)) event.preventDefault();
  });
}

// Criado cedo (antes de whenReady) pra pegar exceptions que acontecam
// durante a inicializacao tambem. app.getPath('userData') ja funciona
// aqui -- so depende do appId, fixado no topo deste arquivo via app info
// implicita do Electron.
const logger = setupLogger();
aplicarFlagsChromium(app.commandLine, logger);

// Log da sala (src/main/logsala.js): enquanto ha sala, cada linha deste log
// tambem vai para logs/sala/ e para a fila que o renderer manda aos outros.
const logSala = criarLogSala({ dir: logger.dir });
logger.assinar((linha) => logSala.registrar(linha));

// Diagnostico de queda (src/main/quedadiag.js): ping, MAC, porta, perfil de
// rede e regras de firewall a cada queda da sala, dos dois lados.
const diagQueda = criarDiagQueda({
  exec: require('util').promisify(require('child_process').execFile),
  checarTcp: (host, port) => checkTcpPort(host, port),
  log: (s) => logger.log(s),
});

function ipLocal(ip) {
  return typeof ip !== 'string' || ip.startsWith('127.') || ip === '::1';
}

// Prioridade de GPU/CPU dos processos do app enquanto ha video correndo (a
// mesma regra do keep-awake). Sem isto, um jogo com a GPU em 99% deixa a
// captura e o encode na fila atras dele. Ver src/main/gpupriority.js.
// Desligada por padrao (P0.3): a pessoa liga em Configuracoes > Diagnostico
// (IPC 'gpu:prioridade'). GOLIVE_PRIORIDADE_GPU, quando definida, manda sobre a
// opcao: =off desliga, =high liga, =realtime mede a classe mais alta.
const modoPrioridadeGpuAmbiente = lerModoPrioridadeGpu(process.env.GOLIVE_PRIORIDADE_GPU);
const prioridadeGpu = criarPrioridadeGpu({
  addon: audioAddon,
  listarProcessos: () => app.getAppMetrics(),
  pidPrincipal: () => {
    try {
      return win && !win.isDestroyed() ? win.webContents.getOSProcessId() : null;
    } catch {
      return null;
    }
  },
  logger,
  modo: modoPrioridadeGpuAmbiente || 'off',
});
// O crashpad precisa nascer antes do ready e antes de qualquer renderer; sem
// upload, ele so deixa os .dmp locais para a proxima investigacao.
try {
  crashReporter.start({ uploadToServer: false });
} catch (err) {
  logger.error('crashReporter local nao iniciou:', err?.message || err);
}

// Conta somente nomes e datas: abrir dump aqui pode vazar dados e atrasar boot.
function logCrashDumpsLocais() {
  let quantidade = 0;
  let maisRecente = null;
  const visitar = (diretorio, nivel) => {
    let entradas;
    try {
      entradas = fs.readdirSync(diretorio, { withFileTypes: true });
    } catch (err) {
      logger.error('crash dumps locais: leitura de diretorio falhou, seguindo boot:', err?.message || err);
      return;
    }
    for (const entrada of entradas) {
      const arquivo = path.join(diretorio, entrada.name);
      if (entrada.isDirectory() && nivel < 2) {
        visitar(arquivo, nivel + 1);
      } else if (entrada.isFile() && entrada.name.toLowerCase().endsWith('.dmp')) {
        try {
          const mtime = fs.statSync(arquivo).mtime;
          quantidade += 1;
          if (!maisRecente || mtime > maisRecente) maisRecente = mtime;
        } catch (err) {
          logger.error('crash dumps locais: leitura de arquivo falhou, seguindo boot:', err?.message || err);
        }
      }
    }
  };
  try {
    visitar(app.getPath('crashDumps'), 0);
    logger.log(`crash dumps locais: quantidade=${quantidade} maisRecente=${maisRecente ? maisRecente.toISOString() : '-'}`);
  } catch (err) {
    logger.error('crash dumps locais: caminho falhou, seguindo boot:', err?.message || err);
  }
}

logCrashDumpsLocais();
logger.log(`GoLive iniciando -- versao ${app.getVersion()}, log em ${logger.path}`);
logger.log('runtime:', JSON.stringify(runtimeInfo({ appVersion: app.getVersion(), packaged: app.isPackaged })));
if (audioAddonLoadError) {
  logger.error(
    'addon de audio nativo indisponivel -- "incluir o som do Discord" e a exclusao do audio do proprio GoLive vao ficar fora do ar:',
    audioAddonLoadError.message
  );
}
process.on('uncaughtException', (err) => logger.error('uncaughtException no main:', err?.stack || err));
process.on('unhandledRejection', (err) => logger.error('unhandledRejection no main:', err?.stack || err));

// Encerramento LIMPO deixa marca. E o par que faltava do log sincrono (ver
// o cabecalho de main/logger.js): nos logs de 2026-09-05 duas maquinas
// somem no meio de uma linha de diag e reaparecem num arquivo novo minutos
// depois. Sem uma linha de saida nao da pra distinguir "a pessoa fechou o
// app" de "o app morreu" -- e essa e a primeira pergunta em toda
// investigacao de crash. Com isto a regra de leitura vira uma so:
//
//     log que termina SEM 'encerrando' terminou em crash.
//
// before-quit e will-quit disparam os dois no mesmo encerramento; a
// primeira linha e a que interessa (a que sabe o motivo).
let encerrandoPor = null;
function logEncerramento(motivo) {
  if (encerrandoPor) return;
  encerrandoPor = motivo;
  logger.log(`encerrando: ${motivo}`);
}
app.on('before-quit', () => {
  logEncerramento('before-quit');
  // Best-effort: no logoff (session-end) o processo pode nao passar por
  // win.on('closed'); sem isto o blocker poderia sobreviver ao proprio app.
  forceStopKeepAwake();
});

// Processo de GPU caindo repetidamente e o Chromium desligando a
// aceleracao em silencio depois -- exatamente o quadro do log de
// 2026-08-29 (tudo "disabled_software" numa RTX 3060). `render-process-gone`
// nao pega isto: e outro processo filho.
app.on('child-process-gone', (_event, details) => {
  const grave = details.type === 'GPU' || details.reason !== 'clean-exit';
  logger[grave ? 'error' : 'log'](
    `processo filho encerrou: type=${details.type} name=${details.name || details.serviceName || '-'}`
    + ` reason=${details.reason} exitCode=${details.exitCode}`
    + ` salaHospedada=${embeddedServer ? 'sim' : 'nao'}`
  );
});

/** Servidor de sinalizacao embutido, quando este processo esta hospedando. */
let embeddedServer = null;
/** Fechamento em andamento, pra eventos de encerramento concorrentes usarem
 * a mesma promessa e nao fecharem o servidor duas vezes. */
let embeddedServerClosing = null;
let embeddedServerHosting = null;
/** Nome DA SALA ativa (P1 -- ate a 0.16.0 isto guardava o nome de quem
 * hospeda, nao o da sala), pra reusar no beacon quando o anuncio e refeito
 * (discovery:refresh) sem o renderer reenviar o nome. */
let hostedRoomName = 'anônimo';
/** PIN da sala ativa (B3), ou null pra sala aberta. Guardado aqui pelo
 * mesmo motivo do nome: o discovery:refresh chama advertiseHostedRoom sem
 * o renderer reenviar nada, e o beacon precisa saber se marca o cadeado.
 * O PIN em si nunca vai pro beacon. */
let hostedRoomPin = null;
/** Tipo da sala ativa: false = "so transmissoes" (sem Mesa). Guardado pelo
 * mesmo motivo do PIN: o beacon refeito no discovery:refresh precisa dele. */
let hostedRoomMesa = true;

/** Descoberta de salas via broadcast UDP. Sempre escuta (independente de
 * estar anunciando ou nao); so publica beacons enquanto houver sala local
 * ativa com "anunciar" ligado. */
const discovery = createDiscovery();
let discoveryStarted = false;

async function ensureDiscoveryStarted() {
  if (discoveryStarted) return;
  discoveryStarted = true;
  discovery.setOnRoomsChange((rooms) => {
    if (win && !win.isDestroyed()) win.webContents.send('rooms:discovered', rooms);
  });
  discovery.onMigrationBeacon((beacon) => {
    if (win && !win.isDestroyed()) win.webContents.send('room-migrate:discovered', beacon);
  });
  try {
    await discovery.start();
  } catch (err) {
    // Best-effort: sem descoberta o resto do app segue funcionando. Mas deixa
    // rastro (porta 41235 reservada/tomada) e libera o flag pra a proxima
    // chamada tentar de novo (M-04 da auditoria 2026-11-25).
    logger.error('descoberta: bind UDP falhou:', err?.code || '', err?.message || err);
    discoveryStarted = false;
  }
}

async function closeEmbeddedServer(opts) {
  if (embeddedServerClosing) return embeddedServerClosing;
  if (!embeddedServer) return;
  // O callback do beacon le embeddedServer a cada tick. Para o timer antes
  // de limpar a referencia para ele nunca observar o servidor fechado.
  discovery.stopAdvertising();
  const server = embeddedServer;
  embeddedServer = null;
  hostedRoomPin = null;
  hostedRoomMesa = true;
  // Limpa a referencia antes do await: session-end e will-quit podem chegar
  // quase juntos, e os dois precisam compartilhar este mesmo fechamento.
  try {
    embeddedServerClosing = Promise.resolve(server.close(opts));
  } catch (err) {
    embeddedServerClosing = Promise.reject(err);
  }
  embeddedServerClosing = embeddedServerClosing.finally(() => {
    embeddedServerClosing = null;
  });
  return embeddedServerClosing;
}

/** Prazo do fechamento do servidor embutido. O `close()` dele ja derruba os
 * sockets que sobram (closeGraceMs em signaling-core.js); este e o teto de
 * seguranca por cima, pro `app.quit()` e o proximo "Criar sala" nunca ficarem
 * presos atras de um par mudo (M-01 da auditoria 2026-11-25). */
const FECHAR_SERVIDOR_PRAZO_MS = 3000;

async function closeEmbeddedServerComPrazo(opts) {
  const resultado = await comPrazo(closeEmbeddedServer(opts), FECHAR_SERVIDOR_PRAZO_MS);
  if (resultado === PRAZO_ESGOTADO) logger.error('servidor embutido: fechamento passou do prazo, seguindo sem esperar');
}

function createWindow() {
  // Sem o menu padrao nao ha Ctrl+R nem Ctrl+Shift+I no app empacotado
  // (M-02). Tem que ser antes da janela nascer.
  removerMenuPadrao(Menu, app.isPackaged);
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    // Fica fixo mesmo com o tema "Papel" (claro) salvo: cfg.theme vive no
    // localStorage do renderer, que o processo principal nao enxerga sem
    // duplicar a logica de storage de config.js so pra isso (fora do
    // escopo da Frente C -- ver plano C7). O preco e um flash escuro breve
    // so no boot, ate o CSS do renderer carregar e repintar o body.
    backgroundColor: '#0E0E14',
    title: 'GoLive LAN',
    // No pacote Windows o ícone do .exe (build.win.icon) já vira o ícone da
    // janela; isto cobre o `npm start`, que senão mostra o ícone padrão do
    // Electron. O .ico traz os tamanhos pequenos que a barra de tarefas usa.
    icon: path.join(__dirname, 'renderer', 'assets', 'icon.ico'),
    // Windows: sem barra de titulo nativa -- o app desenha a propria faixa
    // de controles (ver spec 2026-09-07). macOS/Linux ficam com a nativa.
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden' } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setMenuBarVisibility(false);
  const mainUrl = origemLocal.urlDaPagina(ORIGEM_PRINCIPAL, RAIZ_RENDERER, 'index.html');
  lockNavigation(win.webContents, mainUrl);

  // Controles de janela proprios (Windows, janela sem moldura). fire-and-forget:
  // nada a devolver. Ver spec 2026-09-07.
  ipcMain.on('window:minimize', () => {
    if (win && !win.isDestroyed()) win.minimize();
  });
  ipcMain.on('window:toggle-maximize', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on('window:close', () => {
    if (win && !win.isDestroyed()) win.close();
  });
  ipcMain.on('window:show', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  const sendMaxState = () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('window:maximize-changed', win.isMaximized());
    }
  };
  win.on('maximize', sendMaxState);
  win.on('unmaximize', sendMaxState);
  // F11 nao alterna fullscreen nativo: o app tem o proprio (tile em tela
  // cheia, via win.setFullScreen no renderer).
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') event.preventDefault();
  });

  const spyUrl = origemLocal.urlDaPagina(ORIGEM_PRINCIPAL, RAIZ_RENDERER, 'espiar.html');
  win.webContents.setWindowOpenHandler((details) => {
    // Logo/titulo dentro do player do YouTube ou da Twitch na Mesa: abre no
    // navegador padrao, so para esses hosts e so vindo desses iframes
    // (src/main/linksexternos.js). O resto continua recusado.
    const externo = linkParaNavegador(details);
    if (externo) {
      shell.openExternal(externo).catch((err) => logger.error('link do player nao abriu:', err?.message || err));
      return { action: 'deny' };
    }
    if (!ehJanelaEspiar(details.frameName) || details.url !== spyUrl) return { action: 'deny' };
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        ...spyBoundsForNew(),
        frame: false,
        alwaysOnTop: true,
        resizable: true,
        movable: true,
        minimizable: false,
        maximizable: false,
        backgroundColor: '#0E0E14',
        webPreferences: {
          preload: path.join(__dirname, 'espiar-preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
        },
      },
    };
  });
  // did-create-window NAO recebe Event: a assinatura e (window, details).
  // Com um `_event` a mais, details chegava undefined e o main lancava
  // uncaughtException a cada Espiar aberta (log de 2026-09-15, 21:49:13).
  win.webContents.on('did-create-window', (child, details) => {
    if (!ehJanelaEspiar(details.frameName)) return;
    lockNavigation(child.webContents, spyUrl);
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    spyWins.add(child);
    // Acima do teto, a mais antiga sai (o renderer ja fecha a dele; isto so pega janela perdida). close(), e
    // nao destroy(): o pagehide dela avisa o renderer, que para de conta-la como espiada.
    for (const antiga of spyWins) {
      if (spyWins.size <= SPY_MAX_JANELAS) break;
      spyWins.delete(antiga);
      if (!antiga.isDestroyed()) antiga.close();
    }
    // Mesmo nivel do rabisco: janela comum fica atras de jogo sem borda.
    child.setAlwaysOnTop(true, 'screen-saver');
    child.setMenuBarVisibility(false);
    // A geometria salva e a da ultima janela que a pessoa mexeu: e la que a proxima nasce.
    const scheduleSave = () => {
      clearTimeout(spyBoundsTimer);
      spyBoundsTimer = setTimeout(() => saveSpyBounds(child), 400);
    };
    child.on('move', scheduleSave);
    child.on('resize', scheduleSave);
    // A confirmacao de fechamento vem daqui, e nao so do pagehide da pagina: uma Espiar que falhasse antes
    // de instalar o pagehide deixava o tile "espiado" (e o encoder dele ligado) -- rodada 4 do Codex.
    const nome = details.frameName;
    child.on('closed', () => {
      spyWins.delete(child);
      if (win && !win.isDestroyed()) win.webContents.send('spy:closed', nome);
    });
  });
  ipcMain.on('spy:back', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents.send('spy:back');
  });

  // A janela de rabisco e uma BrowserWindow como outra qualquer: viva depois
  // que a principal fecha, ela segura o 'window-all-closed' e o app fica
  // rodando invisivel, sem nada na tela nem na barra de tarefas (ela e
  // skipTaskbar). Ela morre junto com a principal, sempre.
  win.on('closed', () => {
    destroyOverlayWindow();
    destroySpyWindows();
    forceStopKeepAwake();
  });
  // No logoff/desligamento do Windows o Electron pode morrer sem before-quit
  // nem will-quit. Fecha ja aqui para o servidor avisar room-closed antes do
  // processo sumir; closeEmbeddedServer e idempotente para a sequencia normal.
  if (process.platform === 'win32') {
    win.on('query-session-end', () => logger.log('query-session-end recebido'));
    win.on('session-end', () => {
      logEncerramento('session-end');
      // O Windows pode matar o processo logo em seguida; migrar e best-effort.
      closeEmbeddedServer({ migrate: true }).catch(() => {
        /* best-effort: o Windows pode encerrar o processo agora */
      });
    });
  }
  win.on('enter-full-screen', () => win?.webContents.send('window:fullscreen-changed', true));
  win.on('leave-full-screen', () => win?.webContents.send('window:fullscreen-changed', false));

  // Quem transmite passa a maior parte do tempo com o jogo por cima. Estes
  // eventos sao o sinal pro renderer parar de PINTAR (prévia local, tiles,
  // stats) -- a captura e o encode do WebRTC vivem no processo de GPU e
  // seguem intactos. Ver a spec de 2026-08-23, F1.4.
  //
  // 'minimize'/'restore' vem alem do document.visibilityState porque
  // disable-renderer-backgrounding (acima) faz o Chromium tratar o renderer
  // como visivel em situacoes em que ele nao esta.
  const sendVisibility = (visible) => {
    if (win && !win.isDestroyed()) win.webContents.send('window:visibility-changed', visible);
  };
  win.on('minimize', () => sendVisibility(false));
  win.on('restore', () => sendVisibility(true));
  win.on('show', () => sendVisibility(true));
  win.on('hide', () => sendVisibility(false));

  // Instrumentacao pro relato de "saiu da sala sozinho, sem crash visivel":
  // se o renderer cair ou travar sob carga (encoder de software pegando a
  // CPU), isso fecha a conexao de sinalizacao sem deixar rastro nenhum hoje.
  win.webContents.on('render-process-gone', (_event, details) => {
    logger.error(`renderer caiu: reason=${details.reason} exitCode=${details.exitCode}`);
    // O renderer que caiu nao manda mais 'power:keep-awake(false)' nenhum --
    // sem isto o blocker fica preso ligado pro resto da vida do processo.
    forceStopKeepAwake();
    limparEstadoDaPagina();
  });
  // Recarga da pagina principal (location.reload, ou um Ctrl+R que escape):
  // a pagina nova nasce no lobby sem saber das capturas, do rabisco e da sala
  // que o main ainda segura em nome da anterior (M-02).
  const principal = win.webContents;
  const limparEstadoDaPagina = criarLimpezaDaPagina({
    log: (msg) => logger.error(msg),
    passos: [
      ['capturas', () => pararCapturasDe(activeCaptures, capturaDonos, principal)],
      ['overlay', () => destroyOverlayWindow()],
      // A pagina nova nao sabe das janelas Espiar da anterior: ficariam por cima, congeladas.
      ['espiar', () => destroySpyWindows()],
      ['servidor', () => {
        discovery.stopAdvertising();
        return closeEmbeddedServerComPrazo({ migrate: true });
      }],
      ['sala', () => {
        roomActive = false;
        updatePolicy.setRoomActive(false);
      }],
      // P2.6: o exe de envio e a porta UDP sao da pagina que os pediu.
      ['video-nativo', () => videoNativo.encerrar()],
    ],
  });
  let primeiraCargaTerminou = false;
  principal.on('did-finish-load', () => { primeiraCargaTerminou = true; });
  principal.on('did-start-navigation', (details) => {
    if (navegacaoDescartaPagina(details, primeiraCargaTerminou)) limparEstadoDaPagina();
  });
  win.webContents.on('unresponsive', () => {
    logger.error('renderer ficou sem responder (unresponsive)');
  });
  win.webContents.on('responsive', () => {
    logger.error('renderer voltou a responder');
  });
  // Todo console.log/warn/error do renderer (inclusive o [signaling] conexao
  // fechada... de app.js) cai aqui tambem -- sem isto so aparecia no DevTools,
  // que ninguem deixa aberto compartilhando tela.
  win.webContents.on('console-message', (...args) => {
    const { nivel, mensagem, origem } = normalizarConsoleMessage(...args);
    logger[nivel](`[${origem}] ${mensagem}`);
  });

  // So carrega depois da migracao do localStorage: o app.js le a config
  // logo ao abrir. Na pratica ela ja terminou durante a splash.
  const janela = win;
  origemPronta
    .then(() => (janela.isDestroyed() ? null : janela.loadURL(mainUrl)))
    .catch((err) => logger.error('janela principal: loadURL falhou:', err?.message || err));
}

// --- Abertura: tela de carregamento + atualizacao automatica -----------
//
// Ver docs/superpowers/specs/2026-09-12-abertura-com-atualizacao-design.md.
// A janela principal (createWindow, acima) so nasce depois que a maquina de
// estados de src/main/boot.js decide 'release' -- nunca em paralelo com a
// checagem/download/instalacao da abertura.

/** Janela pequena, sem moldura, que aparece ANTES da principal pra checar
 * (e, se houver, baixar/instalar) atualizacao sem perguntar. Mesmo padrao
 * de seguranca da janela principal (contextIsolation, sem nodeIntegration).
 * `backgroundColor` bate com o fundo de splash.css -- sem isso haveria um
 * flash da cor padrao do Electron antes do CSS carregar. */
function createSplashWindow() {
  splashWin = new BrowserWindow({
    width: 360,
    height: 240,
    resizable: false,
    frame: false,
    show: false,
    center: true,
    backgroundColor: '#0E0E14',
    icon: path.join(__dirname, 'renderer', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'splash', 'preload-splash.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  splashWin.setMenuBarVisibility(false);
  const splashUrl = pathToFileURL(path.join(__dirname, 'splash', 'splash.html')).href;
  lockNavigation(splashWin.webContents, splashUrl);
  splashWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  splashWin.on('closed', () => { splashWin = null; });
  // show so depois de pronta pra pintar -- sem isso haveria um frame em branco.
  splashWin.once('ready-to-show', () => splashWin?.show());
  return splashWin.loadFile(path.join(__dirname, 'splash', 'splash.html'));
}

/** Manda a fase atual da abertura pra tela de carregamento. Silencioso se
 * ela ja fechou -- so acontece na corrida rara entre 'downloaded' (o
 * processo esta prestes a fechar sozinho) e um evento tardio. */
function sendSplashPhase(phase, extra) {
  if (splashWin && !splashWin.isDestroyed()) splashWin.webContents.send('boot:phase', { phase, ...extra });
}

/** O que o app fazia direto no whenReady antes desta feature: cria a janela
 * principal, liga a descoberta e o atalho global, e so AGORA -- depois que
 * a abertura decidiu que nao ha nada mais pra baixar/instalar antes disso.
 * Chamada uma unica vez por processo (a maquina de estados de boot.js so
 * chega em 'release' uma vez). */
function releaseApp() {
  updatePolicy.markBootReleased();
  if (bootController?.isDownloadAbandoned()) updater?.cancelBootDownload();
  createWindow();
  // A principal precisa existir antes de fechar a splash. Sem essa ordem o
  // window-all-closed pode encerrar o processo durante a transicao.
  if (splashWin && !splashWin.isDestroyed()) splashWin.close();
  splashWin = null;
  ensureDiscoveryStarted().catch((err) => logger.error('descoberta nao iniciou:', err?.message || err));

  // O boot pode ter visto uma versao nova e nao ter conseguido baixar a
  // tempo (timeout de checagem/download travado/erro) -- a informacao nao
  // pode se perder: o botao "Atualizar" do lobby precisa nascer aceso.
  if (sawUpdateAvailable) {
    win.webContents.once('did-finish-load', () => {
      if (win && !win.isDestroyed()) {
        const info = sawUpdateAvailable;
        if (info) win.webContents.send('update:status', { status: 'available', manual: false, version: info.version, ready: info.ready });
      }
    });
  }

  // Quem transmite passa a maior parte do tempo com o jogo em fullscreen por
  // cima: sem atalho global nao existe como pausar a transmissao sem
  // alt-tab, que em fullscreen exclusivo custa um engasgo. Falha de registro
  // (outro app ja tomou a combinacao) nao pode derrubar a inicializacao --
  // so vira log, e o botao da UI continua valendo.
  const atalhoOk = globalShortcut.register('Control+Alt+P', () => {
    if (win && !win.isDestroyed()) win.webContents.send('shortcut:toggle-pause');
  });
  if (!atalhoOk) logger.error('atalho global Control+Alt+P nao pode ser registrado');

  // Checagem periodica em segundo plano (60 min), sem baixar nada -- so pra
  // acender o botao "Atualizar" do lobby se uma versao nova sair enquanto o
  // app esta em uso. Baixar sozinho de novo aqui repetiria o problema que a
  // decisao de 2026-08-26 corrigiu (ver src/main/updater.js).
  periodicUpdateTimer = setInterval(() => updater?.checkForUpdates(false), 60 * 60 * 1000);
}

/** Unico ponto que recebe status do autoUpdater (boot.js OU checagem
 * periodica/manual com a janela ja aberta -- o mesmo `updater` serve os
 * tres caminhos). Loga sempre; repassa pro bootController (que ignora
 * sozinho se ja liberou) e pra janela principal se ela ja existir. */
function dispatchUpdateStatus(payload) {
  logger.log(
    `update: ${payload.status}${payload.reason ? ` [${payload.reason}]` : ''}` +
      `${payload.message ? ' -- ' + payload.message : ''}`
  );
  bootController?.handleStatus(payload);
  const destination = updatePolicy.handleStatus(payload);
  if (destination === 'boot-installing') return;
  if (destination === 'ready') {
    sawUpdateAvailable = { version: payload.version || null, ready: true };
    if (win && !win.isDestroyed()) {
      win.webContents.send('update:status', { status: 'available', manual: false, version: payload.version || null, ready: true });
    }
    return;
  }
  if (destination === 'install-manual') {
    if (win && !win.isDestroyed()) win.webContents.send('update:status', { status: 'installing' });
    updater?.quitAndInstall();
    return;
  }
  if (payload?.status === 'available') sawUpdateAvailable = { version: payload.version || null };
  if (win && !win.isDestroyed()) win.webContents.send('update:status', payload);
}

/** Secoes do chrome://gpu que valem log, na ordem em que sao emitidas.
 *
 * "Video Acceleration Information" entrou em 2026-09-05: e a unica que diz
 * COM QUE TETO o encoder de hardware e oferecido. "Graphics Feature Status"
 * so diz "Video Encode: Hardware accelerated", que e verdade e nao ajuda --
 * informa que existe algum encoder, nao o que ele aceita.
 *
 * Numa RTX 3060 ela veio com "Encode h264 ... 32x32 to 1920x1088 pixels,
 * and/or 30.000 fps". CUIDADO com a leitura obvia: isso NAO e a capacidade
 * da placa (o NVENC de uma 3060 faz 1080p60 sem esforco, e o Discord usa
 * exatamente isso na mesma maquina) e, medido em 2026-09-05, TAMBEM nao e
 * o motivo do OpenH264 -- um teste local de loopback com H264 forcado deu o
 * mesmo custo de encode a 1080p30 e a 1080p60 (7,83 e 7,88 ms/quadro). Se o
 * teto de fps fosse o portao, a rodada de 30 teria trocado de caminho.
 *
 * Ou seja: a causa do OpenH264 segue DESCONHECIDA. Estas linhas ficam no log
 * porque sao dado bruto util (e o teto pode ser diferente em outra maquina),
 * nao porque a pergunta esteja respondida. */
const SECOES_GPU = ['Problems Detected', 'Graphics Feature Status', 'Video Acceleration Information'];

/** Quanto de cada secao vai pro log. A pagina inteira passa de 60 KB. */
const GPU_SECAO_MAX_LINHAS = 40;

/** Script injetado no chrome://gpu pra extrair o relatorio.
 *
 * NAO usa innerText, de proposito. innerText exige LAYOUT, e esta janela e
 * `show: false` -- ela so foi diagramada por acaso, porque a janela
 * principal do app estava visivel na hora. Com o app minimizado o innerText
 * volta vazio, a leitura cai no textContent do shadow root, e o <style>
 * minificado da pagina vai junto: o log encheria de CSS.
 *
 * E desce em shadow roots ANINHADOS. O chrome://gpu poe o <info-view> num
 * shadow root e o conteudo de verdade em shadow roots DENTRO dele -- ler so
 * o primeiro nivel devolve 116 caracteres de casca.
 *
 * Sem sequencia de escape nenhuma no corpo (a quebra de linha vem de
 * fromCharCode): este texto atravessa um template literal antes de virar
 * codigo, e cada camada de escape e uma chance de o script morrer com
 * SyntaxError -- que foi exatamente o que travou esta investigacao. */
const GPU_EXTRACTOR = `(() => {
  try {
    const NL = String.fromCharCode(10);
    const BLOCO = /^(DIV|H1|H2|H3|LI|TR|P|SECTION|UL)$/;
    const ler = (no) => {
      let out = '';
      for (const f of no.childNodes) {
        if (f.nodeType === 3) { out += f.nodeValue; continue; }
        if (f.nodeType !== 1) continue;
        const tag = f.tagName;
        if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'LINK') continue;
        if (f.shadowRoot) out += ler(f.shadowRoot);
        out += ler(f);
        if (BLOCO.test(tag)) out += NL;
        else if (tag === 'TD' || tag === 'TH') out += ' | ';
      }
      return out;
    };
    const linhas = ler(document.body).split(NL).map((l) => l.trim()).filter(Boolean);
    return { ok: true, texto: linhas.join(NL) };
  } catch (e) {
    return { ok: false, erro: String((e && e.stack) || e) };
  }
})()`;

/** Abre chrome://gpu numa janela escondida, extrai o "Problems Detected" e
 * o resumo de status, joga no log e fecha. Envolto em try/catch por todo
 * lado: e diagnostico, nao pode atrapalhar nada.
 *
 * NUNCA sai calado. A versao anterior podia: ela filtrava as linhas com
 * `.filter(Boolean)` e, se o texto extraido viesse vazio, o array esvaziava
 * e a funcao terminava sem logar NADA -- nem sucesso, nem erro. Foi o que
 * aconteceu: 24 arquivos de log, 4 maquinas, zero linha `[gpu]`. Justo o
 * diagnostico que existe pra responder "por que a GPU esta desligada"
 * (tudo "disabled_software" numa RTX 3060) era o unico que nao aparecia.
 *
 * A causa provavel do texto vazio esta corrigida junto: o chrome://gpu
 * monta o conteudo dentro de shadow roots, e `document.body.innerText` nao
 * atravessa shadow DOM -- devolve string vazia. Agora a varredura desce
 * pelos shadow roots, e o que nao der certo vira linha de erro COM o
 * tamanho do que foi lido, pra diferenciar "nao carregou" de "carregou
 * vazio" de "carregou e o texto nao tem as secoes". */
function logGpuProblems() {
  // Segunda leitura do feature status, agora com o processo de GPU no ar.
  //
  // A primeira (la em whenReady) sai ~100ms depois do start e devolve o
  // estado INICIAL, pessimista: tudo "disabled_software". Foi essa leitura
  // que abriu a investigacao de "aceleracao desligada" na v0.3.3 e
  // apareceu identica nos 24 logs de 2026-09-05 -- inclusive numa RTX 3060
  // em que o chrome://gpu, 5 segundos depois, reporta "Hardware
  // accelerated" em tudo. As duas linhas ficam no log de proposito: a
  // diferenca entre elas e o dado, e sem as duas ninguem descobre que a
  // primeira nao vale.
  try {
    logger.log(`GPU feature status (apos subir): ${JSON.stringify(app.getGPUFeatureStatus())}`);
  } catch (err) {
    logger.error('diag GPU: getGPUFeatureStatus tardio falhou:', err?.message || err);
  }
  logger.log('diag GPU: consultando chrome://gpu');
  let w;
  try {
    w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true } });
    lockNavigation(w.webContents, 'chrome://gpu/');
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  } catch (err) {
    logger.error('diag GPU: nao abriu janela:', err?.message || err);
    return;
  }
  let respondeu = false;
  const fechar = () => { try { if (w && !w.isDestroyed()) w.destroy(); } catch { /* ja fechou */ } };
  // Trava de seguranca: se nem did-finish-load nem did-fail-load dispararem
  // (o silencio total que a gente viu), isto e o que sobra pra registrar.
  const timer = setTimeout(() => {
    if (!respondeu) logger.error('diag GPU: chrome://gpu nao respondeu em 15s (nenhum evento de carga)');
    fechar();
  }, 15000);
  w.webContents.once('did-finish-load', async () => {
    respondeu = true;
    try {
      const lido = await w.webContents.executeJavaScript(GPU_EXTRACTOR);
      if (!lido?.ok) {
        logger.error('diag GPU: o extrator falhou dentro da pagina:', lido?.erro || '(sem erro)');
        return;
      }
      const texto = String(lido.texto || '');
      if (!texto.trim()) {
        logger.error('diag GPU: chrome://gpu carregou mas veio vazio (o processo de GPU pode nao ter subido)');
        return;
      }
      let achouAlguma = false;
      for (const secao of SECOES_GPU) {
        const i = texto.indexOf(secao);
        if (i < 0) continue; // 'Problems Detected' so existe quando HA problemas
        achouAlguma = true;
        texto.slice(i).split('\n').slice(0, GPU_SECAO_MAX_LINHAS).forEach((l) => logger.log(`[gpu] ${l}`));
      }
      if (!achouAlguma) {
        logger.error(`diag GPU: nenhuma secao conhecida na pagina (${texto.length} chars lidos)`);
      }
    } catch (err) {
      logger.error('diag GPU: leitura de chrome://gpu falhou:', err?.message || err);
    } finally {
      clearTimeout(timer);
      fechar();
    }
  });
  w.webContents.once('did-fail-load', (_e, code, desc) => {
    respondeu = true;
    logger.error(`diag GPU: chrome://gpu nao carregou (${code} ${desc})`);
    clearTimeout(timer);
    fechar();
  });
  w.loadURL('chrome://gpu').catch((err) => {
    respondeu = true;
    logger.error('diag GPU: loadURL falhou:', err?.message || err);
    clearTimeout(timer);
    fechar();
  });
}

app.whenReady().then(() => {
  // powerMonitor so pode ser usado depois do ready; registrar uma vez aqui
  // mantem o diagnostico de energia sem arriscar falha no carregamento.
  for (const evento of ['suspend', 'resume', 'lock-screen', 'unlock-screen', 'shutdown']) {
    powerMonitor.on(evento, () => logger.log(`powerMonitor: ${evento}`));
  }

  // [diag] memoria por tipo de processo (src/main/memdiag.js): na sessao de 04/12/2026 o GoLive LAN.exe
  // chegou a 22 GB e o log nao dizia qual processo nem desde quando.
  const vigiaMemoria = criarVigiaMemoria({
    listar: () => app.getAppMetrics(), log: (s) => logger.log(s), erro: (s) => logger.error(s),
  });
  vigiaMemoria.amostrar();
  setInterval(() => vigiaMemoria.amostrar(), MEMORIA_INTERVALO_MS).unref();

  // [diag] main travou (src/main/travadiag.js): o servidor da sala roda neste
  // processo; se ele para, os membros caem por silencio e o log daqui nao diz.
  criarVigiaTrava({ log: (s) => logger.log(s) }).iniciar();

  // Leitura PRECOCE do feature status. NAO tire conclusao dela.
  //
  // Aqui estamos ~100ms depois do start e o processo de GPU ainda nao
  // reportou nada, entao isto devolve o estado inicial, que e pessimista
  // por construcao: tudo "disabled_software". Nao quer dizer que a maquina
  // esta sem aceleracao. Medido em 2026-09-05, mesma sessao, mesma RTX
  // 3060: esta linha disse video_encode "disabled_software" e o
  // chrome://gpu, 5s depois, disse "Video Encode: Hardware accelerated".
  //
  // Fica no log so como marco de inicio e pra dar a diferenca contra a
  // leitura tardia (ver logGpuProblems). Quem responde "tem aceleracao?" e
  // a linha `GPU feature status (apos subir)` e as linhas `[gpu]`.
  try {
    logger.log(`GPU feature status (no start, pode estar pessimista): ${JSON.stringify(app.getGPUFeatureStatus())}`);
  } catch (err) {
    logger.error('getGPUFeatureStatus falhou:', err?.message || err);
  }
  app.getGPUInfo('complete').then(
    (info) => {
      const dev = (info?.gpuDevice || []).find((d) => d.active) || (info?.gpuDevice || [])[0] || {};
      logger.log(
        `GPU ativa: vendorId=${dev.vendorId} deviceId=${dev.deviceId}`
        + ` driver=${dev.driverVersion || info?.auxAttributes?.driverVersion || info?.driverVersion || '?'}`
        + ` gl=${info?.auxAttributes?.glRenderer || '?'}`
      );
    },
    (err) => logger.error('getGPUInfo falhou:', err?.message || err)
  );
  // getGPUFeatureStatus diz O QUE esta desligado, nao POR QUE. O
  // "Problems Detected" do chrome://gpu tem o motivo (blocklist, flag,
  // crash do processo de GPU). Log de 2026-08-29: video_encode
  // "disabled_software" numa RTX 3060 com --ignore-gpu-blocklist e sem
  // crash de processo -- o motivo esta aqui. Best-effort, atrasado pro
  // processo de GPU subir, e nunca derruba o start.
  setTimeout(logGpuProblems, 5000);

  // Intercepta getDisplayMedia. O Electron nao tem seletor nativo, entao
  // devolvemos a fonte que o usuario ja escolheu na nossa UI.
  session.defaultSession.setDisplayMediaRequestHandler(
    (request, callback) => {
      // Uma resposta so, e erro do callback vira log (ver main/displaymedia.js).
      const reply = replyOnce(callback, (line) => logger.log(line));
      // A fonte escolhida pertence a janela principal. Qualquer outro
      // renderer (inclusive popup ou pagina que tentou navegar) e recusado.
      if (request.frame?.top !== win?.webContents.mainFrame) return reply(null);
      desktopCapturer
        .getSources({ types: ['screen', 'window'] })
        .then((sources) => {
          // Fonte que sumiu (janela fechada entre o clique no card e a
          // confirmacao, ou captura da tela que nao iniciou) e recusa: o
          // getDisplayMedia do renderer rejeita e o startShare explica.
          const streams = pickDisplayMediaStreams({ sources, selectedId: selectedSourceId, audioMode });
          if (!streams) logger.log(`captura: a fonte escolhida nao esta mais na lista (${sources.length} fontes)`);
          reply(streams);
        }, (err) => {
          logger.log(`captura: desktopCapturer.getSources falhou: ${err?.message || err}`);
          reply(null);
        });
    },
    { useSystemPicker: false }
  );

  // updater existe o processo inteiro (boot da abertura, checagem periodica
  // pos-liberacao e o botao manual de buscar todos passam por aqui, ver
  // dispatchUpdateStatus acima).
  updater = setupAutoUpdater(dispatchUpdateStatus);

  // Tela de carregamento primeiro: SO depois que ela decidir 'release' (sem
  // atualizacao, ou timeout/erro, ou o download travou) e que a janela
  // principal, a descoberta e o atalho global sobem -- ver releaseApp.
  // Instalar uma atualizacao encontrada aqui fecha o processo sozinho
  // (quitAndInstall) e releaseApp nunca chega a rodar nesse caminho.
  // Origem da janela principal. A migracao (so na primeira abertura depois
  // de mudar de origem) roda numa janela escondida enquanto a splash checa
  // atualizacao; createWindow espera por ela antes de carregar.
  origemLocal.instalarOrigemLocal({ protocol: session.defaultSession.protocol, net, raiz: RAIZ_RENDERER, logger });
  logger.log(`origem da janela principal: ${ORIGEM_PRINCIPAL}${MODO_ORIGEM === 'file' ? ' (GOLIVE_ORIGEM=file)' : ''}`);
  origemPronta = origemLocal.prepararOrigem({
    modo: MODO_ORIGEM,
    raiz: RAIZ_RENDERER,
    arquivoEstado: path.join(app.getPath('userData'), 'origem.json'),
    BrowserWindow,
    session: session.defaultSession,
    logger,
  });
  createSplashWindow()
    .then(() => {
      bootController = createBootUpdater({
        driver: updater,
        onPhase: (phase, extra) => {
          sendSplashPhase(phase, extra);
          if (phase === 'release') releaseApp();
        },
        // Em build empacotado nao ha piso: a tela some assim que o
        // resultado chega. Em dev (npm start) a checagem cai no stub
        // sintetico quase instantaneo -- sem piso a tela nem daria tempo
        // de ser lida, entao ~0.6s so pra nao flashar (nao e comportamento
        // de producao).
        minDisplayMs: app.isPackaged ? 0 : 600,
      });
      bootController.start();
    })
    .catch((err) => {
      // Falha rarissima (a pagina da splash nao carregou). Nunca deixar o
      // app preso atras de uma tela que nao teve como abrir.
      logger.error('splash: nao carregou, liberando o app direto:', err?.message || err);
      releaseApp();
    });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((err) => logger.error('bootstrap (app.whenReady) falhou:', err?.message || err));

// Idioma (spec 2026-10-03-idiomas, secao 2). Lido de novo a cada pedido:
// a janela que recarrega depois de um i18n:set ja nasce no idioma novo.
function arquivoIdioma() {
  return path.join(app.getPath('userData'), 'idioma.json');
}

function estadoIdioma() {
  const preferencia = idiomaApp.lerPreferencia(arquivoIdioma());
  const ativo = idiomaApp.resolverIdioma(preferencia, app.getPreferredSystemLanguages());
  return { preferencia, ativo };
}

ipcMain.on('i18n:get', (event) => {
  event.returnValue = estadoIdioma();
});

ipcMain.handle('i18n:set', (_event, preferencia) => {
  idiomaApp.gravarPreferencia(arquivoIdioma(), preferencia);
  return estadoIdioma();
});

// A splash nao carrega dicionario: o preload em sandbox recebe os textos prontos.
ipcMain.on('i18n:splash', (event) => {
  const { ativo } = estadoIdioma();
  i18n.definirIdioma(ativo);
  event.returnValue = {
    idioma: ativo,
    checking: i18n.t('splash.procurando'),
    downloading: i18n.t('splash.baixando'),
    installing: i18n.t('splash.instalando'),
    release: i18n.t('splash.abrindo'),
  };
});

app.on('will-quit', () => {
  logEncerramento('will-quit');
  // Best-effort: o exe recebe `parar` (TCHAU aos espectadores); se o app sair antes, ele sai por EOF.
  videoNativo.encerrar().catch(() => {});
  // Aqui tambem, nao so no window-all-closed: o reinicio da atualizacao (quitAndInstall) chega ao will-quit
  // sem ele, e o servico de audio que recusou o kill ficava sem a segunda tentativa (rodada 6 do Codex,
  // 19/12/2026). encerrar() pode vir duas vezes. O try: o resto deste encerramento (o log fechado) tem que correr.
  try {
    servicoAudio.encerrar();
  } catch (err) {
    logger.log(`[som] encerrar o servico de audio no will-quit falhou: ${err && err.message}`);
  }
  globalShortcut.unregisterAll();
  if (periodicUpdateTimer) clearInterval(periodicUpdateTimer);
  destroyOverlayWindow();
  destroySpyWindows();
  // Ultima linha da sessao: depois disto o logger vira no-op de arquivo (o
  // console segue), entao um handler atrasado nao lanca nem escreve num fd
  // fechado.
  logger.log('sessao encerrada');
  logger.close();
});

app.on('window-all-closed', async () => {
  logEncerramento('window-all-closed');
  // Fecha o servidor embutido ANTES de sair: o close() dele avisa os
  // clientes ('room-closed' + close limpo) pra que voltem pro lobby em vez
  // de ficar presos numa sala fantasma. `await` garante que os frames saiam
  // antes do processo morrer; se travar, o quit abaixo encerra mesmo assim.
  try {
    await closeEmbeddedServerComPrazo({ migrate: true });
  } catch {
    /* best-effort: seguimos com o encerramento */
  }
  discovery.stop();
  discoveryStarted = false;
  for (const capture of activeCaptures.values()) {
    try {
      capture.stop();
    } catch {
      /* ja parada */
    }
  }
  activeCaptures.clear();
  servicoAudio.encerrar();
  if (process.platform !== 'darwin') app.quit();
});

function advertiseHostedRoom() {
  if (!embeddedServer) {
    discovery.stopAdvertising();
    return;
  }
  const picked = pickAddress();
  const address = picked ? `${picked.address}:${embeddedServer.port}` : null;
  if (!address) {
    discovery.stopAdvertising();
    return;
  }
  discovery.startAdvertising({
    name: hostedRoomName,
    port: embeddedServer.port,
    address,
    // Defesa para um tick que tenha sido enfileirado enquanto a sala fecha.
    getPeerCount: () => embeddedServer?.getPeerCount?.() || 0,
    protected: Boolean(hostedRoomPin),
    mesa: hostedRoomMesa,
    // A versao viaja no beacon so pra lista da rede poder avisar ANTES do
    // clique ("v0.6.0 - atualize") em vez de deixar a pessoa conectar e
    // tomar um join-denied. Quem barra de verdade e o servidor.
    version: app.getVersion(),
  });
}

// --- IPC ---------------------------------------------------------------

// `types` deixa o renderer pedir so as telas primeiro (rapido, sao poucas)
// e as janelas depois -- a lista de janelas e a parte cara: cada thumbnail
// e capturada e codificada em JPEG uma a uma. O tamanho do thumbnail e o que
// domina esse custo, entao ficamos no minimo que ainda enche o card (190px).
ipcMain.handle('sources:list', async (_event, types) => {
  const wanted = Array.isArray(types) && types.length ? types : ['screen', 'window'];
  const displays = screen.getAllDisplays();
  const sources = await desktopCapturer.getSources({
    types: wanted,
    thumbnailSize: { width: 224, height: 126 },
    // O icone e o que distingue cinco janelas do mesmo navegador uma da
    // outra antes de ler o titulo. Custa um bitmap pequeno por janela, no
    // mesmo lote que ja captura uma miniatura de 224x126 -- e o lote de
    // janelas ja roda em paralelo com o de telas, sem segurar a abertura
    // do dialogo (ver a spec de 2026-08-23, F1.6).
    fetchWindowIcons: true,
  });

  // Guarda o casamento fonte->display enquanto ele esta na mao: e o que a
  // janela de rabisco vai consultar depois pra saber que monitor cobrir. Sai
  // de graca aqui e nao inventa correspondencia nenhuma (ver
  // src/main/overlay.js pra por que parsear o id nao serviria).
  //
  // SOMA, nao substitui: o dialogo chama isto duas vezes em paralelo (telas
  // e janelas), e a chamada de janelas indexa vazio -- atribuindo, ela
  // apagava as telas que a outra tinha acabado de achar.
  sourceDisplays = mergeSourceDisplays(sourceDisplays, sources, displays);

  const names = friendlySourceNames(sources, screen.getPrimaryDisplay()?.id);
  return sources.map((s, i) => {
    // Casa a fonte de tela com o display pra mostrar a resolucao real.
    const display = displays.find((d) => String(d.id) === String(s.display_id));
    const height = display ? Math.round(display.size.height * display.scaleFactor) : null;
    return {
      id: s.id,
      name: names[i],
      isScreen: s.id.startsWith('screen:'),
      thumbnail: thumbnailDataUrl(s.thumbnail),
      resolution: display
        ? `${Math.round(display.size.width * display.scaleFactor)}x${height}`
        : null,
      // Altura em pixels do display -- o renderer deriva dela a tag
      // (4K/1440p/1080p/720p) sem reparsear a string de resolucao.
      height,
      // Data URL do icone do app dono da janela, ou null (telas nunca tem;
      // janela sem icone registrado tambem nao).
      appIcon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
    };
  });
});

ipcMain.handle('sources:select', (_event, { id, audioMode: mode }) => {
  selectedSourceId = id;
  selectedDisplayId = sourceDisplays.get(id) || null;
  audioMode = mode === 'system' ? 'system' : 'none';
  return true;
});

// Video nativo (P2.6): IPC, canal dos quadros, exe de envio e porta UDP de recepcao.
const videoNativo = registrarVideoNativo({
  ipcMain,
  MessageChannelMain,
  screen,
  getWin: () => win,
  sourceDisplays: () => sourceDisplays,
  log: (l) => logger.log(l),
  ensureFirewallRule,
  raizApp: path.join(__dirname, '..'),
  // O golive-media segue a mesma opcao (P0.3): sem ela ele subia sempre com GPU high e CPU acima do normal.
  prioridadeGpu: () => prioridadeGpu.modo,
});

ipcMain.handle('room:host', async (_event, {
  name, advertise, protect, roomId, roomName, pin: requestedPin, mesa,
  initialTransferredTo, initialBans, initialChatHistory, initialMesa, preferredPort,
} = {}) => {
  if (embeddedServerHosting) return embeddedServerHosting;
  embeddedServerHosting = (async () => {
  try {
    // Fronteira: `pin` (escolhido por quem cria, ou o da migracao) e `mesa`
    // vem do renderer. PIN fora do formato volta como erro para o dialogo,
    // ANTES de fechar a sala que ja estiver de pe.
    const pickedPin = resolveRoomPin({
      protect, pin: requestedPin, randomInt: require('crypto').randomInt,
    });
    if (!pickedPin.ok) return { ok: false, error: pickedPin.error };
    const pin = pickedPin.pin;
    const roomMesa = resolveRoomMesa(mesa);
    if (embeddedServer || embeddedServerClosing) await closeEmbeddedServerComPrazo();
    // Token de dono (novo): gerado por sala, nunca sai desta maquina -- so
    // volta pro renderer que criou a sala, que o reenvia no proprio 'join'.
    const ownerToken = require('crypto').randomUUID();
    // A versao entra na sala junto com o PIN e o token de dono: o servidor
    // barra no 'join' quem nao estiver exatamente nela (ver signaling-core).
    const server = await findFreeServer((port) => createSignalingServer({
      port,
      pin,
      ownerToken,
      roomId,
      roomName,
      initialTransferredTo,
      initialBans,
      initialChatHistory,
      // A mesa da sala que caiu (room-migrating.mesa), limpa pelo servidor
      // como o historico do chat. Ver sanitizeInitialMesa.
      initialMesa,
      mesa: roomMesa,
      appVersion: app.getVersion(),
      log: (...a) => logger.log('[servidor]', ...a),
      // Um membro caiu ou voltou: a mesma serie de diagnostico, do lado da sala.
      onPeerDrop: ({ peerId, ip, motivo }) => {
        if (ipLocal(ip)) return;
        diagQueda.diagnosticar({ host: ip, motivo: `membro #${peerId} ${motivo === 'queda' ? 'caiu' : 'voltou'}` });
      },
    }), {
      // Sucessor de migracao: a mesma porta da sala que caiu, que e onde os
      // sobreviventes o procuram direto (item B da auditoria 2026-09-18).
      preferredPort: Number.isInteger(preferredPort) ? preferredPort : null,
    });
    embeddedServer = server;
    hostedRoomPin = pin;
    hostedRoomMesa = roomMesa;

    // Cada `await` abaixo e uma janela pro `room:abort-host` (a migracao
    // cedeu a vez enquanto o PowerShell/UAC rodava) fechar este servidor e
    // zerar `embeddedServer`. Quem foi abortado devolve CANCELLED em vez de
    // estourar em `null.port` (M-08 da auditoria 2026-11-25).
    const firewall = await ensureFirewallRule(server.port);
    if (embeddedServer !== server) return { ok: false, cancelled: true, error: 'CANCELLED' };
    const picked = pickAddress();
    const address = picked ? `${picked.address}:${server.port}` : null;

    // P1: o beacon anuncia o nome da SALA, nao mais o nome de quem hospeda.
    // Mesma normalizacao do servidor (normalizeRoomName), pro card do lobby
    // e o cabecalho de quem entra nunca discordarem entre si.
    hostedRoomName = normalizeRoomName(roomName) || `sala de ${name || 'anônimo'}`;
    await ensureDiscoveryStarted();
    if (embeddedServer !== server) return { ok: false, cancelled: true, error: 'CANCELLED' };
    if (advertise && address) {
      advertiseHostedRoom();
    } else {
      discovery.stopAdvertising();
    }

    return {
      ok: true,
      port: server.port,
      address,
      pin,
      ownerToken,
      firewall,
      addressWarning: picked ? undefined : 'sem-rede-virtual', // codigo: o renderer traduz o aviso
    };
  } catch (err) {
    return { ok: false, error: err.code === 'PORTS_EXHAUSTED' ? 'PORTS_EXHAUSTED' : err.message };
  }
  })().finally(() => { embeddedServerHosting = null; });
  return embeddedServerHosting;
});

// Quem hospeda e sai da sala tem que derrubar a sala junto: para o anuncio
// UDP na hora e fecha o servidor embutido. Sem isto o beacon continua saindo
// e a sala fica pendurada em "Ao vivo agora" nas outras maquinas ate o app
// do host fechar. Ordem importa: para o advertise ANTES de fechar o servidor,
// senao o proximo tick do beacon chama getPeerCount() num servidor ja nulo.
ipcMain.handle('room:unhost', async () => {
  discovery.stopAdvertising();
  await closeEmbeddedServerComPrazo({ migrate: true });
  return true;
});

// Uma tentativa de sucessao lenta encontrou a sala que assumiu antes dela.
// Fecha o servidor local sem `room-migrating`: ele nunca chegou a ser a sala
// autoritativa e anunciar agora so criaria uma segunda migracao falsa.
ipcMain.handle('room:abort-host', async () => {
  discovery.stopAdvertising();
  await closeEmbeddedServerComPrazo();
  return true;
});

// Nova tentativa de liberar a porta no firewall, disparada pelo botao
// "Permitir acesso à rede" no aviso do palco quando a primeira tentativa
// (durante room:host) foi cancelada ou falhou no UAC. Re-dispara o pedido
// de elevacao pra mesma porta da sala ativa.
ipcMain.handle('firewall:retry', async () => {
  if (!embeddedServer) return { ok: false, error: 'NO_ROOM' };
  return ensureFirewallRule(embeddedServer.port);
});

ipcMain.handle('room:migrate-beacon:start', async (_event, { roomId, address, port, protect, secret } = {}) => {
  // `secret` assina o beacon (item C); fica so na memoria do discovery e
  // nunca e logado. Sem ele o beacon sai sem prova e ninguem o segue.
  discovery.startAdvertisingMigration({
    roomId, address, port, protected: Boolean(protect),
    secret: typeof secret === 'string' && secret.length <= 200 ? secret : null,
  });
  return true;
});

ipcMain.handle('room:migrate-beacon:stop', async () => {
  discovery.stopAdvertisingMigration();
  return true;
});

// Checagem TCP crua da porta da sala durante a reconexao (leaderloss.js):
// so ECONNREFUSED (o PC do lider respondeu que ninguem escuta) encurta a
// espera antes de migrar. Devolve so a classe, nunca o erro cru.
ipcMain.handle('net:tcp-check', (_event, { host, port } = {}) => checkTcpPort(host, port));

// Endereco desta maquina na rede virtual, pro lobby responder "qual endereco
// eu passo pros meus amigos?" ANTES de criar a sala -- ate agora essa
// resposta so existia depois. Mesmo pickAddress que o room:host usa, entao
// o que o lobby mostra e o que a sala vai anunciar.
ipcMain.handle('network:address', () => {
  const picked = pickAddress();
  return picked ? { address: picked.address, kind: picked.kind, iface: picked.iface } : null;
});

ipcMain.handle('discovery:refresh', async () => {
  const wasAdvertising = discovery.isAdvertising();
  discovery.stop();
  discoveryStarted = false;
  await ensureDiscoveryStarted();
  if (wasAdvertising) advertiseHostedRoom();
  return true;
});

// Atualizacao: o renderer dirige o fluxo. 'check' e disparado tanto no boot
// (main, manual=false) quanto pelo botao de buscar (manual=true); 'download'
// so pelo botao "Reiniciar e instalar"; 'install' quando o download termina.
ipcMain.handle('update:check', () => {
  updater?.checkForUpdates(true);
  return true;
});
ipcMain.handle('update:download', () => {
  // So este IPC, disparado pelo clique explicito em "Atualizar", inicia o
  // fluxo manual. Se o boot abandonado terminou tarde, o pacote ja esta
  // pronto e o mesmo clique instala sem baixar de novo.
  const action = updatePolicy.requestManualUpdate(updater?.hasDownloadedUpdate());
  if (action === 'install-manual') updater?.quitAndInstall();
  else if (action === 'download-manual') updater?.downloadUpdate('manual');
  return true;
});

ipcMain.on('room:active', (event, active) => {
  // So a janela principal pode informar este estado, e o valor precisa ser
  // booleano de verdade para nao aceitar coercao de IPC malformado.
  if (event.sender !== win?.webContents || typeof active !== 'boolean') return;
  roomActive = active;
  updatePolicy.setRoomActive(roomActive);
  logSala.ativar(roomActive);
});

// Log da sala (src/main/logsala.js), so da janela principal.
ipcMain.handle('logsala:pegar', (event) => {
  if (event.sender !== win?.webContents) return null;
  return logSala.pegar();
});
ipcMain.on('logsala:gravar', (event, lote) => {
  if (event.sender !== win?.webContents || !lote || typeof lote !== 'object') return;
  logSala.gravarDeOutro(lote);
});
ipcMain.on('logsala:eu', (event, info) => {
  if (event.sender !== win?.webContents || !info || typeof info !== 'object') return;
  logSala.definirEu(info);
});

// A conexao com a sala caiu (src/renderer/app.js): diagnostico da rota ate ela.
ipcMain.on('net:diag-queda', (event, info) => {
  if (event.sender !== win?.webContents || !info || typeof info !== 'object') return;
  diagQueda.diagnosticar({ host: info.host, port: info.port, motivo: motivoDaQueda(info) });
});

// P5: powerSaveBlocker enquanto ha video correndo. O renderer manda o
// estado inteiro (nao so um "on") porque a decisao (shouldKeepAwake) exige
// as tres pontas -- so "na sala" nao basta, ver src/main/awake.js.
ipcMain.on('power:keep-awake', (event, state) => {
  if (event.sender !== win?.webContents || !state || typeof state !== 'object') return;
  const { inRoom, sharing, watching } = state;
  if (typeof inRoom !== 'boolean' || typeof sharing !== 'boolean' || typeof watching !== 'boolean') return;
  keepAwakeState = { inRoom, sharing, watching };
  applyKeepAwake();
});

// Opcao "Prioridade de GPU" das Configuracoes. O renderer manda o valor
// salvo ao abrir e a cada troca; a variavel de ambiente, se existe, vence.
ipcMain.on('gpu:prioridade', (event, ligada) => {
  if (event.sender !== win?.webContents || typeof ligada !== 'boolean') return;
  if (modoPrioridadeGpuAmbiente) return;
  prioridadeGpu.definirModo(ligada ? 'high' : 'off');
});

ipcMain.handle('app:version', () => app.getVersion());

ipcMain.handle('window:setFullScreen', (_event, enabled) => {
  win?.setFullScreen(!!enabled);
  return true;
});

// --- Rabisco na tela real (overlay) ------------------------------------
//
// Uma janela transparente esticada sobre o monitor compartilhado, desenhando
// o que a sala rabisca. Tres propriedades a fazem funcionar, e nenhuma e
// opcional:
//
//   click-through  `setIgnoreMouseEvents(true)` -- sem isso a janela come
//                  TODO clique da tela de quem esta compartilhando. E o
//                  requisito mais duro: um overlay que rouba o mouse
//                  transforma a tela da pessoa num quadro morto.
//   sempre por cima `setAlwaysOnTop(true, 'screen-saver')` -- o nivel comum
//                  fica abaixo de jogo em fullscreen sem borda, que e
//                  metade do uso deste app.
//   fora da captura `setContentProtection(true)` -- sem isso o overlay entra
//                  na propria captura e quem assiste ve cada traco DUAS
//                  vezes: o local, no canvas do tile, e o de volta, queimado
//                  no video. No Windows 10 2004+ isso vira
//                  WDA_EXCLUDEFROMCAPTURE, que some com a janela pro
//                  capturador sem pintar nada por cima dela.

/** Cria a janela e devolve ela com a promessa do carregamento. Quem fecha a
 * anterior e o `overlaySlot.abrir`. */
function createOverlayWindow(bounds) {
  const overlayWin = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    // focusable: false mantem o foco no jogo/documento por baixo -- a janela
    // nunca deve roubar o Alt+Tab de quem esta compartilhando.
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload-overlay.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // A pagina e estatica e sem interacao; deixar o Chromium hibernar o
      // renderer dela pararia o requestAnimationFrame que desenha o traco.
      backgroundThrottling: false,
    },
  });

  overlayWin.setIgnoreMouseEvents(true, { forward: true });
  const overlayUrl = pathToFileURL(path.join(__dirname, 'renderer', 'overlay.html')).href;
  lockNavigation(overlayWin.webContents, overlayUrl);
  overlayWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.setContentProtection(true);
  overlayWin.setMenuBarVisibility(false);
  overlayWin.on('closed', () => overlaySlot.fechada(overlayWin));
  // showInactive, nao show: aparecer nao pode tirar o foco do que a pessoa
  // esta fazendo.
  overlayWin.once('ready-to-show', () => {
    if (!overlayWin.isDestroyed()) overlayWin.showInactive();
  });
  // A promessa so resolve depois que a pagina carregou. Sem isso, o primeiro
  // `overlay:load` que o renderer mandar logo apos o start cairia num
  // webContents que ainda nao rodou o script -- `send` nao enfileira, e a
  // lousa que ja existia sumiria da tela real.
  return { janela: overlayWin, carregou: overlayWin.loadFile(path.join(__dirname, 'renderer', 'overlay.html')) };
}

function destroyOverlayWindow() {
  overlaySlot.fechar();
}

/** Manda um evento pra janela de rabisco, se ela existir e ja tiver carregado.
 * Silencioso de proposito: op de anotacao chega ~60x por segundo por pessoa
 * desenhando, e nenhuma delas vale um erro no log se a janela acabou de
 * fechar. */
function sendToOverlay(channel, payload) {
  const overlayWin = overlaySlot.janela;
  if (!overlayWin || overlayWin.isDestroyed()) return false;
  overlayWin.webContents.send(channel, payload);
  return true;
}

/** Abre o overlay pro que esta sendo compartilhado agora. Devolve por que
 * NAO abriu quando nao abriu -- o renderer usa isso pra avisar em vez de
 * deixar a pessoa achando que os amigos estao rabiscando no vazio.
 *   'window'  -> a fonte e uma janela, nao uma tela
 *   'display' -> o monitor sumiu entre a escolha e o ao vivo */
ipcMain.handle('overlay:start', async () => {
  if (!selectedDisplayId) return { ok: false, reason: 'window' };
  const bounds = boundsFor(selectedDisplayId, screen.getAllDisplays());
  if (!bounds) return { ok: false, reason: 'display' };
  // Cada pedido so mexe na janela que ele mesmo criou: dois starts
  // sobrepostos nao derrubam um ao outro (M-09 da auditoria 2026-11-25).
  const r = await overlaySlot.abrir(() => createOverlayWindow(bounds));
  if (!r.ok && r.reason === 'display') {
    logger.error('overlay: a janela de rabisco nao carregou:', r.erro?.message || r.erro);
  }
  // 'superseded': outro start ou um stop tomou o lugar. Nao e falha do
  // monitor, e o renderer nao mostra aviso pra um motivo que nao conhece.
  return r.ok ? { ok: true } : { ok: false, reason: r.reason };
});

ipcMain.handle('overlay:stop', () => {
  destroyOverlayWindow();
  return true;
});

ipcMain.handle('overlay:op', (_event, payload) => sendToOverlay('overlay:op', payload));
ipcMain.handle('overlay:load', (_event, payload) => sendToOverlay('overlay:load', payload));
ipcMain.handle('overlay:fx', (_event, payload) => sendToOverlay('overlay:fx', payload));

// Abre a pasta de logs no explorador de arquivos -- pra mandar pra quem for
// investigar um bug depois (ver golive #12).
// Janelas "Spotify Jam" e "Link" da Mesa: abre no navegador padrao o link
// que a pessoa clicou (e confirmou). So a pagina principal do app pede (nem
// iframe, nem Espiar, nem overlay), so os formatos de linkDaMesa, e no
// maximo um por segundo -- uma pagina travada em laco nao abre abas sem fim.
let ultimoLinkDaMesa = 0;
ipcMain.handle('mesa:abrir-link', async (event, { tipo, url } = {}) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
    return { ok: false, reason: 'origem' };
  }
  const destino = linkDaMesa(tipo, url);
  if (!destino) return { ok: false, reason: 'recusado' };
  const agora = Date.now();
  if (agora - ultimoLinkDaMesa < 1000) return { ok: false, reason: 'rapido' };
  ultimoLinkDaMesa = agora;
  try {
    await shell.openExternal(destino);
    return { ok: true };
  } catch (err) {
    logger.error('link da mesa nao abriu:', err?.message || err);
    return { ok: false, reason: 'falhou' };
  }
});

// Ajuda: destinos publicos fixos do site; somente a pagina principal pode pedir.
let ultimoLinkDeApoio = 0;
ipcMain.handle('comunidade:abrir', async (event, id) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
    return { ok: false, reason: 'origem' };
  }
  const destino = linkDeApoio(id);
  if (!destino) return { ok: false, reason: 'recusado' };
  const agora = Date.now();
  if (agora - ultimoLinkDeApoio < 1000) return { ok: false, reason: 'rapido' };
  ultimoLinkDeApoio = agora;
  try {
    await shell.openExternal(destino);
    return { ok: true };
  } catch (err) {
    logger.error('link de apoio nao abriu:', err?.message || err);
    return { ok: false, reason: 'falhou' };
  }
});

ipcMain.handle('logs:openFolder', () => {
  shell.openPath(logger.dir);
  return true;
});

// --- Audio por processo (WASAPI Process Loopback) -----------------------
//
// A API de captura por processo exige Windows build 20348+ e addon compilado.
// Carregar o addon nao comprova ativacao: startCapture confirma o resultado.
// Enumeracao valida vazia e falha de API sao resultados diferentes; nenhum
// deles autoriza ampliar uma captura de janela para o sistema inteiro.

// O addon de audio roda sincrono no main, junto com a sala e o log: chamada que demora vira linha
// `[diag] main: <chamada> levou N ms` (src/main/travadiag.js), para o "main travou" dizer quem foi.
const noMain = (nome, fn) => cronometrar(nome, fn, { log: (s) => logger.log(s) });

ipcMain.handle('audio:findDiscordPid', () => {
  if (!audioAddon) return 0;
  return noMain('audio.findDiscordRootPid', () => audioAddon.findDiscordRootPid());
});

ipcMain.handle('audio:getOwnPid', () => {
  if (!audioAddon) return 0;
  return process.pid;
});

// PIDs de todo processo com audio tocando agora no dispositivo de saida
// padrao -- base do modo "lista de inclusao" usado quando a pessoa
// compartilha a tela SEM incluir o Discord (ver startShare em app.js).
ipcMain.handle('audio:listRenderPids', () => {
  if (!audioAddon) return { ok: false, error: 'indisponivel' };
  try {
    return { ok: true, items: noMain('audio.listAudioRenderPids', () => audioAddon.listAudioRenderPids()) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

// Lista de processos (pid/ppid/name) pra montar a arvore do Discord e do
// proprio GoLive a partir dos PIDs "raiz" -- usado junto com
// audio:listRenderPids pra saber quais PIDs excluir da lista de inclusao.
ipcMain.handle('audio:listProcessNames', () => {
  if (!audioAddon) return { ok: false, error: 'indisponivel' };
  try {
    return { ok: true, items: noMain('audio.listProcessNames', () => audioAddon.listProcessNames()) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('audio:pidForSource', (_event, sourceId) => {
  if (!audioAddon || typeof sourceId !== 'string') return 0;
  // Id de janela do desktopCapturer no Windows tem a forma "window:<hwnd>:0".
  const match = /^window:(-?\d+):/.exec(sourceId);
  if (!match) return 0;
  try {
    return noMain('audio.pidForWindowHandle', () => audioAddon.pidForWindowHandle(Number(match[1])));
  } catch {
    return 0;
  }
});

// Servico de audio (src/main/audioservico.js): a captura por processo fora do main, com o PCM indo por uma
// MessagePort direto a AudioWorklet da pagina. Sem ele, a captura roda aqui no main, como antes.
const servicoAudio = criarServicoAudio({
  utilityProcess,
  MessageChannelMain,
  script: path.join(__dirname, 'main', 'audioservico-filho.js'),
  log: (l) => logger.log(l),
});

ipcMain.handle('audio:startCapture', async (event, { pid, exclude } = {}) => {
  if (!audioAddon || !pid) return { ok: false, error: 'indisponivel' };
  const sender = event.sender;
  if (servicoAudio.disponivel) {
    const captureId = nextCaptureId++;
    // Registrada ja na partida, como a do main: a limpeza da pagina (pararCapturasDe) alcanca a que sobe.
    const capture = { stop: () => servicoAudio.parar(captureId) };
    activeCaptures.set(captureId, capture);
    capturaDonos.set(capture, sender);
    const r = await servicoAudio.iniciar({
      captureId, pid, excluir: Boolean(exclude),
      // A porta nao atravessa o contextBridge: o preload a repassa a pagina, que a entrega a worklet.
      entregarPorta: (porta) => {
        if (sender.isDestroyed()) {
          porta.close();
          return;
        }
        sender.postMessage('audio:porta', { captureId }, [porta]);
      },
      aoFim: (erro, { semServico = false } = {}) => {
        if (activeCaptures.get(captureId) !== capture) return; // parada deliberada
        activeCaptures.delete(captureId);
        if (sender.isDestroyed()) return;
        if (semServico) {
          // O servico nao voltou (e nao e o laco de quedas): a captura segue aqui, no mesmo id. O no da
          // worklet passa a receber os blocos por 'audio:chunk' e a transmissao nao fica muda.
          void iniciarCapturaNoMain(sender, pid, exclude, captureId).then((m) => {
            if (m.ok) logger.log(`[som] captura nativa ${captureId} seguiu no main (${erro})`);
            else if (!m.parada && !sender.isDestroyed()) sender.send('audio:ended', captureId, m.error || erro);
          });
          return;
        }
        sender.send('audio:ended', captureId, erro);
      },
    });
    if (r.ok) return { ok: true, captureId, servico: true };
    // Parada enquanto subia (pagina limpa): nada de recomecar pelo main para quem ja saiu.
    if (!activeCaptures.delete(captureId)) return { ok: false, error: 'parada' };
    if (!r.semServico) return { ok: false, error: r.erro };
  }
  // Servico que caiu de novo e de novo com captura no ar: o mesmo defeito no main derrubaria o app.
  if (servicoAudio.recusaMain) return { ok: false, error: 'servico-caiu' };
  return iniciarCapturaNoMain(sender, pid, exclude);
});

/**
 * O caminho antigo: LoopbackCapture no main e cada bloco por IPC ('audio:chunk') a pagina. `captureId` ja
 * dado: a captura que o servico de audio deixou (a pagina segue com o mesmo no).
 */
function iniciarCapturaNoMain(sender, pid, exclude, captureId = nextCaptureId++) {
  return new Promise((resolve) => {
    let settled = false;

    // Descartar o passado e preferivel a deixar a conversa inteira atrasar. Vem da fila nativa limitada
    // ao mesmo horizonte do buffer WASAPI: e o main que atrasou. Vai pro logger (o console do main nao
    // chega aos arquivos de log), com o total desde o inicio da captura e no maximo uma linha a cada
    // 10 s -- uma escrita sincrona por chunk pesaria justo quando o main ja esta atrasado.
    // Descarte dentro da janela sai no fim dela: senao o ultimo lote so aparecia no proximo descarte, que
    // podia nunca vir (revisao do Codex, 12/2026).
    let perdidos = 0;
    let avisados = 0;
    let ultimoAvisoDescarte = -Infinity;
    let timerDescarte = null;
    // O saldo da janela sai mesmo com a captura ja parada (sao quatro caminhos de parada), marcado como tal
    // para ninguem ler um atraso de agora (rodada 4 do Codex).
    const avisarDescarte = (sampleRate, encerrada = false) => {
      ultimoAvisoDescarte = Date.now();
      avisados = perdidos;
      const ms = Math.round((perdidos / (sampleRate || 48000)) * 1000);
      if (encerrada) {
        logger.log(`[som] captura nativa ${captureId} (encerrada): ${perdidos} quadros descartados (${ms} ms)`);
        return;
      }
      logger.log(`[som] captura nativa ${captureId}: main atrasado, ${perdidos} quadros descartados (${ms} ms)`);
    };
    const onData = (samples, channels, sampleRate, droppedFrames = 0) => {
      if (sender.isDestroyed() || !activeCaptures.has(captureId)) return;
      if (droppedFrames) {
        perdidos += droppedFrames;
        const espera = ultimoAvisoDescarte + 10000 - Date.now();
        if (espera <= 0) avisarDescarte(sampleRate);
        else if (!timerDescarte) {
          timerDescarte = setTimeout(() => {
            timerDescarte = null;
            if (perdidos > avisados) avisarDescarte(sampleRate, !activeCaptures.has(captureId));
          }, espera);
          timerDescarte.unref?.();
        }
      }
      sender.send('audio:chunk', captureId, samples, channels, sampleRate);
    };
    // Parada antes de a ativacao responder: o stop() nativo espera a thread (join), que pode passar ate 5 s
    // ativando, com o main inteiro parado (revisao do Codex, 18/12/2026). Agora a pagina sabe o id antes (a
    // captura que o servico deixou continua aqui): a parada fica marcada e a thread para no onReady.
    let nativa = null;
    let pararAoResponder = false;
    const capture = {
      stop() {
        if (!settled) {
          pararAoResponder = true;
          return;
        }
        nativa.stop();
      },
    };
    const onReady = (ok, message) => {
      if (settled) {
        if (ok) return;
        if (activeCaptures.get(captureId) !== capture) return; // parada deliberada ou evento terminal duplicado
        activeCaptures.delete(captureId);
        try { noMain(`audio.pararCaptura ${captureId}`, () => capture.stop()); } catch { /* thread ja encerrada */ }
        if (!sender.isDestroyed()) sender.send('audio:ended', captureId, message);
        return;
      }
      settled = true;
      if (pararAoResponder) {
        try { noMain(`audio.pararCaptura ${captureId}`, () => nativa.stop()); } catch { /* thread ja encerrada */ }
        resolve({ ok: false, error: 'parada', parada: true });
        return;
      }
      if (ok) {
        resolve({ ok: true, captureId });
      } else {
        // `parada`: ja tinha saido do mapa (a pagina parou): nada de fim a contar a ela.
        const estava = activeCaptures.get(captureId) === capture;
        if (estava) activeCaptures.delete(captureId);
        resolve({ ok: false, error: message, parada: !estava });
      }
    };

    try {
      nativa = noMain('audio.iniciarCaptura',
        () => new audioAddon.LoopbackCapture(pid, !!exclude, onData, onReady));
      activeCaptures.set(captureId, capture);
      capturaDonos.set(capture, sender);
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

ipcMain.handle('audio:stopCapture', (_event, captureId) => {
  const capture = activeCaptures.get(captureId);
  if (!capture) return true;
  activeCaptures.delete(captureId);
  try {
    noMain(`audio.pararCaptura ${captureId}`, () => capture.stop());
  } catch {
    /* ja parada */
  }
  return true;
});
