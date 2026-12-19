'use strict';
// PortaVideo com sockets UDP de verdade no 127.0.0.1 (porta efemera): o emissor do teste monta os
// pacotes com pacote.js e confere as respostas com um Verificador no papel de emissor.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const C = require('./constantes');
const { montarDatagrama, fragmentarQuadro, payloadOla, payloadTchau, Verificador } = require('./pacote');
const { PortaVideo } = require('./porta');

const { TIPO } = C;
const SESSAO = 0x01020304;

/** Emissor de teste: socket proprio, sequencia propria, e o que voltar verificado como emissor. */
async function emissor(chave) {
  const s = dgram.createSocket('udp4');
  await new Promise((r) => s.bind(0, '127.0.0.1', r));
  const verificador = new Verificador();
  verificador.adicionarSessao(SESSAO, { chave, papel: 'emissor' });
  const voltas = [];
  let esperando = null;
  s.on('message', (buf) => {
    const r = verificador.verificar(buf);
    if (!r.ok) return;
    voltas.push(r.pacote);
    if (esperando && esperando.filtro(r.pacote)) {
      esperando.resolve(r.pacote);
      esperando = null;
    }
  });
  let seq = 0;
  return {
    voltas,
    mandar(p, porta) {
      seq += 1;
      const buf = montarDatagrama({ sessao: SESSAO, seq, tempo: seq * 1000, ...p }, chave);
      s.send(buf, porta, '127.0.0.1');
    },
    /** Espera um pacote de volta que passe no filtro (ou um que ja chegou). */
    esperar(filtro, ms = 1000) {
      const ja = voltas.find(filtro);
      if (ja) return Promise.resolve(ja);
      return new Promise((resolve, reject) => {
        esperando = { filtro, resolve };
        setTimeout(() => reject(new Error('nada voltou')), ms);
      });
    },
    fechar: () => s.close(),
  };
}

async function montar({ agora } = {}) {
  const quadros = [];
  const fins = [];
  const porta = new PortaVideo({
    agora,
    // Sem timer nos testes que controlam o relogio; tick() na mao.
    agendar: agora ? () => null : setInterval,
    aoQuadro: (sessao, q) => quadros.push({ sessao, ...q }),
    aoFim: (sessao, motivo) => fins.push({ sessao, motivo }),
  });
  const numero = await porta.abrir({ portas: [0], host: '127.0.0.1' });
  const chave = crypto.randomBytes(32);
  assert.equal(porta.abrirSessao({ sessao: SESSAO, chave, origem: 'peer-a' }).aceita, true);
  const em = await emissor(chave);
  return { porta, numero, em, quadros, fins };
}

const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

