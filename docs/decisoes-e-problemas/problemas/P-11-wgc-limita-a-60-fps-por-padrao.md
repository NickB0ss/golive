---
tipo: problema
id: P-11
titulo: "WGC entrega no máximo ~60 fps por padrão"
data: 2026-12-01
status: contornado no golive-media (P1.3)
gravidade: média
evidencia: medido em 01/12/2026 (Windows 11 26200, RTX 3060, monitor a 164 Hz)
tags: [golive, transmissao]
aliases: [P-11]
---
# P-11 — WGC entrega no máximo ~60 fps por padrão

## Sintoma
No P1.3, a captura WGC do `golive-media` recebia 53–56 quadros por segundo de uma janela
animando a 164 fps (monitor a 164 Hz), com qualquer teto pedido (60, 144 ou 240). A contagem
era a dos quadros entregues pelo WGC, antes do teto do próprio exe; ele não descartava nada.

## Evidência
- `GraphicsCaptureSession.MinUpdateInterval` lido logo depois de criar a sessão: 160 000 ticks
  (16 ms). Com ele em 1 ms, a mesma janela passou a chegar a 165 quadros/s.
- `node tools/media-nativo/captura-janela.js --fps N` depois da correção: N=60 → 60,
  N=144 → 144, N=240 → 165 (o teto passa a ser o monitor).

## Causa
O Windows 11 24H2 (SDK 10.0.26100) expõe `MinUpdateInterval` e o padrão é 16 ms. Abaixo disso o
DWM não entrega quadro novo à sessão, e a granularidade do relógio deixa a taxa em ~55.

## O que já foi feito
- `native/media/captura.cc`: `MinUpdateInterval = intervalo pedido / 2` quando a propriedade
  existe. Metade, e não o intervalo inteiro: com o jogo exatamente no teto e um pouco de jitter,
  o intervalo inteiro faria o DWM pular quadros. Também não vai a 1 ms, porque o DWM copiaria
  para o pool todos os quadros da tela (164/s aqui), um custo de GPU com o jogo saturando a placa.
  O teto exato fica no próprio exe, por prazo (ver `captura.h`).
- Protegido por `WDK_NTDDI_VERSION >= NTDDI_WIN11_GE` no build e por `ApiInformation` em tempo
  de execução. Em Windows sem a propriedade não há como pedir mais, e o teto fica no do sistema.

## Próximo passo
- Hipótese, não verificada: o capturador WGC do Chromium (caminho atual do app) pode ter o mesmo
  teto, se não ajustar o `MinUpdateInterval`. Não explica o `cap=` de 30–35 fps do P0.2, que fica
  abaixo dele, mas limitaria a transmissão a 60 fps mesmo com a GPU livre.
- Medir no P1.7 quanto custa o `MinUpdateInterval` menor com o jogo a 99% de GPU.

## Ligações
[[P-02-captura-do-chromium-passa-pela-cpu|P-02]] · [[2026-11-25-pipeline-nativo|Plano do pipeline nativo]] (P1.3)
