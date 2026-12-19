'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const P = require('./pacote');
const {
  MedidorRelatorio, ControleTaxa, FOLGA_MS, AQUECIMENTO_MS, ATRASO_GRAVE_US, GRAVES_SEGUIDOS, INSUSTENTAVEL_MS,
  LACUNA_MS,
} = require('./taxa');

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

// ---------- Atraso grave (logs de 17/12/2026) ----------
//
// Uma sessao partiu de 12000 kbps num caminho que entregava 46-1821 kbps: o atraso foi a 2,3-3,6 s em
// 3 s (ainda no aquecimento) e os cortes de 20 % por segundo nao alcancaram a fila. O audio WebRTC passa
// pela mesma fila e chegou ate 92 % inventado do outro lado.

test('controle: atraso grave corta ate no aquecimento, direto a 85 % do recebido em 1 s se estrangulou', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 12000, teto: 12000, agora: () => t });
  const passo = (o) => {
    t += 200;
    return c.relatorio(rel({ intervaloUs: 200000, ...o }), { kbpsEnviado: 6890 });
  };
  for (let i = 0; i < 3; i++) assert.equal(passo({ kbps: 2500, atrasoMedioUs: 0 }), null);
  assert.equal(passo({ kbps: 2000, atrasoMedioUs: 1900000 }), null, 'um relatorio grave so ainda nao corta');
  // Em 1 s chegaram (3 x 2500 + 2000 + 44) / 5 = 1909 kbps de 6890 produzidos: o alvo vai a 85 % disso.
  assert.equal(passo({ kbps: 44, atrasoMedioUs: 2315600 }), 1623);
  assert.ok(t < AQUECIMENTO_MS, 'ainda no aquecimento');
});

// O atraso e medido no main de quem assiste: uma travada dele poe UM relatorio acima de 250 ms, sem fila.
test('controle: um relatorio grave isolado (main de quem assiste travou) nao corta nem conta para o piso', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 4000, teto: 12000, agora: () => t });
  const piso = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t });
  const passo = (atraso) => {
    t += 200;
    const r = rel({ kbps: 3900, atrasoMedioUs: atraso });
    piso.relatorio(rel({ kbps: 1450, atrasoMedioUs: atraso }), { kbpsEnviado: 1500 });
    return c.relatorio(r, { kbpsEnviado: 4000 });
  };
  for (let i = 0; i < 40; i++) assert.equal(passo(i % 4 === 3 ? 600000 : 2000), null, `relatorio ${i}`);
  assert.equal(c.kbps, 4000);
  assert.equal(piso.insustentavel, false);
  assert.ok(GRAVES_SEGUIDOS >= 2);
});

test('controle: atraso grave com o recebido perto do produzido corta so os 20 % de sempre', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 12000, teto: 12000, agora: () => t });
  const grave = () => {
    t += 200;
    return c.relatorio(rel({ kbps: 6500, atrasoMedioUs: ATRASO_GRAVE_US + 1 }), { kbpsEnviado: 6890 });
  };
  assert.equal(grave(), null);
  assert.equal(grave(), 9600);
  // Atraso alto mas abaixo do grave, no aquecimento: nao corta (keyframe do comeco).
  const d = new ControleTaxa({ kbps: 12000, teto: 12000, agora: () => t });
  for (let i = 0; i < 3; i++) {
    t += 200;
    assert.equal(d.relatorio(rel({ kbps: 6500, atrasoMedioUs: ATRASO_GRAVE_US }), { kbpsEnviado: 6890 }), null);
  }
});

test('controle: no piso com atraso grave por 5 s o caminho fica insustentavel; um relatorio bom zera', () => {
  let t = 0;
  const linhas = [];
  const c = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t, log: (l) => linhas.push(l) });
  const passo = (atraso) => {
    t += 200;
    c.relatorio(rel({ kbps: 300, atrasoMedioUs: atraso, intervaloUs: 200000 }), { kbpsEnviado: 1500 });
  };
  for (let i = 0; i < 20; i++) passo(900000);
  passo(1000); // a fila esvaziou um instante: conta de novo
  // O primeiro grave depois dele ainda nao conta (GRAVES_SEGUIDOS); dali, 5 s.
  for (let i = 0; i < GRAVES_SEGUIDOS - 1 + INSUSTENTAVEL_MS / 200; i++) passo(900000);
  assert.equal(c.insustentavel, false);
  passo(900000);
  assert.equal(c.insustentavel, true);
  assert.equal(c.kbps, 1500);
  assert.match(linhas.at(-1), /piso \(1500 kbps\) com atraso 900\.0 ms ha 5 s/);
});

