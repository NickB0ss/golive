'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { beforeBuild, missingNativeBuilds } = require('./check-native-build');

const ADDON = path.join('build', 'Release', 'golive_audio.node');
const EXE = path.join('build', 'Release', process.platform === 'win32' ? 'golive-media.exe' : 'golive-media');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'golive-native-build-'));
}

function criar(rootDir, relativePath) {
  fs.mkdirSync(path.join(rootDir, path.dirname(relativePath)), { recursive: true });
  fs.writeFileSync(path.join(rootDir, relativePath), '');
}

test('lista o addon e o golive-media ausentes', () => {
  const rootDir = tmpDir();

  assert.deepEqual(missingNativeBuilds(rootDir), [path.join(rootDir, ADDON), path.join(rootDir, EXE)]);
});

test('nao lista nada quando os dois existem', () => {
  const rootDir = tmpDir();
  criar(rootDir, ADDON);
  criar(rootDir, EXE);

  assert.deepEqual(missingNativeBuilds(rootDir), []);
});

test('beforeBuild falha sem o addon ou sem o golive-media e devolve true com os dois', () => {
  const rootDir = tmpDir();
  assert.throws(() => beforeBuild({ appDir: rootDir }), /npm run build:native/);

  criar(rootDir, ADDON);
  assert.throws(() => beforeBuild({ appDir: rootDir }), /golive-media/);

  criar(rootDir, EXE);
  // true mantem o install/rebuild do electron-builder (falsy o desliga).
  assert.equal(beforeBuild({ appDir: rootDir }), true);
});
