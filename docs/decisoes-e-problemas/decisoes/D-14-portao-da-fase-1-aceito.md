---
tipo: decisao
id: D-14
titulo: "Portão da Fase 1 aceito com medição parcial"
data: 2026-12-01
status: aceita (decisão do dono)
fase: 1-2
tags: [golive, transmissao]
aliases: [D-14]
---
# D-14 — Portão da Fase 1 aceito com medição parcial

## Contexto
O P1.7 pedia, para liberar a Fase 2: 1080p60 com encode p95 < 16 ms e nenhum minuto abaixo de
55 fps em 5 min, 3 vezes, com Dead by Daylight e Fortnite. Em 01/12/2026 houve duas rodadas de
~1 min com Dead by Daylight em 1080p (RTX 3060):

| Rodada | Captura | Encode | Encode p95 | Conversão p95 |
|---|---|---|---|---|
| golive-media sozinho (67 s) | 60 | 59,8 | 4,0 ms | 4,7 ms |
| golive-media com o app capturando junto (66 s) | 60 | 59,0 | 4,2 ms | 10,1 ms |
| App, mesmo minuto (`captura-local`) | 33–37 | — | — | — |

O portão passou nas duas, mas cada uma teve só 1 minuto completo, com um jogo só.

## Decisão
O dono aceitou o portão com essas rodadas: a Fase 2 começa. A diferença de 60 contra 33–37 fps
no mesmo jogo e no mesmo minuto foi considerada suficiente; as repetições de 5 min e o Fortnite
mudariam pouco a decisão. Junto, fica aceito o critério não atingido do P1.4 (conversão p95 < 2 ms):
o número medido inclui a espera na fila da GPU e não segurou o FPS.

## Alternativas consideradas
- **Fazer antes uma rodada de 5 min sem interrupção:** era a recomendação, para valer o "nenhum
  minuto abaixo de 55 fps". Fica como verificação para a P2.9, que mede de novo em condições reais.

## Consequências
- [[D-06-transporte-udp-proprio|D-06]] deixa de depender do portão.
- O risco que sobra: um minuto inteiro abaixo de 55 fps num trecho pesado do jogo, ou o Fortnite se
  comportar diferente. A P2.9 (WebRTC × nativo, 3 repetições, os dois jogos) cobre isso.
- A disputa com a captura do próprio app (~1 quadro descartado por segundo) some quando o modo
  nativo substituir a captura do Chromium, em vez de rodar ao lado dela.

## Ligações
[[P-02-captura-do-chromium-passa-pela-cpu|P-02]] · [[P-01-gpu-saturada-pelo-jogo|P-01]] · [[2026-11-25-pipeline-nativo|Plano do pipeline nativo]] (P1.7)
