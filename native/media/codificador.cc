#include "codificador.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <map>
#include <mutex>
#include <vector>

#include "annexb.h"

#ifdef _WIN32
#include <codecapi.h>
#include <icodecapi.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#endif

#ifdef _WIN32

using Microsoft::WRL::ComPtr;

namespace {

using Relogio = std::chrono::steady_clock;

constexpr int kMaxEmVoo = 2;
constexpr auto kEntradaPerdida = std::chrono::milliseconds(500);
constexpr auto kEsperaDreno = std::chrono::milliseconds(1000);

std::string Hex(long v) {
  char buf[16];
  std::snprintf(buf, sizeof buf, "0x%08lx", static_cast<unsigned long>(v));
  return buf;
}

std::string Utf8(const wchar_t* w) {
  const int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
  if (n <= 1) return std::string();
  std::string s(static_cast<size_t>(n - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, w, -1, s.data(), n, nullptr, nullptr);
  return s;
}

HRESULT DefinirUi4(ICodecAPI* api, const GUID& chave, UINT32 valor) {
  VARIANT v;
  VariantInit(&v);
  v.vt = VT_UI4;
  v.ulVal = valor;
  return api->SetValue(&chave, &v);
}

HRESULT DefinirBool(ICodecAPI* api, const GUID& chave, bool valor) {
  VARIANT v;
  VariantInit(&v);
  v.vt = VT_BOOL;
  v.boolVal = valor ? VARIANT_TRUE : VARIANT_FALSE;
  return api->SetValue(&chave, &v);
}

// Buffer de taxa (VBV) em bits: 250 ms do alvo. Limita quanto um quadro pesado (keyframe, cena
// nova) passa do alvo antes do encoder compensar.
UINT32 BufferDeTaxa(int kbps) { return static_cast<UINT32>(kbps) * 1000u / 4u; }

[[maybe_unused]] double Percentil(std::vector<double> v, double p) {
  if (v.empty()) return -1;
  std::sort(v.begin(), v.end());
  size_t i = static_cast<size_t>(std::ceil(p * static_cast<double>(v.size())));
  if (i > 0) --i;
  return v[(std::min)(i, v.size() - 1)];
}

// Procura os MFTs de encode H.264 de hardware do adaptador `luid`, na ordem de
// preferencia do sistema. O chamador libera cada IMFActivate e o vetor.
HRESULT ProcurarMfts(std::uint64_t luid, IMFActivate*** lista, UINT32* n) {
  ComPtr<IMFAttributes> filtro;
  HRESULT hr = MFCreateAttributes(&filtro, 1);
  if (FAILED(hr)) return hr;
  LUID l;
  l.LowPart = static_cast<DWORD>(luid & 0xffffffffu);
  l.HighPart = static_cast<LONG>(luid >> 32);
  hr = filtro->SetBlob(MFT_ENUM_ADAPTER_LUID, reinterpret_cast<const UINT8*>(&l), sizeof l);
  if (FAILED(hr)) return hr;
  MFT_REGISTER_TYPE_INFO entrada{MFMediaType_Video, MFVideoFormat_NV12};
  MFT_REGISTER_TYPE_INFO saida{MFMediaType_Video, MFVideoFormat_H264};
  return MFTEnum2(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, &entrada, &saida,
                  filtro.Get(), lista, n);
}

void SoltarLista(IMFActivate** lista, UINT32 n) {
  for (UINT32 i = 0; i < n; ++i) lista[i]->Release();
  CoTaskMemFree(lista);
}

}  // namespace

struct Codificador::Impl : public IMFAsyncCallback {
  // --- configuracao
  ID3D11Device* d3d = nullptr;
  std::uint64_t luid = 0;
  int fps = 60;
  int kbps = 6000;
  std::string nome;
  std::FILE* arquivo = nullptr;
  ComPtr<IMFDXGIDeviceManager> gerente;
  UINT tokenGerente = 0;
  bool mfIniciado = false;

  // --- encoder atual (so a thread do pipeline cria e destroi)
  ComPtr<IMFActivate> ativador;
  ComPtr<IMFTransform> mft;
  ComPtr<ICodecAPI> codec;
  ComPtr<IMFMediaEventGenerator> gerador;
  int largura = 0, altura = 0;
  int falhouL = 0, falhouA = 0;  // tamanho em que a criacao falhou: nao tenta de novo a cada quadro
  bool keyframePedido = false;
  int kbpsPedido = 0;  // 0 = nada a mudar

