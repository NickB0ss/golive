'use strict';

const fs = require('node:fs');
const path = require('node:path');

// O addon de audio e o golive-media.exe (video nativo, P4.1: desde a 0.30.2 o instalador leva o exe
// e o modo nativo vem ligado). Sem um deles o pacote sairia calado sem a funcao.
const NATIVE_BUILD_FILES = [
  path.join('build', 'Release', 'golive_audio.node'),
  path.join('build', 'Release', process.platform === 'win32' ? 'golive-media.exe' : 'golive-media'),
];

function missingNativeBuilds(rootDir) {
  return NATIVE_BUILD_FILES
    .map((relativePath) => path.join(rootDir, relativePath))
    .filter((filePath) => !fs.existsSync(filePath));
}

function beforeBuild(context) {
  const missing = missingNativeBuilds(context.appDir);
  if (missing.length > 0) {
    throw new Error(
      `Build nativo ausente: ${missing.join(', ')}. Rode npm run build:native antes de executar npm run dist.`,
    );
  }
  // O electron-builder trata retorno falsy como "node_modules resolvido por
  // fora" e pula o install/rebuild dele (app-builder-lib/out/packager.js).
  return true;
}

module.exports = { beforeBuild, missingNativeBuilds };
