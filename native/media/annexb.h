#pragma once

#include <cstddef>
#include <cstdint>
#include <vector>

// H.264 em Annex B (P1.5): achar as unidades NAL de uma amostra do encoder e
// garantir SPS/PPS na frente de todo IDR.
//
// POR QUE EXISTE: quem entra na transmissao no meio (Fase 2) so consegue
// decodificar a partir de um IDR que traga SPS e PPS junto. Nem todo MFT de
// hardware repete os dois em cada IDR; este modulo guarda os ultimos vistos e
// os poe na frente quando faltarem. Portavel: testado tambem fora do Windows.

struct Nal {
  std::size_t inicio = 0;   // posicao do primeiro byte do codigo de inicio (00 00 01 ou 00 00 00 01)
  std::size_t carga = 0;    // posicao do cabecalho da NAL (logo depois do codigo de inicio)
  std::size_t fim = 0;      // posicao seguinte ao ultimo byte da NAL
  int tipo = 0;             // nal_unit_type (5 IDR, 7 SPS, 8 PPS, 9 AUD...)
};

// Unidades NAL de `dados` em Annex B, na ordem. Bytes antes do primeiro codigo
// de inicio sao ignorados.
std::vector<Nal> AcharNals(const std::uint8_t* dados, std::size_t tamanho);

// Autoteste deste modulo (modo --testar-annexb do exe): 0 se passou, 1 se
// falhou, com o motivo no stderr.
int TestarAnnexB();

class GuardaParametros {
 public:
  // Recebe uma amostra do encoder e devolve o que deve ir para a saida: a
  // propria amostra, com o SPS/PPS guardado na frente se ela tem IDR e nao
  // traz o seu. Atualiza o SPS/PPS guardado com o que a amostra trouxer.
  // `idr` diz se havia IDR; `inseriu`, se precisou por o SPS/PPS.
  std::vector<std::uint8_t> Processar(const std::uint8_t* dados, std::size_t tamanho, bool* idr, bool* inseriu);

  // Semeia com um cabecalho de sequencia (ex: MF_MT_MPEG_SEQUENCE_HEADER), se vier em Annex B.
  void Semear(const std::uint8_t* dados, std::size_t tamanho);

  bool Tem() const { return !sps_.empty() && !pps_.empty(); }

 private:
  std::vector<std::uint8_t> sps_, pps_;  // cada um com codigo de inicio de 4 bytes
};
