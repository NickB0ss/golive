// Recebe chunks de PCM float32 entrelacado via postMessage (ver
// pcmInjector() em app.js) e devolve como audio "de verdade" pro grafo do
// Web Audio, através de um buffer circular por canal -- e a unica forma de
// levar audio que nao veio de um <video>/<audio>/getUserMedia (nesse caso,
// capturado nativamente fora do Chromium) pra dentro de um MediaStreamTrack
// que o WebRTC aceita.
//
// O ALVO DE PLAYOUT, e por que ele existe (log de 2026-09-19, "o som saia
// atrasado"): a captura nativa (WASAPI) e o AudioContext sao relogios
// INDEPENDENTES. Eles nunca batem exatamente, e o consumo aqui e rigido --
// 128 amostras por quantum, sempre. Entao qualquer soluco (IPC atrasado,
// renderer ocupado, janela oculta) deixa o produtor a frente e o atraso
// resultante NAO volta sozinho: nada neste laco pula pra frente.
//
// Ate 2026-09-19 o unico limite era a capacidade de 2 s. Isso lia como folga
// generosa e era o contrario: numa fila produtor/consumidor a folga E
// latencia, e o estado estavel depois de um unico soluco era o atraso
// maximo, permanente, ate a transmissao acabar.
//
// Agora o backlog tem um TETO. Passou do teto, descarta-se o mais VELHO e
// segue do mais novo -- troca um estalo de uma vez por um atraso que nao
// cresce. Manter o audio antigo seria manter exatamente o sintoma.
//
// E tem um ALVO abaixo do teto (logs de 12/2026). Com o teto como unico
// controle, o backlog morava NO teto sempre que a captura era o relogio mais
// rapido (~140 ppm em tres PCs: um corte de 10 ms a cada ~71 s), e secava
// quando era o mais lento, tocando zeros sem contar nada. Agora o ring so
// comeca a tocar com o alvo juntado (de novo depois de um buraco) e corrige
// a deriva devagar: com o backlog fora da faixa em volta do alvo, o quantum
// consome um quadro a mais ou a menos, interpolado. Sao 0,8% de velocidade
// por 2,7 ms, inaudivel, e so quando a deriva pede.
//
// Depois de um buraco o alvo e esperado por no maximo esperaMax: esperar o
// alvo inteiro transformava um buraco de um quantum numa pausa de ~80 ms, e
// uma rajada curta seguida de nada ficava presa no ring (revisao do Codex,
// 12/2026). O buraco so e contado quando o som volta, e so ate buracoMax:
// mais que isso e a fonte calada (o loopback por processo pode nao mandar
// pacote nenhum com o programa em silencio), nao falta de audio.
const DEFAULTS = {
  channels: 2,
  // 2s por canal a 48kHz. Teto duro do buffer circular.
  capacityFrames: 48000 * 2,
  // ~120 ms. Acima disso o mais velho e descartado. Fica abaixo do que se
  // percebe como labial fora de sincronia.
  tetoFrames: Math.round(48000 * 0.12),
  // ~80 ms de alvo e +-10 ms de faixa sem ajuste: 70 ms de colchao pra jitter
  // do IPC main->renderer, e 30 ms entre a faixa e o teto.
  alvoFrames: Math.round(48000 * 0.08),
  folgaFrames: Math.round(48000 * 0.01),
  // Espera maxima pelo alvo com audio no ring (~40 ms).
  esperaMaxFrames: Math.round(48000 * 0.04),
  // Buraco maior que ~1 s e pausa da fonte, nao falta.
  buracoMaxFrames: 48000,
  // ~0,7 ms de rampa nas bordas do silencio: sem degrau (estalo) ao secar e ao voltar.
  rampaFrames: 32,
};

/** Buffer circular por canal com alvo de playout e teto de atraso. Puro: sem
 * AudioWorklet, sem postMessage, pra regra ficar coberta em teste. */
