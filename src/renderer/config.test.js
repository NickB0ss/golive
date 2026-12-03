'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULTS,
  THEME_PRESETS,
  QUALITY_PRESETS,
  QUALITY_PRESET_ORDER,
  load,
  serialize,
  videoConstraints,
  cameraConstraints,
  degradePreset,
  audienceSteps,
  qualityForAudience,
  QUALITY_RESOLUTIONS,
  QUALITY_FPS,
  presetFor,
  presetAxes,
} = require('./config');

test('load com null devolve os defaults', () => {
  const cfg = load(null);
  const { clientId, ...resto } = cfg;
  assert.deepEqual(resto, DEFAULTS);
  assert.match(clientId, /^[0-9a-f-]{36}$/);
});

test('load com JSON invalido devolve os defaults', () => {
  const cfg = load('{ nao é json');
  const { clientId, ...resto } = cfg;
  assert.deepEqual(resto, DEFAULTS);
  assert.match(clientId, /^[0-9a-f-]{36}$/);
});

test('load sem clientId gera um novo; load com clientId existente preserva', () => {
  const fresh = load(null);
  assert.match(fresh.clientId, /^[0-9a-f-]{36}$/);

  const saved = serialize({ ...fresh, clientId: 'ja-existia' });
  assert.equal(load(saved).clientId, 'ja-existia');
});

test('soundsEnabled: default true, e preserva false quando salvo', () => {
  assert.equal(load(null).soundsEnabled, true);
  const saved = serialize({ ...DEFAULTS, soundsEnabled: false });
  assert.equal(load(saved).soundsEnabled, false);
});

test('gpuPriority: desligada por padrao (P0.3), preserva true e ignora lixo', () => {
  assert.equal(load(null).gpuPriority, false);
  assert.equal(load(serialize({ ...DEFAULTS, gpuPriority: true })).gpuPriority, true);
  assert.equal(load(JSON.stringify({ v: 1, gpuPriority: 'sim' })).gpuPriority, false);
});

test('videoNativo: ligado por padrao (0.30.2), preserva false e ignora lixo', () => {
  assert.equal(load(null).videoNativo, true);
  assert.equal(load(serialize({ ...DEFAULTS, videoNativo: false })).videoNativo, false);
  assert.equal(load(JSON.stringify({ v: 1, videoNativo: 'nao' })).videoNativo, true);
});

test('config antigo sem soundsEnabled nem clientId carrega com os defaults novos, sem quebrar', () => {
  const antigo = JSON.stringify({ v: 1, name: 'Nicolas' });
  const cfg = load(antigo);
  assert.equal(cfg.name, 'Nicolas');
  assert.equal(cfg.soundsEnabled, true);
  assert.match(cfg.clientId, /^[0-9a-f-]{36}$/);
});

test('load preenche campos ausentes de uma config antiga', () => {
  const old = JSON.stringify({ server: 'ws://26.0.0.1:9000', name: 'Nicolas', hostName: 'Nicolas' });
  const cfg = load(old);
  assert.equal(cfg.name, 'Nicolas');
  assert.equal(cfg.v, 1);
  assert.deepEqual(cfg.quality, DEFAULTS.quality);
  assert.deepEqual(cfg.camera, DEFAULTS.camera);
});

test('load ignora knownHosts de config antiga sem expor esse campo removido', () => {
  // Configs gravados pela versao B3 ainda podem existir no disco. O campo
  // removido nao pode impedir a abertura nem voltar a existir na memoria.
  const cfg = load(JSON.stringify({ name: 'Ana', knownHosts: [{ address: '100.64.0.8:9000', lastSeenAt: 1 }] }));
  assert.equal(cfg.name, 'Ana');
  assert.equal(Object.hasOwn(cfg, 'knownHosts'), false);
});

test('load preserva campos de uma config na v1 completa', () => {
  const full = serialize({
    ...DEFAULTS,
    name: 'Ana',
    quality: QUALITY_PRESETS['1080p30'],
  });
  const cfg = load(full);
  assert.equal(cfg.name, 'Ana');
  assert.equal(cfg.quality.fps, 30);
  assert.equal(cfg.quality.width, DEFAULTS.quality.width);
});

