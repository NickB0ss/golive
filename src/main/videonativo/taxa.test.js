'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const P = require('./pacote');
const { MedidorRelatorio, ControleTaxa, FOLGA_MS, AQUECIMENTO_MS } = require('./taxa');

const us = (ms) => Math.floor(ms * 1000) >>> 0;

test('medidor: esperados, recebidos, kbps e deltas dos contadores por periodo', () => {
  let t = 1000;
  const m = new MedidorRelatorio({ agora: () => t });
  // Periodo 1: seq 5..14 com o 9 perdido.
  for (let s = 5; s <= 14; s++) if (s !== 9) m.aoPacote({ seq: s, tempo: us(t), bytes: 1000 });
  t += 200;
  const r1 = m.gerar({ quadros_completos: 3, pedidos_nack: 1, recuperados_fec: 2, quadros_vencidos: 0 });
  assert.equal(r1.esperados, 10);
  assert.equal(r1.recebidos, 9);
  assert.equal(r1.kbps, 360); // 9000 B * 8 / 200 ms
  assert.equal(r1.intervaloUs, 200000);
  assert.equal(r1.maiorSeq, 14);
  assert.deepEqual([r1.quadrosCompletos, r1.nacks, r1.recuperadosFec], [3, 1, 2]);
  // Periodo 2: so o 16 (15 perdido); contadores viram delta.
  m.aoPacote({ seq: 16, tempo: us(t), bytes: 500 });
  t += 200;
  const r2 = m.gerar({ quadros_completos: 4, pedidos_nack: 1, recuperados_fec: 2, quadros_vencidos: 1 });
  assert.equal(r2.esperados, 2);
  assert.equal(r2.recebidos, 1);
  assert.deepEqual([r2.quadrosCompletos, r2.nacks, r2.quadrosVencidos], [1, 0, 1]);
  // Periodo vazio: tudo zero, sem dividir por zero.
  t += 200;
  const r3 = m.gerar({ quadros_completos: 4, pedidos_nack: 1, recuperados_fec: 2, quadros_vencidos: 1 });
  assert.deepEqual([r3.esperados, r3.recebidos, r3.kbps, r3.atrasoMedioUs], [0, 0, 0, 0]);
  // Os campos cabem no payload do fio e voltam iguais.
  assert.equal(P.payloadRelatorio(r1).length, 40);
});

test('medidor: atraso relativo ao minimo, com relogios de offset qualquer e wrap de 32 bits', () => {
  let t = 0;
  const m = new MedidorRelatorio({ agora: () => t });
  const offsetUs = 0xfffff000; // relogio de quem manda perto do wrap
  const mandar = (atrasoMs) => {
    const envio = t - atrasoMs;
    m.aoPacote({ seq: Math.floor(t) + 1, tempo: (us(envio) + offsetUs) >>> 0, bytes: 100 });
  };
  t = 10;
  mandar(3); // d minimo
  t = 20;
  mandar(8); // 5 ms acima
  t = 30;
  mandar(13); // 10 ms acima
  const r = m.gerar();
  assert.equal(r.atrasoMedioUs, 5000);
  assert.equal(r.atrasoMaxUs, 10000);
  assert.equal(r.ecoEsperaUs, 0);
  t = 30.5;
  assert.equal(m.gerar().ecoEsperaUs, 500);
});

test('medidor: o minimo do atraso esquece o que tem mais de 10 s', () => {
  let t = 0;
  const m = new MedidorRelatorio({ agora: () => t });
  m.aoPacote({ seq: 1, tempo: us(t - 1), bytes: 1 }); // 1 ms
  t = 11000;
  m.aoPacote({ seq: 2, tempo: us(t - 20), bytes: 1 }); // 20 ms, mas o minimo velho saiu da janela
  m.gerar();
  t = 11001;
  m.aoPacote({ seq: 3, tempo: us(t - 25), bytes: 1 });
  assert.equal(m.gerar().atrasoMedioUs, 5000);
});

function rel(o = {}) {
  return { esperados: 100, recebidos: 100, kbps: 10000, atrasoMedioUs: 1000, ecoTempo: 0, ecoEsperaUs: 0, ...o };
}

