#pragma once

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

// Envio UDP do video nativo pelo golive-media (P2.6).
// Contrato: docs/superpowers/specs/2026-11-25-protocolo-video-nativo.md, secoes 4-9.
//
// Uma thread propria, com um socket por familia (IPv4/IPv6) numa porta efemera (9.2). Cada sessao
// e um receptor (1:1 por sessao, varias sessoes ao mesmo tempo), adicionada e tirada pelo stdin
// (main do Electron, que combina a sessao pela sinalizacao, 9.3):
//   - OLA a cada 250 ms ate o primeiro OLA de volta, depois a cada 1 s e na hora quando a pausa
//     muda (5.6). Nada de VIDEO antes do OLA de volta; o primeiro quadro de cada sessao e keyframe.
//   - Cada quadro do encoder vai a cada sessao ativa com numeracao propria, fragmentado com FEC
//     (pacote.h), posto para sair no ritmo da taxa alvo (ritmo.h) e guardado no BufferReenvio
//     (reenvio.h) na hora de sair.
//   - Sentido de volta verificado (tamanho, magia, versao, sessao, HMAC, VOLTA, sequencia):
//     NACK -> reenvio; PEDIR_KEYFRAME -> keyframe no encoder (1 a cada 500 ms por sessao);
//     RELATORIO -> linha de evento no stdout (o controle de taxa mora no main, taxa.js);
//     OLA -> sessao ativa; TCHAU -> fim.
//   - 5 s sem pacote autenticado de volta: TCHAU motivo 5 e fim (5.8).
// A janela de replay do sentido de volta aceita so sequencia crescente (subconjunto mais estrito
// da 8.4; a volta e de pouco trafego e um NACK reordenado perdido so atrasa um reenvio).
//
// Fora do Windows: Iniciar() falha com erro (sem rede no esqueleto portavel).

struct ContagemRede {
  int sessoes = 0;            // em andamento (com ou sem OLA de volta)
  int ativas = 0;             // com OLA de volta
  std::uint64_t bytes = 0;    // datagramas de ida mandados (todas as sessoes)
  std::uint64_t quadros = 0;  // quadros mandados (soma das sessoes)
  std::uint64_t reenviados = 0;
  std::uint64_t nacks = 0;
  std::uint64_t pedidosKeyframe = 0;
  std::uint64_t grandes = 0;       // quadros acima de MAX_FRAGMENTOS (6.2), nao mandados
  std::uint64_t descartadosFila = 0;  // quadros do encoder que a thread nao alcancou
  std::uint64_t voltaInvalidos = 0;   // datagramas de volta recusados na verificacao
};

class Enviador {
 public:
  // `emitir`: uma linha JSON de evento para o stdout (sem '\n'). `pedirKeyframe`: o encoder deve
  // mandar um IDR no proximo quadro. `kbpsAlvo`: taxa atual (teto de reenvio, 5.3).
  Enviador(std::function<void(const std::string&)> emitir, std::function<void()> pedirKeyframe,
           const std::atomic<int>* kbpsAlvo);
  ~Enviador();
  Enviador(const Enviador&) = delete;
  Enviador& operator=(const Enviador&) = delete;

  bool Iniciar(std::string* erro);
  // TCHAU motivo 1 a todas as sessoes e para a thread.
  void Parar();

  // Comandos do stdin; validos de qualquer thread. Erros de argumento voltam em `erro`.
  bool AdicionarSessao(std::uint32_t sessao, const std::string& chaveHex, const std::string& destino, int fecN,
                       std::string* erro);
  bool FimSessao(std::uint32_t sessao, int motivo, std::string* erro);
  void Pausar(bool pausado);

  // Um quadro do encoder (Annex B). Copiado para a fila da thread; nunca bloqueia o encoder.
  void Quadro(const std::uint8_t* dados, std::size_t tam, bool keyframe);

  ContagemRede Ler() const;
  // Ja recebeu alguma sessao (a metrica "rede" sai null ate la).
  bool Usada() const;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

// JSON do campo "rede" da linha de metricas, ou "null" sem nenhuma sessao ate agora.
std::string RedeParaJson(const ContagemRede& c, bool usada);

// Le "ip:porta" (IPv4, IPv6 com ou sem colchetes, IPv4 mapeado em IPv6 vira IPv4). Exposto para
// teste. false se nao der para entender.
bool SepararDestino(const std::string& destino, std::string* ip, int* porta, bool* ipv6);