  // --- estado dividido com a thread de eventos do Media Foundation
  std::mutex mtx;
  std::condition_variable cv;
  int pedidos = 0;             // METransformNeedInput ainda nao atendidos
  bool eventoPendente = false;  // ha um BeginGetEvent em andamento
  bool drenado = false;
  bool parandoEventos = false;  // depois do dreno: nao pede mais eventos
  std::map<LONGLONG, Relogio::time_point> enviados;  // carimbo -> hora do ProcessInput
  GuardaParametros guarda;
  std::vector<double> amostras;
  ContagemEncode cont;
  bool avisouSaida = false;
  std::function<void(const std::uint8_t*, std::size_t, bool)> aoQuadro;  // definido antes do 1o quadro

  // IMFAsyncCallback. O objeto vive dentro do Codificador; a contagem de
  // referencias so precisa existir (o Encerrar espera o ultimo retorno antes
  // de qualquer coisa ser destruida).
  std::atomic<ULONG> refs{1};
  STDMETHODIMP QueryInterface(REFIID iid, void** p) override {
    if (iid == __uuidof(IUnknown) || iid == __uuidof(IMFAsyncCallback)) {
      *p = static_cast<IMFAsyncCallback*>(this);
      AddRef();
      return S_OK;
    }
    *p = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return ++refs; }
  STDMETHODIMP_(ULONG) Release() override { return --refs; }
  STDMETHODIMP GetParameters(DWORD*, DWORD*) override { return E_NOTIMPL; }
  STDMETHODIMP Invoke(IMFAsyncResult* resultado) override {
    AoEvento(resultado);
    return S_OK;
  }

  void AoEvento(IMFAsyncResult* resultado) {
    ComPtr<IMFMediaEvent> ev;
    const HRESULT hr = gerador->EndGetEvent(resultado, &ev);
    std::lock_guard<std::mutex> trava(mtx);
    eventoPendente = false;
    if (SUCCEEDED(hr)) {
      MediaEventType tipo = MEUnknown;
      ev->GetType(&tipo);
      if (tipo == METransformNeedInput) {
        ++pedidos;
      } else if (tipo == METransformHaveOutput) {
        Saida();
      } else if (tipo == METransformDrainComplete) {
        drenado = true;
        parandoEventos = true;
      }
      if (!parandoEventos && SUCCEEDED(gerador->BeginGetEvent(this, nullptr))) eventoPendente = true;
    }
    cv.notify_all();
  }

  // Le uma amostra de saida e grava. Com `mtx`.
  void Saida() {
    MFT_OUTPUT_STREAM_INFO info{};
    mft->GetOutputStreamInfo(0, &info);
    ComPtr<IMFSample> propria;
    MFT_OUTPUT_DATA_BUFFER saida{};
    if (!(info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES))) {
      ComPtr<IMFMediaBuffer> b;
      if (FAILED(MFCreateSample(&propria)) || FAILED(MFCreateMemoryBuffer(info.cbSize, &b))) return;
      propria->AddBuffer(b.Get());
      saida.pSample = propria.Get();
    }
    DWORD status = 0;
    const HRESULT hr = mft->ProcessOutput(0, 1, &saida, &status);
    if (saida.pEvents) saida.pEvents->Release();
    ComPtr<IMFSample> amostra;
    if (propria) {
      amostra = propria;
    } else {
      amostra.Attach(saida.pSample);  // o MFT entregou com uma referencia nossa
    }
    if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
      ComPtr<IMFMediaType> t;
      if (SUCCEEDED(mft->GetOutputAvailableType(0, 0, &t))) {
        mft->SetOutputType(0, t.Get(), 0);
        SemearDe(t.Get());
      }
      return;
    }
    if (FAILED(hr) || !amostra) {
      if (!avisouSaida) {
        std::fprintf(stderr, "golive-media: aviso: ProcessOutput falhou (%s)\n", Hex(hr).c_str());
        avisouSaida = true;
      }
      return;
    }