test('controle: perda acima de 5% em 1 s corta 20%, e espera 1 s antes do proximo corte', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 10000, teto: 20000, agora: () => t });
  const passo = (o) => {
    t += 200;
    return c.relatorio(rel(o));
  };
  assert.equal(passo({ recebidos: 98 }), null); // 2 %
  assert.equal(passo({ recebidos: 80 }), 8000); // soma: 22/200 = 11 %
  assert.equal(passo({ recebidos: 80 }), null); // dentro do 1 s depois do corte
  assert.equal(passo({ recebidos: 80 }), null);
  assert.equal(passo({ recebidos: 80 }), null);
  assert.equal(passo({ recebidos: 80 }), null); // 1200 ms: 800 ms depois do corte de 400 ms
  assert.equal(passo({ recebidos: 80 }), 6400);
  assert.equal(c.contadores.cortes, 2);
});

test('controle: no corte o alvo fica abaixo do que de fato chegou', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 20000, teto: 20000, agora: () => t });
  t += 200;
  assert.equal(c.relatorio(rel({ recebidos: 50, kbps: 8000 })), 6800);
});

test('controle: o kbps recebido so vira teto quando chegou bem menos do que o encoder produziu', () => {
  // Tela parada (1a rodada de 2 PCs, 02/12/2026): o encoder produziu ~1,9 Mbps, chegou ~1,9 Mbps e
  // houve perda. Antes o corte ia a 85 % do recebido (1671 kbps); agora so os 20 % de sempre.
  let t = 0;
  const c = new ControleTaxa({ kbps: 9600, teto: 12000, agora: () => t });
  t += 200;
  assert.equal(c.relatorio(rel({ recebidos: 90, kbps: 1966 }), { kbpsEnviado: 2000 }), 7680);
  // Rede estrangulada: saiu 9 Mbps e chegou 3 Mbps -> o recebido manda.
  const d = new ControleTaxa({ kbps: 9600, teto: 12000, agora: () => t });
  t += 200;
  assert.equal(d.relatorio(rel({ recebidos: 90, kbps: 3000 }), { kbpsEnviado: 9000 }), 2550);
});

// Relatorios limpos ate passar o aquecimento do comeco da sessao (o atraso so corta depois dele).
function aquecer(c, passo) {
  for (let i = 0; i < AQUECIMENTO_MS / 200; i++) assert.equal(passo(), null);
}

test('controle: atraso medio subindo 3 vezes seguidas e acima de 10 ms corta', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 10000, teto: 20000, agora: () => t });
  aquecer(c, () => {
    t += 200;
    return c.relatorio(rel());
  });
  const out = [4000, 7000, 9000, 12000].map((a) => {
    t += 200;
    return c.relatorio(rel({ atrasoMedioUs: a }));
  });
  assert.deepEqual(out, [null, null, null, 8000]);
  // Atraso alto mas estavel nao corta.
  const c2 = new ControleTaxa({ kbps: 10000, teto: 20000, agora: () => t });
  for (let i = 0; i < 6; i++) {
    t += 200;
    assert.equal(c2.relatorio(rel({ atrasoMedioUs: 15000 })), null);
  }
});

test('controle: no comeco da sessao o atraso subindo nao corta (aquecimento); a perda corta', () => {
  // 2a rodada de 2 PCs (02/12/2026): 2 s depois de a sessao ligar, o atraso subiu (keyframe inicial e
  // o WebRTC ainda mandando video em paralelo) e o alvo foi de 12000 ao piso.
  let t = 0;
  const c = new ControleTaxa({ kbps: 12000, teto: 12000, agora: () => t });
  const out = [4000, 7000, 9000, 12000, 15000, 18000].map((a) => {
    t += 200;
    return c.relatorio(rel({ atrasoMedioUs: a, kbps: 9000 }), { kbpsEnviado: 9800 });
  });
  assert.deepEqual(out, [null, null, null, null, null, null]);
  t += 200;
  const corte = c.relatorio(rel({ recebidos: 50 }), { kbpsEnviado: 9800 });
  assert.equal(corte, 9600, 'perda no aquecimento corta como sempre');
});

test('controle: corte por atraso e so 20 %, mesmo com pouco recebido no relatorio', () => {
  // O kbps de um relatorio (200 ms) contra o do encoder (1 s) nao diz a capacidade: depois de um
  // keyframe com a tela parada, o relatorio traz quase nada e o corte ia ao piso.
  let t = 0;
  const c = new ControleTaxa({ kbps: 12000, teto: 12000, agora: () => t });
  aquecer(c, () => {
    t += 200;
    return c.relatorio(rel({ kbps: 9000 }), { kbpsEnviado: 9800 });
  });
  const out = [4000, 7000, 9000, 12000].map((a) => {
    t += 200;
    return c.relatorio(rel({ atrasoMedioUs: a, kbps: 300 }), { kbpsEnviado: 9800 });
  });
  assert.deepEqual(out, [null, null, null, 9600]);
});

