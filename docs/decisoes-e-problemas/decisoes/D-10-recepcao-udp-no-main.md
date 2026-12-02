---
tipo: decisao
id: D-10
titulo: "Recepção UDP no processo main, entrega ao renderer por MessagePort"
data: 2026-11-25
status: validada na bancada (P2.5, 02/12/2026), com cópia
fase: 2
tags: [golive, transmissao]
aliases: [D-10]
---
# D-10 — Recepção UDP no processo main, entrega ao renderer por MessagePort

## Contexto
O renderer não abre socket UDP (isolamento de contexto). O decode precisa estar no renderer
para usar WebCodecs ([[D-07-decode-webcodecs-no-receptor|D-07]]).

## Decisão
O main recebe com `dgram`, remonta os quadros (módulo JS puro e testável) e os transfere ao
renderer por `MessagePort`, sem cópia. 1080p60 a ~10 Mbps dá ~1.000 pacotes/s, o que o Node aguenta.

## Alternativa
Receber e remontar no exe nativo do receptor e passar só quadros prontos ao main. Usar se o
main mostrar atraso de event loop sob carga.

## Validação (P2.5, 02/12/2026)
`src/main/videonativo/porta.js` recebe, remonta e responde no main; os quadros vão ao renderer por
`MessageChannelMain`. O plano previa ArrayBuffer transferido sem cópia, mas o `MessagePortMain`
só transfere portas: o quadro é copiado entre processos. A 1080p60 e ~8 Mbps (~17 KB por quadro)
isso não apareceu (60 fps exibidos). Se um dia pesar, a alternativa é a recepção num utility
process com `MessagePort` direto para o renderer. O socket precisa de buffer de recepção grande
(4 MB): a rajada de um keyframe estourava o padrão do Windows.

## Ligações
[[2026-11-25-pipeline-nativo|Plano do pipeline nativo]] (P2.2, P2.5) · [[D-06-transporte-udp-proprio|D-06]] · [[D-07-decode-webcodecs-no-receptor|D-07]]