    LONGLONG carimbo = 0;
    if (SUCCEEDED(amostra->GetSampleTime(&carimbo))) {
      const auto it = enviados.find(carimbo);
      if (it != enviados.end()) {
        amostras.push_back(std::chrono::duration<double, std::milli>(Relogio::now() - it->second).count());
        enviados.erase(it);
      }
    }
    ComPtr<IMFMediaBuffer> buffer;
    if (FAILED(amostra->ConvertToContiguousBuffer(&buffer))) return;
    BYTE* p = nullptr;
    DWORD n = 0;
    if (FAILED(buffer->Lock(&p, nullptr, &n))) return;
    bool idr = false, inseriu = false;
    const std::vector<std::uint8_t> dados = guarda.Processar(p, n, &idr, &inseriu);
    buffer->Unlock();
    if (arquivo && !dados.empty()) std::fwrite(dados.data(), 1, dados.size(), arquivo);
    if (aoQuadro && !dados.empty()) aoQuadro(dados.data(), dados.size(), idr);
    ++cont.codificados;
    cont.bytes += dados.size();
    if (idr) ++cont.keyframes;
    if (inseriu) ++cont.spsInseridos;
  }

  void SemearDe(IMFMediaType* t) {
    UINT32 n = 0;
    if (FAILED(t->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &n)) || n == 0) return;
    std::vector<std::uint8_t> blob(n);
    if (SUCCEEDED(t->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, blob.data(), n, nullptr))) guarda.Semear(blob.data(), n);
  }

  bool ConfigurarCodec() {
    if (FAILED(mft.As(&codec))) {
      std::fputs("golive-media: aviso: o MFT nao expoe ICodecAPI; usando os padroes dele\n", stderr);
      return true;
    }
    struct {
      const char* nome;
      HRESULT hr;
    } r[] = {
        {"AVEncCommonRateControlMode=CBR",
         DefinirUi4(codec.Get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR)},
        {"AVEncCommonMeanBitRate", DefinirUi4(codec.Get(), CODECAPI_AVEncCommonMeanBitRate, kbps * 1000u)},
        // Rajada curta: buffer de taxa de 250 ms e maximo no alvo. Sem isto o NVENC passava de 13 a
        // 18 Mbps reais com alvo de 11-12 na 1a rodada de 2 PCs (02/12/2026), e a rede perdia.
        {"AVEncCommonBufferSize", DefinirUi4(codec.Get(), CODECAPI_AVEncCommonBufferSize, BufferDeTaxa(kbps))},
        {"AVEncCommonMaxBitRate", DefinirUi4(codec.Get(), CODECAPI_AVEncCommonMaxBitRate, kbps * 1000u)},
        {"AVLowLatencyMode", DefinirBool(codec.Get(), CODECAPI_AVLowLatencyMode, true)},
        // GOP longo (1 min): keyframe sai sob pedido, como no protocolo da Fase 2.
        {"AVEncMPVGOPSize", DefinirUi4(codec.Get(), CODECAPI_AVEncMPVGOPSize, static_cast<UINT32>(fps) * 60u)},
    };
    // Sem quadros B. O MFT da NVIDIA recusa a propriedade (E_INVALIDARG), mas
    // em baixa latencia nao gera B de qualquer jeito (has_b_frames=0 no
    // ffprobe, 01/12/2026); a bancada conferir-h264.js confere. Sem aviso.
    DefinirUi4(codec.Get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
    for (const auto& x : r) {
      if (FAILED(x.hr)) std::fprintf(stderr, "golive-media: aviso: %s recusado (%s)\n", x.nome, Hex(x.hr).c_str());
    }
    return true;
  }

  // O que a conversao do P1.4 produz: BT.709, faixa limitada. Declarado nos
  // tipos para o encoder escrever a VUI no SPS; sem ela o decodificador de quem
  // assiste (WebCodecs, P2.5) tem de adivinhar a matriz e a faixa.
  static void DeclararCor(IMFMediaType* t) {
    t->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
    t->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    t->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
    t->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
  }

  bool DefinirTipos(std::string* erro) {
    ComPtr<IMFMediaType> saida;
    MFCreateMediaType(&saida);
    saida->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    saida->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
    saida->SetUINT32(MF_MT_AVG_BITRATE, static_cast<UINT32>(kbps) * 1000u);
    MFSetAttributeSize(saida.Get(), MF_MT_FRAME_SIZE, static_cast<UINT32>(largura), static_cast<UINT32>(altura));
    MFSetAttributeRatio(saida.Get(), MF_MT_FRAME_RATE, static_cast<UINT32>(fps), 1);
    MFSetAttributeRatio(saida.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    saida->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    saida->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High);
    DeclararCor(saida.Get());
    HRESULT hr = mft->SetOutputType(0, saida.Get(), 0);
    if (FAILED(hr)) {
      saida->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Main);
      hr = mft->SetOutputType(0, saida.Get(), 0);
    }
    if (FAILED(hr)) {
      *erro = "SetOutputType H.264 recusado (" + Hex(hr) + ")";
      return false;
    }

    ComPtr<IMFMediaType> entrada;
    for (DWORD i = 0;; ++i) {
      ComPtr<IMFMediaType> t;
      hr = mft->GetInputAvailableType(0, i, &t);
      if (FAILED(hr)) break;
      GUID sub{};
      if (SUCCEEDED(t->GetGUID(MF_MT_SUBTYPE, &sub)) && sub == MFVideoFormat_NV12) {
        entrada = t;
        break;
      }
    }
    if (!entrada) {
      MFCreateMediaType(&entrada);
      entrada->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
      entrada->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    }
    MFSetAttributeSize(entrada.Get(), MF_MT_FRAME_SIZE, static_cast<UINT32>(largura), static_cast<UINT32>(altura));
    MFSetAttributeRatio(entrada.Get(), MF_MT_FRAME_RATE, static_cast<UINT32>(fps), 1);
    entrada->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    DeclararCor(entrada.Get());
    hr = mft->SetInputType(0, entrada.Get(), 0);
    if (FAILED(hr)) {
      *erro = "SetInputType NV12 recusado (" + Hex(hr) + ")";
      return false;
    }
    ComPtr<IMFMediaType> atual;
    if (SUCCEEDED(mft->GetOutputCurrentType(0, &atual))) SemearDe(atual.Get());
    return true;
  }

  bool Criar(int l, int a, std::string* erro) {
    IMFActivate** lista = nullptr;
    UINT32 n = 0;
    HRESULT hr = ProcurarMfts(luid, &lista, &n);
    if (FAILED(hr) || n == 0) {
      if (lista) SoltarLista(lista, n);
      *erro = "nenhum encoder H.264 de hardware no adaptador";
      return false;
    }
    ativador = lista[0];
    SoltarLista(lista, n);

    hr = ativador->ActivateObject(IID_PPV_ARGS(&mft));
    if (FAILED(hr)) {
      *erro = "ActivateObject do encoder falhou (" + Hex(hr) + ")";
      return false;
    }
    ComPtr<IMFAttributes> at;
    UINT32 assincrono = 0;
    if (SUCCEEDED(mft->GetAttributes(&at))) {
      at->GetUINT32(MF_TRANSFORM_ASYNC, &assincrono);
      at->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);
      at->SetUINT32(MF_LOW_LATENCY, TRUE);
    }
    if (!assincrono) {
      *erro = "o encoder de hardware nao e assincrono (nao suportado)";
      return false;
    }
    hr = mft->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(gerente.Get()));
    if (FAILED(hr)) {
      *erro = "o encoder recusou o dispositivo D3D11 (" + Hex(hr) + ")";
      return false;
    }
    largura = l;
    altura = a;
    ConfigurarCodec();
    if (!DefinirTipos(erro)) return false;
    if (FAILED(mft.As(&gerador))) {
      *erro = "o encoder nao gera eventos (IMFMediaEventGenerator)";
      return false;
    }
    {
      std::lock_guard<std::mutex> trava(mtx);
      pedidos = 0;
      drenado = false;
      parandoEventos = false;
      enviados.clear();
    }
    mft->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
    mft->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
    std::lock_guard<std::mutex> trava(mtx);
    hr = gerador->BeginGetEvent(this, nullptr);
    if (FAILED(hr)) {
      *erro = "BeginGetEvent falhou (" + Hex(hr) + ")";
      return false;
    }
    eventoPendente = true;
    return true;
  }

  // Drena e solta o encoder atual. So a thread do pipeline (ou o final do main).
  void Fechar() {
    if (!mft) return;
    std::unique_lock<std::mutex> trava(mtx);
    if (eventoPendente) {
      trava.unlock();
      mft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
      mft->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0);
      trava.lock();
      cv.wait_for(trava, kEsperaDreno, [&] { return drenado || !eventoPendente; });
    }
    parandoEventos = true;
    trava.unlock();
    // Shutdown cancela um BeginGetEvent pendente: o retorno chega com erro e
    // nao pede outro. Depois disso nada mais chama o Invoke.
    ComPtr<IMFShutdown> desligar;
    if (SUCCEEDED(mft.As(&desligar))) desligar->Shutdown();
    trava.lock();
    cv.wait_for(trava, kEsperaDreno, [&] { return !eventoPendente; });
    trava.unlock();
    if (ativador) ativador->ShutdownObject();
    gerador.Reset();
    codec.Reset();
    mft.Reset();
    ativador.Reset();
    largura = altura = 0;
  }
};

