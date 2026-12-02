#pragma once

#include <atomic>
#include <string>

// Linha de metricas (uma por segundo, JSON no stdout).
//
// Os campos de captura/encode/rede entram nos passos P1.3 a P1.6; ate la ficam
// `null`. As chaves existem desde ja para o main do Electron poder fixar o formato.

struct Metricas {
  int fpsAlvo = 0;
  std::atomic<int> kbpsAlvo{0};
  // Preenchidos pelos modulos futuros; negativo = ainda nao medido.
  // captura: P1.3, encode: P1.5.
  double capturaFps = -1;   // quadros aceitos no ultimo segundo (ate o teto)
  double chegadaFps = -1;   // quadros entregues pelo WGC no ultimo segundo (sem teto)
  int largura = 0, altura = 0;
  double idadeMs = -1;      // idade do ultimo quadro aceito na hora da linha
  int redimensionamentos = -1;
  // conversao (P1.4): quadros convertidos no ultimo segundo e tempo de GPU de cada um.
  double conversaoFps = -1;
  double conversaoP50Ms = -1, conversaoP95Ms = -1;
  int saidaLargura = 0, saidaAltura = 0;
  long long descartados = -1;  // aceitos pela captura e nunca convertidos (total)
  // encode (P1.5)
  double encodeFps = -1;
  double encodeP50Ms = -1, encodeP95Ms = -1;
  double kbpsReais = -1;
  long long keyframes = -1, spsInseridos = -1, perdidos = -1, recriacoes = -1;
  std::string encoderNome;  // vazio = null
  // rede (P2.6): objeto de RedeParaJson, ou null antes da primeira sessao.
  std::string redeJson = "null";
  // Objeto JSON do dispositivo (P1.2, InfoParaJson), fixo depois da criacao.
  std::string gpuJson = "null";
};

// Monta a linha para o segundo `t` (sem o '\n').
std::string FormatarLinha(int t, const Metricas& m);

// Escreve no stdout com flush; serializado para nao misturar com outras threads.
void EscreverLinha(const std::string& linha);