class PcmRing {
  constructor(opts = {}) {
    this.channels = opts.channels ?? DEFAULTS.channels;
    this.capacity = opts.capacityFrames ?? DEFAULTS.capacityFrames;
    this.teto = Math.min(opts.tetoFrames ?? DEFAULTS.tetoFrames, this.capacity);
    // Alvo 0 desliga o alvo: toca desde o primeiro quadro, nunca ajusta, nao
    // espera e nao faz rampa (o ring de antes de 12/2026, que os testes de
    // mecanica usam).
    this.alvo = Math.min(opts.alvoFrames ?? DEFAULTS.alvoFrames, this.teto);
    this.folga = opts.folgaFrames ?? DEFAULTS.folgaFrames;
    this.esperaMax = opts.esperaMaxFrames ?? DEFAULTS.esperaMaxFrames;
    this.buracoMax = opts.buracoMaxFrames ?? DEFAULTS.buracoMaxFrames;
    this.rampa = this.alvo > 0 ? (opts.rampaFrames ?? DEFAULTS.rampaFrames) : 0;
    this.buffers = Array.from({ length: this.channels }, () => new Float32Array(this.capacity));
    this.writeIdx = new Array(this.channels).fill(0);
    this.readIdx = new Array(this.channels).fill(0);
    this.available = new Array(this.channels).fill(0);
    this.tocando = this.alvo === 0;
    this.jaTocou = false; // ja saiu audio: daqui em diante, secar abre buraco
    this.relogio = 0; // quadros ja tocados, silencio incluso: o relogio dos buracos
    this.esperando = 0; // silencio tocado com audio no ring esperando o alvo
    this.secoEm = null; // relogio do primeiro quadro de silencio do buraco aberto
    this.entrar = true; // o proximo audio vem depois de silencio: rampa de entrada
    this.droppedFrames = 0; // cortados pelo teto
    this.underruns = 0; // buracos: o ring secou tocando e o audio voltou em ate buracoMax
    this.underrunFrames = 0; // silencio tocado por eles
    this.pausas = 0; // secou e a fonte calou por mais que buracoMax
    this.aceleradoFrames = 0; // quadros a mais consumidos contra a deriva
    this.esticadoFrames = 0; // quadros a menos
  }

  /** Quadros esperando pra tocar. E o atraso do playout em quadros. */
  backlogFrames() {
    return this.available[0] || 0;
  }

  /** Escreve PCM planar. O renderer desintercala antes de transferir: aqui
   * set copia blocos contiguos, sem laco por amostra na thread de audio. */
  write(planes, channels, frames = planes?.[0]?.length ?? 0) {
    if (channels !== this.channels || !Array.isArray(planes) || planes.length !== channels) return 0;
    // Todos os planos antes de escrever qualquer um: um plano ruim no meio
    // deixaria os canais com backlogs diferentes.
    for (const source of planes) {
      if (!(source instanceof Float32Array) || source.length < frames) return 0;
    }
    for (let ch = 0; ch < channels; ch++) {
      const buf = this.buffers[ch];
      const source = planes[ch];
      const keptFrames = Math.min(frames, this.capacity);
      const sourceStart = frames - keptFrames;
      const writeStart = (this.writeIdx[ch] + frames - keptFrames) % this.capacity;
      const first = Math.min(keptFrames, this.capacity - writeStart);
      buf.set(source.subarray(sourceStart, sourceStart + first), writeStart);
      if (first < keptFrames) buf.set(source.subarray(sourceStart + first, sourceStart + keptFrames), 0);

      const overflow = Math.max(0, this.available[ch] + frames - this.capacity);
      this.readIdx[ch] = (this.readIdx[ch] + overflow) % this.capacity;
      this.writeIdx[ch] = (this.writeIdx[ch] + frames) % this.capacity;
      this.available[ch] = Math.min(this.capacity, this.available[ch] + frames);
    }
    this.#trim();
    return frames;
  }

