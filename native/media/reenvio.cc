#include "reenvio.h"

#include "protocolo.h"

using namespace protocolo;

BufferReenvio::BufferReenvio(std::int64_t janelaUs) : janelaUs_(janelaUs) {}

void BufferReenvio::Expirar(std::int64_t agoraUs) {
  // Os quadros entram em ordem de envio: para no primeiro que ainda vale (igual ao JS).
  while (!quadros_.empty() && agoraUs - quadros_.front().em >= janelaUs_) quadros_.pop_front();
}

BufferReenvio::Quadro* BufferReenvio::Achar(std::uint32_t numero) {
  // Poucos quadros em 300 ms (18 a 60 fps): busca linear, do mais novo para o mais antigo.
  for (auto it = quadros_.rbegin(); it != quadros_.rend(); ++it) {
    if (it->numero == numero) return &*it;
  }
  return nullptr;
}

void BufferReenvio::Guardar(const PacoteAberto& p, std::int64_t agoraUs) {
  if (p.tipo != TIPO_VIDEO) return;
  Expirar(agoraUs);
  Quadro* q = Achar(p.quadro);
  if (!q) {
    quadros_.push_back(Quadro{});
    q = &quadros_.back();
    q->numero = p.quadro;
    q->em = agoraUs;
    q->frags.resize(p.total);
  }
  if (p.indice < q->frags.size()) {
    Fragmento& f = q->frags[p.indice];
    f.presente = true;
    f.reenviado = false;
    f.p = p;
  }
}

void BufferReenvio::Atender(const std::vector<EntradaNack>& entradas, double bitrateBps, std::int64_t agoraUs,
                            std::vector<PacoteAberto>* saida) {
  saida->clear();
  Expirar(agoraUs);
  while (!nackEm_.empty() && agoraUs - nackEm_.front() >= reenvio::JANELA_TETO_US) nackEm_.pop_front();
  while (!bytes_.empty() && agoraUs - bytes_.front().em >= reenvio::JANELA_TETO_US) {
    somaBytes_ -= bytes_.front().bytes;
    bytes_.pop_front();
  }
  if (nackEm_.size() >= static_cast<std::size_t>(reenvio::NACK_MAX_POR_S)) {
    ++contadores_.nack_excesso;
    return;
  }
  nackEm_.push_back(agoraUs);
  ++contadores_.nacks;

  const double teto = reenvio::FRACAO_BANDA_REENVIO * bitrateBps / 8.0;
  for (const EntradaNack& ent : entradas) {
    const bool inteiro = ent.quantidade == NACK_QUADRO_INTEIRO;
    Quadro* q = Achar(ent.quadro);
    if (!q) {
      contadores_.ausentes += inteiro ? 1 : ent.quantidade;
      continue;
    }
    const std::size_t ini = inteiro ? 0 : ent.primeiro;
    const std::size_t fim = inteiro ? q->frags.size() : static_cast<std::size_t>(ent.primeiro) + ent.quantidade;
    for (std::size_t i = ini; i < fim; ++i) {
      Fragmento* f = i < q->frags.size() && q->frags[i].presente ? &q->frags[i] : nullptr;
      if (!f) {
        ++contadores_.ausentes;
        continue;
      }
      if (f->reenviado) {
        ++contadores_.repetidos;
        continue;
      }
      const std::size_t bytes = f->p.payload.size() + TAM_MIN_DATAGRAMA;
      if (static_cast<double>(somaBytes_ + bytes) > teto) {
        ++contadores_.pulados_banda;
        continue;
      }
      f->reenviado = true;
      somaBytes_ += bytes;
      bytes_.push_back({agoraUs, bytes});
      ++contadores_.reenviados;
      contadores_.bytes_reenviados += bytes;
      saida->push_back(f->p);
      saida->back().flags = static_cast<std::uint8_t>(f->p.flags | FLAG_RETRANSMISSAO);
    }
  }
}
