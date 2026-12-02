#include "dispositivo.h"

#include <cstdio>
#include <iterator>
#include <string>

#ifdef _WIN32
#include <d3d10.h>  // ID3D10Multithread (tambem implementado pelo dispositivo D3D11)
#include <dxgi1_2.h>

#include <vector>

#include "../src/gpu_priority.h"
#endif

namespace {

// Escapa para dentro de uma string JSON (aspas, barra, controles).
std::string EscaparJson(const std::string& s) {
  std::string r;
  r.reserve(s.size() + 2);
  for (const unsigned char c : s) {
    if (c == '"' || c == '\\') {
      r += '\\';
      r += static_cast<char>(c);
    } else if (c < 0x20) {
      char buf[8];
      std::snprintf(buf, sizeof buf, "\\u%04x", c);
      r += buf;
    } else {
      r += static_cast<char>(c);
    }
  }
  return r;
}

#ifdef _WIN32

using Microsoft::WRL::ComPtr;

// Prioridade de thread de GPU pedida ao DXGI: o teto (-7..7), como OBS e Sunshine.
constexpr INT kThreadGpu = 7;

BOOL CALLBACK ColetarMonitor(HMONITOR m, HDC, LPRECT, LPARAM p) {
  reinterpret_cast<std::vector<HMONITOR>*>(p)->push_back(m);
  return TRUE;
}

std::string Utf8(const wchar_t* w) {
  const int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
  if (n <= 1) return std::string();
  std::string s(static_cast<size_t>(n - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, w, -1, s.data(), n, nullptr, nullptr);
  return s;
}

std::string Hex(long v) {
  char buf[16];
  std::snprintf(buf, sizeof buf, "0x%08lx", static_cast<unsigned long>(v));
  return buf;
}

// Adaptador que tem uma saida ligada a `monitor`. nullptr se nenhum tiver
// (sessao remota, monitor desligado no meio do caminho).
ComPtr<IDXGIAdapter1> AdaptadorDoMonitor(IDXGIFactory1* fabrica, HMONITOR monitor) {
  ComPtr<IDXGIAdapter1> adaptador;
  for (UINT i = 0; fabrica->EnumAdapters1(i, adaptador.ReleaseAndGetAddressOf()) != DXGI_ERROR_NOT_FOUND; ++i) {
    ComPtr<IDXGIOutput> saida;
    for (UINT j = 0; adaptador->EnumOutputs(j, saida.ReleaseAndGetAddressOf()) != DXGI_ERROR_NOT_FOUND; ++j) {
      DXGI_OUTPUT_DESC desc;
      if (SUCCEEDED(saida->GetDesc(&desc)) && desc.Monitor == monitor) return adaptador;
    }
  }
  return nullptr;
}

#endif  // _WIN32

}  // namespace

#ifdef _WIN32

int Dispositivo::Criar(const Argumentos& args, std::string* erro) {
  // 1. Origem -> HMONITOR.
  std::vector<HMONITOR> monitores;
  EnumDisplayMonitors(nullptr, nullptr, ColetarMonitor, reinterpret_cast<LPARAM>(&monitores));
  info_.monitores = static_cast<int>(monitores.size());

  if (args.origem == TipoOrigem::kJanela) {
    const HWND janela = reinterpret_cast<HWND>(static_cast<uintptr_t>(args.janela));
    if (!IsWindow(janela)) {
      *erro = "janela inexistente: " + std::to_string(args.janela);
      return kSaidaOrigemInexistente;
    }
    monitor_ = MonitorFromWindow(janela, MONITOR_DEFAULTTONEAREST);
  } else {
    if (args.monitor >= info_.monitores) {
      *erro = "monitor " + std::to_string(args.monitor) + " inexistente (ha " + std::to_string(info_.monitores) +
              ")";
      return kSaidaOrigemInexistente;
    }
    monitor_ = monitores[static_cast<size_t>(args.monitor)];
  }

  // 2. HMONITOR -> adaptador DXGI (P-07: nunca assumir o adaptador 0).
  ComPtr<IDXGIFactory1> fabrica;
  HRESULT hr = CreateDXGIFactory1(IID_PPV_ARGS(&fabrica));
  if (FAILED(hr)) {
    *erro = "CreateDXGIFactory1 falhou (" + Hex(hr) + ")";
    return kSaidaSemDispositivo;
  }
  ComPtr<IDXGIAdapter1> adaptador = AdaptadorDoMonitor(fabrica.Get(), monitor_);
  if (!adaptador) {
    std::fputs("golive-media: aviso: o monitor da origem nao aparece em nenhum adaptador DXGI; usando o adaptador 0\n",
               stderr);
    if (FAILED(fabrica->EnumAdapters1(0, &adaptador))) {
      *erro = "nenhum adaptador DXGI";
      return kSaidaSemDispositivo;
    }
  }
  DXGI_ADAPTER_DESC1 desc{};
  adaptador->GetDesc1(&desc);
  info_.adaptador = Utf8(desc.Description);
  info_.luid = (static_cast<std::uint64_t>(static_cast<std::uint32_t>(desc.AdapterLuid.HighPart)) << 32) |
               desc.AdapterLuid.LowPart;

  // 3. Classe de agendamento do processo antes de criar o dispositivo, para os
  // contextos de GPU ja nascerem nela. ABOVE_NORMAL na CPU, como o app faz.
  if (args.prioridadeGpu != PrioridadeGpu::kOff) {
    const int classe = args.prioridadeGpu == PrioridadeGpu::kRealtime ? kGpuPriorityRealtime : kGpuPriorityHigh;
    const GpuPriorityResult r = SetProcessGpuPriority(0, classe, ABOVE_NORMAL_PRIORITY_CLASS);
    if (r.status != 0) {
      std::fprintf(stderr, "golive-media: aviso: prioridade de GPU recusada (status %s)\n", Hex(r.status).c_str());
    }
    if (!r.cpuApplied) {
      std::fprintf(stderr, "golive-media: aviso: prioridade de CPU recusada (win32=%lu)\n", r.win32Error);
    }
  }

  // 4. Dispositivo no adaptador escolhido (com adaptador explicito o tipo
  // tem de ser UNKNOWN).
  const D3D_FEATURE_LEVEL niveis[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
  const UINT flags = D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT;
  D3D_FEATURE_LEVEL obtido{};
  hr = D3D11CreateDevice(adaptador.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, flags, niveis,
                         static_cast<UINT>(std::size(niveis)), D3D11_SDK_VERSION, &d3d_, &obtido, &contexto_);
  if (FAILED(hr)) {
    *erro = "D3D11CreateDevice falhou em \"" + info_.adaptador + "\" (" + Hex(hr) + ")";
    return kSaidaSemDispositivo;
  }
  info_.existe = true;
  info_.nivel = static_cast<int>(obtido);

  // 5. Prioridade da thread de GPU deste dispositivo.
  ComPtr<IDXGIDevice> dxgi;
  if (SUCCEEDED(d3d_.As(&dxgi))) {
    if (args.prioridadeGpu != PrioridadeGpu::kOff) {
      hr = dxgi->SetGPUThreadPriority(kThreadGpu);
      if (FAILED(hr)) {
        std::fprintf(stderr, "golive-media: aviso: SetGPUThreadPriority(%d) falhou (%s)\n", kThreadGpu,
                     Hex(hr).c_str());
      }
    }
    INT lida = 0;
    if (SUCCEEDED(dxgi->GetGPUThreadPriority(&lida))) info_.threadGpu = lida;
  }

  // 6. A captura entrega quadros em outra thread; o contexto imediato passa
  // a ter trava interna.
  ComPtr<ID3D10Multithread> mt;
  if (SUCCEEDED(d3d_.As(&mt))) {
    mt->SetMultithreadProtected(TRUE);
    info_.multithread = mt->GetMultithreadProtected() != FALSE;
  }

  info_.prioridadeGpu = GetOwnGpuPriority();
  return 0;
}

std::string ListarMonitoresJson() {
  std::vector<HMONITOR> monitores;
  EnumDisplayMonitors(nullptr, nullptr, ColetarMonitor, reinterpret_cast<LPARAM>(&monitores));
  std::string s = "{\"monitores\":[";
  for (size_t i = 0; i < monitores.size(); ++i) {
    MONITORINFOEXW mi{};
    mi.cbSize = sizeof mi;
    if (!GetMonitorInfoW(monitores[i], &mi)) continue;
    const RECT& r = mi.rcMonitor;
    if (s.back() != '[') s += ',';
    s += "{\"indice\":" + std::to_string(i);
    s += ",\"nome\":\"" + EscaparJson(Utf8(mi.szDevice)) + "\"";
    s += ",\"x\":" + std::to_string(r.left) + ",\"y\":" + std::to_string(r.top);
    s += ",\"largura\":" + std::to_string(r.right - r.left) + ",\"altura\":" + std::to_string(r.bottom - r.top);
    s += ",\"principal\":" + std::string((mi.dwFlags & MONITORINFOF_PRIMARY) ? "true" : "false") + "}";
  }
  s += "]}";
  return s;
}

#else  // !_WIN32

int Dispositivo::Criar(const Argumentos&, std::string*) { return 0; }

std::string ListarMonitoresJson() { return "{\"monitores\":[]}"; }

#endif

std::string InfoParaJson(const InfoDispositivo& info) {
  if (!info.existe) return "null";
  char luid[24];
  std::snprintf(luid, sizeof luid, "%016llx", static_cast<unsigned long long>(info.luid));
  char nivel[16];
  std::snprintf(nivel, sizeof nivel, "%x", static_cast<unsigned>(info.nivel));
  std::string s = "{\"adaptador\":\"" + EscaparJson(info.adaptador) + "\"";
  s += ",\"luid\":\"" + std::string(luid) + "\"";
  s += ",\"nivel\":\"" + std::string(nivel) + "\"";
  s += ",\"monitores\":" + std::to_string(info.monitores);
  s += ",\"prioridade\":" + std::to_string(info.prioridadeGpu);
  s += ",\"thread\":" + std::to_string(info.threadGpu);
  s += ",\"multithread\":" + std::string(info.multithread ? "true" : "false");
  s += "}";
  return s;
}