test('load migra config antigo (pre-preset) pro preset mais proximo', () => {
  const old = serialize({ ...DEFAULTS, quality: { width: 1280, height: 720, fps: 30, bitrate: 3_000_000, codec: 'video/H264' } });
  const cfg = load(old);
  assert.equal(cfg.quality.preset, '720p30');
  assert.deepEqual(cfg.quality, { ...QUALITY_PRESETS['720p30'], preset: '720p30', codec: 'video/H264' });
});

test('load com preset desconhecido cai no padrao', () => {
  const old = serialize({ ...DEFAULTS, quality: { preset: 'inexistente' } });
  const cfg = load(old);
  assert.equal(cfg.quality.preset, '1080p60');
});

test('serialize sempre grava v:1', () => {
  const json = serialize(DEFAULTS);
  assert.equal(JSON.parse(json).v, 1);
});

test('videoConstraints usa largura, altura e fps da qualidade', () => {
  const c = videoConstraints({ width: 1920, height: 1080, fps: 60 });
  assert.deepEqual(c, {
    width: { ideal: 1920, max: 1920 },
    height: { ideal: 1080, max: 1080 },
    frameRate: { ideal: 60, max: 60 },
  });
});

test('videoConstraints nunca pede mais que 1920x1080 (teto do H.264 de hardware)', () => {
  // Nenhum preset atual passa disso, mas o teto e explicito -- protege um
  // config antigo restaurado (closestPreset) ou uma captura fora do padrao.
  assert.deepEqual(videoConstraints({ width: 2560, height: 1440, fps: 30 }), {
    width: { ideal: 1920, max: 1920 },
    height: { ideal: 1080, max: 1080 },
    frameRate: { ideal: 30, max: 30 },
  });
});

test('cameraConstraints usa a config de camera', () => {
  const c = cameraConstraints({ width: 1280, height: 720, fps: 30 });
  assert.deepEqual(c, {
    width: { ideal: 1280, max: 1280 },
    height: { ideal: 720, max: 720 },
    frameRate: { ideal: 30, max: 30 },
  });
});

test('network.tree comeca ligado e config antigo migra pra true', () => {
  const fresh = load(null);
  assert.equal(fresh.network.tree, true);

  const old = serialize({ ...DEFAULTS, network: { advertise: true } }); // sem 'tree'
  const cfg = load(old);
  assert.equal(cfg.network.tree, true);
  assert.equal(cfg.network.advertise, true);
});

test('network.tree ignora false salvo por uma versao antiga (nao e mais opcional)', () => {
  const saved = serialize({ ...DEFAULTS, network: { advertise: true, tree: false } });
  const cfg = load(saved);
  assert.equal(cfg.network.tree, true);
});

test('a cadeia de degradacao leva todo preset ao piso sem ciclo', () => {
  for (const preset of QUALITY_PRESET_ORDER) {
    const seen = new Set([preset]);
    let current = preset;
    for (let i = 0; i < QUALITY_PRESET_ORDER.length + 1; i += 1) {
      const next = degradePreset(current, 1);
      if (next === current) break;
      assert.equal(seen.has(next), false, `ciclo na cadeia em ${next}`);
      seen.add(next);
      current = next;
    }
    assert.equal(current, '720p30', `${preset} nao chegou no piso`);
  }
});

test('degradePreset derruba fps antes de resolucao', () => {
  assert.equal(degradePreset('1080p60', 1), '1080p30');
  assert.equal(degradePreset('720p60', 1), '720p30');
  assert.equal(degradePreset('1080p30', 1), '720p30');
});

test('degradePreset anda varios passos e para no piso', () => {
  assert.equal(degradePreset('1080p60', 2), '720p30');
  assert.equal(degradePreset('1080p60', 99), '720p30');
  assert.equal(degradePreset('720p30', 1), '720p30');
  assert.equal(degradePreset('720p30', 99), '720p30');
});