test('controle: relatorios que param de chegar nao emendam dois picos em "5 s no piso"', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t });
  const passo = (dt) => {
    t += dt;
    c.relatorio(rel({ kbps: 300, atrasoMedioUs: 900000, intervaloUs: 200000 }), { kbpsEnviado: 1500 });
  };
  passo(200);
  passo(200); // grave seguido: o relogio do piso comeca
  passo(INSUSTENTAVEL_MS + 100); // buraco de 5,1 s sem relatorio
  assert.equal(c.insustentavel, false, 'o buraco nao conta: o relatorio depois dele mediu 200 ms');
  // Contados 200 ms: faltam 4,8 s de relatorios graves.
  for (let i = 0; i < INSUSTENTAVEL_MS / 200 - 2; i++) passo(200);
  assert.equal(c.insustentavel, false);
  passo(200);
  assert.equal(c.insustentavel, true);
});

// Rodada 3 do Codex (18/12/2026): zerar a conta a cada buraco deixava uma sessao no piso para sempre quando so
// um relatorio em cinco voltava (caminho de volta perdendo). Rodada 4: contar o tempo entre as chegadas punha
// na conta o que nenhum relatorio mediu; sete de 200 ms, 3 s entre eles, ja davam 5 s.
test('controle: no piso, relatorios graves esparsos somam o que mediram, nao o tempo entre eles', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t });
  const passo = (dt) => {
    t += dt;
    c.relatorio(rel({ kbps: 300, atrasoMedioUs: 300000, intervaloUs: 200000 }), { kbpsEnviado: 1500 });
  };
  for (let i = 0; i < 7; i++) passo(3000);
  assert.equal(c.insustentavel, false, 'sete janelas de 200 ms em 21 s');
  // Os dois primeiros ligam o relogio e os outros cinco somam 1 s: dali, 200 ms por relatorio ate os 5 s.
  for (let i = 0; i < (INSUSTENTAVEL_MS - 1000) / 200 - 1; i++) passo(1100);
  assert.equal(c.insustentavel, false);
  passo(1100);
  assert.equal(c.insustentavel, true);
});

test('controle: no piso, um relatorio conta no maximo LACUNA_MS (a janela dele cobre uma travada de quem assiste)',
  () => {
    let t = 0;
    const c = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t });
    const passo = (intervaloUs) => {
      t += 200;
      c.relatorio(rel({ kbps: 300, atrasoMedioUs: 900000, intervaloUs }), { kbpsEnviado: 1500 });
    };
    passo(200000);
    passo(200000); // o relogio do piso comeca
    passo(3000000); // o main de quem assiste travou 3 s: conta LACUNA_MS
    for (let i = 0; i < (INSUSTENTAVEL_MS - LACUNA_MS) / 200 - 1; i++) passo(200000);
    assert.equal(c.insustentavel, false);
    passo(200000);
    assert.equal(c.insustentavel, true);
  });

test('controle: no piso, a rajada de relatorios que o filtro descarta ainda soma o que ela mediu', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t });
  const um = (dt, atrasoMedioUs = 900000) => {
    t += dt;
    c.relatorio(rel({ kbps: 300, atrasoMedioUs, intervaloUs: 200000 }), { kbpsEnviado: 1500 });
  };
  um(200);
  um(200); // o relogio do piso comeca
  // O caminho de volta segura e solta cinco de uma vez, a cada 1 s: um decide e o filtro descarta quatro.
  const rajada = () => {
    um(1000 - 4 * 2);
    for (let i = 0; i < 4; i++) um(2);
  };
  for (let i = 0; i < INSUSTENTAVEL_MS / 1000 - 1; i++) rajada();
  assert.equal(c.insustentavel, false);
  assert.equal(c.contadores.relatorio_excesso, 16);
  rajada();
  assert.equal(c.insustentavel, true, '5 s medidos em 5 rajadas');
  // Um descartado bom tambem zera a conta (a fila esvaziou ali).
  const d = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t });
  const outro = (dt, atrasoMedioUs = 900000) => {
    t += dt;
    d.relatorio(rel({ kbps: 300, atrasoMedioUs, intervaloUs: 200000 }), { kbpsEnviado: 1500 });
  };
  outro(200);
  outro(200);
  for (let i = 0; i < 20; i++) outro(200);
  outro(2, 1000); // descartado, mas bom
  for (let i = 0; i < 5; i++) outro(200);
  assert.equal(d.insustentavel, false, 'os 4 s de antes nao emendam com os de depois');
});