test('controle: o estrangulamento compara o recebido de 1 s (5 relatorios) com o do encoder', () => {
  // Quatro relatorios a ~9 Mbps e um quase vazio com a perda: em 1 s chegou 7,3 de 8 Mbps, nao
  // estrangulou; o corte e o de 20 %, nao 85 % dos 500 kbps do ultimo relatorio.
  let t = 0;
  const c = new ControleTaxa({ kbps: 9600, teto: 12000, agora: () => t });
  const passo = (o) => {
    t += 200;
    return c.relatorio(rel({ intervaloUs: 200000, ...o }), { kbpsEnviado: 8000 });
  };
  for (let i = 0; i < 4; i++) assert.equal(passo({ kbps: 9000 }), null);
  assert.equal(passo({ kbps: 500, recebidos: 60 }), 7680);
});

test('controle: cada corte vai ao log com perda, atraso, recebido e encoder', () => {
  let t = 0;
  const linhas = [];
  const c = new ControleTaxa({ kbps: 10000, teto: 10000, agora: () => t, log: (l) => linhas.push(l) });
  t += 200;
  c.relatorio(rel({ recebidos: 50, kbps: 3000, atrasoMedioUs: 4200 }), { kbpsEnviado: 9000 });
  assert.deepEqual(linhas, [
    '[nativo] taxa 10000 -> 2550 kbps (perda; perda 50.0%, atraso 4.2 ms, recebido 3000 kbps em 1 s '
      + '(3000 no ultimo relatorio), encoder 9000 kbps)',
  ]);
});

test('controle: folga por 5 s sobe 10% ate o teto; piso segura os cortes', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 10000, teto: 11500, piso: 9000, agora: () => t });
  const mudancas = [];
  for (let i = 0; i < (3 * FOLGA_MS) / 200; i++) {
    t += 200;
    const n = c.relatorio(rel());
    if (n !== null) mudancas.push([t, n]);
  }
  assert.deepEqual(mudancas, [[5000, 11000], [10000, 11500]]);
  for (let i = 0; i < 30; i++) {
    t += 200;
    c.relatorio(rel({ recebidos: 50 }));
  }
  assert.equal(c.kbps, 9000);
  assert.equal(c.definirTeto(8000), 8000);
  assert.equal(c.definirTeto(8000), null);
});

test('controle: relatorio a menos de 100 ms do anterior e descartado; RTT pelo eco', () => {
  let t = 1000;
  const c = new ControleTaxa({ kbps: 10000, teto: 20000, agora: () => t });
  c.relatorio(rel({ ecoTempo: us(990), ecoEsperaUs: 2000 }));
  assert.equal(c.rttUs, 8000);
  t += 50;
  assert.equal(c.relatorio(rel({ recebidos: 0 })), null);
  assert.equal(c.contadores.relatorio_excesso, 1);
});

// ---------- Folga sem uso (logs de 12/2026) ----------
//
// Com a tela parada o encoder produz 1-2 Mbps, e a folga subia o alvo ate o teto mesmo assim: o alvo nao
// estava em uso, entao "sem perda" nao dizia nada da rede. Na volta do movimento o encoder ia direto ao
// alvo alto, a perda passava de 30 % e o corte jogava a taxa no piso (~2 min para voltar). Como no GCC do
// WebRTC: a folga nao sobe o alvo alem de 1,5x o que o encoder produz -- e nunca o baixa por isso, para a
// volta do movimento nao ficar presa num alvo de tela parada.

test('controle: folga sem uso nao sobe o alvo, e tambem nao o baixa', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 3000, teto: 12000, agora: () => t });
  for (let i = 0; i < (4 * FOLGA_MS) / 200; i++) {
    t += 200;
    assert.equal(c.relatorio(rel({ kbps: 900 }), { kbpsEnviado: 900 }), null);
  }
  assert.equal(c.kbps, 3000);
});

test('controle: com o encoder usando o alvo, a folga sobe no relatorio seguinte, ate 1,5x o produzido', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 3000, teto: 12000, agora: () => t });
  const passo = (enviado) => {
    t += 200;
    return c.relatorio(rel(), { kbpsEnviado: enviado });
  };
  for (let i = 0; i < FOLGA_MS / 200; i++) assert.equal(passo(900), null); // 5 s de tela parada
  assert.equal(passo(2100), 3150, 'o movimento voltou: sobe ja, mas so ate 1,5x os 2100 produzidos');
  for (let i = 0; i < FOLGA_MS / 200 - 1; i++) assert.equal(passo(3150), null);
  assert.equal(passo(3150), 3465, 'encoder cheio: os 10 % de sempre');
});