test('degradePreset devolve a entrada com steps zero/negativo ou preset desconhecido', () => {
  assert.equal(degradePreset('1080p60', 0), '1080p60');
  assert.equal(degradePreset('1080p60', -3), '1080p60');
  assert.equal(degradePreset('inexistente', 1), 'inexistente');
  assert.equal(degradePreset(undefined, 1), undefined);
});

test('alias audienceSteps degrada so a partir de 3 encodes locais', () => {
  assert.equal(audienceSteps(0), 0);
  assert.equal(audienceSteps(1), 0);
  assert.equal(audienceSteps(2), 0);
  assert.equal(audienceSteps(3), 1);
  assert.equal(audienceSteps(4), 1);
});

test('qualityForAudience mantem 1080p60 com 2 e cai pra 1080p30 com 3', () => {
  const dois = qualityForAudience('1080p60', 2);
  assert.equal(dois.preset, '1080p60');
  assert.deepEqual(dois, { ...QUALITY_PRESETS['1080p60'], preset: '1080p60', codec: 'video/H264' });

  const tres = qualityForAudience('1080p60', 3);
  assert.equal(tres.preset, '1080p30');
  assert.deepEqual(tres, { ...QUALITY_PRESETS['1080p30'], preset: '1080p30', codec: 'video/H264' });
});

test('qualityForAudience no piso e com preset invalido nao explode', () => {
  assert.equal(qualityForAudience('720p30', 8).preset, '720p30');
  // Preset invalido cai no padrao e degrada a partir dele, em vez de
  // escapar da degradacao.
  assert.equal(qualityForAudience('inexistente', 3).preset, '1080p30');
  assert.equal(qualityForAudience(undefined, 0).preset, '1080p60');
});

// ---------- scaleFactorFor ----------
const { scaleFactorFor } = require('./config');

test('scaleFactorFor: alvo igual a captura nao escala', () => {
  assert.equal(scaleFactorFor(1920, 1920), 1);
});

test('scaleFactorFor: alvo maior que a captura nao escala (nunca aumenta)', () => {
  assert.equal(scaleFactorFor(1280, 1920), 1);
});

test('scaleFactorFor: 1920 -> 1280 fica sem escala', () => {
  // Fracao produz 853px em passos do adaptador e derruba o H.264 hardware
  // do Chromium 128; so potencias de 2 preservam dimensoes pares.
  assert.equal(scaleFactorFor(1920, 1280), 1);
});

test('scaleFactorFor: 1920 -> 720 arredonda pra baixo no degrau inteiro', () => {
  // Fracao produz 853px em passos do adaptador e derruba o H.264 hardware
  // do Chromium 128; so potencias de 2 preservam dimensoes pares.
  assert.equal(scaleFactorFor(1920, 720), 2);
});

test('scaleFactorFor: nunca passa de 4', () => {
  assert.equal(scaleFactorFor(4000, 200), 4);
});

test('scaleFactorFor: entrada invalida devolve 1, nao lanca', () => {
  for (const [c, t] of [[0, 100], [100, 0], [-1, 100], [NaN, 100], ['x', 'y']]) {
    assert.equal(scaleFactorFor(c, t), 1);
  }
});

test('scaleFactorFor: nunca devolve fator que gere largura impar', () => {
  const entradas = [1920, 1280, 2560];
  const passosDoAdaptador = [1, 2 / 3, 1 / 2, 1 / 3, 3 / 4, 3 / 8];
  for (const largura of entradas) {
    for (const passo of passosDoAdaptador) {
      const fator = scaleFactorFor(largura, Math.round(largura * passo));
      assert.equal(largura / fator % 2, 0, `${largura} x ${passo} / ${fator}`);
    }
  }
});

// ---------- qualityForRelay ----------
const { qualityForRelay } = require('./config');

test('qualityForRelay: sem filhos devolve o preset da origem', () => {
  assert.equal(qualityForRelay('1080p60', 0).preset, '1080p60');
});

