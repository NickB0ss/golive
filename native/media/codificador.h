#pragma once

#include <cstdint>
#include <functional>
#include <memory>
#include <string>

#include "args.h"
#include "dispositivo.h"

// Encoder H.264 de hardware por Media Foundation (P1.5).
//
// POR QUE EXISTE: e o ultimo passo do pipeline na GPU. O MFT de hardware da
// placa (NVENC, AMF ou QSV) le a textura NV12 do P1.4 direto, pelo gerenciador
// de dispositivo DXGI, sem copia para a CPU. So o H.264 pronto desce.
//
// - O MFT e escolhido pelo LUID do adaptador do P1.2 (MFT_ENUM_ADAPTER_LUID),
//   para nao codificar noutra placa (P-07).
// - MFT de hardware e assincrono: os eventos (pede entrada, tem saida) chegam
//   numa thread do Media Foundation (BeginGetEvent). A thread do pipeline so
//   entrega um quadro quando o MFT pediu entrada e ha no maximo 2 em voo; se
//   nao, o quadro e descartado antes da conversao (nunca acumula atraso).
// - CBR, modo de baixa latencia, sem quadros B, GOP longo: keyframe sai sob
//   pedido ({"cmd":"keyframe"}), e a taxa muda ao vivo ({"cmd":"kbps"}).
// - Saida em Annex B, com SPS/PPS garantidos na frente de todo IDR (annexb.h).
//
// Sem MFT de hardware: Iniciar() devolve kSaidaSemEncoder (3). Nao ha encoder
// de software aqui de proposito (D-04, plano P1.5).
//
// Fora do Windows: tudo vazio, Iniciar() devolve 0.

constexpr int kSaidaSemEncoder = 3;

struct ContagemEncode {
  std::uint64_t codificados = 0;    // amostras de saida
  std::uint64_t bytes = 0;          // bytes de H.264 produzidos
  std::uint64_t keyframes = 0;      // amostras com IDR
  std::uint64_t spsInseridos = 0;   // IDRs que vieram sem SPS/PPS e ganharam o guardado
  std::uint64_t perdidos = 0;       // entradas que nao viraram saida em 500 ms
  std::uint64_t recriacoes = 0;     // o encoder foi recriado (mudanca de tamanho)
  double p50Ms = -1, p95Ms = -1;    // da entrega (ProcessInput) a saida, no ultimo intervalo
  int amostras = 0;
};

class Codificador {
 public:
  Codificador();
  ~Codificador();
  Codificador(const Codificador&) = delete;
  Codificador& operator=(const Codificador&) = delete;

  // Procura o MFT de hardware do adaptador e abre o --saida. Ainda nao cria
  // o encoder: o tamanho so se sabe no primeiro quadro (Preparar).
  int Iniciar(const Dispositivo& dispositivo, const Argumentos& args, std::string* erro);

  // Nome do MFT escolhido (MFT_FRIENDLY_NAME_Attribute), vazio fora do Windows.
  const std::string& Nome() const;

#ifdef _WIN32
  // Cria (ou recria, se o tamanho mudou) o encoder para largura x altura.
  bool Preparar(int largura, int altura, std::string* erro);
  // O MFT pediu entrada e ha menos de 2 quadros em voo.
  bool AceitaEntrada();
  // Entrega a textura NV12 (pronta na GPU) com o carimbo em unidades de 100 ns.
  bool Codificar(ID3D11Texture2D* nv12, std::int64_t carimbo);
#endif

  // Cada amostra H.264 pronta (Annex B, ja com SPS/PPS em todo IDR) tambem vai para `aoQuadro`,
  // na thread de eventos do Media Foundation (P2.6: o enviador copia e devolve na hora).
  void DefinirSaida(std::function<void(const std::uint8_t*, std::size_t, bool keyframe)> aoQuadro);

  // Valem a partir do proximo quadro entregue.
  void PedirKeyframe();
  void DefinirKbps(int kbps);

  // Contadores e percentis do ultimo intervalo (zera as amostras).
  ContagemEncode Ler();

  // Drena o que estiver no encoder para o arquivo e solta tudo.
  void Encerrar();

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
