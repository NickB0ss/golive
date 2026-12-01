---
tipo: decisao
id: D-01
titulo: "Prioridade de GPU HIGH (não REALTIME) enquanto há vídeo"
data: 2026-11-25
status: revista no P0.3 (01/12/2026) — HIGH só quando a pessoa liga a opção; desligada por padrão
fase: 0
tags: [golive, transmissao]
aliases: [D-01]
---
# D-01 — Prioridade de GPU HIGH (não REALTIME) enquanto há vídeo

## Contexto
Com o jogo deixando a GPU em ~99%, captura, canvas e encoder do GoLive ficam na fila do
agendador do Windows atrás do jogo ([[P-01-gpu-saturada-pelo-jogo|P-01]]). OBS (como administrador) e Sunshine
sobem a prioridade de GPU do próprio processo para resolver isso.

## Decisão
Enquanto há vídeo correndo, todos os processos do app recebem classe de GPU **HIGH**
(`D3DKMTSetProcessSchedulingPriorityClass`), e os que tocam a imagem (navegador, GPU,
utilitários, renderer principal) recebem CPU **ABOVE_NORMAL**. Ao parar, tudo volta a NORMAL.
`GOLIVE_PRIORIDADE_GPU=off` desliga; `=realtime` serve só para medir.

## Alternativas consideradas
- **REALTIME por padrão:** há relatos de NVENC travando com ela ([[P-09-realtime-pode-travar-nvenc|P-09]]), e ela pode exigir administrador.
- **Pedir para rodar como administrador:** atrito para os amigos e risco desnecessário se HIGH bastar.
- **Não mexer e só recomendar limitar FPS do jogo:** continua valendo como dica, mas depende de cada pessoa.

## Consequências
- O jogo pode perder alguns FPS enquanto a pessoa transmite (o OBS dá o mesmo aviso).
- Depende do addon nativo; sem ele, o log avisa uma vez e nada muda.
- Código: `native/src/gpu_priority.cc`, `src/main/gpupriority.js`, `applyKeepAwake` em `src/main.js`.

## Como saber se estava errada
O P0.2 não mostra ganho de FPS entregue com HIGH, ou mostra perda grande de FPS no jogo.
Nesse caso registrar aqui e seguir direto para a Fase 1.

## Resultado do P0.2 (01/12/2026, parcial)
Uma rodada de cada modo com Dead by Daylight (tabela em [[P-01-gpu-saturada-pelo-jogo|P-01]]): com HIGH a
captura subiu de 32,7 para 35,3 fps de média e o piso de 24 para 30 fps, e a qualidade parou de
oscilar; o jogo perdeu ~10 fps. O ganho é real, mas pequeno, e a captura continua longe de 60.

## Revisão no P0.3 (01/12/2026)
Decisão do dono: a prioridade fica **desligada por padrão**. Quem quiser liga em Configurações →
Diagnóstico ("Prioridade de GPU ao transmitir"); a opção é salva (`gpuPriority` no config do
renderer) e chega ao main pelo IPC `gpu:prioridade`, que troca o modo na hora, inclusive no meio
de uma transmissão (`definirModo`). `GOLIVE_PRIORIDADE_GPU`, quando definida, manda sobre a opção.
A troca de 3 fps na transmissão por ~10 fps no jogo é ruim para a maioria; o problema de verdade
fica para a Fase 1 (captura nativa).

## Ligações
[[2026-11-25-pipeline-nativo|Plano do pipeline nativo]] (P0.1–P0.3) · [[D-02-prioridade-segue-keep-awake|D-02]] · [[P-01-gpu-saturada-pelo-jogo|P-01]] · [[P-08-prioridade-high-pode-exigir-privilegio|P-08]] · [[P-09-realtime-pode-travar-nvenc|P-09]]