test('controle: atraso grave acima do piso nao marca o caminho como insustentavel', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 3000, teto: 12000, piso: 1500, agora: () => t });
  for (let i = 0; i < 10; i++) {
    t += 200;
    c.relatorio(rel({ kbps: 2900, atrasoMedioUs: 900000 }), { kbpsEnviado: 3000 });
  }
  // Cortes de 20 % (nao estrangulou) por segundo: 3000 -> 2400 -> 1920 -> ... sem chegar ao piso em 2 s.
  assert.equal(c.kbps, 1920);
  assert.equal(c.insustentavel, false);
});

// ---------- Rodada 5 do Codex (18/12/2026) ----------

/** Controle no piso e um relatorio de 200 ms a `dt` ms do anterior. */
function noPiso({ kbps = 1500 } = {}) {
  let t = 0;
  const c = new ControleTaxa({ kbps, teto: 12000, agora: () => t });
  const um = (dt, o = {}, kbpsEnviado = 1500) => {
    t += dt;
    return c.relatorio(rel({ kbps: 300, atrasoMedioUs: 900000, intervaloUs: 200000, ...o }), { kbpsEnviado });
  };
  return { c, um };
}

test('controle: a rajada que ja chega no piso conta desde o comeco (a conta grave anda nos descartados)', () => {
  const { c, um } = noPiso();
  // 30 janelas graves de 200 ms (6 s medidos) em duas rajadas de 15: uma decide, o filtro descarta 14.
  const rajada = (dt) => {
    um(dt);
    for (let i = 0; i < 14; i++) um(2);
  };
  rajada(200);
  assert.equal(c.insustentavel, false);
  rajada(3000);
  // A primeira conta para os GRAVES_SEGUIDOS e a segunda liga o relogio: 28 x 200 ms = 5,6 s.
  assert.equal(c.insustentavel, true);
});

test('controle: relatorio bom descartado entre dois graves zera a conta e nao corta', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 4000, teto: 12000, agora: () => t });
  t += 4000; // depois do aquecimento
  c.relatorio(rel({ kbps: 3900, atrasoMedioUs: 900000 }), { kbpsEnviado: 4000 });
  t += 2;
  assert.equal(c.relatorio(rel({ kbps: 3900, atrasoMedioUs: 1000 }), { kbpsEnviado: 4000 }), null);
  assert.equal(c.contadores.relatorio_excesso, 1);
  t += 200;
  assert.equal(c.relatorio(rel({ kbps: 3900, atrasoMedioUs: 900000 }), { kbpsEnviado: 4000 }), null);
  assert.equal(c.kbps, 4000);
  assert.equal(c.contadores.cortes, 0);
});

test('controle: no piso com a fila grave, a janela sem pacote (encoder produzindo) conta como tempo grave', () => {
  const { c, um } = noPiso();
  um(200);
  um(200); // o relogio do piso comeca
  const vazia = { recebidos: 0, esperados: 0, kbps: 0, atrasoMedioUs: 0 };
  // A fila entrega aos solavancos: uma janela com pacote, quatro sem.
  for (let i = 0; i < 4; i++) {
    um(200);
    for (let j = 0; j < 4; j++) um(200, vazia);
  }
  assert.equal(c.insustentavel, false, '4 s');
  um(200);
  for (let j = 0; j < 3; j++) um(200, vazia);
  assert.equal(c.insustentavel, false, '4,8 s');
  um(200, vazia);
  assert.equal(c.insustentavel, true);
});

