#pragma once

#include <cstdint>
#include <string>

#include "args.h"

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d3d11.h>
#include <wrl/client.h>
#endif

// Dispositivo D3D11 do golive-media (P1.2).
//
// POR QUE EXISTE: a captura (P1.3), a conversao (P1.4) e o encoder (P1.5) tem
// de rodar na MESMA GPU em que o monitor capturado esta ligado, senao cada
// quadro atravessa o barramento entre placas. Ha PCs com duas GPUs iguais
// (P-07), entao o adaptador e escolhido pelo monitor (HMONITOR -> saida DXGI
// -> adaptador), nunca o adaptador 0.
//
// O dispositivo sai com:
//   - VIDEO_SUPPORT (o ID3D11VideoProcessor do P1.4 exige) e BGRA_SUPPORT (WGC);
//   - prioridade de thread de GPU 7 (IDXGIDevice::SetGPUThreadPriority);
//   - classe de agendamento do processo (D3DKMT, a mesma do app, D-01),
//     conforme --prioridade-gpu (padrao high; off nao mexe);
//   - protecao multithread ligada: o FrameArrived do WGC chega em outra thread.
//
// Fora do Windows nao ha dispositivo: Criar() devolve ok sem nada, para o
// esqueleto continuar testavel no Linux.

// Codigos de saida do processo ligados a este passo (ver main.cc).
constexpr int kSaidaOrigemInexistente = 4;
constexpr int kSaidaSemDispositivo = 5;

struct InfoDispositivo {
  bool existe = false;        // false fora do Windows
  std::string adaptador;      // DXGI_ADAPTER_DESC1::Description, UTF-8
  std::uint64_t luid = 0;     // (HighPart << 32) | LowPart
  int monitores = 0;          // quantos monitores o Windows enumerou
  int nivel = 0;              // D3D_FEATURE_LEVEL (ex: 0xb100)
  int prioridadeGpu = -1;     // classe D3DKMT lida de volta, -1 = nao lida
  int threadGpu = -100;       // GetGPUThreadPriority, -100 = nao lida
  bool multithread = false;   // SetMultithreadProtected(TRUE) aplicado
};

class Dispositivo {
 public:
  // Escolhe o adaptador da origem, cria o dispositivo e aplica as
  // prioridades. Em falha devolve o codigo de saida (4 ou 5) e preenche
  // `erro`; em sucesso devolve 0. Avisos nao fatais (prioridade recusada)
  // vao direto ao stderr.
  int Criar(const Argumentos& args, std::string* erro);

  const InfoDispositivo& Info() const { return info_; }

#ifdef _WIN32
  ID3D11Device* D3d() const { return d3d_.Get(); }
  ID3D11DeviceContext* Contexto() const { return contexto_.Get(); }
  HMONITOR Monitor() const { return monitor_; }  // monitor da origem (o da janela: o mais proximo)
#endif

 private:
  InfoDispositivo info_;
#ifdef _WIN32
  Microsoft::WRL::ComPtr<ID3D11Device> d3d_;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> contexto_;
  HMONITOR monitor_ = nullptr;
#endif
};

// JSON do campo "gpu" da linha de metricas: objeto, ou "null" sem dispositivo.
std::string InfoParaJson(const InfoDispositivo& info);

// Uma linha JSON com os monitores na ordem do --monitor, retangulo em pixels
// fisicos. Fora do Windows, lista vazia. Exemplo:
//   {"monitores":[{"indice":0,"nome":"\\\\.\\DISPLAY1","x":0,"y":0,"largura":1920,"altura":1080,"principal":true}]}
std::string ListarMonitoresJson();