test('qualityForRelay: sem banda medida, divide o bitrate do preset pelos filhos', () => {
  // 1080p60 = 12 Mbps; 2 filhos -> orcamento 6 Mbps/filho -> 1080p30 (6 Mbps)
  assert.equal(qualityForRelay('1080p60', 2).preset, '1080p30');
  // 3 filhos -> 4 Mbps/filho -> nao cabe 1080p30, desce a cadeia -> 720p30
  assert.equal(qualityForRelay('1080p60', 3).preset, '720p30');
});

test('qualityForRelay: com orcamento agregado explicito, usa 80% dele dividido pelos filhos', () => {
  // 10 Mbps medidos * 0.8 = 8 Mbps; 2 filhos -> 4 Mbps/filho -> 720p30 (2.5 Mbps cabe, 1080p30 nao)
  assert.equal(qualityForRelay('1080p60', 2, 10_000_000).preset, '720p30');
  // banda de sobra: 100 Mbps, 2 filhos -> 40 Mbps/filho -> nao passa do preset da origem
  assert.equal(qualityForRelay('1080p60', 2, 100_000_000).preset, '1080p60');
});

test('qualityForLoad usa senders locais e preserva piso e preset invalido', () => {
  const { senderLoadSteps, qualityForLoad } = require('./config');
  assert.equal(senderLoadSteps(2), 0);
  assert.equal(senderLoadSteps(3), 1);
  assert.equal(qualityForLoad('1080p60', 1).preset, '1080p60');
  assert.equal(qualityForLoad('1080p60', 3).preset, '1080p30');
  assert.equal(qualityForLoad('720p30', 10).preset, '720p30');
  assert.equal(qualityForLoad('invalid', 3).preset, '1080p30');
});

test('qualityForRelay: nunca sobe acima do preset da origem', () => {
  assert.equal(qualityForRelay('720p30', 1, 100_000_000).preset, '720p30');
});

test('qualityForRelay: banda invalida cai na regra deterministica', () => {
  for (const bad of [0, -1, NaN, Infinity, 'x', null, undefined]) {
    assert.equal(qualityForRelay('1080p60', 2, bad).preset, '1080p30');
  }
});

test('qualityForRelay: para no piso da cadeia mesmo com orcamento minusculo', () => {
  assert.equal(qualityForRelay('1080p60', 2, 1000).preset, '720p30');
});

// ---------- Eixos do seletor de qualidade ----------

test('os dois eixos cobrem exatamente QUALITY_PRESET_ORDER, sem celula morta nem preset orfao', () => {
  const combinacoes = [];
  for (const resolution of QUALITY_RESOLUTIONS) {
    for (const fps of QUALITY_FPS) combinacoes.push(presetFor(resolution, fps));
  }
  // Ordenado dos dois lados: o que importa aqui e o CONJUNTO ser igual --
  // a ordem de exibicao de cada eixo e testada logo abaixo.
  assert.deepEqual([...combinacoes].sort(), [...QUALITY_PRESET_ORDER].sort());
  assert.equal(new Set(combinacoes).size, QUALITY_PRESET_ORDER.length);
});

test('os eixos vao do mais barato pro mais caro, que e a ordem que o controle mostra', () => {
  assert.deepEqual(QUALITY_RESOLUTIONS, ['720p', '1080p']);
  assert.deepEqual(QUALITY_FPS, [30, 60]);
  for (const fps of QUALITY_FPS) {
    for (let i = 1; i < QUALITY_RESOLUTIONS.length; i += 1) {
      const antes = QUALITY_PRESETS[presetFor(QUALITY_RESOLUTIONS[i - 1], fps)].bitrate;
      const depois = QUALITY_PRESETS[presetFor(QUALITY_RESOLUTIONS[i], fps)].bitrate;
      assert.ok(depois >= antes, `${QUALITY_RESOLUTIONS[i]}@${fps} custa menos que ${QUALITY_RESOLUTIONS[i - 1]}@${fps}`);
    }
  }
  // E dentro de uma mesma resolucao, 60 fps sempre custa mais que 30.
  for (const resolution of QUALITY_RESOLUTIONS) {
    const trinta = QUALITY_PRESETS[presetFor(resolution, 30)].bitrate;
    const sessenta = QUALITY_PRESETS[presetFor(resolution, 60)].bitrate;
    assert.ok(sessenta > trinta, `${resolution}@60 nao custa mais que ${resolution}@30`);
  }
});