  /** Corta o excesso acima do teto, pulando o audio mais VELHO. */
  #trim() {
    const excesso = this.available[0] - this.teto;
    if (excesso <= 0) return;
    this.#avancar(excesso);
    this.droppedFrames += excesso;
  }

  #avancar(frames) {
    for (let ch = 0; ch < this.channels; ch++) {
      this.readIdx[ch] = (this.readIdx[ch] + frames) % this.capacity;
      this.available[ch] -= frames;
    }
  }

  /** Preenche cada canal de `outputs` (Float32Array). Sem dado, silencio --
   * nunca trava nem repete quadro velho. */
  read(outputs) {
    const n = outputs[0]?.length ?? 0;
    if (!n) return;
    const inicio = this.relogio;
    this.relogio += n;
    const backlog = this.backlogFrames();
    if (!this.tocando) {
      // Com audio no ring, toca ao juntar o alvo ou depois de esperaMax.
      if (backlog === 0 || (backlog < this.alvo && this.esperando < this.esperaMax)) {
        if (backlog > 0) this.esperando += n;
        for (const out of outputs) out.fill(0);
        return;
      }
      this.tocando = true;
      this.esperando = 0;
    }
    if (this.secoEm !== null && backlog > 0) this.#fecharBuraco(inicio);
    let consumir = n;
    if (this.alvo > 0 && n > 2) {
      if (backlog > this.alvo + this.folga) consumir = n + 1;
      else if (backlog < this.alvo - this.folga) consumir = n - 1;
    }
    if (backlog < consumir) {
      // Secou: toca o resto, com rampa de saida, e completa com silencio. Com
      // alvo, espera o alvo de novo (no maximo esperaMax) antes de voltar.
      this.#copiar(outputs, backlog);
      this.#rampas(outputs, backlog, true);
      if (this.secoEm === null && (this.jaTocou || backlog > 0)) this.secoEm = inicio + backlog;
      if (backlog > 0) this.jaTocou = true;
      if (this.alvo > 0) this.tocando = false;
      this.entrar = true;
      return;
    }
    this.jaTocou = true;
    // Acabou junto com o quantum: a rampa de saida vai neste, senao o seguinte comecava no silencio com
    // degrau (rodada 4 do Codex). O buraco, se houver, conta a partir do fim deste quantum.
    const esgotou = this.alvo > 0 && backlog === consumir;
    if (consumir === n) this.#copiar(outputs, n);
    else {
      this.#reamostrar(outputs, n, consumir);
      if (consumir > n) this.aceleradoFrames += 1;
      else this.esticadoFrames += 1;
    }
    this.#rampas(outputs, n, esgotou);
    if (esgotou) {
      this.secoEm = inicio + n;
      this.tocando = false;
      this.entrar = true;
    }
  }

  /** O som voltou: o buraco aberto vira falta (ate buracoMax) ou pausa da fonte. */
  #fecharBuraco(inicio) {
    const buraco = inicio - this.secoEm;
    this.secoEm = null;
    if (buraco > this.buracoMax) this.pausas += 1;
    else if (buraco > 0) {
      this.underruns += 1;
      this.underrunFrames += buraco;
    }
  }

  /** Rampa de entrada no primeiro audio depois de silencio e, ao secar, de
   * saida nos ultimos quadros tocados. */
  #rampas(outputs, quantos, secando) {
    if (!this.rampa || !quantos) return;
    const r = Math.min(this.rampa, quantos);
    for (const out of outputs) {
      if (this.entrar) for (let i = 0; i < r; i++) out[i] *= (i + 1) / (this.rampa + 1);
      if (secando) for (let j = 0; j < r; j++) out[quantos - r + j] *= (r - j) / (r + 1);
    }
    this.entrar = false;
  }

  /** Copia `quantos` quadros pra cada saida, completa com silencio e avanca. */
  #copiar(outputs, quantos) {
    for (let ch = 0; ch < outputs.length; ch++) {
      const out = outputs[ch];
      const src = ch < this.channels ? ch : this.channels - 1;
      const buf = this.buffers[src];
      const inicio = this.readIdx[src];
      const first = Math.min(quantos, this.capacity - inicio);
      out.set(buf.subarray(inicio, inicio + first));
      if (first < quantos) out.set(buf.subarray(0, quantos - first), first);
      if (quantos < out.length) out.fill(0, quantos);
    }
    this.#avancar(quantos);
  }

  /** Toca `n` quadros a partir de `m` do ring (m = n +- 1) por interpolacao
   * linear. O primeiro e o ultimo saem exatos, entao o quantum seguinte
   * emenda sem degrau. */
  #reamostrar(outputs, n, m) {
    for (let ch = 0; ch < outputs.length; ch++) {
      const out = outputs[ch];
      const src = ch < this.channels ? ch : this.channels - 1;
      const buf = this.buffers[src];
      const inicio = this.readIdx[src];
      for (let i = 0; i < n; i++) {
        const pos = (i * (m - 1)) / (n - 1);
        const k = Math.floor(pos);
        const frac = pos - k;
        const a = buf[(inicio + k) % this.capacity];
        out[i] = frac === 0 ? a : a + frac * (buf[(inicio + k + 1) % this.capacity] - a);
      }
    }
    this.#avancar(m);
  }
}

