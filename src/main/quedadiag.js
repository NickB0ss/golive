/*
 * Diagnostico de queda da sala: o que a rede estava fazendo quando a
 * conexao com a sala (ou com um membro) caiu.
 *
 * POR QUE EXISTE: na sessao de 05/12/2026 a sala caiu 18 vezes em 20 min,
 * num ciclo de ~40 s. O log so dizia "sem nenhuma mensagem em 15000 ms" e
 * "porta da sala: sem resposta", sem o IP do alvo, sem saber se o PC do
 * outro ainda respondia a um ping, se o MAC daquele IP mudava (dois
 * aparelhos com o mesmo IP) ou se o perfil de rede / a regra de firewall do
 * GoLive mudou. Sem isso nao deu para dizer de que lado estava o defeito.
 *
 * O que faz: a cada queda, uma serie de amostras (AMOSTRAS_MS, contadas da
 * queda) com ping, MAC (arp) e, do lado de quem entra, a porta da sala por
 * TCP. Na primeira amostra tambem o perfil de cada rede (Privada/Publica) e
 * as regras de firewall cujo nome comeca com "GoLive" -- inclusive a regra
 * de BLOQUEIO que o proprio Windows cria quando alguem cancela o aviso do
 * firewall ("golive lan.exe").
 *
 * Tudo vai como argumento separado (execFile, sem shell) e o alvo so passa
 * se for um IPv4 valido. Uma serie por alvo de cada vez: no ciclo de 40 s
 * cada queda ganha a sua, mas uma rajada nao abre dez pings em paralelo.
 * O log e o da propria maquina; nunca vai ao servidor da sala.
 */

'use strict';

// Todo texto daqui e linha de log (pt-BR, spec 2.4), nunca texto de tela.
// i18n: dados

const os = require('os');

/** Momentos das amostras, contados da queda. Cobrem o "buraco" visto em
 * 05/12 (~25 s sem rota) e a volta dela. */
const AMOSTRAS_MS = [0, 5000, 15000, 30000];
const PRAZO_COMANDO_MS = 8000;

const SCRIPT_REDE = [
  '$p = Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object {',
  '  [PSCustomObject]@{ a = $_.InterfaceAlias; c = [string]$_.NetworkCategory } }',
  "$r = Get-NetFirewallRule -DisplayName 'GoLive*' -ErrorAction SilentlyContinue | ForEach-Object {",
  '  $pf = $_ | Get-NetFirewallPortFilter',
  '  [PSCustomObject]@{ n = $_.DisplayName; e = [string]$_.Enabled; p = [string]$_.Profile;',
  '    a = [string]$_.Action; d = [string]$_.Direction; pr = [string]$pf.Protocol; lp = [string]$pf.LocalPort } }',
  '[PSCustomObject]@{ perfis = @($p); regras = @($r) } | ConvertTo-Json -Compress -Depth 4',
].join('\n');

function ipv4Valido(ip) {
  if (typeof ip !== 'string') return false;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  return Boolean(m) && m.slice(1).every((n) => Number(n) <= 255);
}

/** Saida do ping.exe (pt-BR, en, es) -> { ok, ms }. So conta resposta com
 * TTL: "host de destino inacessivel" vem de outro lugar, nao do alvo. */
function lerPing(saida) {
  const texto = String(saida || '');
  if (!/TTL=/i.test(texto)) return { ok: false, ms: null };
  const m = /(?:tempo|time|tiempo)\s*([=<])\s*(\d+)\s*ms/i.exec(texto);
  if (!m) return { ok: true, ms: null };
  return { ok: true, ms: m[1] === '<' ? 0 : Number(m[2]) };
}

/** Saida do `arp -a <ip>` -> MAC daquele IP, ou null. */
function lerArp(saida, ip) {
  for (const linha of String(saida || '').split(/\r?\n/)) {
    const partes = linha.trim().split(/\s+/);
    if (partes[0] === ip && /^[0-9a-f]{2}(-[0-9a-f]{2}){5}$/i.test(partes[1] || '')) return partes[1].toLowerCase();
  }
  return null;
}

function paraNumero(ip) {
  return ip.split('.').reduce((acc, n) => ((acc << 8) | Number(n)) >>> 0, 0);
}

/** Interface local na mesma sub-rede do alvo: por onde o Windows manda. */
function interfacePara(alvo, interfaces) {
  if (!ipv4Valido(alvo)) return 'rota padrao';
  const destino = paraNumero(alvo);
  for (const [nome, enderecos] of Object.entries(interfaces || {})) {
    for (const e of enderecos || []) {
      if (e.family !== 'IPv4' && e.family !== 4) continue;
      if (e.internal || !ipv4Valido(e.address) || !ipv4Valido(e.netmask)) continue;
      const mascara = paraNumero(e.netmask);
      if (((paraNumero(e.address) & mascara) >>> 0) === ((destino & mascara) >>> 0)) return `${nome} ${e.address}`;
    }
  }
  return 'rota padrao';
}

function emLista(valor) {
  if (Array.isArray(valor)) return valor.filter((v) => v && typeof v === 'object');
  return valor && typeof valor === 'object' ? [valor] : [];
}