test('presetAxes e presetFor sao ida e volta pra todo preset', () => {
  for (const preset of QUALITY_PRESET_ORDER) {
    const { resolution, fps } = presetAxes(preset);
    assert.equal(presetFor(resolution, fps), preset);
    assert.ok(QUALITY_RESOLUTIONS.includes(resolution), `${resolution} fora do eixo de resolucao`);
    assert.ok(QUALITY_FPS.includes(fps), `${fps} fora do eixo de fps`);
  }
});

test('presetAxes le a altura da tabela, entao o rotulo nunca diverge do que e codificado', () => {
  assert.deepEqual(presetAxes('1080p30'), { resolution: '1080p', fps: 30 });
  assert.equal(presetAxes('1080p60').resolution, `${QUALITY_PRESETS['1080p60'].height}p`);
});

test('eixo desconhecido cai no padrao em vez de lancar', () => {
  assert.equal(presetFor('2160p', 60), '1080p60');
  assert.equal(presetFor('1080p', 144), '1080p60');
  assert.equal(presetFor(undefined, undefined), '1080p60');
  assert.deepEqual(presetAxes('inexistente'), { resolution: '1080p', fps: 60 });
  assert.deepEqual(presetAxes(undefined), { resolution: '1080p', fps: 60 });
});

// ---------- cfg.theme (spec 2026-09-03, secao 5) ----------

test('theme: signal legado sem acento segue as duas migracoes ate o Sinal', () => {
  // Era o padrao implicito de antes da marca: passa pela marca e, como a
  // marca tambem deixou de ser o padrao, chega ao Sinal.
  const legado = JSON.stringify({ v: 1, theme: { preset: 'signal' } });
  assert.deepEqual(load(legado).theme, { preset: 'sinal' });
});

test('theme: signal legado com so a flag antiga fica no signal', () => {
  const escolhido = JSON.stringify({ v: 1, themeMigration: true, theme: { preset: 'signal' } });
  assert.deepEqual(load(escolhido).theme, { preset: 'signal' });
});

test('theme: signal legado com acento proprio nao migra', () => {
  // A configuracao gravada depois da migracao e uma escolha explicita e nao
  // pode voltar sozinha para outro preset numa abertura futura.
  const escolhido = JSON.stringify({ v: 1, theme: { preset: 'signal', act: '#4F46E5' } });
  assert.deepEqual(load(escolhido).theme, { preset: 'signal', act: '#4F46E5' });
});

test('theme: signal escolhido depois da migracao sobrevive a reabertura (pelo marcador, nao pelo acento)', () => {
  const migrado = load(JSON.stringify({ v: 1, theme: { preset: 'signal' } }));
  assert.equal(migrado.themeMigration, true);
  // A pessoa volta pro "Superficie e sinal" puro, sem acento proprio -- o
  // mesmo formato que a migracao reconhece como padrao implicito antigo.
  const reaberto = load(serialize({ ...migrado, theme: { preset: 'signal' } }));
  assert.deepEqual(reaberto.theme, { preset: 'signal' });
  assert.deepEqual(load(serialize(reaberto)).theme, { preset: 'signal' });
});

test('theme: default e o preset "sinal", config antigo sem theme cai nele', () => {
  assert.deepEqual(DEFAULTS.theme, { preset: 'sinal' });
  assert.deepEqual(load(null).theme, { preset: 'sinal' });

  const antigo = JSON.stringify({ v: 1, name: 'Nicolas' }); // de antes do theme existir
  assert.deepEqual(load(antigo).theme, { preset: 'sinal' });
});