test('controle: a janela sem pacote com o encoder parado nao conta, mas tambem nao zera a conta grave', () => {
  const { c, um } = noPiso();
  um(200);
  um(200);
  for (let i = 0; i < 20; i++) um(200);
  // 4 s graves; o encoder para (tela parada) por 10 s.
  for (let i = 0; i < 50; i++) um(200, { recebidos: 0, esperados: 0, kbps: 0, atrasoMedioUs: 0 }, 0);
  assert.equal(c.insustentavel, false);
  for (let i = 0; i < 5; i++) um(200);
  assert.equal(c.insustentavel, true, 'os 4 s de antes emendam com o 1 s de depois');
});

test('controle: acima do piso, a janela sem pacote no meio da fila grave nao corta sozinha', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 6000, teto: 12000, agora: () => t });
  const passo = (o) => {
    t += 200;
    return c.relatorio(rel({ kbps: 5900, intervaloUs: 200000, ...o }), { kbpsEnviado: 6000 });
  };
  passo({ atrasoMedioUs: 900000 });
  assert.notEqual(passo({ atrasoMedioUs: 900000 }), null, 'dois graves cortam');
  const cortes = c.contadores.cortes;
  for (let i = 0; i < 10; i++) passo({ recebidos: 0, esperados: 0, kbps: 0, atrasoMedioUs: 0 });
  assert.equal(c.contadores.cortes, cortes);
  // A conta grave seguiu: o proximo grave com pacote corta (passou 1 s do corte).
  assert.notEqual(passo({ atrasoMedioUs: 900000 }), null);
});

test('controle: o aviso do piso traz o ultimo atraso medido, nao o zero da janela vazia', () => {
  const linhas = [];
  let t = 0;
  const c = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t, log: (l) => linhas.push(l) });
  const um = (o = {}) => {
    t += 200;
    c.relatorio(rel({ kbps: 300, atrasoMedioUs: 900000, intervaloUs: 200000, ...o }), { kbpsEnviado: 1500 });
  };
  um();
  um();
  for (let i = 0; i < 24; i++) um();
  um({ recebidos: 0, esperados: 0, kbps: 0, atrasoMedioUs: 0 });
  assert.equal(c.insustentavel, true);
  assert.match(linhas.at(-1), /com atraso 900\.0 ms/);
});

// ---------- Rodada 6 do Codex (19/12/2026) ----------

test('controle: relatorio de fila descartado pelo filtro segura a folga (nao sobe na janela seguinte)', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 4000, teto: 12000, agora: () => t });
  t = 6000; // folga desde o comeco, sem relatorio nenhum
  // Bom, mas o encoder usou pouco: nao sobe (FATOR_USO) e a folga segue contando.
  assert.equal(c.relatorio(rel({ kbps: 2000, atrasoMedioUs: 1000 }), { kbpsEnviado: 2000 }), null);
  t += 2;
  c.relatorio(rel({ kbps: 2000, atrasoMedioUs: 50000 }), { kbpsEnviado: 2000 }); // descartado, com fila
  assert.equal(c.contadores.relatorio_excesso, 1);
  t += 200;
  assert.equal(c.relatorio(rel({ kbps: 4000, atrasoMedioUs: 1000 }), { kbpsEnviado: 4000 }), null);
  assert.equal(c.kbps, 4000);
});

test('controle: com a conta grave de pe, a janela vazia nao sobe a taxa, nem com a folga vencida', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 4000, teto: 12000, agora: () => t });
  t = 4000;
  c.relatorio(rel({ kbps: 3900, atrasoMedioUs: 900000 }), { kbpsEnviado: 4000 });
  t += 200;
  c.relatorio(rel({ kbps: 3900, atrasoMedioUs: 900000 }), { kbpsEnviado: 4000 }); // corta
  const depoisDoCorte = c.kbps;
  for (let i = 0; i < 40; i++) {
    t += 200;
    c.relatorio(rel({ recebidos: 0, esperados: 0, kbps: 0, atrasoMedioUs: 0 })); // sem o dado do encoder
  }
  assert.equal(c.kbps, depoisDoCorte, '8 s so de janelas vazias');
  assert.equal(c.contadores.subidas, 0);
});

