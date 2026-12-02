#pragma once

#include <atomic>
#include <functional>
#include <string>

// Comandos recebidos pelo stdin (uma linha JSON por comando).
//
//   {"cmd":"keyframe"}            pede um quadro-chave no proximo quadro
//   {"cmd":"kbps","valor":6000}   muda a taxa-alvo
//   {"cmd":"parar"}               encerra com codigo 0
//   {"cmd":"sessao","sessao":N,"chave":"<64 hex>","destino":"ip:porta","fecN":10}
//                                 comeca a mandar para um receptor (P2.6, enviador.h)
//   {"cmd":"fim","sessao":N,"motivo":1}   encerra uma sessao (TCHAU com o motivo, 5.7)
//   {"cmd":"pausa","valor":1}     pausa (1) ou volta (0) o envio de video (Ctrl+Alt+P)

enum class TipoComando { kInvalido, kKeyframe, kKbps, kParar, kSessao, kFim, kPausa };

struct Comando {
  TipoComando tipo = TipoComando::kInvalido;
  long long valor = 0;  // kKbps e kPausa
  long long sessao = 0;  // kSessao e kFim
  long long fecN = 10;   // kSessao
  long long motivo = 1;  // kFim
  std::string chave;     // kSessao, 64 digitos hex
  std::string destino;   // kSessao, "ip:porta"
  std::string erro;     // motivo, quando kInvalido
};

// Parser minimo, so para o formato acima: um objeto plano com valores string
// ou numero. Nao e um parser JSON geral; chaves desconhecidas sao ignoradas.
Comando InterpretarLinha(const std::string& linha);

// Estado compartilhado entre a thread de controle e o laco principal.
struct Controle {
  std::atomic<bool> parar{false};
  std::atomic<bool> keyframePedido{false};  // consumido pelo encoder (P1.5)
  std::atomic<int>* kbps = nullptr;         // aponta para Metricas::kbpsAlvo
  // Sessao, fim e pausa (P2.6): repassados ao enviador. false + `erro` se recusar.
  std::function<bool(const Comando&, std::string* erro)> rede;
};

// Aplica um comando valido. Retorna false se `c` for invalido ou recusado; `erro` diz por que.
bool Aplicar(const Comando& c, Controle* ctl, std::string* erro = nullptr);

// Laco da thread de controle: le o stdin ate EOF ou `parar`. EOF = parar.
void LacoStdin(Controle* ctl);
