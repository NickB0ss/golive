#include "captura.h"

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <mutex>

#ifdef _WIN32
#include <unknwn.h>  // antes do winrt/base.h: liga o suporte a interfaces COM classicas

#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/base.h>

// APIs que so existem nos SDKs novos. O build local usa o 10.0.26100; o
// runner do CI pode trazer outro, e sem a guarda o exe nao compila la. Em
// tempo de execucao o ApiInformation ainda confere se o Windows tem a API.
#if defined(NTDDI_WIN10_CO) && defined(WDK_NTDDI_VERSION) && WDK_NTDDI_VERSION >= NTDDI_WIN10_CO
#define GOLIVE_WGC_SEM_MOLDURA 1  // IsBorderRequired, GraphicsCaptureAccess
#endif
#if defined(NTDDI_WIN11_GE) && defined(WDK_NTDDI_VERSION) && WDK_NTDDI_VERSION >= NTDDI_WIN11_GE
#define GOLIVE_WGC_INTERVALO 1  // MinUpdateInterval
#endif
#endif

#ifdef _WIN32

namespace {

namespace wgc = winrt::Windows::Graphics::Capture;
namespace wd3d = winrt::Windows::Graphics::DirectX::Direct3D11;
using winrt::Windows::Foundation::Metadata::ApiInformation;
using winrt::Windows::Graphics::SizeInt32;
using winrt::Windows::Graphics::DirectX::DirectXPixelFormat;

constexpr DirectXPixelFormat kFormato = DirectXPixelFormat::B8G8R8A8UIntNormalized;
constexpr int kBuffersPool = 2;
constexpr std::int64_t kTicksPorSegundo = 10'000'000;  // TimeSpan: unidades de 100 ns

// Agora no mesmo relogio do SystemRelativeTime do quadro (QPC em 100 ns).
std::int64_t AgoraTicks() {
  static const std::int64_t freq = [] {
    LARGE_INTEGER f;
    QueryPerformanceFrequency(&f);
    return f.QuadPart;
  }();
  LARGE_INTEGER c;
  QueryPerformanceCounter(&c);
  return (c.QuadPart / freq) * kTicksPorSegundo + (c.QuadPart % freq) * kTicksPorSegundo / freq;
}

std::string Hex(long v) {
  char buf[16];
  std::snprintf(buf, sizeof buf, "0x%08lx", static_cast<unsigned long>(v));
  return buf;
}

std::string Mensagem(const winrt::hresult_error& e) {
  return Hex(e.code()) + " " + winrt::to_string(e.message());
}

}  // namespace

struct Captura::Impl {
  ID3D11Device* d3d = nullptr;
  ID3D11DeviceContext* contexto = nullptr;
  // Janela capturada, ou nullptr para monitor. O GraphicsCaptureItem::Closed
  // nao chega sem um laco de mensagens (este exe nao tem um), entao o Ler()
  // confere IsWindow a cada leitura.
  HWND janela = nullptr;
  wd3d::IDirect3DDevice dispositivoWinrt{nullptr};
  wgc::GraphicsCaptureItem item{nullptr};
  wgc::Direct3D11CaptureFramePool pool{nullptr};
  wgc::GraphicsCaptureSession sessao{nullptr};
  wgc::Direct3D11CaptureFramePool::FrameArrived_revoker revQuadro;
  wgc::GraphicsCaptureItem::Closed_revoker revFechado;

  // Tudo abaixo so com `mtx`. O FrameArrived segura a trava o tempo todo, e
  // o Parar tambem: assim ele nunca solta texturas no meio de uma copia.
  mutable std::mutex mtx;
  bool ativa = false;
  SizeInt32 tamanhoPool{};
  // Anel de texturas proprias. A conversao (P1.4) le a `ultima` e marca
  // `emUso`; a copia vai para a vaga que nao e nenhuma das duas, entao com 3
  // ha sempre uma livre. A ordem na GPU fica garantida pelo contexto imediato
  // unico (protegido para varias threads, P1.2): a conversao submetida antes
  // de uma copia nova le o conteudo antigo.
  static constexpr int kAnel = 3;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> anel[kAnel];
  int ultima = -1;
  int emUso = -1;
  std::uint64_t seqUltima = 0;
  std::condition_variable novoQuadro;
  // Teto de FPS: prazo do proximo quadro aceito, em ticks (ver AoQuadro).
  std::int64_t intervalo = 0;
  std::int64_t proximo = -1;
  // Hora (AgoraTicks) em que o ultimo quadro aceito foi copiado. Nao e o
  // SystemRelativeTime: ele marca o vblank alvo do DWM e pode estar no futuro.
  std::int64_t copiadoEm = 0;
  ContagemCaptura cont;

