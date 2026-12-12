'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PcmRing, PcmInjectorProcessor, DEFAULTS } = require('./pcm-injector-worklet');

/** PCM planar com valores previsiveis: o quadro `i` vale `i` nos dois
 * canais (canal 1 com sinal trocado, pra flagrar troca de canal). */
function pcm(deQuadro, quantos, channels = 2) {
  return Array.from({ length: channels }, (_ignored, ch) => {
    const out = new Float32Array(quantos);
    for (let i = 0; i < quantos; i++) out[i] = ch === 0 ? deQuadro + i : -(deQuadro + i);
    return out;
  });
}

function saida(quadros, channels = 2) {
  return Array.from({ length: channels }, () => new Float32Array(quadros));
}

function entrelacado(deQuadro, quantos, channels = 2) {
  const out = new Float32Array(quantos * channels);
  for (let i = 0; i < quantos; i++) {
    for (let ch = 0; ch < channels; ch++) out[i * channels + ch] = ch === 0 ? deQuadro + i : -(deQuadro + i);
  }
  return out;
}

// Referencia literal do ring antes da mudanca. Ela fica so no teste para
// comparar a saida observavel, nao para ensinar a implementacao nova.
class RingAntigo {
  constructor({ channels = 2, capacityFrames = 96000, targetFrames = 5760 } = {}) {
    this.channels = channels;
    this.capacity = capacityFrames;
    this.target = Math.min(targetFrames, capacityFrames);
    this.buffers = Array.from({ length: channels }, () => new Float32Array(this.capacity));
    this.writeIdx = new Array(channels).fill(0);
    this.readIdx = new Array(channels).fill(0);
    this.available = new Array(channels).fill(0);
    this.droppedFrames = 0;
  }

  write(samples, channels) {
    if (channels !== this.channels) return 0;
    const frames = samples.length / channels;
    for (let ch = 0; ch < channels; ch++) {
      for (let i = 0; i < frames; i++) {
        this.buffers[ch][this.writeIdx[ch]] = samples[i * channels + ch];
        this.writeIdx[ch] = (this.writeIdx[ch] + 1) % this.capacity;
        if (this.available[ch] < this.capacity) this.available[ch]++;
        else this.readIdx[ch] = (this.readIdx[ch] + 1) % this.capacity;
      }
    }
    const excesso = this.available[0] - this.target;
    if (excesso > 0) {
      for (let ch = 0; ch < this.channels; ch++) {
        this.readIdx[ch] = (this.readIdx[ch] + excesso) % this.capacity;
        this.available[ch] -= excesso;
      }
      this.droppedFrames += excesso;
    }
    return frames;
  }

  read(outputs) {
    for (let ch = 0; ch < outputs.length; ch++) {
      const out = outputs[ch];
      const source = Math.min(ch, this.channels - 1);
      for (let i = 0; i < out.length; i++) {
        if (this.available[source] > 0) {
          out[i] = this.buffers[source][this.readIdx[source]];
          this.readIdx[source] = (this.readIdx[source] + 1) % this.capacity;
          this.available[source]--;
        } else out[i] = 0;
      }
    }
  }
}

test('ring em bloco preserva exatamente a saida antiga nos limites', () => {
  const novo = new PcmRing({ capacityFrames: 5, tetoFrames: 3, alvoFrames: 0 });
  const antigo = new RingAntigo({ capacityFrames: 5, targetFrames: 3 });
  const compararLeitura = (frames) => {
    const atual = saida(frames);
    const referencia = saida(frames);
    novo.read(atual);
    antigo.read(referencia);
    assert.deepEqual(Array.from(atual[0]), Array.from(referencia[0]));
    assert.deepEqual(Array.from(atual[1]), Array.from(referencia[1]));
  };
  const compararEscrita = (inicio, frames) => {
    novo.write(pcm(inicio, frames), 2);
    antigo.write(entrelacado(inicio, frames), 2);
    assert.equal(novo.droppedFrames, antigo.droppedFrames);
  };

  compararLeitura(2); // silencio
  compararEscrita(1, 2); // bloco parcial
  compararLeitura(1);
  compararEscrita(3, 4); // volta no buffer circular e passa do teto
  compararLeitura(4);
});