Codificador::Codificador() : impl_(std::make_unique<Impl>()) {}

Codificador::~Codificador() { Encerrar(); }

const std::string& Codificador::Nome() const { return impl_->nome; }

int Codificador::Iniciar(const Dispositivo& dispositivo, const Argumentos& args, std::string* erro) {
  Impl& s = *impl_;
  s.d3d = dispositivo.D3d();
  s.luid = dispositivo.Info().luid;
  s.fps = args.fps;
  s.kbps = args.kbps;

  HRESULT hr = MFStartup(MF_VERSION, MFSTARTUP_LITE);
  if (FAILED(hr)) {
    *erro = "MFStartup falhou (" + Hex(hr) + ")";
    return kSaidaSemEncoder;
  }
  s.mfIniciado = true;

  IMFActivate** lista = nullptr;
  UINT32 n = 0;
  hr = ProcurarMfts(s.luid, &lista, &n);
  if (FAILED(hr) || n == 0) {
    if (lista) SoltarLista(lista, n);
    *erro = "nenhum encoder H.264 de hardware no adaptador \"" + dispositivo.Info().adaptador + "\"";
    return kSaidaSemEncoder;
  }
  WCHAR* nome = nullptr;
  UINT32 tam = 0;
  if (SUCCEEDED(lista[0]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &nome, &tam))) {
    s.nome = Utf8(nome);
    CoTaskMemFree(nome);
  }
  SoltarLista(lista, n);

  hr = MFCreateDXGIDeviceManager(&s.tokenGerente, &s.gerente);
  if (SUCCEEDED(hr)) hr = s.gerente->ResetDevice(s.d3d, s.tokenGerente);
  if (FAILED(hr)) {
    *erro = "MFCreateDXGIDeviceManager falhou (" + Hex(hr) + ")";
    return kSaidaSemEncoder;
  }

  if (!args.saida.empty()) {
    s.arquivo = std::fopen(args.saida.c_str(), "wb");
    if (!s.arquivo) {
      *erro = "nao abriu o --saida " + args.saida;
      return kSaidaSemEncoder;
    }
  }
  return 0;
}