test('OLA de ida recebe OLA de volta (VOLTA, eco do tempo)', async () => {
  const { porta, numero, em } = await montar();
  try {
    em.mandar({ tipo: TIPO.OLA, payload: payloadOla({ estado: 0 }) }, numero);
    const ola = await em.esperar((p) => p.tipo === TIPO.OLA);
    assert.equal(ola.campos.ecoTempo, 1000); // tempo do primeiro pacote mandado
    assert.ok(ola.flags & C.FLAG.VOLTA);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('quadro inteiro chega em aoQuadro, igual ao que saiu', async () => {
  const { porta, numero, em, quadros } = await montar();
  try {
    const dados = crypto.randomBytes(5000); // 5 fragmentos
    em.mandar({ tipo: TIPO.OLA, payload: payloadOla() }, numero);
    for (const p of fragmentarQuadro(dados, { quadro: 1, keyframe: true })) em.mandar(p, numero);
    for (let i = 0; i < 50 && !quadros.length; i++) await pausa(5);
    assert.equal(quadros.length, 1);
    assert.equal(quadros[0].quadro, 1);
    assert.equal(quadros[0].keyframe, true);
    assert.ok(Buffer.compare(quadros[0].dados, dados) === 0);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('fragmento perdido sem FEC vira NACK de volta', async () => {
  const { porta, numero, em } = await montar();
  try {
    em.mandar({ tipo: TIPO.OLA, payload: payloadOla() }, numero);
    const pacotes = fragmentarQuadro(crypto.randomBytes(5000), { quadro: 1, keyframe: true, fecN: 0 });
    // Perde o fragmento 1; o 2 chegando depois o torna suspeito (6.5), e o NACK sai em ~5 ms.
    for (const p of pacotes) if (p.indice !== 1) em.mandar(p, numero);
    const nack = await em.esperar((p) => p.tipo === TIPO.NACK);
    assert.deepEqual(nack.campos.entradas, [{ quadro: 1, primeiro: 1, quantidade: 1 }]);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('TCHAU do emissor encerra a sessao com o motivo em texto', async () => {
  const { porta, numero, em, fins } = await montar();
  try {
    em.mandar({ tipo: TIPO.TCHAU, payload: payloadTchau({ motivo: C.MOTIVO_TCHAU.FIM }) }, numero);
    for (let i = 0; i < 50 && !fins.length; i++) await pausa(5);
    assert.deepEqual(fins, [{ sessao: SESSAO, motivo: 'fim' }]);
    assert.equal(porta.receptor.sessao(SESSAO), null);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('nada chegando: espera o exe de quem transmite subir (10 s) antes de dar silencio', async () => {
  let agora = 0;
  const { porta, em, fins } = await montar({ agora: () => agora });
  try {
    agora = C.SILENCIO_MAX_MS;
    porta.tick();
    assert.deepEqual(fins, [], 'nenhum pacote ainda: o exe pode estar subindo');
    agora = C.PRIMEIRO_QUADRO_MAX_MS;
    porta.tick();
    assert.deepEqual(fins, [{ sessao: SESSAO, motivo: 'silencio' }]);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('silencio de 5 s: TCHAU motivo 5 de volta e fim "silencio"', async () => {
  let agora = 0;
  const { porta, numero, em, fins } = await montar({ agora: () => agora });
  try {
    em.mandar({ tipo: TIPO.OLA, payload: payloadOla() }, numero);
    await em.esperar((p) => p.tipo === TIPO.OLA);
    agora = C.SILENCIO_MAX_MS;
    porta.tick();
    assert.deepEqual(fins, [{ sessao: SESSAO, motivo: 'silencio' }]);
    const tchau = await em.esperar((p) => p.tipo === TIPO.TCHAU);
    assert.equal(tchau.campos.motivo, C.MOTIVO_TCHAU.SILENCIO);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

/** Manda um OLA de ida e espera o OLA de volta dele (o relogio de mentira ja no valor certo). */
async function olaEsperado(em, numero, estado = 0) {
  const antes = em.voltas.filter((p) => p.tipo === TIPO.OLA).length;
  em.mandar({ tipo: TIPO.OLA, payload: payloadOla({ estado }) }, numero);
  for (let i = 0; i < 100 && em.voltas.filter((p) => p.tipo === TIPO.OLA).length === antes; i++) await pausa(2);
}

test('P2.7: OLA chegando mas nenhum quadro em 10 s (o exe sobe com a sessao): TCHAU motivo 2 e "falha"', async () => {
  let agora = 0;
  const { porta, numero, em, fins } = await montar({ agora: () => agora });
  try {
    for (agora = 0; agora < C.PRIMEIRO_QUADRO_MAX_MS; agora += 1000) {
      await olaEsperado(em, numero);
      porta.tick();
    }
    assert.deepEqual(fins, []);
    agora = C.PRIMEIRO_QUADRO_MAX_MS;
    await olaEsperado(em, numero);
    porta.tick();
    assert.deepEqual(fins, [{ sessao: SESSAO, motivo: 'falha' }]);
    const tchau = await em.esperar((p) => p.tipo === TIPO.TCHAU);
    assert.equal(tchau.campos.motivo, C.MOTIVO_TCHAU.FALHA);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('P2.7: pausa nao conta para os 10 s sem quadro; conta de novo a partir da volta', async () => {
  let agora = 0;
  const { porta, numero, em, fins } = await montar({ agora: () => agora });
  try {
    for (agora = 0; agora <= 12000; agora += 1000) {
      await olaEsperado(em, numero, 1); // pausado desde o comeco
      porta.tick();
    }
    assert.deepEqual(fins, []);
    // A conta recomeca do ultimo tick em pausa (12000; o tick de verdade roda a cada 5 ms).
    for (agora = 13000; agora < 12000 + C.PRIMEIRO_QUADRO_MAX_MS; agora += 1000) {
      await olaEsperado(em, numero, 0);
      porta.tick();
    }
    assert.deepEqual(fins, []);
    agora = 12000 + C.PRIMEIRO_QUADRO_MAX_MS;
    await olaEsperado(em, numero, 0);
    porta.tick();
    assert.deepEqual(fins, [{ sessao: SESSAO, motivo: 'falha' }]);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('P2.7: depois do primeiro quadro, so OLA (tela parada) nao derruba a sessao', async () => {
  let agora = 0;
  const { porta, numero, em, fins, quadros } = await montar({ agora: () => agora });
  try {
    await olaEsperado(em, numero);
    for (const p of fragmentarQuadro(crypto.randomBytes(3000), { quadro: 1, keyframe: true })) em.mandar(p, numero);
    for (let i = 0; i < 50 && !quadros.length; i++) await pausa(5);
    assert.equal(quadros.length, 1);
    for (agora = 1000; agora <= 20000; agora += 1000) {
      await olaEsperado(em, numero);
      porta.tick();
    }
    assert.deepEqual(fins, []);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('P4.4: linha [diag] nativo-recepcao a cada 10 s por sessao, com o que chegou no intervalo', async () => {
  let agora = 0;
  const logs = [];
  const quadros = [];
  const porta = new PortaVideo({ agora: () => agora, agendar: () => null, log: (l) => logs.push(l),
    aoQuadro: (sessao, q) => quadros.push(q) });
  const numero = await porta.abrir({ portas: [0], host: '127.0.0.1' });
  const chave = crypto.randomBytes(32);
  porta.abrirSessao({ sessao: SESSAO, chave, origem: 'peer-a' });
  const em = await emissor(chave);
  try {
    await olaEsperado(em, numero);
    for (const p of fragmentarQuadro(crypto.randomBytes(3000), { quadro: 1, keyframe: true })) em.mandar(p, numero);
    for (let i = 0; i < 50 && !quadros.length; i++) await pausa(5);
    agora = 9999;
    await olaEsperado(em, numero);
    porta.tick();
    assert.equal(logs.filter((l) => l.includes('nativo-recepcao')).length, 0);
    agora = 10000;
    porta.tick();
    const linhas = logs.filter((l) => l.startsWith('[diag] nativo-recepcao:'));
    assert.equal(linhas.length, 1);
    assert.match(linhas[0], /sessao=\d+ de=peer-a quadros=1 /);
    assert.match(linhas[0], /kbps=\d+ /);
    assert.match(linhas[0], /vencidos=0 descartados=0 nacks=0 fec=0 fec_tardio=\d+ atrasados=0 keyframes_pedidos=0/);
    // O intervalo seguinte conta do zero.
    agora = 20000;
    await olaEsperado(em, numero);
    porta.tick();
    assert.match(logs.filter((l) => l.startsWith('[diag] nativo-recepcao:'))[1], / quadros=0 /);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('RELATORIO sai a cada 200 ms depois que ha endereco de volta', async () => {
  let agora = 0;
  const { porta, numero, em } = await montar({ agora: () => agora });
  try {
    porta.tick(); // sem endereco ainda: nada sai
    em.mandar({ tipo: TIPO.OLA, payload: payloadOla() }, numero);
    await em.esperar((p) => p.tipo === TIPO.OLA);
    agora = C.INTERVALO_RELATORIO_MS;
    porta.tick();
    const r = await em.esperar((p) => p.tipo === TIPO.RELATORIO);
    assert.equal(r.campos.recebidos, 1);
  } finally {
    porta.fechar();
    em.fechar();
  }
});

test('porta ocupada: abre na seguinte da lista', async () => {
  const ocupada = dgram.createSocket('udp4');
  await new Promise((r) => ocupada.bind(0, '127.0.0.1', r));
  const numeroOcupado = ocupada.address().port;
  const porta = new PortaVideo({ agendar: () => null });
  try {
    const numero = await porta.abrir({ portas: [numeroOcupado, 0], host: '127.0.0.1' });
    assert.notEqual(numero, numeroOcupado);
  } finally {
    porta.fechar();
    ocupada.close();
  }
});