test('devolve as amostras na ordem em que entraram, por canal', () => {
  const ring = new PcmRing({ alvoFrames: 0 });
  ring.write(pcm(1, 4), 2);
  const out = saida(4);
  ring.read(out);
  assert.deepEqual(Array.from(out[0]), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(out[1]), [-1, -2, -3, -4]);
});

test('aceita planos e mantem a ordem no bloco parcial', () => {
  const ring = new PcmRing({ alvoFrames: 0 });
  ring.write(pcm(10, 5), 2);
  const out = saida(3);
  ring.read(out);
  assert.deepEqual(Array.from(out[0]), [10, 11, 12]);
  assert.deepEqual(Array.from(out[1]), [-10, -11, -12]);
});

test('planos atravessam a virada do buffer circular sem trocar canal', () => {
  const ring = new PcmRing({ capacityFrames: 5, tetoFrames: 5, alvoFrames: 0 });
  ring.write(pcm(1, 4), 2);
  ring.read(saida(3));
  ring.write(pcm(5, 4), 2);
  const out = saida(5);
  ring.read(out);
  assert.deepEqual(Array.from(out[0]), [4, 5, 6, 7, 8]);
  assert.deepEqual(Array.from(out[1]), [-4, -5, -6, -7, -8]);
});

test('sem dado ainda e silencio, nao excecao nem lixo', () => {
  const ring = new PcmRing();
  const out = saida(3);
  ring.read(out);
  assert.deepEqual(Array.from(out[0]), [0, 0, 0]);
});

test('consumo parcial deixa o resto pro proximo quantum', () => {
  const ring = new PcmRing({ alvoFrames: 0 });
  ring.write(pcm(1, 5), 2);
  const a = saida(2);
  ring.read(a);
  assert.deepEqual(Array.from(a[0]), [1, 2]);
  const b = saida(3);
  ring.read(b);
  assert.deepEqual(Array.from(b[0]), [3, 4, 5]);
});

test('numero de canais diferente do esperado e ignorado', () => {
  const ring = new PcmRing();
  assert.equal(ring.write(pcm(1, 4, 1), 1), 0);
  assert.equal(ring.backlogFrames(), 0);
});

// --- O defeito do log de 2026-09-19: atraso que entra e nunca sai ---
//
// WASAPI e o AudioContext sao relogios INDEPENDENTES. Qualquer soluco (IPC
// atrasado, renderer ocupado, janela oculta) deixa o produtor a frente, e o
// consumo de 128 amostras por quantum nunca alcanca de volta. Ate aqui o
// unico limite era a capacidade de 2 s -- ou seja, o estado estavel depois de
// UM soluco era o atraso MAXIMO, permanente. "O som saia atrasado."
test('backlog acima do teto e cortado, e o que sobra e o audio MAIS NOVO', () => {
  const ring = new PcmRing({ tetoFrames: 100, capacityFrames: 10000, rampaFrames: 0 });
  ring.write(pcm(1, 500), 2); // 5x o alvo

  assert.equal(ring.backlogFrames(), 100, 'cortou pro teto');
  assert.equal(ring.droppedFrames, 400);

  const out = saida(3);
  ring.read(out);
  // Descartar o mais VELHO e o que importa: manter o antigo seria manter o
  // atraso, que e exatamente o sintoma.
  assert.deepEqual(Array.from(out[0]), [401, 402, 403]);
});

test('backlog dentro do teto nunca e cortado -- sem estalo gratuito', () => {
  const ring = new PcmRing({ tetoFrames: 100, alvoFrames: 0, capacityFrames: 10000 });
  for (let i = 0; i < 9; i++) ring.write(pcm(1 + i * 10, 10), 2);
  assert.equal(ring.backlogFrames(), 90);
  assert.equal(ring.droppedFrames, 0);
  const out = saida(1);
  ring.read(out);
  assert.equal(out[0][0], 1, 'comecou do primeiro quadro, nada perdido');
});

