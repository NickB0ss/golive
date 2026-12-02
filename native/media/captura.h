#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <string>

#include "args.h"
#include "dispositivo.h"

// Captura por Windows.Graphics.Capture (WGC), P1.3.
//
// POR QUE EXISTE: o caminho do Chromium copia cada quadro para a CPU e passa
// pelo canvas do renderer (P-02). Aqui o quadro chega como textura D3D11 no
// dispositivo do P1.2 e e copiado para uma textura propria NA GPU
// (CopySubresourceRegion), soltando o buffer do pool na hora; nada desce para
// a CPU.
//
// O FrameArrived chega numa thread do sistema (pool free-threaded). O teto de
// FPS e por prazo: cada quadro aceito empurra o prazo do proximo em 1/fps,
// pelo carimbo do proprio quadro (SystemRelativeTime), e a media nunca passa
// do teto. O MinUpdateInterval do
// Windows 11 24H2 nao e usado: com o jogo exatamente no teto ele poderia
// descartar quadros por jitter, e o descarte aqui ja e barato (o quadro
// recusado nem e copiado).
//
// Fora do Windows nao ha captura: Iniciar() devolve 0 e as metricas ficam
// nulas, para o esqueleto continuar testavel no Linux.

// Codigo de saida quando a captura WGC nao sobe (ver main.cc).
constexpr int kSaidaSemCaptura = 6;

// Contadores lidos pelo laco de metricas, uma vez por segundo.
struct ContagemCaptura {
  std::uint64_t aceitos = 0;          // quadros copiados para a textura propria
  std::uint64_t chegados = 0;         // quadros entregues pelo WGC (inclui os acima do teto)
  std::uint64_t redimensionamentos = 0;
  int largura = 0, altura = 0;        // tamanho do conteudo do ultimo quadro aceito
  double idadeMs = -1;                // idade do ultimo quadro aceito agora, -1 = nenhum ainda
  bool origemFechada = false;         // a janela (ou o monitor) deixou de existir
};

class Captura {
 public:
  Captura();
  ~Captura();
  Captura(const Captura&) = delete;
  Captura& operator=(const Captura&) = delete;

  // Cria o item de captura da origem, o pool e a sessao, e comeca. Em falha
  // devolve kSaidaSemCaptura (ou kSaidaOrigemInexistente) e preenche `erro`.
  int Iniciar(const Dispositivo& dispositivo, const Argumentos& args, std::string* erro);

  // Para a sessao e solta o pool. Chamado tambem pelo destrutor.
  void Parar();

  bool Ativa() const;
  ContagemCaptura Ler() const;

#ifdef _WIN32
  // Entrega do ultimo quadro a quem converte (P1.4), em outra thread.
  struct Quadro {
    Microsoft::WRL::ComPtr<ID3D11Texture2D> textura;  // segura a textura mesmo se o anel for recriado
    std::uint64_t seq = 0;                            // numero do quadro aceito (1, 2, ...)
    int largura = 0, altura = 0;
  };
  // Espera ate `esperaMs` por um quadro com seq > `depoisDe`. Se vier, marca a
  // vaga do anel como em uso (a captura nao escreve nela) ate SoltarQuadro().
  // Sempre o MAIS NOVO: quadros intermediarios ficam para tras (descartados).
  bool PegarQuadro(std::uint64_t depoisDe, int esperaMs, Quadro* q);
  void SoltarQuadro();
#endif

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
