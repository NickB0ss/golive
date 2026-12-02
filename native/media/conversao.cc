#include "conversao.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <mutex>
#include <thread>
#include <vector>

#ifdef _WIN32
#include <d3d10.h>  // ID3D10Multithread::Enter/Leave
#include <d3d11_1.h>
#include <d3d11_4.h>  // ID3D11Fence, ID3D11DeviceContext4
#endif

void TamanhoDeSaida(int largura, int altura, int alturaPedida, int* saidaLargura, int* saidaAltura) {
  int l = largura, a = altura;
  if (alturaPedida > 0 && alturaPedida < altura && altura > 0) {
    a = alturaPedida;
    l = static_cast<int>(std::lround(static_cast<double>(largura) * alturaPedida / altura));
  }
  *saidaLargura = l & ~1;
  *saidaAltura = a & ~1;
}

namespace {

// Percentil por posicao mais proxima (sem interpolar), sobre `v` ordenado.
[[maybe_unused]] double Percentil(const std::vector<double>& v, double p) {
  if (v.empty()) return -1;
  const size_t n = v.size();
  size_t i = static_cast<size_t>(std::ceil(p * static_cast<double>(n)));
  if (i > 0) --i;
  return v[(std::min)(i, n - 1)];
}

}  // namespace

#ifdef _WIN32

using Microsoft::WRL::ComPtr;

namespace {

constexpr int kAnelNv12 = 4;    // saidas reaproveitadas (o encoder do P1.5 segura uma)
// Espera maxima pela GPU numa conversao. Passou disso, a amostra sai e o
// pipeline segue (a GPU travada aparece como conversao lenta nas metricas).
constexpr auto kEsperaMax = std::chrono::milliseconds(100);
constexpr int kVistasEntrada = 4;

std::string Hex(long v) {
  char buf[16];
  std::snprintf(buf, sizeof buf, "0x%08lx", static_cast<unsigned long>(v));
  return buf;
}

// Trava do dispositivo (a mesma que o D3D11 usa por dentro com a protecao
// multithread ligada). Segura a troca de processador e o Blt juntos, para a
// thread de captura nao usar o contexto no meio.
class TravaDispositivo {
 public:
  explicit TravaDispositivo(ID3D10Multithread* mt) : mt_(mt) {
    if (mt_) mt_->Enter();
  }
  ~TravaDispositivo() {
    if (mt_) mt_->Leave();
  }

 private:
  ID3D10Multithread* mt_;
};

}  // namespace

struct Conversor::Impl {
  ID3D11Device* d3d = nullptr;
  ID3D11DeviceContext* contexto = nullptr;
  ComPtr<ID3D10Multithread> mt;
  ComPtr<ID3D11VideoDevice> video;
  ComPtr<ID3D11VideoContext> videoContexto;
  ComPtr<ID3D11VideoContext1> videoContexto1;  // espacos de cor DXGI, quando ha
  int fps = 60;
  int alturaPedida = 0;

  // Estado do processador; so a thread de conversao mexe (e o Despejar, depois
  // que ela parou).
  int entradaL = 0, entradaA = 0, saidaL = 0, saidaA = 0;
  ComPtr<ID3D11VideoProcessorEnumerator> enumerador;
  ComPtr<ID3D11VideoProcessor> processador;
  ComPtr<ID3D11Texture2D> nv12[kAnelNv12];
  ComPtr<ID3D11VideoProcessorOutputView> vistasSaida[kAnelNv12];
  int proximaSaida = 0;
  int ultimaSaida = -1;
  struct VistaEntrada {
    ComPtr<ID3D11Texture2D> textura;  // segura o ponteiro: nao e reaproveitado enquanto esta aqui
    ComPtr<ID3D11VideoProcessorInputView> vista;
  };
  VistaEntrada vistasEntrada[kVistasEntrada];
  int proximaVista = 0;

  // Fim do Blt na GPU. Preferido: cerca (ID3D11Fence) + evento do Windows, que
  // acorda a thread na hora. Plano B: consulta EVENT com espera ativa, que
  // pode perder um quantum do agendador (~15 ms) a cada `yield`.
  ComPtr<ID3D11Fence> cerca;
  ComPtr<ID3D11DeviceContext4> contexto4;
  HANDLE eventoCerca = nullptr;
  UINT64 valorCerca = 0;
  ComPtr<ID3D11Query> evento;

  ~Impl() {
    if (eventoCerca) CloseHandle(eventoCerca);
  }

  // Lido pelo laco de metricas.
  std::mutex mtx;
  std::vector<double> amostras;
  ContagemConversao cont;