test('theme: config sem tema abre no Sinal', () => {
  assert.deepEqual(load(JSON.stringify({ v: 1, name: 'Nicolas' })).theme, { preset: 'sinal' });
});

test('theme: marca sem acao migra uma vez para Sinal', () => {
  const cfg = load(JSON.stringify({ v: 1, theme: { preset: 'marca' } }));
  assert.deepEqual(cfg.theme, { preset: 'sinal' });
  assert.equal(cfg.themeMigrationSinal, true);
});

test('theme: marca com acao personalizada continua marca', () => {
  const cfg = load(JSON.stringify({ v: 1, theme: { preset: 'marca', act: '#5B4BE8' } }));
  assert.deepEqual(cfg.theme, { preset: 'marca', act: '#5B4BE8' });
});

test('theme: marcador da migracao Sinal preserva marca puro', () => {
  const cfg = load(JSON.stringify({
    v: 1,
    theme: { preset: 'marca' },
    themeMigrationSinal: true,
  }));
  assert.deepEqual(cfg.theme, { preset: 'marca' });
});

test('theme: Sinal abre a lista de predefinicoes e marca continua nela', () => {
  assert.equal(THEME_PRESETS[0], 'sinal');
  assert.ok(THEME_PRESETS.includes('sinal-claro'));
  assert.ok(THEME_PRESETS.includes('marca'));
});

test('theme: Estudio migra para Sinal uma vez, sem perder acento proprio', () => {
  const migrado = load(JSON.stringify({ v: 1, theme: { preset: 'estudio' } }));
  assert.deepEqual(migrado.theme, { preset: 'sinal' });
  assert.equal(migrado.themeMigrationSinal, true);

  const escolhido = load(JSON.stringify({
    v: 1,
    theme: { preset: 'estudio', act: '#5B4BE8' },
  }));
  assert.deepEqual(escolhido.theme, { preset: 'sinal', act: '#5B4BE8' });
});

test('theme: round-trip preserva um preset conhecido', () => {
  const saved = serialize({ ...DEFAULTS, theme: { preset: 'midnight' } });
  assert.deepEqual(load(saved).theme, { preset: 'midnight' });
});

test('theme: round-trip preserva um custom valido', () => {
  const custom = { preset: 'custom', base: { temp: 0.3, level: 0.8 }, act: '#4F8EF7' };
  const saved = serialize({ ...DEFAULTS, theme: custom });
  assert.deepEqual(load(saved).theme, custom);
});

test('theme: preset desconhecido cai no padrao', () => {
  const saved = serialize({ ...DEFAULTS, theme: { preset: 'roxo-brilhante' } });
  assert.deepEqual(load(saved).theme, DEFAULTS.theme);
});

test('theme: custom sem act cai no padrao', () => {
  const saved = serialize({ ...DEFAULTS, theme: { preset: 'custom', base: { temp: 0.5, level: 0.5 } } });
  assert.deepEqual(load(saved).theme, DEFAULTS.theme);
});

test('theme: round-trip preserva um preset com acento proprio', () => {
  // Forma nova, produzida pela aba Aparencia depois que os sliders de
  // temperatura e claridade sairam: predefinicao + cor de acao.
  const saved = serialize({ ...DEFAULTS, theme: { preset: 'forest', act: '#B4275E' } });
  assert.deepEqual(load(saved).theme, { preset: 'forest', act: '#B4275E' });
});

test('theme: act torto derruba SO o acento, a predefinicao sobrevive', () => {
  for (const act of ['azul', '#fff', '#gggggg', 123, null]) {
    const saved = serialize({ ...DEFAULTS, theme: { preset: 'amber', act } });
    assert.deepEqual(load(saved).theme, { preset: 'amber' }, `act=${JSON.stringify(act)} nao devia levar o preset junto`);
  }
});

