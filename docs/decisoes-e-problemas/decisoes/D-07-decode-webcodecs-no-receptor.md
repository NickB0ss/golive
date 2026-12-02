---
tipo: decisao
id: D-07
titulo: "Decode por WebCodecs VideoDecoder em quem assiste"
data: 2026-11-25
status: validada na bancada (P2.5, 02/12/2026)
fase: 2
tags: [golive, transmissao]
aliases: [D-07]
---
# D-07 — Decode por WebCodecs VideoDecoder em quem assiste

## Contexto
Quem assiste precisa decodificar H.264 em hardware e mostrar no tile que já existe
(tela cheia, rabisco e estatísticas dependem do `<video>`).

## Decisão
`VideoDecoder` com `hardwareAcceleration: 'prefer-hardware'`, saída para um
`MediaStreamTrackGenerator`, e a track no `<video>` do tile.

## Por que não repete o problema do WebCodecs no envio
O teste de setembro descartou o **VideoEncoder** do WebCodecs a 1080p ([[P-05-webcodecs-encoder-sem-hardware-1080p|P-05]]).
O decoder é outro caminho e precisa ser confirmado no P2.5; se falhar, o plano B é decodificar
no exe nativo do receptor e entregar textura compartilhada.

## Validação (P2.5, 02/12/2026)
1080p60 do encoder da NVIDIA (`avc1.64002a`, Annex B sem `description`) decodificado com
`prefer-hardware` e `optimizeForLatency`, exibido a 60 fps num `<video>` por um
`MediaStreamTrackGenerator`, sem descarte em 20 s. O decoder leva ~300 ms para entregar o primeiro
quadro depois do `configure`; o limite de fila só vale depois disso (`src/renderer/videonativo.js`).

## Ligações
[[2026-11-25-pipeline-nativo|Plano do pipeline nativo]] (P2.5) · [[D-06-transporte-udp-proprio|D-06]] · [[P-05-webcodecs-encoder-sem-hardware-1080p|P-05]]