  bool PrepararAnel(UINT largura, UINT altura) {
    D3D11_TEXTURE2D_DESC atual{};
    if (anel[0]) anel[0]->GetDesc(&atual);
    if (anel[0] && atual.Width == largura && atual.Height == altura) return true;
    D3D11_TEXTURE2D_DESC d{};
    d.Width = largura;
    d.Height = altura;
    d.MipLevels = 1;
    d.ArraySize = 1;
    d.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    d.SampleDesc.Count = 1;
    d.Usage = D3D11_USAGE_DEFAULT;
    // SHADER_RESOURCE: entrada do VideoProcessor (P1.4). RENDER_TARGET: deixa
    // o mesmo anel servir a um desenho por shader, se o P1.4 precisar.
    d.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
    for (auto& t : anel) {
      t.Reset();
      if (FAILED(d3d->CreateTexture2D(&d, nullptr, &t))) return false;
    }
    ultima = -1;
    return true;
  }

  void AoQuadro(const wgc::Direct3D11CaptureFramePool& origem, const winrt::Windows::Foundation::IInspectable&) {
    std::lock_guard<std::mutex> trava(mtx);
    if (!ativa) return;
    wgc::Direct3D11CaptureFrame quadro{nullptr};
    try {
      quadro = origem.TryGetNextFrame();
    } catch (const winrt::hresult_error&) {
      return;
    }
    if (!quadro) return;
    ++cont.chegados;

    const SizeInt32 conteudo = quadro.ContentSize();
    if (conteudo.Width <= 0 || conteudo.Height <= 0) return;  // janela minimizada
    // Janela redimensionada: recria o pool no tamanho novo e descarta este
    // quadro, que ainda veio no buffer antigo.
    if (conteudo.Width != tamanhoPool.Width || conteudo.Height != tamanhoPool.Height) {
      tamanhoPool = conteudo;
      ++cont.redimensionamentos;
      try {
        origem.Recreate(dispositivoWinrt, kFormato, kBuffersPool, tamanhoPool);
      } catch (const winrt::hresult_error& e) {
        std::fprintf(stderr, "golive-media: aviso: Recreate do pool falhou (%s)\n", Mensagem(e).c_str());
      }
      return;
    }

    // Teto de FPS por prazo: aceita se o quadro chegou ate meio intervalo
    // antes do prazo; cada aceito empurra o prazo um intervalo. A media nunca
    // passa do teto, e um jogo exatamente no teto com jitter nao perde
    // quadro (o que a divisao em fatias fixas fazia). Se a fonte ficou
    // parada, o prazo e trazido para o agora, para nao soltar rajada depois.
    const std::int64_t carimbo = quadro.SystemRelativeTime().count();
    if (proximo >= 0 && carimbo < proximo - intervalo / 2) return;
    if (proximo < 0 || proximo < carimbo - intervalo) proximo = carimbo;
    proximo += intervalo;

    winrt::com_ptr<ID3D11Texture2D> textura;
    try {
      auto acesso = quadro.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
      winrt::check_hresult(acesso->GetInterface(__uuidof(ID3D11Texture2D), textura.put_void()));
    } catch (const winrt::hresult_error&) {
      return;
    }
    D3D11_TEXTURE2D_DESC desc{};
    textura->GetDesc(&desc);
    const UINT largura = (std::min)(desc.Width, static_cast<UINT>(conteudo.Width));
    const UINT altura = (std::min)(desc.Height, static_cast<UINT>(conteudo.Height));
    if (!PrepararAnel(largura, altura)) return;

    int alvo = 0;
    while (alvo == ultima || alvo == emUso) ++alvo;
    const D3D11_BOX caixa{0, 0, 0, largura, altura, 1};
    contexto->CopySubresourceRegion(anel[alvo].Get(), 0, 0, 0, 0, textura.get(), 0, &caixa);
    ultima = alvo;
    copiadoEm = AgoraTicks();
    ++cont.aceitos;
    seqUltima = cont.aceitos;
    cont.largura = static_cast<int>(largura);
    cont.altura = static_cast<int>(altura);
    novoQuadro.notify_one();
    // Devolve o buffer ao pool ja (nos returns acima, o destrutor faz o mesmo).
    quadro.Close();
  }
};

