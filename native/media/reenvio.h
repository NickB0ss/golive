#pragma once

// Buffer de reenvio do emissor do video nativo (P2.3). Contrato:
// docs/superpowers/specs/2026-11-25-protocolo-video-nativo.md, secao 5.3 (o que o emissor faz com um
// NACK) e secao 2 (BUFFER_REENVIO_MS).
//
// Porte de src/main/videonativo/reenvio.js, que e a referencia: mesmos tetos, mesmos contadores e
// mesma ordem de saida. O teste cruzado (src/main/videonativo/cruzado.test.js) roda os mesmos passos
// nos dois e compara cada pacote devolvido e cada contador.
//
//   - Guardar(p, agoraUs): cada VIDEO mandado (como sai de FragmentarQuadro), por (quadro, indice),
//     por BUFFER_REENVIO_MS. FEC nao entra (5.2: FEC nao e pedido nem reenviado).
//   - Atender(entradas, bitrateBps, agoraUs, &saida): os pacotes a reenviar, na ordem pedida, com a
//     flag RETRANSMISSAO. Quem chama sela com SessaoEnvio::Selar (sequencia nova, 4.6) e manda sempre
//     para o endereco da sessao (9.3), nunca para o endereco de origem do NACK.
//
// Tetos por sessao (5.3), para um receptor com defeito nao virar amplificador de banda:
//   - no maximo NACK_MAX_POR_S NACKs processados em qualquer janela de 1 s (excesso: nack_excesso);
//   - cada (quadro, indice) reenviado uma vez so (repetidos);
//   - bytes reenviados em 1 s <= 25 % do bitrate alvo (pulados_banda). No relay, que nao tem encoder,
//     o "bitrate alvo" e a taxa de ida recebida da origem no ultimo 1 s.
// O que foi pedido e nao esta mais no buffer e ignorado em silencio (ausentes).
//
// O tempo vem de fora (microssegundos de um relogio monotonico), para o teste ser deterministico.
// Portavel (C++20 padrao); nao e thread-safe: um buffer por sessao, usado pela thread de envio.

#include <cstddef>
#include <cstdint>
#include <deque>
#include <vector>

#include "pacote.h"

namespace reenvio {

inline constexpr int NACK_MAX_POR_S = 250;
inline constexpr double FRACAO_BANDA_REENVIO = 0.25;
inline constexpr std::int64_t JANELA_TETO_US = 1000000;

}  // namespace reenvio

struct ContadoresReenvio {
  std::uint64_t nacks = 0;
  std::uint64_t nack_excesso = 0;
  std::uint64_t reenviados = 0;
  std::uint64_t bytes_reenviados = 0;
  std::uint64_t ausentes = 0;
  std::uint64_t repetidos = 0;
  std::uint64_t pulados_banda = 0;
};

class BufferReenvio {
 public:
  explicit BufferReenvio(std::int64_t janelaUs = static_cast<std::int64_t>(protocolo::BUFFER_REENVIO_MS) * 1000);

  // Guarda uma copia do pacote; o que nao e VIDEO e ignorado.
  void Guardar(const PacoteAberto& p, std::int64_t agoraUs);

  // `entradas` de um NACK ja verificado (HMAC, sessao, faixas da 5.3). `saida` e limpo e preenchido.
  void Atender(const std::vector<EntradaNack>& entradas, double bitrateBps, std::int64_t agoraUs,
               std::vector<PacoteAberto>* saida);

  const ContadoresReenvio& contadores() const { return contadores_; }
  std::size_t quadrosGuardados() const { return quadros_.size(); }

 private:
  struct Fragmento {
    bool presente = false;
    bool reenviado = false;
    PacoteAberto p;
  };
  struct Quadro {
    std::uint32_t numero = 0;
    std::int64_t em = 0;
    std::vector<Fragmento> frags;
  };
  struct BytesEm {
    std::int64_t em;
    std::size_t bytes;
  };

  void Expirar(std::int64_t agoraUs);
  Quadro* Achar(std::uint32_t numero);

  std::int64_t janelaUs_;
  std::deque<Quadro> quadros_;     // em ordem de envio (o mais antigo na frente)
  std::deque<std::int64_t> nackEm_;  // instantes dos NACKs processados no ultimo 1 s
  std::deque<BytesEm> bytes_;      // reenvios do ultimo 1 s
  std::size_t somaBytes_ = 0;
  ContadoresReenvio contadores_;
};
