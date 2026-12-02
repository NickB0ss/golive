#include "annexb.h"

#include <cstdio>

namespace {

constexpr std::uint8_t kInicio[4] = {0, 0, 0, 1};

// Tamanho do codigo de inicio em `p` (3 ou 4), ou 0 se nao houver.
std::size_t CodigoEm(const std::uint8_t* d, std::size_t n, std::size_t p) {
  if (p + 3 <= n && d[p] == 0 && d[p + 1] == 0 && d[p + 2] == 1) return 3;
  if (p + 4 <= n && d[p] == 0 && d[p + 1] == 0 && d[p + 2] == 0 && d[p + 3] == 1) return 4;
  return 0;
}

std::vector<std::uint8_t> ComInicio(const std::uint8_t* d, const Nal& nal) {
  std::vector<std::uint8_t> v(kInicio, kInicio + 4);
  v.insert(v.end(), d + nal.carga, d + nal.fim);
  return v;
}

}  // namespace

std::vector<Nal> AcharNals(const std::uint8_t* d, std::size_t n) {
  std::vector<Nal> nals;
  std::size_t p = 0;
  while (p < n) {
    const std::size_t c = CodigoEm(d, n, p);
    if (c == 0) {
      ++p;
      continue;
    }
    Nal nal;
    nal.inicio = p;
    nal.carga = p + c;
    // A NAL vai ate o proximo codigo de inicio. Um 00 00 00 01 e achado na
    // posicao do primeiro zero, entao o zero extra nao fica no fim da NAL.
    std::size_t q = nal.carga;
    while (q < n && CodigoEm(d, n, q) == 0) ++q;
    nal.fim = q;
    if (nal.carga < nal.fim) {
      nal.tipo = d[nal.carga] & 0x1f;
      nals.push_back(nal);
    }
    p = q;
  }
  return nals;
}

void GuardaParametros::Semear(const std::uint8_t* d, std::size_t n) {
  for (const Nal& nal : AcharNals(d, n)) {
    if (nal.tipo == 7) sps_ = ComInicio(d, nal);
    if (nal.tipo == 8) pps_ = ComInicio(d, nal);
  }
}

std::vector<std::uint8_t> GuardaParametros::Processar(const std::uint8_t* d, std::size_t n, bool* idr, bool* inseriu) {
  bool temIdr = false, temSps = false, temPps = false;
  for (const Nal& nal : AcharNals(d, n)) {
    if (nal.tipo == 5) temIdr = true;
    if (nal.tipo == 7) {
      temSps = true;
      sps_ = ComInicio(d, nal);
    }
    if (nal.tipo == 8) {
      temPps = true;
      pps_ = ComInicio(d, nal);
    }
  }
  *idr = temIdr;
  *inseriu = false;
  std::vector<std::uint8_t> saida;
  if (temIdr && !(temSps && temPps) && Tem()) {
    // Na frente de tudo: um AUD (tipo 9), se vier, deveria ser o primeiro, mas
    // decodificadores aceitam SPS/PPS antes dele e o contrario nao ajuda nada.
    saida.reserve(sps_.size() + pps_.size() + n);
    if (!temSps) saida.insert(saida.end(), sps_.begin(), sps_.end());
    if (!temPps) saida.insert(saida.end(), pps_.begin(), pps_.end());
    *inseriu = true;
  }
  saida.insert(saida.end(), d, d + n);
  return saida;
}

namespace {

int Falhou(const char* motivo) {
  std::fprintf(stderr, "golive-media: annexb: %s\n", motivo);
  return 1;
}

}  // namespace

int TestarAnnexB() {
  // AUD, SPS (codigo de 4), PPS (codigo de 3), IDR com um 00 00 00 01 de codigo seguinte.
  const std::uint8_t idr[] = {0, 0, 0, 1, 0x09, 0xf0,         // AUD
                              0, 0, 0, 1, 0x67, 0x64, 0x1f,   // SPS (NAL nunca termina em 0x00)
                              0, 0, 1, 0x68, 0xee,            // PPS
                              0, 0, 0, 1, 0x65, 0x88, 0x80};  // IDR
  const std::vector<Nal> nals = AcharNals(idr, sizeof idr);
  if (nals.size() != 4) return Falhou("esperava 4 NALs");
  const int tipos[] = {9, 7, 8, 5};
  for (int i = 0; i < 4; ++i) {
    if (nals[i].tipo != tipos[i]) return Falhou("tipo de NAL errado");
  }
  if (nals[1].fim != 13 || nals[2].inicio != 13 || nals[2].carga != 16) return Falhou("limites de NAL errados");
  if (!AcharNals(idr, 0).empty()) return Falhou("buffer vazio deveria dar 0 NALs");

  GuardaParametros g;
  bool temIdr = false, inseriu = false;
  // IDR sem SPS/PPS antes de qualquer um guardado: sai igual, sem inserir.
  const std::uint8_t soIdr[] = {0, 0, 0, 1, 0x65, 0x11};
  std::vector<std::uint8_t> s = g.Processar(soIdr, sizeof soIdr, &temIdr, &inseriu);
  if (!temIdr || inseriu || s.size() != sizeof soIdr) return Falhou("IDR sem guardado mudou");
  // IDR completo: guarda SPS/PPS, sai igual.
  s = g.Processar(idr, sizeof idr, &temIdr, &inseriu);
  if (!temIdr || inseriu || s.size() != sizeof idr || !g.Tem()) return Falhou("IDR completo mudou ou nao guardou");
  // Quadro P (tipo 1): sai igual.
  const std::uint8_t p[] = {0, 0, 0, 1, 0x41, 0x9a};
  s = g.Processar(p, sizeof p, &temIdr, &inseriu);
  if (temIdr || inseriu || s.size() != sizeof p) return Falhou("quadro P mudou");
  // IDR sozinho agora ganha SPS e PPS na frente, com codigo de 4 bytes.
  s = g.Processar(soIdr, sizeof soIdr, &temIdr, &inseriu);
  const std::vector<Nal> n2 = AcharNals(s.data(), s.size());
  if (!inseriu || n2.size() != 3 || n2[0].tipo != 7 || n2[1].tipo != 8 || n2[2].tipo != 5) {
    return Falhou("IDR sozinho nao ganhou SPS/PPS");
  }
  if (s.size() != 7 + 6 + sizeof soIdr) return Falhou("tamanho do IDR com SPS/PPS errado");
  std::puts("{\"annexb\":\"ok\"}");
  return 0;
}
