/*
 * Log da sala: um arquivo com as linhas de log de TODO MUNDO da sala.
 *
 * POR QUE EXISTE: em 05/12/2026 a sala caiu 18 vezes e so havia o log de
 * quem entrou; o de quem hospedava (onde roda o servidor) ficou no outro PC
 * e nao deu para ver os dois lados da mesma queda. Agora, enquanto ha sala,
 * cada GoLive manda as proprias linhas pela sinalizacao e cada um grava as
 * de todos em logs/sala/sala-<hora>.log, cada linha com quem a escreveu.
 *
 * Este modulo e a parte do processo principal:
 *  - `registrar` recebe cada linha do log deste PC (src/main/logger.js),
 *    escreve no arquivo da sala e guarda numa fila para o renderer mandar;
 *  - `pegar` entrega um lote da fila (o renderer manda como {type:'log'});
 *  - `gravarDeOutro` escreve o lote que chegou de outro membro.
 *
 * Numa queda a fila segura as linhas (e as do diagnostico da queda) ate a
 * conexao voltar. O renderer reenvia o que mandou pouco antes de cair --
 * mandado num socket que ja estava mudo, aquilo se perdeu --, entao cada
 * lote leva a sessao (um id por execucao do app) e o numero da primeira
 * linha, e quem recebe descarta o que ja gravou.
 *
 * O despejo do chrome://gpu no inicio fica de fora: sao ~200 linhas que so
 * interessam no log de cada um.
 */

'use strict';

// Todo texto daqui e linha de log (pt-BR, spec 2.4), nunca texto de tela.
// i18n: dados

const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');

const MAX_FILA = 3000;
const MAX_ARQUIVOS = 8;
const MAX_LINHA = 2000;
const MAX_NOME = 40;
const LOTE_BYTES = 48 * 1024;
const LOTE_LINHAS = 250;

function limparLinha(texto, max = MAX_LINHA) {
  if (typeof texto !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return texto.replace(/[\r\n]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
}

function girarArquivos(dir, max, fsMod) {
  let arquivos = [];
  try {
    arquivos = fsMod.readdirSync(dir).filter((f) => f.startsWith('sala-') && f.endsWith('.log')).sort();
  } catch {
    return;
  }
  while (arquivos.length >= max) {
    try {
      fsMod.unlinkSync(path.join(dir, arquivos.shift()));
    } catch {
      // sumiu ou sem permissao: segue
    }
  }
}

function criarLogSala({
  dir, sessao = randomBytes(6).toString('hex'), maxFila = MAX_FILA, maxArquivos = MAX_ARQUIVOS,
  agora = () => new Date(), fsMod = fs,
} = {}) {
  let fd = null;
  let ativo = false;
  let rotuloEu = 'este PC';
  let fila = [];
  let proximoSeq = 1;
  let perdidas = 0;
  // sessao de quem mandou -> maior seq ja gravado
  let vistos = new Map();

  function escrever(texto) {
    if (fd === null) return;
    try {
      fsMod.writeSync(fd, texto + '\n');
    } catch {
      // disco cheio ou fd fechado: o log da sala e um extra, nunca derruba nada
    }
  }

  function abrir() {
    const pasta = path.join(dir, 'sala');
    try {
      fsMod.mkdirSync(pasta, { recursive: true });
      girarArquivos(pasta, maxArquivos, fsMod);
      const nome = `sala-${agora().toISOString().replace(/[:.]/g, '-')}.log`;
      fd = fsMod.openSync(path.join(pasta, nome), 'a');
    } catch {
      fd = null;
      return;
    }
    escrever('# GoLive -- log da sala: cada linha comeca com quem a escreveu ([nome #id]).'
      + ' As horas sao do relogio de cada PC.');
  }

  function fechar() {
    if (fd === null) return;
    const aberto = fd;
    fd = null;
    try {
      fsMod.closeSync(aberto);
    } catch {
      // ja fechado
    }
  }

  return {
    sessao,

    /** Entrou (true) ou saiu (false) da sala. Sair fecha o arquivo e esquece a fila. */
    ativar(sim) {
      if (sim === ativo) return;
      ativo = sim;
      if (sim) {
        abrir();
        return;
      }
      fechar();
      fila = [];
      perdidas = 0;
      vistos = new Map();
      rotuloEu = 'este PC';
    },

    /** Nome e id deste PC na sala, para o rotulo das proprias linhas. */
    definirEu({ nome, id } = {}) {
      const n = limparLinha(String(nome || ''), MAX_NOME).trim() || '?';
      const i = /^\d{1,9}$/.test(String(id)) ? ` #${id}` : '';
      rotuloEu = `${n}${i} (este PC)`;
    },

    /** Uma linha do log deste PC (ja com hora e nivel). */
    registrar(linha) {
      if (!ativo || typeof linha !== 'string' || linha.includes('] [gpu] ')) return;
      const texto = limparLinha(linha);
      escrever(`[${rotuloEu}] ${texto}`);
      fila.push({ seq: proximoSeq, texto });
      proximoSeq += 1;
      if (fila.length > maxFila) {
        fila.shift();
        perdidas += 1;
      }
    },

    /** Proximo lote para mandar: { sessao, seq da primeira linha, linhas, perdidas }. */
    pegar({ maxBytes = LOTE_BYTES, maxLinhas = LOTE_LINHAS } = {}) {
      const linhas = [];
      let bytes = 0;
      const seq = fila.length ? fila[0].seq : proximoSeq;
      while (fila.length && linhas.length < maxLinhas) {
        const tamanho = Buffer.byteLength(fila[0].texto) + 4;
        if (linhas.length && bytes + tamanho > maxBytes) break;
        linhas.push(fila.shift().texto);
        bytes += tamanho;
      }
      const lote = { sessao, seq, linhas, perdidas };
      perdidas = 0;
      return lote;
    },

    /** Lote que chegou de outro membro (ja validado pelo servidor; limpa de novo mesmo assim). */
    gravarDeOutro({ de, nome, sessao: dela, seq, linhas, perdidas: perdidasDela = 0 } = {}) {
      if (!ativo || !Array.isArray(linhas) || !Number.isInteger(seq) || seq < 0) return;
      if (typeof dela !== 'string' || !/^[0-9a-z]{4,32}$/i.test(dela)) return;
      const rotulo = `${limparLinha(String(nome || ''), MAX_NOME).trim() || '?'}`
        + `${/^\d{1,9}$/.test(String(de)) ? ` #${de}` : ''}`;
      if (Number.isInteger(perdidasDela) && perdidasDela > 0) {
        escrever(`[${rotulo}] (${perdidasDela} linhas nao vieram: a fila de envio encheu)`);
      }
      const ultimo = vistos.get(dela) ?? 0;
      linhas.forEach((linha, i) => {
        if (seq + i <= ultimo) return;
        escrever(`[${rotulo}] ${limparLinha(linha)}`);
      });
      vistos.set(dela, Math.max(ultimo, seq + linhas.length - 1));
    },
  };
}

// i18n: fim dos dados

module.exports = { criarLogSala, limparLinha, LOTE_BYTES, LOTE_LINHAS, MAX_LINHA };