test('theme: preset desconhecido com act valido ainda cai no padrao', () => {
  const saved = serialize({ ...DEFAULTS, theme: { preset: 'roxo-brilhante', act: '#B4275E' } });
  assert.deepEqual(load(saved).theme, DEFAULTS.theme);
});

test('theme: custom com act em formato invalido cai no padrao', () => {
  for (const act of ['azul', '#fff', '#gggggg', 123, null]) {
    const saved = serialize({ ...DEFAULTS, theme: { preset: 'custom', base: { temp: 0.5, level: 0.5 }, act } });
    assert.deepEqual(load(saved).theme, DEFAULTS.theme, `act=${JSON.stringify(act)} deveria cair no padrao`);
  }
});

test('theme: custom com base fora de 0-1 ou faltando cai no padrao', () => {
  const base_invalidos = [
    { temp: 1.5, level: 0.5 },
    { temp: -0.1, level: 0.5 },
    { temp: 0.5, level: 'claro' },
    { temp: 0.5 },
    null,
    'string',
  ];
  for (const base of base_invalidos) {
    const saved = serialize({ ...DEFAULTS, theme: { preset: 'custom', base, act: '#4F46E5' } });
    assert.deepEqual(load(saved).theme, DEFAULTS.theme, `base=${JSON.stringify(base)} deveria cair no padrao`);
  }
});

test('themes ausente ou torto vira lista vazia', () => {
  assert.deepEqual(load('{}').themes, []);
  assert.deepEqual(load('{"themes":"nao e lista"}').themes, []);
  assert.deepEqual(load('{"themes":{}}').themes, []);
});

test('themes descarta entrada torta SEM derrubar as boas', () => {
  const raw = JSON.stringify({
    themes: [
      { id: 'a', name: 'Bom', base: { temp: 0.2, level: 0.7 }, act: '#5B4BE8' },
      { id: 'b', name: 'Sem base', act: '#5B4BE8' },
      { id: 'c', name: 'Hex torto', base: { temp: 0.2, level: 0.7 }, act: 'azul' },
      { id: 'd', name: 'Fora de faixa', base: { temp: 5, level: 0.7 }, act: '#5B4BE8' },
      { id: 'e', name: 'Outro bom', base: { temp: 0.9, level: 0.1 }, act: '#FFFFFF' },
    ],
  });
  // Uma entrada corrompida nao pode custar a lista inteira -- e o tema que
  // a pessoa montou a mao que estaria sendo jogado fora.
  assert.deepEqual(load(raw).themes.map((t) => t.id), ['a', 'e']);
});

test('themes descarta IDs repetidos e preserva o primeiro tema valido', () => {
  const raw = JSON.stringify({
    themes: [
      { id: 'repetido', name: 'Primeiro', base: { temp: 0.2, level: 0.7 }, act: '#5B4BE8' },
      { id: 'repetido', name: 'Segundo', base: { temp: 0.9, level: 0.1 }, act: '#FFFFFF' },
      { id: 'outro', name: 'Outro', base: { temp: 0.4, level: 0.5 }, act: '#123456' },
    ],
  });

  assert.deepEqual(load(raw).themes.map((theme) => theme.name), ['Primeiro', 'Outro']);
});

test('themes corta no teto de 12', () => {
  const muitos = Array.from({ length: 20 }, (_, i) => ({
    id: `t${i}`, name: `Tema ${i}`, base: { temp: 0.5, level: 0.5 }, act: '#5B4BE8',
  }));
  assert.equal(load(JSON.stringify({ themes: muitos })).themes.length, 12);
});

test('nome de tema fora de 1-24 caracteres e rejeitado', () => {
  const nomes = ['', '   ', 'x'.repeat(25)];
  for (const name of nomes) {
    const raw = JSON.stringify({ themes: [{ id: 'a', name, base: { temp: 0.2, level: 0.7 }, act: '#5B4BE8' }] });
    assert.deepEqual(load(raw).themes, [], `nome ${JSON.stringify(name)} deveria cair`);
  }
});

