---
tipo: problema
id: P-02
titulo: "A captura do Chromium passa pela CPU e pelo canvas"
data: 2026-11-25
status: confirmado em parte (P1.7, 01/12/2026)
gravidade: alta
evidencia: medido em 01/12/2026, mesmo jogo e mesmo minuto, caminho do app × golive-media
tags: [golive, transmissao]
aliases: [P-02]
---
# P-02 — A captura do Chromium passa pela CPU e pelo canvas

## Sintoma
Mesmo com rede ociosa, o FPS que sai da origem cai sob jogo pesado.

## Caminho atual de cada quadro
WGC (textura na GPU) → cópia para staging + `Map` (CPU) → IPC → renderer →
`MediaStreamTrackProcessor` → `drawImage` no canvas (GPU) → `captureStream` → processo de GPU → encoder.

## Por que é problema
Várias idas e voltas entre GPU e CPU, todas disputando a GPU com o jogo ([[P-01-gpu-saturada-pelo-jogo|P-01]]). O `Map` bloqueia
até a GPU chegar nele. O canvas existe por causa de [[P-06-motion-derruba-encoder-hw-na-captura-direta|P-06]].

## Limite da evidência
O `cap=` da linha `[diag]` mede a saída do canvas, não a captura crua (ver `docs/2026-11-21-diagnostico-lags-jogos.md`). A cópia para a CPU
é como o capturador do WebRTC entrega quadros; não foi medida etapa por etapa neste PC.

## Medição de 01/12/2026 (P1.7, parcial)
Dead by Daylight em 1080p numa RTX 3060, o jogo mostrando ~81 fps. No mesmo minuto:
- **App (Chromium):** `captura-local: entrada=` de 33–37 fps, medido antes do encode e sem
  espectador. É o mesmo patamar do P0.2 ([[P-01-gpu-saturada-pelo-jogo|P-01]]).
- **golive-media (tudo na GPU, P1.2–P1.5):** captura 60, encode H.264 59 fps, encode p95 4,2 ms,
  rodando ao mesmo tempo que a captura do app. Sozinho: 60 e 59,8.

A GPU ocupada pelo jogo não impede 60 fps quando o quadro não sai da GPU, então o gargalo do
caminho atual está no trajeto do Chromium (cópia para a CPU, IPC, canvas), não na placa.
Limites: rodadas de ~1 min, um jogo só, o app capturando o monitor enquanto o exe capturava a
janela do jogo. Uso de GPU e FPS do jogo sem o exe não foram anotados.

## Próximo passo
Fase 1 do [[2026-11-25-pipeline-nativo|Plano do pipeline nativo]]: pipeline que não sai da GPU, com métrica por etapa ([[D-05-spike-em-arquivo-antes-da-rede|D-05]]).