Captura::Captura() : impl_(std::make_unique<Impl>()) {}

Captura::~Captura() { Parar(); }

int Captura::Iniciar(const Dispositivo& dispositivo, const Argumentos& args, std::string* erro) {
  Impl& s = *impl_;
  s.d3d = dispositivo.D3d();
  s.contexto = dispositivo.Contexto();
  s.intervalo = kTicksPorSegundo / args.fps;

  try {
    // MTA: o FrameArrived chega em thread do sistema e o .get() de uma
    // operacao assincrona nao pode rodar num STA.
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
  } catch (const winrt::hresult_error&) {
    // Apartamento ja iniciado (RPC_E_CHANGED_MODE): segue com o que ha.
  }

  try {
    if (!wgc::GraphicsCaptureSession::IsSupported()) {
      *erro = "Windows.Graphics.Capture nao suportado neste Windows";
      return kSaidaSemCaptura;
    }

    Microsoft::WRL::ComPtr<IDXGIDevice> dxgi;
    winrt::check_hresult(s.d3d->QueryInterface(IID_PPV_ARGS(&dxgi)));
    winrt::com_ptr<::IInspectable> inspecionavel;
    winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), inspecionavel.put()));
    s.dispositivoWinrt = inspecionavel.as<wd3d::IDirect3DDevice>();

    auto interop = winrt::get_activation_factory<wgc::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
    if (args.origem == TipoOrigem::kJanela) {
      const HWND janela = reinterpret_cast<HWND>(static_cast<uintptr_t>(args.janela));
      s.janela = janela;
      winrt::check_hresult(
          interop->CreateForWindow(janela, winrt::guid_of<wgc::GraphicsCaptureItem>(), winrt::put_abi(s.item)));
    } else {
      winrt::check_hresult(interop->CreateForMonitor(dispositivo.Monitor(), winrt::guid_of<wgc::GraphicsCaptureItem>(),
                                                     winrt::put_abi(s.item)));
    }

    s.tamanhoPool = s.item.Size();
    s.pool = wgc::Direct3D11CaptureFramePool::CreateFreeThreaded(s.dispositivoWinrt, kFormato, kBuffersPool,
                                                                 s.tamanhoPool);
    s.sessao = s.pool.CreateCaptureSession(s.item);

    const wchar_t* kSessao = L"Windows.Graphics.Capture.GraphicsCaptureSession";
    if (ApiInformation::IsPropertyPresent(kSessao, L"IsCursorCaptureEnabled")) {
      s.sessao.IsCursorCaptureEnabled(true);
    }
    // O padrao do Windows 11 24H2 e 16 ms: trava a entrega em ~55-60 fps
    // mesmo com o monitor a 164 Hz (medido em 01/12/2026). Metade do
    // intervalo pedido deixa o teto por prazo do AoQuadro decidir, sem perder
    // quadro de jogo exatamente no teto, e sem o DWM copiar para o pool todos
    // os quadros da tela (custo de GPU com o jogo saturando a placa).
#ifdef GOLIVE_WGC_INTERVALO
    if (ApiInformation::IsPropertyPresent(kSessao, L"MinUpdateInterval")) {
      s.sessao.MinUpdateInterval(winrt::Windows::Foundation::TimeSpan(s.intervalo / 2));
    }