  void AplicarCores() {
    if (videoContexto1) {
      videoContexto1->VideoProcessorSetStreamColorSpace1(processador.Get(), 0, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
      videoContexto1->VideoProcessorSetOutputColorSpace1(processador.Get(),
                                                         DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
      return;
    }
    D3D11_VIDEO_PROCESSOR_COLOR_SPACE entrada{};
    entrada.RGB_Range = 0;     // 0-255
    entrada.YCbCr_Matrix = 1;  // BT.709
    D3D11_VIDEO_PROCESSOR_COLOR_SPACE saida{};
    saida.RGB_Range = 0;
    saida.YCbCr_Matrix = 1;
    saida.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
    videoContexto->VideoProcessorSetStreamColorSpace(processador.Get(), 0, &entrada);
    videoContexto->VideoProcessorSetOutputColorSpace(processador.Get(), &saida);
  }

  // (Re)cria o processador e as saidas para um par de tamanhos.
  bool Recriar(int el, int ea, int sl, int sa) {
    processador.Reset();
    enumerador.Reset();
    for (auto& v : vistasEntrada) v = VistaEntrada{};
    for (int i = 0; i < kAnelNv12; ++i) {
      vistasSaida[i].Reset();
      nv12[i].Reset();
    }
    ultimaSaida = -1;

    D3D11_VIDEO_PROCESSOR_CONTENT_DESC cd{};
    cd.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    cd.InputFrameRate = {static_cast<UINT>(fps), 1};
    cd.InputWidth = static_cast<UINT>(el);
    cd.InputHeight = static_cast<UINT>(ea);
    cd.OutputFrameRate = {static_cast<UINT>(fps), 1};
    cd.OutputWidth = static_cast<UINT>(sl);
    cd.OutputHeight = static_cast<UINT>(sa);
    cd.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
    if (FAILED(video->CreateVideoProcessorEnumerator(&cd, &enumerador))) return false;
    if (FAILED(video->CreateVideoProcessor(enumerador.Get(), 0, &processador))) return false;

    D3D11_TEXTURE2D_DESC d{};
    d.Width = static_cast<UINT>(sl);
    d.Height = static_cast<UINT>(sa);
    d.MipLevels = 1;
    d.ArraySize = 1;
    d.Format = DXGI_FORMAT_NV12;
    d.SampleDesc.Count = 1;
    d.Usage = D3D11_USAGE_DEFAULT;
    d.BindFlags = D3D11_BIND_RENDER_TARGET;  // saida do VideoProcessor
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC vd{};
    vd.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    for (int i = 0; i < kAnelNv12; ++i) {
      if (FAILED(d3d->CreateTexture2D(&d, nullptr, &nv12[i]))) return false;
      if (FAILED(video->CreateVideoProcessorOutputView(nv12[i].Get(), enumerador.Get(), &vd, &vistasSaida[i]))) {
        return false;
      }
    }

    videoContexto->VideoProcessorSetStreamFrameFormat(processador.Get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
    videoContexto->VideoProcessorSetStreamOutputRate(processador.Get(), 0, D3D11_VIDEO_PROCESSOR_OUTPUT_RATE_NORMAL,
                                                    FALSE, nullptr);
    // Sem realce, reducao de ruido etc. do driver: so cor e escala.
    videoContexto->VideoProcessorSetStreamAutoProcessingMode(processador.Get(), 0, FALSE);
    const RECT origem{0, 0, el, ea};
    const RECT destino{0, 0, sl, sa};
    videoContexto->VideoProcessorSetStreamSourceRect(processador.Get(), 0, TRUE, &origem);
    videoContexto->VideoProcessorSetStreamDestRect(processador.Get(), 0, TRUE, &destino);
    videoContexto->VideoProcessorSetOutputTargetRect(processador.Get(), TRUE, &destino);
    AplicarCores();

    entradaL = el;
    entradaA = ea;
    saidaL = sl;
    saidaA = sa;
    std::lock_guard<std::mutex> trava(mtx);
    cont.largura = sl;
    cont.altura = sa;
    return true;
  }

  ID3D11VideoProcessorInputView* VistaDe(ID3D11Texture2D* textura) {
    for (auto& v : vistasEntrada) {
      if (v.textura.Get() == textura) return v.vista.Get();
    }
    VistaEntrada& nova = vistasEntrada[proximaVista];
    proximaVista = (proximaVista + 1) % kVistasEntrada;
    nova = VistaEntrada{};
    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC vd{};
    vd.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    if (FAILED(video->CreateVideoProcessorInputView(textura, enumerador.Get(), &vd, &nova.vista))) return nullptr;
    nova.textura = textura;
    return nova.vista.Get();
  }
};

Conversor::Conversor() : impl_(std::make_unique<Impl>()) {}
Conversor::~Conversor() = default;

int Conversor::Iniciar(const Dispositivo& dispositivo, const Argumentos& args, std::string* erro) {
  Impl& s = *impl_;
  s.d3d = dispositivo.D3d();
  s.contexto = dispositivo.Contexto();
  s.fps = args.fps;
  s.alturaPedida = args.altura;
  HRESULT hr = s.d3d->QueryInterface(IID_PPV_ARGS(&s.video));
  if (SUCCEEDED(hr)) hr = s.contexto->QueryInterface(IID_PPV_ARGS(&s.videoContexto));
  if (FAILED(hr)) {
    *erro = "a GPU nao expoe ID3D11VideoDevice (" + Hex(hr) + ")";
    return kSaidaSemConversao;
  }
  s.videoContexto.As(&s.videoContexto1);  // opcional
  s.d3d->QueryInterface(IID_PPV_ARGS(&s.mt));

  // Suporte aos formatos, num tamanho qualquer (o real so se sabe no 1o quadro).
  D3D11_VIDEO_PROCESSOR_CONTENT_DESC cd{};
  cd.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
  cd.InputWidth = cd.OutputWidth = 1920;
  cd.InputHeight = cd.OutputHeight = 1080;
  cd.InputFrameRate = cd.OutputFrameRate = {static_cast<UINT>(args.fps), 1};
  cd.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
  ComPtr<ID3D11VideoProcessorEnumerator> e;
  UINT bgra = 0, nv12 = 0;
  if (FAILED(s.video->CreateVideoProcessorEnumerator(&cd, &e)) ||
      FAILED(e->CheckVideoProcessorFormat(DXGI_FORMAT_B8G8R8A8_UNORM, &bgra)) ||
      FAILED(e->CheckVideoProcessorFormat(DXGI_FORMAT_NV12, &nv12)) ||
      !(bgra & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT) || !(nv12 & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT)) {
    *erro = "o VideoProcessor da GPU nao converte BGRA -> NV12";
    return kSaidaSemConversao;
  }
  ComPtr<ID3D11Device5> d5;
  if (SUCCEEDED(s.d3d->QueryInterface(IID_PPV_ARGS(&d5))) &&
      SUCCEEDED(d5->CreateFence(0, D3D11_FENCE_FLAG_NONE, IID_PPV_ARGS(&s.cerca))) &&
      SUCCEEDED(s.contexto->QueryInterface(IID_PPV_ARGS(&s.contexto4)))) {
    s.eventoCerca = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  }
  if (!s.eventoCerca) {
    s.cerca.Reset();
    const D3D11_QUERY_DESC qd{D3D11_QUERY_EVENT, 0};
    if (FAILED(s.d3d->CreateQuery(&qd, &s.evento))) {
      std::fputs("golive-media: aviso: sem cerca nem consulta de evento; conversao sem tempo medido\n", stderr);
    }
  }
  return 0;
}

bool Conversor::Converter(ID3D11Texture2D* bgra, int largura, int altura) {
  Impl& s = *impl_;
  int sl = 0, sa = 0;
  TamanhoDeSaida(largura, altura, s.alturaPedida, &sl, &sa);
  if (sl < 2 || sa < 2) return false;

  using Relogio = std::chrono::steady_clock;
  const int alvo = s.proximaSaida;
  Relogio::time_point inicio;
  {
    TravaDispositivo trava(s.mt.Get());
    if (!s.processador || largura != s.entradaL || altura != s.entradaA || sl != s.saidaL || sa != s.saidaA) {
      if (!s.Recriar(largura, altura, sl, sa)) {
        s.processador.Reset();
        return false;
      }
    }
    ID3D11VideoProcessorInputView* entrada = s.VistaDe(bgra);
    if (!entrada) return false;

    D3D11_VIDEO_PROCESSOR_STREAM fluxo{};
    fluxo.Enable = TRUE;
    fluxo.pInputSurface = entrada;
    inicio = Relogio::now();
    const HRESULT hr =
        s.videoContexto->VideoProcessorBlt(s.processador.Get(), s.vistasSaida[alvo].Get(), 0, 1, &fluxo);
    if (FAILED(hr)) return false;
    if (s.cerca) {
      s.contexto4->Signal(s.cerca.Get(), ++s.valorCerca);
    } else if (s.evento) {
      s.contexto->End(s.evento.Get());
    }
    // Sem esperar o proximo flush do driver: a conversao entra na fila ja.
    s.contexto->Flush();
  }

  // Tempo da conversao = do envio do Blt ate a GPU sinalizar o evento. Nao
  // da para medir por timestamp: as consultas TIMESTAMP ficam na fila 3D e o
  // Blt roda no bloco de video, entre elas a GPU marca 0 ms (medido em
  // 01/12/2026). O numero inclui a espera na fila atras do jogo, que e
  // justamente o que importa. Espera fora da trava: a captura segue copiando.
  // O encoder (P1.5) precisaria da conversao pronta de qualquer jeito.
  if (s.cerca) {
    // Pede o aviso e dorme no evento: o kernel acorda a thread quando a GPU
    // passa da cerca, sem espera ativa nem quantum perdido.
    if (SUCCEEDED(s.cerca->SetEventOnCompletion(s.valorCerca, s.eventoCerca)) &&
        WaitForSingleObject(s.eventoCerca, static_cast<DWORD>(kEsperaMax.count())) == WAIT_OBJECT_0) {
      const double ms = std::chrono::duration<double, std::milli>(Relogio::now() - inicio).count();
      std::lock_guard<std::mutex> t(s.mtx);
      s.amostras.push_back(ms);
    }
  } else if (s.evento) {
    BOOL pronto = FALSE;
    HRESULT r = S_FALSE;
    while ((r = s.contexto->GetData(s.evento.Get(), &pronto, sizeof pronto, 0)) == S_FALSE) {
      if (Relogio::now() - inicio > kEsperaMax) break;
      std::this_thread::yield();
    }
    if (r == S_OK) {
      const double ms = std::chrono::duration<double, std::milli>(Relogio::now() - inicio).count();
      std::lock_guard<std::mutex> t(s.mtx);
      s.amostras.push_back(ms);
    }
  }

  s.ultimaSaida = alvo;
  s.proximaSaida = (alvo + 1) % kAnelNv12;
  std::lock_guard<std::mutex> t(s.mtx);
  ++s.cont.convertidos;
  return true;
}

ID3D11Texture2D* Conversor::UltimaSaida() const {
  return impl_->ultimaSaida >= 0 ? impl_->nv12[impl_->ultimaSaida].Get() : nullptr;
}

ContagemConversao Conversor::Ler() {
  Impl& s = *impl_;
  std::vector<double> v;
  ContagemConversao c;
  {
    std::lock_guard<std::mutex> trava(s.mtx);
    v.swap(s.amostras);
    c = s.cont;
  }
  std::sort(v.begin(), v.end());
  c.amostras = static_cast<int>(v.size());
  c.p50Ms = Percentil(v, 0.50);
  c.p95Ms = Percentil(v, 0.95);
  return c;
}

bool Conversor::DespejarUltima(const std::string& arquivo, std::string* erro) {
  Impl& s = *impl_;
  TravaDispositivo trava(s.mt.Get());
  if (s.ultimaSaida < 0) {
    *erro = "nenhum quadro convertido para despejar";
    return false;
  }
  ID3D11Texture2D* origem = s.nv12[s.ultimaSaida].Get();
  D3D11_TEXTURE2D_DESC d{};
  origem->GetDesc(&d);
  d.Usage = D3D11_USAGE_STAGING;
  d.BindFlags = 0;
  d.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
  ComPtr<ID3D11Texture2D> copia;
  HRESULT hr = s.d3d->CreateTexture2D(&d, nullptr, &copia);
  if (FAILED(hr)) {
    *erro = "textura de leitura NV12 falhou (" + Hex(hr) + ")";
    return false;
  }
  s.contexto->CopyResource(copia.Get(), origem);
  D3D11_MAPPED_SUBRESOURCE mapa{};
  hr = s.contexto->Map(copia.Get(), 0, D3D11_MAP_READ, 0, &mapa);
  if (FAILED(hr)) {
    *erro = "Map da textura NV12 falhou (" + Hex(hr) + ")";
    return false;
  }
  std::FILE* f = std::fopen(arquivo.c_str(), "wb");
  bool ok = f != nullptr;
  if (f) {
    const auto* base = static_cast<const unsigned char*>(mapa.pData);
    // NV12 mapeado: plano Y (Height linhas) e logo depois o UV (Height/2 linhas), mesmo RowPitch.
    for (UINT y = 0; ok && y < d.Height; ++y) ok = std::fwrite(base + y * mapa.RowPitch, 1, d.Width, f) == d.Width;
    const unsigned char* uv = base + static_cast<size_t>(mapa.RowPitch) * d.Height;
    for (UINT y = 0; ok && y < d.Height / 2; ++y) ok = std::fwrite(uv + y * mapa.RowPitch, 1, d.Width, f) == d.Width;
    ok = (std::fclose(f) == 0) && ok;
  }
  s.contexto->Unmap(copia.Get(), 0);
  if (!ok) *erro = "nao gravou " + arquivo;
  return ok;
}

#else  // !_WIN32

struct Conversor::Impl {};
Conversor::Conversor() : impl_(std::make_unique<Impl>()) {}
Conversor::~Conversor() = default;
int Conversor::Iniciar(const Dispositivo&, const Argumentos&, std::string*) { return 0; }
ContagemConversao Conversor::Ler() { return ContagemConversao{}; }
bool Conversor::DespejarUltima(const std::string&, std::string* erro) {
  *erro = "sem conversao fora do Windows";
  return false;
}

#endif