bool Codificador::Preparar(int largura, int altura, std::string* erro) {
  Impl& s = *impl_;
  if (s.mft && s.largura == largura && s.altura == altura) return true;
  if (!s.mft && s.falhouL == largura && s.falhouA == altura) return false;
  const bool recriando = s.mft != nullptr;
  s.Fechar();
  if (!s.Criar(largura, altura, erro)) {
    s.Fechar();
    s.falhouL = largura;
    s.falhouA = altura;
    return false;
  }
  if (recriando) {
    std::lock_guard<std::mutex> trava(s.mtx);
    ++s.cont.recriacoes;
  }
  return true;
}

bool Codificador::AceitaEntrada() {
  Impl& s = *impl_;
  if (!s.mft) return false;
  std::lock_guard<std::mutex> trava(s.mtx);
  // Entrada que o MFT engoliu sem devolver saida nao pode travar o pipeline.
  const auto agora = Relogio::now();
  for (auto it = s.enviados.begin(); it != s.enviados.end();) {
    if (agora - it->second > kEntradaPerdida) {
      it = s.enviados.erase(it);
      ++s.cont.perdidos;
    } else {
      ++it;
    }
  }
  return s.pedidos > 0 && static_cast<int>(s.enviados.size()) < kMaxEmVoo;
}

