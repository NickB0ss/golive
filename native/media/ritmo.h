#pragma once

#include <cstddef>
#include <cstdint>
#include <vector>

// Ritmo do envio (pacing) do video nativo: a hora de cada datagrama de um quadro.
//
// POR QUE EXISTE: ate a 0.30.3 cada quadro saia inteiro em ~2 ms. Um keyframe 1080p (~100-300 KB)
// virava uma rajada de ~1 Gbps, que estoura a fila do Wi-Fi ou do modem (Radmin pela internet): na
// rodada de 03/12/2026 a perda ficou em 5-40 % mesmo com a taxa no piso, e o controle de taxa passou
// 41 % do tempo com imagem a 1500 kbps em 1080p. Agora os pacotes de um quadro saem a
// kFatorRitmo x a taxa alvo (o fator do pacer do WebRTC), com dois limites de atraso:
//   - um quadro nunca leva mais de kEspalharMaxUs do primeiro ao ultimo pacote: quem recebe espera um
//     quadro incompleto por 100 ms contados do primeiro pacote (VENCIMENTO_QUADRO_MS), e o NACK precisa
//     de folga dentro disso;
//   - nada fica planejado para mais de kFilaMaxUs depois de o quadro chegar ao enviador: com o encoder
//     estourando a taxa, os quadros nao se acumulam na fila (atraso sem fim); o excesso sai mais junto.
// Os quadros seguem a ordem: o seguinte so comeca quando o anterior terminou de sair.
// Portavel e sem relogio proprio (o tempo entra por argumento): testado pelo --testar-ritmo.

constexpr double kFatorRitmo = 2.5;
constexpr std::int64_t kEspalharMaxUs = 40000;
constexpr std::int64_t kFilaMaxUs = 60000;

class Ritmo {
 public:
  // Horario (us, no relogio de `agoraUs`) de cada datagrama de um quadro entregue agora, na ordem de
  // `tamanhos` (bytes de cada um). O primeiro sai em `agoraUs` se nao houver quadro anterior saindo.
  void Planejar(std::int64_t agoraUs, const std::vector<std::size_t>& tamanhos, int kbpsAlvo,
                std::vector<std::int64_t>* quando);

 private:
  std::int64_t livreUs_ = INT64_MIN;  // quando o ultimo pacote planejado termina de sair
};

// Autoteste deste modulo (modo --testar-ritmo do exe): 0 se passou, 1 se falhou, com o motivo no stderr.
int TestarRitmo();