test('nome de tema conta emojis como pontos de codigo', () => {
  const base = { temp: 0.2, level: 0.7 };
  const act = '#5B4BE8';
  const raw = JSON.stringify({ themes: [
    { id: '13-emojis', name: '😀'.repeat(13), base, act },
    { id: '25-emojis', name: '😀'.repeat(25), base, act },
  ] });

  assert.deepEqual(load(raw).themes.map((theme) => theme.id), ['13-emojis']);
});

test('nome de tema e aparado ao carregar', () => {
  const raw = JSON.stringify({ themes: [{ id: 'a', name: '  Meu tema  ', base: { temp: 0.2, level: 0.7 }, act: '#5B4BE8' }] });
  assert.equal(load(raw).themes[0].name, 'Meu tema');
});

test('theme: valor solto (nao objeto) cai no padrao', () => {
  for (const theme of [null, 'signal', 42, undefined]) {
    const saved = serialize({ ...DEFAULTS, theme });
    assert.deepEqual(load(saved).theme, DEFAULTS.theme);
  }
});

// ---------- Anotacao e emoji (spec de 2026-09-04) ----------

test('annotations.allow nasce desmarcado e so `true` liga', () => {
  assert.equal(load(null).annotations.allow, false);
  assert.equal(load(JSON.stringify({ annotations: { allow: true } })).annotations.allow, true);
  // Qualquer outra coisa e falso -- inclusive o truthy que nao e boolean.
  assert.equal(load(JSON.stringify({ annotations: { allow: 'sim' } })).annotations.allow, false);
  assert.equal(load(JSON.stringify({ annotations: 'sim' })).annotations.allow, false);
  assert.equal(load(JSON.stringify({ annotations: null })).annotations.allow, false);
});

test('reactions.allow nasce ligado e so `false` desliga', () => {
  assert.equal(load(null).reactions.allow, true);
  assert.equal(load(JSON.stringify({ reactions: { allow: false } })).reactions.allow, false);
  assert.equal(load(JSON.stringify({ reactions: { allow: 'nao' } })).reactions.allow, true);
  assert.equal(load(JSON.stringify({ reactions: 'nao' })).reactions.allow, true);
  assert.equal(load(JSON.stringify({ reactions: null })).reactions.allow, true);
});

test('emojiRecents sobrevive ao round-trip e limpa lixo do config', () => {
  assert.deepEqual(load(null).emojiRecents, []);
  const cfg = load(JSON.stringify({ emojiRecents: ['🍕', '🍕', 42, '', null, '🎉'] }));
  assert.deepEqual(cfg.emojiRecents, ['🍕', '🎉']);
  assert.deepEqual(load(serialize(cfg)).emojiRecents, ['🍕', '🎉']);
  assert.deepEqual(load(JSON.stringify({ emojiRecents: 'nao e lista' })).emojiRecents, []);
});

test('emojiRecents para no teto de 24', () => {
  const muitos = Array.from({ length: 50 }, (_, i) => `e${i}`);
  assert.equal(load(JSON.stringify({ emojiRecents: muitos })).emojiRecents.length, 24);
});

test('config antigo (sem annotations nem emojiRecents) abre nos padroes', () => {
  const antigo = JSON.stringify({ v: 1, name: 'Ana', quality: { preset: '1080p60' } });
  const cfg = load(antigo);
  assert.equal(cfg.annotations.allow, false);
  assert.deepEqual(cfg.emojiRecents, []);
});

test('network.roomMesa comeca ligado e config antigo (sem o campo) fica com a Mesa', () => {
  assert.equal(load(null).network.roomMesa, true);
  const antigo = serialize({ ...DEFAULTS, network: { advertise: false } });
  const cfg = load(antigo);
  assert.equal(cfg.network.roomMesa, true);
  assert.equal(cfg.network.advertise, false);
});

test('network.roomMesa guarda a ultima escolha do dialogo de criar sala', () => {
  const saved = serialize({ ...DEFAULTS, network: { advertise: true, roomMesa: false } });
  assert.equal(load(saved).network.roomMesa, false);
});
