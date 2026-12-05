#include "ritmo.h"

#include <algorithm>
#include <cstdio>
#include <numeric>

void Ritmo::Planejar(std::int64_t agoraUs, const std::vector<std::size_t>& tamanhos, int kbpsAlvo,
                     std::vector<std::int64_t>* quando) {
  quando->clear();
  if (tamanhos.empty()) return;
  const std::size_t total = std::accumulate(tamanhos.begin(), tamanhos.end(), std::size_t{0});
  const double bps = static_cast<double>((std::max)(kbpsAlvo, 100)) * 1000.0 * kFatorRitmo;
  // Comeca quando o quadro anterior termina. Nunca passa de agora + kFilaMaxUs: o fim de um quadro
  // anterior foi limitado pelo agora dele, que e menor ou igual a este.
  const std::int64_t inicio = (std::max)(livreUs_, agoraUs);
  const std::int64_t fimMax = agoraUs + kFilaMaxUs;
  std::int64_t dur = static_cast<std::int64_t>(static_cast<double>(total) * 8.0 * 1e6 / bps);
  dur = (std::min)(dur, kEspalharMaxUs);
  dur = (std::max)(std::int64_t{0}, (std::min)(dur, fimMax - inicio));
  // Cada pacote sai quando os bytes antes dele ja "passaram" na taxa do quadro.
  std::size_t antes = 0;
  quando->reserve(tamanhos.size());
  for (const std::size_t n : tamanhos) {
    quando->push_back(inicio + static_cast<std::int64_t>(static_cast<double>(dur) * antes / total));
    antes += n;
  }
  livreUs_ = inicio + dur;
}

namespace {

int Falhou(const char* motivo) {
  std::fprintf(stderr, "golive-media: --testar-ritmo: %s\n", motivo);
  return 1;
}

}  // namespace

int TestarRitmo() {
  std::vector<std::int64_t> q;
  // 4000 kbps -> ritmo de 10 Mbps. Quadro de 10 x 1250 B = 100 kbit: 10 ms, um pacote a cada 1 ms.
  {
    Ritmo r;
    r.Planejar(1000, std::vector<std::size_t>(10, 1250), 4000, &q);
    if (q.size() != 10 || q[0] != 1000 || q[1] != 2000 || q[9] != 10000) return Falhou("quadro simples");
    // O seguinte, entregue antes do fim deste (t=5 ms), comeca no fim dele (t=11 ms).
    r.Planejar(5000, std::vector<std::size_t>(2, 1250), 4000, &q);
    if (q[0] != 11000 || q[1] != 12000) return Falhou("quadro seguinte nao esperou o anterior");
    // Depois de uma pausa longa, o proximo sai na hora.
    r.Planejar(500000, {1250}, 4000, &q);
    if (q.size() != 1 || q[0] != 500000) return Falhou("quadro depois de pausa");
  }
  // Keyframe de 250 KB a 4000 kbps levaria 200 ms: fica no teto de kEspalharMaxUs.
  {
    Ritmo r;
    r.Planejar(0, std::vector<std::size_t>(200, 1250), 4000, &q);
    if (q.front() != 0 || q.back() >= kEspalharMaxUs || q.back() < kEspalharMaxUs - 1000) {
      return Falhou("keyframe fora do teto por quadro");
    }
    for (std::size_t i = 1; i < q.size(); ++i) {
      if (q[i] < q[i - 1]) return Falhou("horarios fora de ordem");
    }
  }
  // Encoder estourando a taxa: quadros grandes chegando a cada 16 ms nao empurram o fim para alem de
  // agora + kFilaMaxUs.
  {
    Ritmo r;
    std::int64_t agora = 0;
    for (int i = 0; i < 30; ++i, agora += 16000) {
      r.Planejar(agora, std::vector<std::size_t>(100, 1250), 1500, &q);
      if (q.back() > agora + kFilaMaxUs) return Falhou("fila passou do teto de atraso");
    }
  }
  // Vazio nao planeja nada nem mexe no estado.
  {
    Ritmo r;
    r.Planejar(0, {}, 4000, &q);
    if (!q.empty()) return Falhou("quadro vazio");
    r.Planejar(7, {1250}, 4000, &q);
    if (q[0] != 7) return Falhou("vazio mexeu no estado");
  }
  std::puts("{\"ritmo\":\"ok\"}");
  return 0;
}
