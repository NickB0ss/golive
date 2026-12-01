---
tipo: problema
id: P-01
titulo: "O jogo satura a GPU e a transmissão fica na fila"
data: 2026-11-25
status: mitigado em parte (Fase 0 ajuda pouco, P0.2 de 01/12/2026)
gravidade: alta
evidencia: logs de 21/11 + referência OBS/Sunshine
tags: [golive, transmissao]
aliases: [P-01]
---
# P-01 — O jogo satura a GPU e a transmissão fica na fila

## Sintoma
Fortnite, Dead by Daylight e The Last of Us: a tela compartilhada trava mesmo entre duas pessoas.

## Evidência
Logs de 21/11 (`docs/2026-11-21-diagnostico-lags-jogos.md`): na origem `cap=9–17 fps` com RTT de 3–4 ms, perda zero e 1–5% da banda
estimada em uso. Não é rede. OBS e Sunshine documentam a mesma queda de FPS do encoder sob
carga de GPU e resolvem com prioridade de GPU.

## Causa provável
Os processos do GoLive têm prioridade de GPU normal; o agendador WDDM atende primeiro o jogo,
que está em primeiro plano. Cada etapa da imagem (cópia da captura, desenho no canvas, envio ao
encoder) espera o jogo terminar o quadro dele.

## O que já foi feito
Prioridade HIGH durante a transmissão ([[D-01-prioridade-gpu-high|D-01]], [[D-02-prioridade-segue-keep-awake|D-02]]).

## Medição A/B (P0.2, 01/12/2026, parcial)
Dead by Daylight, origem com RTX 3060 (driver 32.0.16.2140), monitor 1920x1080@60, NVENC H.264,
1 espectador na LAN (RTT 2–5 ms, perda 0%, banda estimada 14–38 Mbps). Uma rodada de cada modo,
~10 min cada (o dono parou antes das 3 repetições). Números da origem tirados do log com
`node tools/ab-gpu/resumir.js`; FPS do jogo e FPS recebido são relato do dono.

| Modo | Captura média / mín. | Saída para o espectador média / mín. | Trocas de qualidade | FPS do jogo | FPS recebido |
|---|---|---|---|---|---|
| off | 32,7 / 24 fps | 30,9 / 24 fps | ~15 (1080p ↔ 720p) | base | — |
| high | 35,3 / 30 fps | 35,4 / 25 fps | 0 (1080p o tempo todo) | ~10 fps abaixo do off | 20–40 fps |

Leitura: HIGH ajuda pouco (+2,6 fps de média, piso de 24 para 30 fps, escada de qualidade
estável) e custa ~10 fps no jogo. Nos dois modos a captura fica presa em 30–35 fps, longe de 60:
a prioridade não resolve o problema sozinha, e a Fase 1 (captura nativa) continua necessária.
Uso de GPU não foi anotado.

Achado à parte (rodada off): a escada de qualidade alternou 1080p/720p a cada ~20 s com banda de
sobra; os degraus vinham da saúde de recepção do espectador (`escada de heitor: 0 -> 1 -> 2`), e
a subida de volta era por "tentativa" ou "bwe". Com HIGH não aconteceu. Não investigado.

## Próximo passo
P0.3 decidido: HIGH só por opção, desligada por padrão ([[D-01-prioridade-gpu-high|D-01]]). O problema volta a
depender da Fase 1 do [[2026-11-25-pipeline-nativo|Plano do pipeline nativo]] (captura nativa).

## Dica que já vale
Limitar o FPS do jogo para deixar 10–20% de folga na GPU.
