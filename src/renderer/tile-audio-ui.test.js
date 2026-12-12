'use strict';
// Tocador do tile remoto (ensureTileAudio, ui.js) rodando de verdade sobre um AudioContext falso. O
// MediaStreamAudioSourceNode fica preso as tracks que existiam quando foi criado: o grafo tem de seguir a
// track de audio que esta no stream agora, nao so a quantidade delas (rodada 5 do Codex, 12/2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ui = fs.readFileSync(path.join(__dirname, 'ui.js'), 'utf8').replace(/\r\n/g, '\n');
function functionSource(name) {
  const start = ui.indexOf(`  function ${name}(`);
  assert.ok(start >= 0, name);
  return ui.slice(start, ui.indexOf('\n  }', start) + 4);
}

function bancada() {
  const fontes = [];
  class Contexto {
    constructor() {
      this.state = 'running';
      this.destination = {};
    }
    createMediaStreamSource(stream) {
      const fonte = { tracks: stream.getAudioTracks().slice(), desligada: false, connect: (no) => no,
        disconnect() { this.desligada = true; } };
      fontes.push(fonte);
      return fonte;
    }
    createGain() { return { gain: { value: 1 }, connect: (no) => no }; }
    resume() { return Promise.resolve(); }
  }
  const ctx = vm.createContext({ window: { AudioContext: Contexto } });
  vm.runInContext(['let playbackAudioCtx = null;', 'const tileAudio = new Map();',
    ...['getPlaybackAudioContext', 'getOrCreateAudioState', 'ensureTileAudio'].map(functionSource)].join('\n'), ctx);
  return { ctx, fontes };
}

test('a mesma combinacao de stream e tracks nao refaz o grafo', () => {
  const { ctx, fontes } = bancada();
  ctx.ensureTileAudio('5', null, { getAudioTracks: () => [] });
  assert.equal(fontes.length, 0, 'sem track de audio, nada a conectar');
  const tracks = [{ kind: 'audio', id: 'a1' }];
  const comSom = { getAudioTracks: () => tracks.slice() };
  ctx.ensureTileAudio('5', null, comSom);
  ctx.ensureTileAudio('5', null, comSom);
  assert.equal(fontes.length, 1);
});

test('track de audio trocada no mesmo stream, com a mesma contagem, refaz o grafo', () => {
  const { ctx, fontes } = bancada();
  const tracks = [{ kind: 'audio', id: 'a1' }];
  const stream = { getAudioTracks: () => tracks.slice() };
  ctx.ensureTileAudio('5', null, stream);
  tracks[0] = { kind: 'audio', id: 'a2' }; // a renegociacao trocou a track e manteve o stream
  ctx.ensureTileAudio('5', null, stream);
  assert.equal(fontes.length, 2, 'o grafo antigo seguia tocando a track que saiu: silencio com o som chegando');
  assert.equal(fontes[0].desligada, true);
  assert.deepEqual(fontes[1].tracks.map((track) => track.id), ['a2']);
});
