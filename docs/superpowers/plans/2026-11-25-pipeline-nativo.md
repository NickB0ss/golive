# Pipeline nativo de transmissão (captura, encode e transporte próprios)

**Objetivo:** a imagem de um jogo pesado chegar a quem assiste a 60 fps estáveis,
sem passar pelo renderer, pelo canvas nem pela cópia para a CPU do Chromium.
**Base:** `c5c7104` (branch `claude/focused-clarke-2pakf3`, sobre a 0.28.1).
**Especificação:** `docs/2026-11-25-reavaliacao-compartilhamento-jogos.md`.
**Decisões e problemas:** `docs/decisoes-e-problemas/` (índice no `README.md` de lá).

## Comece aqui (próxima sessão)

1. Ler este arquivo inteiro e o índice de `docs/decisoes-e-problemas/`.
2. **04/12/2026: rodada grande na 0.30.3 e consertos na versão 0.30.4.** Com a tela parada o exe
   ficava mudo e o vigia de quem assiste refazia a conexão a cada 20 s (a tela "parava e voltava"); agora ele
   recodifica a última imagem a cada 200 ms, e o vigia de quem assiste deixa em paz o tile que já está no
   nativo; e os pacotes de cada quadro saem no ritmo da taxa alvo em vez de rajada de ~2 ms; e quem abre o
   exe com a tela já parada recebe o primeiro quadro (antes o encoder recém-criado o recusava e ele se
   perdia). Na sessão da noite o GoLive chegou a 22 GB de memória (evento do Windows), sem reproduzir na
   bancada: o log agora tem `[diag] memoria` por processo (ver o Registro).
   **Próximo:** rodada na 0.30.4 (que leva também a P4.4), com os logs de quem assiste, para ver se a perda e
   o tempo da taxa no piso (41 % na rodada de 03/12) caem, e o que a linha de memória mostra.
   **03/12/2026 (noite): P4.4 e P4.2 em parte, sem versão nova.** Quem assiste agora escreve
   `[diag] nativo-recepcao` (rede, main) e `[diag] nativo-tela` (decoder, renderer) a cada 10 s: na
   rodada com 2 PCs, o log de quem assiste diz o que chegou e o que foi para a tela. O Defender não
   acusou nada no exe (build local e o da 0.30.3 instalada). O próximo passo continua a rodada com 2
   PCs abaixo; as linhas novas só entram no instalador numa próxima versão.
   **03/12/2026: 0.30.3 — P2.7 em código e tela parada.** Além da volta automática abaixo, o exe
   recodifica a última imagem convertida quando há keyframe pedido e nenhum quadro novo do WGC
   (sessão nova, perda, volta da pausa; `native/media/main.cc`): quem entra com a tela parada recebe a
   imagem pelo nativo em vez de cair no WebRTC. **Próximo:** rodada com 2 PCs pelo instalador da
   0.30.3: roteiro do P2.6 com os passos 6 (pausa, troca de fonte, parar) e 7 (matar o exe), log dos
   dois lados, e de preferência a medição de áudio × vídeo do P2.8 na mesma rodada.
   **03/12/2026: P2.7 em código (volta automática).** O que faltava da volta ao
   WebRTC: (1) exe que não sobe (ENOENT/EACCES chegam sem `exit` e o envio ficava "no ar") agora faz
   `iniciarEnvio` devolver `ok:false`; (2) a porta do main encerra com "falha" a sessão que passa 5 s
   sem nenhum quadro desde a abertura (fora a pausa), mesmo com OLA chegando; (3) quem assiste desiste
   do nativo com ~5 s de quadros chegando sem nenhum decodificado no meio da sessão; (4) tile que estava
   no nativo e volta por falha (`falha`, `silencio`, `limite`) mostra por 8 s "O vídeo nativo falhou;
   voltou ao vídeo padrão" no chip de saúde. A queda do exe no meio já voltava desde o P2.6.
   A rodada com 2 PCs ganha o passo 7 do roteiro: matar o `golive-media.exe` no Gerenciador de
   Tarefas no meio da transmissão (o "pronto quando" do P2.7).
   **02/12/2026 (noite, depois): 0.30.2 — nativo ligado para todos ([[D-15-nativo-ligado-por-padrao|D-15]]).**
   Na 2ª rodada o WebRTC de quem recebe o nativo foi suspenso como devia e a rede ficou limpa, mas um
   corte por atraso 2 s depois de a sessão ligar levou a taxa ao piso (1500) e ela levou ~2 min para
   voltar. `taxa.js` agora tem aquecimento de 3 s, o corte por atraso é só de 20 % e cada corte vai
   ao log com os números. A 0.30.2 também leva o exe no instalador (P4.1), liga o nativo por padrão
   (sem a variável; `GOLIVE_VIDEO_NATIVO=0` desliga) e põe a opção "Vídeo nativo (experimental)" nas
   Configurações (Diagnóstico). **Próximo:** rodada com 2 PCs pelo instalador da 0.30.2, com o log
   dos dois lados e o passo 6 do roteiro (pausa, troca de fonte, parar); depois o resto do P2.7 (aviso
   no tile e volta sem quadros em 5 s).
   **02/12/2026 (noite): 0.30.1 publicada.** A 1ª rodada com 2 PCs foi feita (Registro: o exe
   ficou em 58–61 fps; a rede perdeu 6–16 % com os dois caminhos mandando vídeo juntos). A 0.30.1
   suspende o vídeo WebRTC de quem já recebe o nativo, conserta o corte de taxa e limita a rajada do
   encoder. **Próximo:** a 2ª rodada com 2 PCs na 0.30.1 (mesmo roteiro do P2.6, conferir as linhas
   `[nativo] video WebRTC de #N: suspenso` e a perda nos relatórios); depois o P2.7 (opção na
   interface e volta automática) junto com o P4.1 (exe no instalador).
   **02/12/2026: P2.6 em código, falta o teste com 2 PCs.** O exe manda por UDP (sessões pelo stdin,
   `native/media/enviador.*`); a sinalização tem `nativo-oferta/resposta/fim`; o main sobe o exe e a
   porta (`src/main/videonativo/{gerente,ipc}.js`); o renderer oferece, aceita e troca o vídeo do tile
   (`src/renderer/videonativo-sala.js`). Ligado só com `GOLIVE_VIDEO_NATIVO=1` em quem transmite; o
   WebRTC continua em paralelo. Num PC só, o caminho ao vivo passou na bancada
   (`npx electron tools/media-nativo/receptor-bancada.js --ao-vivo`). **Próximo: o roteiro de 2 PCs do
   P2.6 (abaixo) e depois o P2.7.**
   **02/12/2026: P2.5 feito na bancada.** 1080p60 gravado pelo exe toca liso pelo protocolo UDP de
   verdade (60 fps exibidos, 0 descartes), com a porta do main (`src/main/videonativo/porta.js`) e o
   decodificador do renderer (`src/renderer/videonativo.js`). A track ainda não entra no tile do app:
   isso depende de saber de quem é a sessão, que é o **P2.6 (próximo)**. Bancada:
   `node tools/media-nativo/gravar-amostra.js` e
   `npx electron tools/media-nativo/receptor-bancada.js --arquivo lab-out/media-nativo/amostra-1080p60.h264`.
   **01/12/2026: Fase 1 encerrada.** O dono aceitou o portão do P1.7 com as duas rodadas de ~1 min
   ([[D-14-portao-da-fase-1-aceito|D-14]]). **Próximo: Fase 2, P2.5** (receptor com WebCodecs): já dá
   para gravar um `.h264` de teste com `golive-media --saida` e tocar num tile por um script de envio.
   P2.1–P2.4 já estão prontos em JS (e o reenvio em C++); ligar na sala é o P2.6.
   **01/12/2026 (noite), P1.7 em parte:** duas rodadas de ~1 min com Dead by Daylight em 1080p
   (uma com o GoLive fechado, outra com ele aberto capturando a tela). O exe ficou em 60 fps de captura
   e ~59–60 de encode nas duas, enquanto o app, na mesma hora, capturava 33–37 fps. O portão passou nas
   duas, mas cada uma teve só 1 minuto completo (o portão pede 5 min, 3 vezes, nos dois jogos). Falta:
   uma rodada de 5 min sem Ctrl+C (o importante: minutos seguidos) e, se der, o Fortnite. Ver Registro
   e [[P-02-captura-do-chromium-passa-pela-cpu|P-02]].
   **02/12/2026:** P1.6 feito (`tools/media-nativo/rodar.js` + `resumo.js`). **Próximo: P1.7, precisa
   de jogo.** Com o Dead by Daylight aberto em 1080p e o GoLive fechado:
   `node tools/media-nativo/rodar.js --rotulo dbd-1080p --janela-titulo "Dead by Daylight"` (5 min,
   3 vezes), e o mesmo com o GoLive transmitindo a mesma cena para o `cap=` de comparação. O resumo
   de cada rodada (com o portão) fica em `lab-out/media-nativo/`.
   **02/12/2026 (madrugada):** P1.5 feito: o exe grava H.264 do encoder de hardware (NVIDIA H.264
   Encoder MFT aqui), conferido por `node tools/media-nativo/conferir-h264.js` (decodifica no ffmpeg
   sem erro). Próximo: **P1.6** (resumo de uma rodada de 5 min em `tools/media-nativo/rodar.js`; as
   métricas da linha JSON já estão quase todas prontas) e depois a medição com jogo do **P1.7**, que
   também fecha os critérios com jogo do P1.3 e do P1.4.
   **01/12/2026 (madrugada):** P1.4 feito (conversão NV12 na GPU, cores conferidas byte a byte).
   Próximo: **P1.5, encoder MFT de hardware** (entra na thread do pipeline, depois do `Converter`,
   em `native/media/main.cc`). Pendentes que precisam de jogo aberto: o critério do P1.3 (abaixo) e o
   do P1.4 (`conversao_ms_p95` < 2 ms; sem jogo dá 3–6 ms, com a GPU em clock baixo).
   **01/12/2026 (fim da noite):** P1.2 e P1.3 feitos no Windows. A captura WGC funciona (janela e
   monitor, redimensionamento, janela fechada → saída 4), conferida com a bancada
   `node tools/media-nativo/captura-janela.js`. **Falta do P1.3 só o critério com jogo:** rodar
   `golive-media.exe --janela <hwnd do jogo> --fps 60` com Dead by Daylight aberto e ver
   `captura` acompanhar o FPS do jogo até 60. Depois: **P1.4** (BGRA → NV12 na GPU).
   P1.2 concluído no Windows (dispositivo D3D11 no adaptador do
   monitor, prioridade lida de volta na métrica `gpu`; ver Registro).
   **01/12/2026 (noite):** P0.2 feito em parte (1 rodada off e 1 high com Dead by Daylight;
   ver Registro e [[P-01-gpu-saturada-pelo-jogo|P-01]]). HIGH ajuda pouco e custa ~10 fps no jogo; a
   captura fica em 30–35 fps nos dois modos. **P0.3 decidido:** prioridade desligada por padrão,
   com opção em Configurações → Diagnóstico. P2.3 em C++ concluído (#104). **P0.4:** 0.29.0
   lançada em 01/12/2026. Próximo: a Fase 1 (P1.2), que precisa de Windows. **01/12/2026:** P0.1 concluído no Windows (ver Registro). Texto anterior: o passo atual era o **P0.1** (precisa de Windows). P1.1, P2.1 e P2.2 já foram adiantados
   na nuvem (27/11); P2.3 e P2.4 ficaram prontos em JS (27/11). Falta portar o buffer de
   reenvio para C++ (P2.3). Sem Windows, o próximo é esse porte; depois o P2.6 precisa de Windows. Ver `docs/2026-11-27-continuar-daqui.md`.
   O passo de medição continua sendo o **P0.1**. Os passos de código só começam depois de
   P0.1 e P0.2 terem resultado registrado, porque o P0.2 diz se a Fase 0 sozinha
   já resolveu parte do problema.
3. Se não houver um PC Windows com jogo disponível na sessão, dá para
   adiantar o **P1.1** e o **P2.1**, que não dependem de medição.
4. A cada passo concluído, marcar o `[x]`, anotar o resultado em uma linha
   na seção "Registro" do fim deste arquivo, e criar ou atualizar a nota
   correspondente em `docs/decisoes-e-problemas/`.

## Restrições globais

- O caminho WebRTC atual continua funcionando e é o padrão até a Fase 2 ser
  aprovada. O nativo entra como opção experimental, com volta automática.
- Sem bibliotecas de terceiros no pipeline nativo: só Windows SDK
  (WGC, D3D11, Media Foundation, Winsock). Ver [[D-04-so-apis-do-windows|D-04]].
- O protocolo de sinalização e a trava de versão continuam valendo: sala só
  com a mesma versão, então não há compatibilidade entre versões a manter.
- Texto visível só por `t()`, nas três línguas (regra de `src/renderer/AGENTS.md`).
- `npm test` e `npm run lint` verdes em todo commit.
- Cada medição com jogo: mesma cena com movimento, 3 repetições, anotar
  jogo, resolução, FPS do jogo, uso de GPU e FPS recebido.

## Visão geral das fases

| Fase | O que entrega | Muda o app para o usuário? | Portão para seguir |
|---|---|---|---|
| 0 | Prioridade de GPU/CPU durante a transmissão (código pronto) | Sim, já na próxima versão | Medição A/B com jogo |
| 1 | `golive-media.exe` que captura e codifica em arquivo | Não (ferramenta de bancada) | 1080p60 sob jogo a 99% de GPU |
| 2 | Transporte UDP 1:1 + decode WebCodecs + opção experimental | Sim, opt-in | Multi-PC melhor que WebRTC |
| 3 | Árvore repassando pacotes sem re-encode | Sim, opt-in | 1, 2 e 4 espectadores |
| 4 | Empacotamento, robustez e virar padrão | Sim | Uma semana de uso real |

---

## Fase 0 — Prioridade de GPU (implementada, falta validar)

Código: `native/src/gpu_priority.cc`, `src/main/gpupriority.js`, ligação em
`src/main.js` (`applyKeepAwake`). Decisões: [[D-01-prioridade-gpu-high|D-01]], [[D-02-prioridade-segue-keep-awake|D-02]]. Problema: [[P-01-gpu-saturada-pelo-jogo|P-01]].

### P0.1 — Compilar e conferir no Windows
- **O que faz:** gera o `golive_audio.node` com a função nova e confirma que
  a prioridade é aplicada de verdade.
- **Passos:**
  - [x] `npm run build:native` no Windows (MSVC). Compilou em 01/12/2026 (MSVC 14.44), ver Registro.
  - [x] `npm start`, entrar numa sala e compartilhar a tela.
  - [x] Achar no log a linha `[gpu] prioridade high: …` e conferir `ok(lida=4)` no `GPU` e no `Browser`.
  - [x] Parar de compartilhar e conferir `[gpu] prioridade normal restaurada em N processo(s)`.
  - [ ] Opcional: conferir no Process Explorer a prioridade "Acima do normal" nos processos do app.
- **Se falhar:** `falhou(0xc0000061)` é falta de privilégio; testar como
  administrador e registrar em [[P-08-prioridade-high-pode-exigir-privilegio|P-08]]. `sem-acesso(win32=5)` em algum
  processo é o sandbox do Chromium recusando `OpenProcess`; anotar qual tipo.
- **Pronto quando:** a linha aparece com `ok` no `GPU` e no `Browser`, e `cpu=ok` no renderer principal.
  (Corrigido em 01/12/2026: o renderer roda com win32k travado e o D3DKMT o recusa com
  `0xc000000d`; isso é esperado, porque quem manda trabalho à GPU é o processo de GPU. O log
  mostra `gpu=sem-contexto(sandbox)` nele.)

### P0.2 — Medição A/B com jogo real
- **O que faz:** mede se a prioridade melhora o FPS entregue e quanto custa no jogo.
- **Passos:**
  - [x] Cenário: 2 PCs, 1080p60, Fortnite e Dead by Daylight, GPU perto de 99%.
        (01/12: só Dead by Daylight; uso de GPU não anotado.)
  - [ ] Rodar com `GOLIVE_PRIORIDADE_GPU=off` (3×) e sem a variável (3×).
        (01/12: 1× cada; o dono parou aí.)
  - [x] Anotar por rodada: `cap=` médio da linha `[diag]` na origem, FPS recebido, FPS do jogo.
        `node tools/ab-gpu/resumir.js <logs>` monta a tabela da origem; a linha
        `[diag] captura-local: entrada=` mede a captura mesmo com o encode suspenso.
  - [ ] Repetir uma rodada com `GOLIVE_PRIORIDADE_GPU=realtime` só para medir (não é o padrão, ver [[D-01-prioridade-gpu-high|D-01]]).
  - [ ] Repetir uma rodada com o FPS do jogo limitado para ~85% de GPU, sem a variável.
- **Pronto quando:** a tabela está no "Registro" deste arquivo e em [[P-01-gpu-saturada-pelo-jogo|P-01]].

### P0.3 — Decidir o padrão
- **O que faz:** fecha a classe padrão com base no P0.2.
- **Passos:**
  - [ ] HIGH ajudou e o custo no jogo é aceitável → manter, atualizar [[D-01-prioridade-gpu-high|D-01]] para "validada".
  - [ ] HIGH não muda nada → registrar; a Fase 1 passa a ser obrigatória.
  - [x] (01/12/2026) HIGH ajuda pouco e custa ~10 fps no jogo → desligada por padrão, opção
        "Prioridade de GPU ao transmitir" em Configurações → Diagnóstico (`config.gpuPriority`,
        IPC `gpu:prioridade`, `definirModo`). `GOLIVE_PRIORIDADE_GPU` manda sobre a opção.
        A Fase 1 passa a ser obrigatória.
  - [ ] REALTIME muito melhor e sem travar → avaliar com cuidado (ver [[P-09-realtime-pode-travar-nvenc|P-09]]).
- **Pronto quando:** [[D-01-prioridade-gpu-high|D-01]] tem status final.

### P0.4 — Lançar
- **O que faz:** sai numa versão para os amigos usarem.
- **Passos:**
  - [x] Bump de versão, `npm run release:check`, notas do release citando a opção nova (desligada
        por padrão) e o custo de FPS no jogo quando ligada. (0.29.0, 01/12/2026; `ws` 8.23.1
        junto, para o `npm audit` de produção.)
  - [ ] Opcional: mostrar no painel de estatísticas "Prioridade de GPU: alta / normal / indisponível"
        (i18n nas três línguas). Precisa de um IPC novo `gpu:prioridade-estado`.
- **Pronto quando:** release publicado.

---

## Fase 1 — Spike de captura e encode nativos

Prova que a imagem consegue ir da captura ao encoder sem sair da GPU, a
60 fps, com o jogo saturando a GPU. Só grava em arquivo: ainda sem rede.
Decisões: [[D-03-processo-auxiliar-golive-media|D-03]], [[D-04-so-apis-do-windows|D-04]], [[D-05-spike-em-arquivo-antes-da-rede|D-05]]. Problemas: [[P-02-captura-do-chromium-passa-pela-cpu|P-02]], [[P-07-duas-gpus-e-desktop-duplication|P-07]].

### P1.1 — Esqueleto do `golive-media.exe`
- **O que faz:** cria o processo auxiliar e o jeito de compilar.
- **Passos:**
  - [x] Pasta `native/media/` com `main.cc` e o protocolo de linha de comando:
        `--janela <hwnd> | --monitor <indice>`, `--fps`, `--kbps`, `--saida <arquivo.h264>`, `--segundos`.
  - [x] Saída de métricas: uma linha JSON por segundo no stdout (ver P1.6). Erros no stderr.
  - [x] Controle pelo stdin, uma linha JSON por comando: `{"cmd":"keyframe"}`,
        `{"cmd":"kbps","valor":6000}`, `{"cmd":"parar"}`. Serve para a Fase 2.
  - [x] Build: tentar um segundo target `"type": "executable"` no `binding.gyp`, para usar o mesmo
        `npm run build:native`. Se o node-gyp atrapalhar (hook de delay-load, flags de addon),
        usar um `CMakeLists.txt` só para o exe e registrar a escolha numa nota nova `D-11`.
  - [x] `.gitignore` e `scripts/check-environment.js` cientes do exe novo.
- **Não faz:** captura nem encode ainda; só sobe, lê argumentos, responde `parar` e sai com código 0.
- **Pronto quando:** `golive-media.exe --segundos 2` sai com 0 e imprime 2 linhas JSON.

### P1.2 — Dispositivo D3D11 com prioridade
- **O que faz:** cria o dispositivo de GPU certo, já com prioridade alta.
- **Passos:**
  - [x] Escolher o adaptador do monitor capturado (LUID via `IDXGIOutput`), não o adaptador 0.
        Há PCs com duas GPUs iguais ([[P-07-duas-gpus-e-desktop-duplication|P-07]]).
        (`native/media/dispositivo.cc`: origem → HMONITOR → saída DXGI → adaptador. `--monitor N`
        segue a ordem do `EnumDisplayMonitors`; janela usa `MonitorFromWindow`.)
  - [x] `D3D11CreateDevice` com `D3D11_CREATE_DEVICE_VIDEO_SUPPORT | BGRA_SUPPORT`.
  - [x] `IDXGIDevice::SetGPUThreadPriority(7)` e `D3DKMTSetProcessSchedulingPriorityClass(HIGH)`
        no próprio processo (reaproveitar `gpu_priority.cc`). Argumento novo
        `--prioridade-gpu off|high|realtime` (padrão high), para o P1.7 medir com e sem.
  - [x] `ID3D10Multithread::SetMultithreadProtected(TRUE)` (a captura chega em outra thread).
- **Pronto quando:** a métrica imprime o nome do adaptador e a prioridade lida de volta.

### P1.3 — Captura WGC
- **O que faz:** recebe os quadros do jogo como textura, sem cópia para a CPU.
- **Passos:**
  - [x] C++/WinRT (já vem no Windows SDK): `GraphicsCaptureItem` a partir do HWND
        (`IGraphicsCaptureItemInterop::CreateForWindow`) e do HMONITOR (`CreateForMonitor`).
        (`native/media/captura.{h,cc}`, liga `windowsapp.lib`.)
  - [x] `Direct3D11CaptureFramePool::CreateFreeThreaded` com 2 buffers, `BGRA8`.
  - [x] `IsBorderRequired(false)` quando disponível (Windows 11) e `IsCursorCaptureEnabled(true)`.
  - [x] Tratar `FrameArrived`: pegar a textura, copiar para uma textura própria (`CopyResource`, na GPU)
        e soltar o quadro do pool na hora. (`CopySubresourceRegion` do conteúdo para um anel de
        3 texturas; teto de FPS por prazo no carimbo do quadro.)
  - [x] Mudança de tamanho da janela: recriar o pool com o tamanho novo.
  - [x] Mapear a fonte escolhida no app para HWND/HMONITOR: janela já vem como
        `window:<hwnd>:0` (ver `audio:pidForSource` em `main.js`); monitor precisa casar o
        `display_id` do Electron com o HMONITOR (`EnumDisplayMonitors` + nome do dispositivo).
        (Feito pelo retângulo físico: `golive-media --listar-monitores` + `screen.dipToScreenRect`
        do display da fonte, em `src/main/videonativo/origem.js`. Chamar isso do main fica no P2.6.)
  - [x] Achado: o WGC entrega no máximo ~60 fps por padrão ([[P-11-wgc-limita-a-60-fps-por-padrao|P-11]]);
        o exe pede `MinUpdateInterval` = metade do intervalo.
  - [x] Achado: o `GraphicsCaptureItem::Closed` não chega sem laço de mensagens; o exe confere
        `IsWindow` a cada segundo e sai com 4 quando a janela fecha.
  - [x] Critério com jogo (abaixo). (01/12/2026, Dead by Daylight 1080p: o WGC entregou ~81 quadros/s,
        perto do FPS do jogo, e a captura ficou em 60 com o teto em 60, mín. 58.)
- **Não faz:** fallback por Desktop Duplication (fica para a Fase 4 se precisar).
- **Pronto quando:** com o jogo aberto, a métrica `captura.fps` acompanha o FPS do jogo até o teto pedido.

### P1.4 — Conversão BGRA → NV12 na GPU
- **O que faz:** converte para o formato que o encoder de hardware come.
- **Passos:**
  - [x] `ID3D11VideoDevice` + `ID3D11VideoProcessor`, entrada BGRA, saída NV12 no tamanho alvo
        (aqui também mora a redução 1080p→720p da escada de qualidade).
        (`native/media/conversao.{h,cc}`; `--altura N` reduz proporcional, par, nunca aumenta.
        Roda numa thread de pipeline que pega sempre o quadro mais novo da captura; o que fica
        para trás conta em `descartados`. A entrega captura → pipeline é `Captura::PegarQuadro`.)
  - [x] Pool de 3–4 texturas NV12 de saída, reaproveitadas. (4.)
  - [x] Espaço de cor BT.709, faixa limitada (o que o H.264 sinaliza por padrão).
        (Conferido por `node tools/media-nativo/conferir-nv12.js [--altura 360]`: fundo #111111 →
        Y/U/V 31/128/128 e quadrado #ee3333 → 94/109/210, exatamente o esperado.)
  - [x] Tempo da conversão: do envio do Blt até a GPU passar de uma `ID3D11Fence` (o exe dorme no
        evento). Timestamp de GPU não serve: fica na fila 3D e o Blt roda no bloco de vídeo, mede
        0 ms. Espera ativa com `yield` criava caudas de ~15 ms (quantum do Windows). O número
        inclui a cópia da captura que está antes na fila.
  - [ ] Critério com jogo (abaixo). **Não atingido** (01/12/2026, Dead by Daylight 1080p): p95 de 4,7 ms
        com o exe sozinho e de 10,1 ms (máx. 12,1) com o app capturando ao mesmo tempo; mediana 0,8 e 1,2 ms.
        O número mede do envio do Blt até a GPU terminar, com a espera na fila atrás do jogo e da cópia
        da captura; o critério de 2 ms supunha tempo só de GPU. Não segurou o FPS: conversão e encode
        somados cabem nos 16,7 ms de um quadro a 60 fps, e o encode ficou em ~60. Rever o critério ou
        aceitar, junto com o portão do P1.7.
- **Pronto quando:** `conversao.ms` p95 < 2 ms com o jogo aberto.

### P1.5 — Encoder MFT de hardware
- **O que faz:** codifica H.264 na placa (NVENC, AMF ou QSV) a partir da textura NV12.
- **Passos:**
  - [x] `MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER)`
        filtrando pelo LUID do adaptador (`MFT_ENUM_ADAPTER_LUID`). (`MFTEnum2`, que aceita o filtro
        de LUID; `native/media/codificador.{h,cc}`.)
  - [x] `IMFDXGIDeviceManager` com o dispositivo do P1.2; MFT assíncrono
        (`METransformNeedInput` / `METransformHaveOutput`). Eventos por `BeginGetEvent` numa thread do
        Media Foundation; a saída é gravada lá. A thread do pipeline só converte e entrega um quadro
        quando o MFT pediu entrada e há no máximo 2 em voo; senão o quadro é descartado antes da
        conversão. Entrada sem saída em 500 ms conta em `perdidos` e não trava o pipeline.
  - [x] `ICodecAPI`: `AVLowLatencyMode=true`, `AVEncCommonRateControlMode=CBR`,
        `AVEncCommonMeanBitRate`, `AVEncMPVGOPSize` longo, `AVEncMPVDefaultBPictureCount=0`,
        perfil High ou Main. (GOP de 60 s. O MFT da NVIDIA recusa o `BPictureCount` com
        `E_INVALIDARG`, mas em baixa latência não gera B: `has_b_frames=0` no ffprobe.)
  - [x] Keyframe sob pedido: `CODECAPI_AVEncVideoForceKeyFrame` ao receber `{"cmd":"keyframe"}`.
  - [x] Mudança de bitrate ao vivo com `{"cmd":"kbps"}`. (Vale também para o encoder recriado.)
  - [x] Saída Annex B (com SPS/PPS em todo IDR) gravada no arquivo do `--saida`.
        (`native/media/annexb.{h,cc}` guarda o último SPS/PPS e põe na frente de IDR que vier sem;
        com a NVIDIA nunca precisou, `sps_inseridos=0`. Autoteste: `golive-media --testar-annexb`.)
  - [x] Se nenhum MFT de hardware existir: sair com erro claro (código 3). Sem encoder de software aqui.
  - [x] Extra: cor declarada nos tipos de mídia (BT.709, faixa limitada), e o encoder escreve a VUI no
        SPS (`color_range=tv`, `color_space=bt709` no ffprobe), para o WebCodecs do P2.5 não adivinhar.
  - [x] Extra: mudança de tamanho da origem recria o encoder (novo SPS e IDR no mesmo arquivo).
        A Fase 2 precisa decidir se o receptor aceita isso ou se a saída fica num tamanho fixo.
- **Pronto quando:** o `.h264` gerado abre no VLC/ffplay sem artefatos, e `encode.ms` p95 < 8 ms.

### P1.6 — Métricas e bancada
- **O que faz:** mede cada etapa no mesmo relógio, para comparar com o caminho atual.
- **Passos:**
  - [x] Linha JSON por segundo: `captura.fps`, `conversao.fps`, `encode.fps`,
        p50/p95 de `conversao.ms` e `encode.ms`, `idade_ultimo_quadro_ms`, `descartados`, `kbps_reais`.
        (Saíram ao longo do P1.3–P1.5, como `captura`, `conversao`, `encode`, `conversao_ms_p50/p95`,
        `encode_ms_p50/p95` etc.)
  - [x] Fila máxima de 2 quadros entre captura e encode; se o encoder atrasar, descarta o mais
        antigo e conta em `descartados` (nunca acumular atraso). (P1.5: o pipeline pega sempre o
        quadro mais novo e só entrega com no máximo 2 em voo no encoder.)
  - [x] `tools/media-nativo/rodar.js`: sobe o exe, coleta as linhas, gera resumo
        (média, p95, minutos abaixo de 55 fps) em `lab-out/media-nativo/<data>.json`.
        (Cálculo em `resumo.js`, com testes. Grava também as linhas cruas em `.jsonl`. O resumo já
        traz o portão do P1.7. O exe só manda p50/p95 por segundo, então o "p95 da rodada" é o p95
        dos p95 por segundo, que fica igual ou acima do verdadeiro: lado conservador.
        `--janela-titulo` acha o jogo pelo título da janela. Ctrl+C para e ainda grava o resumo.)
- **Pronto quando:** uma rodada de 5 min gera o resumo sem intervenção.

### P1.7 — Medição e portão de decisão
- **O que faz:** decide se vale construir a Fase 2.
- **Passos:**
  - [ ] Mesmas cenas do P0.2, com o GoLive atual transmitindo e o exe gravando, um de cada vez.
        (01/12: só Dead by Daylight, 2 rodadas de ~1 min, e a segunda com os dois ao mesmo tempo.)
  - [x] Comparar `encode.fps` do exe com o `cap=` do app na mesma cena. (01/12: o app na sala sem
        espectador, encode suspenso, então a comparação é com `captura-local: entrada=`, que mede a
        captura do Chromium antes do encode: 33–37 fps. O exe: 60 de captura, 59 de encode.)
- **Portão:** 1080p60 com p95 de encode < 16 ms e nenhum minuto abaixo de 55 fps em 5 min,
  nos dois jogos. Passou → Fase 2. Não passou → registrar em [[P-02-captura-do-chromium-passa-pela-cpu|P-02]] o que segurou
  (captura? conversão? encode?) antes de qualquer outra coisa.
- **Decisão (01/12/2026):** portão **aceito** pelo dono com as duas rodadas de ~1 min com Dead by
  Daylight (60 fps no exe × 33–37 no app, no mesmo minuto), junto com o critério não atingido do P1.4.
  As rodadas de 5 min e o Fortnite ficam para a P2.9. Ver [[D-14-portao-da-fase-1-aceito|D-14]].

---

## Fase 2 — Transporte UDP próprio, 1:1

Leva o H.264 do exe até quem assiste, pela LAN virtual, e mostra no tile.
Decisões: [[D-06-transporte-udp-proprio|D-06]], [[D-07-decode-webcodecs-no-receptor|D-07]], [[D-08-audio-continua-no-webrtc|D-08]], [[D-09-webrtc-continua-como-fallback|D-09]], [[D-10-recepcao-udp-no-main|D-10]].

### P2.1 — Especificar o protocolo
- **O que faz:** escreve o contrato antes do código, em `docs/superpowers/specs/<data>-protocolo-video-nativo.md`.
- **Conteúdo obrigatório:**
  - [x] Cabeçalho (versão, tipo, sessão, sequência, número do quadro, fragmento i/n, flags keyframe/fim).
  - [x] Tipos: `VIDEO`, `FEC`, `NACK`, `PEDIR_KEYFRAME`, `RELATORIO` (perda, atraso, kbps recebidos), `OLA`, `TCHAU`.
  - [x] Tamanho máximo de pacote ~1200 bytes (cabe no MTU do Radmin/Tailscale).
  - [x] Autenticação: chave por sessão trocada pela sinalização; HMAC curto em cada pacote. Sem
        isso, qualquer um na LAN virtual injeta vídeo na tela de outro.
  - [x] Porta: uma UDP por sala, anunciada pela sinalização.
- **Pronto quando:** a spec está revisada e cada campo tem tamanho e regra de validação.

### P2.2 — Empacotar e remontar
- **O que faz:** quebra cada quadro em pacotes no envio e remonta na recepção.
- **Passos:**
  - [x] Envio em C++ dentro do exe (Winsock, um socket UDP), com pacing: espalhar os pacotes de
        um quadro em ~2 ms em vez de rajada.
  - [x] Recepção em JS puro, módulo novo `src/main/videonativo/remontar.js`, testável no `node --test`:
        pacotes fora de ordem, duplicados, perdidos, quadro incompleto vencido.
  - [x] Testes cruzados: vetor de pacotes gerado pelo C++ e lido pelo JS.
- **Pronto quando:** os testes cobrem perda, reordenação e duplicação.

### P2.3 — Recuperação de perda
- **O que faz:** recupera pacote perdido sem pedir keyframe a toda hora.
- **Passos:**
  - [x] Buffer de reenvio no exe (últimos ~300 ms). Referência em JS (`src/main/videonativo/reenvio.js`)
        portada para C++ em 01/12/2026 (`native/media/reenvio.*`), com teste cruzado passo a passo.
        Falta só ligar ao socket do exe, o que o P2.6 faz ao juntar os dois lados.
  - [x] Receptor pede `NACK` uma vez por pacote faltante, depois de um curto tempo de espera.
  - [x] FEC XOR simples por grupo (1 pacote de paridade a cada N, N configurável).
  - [x] Sem como recuperar → `PEDIR_KEYFRAME`, no máximo 1 a cada 500 ms.
- **Pronto quando:** com 2% de perda simulada, o vídeo segue sem keyframe em mais de 95% dos quadros.

### P2.4 — Controle de taxa
- **O que faz:** ajusta o bitrate do encoder à rede, como a escada atual faz.
- **Passos:**
  - [x] Receptor manda `RELATORIO` a cada 200 ms (perda, atraso de chegada relativo).
        `MedidorRelatorio` em `src/main/videonativo/taxa.js`; quem usa chama `gerar()` a cada 200 ms.
  - [x] Regra no lado do envio: perda > 5% ou atraso subindo → −20%; folga por 5 s → +10% até o teto.
        `ControleTaxa` no mesmo arquivo; no corte o alvo também fica em 85% do kbps recebido (ver Registro).
  - [ ] Reaproveitar o teto e a escada de resolução de `autoquality.js` / `capturequality.js` quando fizer sentido.
        (`definirTeto(kbps)` já existe; ligar à escada fica para o P2.6, quando o exe estiver no ar.)
- **Pronto quando:** com banda limitada artificialmente, o atraso volta ao normal em menos de 3 s.

### P2.5 — Receptor com WebCodecs
- **O que faz:** decodifica na placa de quem assiste e mostra no tile existente.
- **Passos:**
  - [x] Main recebe UDP (`dgram`), remonta e entrega quadros ao renderer por `MessagePort`
        (ArrayBuffer transferido, sem cópia).
        (`PortaVideo` em `src/main/videonativo/porta.js`, 7 testes com UDP de verdade no 127.0.0.1:
        porta 9020–9030, OLA/NACK/PEDIR_KEYFRAME/RELATORIO de volta, TCHAU, silêncio de 5 s.
        **Não é sem cópia:** o `MessagePortMain` do Electron só transfere portas, então o quadro é
        copiado de processo para processo. A 8 Mbps são ~17 KB por quadro, sem custo visível. Buffer de
        recepção do socket em 4 MB: com o padrão do Windows (~64 KB) a rajada de um keyframe 1080p
        transbordava mesmo no 127.0.0.1 (~100 NACKs por keyframe na bancada).)
  - [x] Renderer: `VideoDecoder` com `hardwareAcceleration: 'prefer-hardware'`, `codec` derivado do SPS.
        (`DecodificadorNativo` em `src/renderer/videonativo.js`, 11 testes com imitações; SPS novo
        reconfigura no keyframe; `optimizeForLatency`. Que o Chromium usou a placa não foi conferido
        por fora; a CPU não subiu na bancada.)
  - [ ] Quadros decodificados vão para um `MediaStreamTrackGenerator` e a track entra no `<video>`
        do tile, para o resto da interface (tela cheia, rabisco, estatísticas) não mudar.
        (A track sai do gerador e toca num `<video>` na bancada. Pôr no tile do app fica para o
        P2.6, porque o tile é de um peer e a sessão nativa só passa a ter dono com a sinalização.)
  - [x] Erro de decode ou buraco de referência → `PEDIR_KEYFRAME`. (Também SPS faltando e fila do
        decoder acima de 6 quadros, mas só depois do primeiro quadro decodificado: o decoder de
        hardware leva ~300 ms para subir, e cortar ali pedia keyframe à toa.)
- **Pronto quando:** 1080p60 de um `.h264` gravado no P1 toca liso num tile, vindo de um script de envio.
  (Na bancada, sim; no tile do app, junto com o P2.6.)

### P2.6 — Ligar na sala
- **O que faz:** combina o modo nativo pela sinalização e abre o caminho de rede.
- **Passos:**
  - [x] Mensagens novas na sinalização: oferta do modo nativo, porta, chave da sessão.
        Mexer em `server/signaling-core.js` com testes, como as mensagens existentes.
        (`nativo-oferta`, `nativo-resposta`, `nativo-fim` como na 9.3, campos reconstruídos, 10/s por
        remetente, `server/signaling-nativo.test.js` com 7 testes. O `endereco` da resposta: se quem
        respondeu entrou por loopback (o host da sala), vai o endereço local por onde o emissor chegou
        ao servidor, senão o emissor mandaria para 127.0.0.1.)
  - [x] Main sobe o `golive-media.exe` ao começar a transmitir no modo nativo e o derruba ao parar.
        (`src/main/videonativo/gerente.js`, 10 testes: exe na mesma fonte, uma sessão por
        espectador, RELATORIO → `ControleTaxa` com o menor alvo entre as sessões → `{"cmd":"kbps"}`;
        do lado de quem assiste, porta UDP + sessão + quadros por MessagePort. IPC em `ipc.js`.)
  - [x] Envio UDP no exe (pendência do P2.3): `native/media/enviador.{h,cc}`, Winsock com uma thread,
        OLA/keyframe no início de cada sessão, pacing de ~2 ms, NACK → `BufferReenvio`,
        PEDIR_KEYFRAME → encoder, RELATORIO → linha de evento, silêncio de 5 s, TCHAU. Comandos novos
        no stdin: `sessao`, `fim`, `pausa`. A volta aceita só sequência crescente (mais estrito que a
        janela de 1024 da 8.4).
  - [x] Regra de firewall UDP para a porta (reaproveitar `src/main/firewall.js`). (Regra própria
        "GoLive UDP" para 9020–9030 no executável do app, pedida na primeira sessão recebida.)
  - [x] Pausa (`Ctrl+Alt+P`) para o envio de vídeo nativo do mesmo jeito que pausa o WebRTC.
        (`setSharePaused` → `{"cmd":"pausa"}`: OLA com estado 1, sem vídeo, keyframe na volta.)
  - [ ] Tile: o vídeo do tile troca para o nativo no primeiro quadro decodificado, com o áudio do
        WebRTC; volta ao WebRTC no fim da sessão. Feito em código (`videonativo-sala.js`, 10 testes);
        falta ver num tile de verdade, com 2 PCs.
- **Pronto quando:** dois PCs na mesma sala veem a tela pelo caminho nativo sem passo manual.
- **Roteiro de 2 PCs (P2.6):**
  1. Os dois PCs com este código e `npm run build:native` (a sala exige a mesma versão).
  2. No PC que transmite: `$env:GOLIVE_VIDEO_NATIVO='1'; npm start`. No outro: `npm start`.
  3. Criar a sala num, entrar pelo outro, compartilhar a tela (ou o jogo) e assistir.
  4. No PC que assiste, na primeira vez, o Windows pede permissão (UAC) para a regra "GoLive UDP".
  5. Conferir nos logs (`%APPDATA%/golive-lan/logs`): quem transmite tem `[nativo] envio ligado`,
     `[nativo] sessao N ativa` e `[diag] nativo-envio: ... sessoes=1/1` a cada 10 s; quem assiste tem
     `[nativo] tile ... no caminho nativo`. Sem `sessao ... ativa` em 5 s e com `sessao-fim motivo 5`:
     o UDP não passou (firewall de algum dos lados); o tile fica no WebRTC.
  6. Testar `Ctrl+Alt+P` (pausa e volta), trocar a fonte e parar de transmitir: o tile deve voltar ao
     WebRTC sem ficar preto.
  7. (P2.7) No PC que transmite, matar o `golive-media.exe` no Gerenciador de Tarefas: em 1–2 s o
     tile de quem assiste volta ao WebRTC com o aviso "O vídeo nativo falhou..." e ninguém sai da sala.
     Logs: `[nativo] golive-media saiu com ... no meio da transmissao`, `video WebRTC de #N: religado`
     de um lado e `[nativo] tile ... de volta ao WebRTC (falha)` do outro.

### P2.7 — Opção experimental e volta automática
- **O que faz:** deixa a pessoa escolher e garante que nunca fica sem imagem.
- **Passos:**
  - [x] Opção "Vídeo nativo (experimental)", com texto nas três línguas. (0.30.2: nas Configurações,
        Diagnóstico, ligada por padrão e valendo para transmitir e assistir, e não no diálogo de
        compartilhar; ver [[D-15-nativo-ligado-por-padrao|D-15]].)
  - [x] Volta para WebRTC sozinho se: exe não subir, nenhum quadro chegar em 5 s, ou o
        exe morrer. Aviso discreto no tile e linha no log. (03/12: exe que não sobe em
        `gerente.js`; 5 s sem quadro desde a abertura, fora a pausa, em `porta.js` (depois do
        primeiro quadro não conta: o WGC não entrega quadro com a tela parada); ~5 s de quadros sem
        decodificar no meio da sessão em `videonativo-sala.js`; aviso no chip de saúde do tile por 8 s
        em `app.js`, só para volta por falha de um tile que estava no nativo.)
  - [ ] Validar com 2 PCs: passo 7 do roteiro do P2.6 (matar o exe no meio).
- **Pronto quando:** matar o exe no meio da transmissão volta para WebRTC sem ninguém sair da sala.

### P2.8 — Áudio
- **O que faz:** garante que o som continua bom ao lado do vídeo nativo.
- **Passos:**
  - [ ] Áudio continua pelo WebRTC atual ([[D-08-audio-continua-no-webrtc|D-08]]).
  - [ ] Medir o desvio entre áudio e vídeo (bater palma na frente da câmera ou um vídeo de teste).
  - [ ] Desvio > 80 ms → atrasar o lado mais rápido; registrar como problema novo.
- **Pronto quando:** desvio medido e anotado.

### P2.9 — Validação multi-PC
- **O que faz:** compara com o caminho atual em condições reais.
- **Passos:**
  - [ ] Mesmas cenas do P0.2, WebRTC × nativo, 3 repetições.
  - [ ] Medir FPS exibido no receptor, tempo sem imagem, FPS do jogo, CPU/GPU dos dois PCs.
- **Portão:** nativo com FPS exibido maior e tempo sem imagem menor nos dois jogos.

---

## Fase 3 — Árvore sem re-encode

Problema que resolve: [[P-03-arvore-recodifica-no-relay|P-03]].

### P3.1 — Relay repassa pacotes
- **O que faz:** quem é relay encaminha os pacotes recebidos aos filhos, sem decodificar para isso.
- **Passos:**
  - [ ] Main do relay reenvia cada pacote `VIDEO`/`FEC` aos filhos com o cabeçalho reescrito
        (sessão e HMAC do salto seguinte).
  - [ ] Relay guarda os últimos ~300 ms para responder `NACK` dos filhos sozinho.
- **Pronto quando:** origem → relay → folha funciona e o relay não sobe o encoder.

### P3.2 — Keyframe e taxa na árvore
- **O que faz:** evita que um filho com problema estrague todos.
- **Passos:**
  - [ ] Pedidos de keyframe dos filhos são agregados no relay (1 pedido para a origem a cada 500 ms no máximo).
  - [ ] A taxa da origem segue o pior caminho direto; filho lento demais sai para outro relay.
- **Pronto quando:** derrubar a rede de uma folha não muda o FPS das outras.

### P3.3 — Qualidade por espectador (decisão pendente)
- **O que faz:** decide como servir espectadores com redes diferentes com um encode só.
- **Opções a avaliar:** camadas temporais (60/30 fps no mesmo fluxo, o relay descarta quadros),
  dois encoders na origem (1080p e 720p), ou aceitar o pior caminho.
- **Pronto quando:** nota `D-12` registrada com a escolha e a medição que a sustenta.

### P3.4 — Validação
- [ ] 1, 2 e 4 espectadores, medindo também o PC relay (CPU, GPU, upload).

---

## Fase 4 — Empacotar e virar padrão

- [x] **P4.1** `electron-builder`: incluir `golive-media.exe` em `files`/`asarUnpack`;
      `scripts/check-release.js` reprova build sem ele. (0.30.2: quem reprova é o `beforeBuild`
      (`scripts/check-native-build.js`), e os jobs `empacotar` e `release` conferem o exe dentro do
      `app.asar.unpacked`. Pacote local: o exe empacotado roda e o smoke do app empacotado passa.)
- [ ] **P4.2** Antivírus: exe novo sem assinatura pode ser barrado; testar com o Defender e
      documentar. Avaliar assinatura de código. (03/12: Defender, assinaturas 1.463.586.0, varredura
      do exe do build local e do instalado pela 0.30.3 sem nada; nenhuma detecção "golive" no
      histórico; o exe segue sem assinatura (`NotSigned`). Falta: SmartScreen no instalador baixado
      do navegador, outros antivírus e a decisão sobre assinatura de código.)
- [ ] **P4.3** Fallback de captura por Desktop Duplication para jogos em tela cheia exclusiva,
      se o WGC falhar neles.
- [x] **P4.4** Telemetria do caminho nativo na linha `[diag]` (mesmo formato das métricas atuais).
      (03/12: `[diag] nativo-recepcao` no main de quem assiste e `[diag] nativo-tela` no renderer, a
      cada 10 s por sessão; `fec_tardio` separado de `atrasados`. Quem transmite já tinha
      `[diag] nativo-envio`.)
- [ ] **P4.5** Uma semana de uso real com o modo nativo opt-in sem regressão → virar padrão,
      com WebRTC como volta automática. (02/12/2026: o dono ligou o nativo por padrão já na 0.30.2,
      sem a semana opt-in; ver [[D-15-nativo-ligado-por-padrao|D-15]]. Fica a semana de uso como
      verificação.)

---

## Registro

Uma linha por passo concluído: data, passo, resultado, link da nota.

| Data | Passo | Resultado | Nota |
|---|---|---|---|
| 2026-11-25 | Fase 0 código | Implementado e testado em Node (12 testes novos, 2544 no total); C++ só com checagem de sintaxe MinGW | [[D-01-prioridade-gpu-high|D-01]] |
| 2026-11-25 | P1.1 | Esqueleto do `golive-media` (args, métricas JSON, controle por stdin); compila em g++ e MinGW, 5 testes; falta MSVC | [[D-11-como-compilar-o-golive-media\|D-11]] |
| 2026-11-25 | P2.1 | Spec do protocolo UDP escrita e revisada de forma independente (vetores conferidos byte a byte) | [[D-13-formato-do-pacote-udp\|D-13]] |
| 2026-11-27 | P2.4 (JS) | `MedidorRelatorio` + `ControleTaxa` (`taxa.js`); gargalo simulado 30→8 Mbps normaliza o atraso em ~2,0 s (critério <3 s). −20% por segundo sozinho levava ~6 s: no corte o alvo vai a `min(80% do alvo, 85% do kbps recebido)`, 1 s entre cortes | [[D-13-formato-do-pacote-udp\|D-13]] |
| 2026-11-27 | P2.3 (JS) | Suspeita/NACK/FEC automático no `Remontador`, `BufferReenvio` de referência, simulação: 2% de perda → 98,8–99,6% dos quadros sem keyframe (N=10 e 5, 4 sementes); sem FEC 87–94%. Falta o reenvio em C++ | [[D-13-formato-do-pacote-udp\|D-13]] |
| 2026-12-01 | P2.3 (C++) | `BufferReenvio` portado para `native/media/reenvio.{h,cc}` (tempo injetado em µs, mesmos tetos e contadores do JS). `--gerar-vetores` roda 6 cenários (básico, expira, teto de NACK, teto de banda, janela que desliza, FEC e quadro guardado de novo) e o `cruzado.test.js` refaz cada passo no `reenvio.js`: saída e contadores iguais. MSVC 14.44 sem warnings. P2.3 fechado; ligar ao socket fica no P2.6 | [[D-13-formato-do-pacote-udp\|D-13]] |
| 2026-11-27 | P2.2 | Pacote e remontagem em JS (`src/main/videonativo/`), empacotador e HMAC próprios em C++; 57 testes, teste cruzado C++→JS byte a byte | [[D-13-formato-do-pacote-udp\|D-13]] |
| 2026-12-01 | P0.1 (build) / P1.1 (MSVC) | Windows 11, Node 26.13.1, Build Tools 2022 (MSVC 14.44, SDK 10.0.26100): `npm run build:native` gera `golive_audio.node` e `golive-media.exe` sem warnings; o exe só importa `KERNEL32.dll`; `--segundos 2` → 2 linhas JSON, saída 0. `npm test`: 2756 testes, 0 falhas, 0 pulados (teste cruzado C++×JS passa com o binário do MSVC). Falta o resto do P0.1 (log `[gpu] prioridade` com o app aberto) | [[D-11-como-compilar-o-golive-media\|D-11]] |
| 2026-12-01 | P0.1 | `npm start` como usuário comum, compartilhando a tela: `gpu=ok(lida=4) cpu=ok` em Browser, GPU e nos Utility (rede, áudio, captura de vídeo); ao parar, `normal restaurada`. Os renderers (`Tab`) dão `0xc000000d` no D3DKMT (win32k travado pelo sandbox), com `cpu=ok` no principal: passou a ser registrado como `sem-contexto(sandbox)` em nível info (3 testes novos). HIGH não exigiu administrador | [[P-08-prioridade-high-pode-exigir-privilegio\|P-08]] |
| 2026-12-01 | P0.2 (parcial) | Dead by Daylight, RTX 3060, 1080p60, 1 espectador na LAN, 1 rodada de ~10 min por modo. off: captura 32,7 fps (mín. 24), saída 30,9, escada oscilando 1080p/720p ~15 vezes. high: captura 35,3 (mín. 30), saída 35,4, escada parada em 1080p; jogo ~10 fps abaixo (relato), espectador viu 20–40 fps. Sem as 3 repetições, sem realtime e sem a rodada com FPS limitado | [[P-01-gpu-saturada-pelo-jogo\|P-01]] |
| 2026-12-01 | P1.2 | RTX 3060 (driver 32.0.16.2140), 2 monitores no mesmo adaptador: a linha de métricas traz `gpu: {adaptador, luid, nivel: b100, monitores: 2, prioridade: 4, thread: 7, multithread: true}`; com `--prioridade-gpu off`, prioridade 2 e thread 0; `realtime` lido como 5 sem administrador. Códigos de saída novos: 4 (monitor/janela inexistente) e 5 (falha no D3D11). Criar o dispositivo leva ~0,6 s (carga do driver). MSVC sem warnings; `npm test` 2769/0 falhas. Caso de duas GPUs não testado (este PC tem uma) | [[P-07-duas-gpus-e-desktop-duplication\|P-07]] |
| 2026-12-01 | P1.3 (sem jogo) | WGC em C++/WinRT, anel de 3 texturas na GPU, teto por prazo. Bancada `tools/media-nativo/captura-janela.js` (janela do Electron animando a 164 Hz, redimensiona aos 4 s, fecha aos 8 s): teto 60 → 60 fps, 144 → 144, 240 → 165 (monitor); pool recriado (802x658 → 1026x758); saída 4 ao fechar. Monitor 0 captura a 1920x1080. Idade do último quadro 1–18 ms. MSVC sem warnings; `npm test` 2779/0 falhas. Falta a rodada com jogo | [[P-11-wgc-limita-a-60-fps-por-padrao\|P-11]] |
| 2026-12-01 | P1.4 (sem jogo) | VideoProcessor BGRA→NV12 BT.709 limitado, anel de 4 saídas, thread de pipeline com o quadro mais novo. Cores exatas na bancada (31/128/128 e 94/109/210, original e 360p). Desktop ocioso, 60 fps: `conversao_ms_p50` 0,6–1,1 ms (1080p) e 1,5–2,8 ms (720p), p95 3–6 ms; 0 descartados. Códigos de saída 7 (GPU não converte) e 8 (não gravou o `--quadro-nv12`). `npm test` 2784/0 falhas. Falta a medição com jogo | [[P-02-captura-do-chromium-passa-pela-cpu\|P-02]] |
| 2026-12-02 | P1.5 | NVIDIA H.264 Encoder MFT (RTX 3060), High, CBR. Bancada `conferir-h264.js` (janela animada com faixa de ruído, 12 s): encode 60 fps, `encode_ms_p95` 1,4–3,7 ms (critério < 8), keyframe sob pedido no segundo seguinte, 6000 → ~1950 kbps após pedir 2000, encoder recriado na troca de tamanho, 3 IDR todos com SPS/PPS, só I e P, ffmpeg decodifica sem erro, primeiro quadro com fundo #111111 e o quadrado vermelho. Monitor 1080p: ~2 ms p50. `npm test` 2788/0 falhas. ffmpeg só como ferramenta de bancada (D-04 vale para o exe) | [[D-04-so-apis-do-windows\|D-04]] |
| 2026-12-02 | P1.6 | `rodar.js` + `resumo.js` (7 testes). Rodada de 5 min sem intervenção contra a janela animada com ruído, achada por `--janela-titulo`: encode médio 59,9 fps (p5 58, mín. 51 no 1º segundo), minutos 59,8/59,6/60/60/60, encode p95 3,3 ms, conversão p95 6,2 ms, ~6000 kbps, 21 quadros descartados (quase todos na criação do encoder). Portão: não passou só por ser 802x658 (o critério é 1080p, com jogo). `npm test` 2795/0 falhas | [[P-02-captura-do-chromium-passa-pela-cpu\|P-02]] |
| 2026-12-01 | P1.7 (parcial) | Dead by Daylight 1080p, RTX 3060, ~81 fps do jogo na tela (`chegada`). Rodada 1, GoLive fechado, 67 s: captura 60, encode 59,8 (mín. 52 no 1º segundo), encode p95 4,0 ms, conversão p95 4,7 ms, 11 descartados. Rodada 2, GoLive aberto capturando o monitor na mesma hora, 66 s: captura 60, encode 59,0 (p5 57), encode p95 4,2 ms, conversão p95 10,1 ms, 68 descartados (~1/s, disputa com a captura do app). App no mesmo minuto: `captura-local` 33–37 fps. Portão passou nas duas, mas com 1 minuto completo cada, um jogo só, e o app capturando o monitor enquanto o exe capturava a janela. Critério do P1.4 (conversão p95 < 2 ms) não atingido | [[P-02-captura-do-chromium-passa-pela-cpu\|P-02]] |
| 2026-12-01 | P1.7 (portão) | Aceito pelo dono com as rodadas parciais; Fase 2 liberada. Critério do P1.4 aceito junto. Rodadas de 5 min e Fortnite ficam para a P2.9 | [[D-14-portao-da-fase-1-aceito\|D-14]] |
| 2026-12-02 | P2.5 (bancada) | Amostra 1920x1080 gravada pelo exe (`gravar-amostra.js`, tela cheia com ruído, keyframe a cada 2 s, ~8 Mbps) mandada em laço por `enviar-h264.js` (protocolo de verdade: OLA, FEC, NACK, PEDIR_KEYFRAME, TCHAU) a `receptor-bancada.js` (porta do main + decodificador do renderer + `<video>`). Sem perda, 2 rodadas de 20 s: 1190/1190 quadros decodificados, exibidos mediana 60 (mín. 59), `avc1.64002a`, 0 NACK, 0 keyframe pedido. Perda simulada 2%: 0 quadro vencido, FEC recuperou 320, 37 NACKs, exibidos mediana 57 (mín. 54). 5%: 0 vencido, FEC 626, 169 NACKs, exibidos 55 (mín. 49): quadro que chega pelo NACK às vezes cai no mesmo ciclo de tela do seguinte; avaliar um buffer de reprodução na P2.9. Observação: o contador `atrasados` da remontagem sobe ~1 por quadro sem perda nenhuma (o FEC do último grupo chega depois do quadro entregue); separar antes da linha `[diag]` (P4.4). `npm test` 2814/0 falhas | [[D-07-decode-webcodecs-no-receptor\|D-07]] |
| 2026-12-02 | P2.6 (código) | Exe envia por UDP (`enviador.*`, MSVC sem warnings). Bancada ao vivo num PC (`receptor-bancada.js --ao-vivo`): janela animada → captura → NVENC → UDP → `PortaVideo` → WebCodecs, 769 quadros em 15 s, exibidos mediana 60, 0 perda, 70 RELATORIOs voltando ao exe, TCHAU na saída. Sinalização (7 testes), gerente (10), firewall UDP (+1), sala do renderer (10); harnesses do `app.js` ganharam uma sala nativa nula. Smoke de abertura no código de dev: os scripts novos carregam; reprova só por `gpu:prioridade` sem handler no smoke, que vem do #103. `npm test` 2842/0 falhas. Falta o roteiro de 2 PCs | [[D-06-transporte-udp-proprio\|D-06]] |
| 2026-12-02 | 0.30.1 | Consertos da 1ª rodada de 2 PCs: (1) quando o nativo já entrega a um espectador (primeiro RELATORIO com quadros completos, evento `envio-entregando`), o vídeo WebRTC dele fica suspenso pelo mesmo caminho da pausa (`setPeerDemand`), e volta em qualquer fim; quem assiste desiste do nativo com 3 erros de decoder ou 120 quadros sem imagem, para nunca ficar sem tela; (2) o corte da taxa só usa o kbps recebido como teto quando chegou menos de 80 % do que o encoder produziu (`kbps_reais` do exe); (3) encoder com buffer de taxa de 250 ms e taxa máxima no alvo (o MFT da NVIDIA aceitou; o efeito nas rajadas de cena nova falta medir na próxima rodada). `npm test` 2847/0 falhas; bancadas do H.264 e ao vivo passando | [[D-09-webrtc-continua-como-fallback\|D-09]] |
| 2026-12-02 | P2.6 (2 PCs, 1ª rodada) | Este PC transmitindo por `npm start` com `GOLIVE_VIDEO_NATIVO=1` (monitor 0, 1080p, alvo 12 Mbps), heitor assistindo pela 0.30.0 instalada, LAN com RTT de 2 ms, ~4 min. Do lado de quem transmite: sessão ativa 13 s depois de ele entrar (provável UAC da regra "GoLive UDP" do lado dele); o exe ficou em 58–61 fps de captura e encode o tempo todo (um segundo em 27), encode p95 2,5–5,6 ms, enquanto a captura do Chromium da mesma tela, no mesmo minuto, ficou em 19–55. Rede: RELATORIOs com perda de 6–16 % várias vezes, 917 fragmentos reenviados, um `ERR_NO_BUFFER_SPACE` (-176) do WebRTC às 23:05:19 (enlace cheio: os dois caminhos mandavam vídeo ao mesmo tempo). Três problemas: (1) o corte da taxa usa 85 % do kbps recebido, que com tela parada é o que o encoder produziu e não a capacidade: caiu de 9600 para 1671 kbps e levou ~90 s para voltar a 6 Mbps; (2) o encoder passa do alvo (13–18 Mbps reais com alvo de 11–12); (3) o WebRTC continua mandando vídeo em paralelo, o que dobra a banda (P2.7). Falta o log de quem assistiu para ver o que chegou na tela | [[D-06-transporte-udp-proprio\|D-06]] |
| 2026-12-02 | P2.6 (2 PCs, 2ª rodada) | 0.30.1 por `npm start` com `GOLIVE_VIDEO_NATIVO=1` (monitor 0, 1080p, alvo 12 Mbps), heitor assistindo, rota host/radmin com RTT de 2 ms, ~2,5 min com ele na sala. Sessão ativa 7 s depois de ele entrar; `video WebRTC de #2: suspenso` 0,2 s depois e o WebRTC para ele em 0 kbps até o fim (o conserto 1 da 0.30.1 funciona). Exe em 58–61 fps de captura e encode, p95 2,8–5,1 ms; a captura do Chromium da mesma tela em 20–45. Rede limpa: 19 fragmentos reenviados no total, nenhum corte por perda. Problema: 2 s depois de a sessão ligar, `taxa 12000 -> 1500 kbps (atraso)`, e a subida de 10 % a cada 5 s levou ~2 min para voltar a 12000. O encoder ainda passa do alvo em cena com movimento (15–18 Mbps com alvo de 12 antes da sessão; 3360 com alvo de 2197). Não testados: pausa, troca de fonte e parar (o app foi fechado direto). Falta o log de quem assistiu | [[D-06-transporte-udp-proprio\|D-06]] |
| 2026-12-02 | P2.4 (conserto da 2ª rodada) | `taxa.js`: (1) aquecimento de 3 s desde o primeiro RELATORIO, em que o atraso subindo não corta (a perda corta); (2) o corte por atraso é sempre de 20 %, e o kbps recebido só vira teto quando há perda; (3) "estrangulou" compara o recebido em 1 s (os 5 últimos relatórios, pesados pelo intervalo) com o kbps do encoder em 1 s, e não mais um relatório de 200 ms; (4) cada corte vai ao log com perda, atraso, recebido em 1 s e no último relatório, e o kbps do encoder. Com o corte limitado a 20 %, a volta a 12000 leva ~15 s, então a subida mais rápida ficou de fora. A causa exata não está provada (os relatórios não iam ao log); a hipótese é o keyframe inicial com o WebRTC ainda mandando vídeo em paralelo. `npm test` 2851/0 falhas, simulação de queda de banda passando. Sai na 0.30.2 | [[D-06-transporte-udp-proprio\|D-06]] |
| 2026-12-02 | 0.30.2 | Nativo ligado para todos ([[D-15-nativo-ligado-por-padrao\|D-15]]): exe no instalador (P4.1), envio sem a variável (`GOLIVE_VIDEO_NATIVO=0` desliga), opção "Vídeo nativo (experimental)" nas Configurações, ligada; desligada, não transmite pelo nativo e recusa ofertas. Mais o conserto do controle de taxa acima. `npm test` 2854/0 falhas; pacote local com o exe em `app.asar.unpacked` (roda `--listar-monitores`), smoke do app empacotado passando. Não testado com 2 PCs pelo instalador | [[D-15-nativo-ligado-por-padrao\|D-15]] |
| 2026-12-03 | P2.7 (código) | Volta automática: exe que não sobe (spawn sem pid, `error` sem `exit`) devolve `ok:false` em vez de deixar o envio no ar; sessão sem nenhum quadro em 5 s desde a abertura (a pausa não conta) termina com TCHAU motivo 2 / "falha" na porta do main; quem assiste desiste com 300 quadros chegando sem nenhum decodificado no meio da sessão (conta quadros, não tempo, e usa decodificados e não entregues, para a janela escondida não contar como falha); aviso "O vídeo nativo falhou; voltou ao vídeo padrão" no chip de saúde do tile por 8 s, nas três línguas, só para fim por `falha`/`silencio`/`limite` de tile que estava no nativo. 7 testes novos; `npm test` 2860/0 falhas. Caso conhecido: espectador que entra com a tela parada não recebe keyframe (o exe só codifica quadro novo do WGC) e cai no WebRTC depois de 5 s, até a próxima transmissão. Não testado com 2 PCs | [[D-09-webrtc-continua-como-fallback\|D-09]] |
| 2026-12-03 | 0.30.3 (tela parada) | O WGC só entrega quadro quando a imagem muda, e o keyframe pedido por uma sessão nova esperava o próximo quadro: com a tela parada, quem entrava não recebia nada e caía no WebRTC em 5 s. `main.cc`: se o `PegarQuadro` volta sem quadro (100 ms) e há keyframe pedido, recodifica `UltimaSaida()` do conversor como IDR (só depois de um `Codificar` aceito no tamanho atual do encoder; o pedido já vem limitado a 1 a cada 500 ms). Bancada nova: `receptor-bancada.js --ao-vivo --parada 3` (a janela para de animar aos 3 s e a sessão abre aos 5 s). Rodada com a janela de fato parada: no segundo em que a sessão abriu, captura 0 e encode 1 (keyframes 1 → 2), e o receptor decodificou 1 quadro; sem o conserto, nada chegaria. `npm test` 2860/0 falhas. Versão 0.30.3 com o P2.7 | [[D-09-webrtc-continua-como-fallback\|D-09]] |
| 2026-12-03 | P4.4 e P4.2 (parte) | Linhas `[diag]` de quem assiste: `nativo-recepcao` (main, por sessão a cada 10 s: quadros inteiros, kbps, vencidos, descartados, NACKs, FEC recuperados, FEC tardio, atrasados, keyframes pedidos) e `nativo-tela` (renderer: recebidos, decodificados, na tela, descartados pelo gerador, sem referência, fila cheia, erros, keyframes pedidos). O FEC do último grupo que chega depois do quadro inteiro passou a contar `fec_tardio`: na bancada ao vivo, 10 s deram `quadros=480 kbps=6132 fec_tardio=480 atrasados=0`, onde antes eram 480 "atrasados" sem perda nenhuma. Defender (assinaturas 1.463.586.0): exe do build local e o da 0.30.3 instalada sem ameaça, 0 detecções no histórico; exe sem assinatura. `npm test` 2862/0 falhas | — |
| 2026-12-04 | Rodada grande (0.30.3) e repetição da tela parada | Sessão de ~3 h com 3–4 amigos, só o log deste PC (transmitindo pelo nativo e assistindo o gg). Tela "parando e voltando": com a tela parada o exe não mandava quadro nenhum (`captura=0fps encode=0fps` por 10–30 s; a captura do renderer concorda, `entradaHa` até 12 s), o vídeo WebRTC do espectador estava suspenso pelo nativo, e o vigia de quem assiste (`stallwatch.js`, 6 s sem quadro exibido e sem RTP) pedia para refazer a conexão a cada 20 s: 10 pedidos do gg entre 03:52 e 04:01 UTC, todos em trecho de `captura=0fps`; este PC fez o mesmo como espectador do gg (3× `congelou... RTP +0 B` com o tile no nativo). Depois de desligar o nativo, 47 min sem nenhum pedido (o relay do WebRTC repete o canvas, `REPETIR_MS`). Conserto: o exe recodifica a última imagem a cada 200 ms sem quadro novo (`native/media/main.cc`, `kRepetir`); teste novo em `golive-media.test.js` com a janela animada parada: 0.30.3 dá `encode=0`, o build novo 4–5 por segundo; bancada ao vivo com `--parada 3`: 222 quadros decodificados, 0 erros, 0 keyframes pedidos. Fica aberto: a taxa passou 41 % do tempo com imagem no piso de 1500 kbps em 1080p, com perda de 5–40 % mesmo no piso; suspeita das rajadas (cada quadro sai em ~2 ms, `kEspalharUs`), a confirmar com as linhas `[diag]` de quem assiste (P4.4, ainda fora do instalador). Reforço do lado de quem assiste: o vigia de tela congelada não mede o tile que já mostra o vídeo nativo (`stallDemand({nativo})`, `salaNativa.tileNoNativo`), que tem vigias próprios e não se conserta refazendo o WebRTC; sem a conexão de entrada (o áudio vem por ela) o vigia segue valendo. `npm test` 2869/0 falhas | — |
| 2026-12-04 | Ritmo do envio (correção 2) | Cada quadro saía inteiro em ~2 ms (`kEspalharUs`, espera ocupada na thread de envio, uma sessão depois da outra). Agora `native/media/ritmo.{h,cc}` dá a hora de cada datagrama: 2,5× a taxa alvo (o fator do pacer do WebRTC), no máximo 40 ms do primeiro ao último pacote de um quadro (quem recebe espera 100 ms, `VENCIMENTO_QUADRO_MS`) e nada planejado para mais de 60 ms depois de o quadro chegar (encoder estourando a taxa não acumula fila). O enviador põe os pacotes na fila de cada sessão e manda na hora (`EnviarDevidos`), selando e guardando para reenvio no envio de fato; `timeBeginPeriod(1)` para esperar de 1 em 1 ms. Autoteste `--testar-ritmo`; teste ponta a ponta exe → `PortaVideo` em 127.0.0.1 com a janela animada com ruído a 4000 kbps: keyframe de ~126 KB chegando em 9–17 ms antes, ~41 ms agora, nenhum quadro acima de 60 ms. Bancada ao vivo 1080p a 6000 kbps: 56–60 exibidos por segundo, 0 vencidos, 0 NACKs, 0 erros. Não medido numa rede com perda de verdade: a rodada com 2+ PCs diz se a perda cai. `npm test` 2871/0 falhas | — |
| 2026-12-04 | Primeiro quadro com a tela já parada (item 3) | Reproduzido com a janela de teste parada havia 2,5 s antes de abrir o exe: o WGC entrega 1 quadro logo depois do `StartCapture`, mas o encoder recém-criado só aceita entrada depois do primeiro pedido do MFT assíncrono (`AceitaEntrada` exige `pedidos > 0`), e o quadro era descartado: `encode=0` nos 5 s, sem `temSaida` não havia o que repetir, e quem assistia caía no WebRTC em 5 s. `main.cc`: quadro recusado pelo encoder fica `pendente` e o laço volta a pegá-lo da captura (`PegarQuadro(seq - 1)`) a cada 5 ms até o encoder aceitar, ou até chegar um mais novo. Vale também no meio da sessão: a última mudança da tela, se chegasse com o encoder ocupado, nunca aparecia. Depois: 5 quadros/s desde o 1º segundo. Teste novo em `golive-media.test.js` (tela já parada ao abrir). `npm test` 2878/0 falhas (o teste do ritmo falhou uma vez numa suíte inteira com a máquina carregada e passou nas 4 seguintes) | |
| 2026-12-04 | Memória (sessão das 19:15) | A pessoa viu 50 % da RAM em uso. O log não tinha nada sobre memória; o Windows tinha: evento 2004 (Resource-Exhaustion-Detector) às 20:25 locais, `GoLive LAN.exe (4384) consumiu 22455209984 bytes` (o Roblox, 3,6 GB). Na sessão: transmitindo 1080p60 pelo WebRTC para o Nubinho (sem nativo), relay por canvas, som do Roblox pelo áudio nativo, assistindo o heitor e o Nubinho, janela oculta pelo jogo quase o tempo todo, 43 min; a captura degrada no fim (`desenhoMs` 9,5, `entradaHa` 2,2 s) junto do evento. ~8,7 MB/s em média, da ordem de um quadro 1080p BGRA por segundo. Não reproduzido na bancada (app real em duas instâncias, `getAppMetrics` a cada 15 s, 5 min cada): captura → relay → WebRTC → vídeo; com o nativo; só WebRTC com as janelas minimizadas; as duas transmitindo com um processo tocando som — tudo estável (GPU ~630 MB, renderer ~150 MB, main ~165 MB). Novo: `src/main/memdiag.js`, linha `[diag] memoria` no log do main por tipo de processo (na 1ª amostra, a cada 10 min e a cada +512 MB; acima de 4 GB sai como erro com ALTA): a próxima vez diz qual processo e em que ritmo | |
| 2026-12-02 | Versão 0.30.0 | Lançada com P1.2–P2.6 e o conserto do smoke (`gpu:prioridade` ignorado no boot). O instalador não leva o exe (P4.1): pelo app instalado só se assiste no modo nativo | [[D-14-portao-da-fase-1-aceito\|D-14]] |
| 2026-12-01 | P0.3 | Decisão do dono: prioridade de GPU desligada por padrão, opção nas Configurações (Diagnóstico) nas três línguas; a variável de ambiente continua mandando para medir. 4 testes novos (troca de modo em tempo real e config) | [[D-01-prioridade-gpu-high\|D-01]] |
| 2026-12-01 | P0.4 | Versão 0.29.0: correções da auditoria de 25/11, prioridade de GPU como opção (desligada), `ws` 8.23.1 (GHSA-37g9-w4hg-h9qr). Roteiro de PCs reais das correções não foi rodado antes do lançamento | [[D-01-prioridade-gpu-high\|D-01]] |
