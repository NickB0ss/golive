'use strict';

/*
 * Relay de captura de tela: faz o encoder de HARDWARE aceitar os quadros.
 *
 * O PROBLEMA (medido em 2026-09-05, RTX 3060, Electron 32 / Chromium 128):
 * uma track de `getDisplayMedia` com `contentHint = 'motion'` derruba o
 * encoder de hardware. O Chromium TENTA o MediaFoundation, ele falha
 * (`Media.VideoEncoder.WebRTC.HW.Status` = 16, zero quadros codificados) e
 * o WebRTC cai no OpenH264 em silencio -- sem erro, sem aviso, so `enc=`
 * mudando no [diag] pra quem soubesse olhar. Foi o que rodou por meses.
 *
 * Nao e o hint sozinho nem a captura sozinha: e a COMBINACAO. Medido:
 *
 *     captura direta + 'motion'  -> OpenH264 (software)     12,3-13,2 ms/quadro
 *     captura direta + 'detail'  -> MediaFoundation (HW)      8,8-9,0 ms/quadro
 *     captura direta + sem hint  -> MediaFoundation (HW)      8,4-8,7 ms/quadro
 *     CANVAS         + 'motion'  -> MediaFoundation (HW)      5,7-8,1 ms/quadro
 *
 * Por que nao so trocar o hint entao? Porque 'motion' e o unico que segura
 * o framerate, e isto e um app pra ver jogo (5 repeticoes de 20s):
 *
 *     'motion' (software): 56,0 / 56,2 / 55,8 / 55,6 / 55,5  -> 55,8 fps
 *     'detail' (hardware): 39,1 / 38,9 / 39,9 / 43,0 / 50,4  -> 42,3 fps
 *
 * 24% de framerate a menos, consistente; `maintain-framerate` melhora um
 * pouco e nao alcanca. Entao a saida e manter 'motion' numa track de
 * CANVAS, onde ele nao quebra nada: redesenhar cada quadro num canvas troca
 * o respaldo do buffer, o encoder de hardware aceita, e o hint continua
 * dizendo "priorize fluidez".
 *
 * RESULTADO (1080p60, 3 espectadores, 3 repeticoes):
 *
 *     hoje          OpenH264          28,8 / 28,2 / 29,0 % CPU   57 fps   15,4 ms
 *     com o relay   MediaFoundation   12,7 / 13,0 / 12,6 % CPU   57 fps    8,1 ms
 *
 * DETALHES QUE NAO SAO OPCIONAIS, todos com um teste que falhou antes:
 *
 *   - `MediaStreamTrackProcessor`, e nao um `<video>` intermediario. Com
 *     `<video>` + requestVideoFrameCallback o framerate oscila (42/57/57, e
 *     39/44/57 com o elemento no DOM) porque o relogio de renderizacao do
 *     elemento nao esta em fase com a captura. O Processor le da track: 1:1,
 *     57/57/57.
 *   - `captureStream(0)` + `requestFrame()`, e nao `captureStream(fps)`. A
 *     taxa fixa instala um amostrador com relogio proprio e perde ~15% dos
 *     quadros.
 *   - `frame.close()` em TODO quadro. O VideoFrame segura memoria de GPU; o
 *     pipeline trava depois de alguns quadros sem isso.
 *   - O canvas segue o tamanho do quadro que chega. E o que mantem o
 *     applyConstraints da escada de qualidade valendo: quando ela baixa a
 *     captura pra 720p, o relay acompanha sozinho.
 *
 * O QUE NAO FUNCIONA (testado, nao repetir):
 *   - `Processor -> Generator` sem canvas (repassar o quadro intacto):
 *     continua OpenH264. E o REDESENHO que troca o respaldo.
 *   - Detectar em runtime e trocar com `replaceTrack`: o WebRTC NAO
 *     reavalia o encoder na troca -- um sender que caiu em software fica em
 *     software. Por isso o relay entra ANTES da primeira oferta, sempre, em
 *     vez de ser ligado depois que o [diag] acusar software.
 *   - WebCodecs: nao alcanca o hardware a 1080p neste build, e em software
 *     e mais caro (18 ms/quadro) que o proprio OpenH264 do WebRTC.
 *
 * CONTEXTO DE GPU PERDIDO (spike 2026-10-25, Electron 44, processo de GPU
 * derrubado com a janela minimizada): o canvas 2D acelerado passa a
 * responder `isContextLost() === true` na hora e para de emitir quadro,
 * sem `contextlost` nem restauracao enquanto a pagina estiver escondida --
 * e quem transmite quase sempre esta com o jogo por cima. Foi o que deixou
 * o sala-de-6 do laboratorio sem imagem ate a janela da Ana aparecer. Um
 * canvas criado DEPOIS da queda funciona mesmo escondido, entao o laco
 * refaz a saida e avisa quem chamou (`onTrackChange`) para trocar a track
 * nos senders.
 *
 * TELA PARADA (medido em 2026-10-25, spike com captura WGC real de uma
 * janela, Electron 44 e NVENC): a captura so entrega quadro quando a tela
 * muda, e o laco so desenha quando chega quadro. Tela parada virava ZERO
 * quadros no fio, e isso tinha dois efeitos:
 *
 *   - o vigia de quem assiste via "RTP +0, caminho vivo", diagnosticava
 *     "origem parou de enviar video" e refazia a conexao 8 s depois;
 *   - o ultimo quadro do movimento ficava na tela para sempre. Com 500 kbps
 *     ele sai com QP 51 (o pior); sem quadros seguintes o encoder nunca o
 *     refina.
 *
 * Por isso o relay REPETE o canvas quando a captura fica quieta por
 * `REPETIR_MS`. Medido com o mesmo cenario: ~4 quadros/s e ~100 B/s com a
 * tela parada, o vigia nao dispara e o QP desce 45 -> 36 -> 28 -> 19 -> 16
 * em ~8 s. Detalhe que o spike pegou: `requestFrame()` com o canvas
 * inalterado NAO emite quadro nenhum; e preciso desenhar alguma coisa antes,
 * e o repetidor pinta 1 pixel preto no canto (invisivel na tela inteira).
 *
 * A primeira versao copiava 1 pixel do canvas sobre ele mesmo. No canvas
 * `desynchronized` isso le a imagem que esta sendo escrita: o processo de
 * GPU acusa "Attempting to read from the active output mailbox"
 * (raster_decoder) e grava um minidump a cada vez, suspendendo a GPU
 * enquanto grava. Um dos dumps de 12/2026 caiu junto com a captura nativa
 * despencando de 54 para 3 quadros/s. Desenho de cor solida nao le nada.
 *
 * Ver a nota de investigacao completa na memoria do projeto.
 */