bool Codificador::Codificar(ID3D11Texture2D* nv12, std::int64_t carimbo) {
  Impl& s = *impl_;
  if (!s.mft) return false;
  if (s.codec) {
    if (s.keyframePedido) {
      DefinirUi4(s.codec.Get(), CODECAPI_AVEncVideoForceKeyFrame, 1);
      s.keyframePedido = false;
    }
    if (s.kbpsPedido > 0) {
      DefinirUi4(s.codec.Get(), CODECAPI_AVEncCommonMeanBitRate, static_cast<UINT32>(s.kbpsPedido) * 1000u);
      DefinirUi4(s.codec.Get(), CODECAPI_AVEncCommonBufferSize, BufferDeTaxa(s.kbpsPedido));
      DefinirUi4(s.codec.Get(), CODECAPI_AVEncCommonMaxBitRate, static_cast<UINT32>(s.kbpsPedido) * 1000u);
      s.kbps = s.kbpsPedido;
      s.kbpsPedido = 0;
    }
  }

  ComPtr<IMFMediaBuffer> buffer;
  HRESULT hr = MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), nv12, 0, FALSE, &buffer);
  if (FAILED(hr)) return false;
  ComPtr<IMF2DBuffer> b2;
  DWORD tamanho = 0;
  if (SUCCEEDED(buffer.As(&b2)) && SUCCEEDED(b2->GetContiguousLength(&tamanho))) buffer->SetCurrentLength(tamanho);
  ComPtr<IMFSample> amostra;
  if (FAILED(MFCreateSample(&amostra))) return false;
  amostra->AddBuffer(buffer.Get());
  amostra->SetSampleTime(carimbo);
  amostra->SetSampleDuration(10'000'000 / s.fps);

  {
    std::lock_guard<std::mutex> trava(s.mtx);
    if (s.pedidos <= 0) return false;
    --s.pedidos;
    s.enviados[carimbo] = Relogio::now();
  }
  hr = s.mft->ProcessInput(0, amostra.Get(), 0);
  if (FAILED(hr)) {
    std::lock_guard<std::mutex> trava(s.mtx);
    s.enviados.erase(carimbo);
    return false;
  }
  return true;
}

void Codificador::DefinirSaida(std::function<void(const std::uint8_t*, std::size_t, bool)> aoQuadro) {
  std::lock_guard<std::mutex> trava(impl_->mtx);
  impl_->aoQuadro = std::move(aoQuadro);
}

void Codificador::PedirKeyframe() { impl_->keyframePedido = true; }

void Codificador::DefinirKbps(int kbps) { impl_->kbpsPedido = kbps; }

ContagemEncode Codificador::Ler() {
  Impl& s = *impl_;
  std::vector<double> v;
  ContagemEncode c;
  {
    std::lock_guard<std::mutex> trava(s.mtx);
    v.swap(s.amostras);
    c = s.cont;
  }
  c.amostras = static_cast<int>(v.size());
  c.p50Ms = Percentil(v, 0.50);
  c.p95Ms = Percentil(v, 0.95);
  return c;
}

void Codificador::Encerrar() {
  if (!impl_) return;
  Impl& s = *impl_;
  s.Fechar();
  if (s.arquivo) {
    std::fclose(s.arquivo);
    s.arquivo = nullptr;
  }
  s.gerente.Reset();
  if (s.mfIniciado) {
    MFShutdown();
    s.mfIniciado = false;
  }
}

#else  // !_WIN32

struct Codificador::Impl {
  std::string nome;
};
Codificador::Codificador() : impl_(std::make_unique<Impl>()) {}
Codificador::~Codificador() = default;
int Codificador::Iniciar(const Dispositivo&, const Argumentos&, std::string*) { return 0; }
const std::string& Codificador::Nome() const { return impl_->nome; }
void Codificador::DefinirSaida(std::function<void(const std::uint8_t*, std::size_t, bool)>) {}
void Codificador::PedirKeyframe() {}
void Codificador::DefinirKbps(int) {}
ContagemEncode Codificador::Ler() { return ContagemEncode{}; }
void Codificador::Encerrar() {}

#endif
