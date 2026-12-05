#pragma once

#include <cstdint>
#include <string>

// Argumentos de linha de comando do golive-media.
//
//   golive-media (--janela <hwnd> | --monitor <indice>) [--fps N] [--kbps N]
//                [--saida arquivo.h264] [--segundos N] [--prioridade-gpu off|high|realtime]
//                [--altura N] [--quadro-nv12 arquivo.yuv]
//   golive-media --gerar-vetores
//   golive-media --listar-monitores
//
// Sem nenhuma origem, assume o monitor 0. O indice do --monitor segue a ordem
// do EnumDisplayMonitors (a mesma do --listar-monitores).

enum class TipoOrigem { kMonitor, kJanela };

// Classe de agendamento de GPU do proprio processo (P1.2). off = nao mexe;
// high e realtime seguem o GOLIVE_PRIORIDADE_GPU do app (D-01, P-09).
enum class PrioridadeGpu { kOff, kHigh, kRealtime };

struct Argumentos {
  TipoOrigem origem = TipoOrigem::kMonitor;
  std::uint64_t janela = 0;  // HWND, so quando origem == kJanela
  int monitor = 0;           // indice, so quando origem == kMonitor
  int fps = 60;
  int kbps = 6000;
  std::string saida;         // vazio = sem arquivo
  int segundos = 0;          // 0 = roda ate `parar`/EOF no stdin
  PrioridadeGpu prioridadeGpu = PrioridadeGpu::kHigh;
  int altura = 0;            // altura da saida NV12 (P1.4); 0 = a da origem. Nunca aumenta.
  std::string quadroNv12;    // grava o ultimo quadro NV12 aqui ao sair (conferencia)
};

// kGerarVetores: `--gerar-vetores` sozinho, modo de teste do pacote (pacote_vetores.h).
// kListarMonitores: `--listar-monitores` sozinho (ver main.cc).
// kTestarAnnexB: `--testar-annexb` sozinho, autoteste do annexb.cc.
// kTestarRitmo: `--testar-ritmo` sozinho, autoteste do ritmo.cc.
enum class ResultadoArgs { kOk, kAjuda, kErro, kGerarVetores, kListarMonitores, kTestarAnnexB, kTestarRitmo };

// Preenche `out`. Em kErro, `erro` traz a mensagem para o stderr.
ResultadoArgs LerArgumentos(int argc, char** argv, Argumentos* out, std::string* erro);

// Texto de uso, para --ajuda e para erros.
const char* TextoDeUso();
