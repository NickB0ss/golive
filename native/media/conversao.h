#pragma once

#include <cstdint>
#include <memory>
#include <string>

#include "args.h"
#include "dispositivo.h"

// Conversao BGRA -> NV12 na GPU (P1.4).
//
// POR QUE EXISTE: o encoder de hardware (NVENC/AMF/QSV, P1.5) come NV12. O
// ID3D11VideoProcessor faz a conversao de cor e a reducao de tamanho (a escada
// 1080p -> 720p mora aqui) no bloco de video da placa, sem shader proprio e
// sem a imagem sair da GPU.
//
// Cor: entrada RGB faixa cheia, saida YCbCr BT.709 faixa limitada (16-235),
// que e o que o H.264 sinaliza por padrao (sem VUI dizendo outra coisa).
//
// Tempo: do envio do Blt ate uma consulta D3D11_QUERY_EVENT dizer que a GPU
// terminou. Inclui a espera na fila quando o jogo ocupa a placa; o tempo de
// CPU de submeter o Blt nao diz nada sobre isso. (Timestamp de GPU nao serve:
// fica na fila 3D e o Blt roda no bloco de video, mede 0 ms.)
//
// Fora do Windows: tudo vazio, Iniciar() devolve 0.

// Codigo de saida quando a GPU nao converte BGRA -> NV12 (ver main.cc).
constexpr int kSaidaSemConversao = 7;

// Lido pelo laco de metricas, uma vez por segundo; as amostras de tempo sao
// as que ficaram prontas desde a leitura anterior.
struct ContagemConversao {
  std::uint64_t convertidos = 0;
  int largura = 0, altura = 0;  // tamanho da saida NV12 atual
  double p50Ms = -1, p95Ms = -1;
  int amostras = 0;
};

class Conversor {
 public:
  Conversor();
  ~Conversor();
  Conversor(const Conversor&) = delete;
  Conversor& operator=(const Conversor&) = delete;

  // Pega o ID3D11VideoDevice do dispositivo do P1.2 e confere suporte. Em
  // falha devolve kSaidaSemConversao e preenche `erro`.
  int Iniciar(const Dispositivo& dispositivo, const Argumentos& args, std::string* erro);

#ifdef _WIN32
  // Converte `bgra` (conteudo util em largura x altura) para a proxima
  // textura NV12 do anel. O tamanho de saida segue --altura (proporcional,
  // par) e acompanha mudancas da entrada. false se a GPU recusar.
  bool Converter(ID3D11Texture2D* bgra, int largura, int altura);
  // Textura NV12 do ultimo Converter que deu certo (pronta na GPU), ou nullptr.
  ID3D11Texture2D* UltimaSaida() const;
#endif

  // Contadores e percentis do ultimo intervalo (zera as amostras).
  ContagemConversao Ler();

  // Grava a ultima saida NV12 crua (plano Y e depois UV intercalado, sem
  // preenchimento de linha) em `arquivo`. Para conferencia (bancada, ffplay
  // -f rawvideo -pixel_format nv12 -video_size LxA).
  bool DespejarUltima(const std::string& arquivo, std::string* erro);

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

// Tamanho de saida para uma entrada largura x altura e a altura pedida
// (0 = a da entrada). Nunca aumenta; sempre par (NV12 exige). Exposto para
// teste e para o encoder (P1.5) saber o tamanho antes do primeiro quadro.
void TamanhoDeSaida(int largura, int altura, int alturaPedida, int* saidaLargura, int* saidaAltura);
