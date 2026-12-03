---
tipo: decisao
id: D-15
titulo: "Vídeo nativo ligado por padrão na 0.30.2"
data: 2026-12-02
status: aceita (decisão do dono)
fase: 2-4
tags: [golive, transmissao]
aliases: [D-15]
---
# D-15 — Vídeo nativo ligado por padrão na 0.30.2

## Contexto
O plano previa o modo nativo como opção no diálogo de compartilhar (P2.7), o exe no instalador (P4.1)
e uma semana de uso opt-in antes de virar padrão (P4.5). Até a 0.30.1 o envio só ligava com
`GOLIVE_VIDEO_NATIVO=1` rodando pelo código, e o instalador não levava o `golive-media.exe`.

Em 02/12/2026 houve duas rodadas com 2 PCs. Na 2ª (0.30.1), o exe ficou em 58–61 fps enquanto a
captura do Chromium da mesma tela ficou em 20–45, o WebRTC de quem recebia o nativo foi suspenso
como devia e a rede ficou limpa. O problema que sobrou (um corte de taxa por atraso no começo da
sessão, que levou ~2 min para voltar) foi consertado na mesma versão.

## Decisão
O dono pediu o nativo já para todos: a 0.30.2 liga o modo nativo por padrão, leva o exe no
instalador e põe a opção "Vídeo nativo (experimental)" nas Configurações (Diagnóstico), ligada,
para quem precisar desligar. Desligada, a pessoa não transmite pelo nativo e recusa as ofertas,
ficando só no WebRTC. `GOLIVE_VIDEO_NATIVO=0` desliga pelo ambiente, para medir.

## Alternativas consideradas
- **Opt-in por uma semana (P4.5):** era o plano. Fica para trás porque o dono quer o ganho de FPS
  para todos agora, e o WebRTC continua por baixo (D-09).
- **Opção no diálogo de compartilhar (P2.7):** fica para depois; nas Configurações vale para os dois
  lados (transmitir e assistir) e não muda o diálogo.

## Consequências
- Cada espectador vê, na primeira sessão nativa, o pedido do Windows (UAC) para a regra "GoLive UDP".
  Recusado, a sessão não fecha e o tile fica no WebRTC.
- Testado só em um par de PCs e só com a tela inteira. Ainda não testados com 2 PCs: pausa, troca de
  fonte, parar de transmitir e jogos. O encoder ainda passa do alvo em cena com movimento.
- Volta automática: quem assiste desiste do nativo com erros de decoder ou ~2 s sem imagem (0.30.1),
  e a queda do exe devolve todos ao WebRTC. O que falta do P2.7 é o aviso no tile e o "nenhum quadro
  em 5 s" do lado de quem transmite.
- O exe vai sem assinatura de código (P4.2): o antivírus pode barrar em algum PC.

## Ligações
[[D-09-webrtc-continua-como-fallback|D-09]] · [[D-06-transporte-udp-proprio|D-06]] · [[2026-11-25-pipeline-nativo|Plano do pipeline nativo]] (P2.7, P4.1, P4.5)
