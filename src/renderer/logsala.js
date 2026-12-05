'use strict';

// Log da sala, lado da janela (0.30.5). O processo principal guarda as
// linhas de log deste PC numa fila (src/main/logsala.js); aqui elas saem
// pela sinalizacao como {type:'log'} e o servidor repassa para a sala.
//
// O vigia de silencio so percebe a queda 15 s depois que a sala ficou muda,
// e o que foi mandado nesse meio tempo foi para um socket morto. Por isso o
// envio guarda os lotes dos ultimos REENVIO_MS e os manda de novo quando a
// conexao volta (`reconectou`). Quem recebe descarta o que ja tinha gravado
// (sessao + numero da linha), entao reenviar a mais nao duplica nada.
//
// Modulo puro: o app.js passa como pegar o lote e como mandar.
(function (root) {
  const REENVIO_MS = 25000;
  const MAX_REENVIO = 8;

  function criarEnvioLog({ pegar, enviar, agora = Date.now } = {}) {
    let recentes = [];
    let ocupado = false;

    function podar() {
      const limite = agora() - REENVIO_MS;
      recentes = recentes.filter((r) => r.t >= limite).slice(-MAX_REENVIO);
    }

    return {
      /** Pega o proximo lote e manda, se tiver linha. Nunca rejeita. */
      async tick() {
        if (ocupado) return;
        ocupado = true;
        try {
          const lote = await pegar();
          if (!lote || !Array.isArray(lote.linhas) || lote.linhas.length === 0) return;
          const msg = { type: 'log', sessao: lote.sessao, seq: lote.seq, linhas: lote.linhas, perdidas: lote.perdidas || 0 };
          enviar(msg);
          recentes.push({ t: agora(), msg });
          podar();
        } catch {
          // IPC fora do ar: o log da sala e um extra, a sala segue
        } finally {
          ocupado = false;
        }
      },

      /** A conexao com a sala voltou: manda de novo o que pode ter se perdido. */
      reconectou() {
        podar();
        const reenviar = recentes;
        recentes = [];
        for (const r of reenviar) enviar({ ...r.msg, perdidas: 0 });
      },

      /** Saiu da sala. */
      limpar() {
        recentes = [];
      },
    };
  }

  const api = { criarEnvioLog, REENVIO_MS, MAX_REENVIO };
  root.GoLive = root.GoLive || {};
  root.GoLive.logsala = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : global);