#endif
    // Sem a moldura amarela (Windows 11). App nao empacotado recebe a
    // permissao sem dialogo; se for recusada, fica a moldura e segue.
#ifdef GOLIVE_WGC_SEM_MOLDURA
    if (ApiInformation::IsPropertyPresent(kSessao, L"IsBorderRequired")) {
      try {
        if (ApiInformation::IsTypePresent(L"Windows.Graphics.Capture.GraphicsCaptureAccess")) {
          wgc::GraphicsCaptureAccess::RequestAccessAsync(wgc::GraphicsCaptureAccessKind::Borderless).get();
        }
        s.sessao.IsBorderRequired(false);
      } catch (const winrt::hresult_error& e) {
        std::fprintf(stderr, "golive-media: aviso: sem captura sem moldura (%s)\n", Mensagem(e).c_str());
      }
    }
#endif

    s.revFechado = s.item.Closed(winrt::auto_revoke, [this](auto&&, auto&&) {
      std::lock_guard<std::mutex> trava(impl_->mtx);
      impl_->cont.origemFechada = true;
    });
    s.revQuadro = s.pool.FrameArrived(winrt::auto_revoke, [this](const auto& origem, const auto& arg) {
      impl_->AoQuadro(origem, arg);
    });

    {
      std::lock_guard<std::mutex> trava(s.mtx);
      s.ativa = true;
    }
    s.sessao.StartCapture();
  } catch (const winrt::hresult_error& e) {
    *erro = "captura WGC nao iniciou: " + Mensagem(e);
    Parar();
    return kSaidaSemCaptura;
  }
  return 0;
}

void Captura::Parar() {
  if (!impl_) return;
  Impl& s = *impl_;
  {
    std::lock_guard<std::mutex> trava(s.mtx);
    s.ativa = false;
  }
  s.novoQuadro.notify_all();
  s.revQuadro.revoke();
  s.revFechado.revoke();
  try {
    if (s.sessao) s.sessao.Close();
    if (s.pool) s.pool.Close();
  } catch (const winrt::hresult_error&) {
  }
  std::lock_guard<std::mutex> trava(s.mtx);
  s.sessao = nullptr;
  s.pool = nullptr;
  s.item = nullptr;
  for (auto& t : s.anel) t.Reset();
  s.ultima = -1;
  s.emUso = -1;
}

bool Captura::PegarQuadro(std::uint64_t depoisDe, int esperaMs, Quadro* q) {
  Impl& s = *impl_;
  std::unique_lock<std::mutex> trava(s.mtx);
  const bool veio = s.novoQuadro.wait_for(trava, std::chrono::milliseconds(esperaMs), [&] {
    return !s.ativa || (s.ultima >= 0 && s.seqUltima > depoisDe);
  });
  if (!veio || !s.ativa) return false;
  s.emUso = s.ultima;
  q->textura = s.anel[s.ultima];
  q->seq = s.seqUltima;
  q->largura = s.cont.largura;
  q->altura = s.cont.altura;
  return true;
}

void Captura::SoltarQuadro() {
  std::lock_guard<std::mutex> trava(impl_->mtx);
  impl_->emUso = -1;
}

bool Captura::Ativa() const {
  std::lock_guard<std::mutex> trava(impl_->mtx);
  return impl_->ativa;
}

ContagemCaptura Captura::Ler() const {
  std::lock_guard<std::mutex> trava(impl_->mtx);
  ContagemCaptura c = impl_->cont;
  if (impl_->janela && !IsWindow(impl_->janela)) c.origemFechada = true;
  if (c.aceitos > 0) c.idadeMs = static_cast<double>(AgoraTicks() - impl_->copiadoEm) / 10'000.0;
  return c;
}

#else  // !_WIN32

struct Captura::Impl {};

Captura::Captura() : impl_(std::make_unique<Impl>()) {}
Captura::~Captura() = default;
int Captura::Iniciar(const Dispositivo&, const Argumentos&, std::string*) { return 0; }
void Captura::Parar() {}
bool Captura::Ativa() const { return false; }
ContagemCaptura Captura::Ler() const { return ContagemCaptura{}; }

#endif