(function (root) {
  // Sem quadro novo da captura por este tempo, o canvas e reemitido. 200 ms
  // da ~5 quadros/s de tela parada: o bastante para o encoder refinar a
  // imagem e o vigia (6 s) ver o fio vivo, e barato (~100 B/s medidos).
  const REPETIR_MS = 200;

  /** As duas APIs de que o relay depende. Faltando qualquer uma, quem chama
   * segue com a track de captura crua -- pior encoder, mas funciona. */
  function isSupported(escopo) {
    const g = escopo || root;
    return typeof g.MediaStreamTrackProcessor === 'function'
      && typeof g.HTMLCanvasElement === 'function'
      && typeof g.HTMLCanvasElement.prototype.captureStream === 'function';
  }

  function evenCanvasDimension(value, fallback) {
    const dimension = Number(value) || fallback;
    // H.264 hardware recusa impar; desenhar um pixel a menos so estica o
    // quadro de forma imperceptivel, mas mantem o encoder em hardware.
    return Math.max(2, Math.floor(dimension / 2) * 2);
  }

  /** Canvas, contexto e track de saida de um relay, ou `null` quando o
   * navegador nao entrega algum dos tres. */
  function montarSaida(doc, width, height) {
    const canvas = doc.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    if (!ctx) return null;
    const track = canvas.captureStream(0).getVideoTracks()[0];
    if (!track) return null;
    // O ponto de tudo isto: 'motion' vive na track do CANVAS, onde nao
    // derruba o encoder de hardware.
    track.contentHint = 'motion';
    return { canvas, ctx, track };
  }

  /** Envolve `sourceTrack` num relay por canvas e devolve
   * `{ track, stop }` -- ou `null` quando nao da pra montar (sem suporte,
   * ou track invalida). `stop()` para o laco e a track de saida; a track de
   * ORIGEM continua viva e e responsabilidade de quem chamou (no GoLive
   * quem a fecha e o stopShare, junto do resto da captura).
   *
   * `onFrameError` recebe o primeiro erro do laco, se houver: o laco morre
   * em silencio de outra forma, e uma tela que congela sem log foi
   * exatamente o tipo de problema que originou esta investigacao.
   *
   * `stats()` devolve um snapshot acumulado desde a criacao. Os tempos
   * usam o relogio monotono, substituivel por `opts.now` nos testes.
   *
   * `onTrackChange(nova, antiga)` avisa que o contexto do canvas se perdeu e
   * a saida foi refeita: `track` passa a ser `nova`, e quem chamou precisa
   * troca-la nos senders. A antiga ja vem encerrada logo depois do aviso. */
  function create(sourceTrack, opts) {
    const o = opts || {};
    const doc = o.document || (typeof document !== 'undefined' ? document : null);
    if (!doc || !sourceTrack || !isSupported(o.escopo)) return null;

    const g = o.escopo || root;
    let leitor;
    try {
      leitor = new g.MediaStreamTrackProcessor({ track: sourceTrack }).readable.getReader();
    } catch {
      return null; // track ja encerrada, ou tipo que o Processor recusa
    }

    const settings = typeof sourceTrack.getSettings === 'function' ? sourceTrack.getSettings() : {};
    // Um tamanho inicial plausivel evita um primeiro quadro esticado; o
    // laco corrige no primeiro frame de qualquer jeito.
    const primeira = montarSaida(doc, evenCanvasDimension(settings.width, 1920), evenCanvasDimension(settings.height, 1080));
    if (!primeira) {
      try { leitor.cancel(); } catch { /* ja cancelado */ }
      return null;
    }
    let { canvas, ctx, track } = primeira;
    let contextResets = 0;

    // Contexto perdido: troca canvas e track. Sem canvas novo agora, segue
    // no perdido e tenta de novo no proximo quadro.
    const refazerSaida = () => {
      const nova = montarSaida(doc, canvas.width, canvas.height);
      if (!nova) return;
      const antiga = track;
      ({ canvas, ctx, track } = nova);
      contextResets += 1;
      try { o.onTrackChange?.(track, antiga); } catch { /* quem chamou nao derruba o laco */ }
      try { antiga.stop(); } catch { /* ja parada */ }
    };

    let vivo = true;
    const now = typeof o.now === 'function' ? o.now : () => root.performance.now();
    let sourceFrames = 0;
    let quadros = 0;
    let repeticoes = 0;
    let drawMsTotal = 0;
    let lastSourceFrameAtMs = null;
    let lastOutputFrameAtMs = null;
    // `desenhou`: ja ha imagem no canvas (antes disso, repetir mandaria um
    // quadro vazio). `chegouQuadro`: a captura entregou quadro desde o
    // ultimo olhar do repetidor.
    let desenhou = false;
    let chegouQuadro = false;

    // Os relogios entram por opts nos testes. O padrao chama pelo escopo:
    // setInterval solto, sem `this`, lanca "Illegal invocation" no browser.
    const agendar = o.setInterval || ((fn, ms) => root.setInterval(fn, ms));
    const desagendar = o.clearInterval || ((id) => root.clearInterval(id));
    let repetidor = agendar(() => {
      if (!vivo) return;
      if (chegouQuadro || !desenhou) {
        chegouQuadro = false;
        return;
      }
      try {
        // Um pixel opaco no canto marca o canvas como alterado. Nunca copiar
        // o canvas sobre ele mesmo: ver TELA PARADA no topo.
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, 1, 1);
        track.requestFrame?.();
        repeticoes += 1;
        lastOutputFrameAtMs = now();
      } catch {
        /* canvas indisponivel neste olhar; o proximo tenta de novo */
      }
    }, REPETIR_MS);
    // Node (testes): o intervalo nao segura o processo vivo.
    if (repetidor && typeof repetidor === 'object') repetidor.unref?.();
    const encerrarLaco = () => {
      vivo = false;
      if (repetidor == null) return;
      desagendar(repetidor);
      repetidor = null;
    };
    const notificarErro = (err) => {
      if (!vivo) return;
      encerrarLaco();
      o.onFrameError?.(err);
    };

    (async () => {
      while (vivo) {
        const atual = leitor;
        let r;
        try {
          r = await atual.read();
        } catch (err) {
          if (atual !== leitor) continue;
          notificarErro(err);
          break;
        }
        if (!vivo || atual !== leitor) {
          // A leitura antiga pode ja ter resolvido com um frame quando o
          // swap ou stop cancela o leitor. A nova origem ja e a dona da saida.
          try { r.value?.close(); } catch { /* ja fechado */ }
          continue;
        }
        if (r.done) break;
        const frame = r.value;
        try {
          sourceFrames += 1;
          lastSourceFrameAtMs = now();
          if (ctx.isContextLost?.()) refazerSaida();
          const w = evenCanvasDimension(frame.displayWidth, canvas.width);
          const h = evenCanvasDimension(frame.displayHeight, canvas.height);
          if (w && h && (canvas.width !== w || canvas.height !== h)) {
            canvas.width = w;
            canvas.height = h;
          }
          // Tempo sincrono da chamada no renderer; o trabalho da GPU pode
          // continuar depois que drawImage volta.
          const largura = canvas.width;
          const altura = canvas.height;
          const inicioDesenho = now();
          try {
            ctx.drawImage(frame, 0, 0, largura, altura);
          } finally {
            drawMsTotal += now() - inicioDesenho;
          }
          // requestFrame e o que entrega UM quadro pra track de saida --
          // sem ele o captureStream(0) nao emite nada.
          track.requestFrame?.();
          quadros += 1;
          lastOutputFrameAtMs = now();
          desenhou = true;
          chegouQuadro = true;
        } catch (err) {
          notificarErro(err);
          break;
        } finally {
          try { frame.close(); } catch { /* ja fechado */ }
        }
      }
      // Laco morto (fonte encerrada ou erro) nao vira imagem parada: repetir
      // o ultimo quadro esconderia a falha de quem assiste.
      encerrarLaco();
    })();

    return {
      get track() { return track; },
      quadros: () => quadros,
      repeticoes: () => repeticoes,
      stats: () => ({
        nowMs: now(),
        sourceFrames,
        drawnFrames: quadros,
        repeatedFrames: repeticoes,
        drawMsTotal,
        lastSourceFrameAtMs,
        lastOutputFrameAtMs,
        contextResets,
        loopRunning: vivo,
      }),
      swapSource(newTrack) {
        if (!vivo) return false;
        let novoLeitor;
        try {
          novoLeitor = new g.MediaStreamTrackProcessor({ track: newTrack }).readable.getReader();
        } catch {
          return false;
        }
        const leitorAntigo = leitor;
        leitor = novoLeitor;
        try { leitorAntigo.cancel(); } catch { /* ja cancelado */ }
        return true;
      },
      stop() {
        encerrarLaco();
        try { leitor.cancel(); } catch { /* ja cancelado */ }
        try { track.stop(); } catch { /* ja parada */ }
      },
    };
  }

  const api = { isSupported, create, REPETIR_MS };

  root.GoLive = root.GoLive || {};
  root.GoLive.screenrelay = api;

  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : global);