test('deriva lenta tambem e contida -- o atraso nao cresce sem limite', () => {
  const ring = new PcmRing({ tetoFrames: 100, capacityFrames: 10000 });
  // Produtor 10% mais rapido que o consumo, por muitas rodadas.
  for (let i = 0; i < 200; i++) {
    ring.write(pcm(1, 11), 2);
    ring.read(saida(10));
  }
  assert.ok(ring.backlogFrames() <= 100, `backlog ficou em ${ring.backlogFrames()}`);
  assert.ok(ring.droppedFrames > 0, 'houve corte');
});

test('o teto padrao e bem menor que a capacidade -- folga nao e latencia', () => {
  assert.ok(DEFAULTS.tetoFrames < DEFAULTS.capacityFrames / 4);
  assert.ok(DEFAULTS.tetoFrames / 48000 <= 0.2, 'teto de playout acima de 200ms ja e audivel');
});

test('estourar a capacidade continua descartando o mais antigo, sem travar', () => {
  const ring = new PcmRing({ tetoFrames: 1000, capacityFrames: 100, rampaFrames: 0 });
  ring.write(pcm(1, 250), 2);
  assert.ok(ring.backlogFrames() <= 100);
  const out = saida(1);
  ring.read(out);
  assert.equal(out[0][0], 151, 'ficou com o fim do que entrou');
});

// --- Alvo de playout e ajuste de deriva (logs de 12/2026) ---
//
// Tres PCs cortavam ~480 quadros a cada ~71 s: ~140 ppm de diferenca entre o
// relogio da captura (WASAPI) e o do AudioContext. Com o teto como unico
// controle, o backlog morava NO teto e cada 10 ms de sobra virava um corte
// audivel. No sentido contrario (consumo mais rapido) o ring esvaziava e
// tocava zeros sem contar nada. Agora o ring mira um alvo abaixo do teto e
// corrige a deriva aos poucos: um quadro a mais ou a menos por quantum,
// interpolado, so quando o backlog sai da faixa em volta do alvo.

const anel = () => new PcmRing({ capacityFrames: 10000, tetoFrames: 1000, alvoFrames: 40, folgaFrames: 10,
  esperaMaxFrames: 16, buracoMaxFrames: 100, rampaFrames: 0 });