test('controle: transmissao pausada no piso: a janela vazia nao conta, nem com a metrica do encoder ainda positiva',
  () => {
    let t = 0;
    const c = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t });
    const um = (o = {}, op = { kbpsEnviado: 1500 }) => {
      t += 200;
      c.relatorio(rel({ kbps: 300, atrasoMedioUs: 900000, intervaloUs: 200000, ...o }), op);
    };
    um();
    um();
    for (let i = 0; i < 24; i++) um(); // 4,8 s no piso
    const vazia = { recebidos: 0, esperados: 0, kbps: 0, atrasoMedioUs: 0 };
    for (let i = 0; i < 10; i++) um(vazia, { kbpsEnviado: 1500, pausado: true });
    assert.equal(c.insustentavel, false);
    um(vazia, { kbpsEnviado: 1500 }); // despausou: a vazia com o encoder produzindo volta a contar
    assert.equal(c.insustentavel, true);
  });

test('controle: relatorio descartado com a janela toda perdida (nada chegou) tambem segura a folga', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 4000, teto: 12000, agora: () => t });
  t = 6000;
  assert.equal(c.relatorio(rel({ kbps: 2000, atrasoMedioUs: 1000 }), { kbpsEnviado: 2000 }), null);
  t += 2;
  c.relatorio(rel({ recebidos: 0, esperados: 100, kbps: 0, atrasoMedioUs: 0 }), { kbpsEnviado: 2000 }); // descartado
  assert.equal(c.contadores.relatorio_excesso, 1);
  t += 200;
  assert.equal(c.relatorio(rel({ kbps: 4000, atrasoMedioUs: 1000 }), { kbpsEnviado: 4000 }), null);
  assert.equal(c.kbps, 4000);
});

// ---------- Rodada 7 do Codex (19/12/2026): a pausa ----------

test('controle: relatorio medido na pausa e entregue depois da volta nao fecha a sessao (pausaMudou)', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t });
  const um = (o = {}, op = { kbpsEnviado: 1500 }) => {
    t += 200;
    c.relatorio(rel({ kbps: 300, atrasoMedioUs: 900000, intervaloUs: 200000, ...o }), op);
  };
  um();
  um();
  for (let i = 0; i < 24; i++) um(); // 4,8 s no piso
  c.pausaMudou(); // pausou
  const vazia = { recebidos: 0, esperados: 0, kbps: 0, atrasoMedioUs: 0 };
  um(vazia, { kbpsEnviado: 1500, pausado: true });
  c.pausaMudou(); // voltou
  um(vazia, { kbpsEnviado: 1500 }); // medida na pausa, chega depois da volta, com a metrica do encoder positiva
  assert.equal(c.insustentavel, false);
  // Prova nova, com pacote, depois da volta: dois graves abrem a conta, e 25 janelas fecham os 5 s.
  for (let i = 0; i < 26; i++) um();
  assert.equal(c.insustentavel, false);
  um();
  assert.equal(c.insustentavel, true);
});

test('controle: na pausa a taxa nao sobe, e na volta a subida espera folga nova', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 4000, teto: 12000, agora: () => t });
  t = 6000; // folga vencida
  const vazia = rel({ recebidos: 0, esperados: 0, kbps: 0, atrasoMedioUs: 0 });
  for (let i = 0; i < 10; i++) {
    t += 200;
    assert.equal(c.relatorio(vazia, { kbpsEnviado: 9000, pausado: true }), null); // o encoder segue codificando
  }
  assert.equal(c.kbps, 4000);
  c.pausaMudou(); // voltou
  t += 200;
  assert.equal(c.relatorio(rel({ kbps: 4000, atrasoMedioUs: 1000 }), { kbpsEnviado: 4000 }), null, 'folga nova');
  t += 5000;
  assert.ok(c.relatorio(rel({ kbps: 4000, atrasoMedioUs: 1000 }), { kbpsEnviado: 4000 }) > 4000);
});

test('controle: na pausa nem o relatorio com pacote (a fila escoando) soma tempo no piso', () => {
  let t = 0;
  const c = new ControleTaxa({ kbps: 1500, teto: 12000, agora: () => t });
  const um = (op) => {
    t += 200;
    c.relatorio(rel({ kbps: 300, atrasoMedioUs: 900000, intervaloUs: 200000 }), op);
  };
  um({ kbpsEnviado: 1500 });
  um({ kbpsEnviado: 1500 });
  for (let i = 0; i < 24; i++) um({ kbpsEnviado: 1500 }); // 4,8 s no piso
  for (let i = 0; i < 10; i++) um({ kbpsEnviado: 1500, pausado: true }); // a fila escoando na pausa
  assert.equal(c.insustentavel, false);
});