// ~1 s de quanta de 128 quadros a 48 kHz: o maximo de relatorios por segundo.
const RELATORIO_QUANTA = 375;

// O AudioWorklet nao tem require/import, entao o ring mora neste mesmo
// arquivo. A base condicional deixa o modulo carregar no Node pro teste sem
// mudar nada de como o Chromium o executa.
// No Node (teste) a porta e um duble.
const Base = typeof AudioWorkletProcessor === 'function' ? AudioWorkletProcessor
  : class { constructor() { this.port = { postMessage() {}, onmessage: null }; } };

class PcmInjectorProcessor extends Base {
  constructor() {
    super();
    this.ring = new PcmRing();
    // Sem evento nao ha relatorio: um 0/0 no comeco abria a janela de 10 s do
    // log no renderer e escondia o primeiro buraco de verdade.
    this.relatado = '0/0/0';
    this.quantaDesdeRelatorio = RELATORIO_QUANTA;
    this.port.onmessage = (event) => {
      const { planes, channels, frames } = event.data;
      this.ring.write(planes, channels, frames);
    };
  }

  process(_inputs, outputs) {
    this.ring.read(outputs[0]);
    // Corte e buraco sao os numeros que faltaram pra diagnosticar o som a
    // partir do log. O ajuste de deriva e rotina e vai junto so como contexto.
    this.quantaDesdeRelatorio += 1;
    if (this.quantaDesdeRelatorio >= RELATORIO_QUANTA) {
      const r = this.ring;
      // A pausa entra: sem ela, a fonte que calou e voltou nao aparecia no log (rodada 4 do Codex).
      const assinatura = `${r.droppedFrames}/${r.underrunFrames}/${r.pausas}`;
      if (assinatura !== this.relatado) {
        this.relatado = assinatura;
        this.quantaDesdeRelatorio = 0;
        this.port.postMessage({
          backlogFrames: r.backlogFrames(),
          droppedFrames: r.droppedFrames,
          underruns: r.underruns,
          underrunFrames: r.underrunFrames,
          aceleradoFrames: r.aceleradoFrames,
          esticadoFrames: r.esticadoFrames,
          pausas: r.pausas,
        });
      }
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') registerProcessor('pcm-injector', PcmInjectorProcessor);
if (typeof module !== 'undefined') module.exports = { PcmRing, PcmInjectorProcessor, DEFAULTS };