test('com alvo, so comeca a tocar depois de juntar o alvo', () => {
  const ring = anel();
  ring.write(pcm(1, 30), 2);
  const antes = saida(8);
  ring.read(antes);
  assert.deepEqual(Array.from(antes[0]), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(ring.backlogFrames(), 30, 'esperando nao consome');
  ring.write(pcm(31, 10), 2);
  const depois = saida(8);
  ring.read(depois);
  assert.deepEqual(Array.from(depois[0]), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(ring.underrunFrames, 0, 'a espera inicial nao e buraco');
});

test('acima da faixa, consome um quadro a mais por quantum, sem salto', () => {
  const ring = anel();
  ring.write(pcm(1, 100), 2);
  const out = saida(8);
  ring.read(out);
  // 9 quadros de entrada viram 8 de saida: comeca no 1 e termina no 9.
  assert.equal(out[0][0], 1);
  assert.equal(out[0][7], 9);
  for (let i = 1; i < 8; i++) assert.ok(out[0][i] > out[0][i - 1], 'sem volta nem degrau');
  for (let i = 0; i < 8; i++) assert.equal(out[1][i], -out[0][i], 'o canal 1 acompanha');
  assert.equal(ring.backlogFrames(), 91);
  const seguinte = saida(8);
  ring.read(seguinte);
  assert.equal(seguinte[0][0], 10, 'o quantum seguinte continua de onde parou');
  assert.equal(ring.aceleradoFrames, 2);
  assert.equal(ring.droppedFrames, 0, 'ajuste nao e corte');
});

test('abaixo da faixa, consome um quadro a menos por quantum', () => {
  const ring = anel();
  ring.write(pcm(1, 40), 2);
  ring.read(saida(8)); // 40 -> 32, dentro da faixa
  ring.read(saida(8)); // 32 -> 24, ainda copia
  const out = saida(8);
  ring.read(out); // 24 < 30: 7 de entrada viram 8 de saida
  assert.equal(out[0][0], 17);
  assert.equal(out[0][7], 23);
  for (let i = 1; i < 8; i++) assert.ok(out[0][i] > out[0][i - 1]);
  assert.equal(ring.backlogFrames(), 17);
  assert.equal(ring.esticadoFrames, 1);
  assert.equal(ring.underrunFrames, 0);
});

test('faltou audio: toca o resto, completa com silencio e so conta o buraco quando o som volta', () => {
  const ring = anel();
  ring.write(pcm(1, 40), 2);
  ring.read(saida(30)); // 40 -> 10
  const out = saida(30);
  ring.read(out);
  assert.deepEqual(Array.from(out[0].slice(0, 10)), [31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
  assert.ok(out[0].slice(10).every((v) => v === 0));
  assert.equal(ring.underruns, 0, 'buraco aberto: so conta quando o som volta');

  ring.write(pcm(41, 20), 2); // abaixo do alvo: espera, mas no maximo esperaMax (16)
  for (let i = 0; i < 2; i++) {
    const espera = saida(8);
    ring.read(espera);
    assert.ok(espera[0].every((v) => v === 0));
  }
  const volta = saida(8);
  ring.read(volta); // 16 quadros esperando: toca com o que tem, sem esperar os 40
  assert.equal(volta[0][0], 41);
  assert.equal(ring.underruns, 1);
  assert.equal(ring.underrunFrames, 36, '20 do quantum que secou + 16 de espera');
});

test('rajada curta seguida de nada nao fica presa, e o silencio da fonte nao vira falta', () => {
  const ring = anel();
  ring.write(pcm(1, 10), 2);
  const tocados = [];
  for (let i = 0; i < 4; i++) {
    const out = saida(8);
    ring.read(out);
    tocados.push(...out[0]);
  }
  assert.equal(ring.backlogFrames(), 0, 'tocou tudo');
  assert.equal(tocados.find((v) => v !== 0), 1);
  assert.ok(tocados.includes(10), 'o ultimo quadro saiu');
  for (let i = 0; i < 50; i++) ring.read(saida(8)); // a fonte calou sem mandar pacote
  assert.equal(ring.underruns, 0);
  assert.equal(ring.underrunFrames, 0);
  ring.write(pcm(11, 40), 2); // 400 quadros depois: e pausa da fonte, nao falta
  ring.read(saida(8));
  assert.equal(ring.underruns, 0);
  assert.equal(ring.pausas, 1);
});

test('rampas: entra e sai do silencio sem degrau', () => {
  const ring = new PcmRing({ capacityFrames: 10000, tetoFrames: 1000, alvoFrames: 20, folgaFrames: 100,
    esperaMaxFrames: 16, rampaFrames: 4 });
  const uns = (quantos) => [new Float32Array(quantos).fill(1), new Float32Array(quantos).fill(1)];
  const perto = (real, esperado) => real.forEach((v, i) => assert.ok(Math.abs(v - esperado[i]) < 1e-6,
    `${Array.from(real)} != ${esperado}`));
  ring.write(uns(20), 2);
  const entrada = saida(8);
  ring.read(entrada);
  perto(entrada[0], [0.2, 0.4, 0.6, 0.8, 1, 1, 1, 1]);
  perto(entrada[1], [0.2, 0.4, 0.6, 0.8, 1, 1, 1, 1]);
  ring.read(saida(8));
  const saidaDoSom = saida(8);
  ring.read(saidaDoSom); // sobravam 4: secou
  perto(saidaDoSom[0], [0.8, 0.6, 0.4, 0.2, 0, 0, 0, 0]);
  ring.write(uns(20), 2);
  const volta = saida(8);
  ring.read(volta);
  perto(volta[0], [0.2, 0.4, 0.6, 0.8, 1, 1, 1, 1]);
  assert.equal(ring.underruns, 1);
  assert.equal(ring.underrunFrames, 4);
});

test('relatorio da worklet: sem corte nem buraco nao manda nada; buraco fechado manda', () => {
  const proc = new PcmInjectorProcessor();
  const posts = [];
  proc.port.postMessage = (m) => posts.push(m);
  const quantum = () => [saida(128)];
  for (let i = 0; i < 800; i++) proc.process([], quantum());
  assert.deepEqual(posts, [], 'o relatorio 0/0 do comeco abria a janela do log e escondia o primeiro buraco');
  const som = { planes: pcm(1, DEFAULTS.alvoFrames), channels: 2, frames: DEFAULTS.alvoFrames };
  proc.port.onmessage({ data: som });
  for (let i = 0; i < 60; i++) proc.process([], quantum()); // toca e seca
  proc.port.onmessage({ data: som });
  for (let i = 0; i < 4; i++) proc.process([], quantum());
  assert.equal(posts.length, 1);
  assert.equal(posts[0].underruns, 1);
  assert.equal(posts[0].droppedFrames, 0);
});

test('deriva de relogio dos dois lados e absorvida sem corte nem buraco', () => {
  for (const escrever of [201, 199]) { // captura 0,5% mais rapida e mais lenta
    const ring = new PcmRing({ capacityFrames: 10000, tetoFrames: 1000, alvoFrames: 400, folgaFrames: 50 });
    let quadro = 1;
    ring.write(pcm(quadro, 400), 2);
    quadro += 400;
    for (let i = 0; i < 2000; i++) {
      ring.write(pcm(quadro, escrever), 2);
      quadro += escrever;
      ring.read(saida(100));
      ring.read(saida(100));
    }
    assert.equal(ring.droppedFrames, 0, `${escrever}: sem corte`);
    assert.equal(ring.underrunFrames, 0, `${escrever}: sem buraco`);
    assert.ok(Math.abs(ring.backlogFrames() - 400) <= 50 + escrever, `${escrever}: backlog ${ring.backlogFrames()}`);
  }
});

test('o alvo padrao fica abaixo do teto e deixa colchao pro jitter do IPC', () => {
  assert.ok(DEFAULTS.alvoFrames + DEFAULTS.folgaFrames < DEFAULTS.tetoFrames, 'a faixa cabe abaixo do teto');
  assert.ok((DEFAULTS.alvoFrames - DEFAULTS.folgaFrames) / 48000 >= 0.05, 'pelo menos 50 ms de colchao');
});

// Rodada 4 do Codex: os dois casos de borda que sobraram.
test('anel que acaba exatamente no fim do quantum sai com rampa, sem degrau para o silencio', () => {
  const ring = new PcmRing({ capacityFrames: 10000, tetoFrames: 1000, alvoFrames: 16, folgaFrames: 100,
    esperaMaxFrames: 16, rampaFrames: 4 });
  const metades = (quantos) => [new Float32Array(quantos).fill(0.5), new Float32Array(quantos).fill(0.5)];
  ring.write(metades(16), 2);
  ring.read(saida(8)); // entra (com rampa) e sobram 8
  const ultimo = saida(8);
  ring.read(ultimo); // consome os 8 que restavam: o anel zera junto com o quantum
  assert.ok(Math.abs(ultimo[0][7]) < 0.15, `o ultimo quadro saia em ${ultimo[0][7]} e o seguinte em 0`);
  assert.ok(Math.abs(ultimo[0][0] - 0.5) < 1e-6, 'o comeco do quantum segue intacto');
  ring.read(saida(8)); // a fonte atrasou um quantum
  ring.write(metades(16), 2);
  const volta = saida(8);
  ring.read(volta);
  assert.ok(volta[0][0] < 0.5, 'depois do silencio, entra com rampa');
  assert.equal(ring.underruns, 1, 'o buraco entre os dois conta como falta');
  assert.equal(ring.underrunFrames, 8);
});

test('relatorio da worklet: pausa longa da fonte tambem manda relatorio', () => {
  const proc = new PcmInjectorProcessor();
  const posts = [];
  proc.port.postMessage = (m) => posts.push(m);
  const quantum = () => [saida(128)];
  const som = { planes: pcm(1, DEFAULTS.alvoFrames), channels: 2, frames: DEFAULTS.alvoFrames };
  proc.port.onmessage({ data: som });
  for (let i = 0; i < 40; i++) proc.process([], quantum()); // toca e seca
  for (let i = 0; i < 400; i++) proc.process([], quantum()); // ~1 s calado: vira pausa quando voltar
  proc.port.onmessage({ data: som });
  for (let i = 0; i < 400; i++) proc.process([], quantum());
  assert.equal(posts.length, 1, 'sem a pausa na assinatura, nada saia');
  assert.equal(posts[0].pausas, 1);
  assert.equal(posts[0].underruns, 0);
});