/** JSON do SCRIPT_REDE -> uma linha legivel, ou null se veio lixo. */
function lerRede(json) {
  let dados;
  try {
    dados = JSON.parse(String(json || '').trim());
  } catch {
    return null;
  }
  if (!dados || typeof dados !== 'object') return null;
  const perfis = emLista(dados.perfis).map((p) => `${p.a}=${p.c}`);
  const regras = emLista(dados.regras).map((r) => {
    const ligada = String(r.e).toLowerCase() === 'true' ? 'ligada' : 'DESLIGADA';
    return `"${r.n}" ${r.a} ${r.pr} ${r.lp} (${r.p}) ${ligada}`;
  });
  return `rede: ${perfis.length ? perfis.join(', ') : '?'} | firewall: ${regras.length ? regras.join('; ') : 'nenhuma regra GoLive'}`;
}

/** Codigo que vem do renderer -> texto do log. So valores conhecidos. */
function motivoDaQueda({ motivo, code } = {}) {
  if (motivo === 'silencio') return 'sala muda por 15 s';
  return `conexao com a sala caiu (code=${Number.isInteger(code) ? code : '?'})`;
}

/**
 * @param {object} op
 * @param {(arquivo:string, args:string[], opts:object) => Promise<{stdout:string}>} op.exec execFile prometido
 * @param {(host:string, port:number) => Promise<string>} op.checarTcp src/main/tcpcheck.js
 * @param {(linha:string) => void} op.log
 * @param {() => object} [op.interfaces] os.networkInterfaces
 * @param {(ms:number) => Promise<void>} [op.esperar]
 */
function criarDiagQueda({ exec, checarTcp, log, interfaces = () => os.networkInterfaces(), esperar } = {}) {
  const dormir = esperar || ((ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  }));
  const emAndamento = new Set();

  // ping.exe sai com codigo 1 quando nao ha resposta: o execFile rejeita,
  // mas a saida esta no erro e e ela que diz o que houve.
  async function rodar(arquivo, args) {
    try {
      const { stdout } = await exec(arquivo, args, { timeout: PRAZO_COMANDO_MS, windowsHide: true });
      return String(stdout || '');
    } catch (err) {
      return typeof err?.stdout === 'string' && err.stdout ? err.stdout : null;
    }
  }

  async function amostrar(host, port) {
    const [ping, arp, porta] = await Promise.all([
      rodar('ping', ['-n', '1', '-w', '1000', host]),
      rodar('arp', ['-a', host]),
      port ? Promise.resolve(checarTcp(host, port)).catch(() => null) : Promise.resolve(undefined),
    ]);
    let textoPing = '?';
    if (ping !== null) {
      const p = lerPing(ping);
      textoPing = p.ok ? `ok ${p.ms == null ? '?' : p.ms}ms` : 'sem resposta';
    }
    const mac = arp === null ? null : lerArp(arp, host);
    const textoMac = arp === null ? '?' : (mac || 'nenhum');
    const textoPorta = port ? ` porta=${typeof porta === 'string' ? porta : '?'}` : '';
    return { texto: `ping=${textoPing} mac=${textoMac}${textoPorta}`, mac };
  }

  async function serie(host, port, motivo) {
    const alvo = port ? `${host}:${port}` : host;
    log(`[queda] ${motivo}: alvo ${alvo} pela interface ${interfacePara(host, interfaces())}`);
    const rede = rodar('powershell', [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT_REDE, 'utf16le').toString('base64'),
    ]).then((saida) => log(`[queda] ${(saida !== null && lerRede(saida)) || 'rede: ?'}`));
    const macs = [];
    let anterior = 0;
    for (const em of AMOSTRAS_MS) {
      if (em > anterior) await dormir(em - anterior);
      anterior = em;
      const { texto, mac } = await amostrar(host, port);
      log(`[queda] +${Math.round(em / 1000)}s ${texto}`);
      if (mac && macs.length && !macs.includes(mac)) {
        log(`[queda] ATENCAO: o MAC de ${host} mudou de ${macs[macs.length - 1]} para ${mac}`
          + ' (dois aparelhos com o mesmo IP na rede? IP repetido derruba a conexao de tempos em tempos)');
      }
      if (mac && !macs.includes(mac)) macs.push(mac);
    }
    await rede;
  }

  return {
    /** Comeca a serie de uma queda. Devolve a promessa da serie, ou null se
     * o alvo nao e IPv4 ou ja ha uma serie para ele. Nunca rejeita. */
    diagnosticar({ host, port = null, motivo = 'queda' } = {}) {
      if (!ipv4Valido(host) || emAndamento.has(host)) return null;
      const porta = Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
      emAndamento.add(host);
      return serie(host, porta, String(motivo).slice(0, 80))
        .catch((err) => log(`[queda] diagnostico falhou: ${err?.message || err}`))
        .finally(() => emAndamento.delete(host));
    },
  };
}

// i18n: fim dos dados

module.exports = { motivoDaQueda, lerPing, lerArp, interfacePara, lerRede, ipv4Valido, criarDiagQueda, AMOSTRAS_MS, SCRIPT_REDE };
