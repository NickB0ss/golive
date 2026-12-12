'use strict';

// 0.30.5: log da sala e diagnostico de queda. Cada GoLive manda o proprio
// log pela sala e todos gravam o de todos em logs/sala/; numa queda, a serie
// [queda] sai no log de quem caiu e chega aos outros quando a conexao volta.
//
// A queda e a de 05/12/2026: a sala fica muda (TCP da porta descartado nos
// dois sentidos, sem FIN/RST), o vigia de silencio derruba em 15 s, e a
// conexao volta quando a porta volta. No laboratorio todos estao em
// 127.0.0.1: ping e arp dizem pouco aqui, o que se confere e a serie existir
// e atravessar a sala.
const fs = require('fs');
const path = require('path');

function linhasDaSala(instancia) {
  const pasta = path.join(instancia.dir, 'dados', 'logs', 'sala');
  if (!fs.existsSync(pasta)) return [];
  return fs.readdirSync(pasta)
    .filter((f) => f.endsWith('.log'))
    .flatMap((f) => fs.readFileSync(path.join(pasta, f), 'utf8').split('\n'));
}

module.exports = {
  nome: 'log-sala',
  precisaRede: true,
  descricao: 'Ana e Beto gravam o log um do outro em logs/sala; a porta da sala some por 20 s, o Beto escreve a serie [queda] e ela chega a Ana depois da volta.',
  timeoutMs: 180000,
  async rodar(lab) {
    const [ana, beto] = await lab.abrir(['Ana', 'Beto']);
    const endereco = await ana.criarSala();
    const porta = Number(endereco.split(':').pop());
    await beto.entrar(endereco);

    await lab.ate(() => linhasDaSala(ana).some((l) => l.startsWith('[Beto #')), { timeoutMs: 20000, descricao: 'linhas do Beto no log da sala da Ana' });
    await lab.ate(() => linhasDaSala(beto).some((l) => l.startsWith('[Ana #')), { timeoutMs: 20000, descricao: 'linhas da Ana no log da sala do Beto' });
    lab.verificar(true, 'cada um grava o log do outro');
    lab.verificar(linhasDaSala(beto).some((l) => /^\[Beto #\d+ \(este PC\)\]/.test(l)), 'as proprias linhas levam "(este PC)"');

    const corte = Date.now();
    const devolverTcp = await lab.rede.cortarTcpPorta(porta);
    await beto.esperarLog(/\[signaling\] sem nenhuma mensagem em 15000 ms/, { desde: corte, timeoutMs: 25000, descricao: 'vigia de silencio' });
    await beto.esperarLog(/\[queda\] sala muda por 15 s: alvo 127\.0\.0\.1:\d+/, { desde: corte, timeoutMs: 5000, descricao: 'inicio da serie [queda]' });
    await beto.esperarLog(/\[queda\] \+0s ping=/, { desde: corte, timeoutMs: 15000, descricao: 'primeira amostra' });
    lab.verificar(true, 'o Beto escreveu a serie [queda]');
    await lab.sleep(4000);
    await devolverTcp();

    await beto.esperarLog(/\[signaling\] welcome: sou #/, { desde: corte, timeoutMs: 60000, descricao: 'Beto de volta na sala' });
    await lab.ate(() => linhasDaSala(ana).some((l) => /^\[Beto #\d+\] .*\[queda\] sala muda por 15 s/.test(l)), {
      timeoutMs: 20000, descricao: 'a serie [queda] do Beto no log da sala da Ana',
    });
    lab.verificar(true, 'a queda do Beto chegou a Ana depois da volta');
    const repetidas = linhasDaSala(ana).filter((l) => /^\[Beto #\d+\] .*\[queda\] sala muda por 15 s/.test(l));
    lab.igual(repetidas.length, 1, 'o reenvio nao duplicou linha');
  },
};
