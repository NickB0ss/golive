---
tipo: problema
id: P-08
titulo: "A classe HIGH pode exigir privilégio em algum Windows"
data: 2026-11-25
status: não aconteceu no Windows 11 (P0.1, 01/12/2026)
gravidade: média
evidencia: incerteza da documentação
tags: [golive, transmissao]
aliases: [P-08]
---
# P-08 — A classe HIGH pode exigir privilégio em algum Windows

## Contexto
O OBS só liga a correção de prioridade como administrador, e a documentação pública não deixa claro se
HIGH (e não só REALTIME) exige privilégio.

## Como aparece
Linha `[gpu] prioridade … falhou(0xc0000061)` no log (STATUS_PRIVILEGE_NOT_HELD), ou
`sem-acesso(win32=5)` se o `OpenProcess` for recusado num processo filho em sandbox.

## Se acontecer
Registrar aqui qual Windows e qual processo. Opções: pedir elevação só quando a pessoa ligar uma opção,
ou aplicar só no próprio processo do pipeline nativo (Fase 1), que não tem sandbox.

## Resultado do P0.1 (01/12/2026)
Windows 11 Pro 10.0.26200, app aberto por `npm start` como usuário comum (sem elevação): HIGH
aplicado com `ok(lida=4)` no Browser, no GPU e nos Utility, sem `0xc0000061` nem `sem-acesso`.
O único recusado foi o renderer (`Tab`), com `0xc000000d` (STATUS_INVALID_PARAMETER) e não por
privilégio: o sandbox do Chromium trava o win32k nele, então não há contexto gráfico para o
D3DKMT. Não importa, porque o renderer não envia trabalho à GPU (o processo de GPU envia), e a
classe de CPU dele é aplicada. O log mostra `gpu=sem-contexto(sandbox)` nesse caso.
REALTIME não foi testado (fica para o P0.2).

## Ligações
[[D-01-prioridade-gpu-high|D-01]] · [[2026-11-25-pipeline-nativo|Plano do pipeline nativo]] (P0.1)
