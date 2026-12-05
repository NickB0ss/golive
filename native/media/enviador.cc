#include "enviador.h"

// winsock2.h antes de qualquer windows.h: este arquivo nao inclui dispositivo.h nem nada que puxe
// windows.h por conta propria.
#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <timeapi.h>
#endif

#include <array>
#include <cstdio>
#include <cstring>
#include <deque>
#include <map>
#include <mutex>
#include <thread>

#include "pacote.h"
#include "protocolo.h"
#include "reenvio.h"
#include "ritmo.h"
#include "sha256.h"

namespace {

bool SoDigitos(const std::string& s) {
  if (s.empty() || s.size() > 5) return false;
  for (const char c : s) {
    if (c < '0' || c > '9') return false;
  }
  return true;
}

int ValorHex(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

bool LerChave(const std::string& hex, std::array<std::uint8_t, protocolo::TAM_CHAVE>* out) {
  if (hex.size() != protocolo::TAM_CHAVE * 2) return false;
  for (std::size_t i = 0; i < protocolo::TAM_CHAVE; ++i) {
    const int a = ValorHex(hex[2 * i]), b = ValorHex(hex[2 * i + 1]);
    if (a < 0 || b < 0) return false;
    (*out)[i] = static_cast<std::uint8_t>(a * 16 + b);
  }
  return true;
}

}  // namespace

bool SepararDestino(const std::string& destino, std::string* ip, int* porta, bool* ipv6) {
  std::string host, num;
  if (!destino.empty() && destino[0] == '[') {
    const std::size_t fim = destino.find("]:");
    if (fim == std::string::npos) return false;
    host = destino.substr(1, fim - 1);
    num = destino.substr(fim + 2);
  } else {
    const std::size_t i = destino.rfind(':');
    if (i == std::string::npos) return false;
    host = destino.substr(0, i);
    num = destino.substr(i + 1);
  }
  if (host.empty() || !SoDigitos(num)) return false;
  const int p = std::atoi(num.c_str());
  if (p < 1 || p > 65535) return false;
  // IPv4 mapeado ("::ffff:1.2.3.4", como o node entrega num socket udp6): manda por IPv4.
  const std::string mapeado = "::ffff:";
  if (host.size() > mapeado.size() && host.compare(0, mapeado.size(), mapeado) == 0 &&
      host.find('.') != std::string::npos) {
    host = host.substr(mapeado.size());
  }
  *ip = host;
  *porta = p;
  *ipv6 = host.find(':') != std::string::npos;
  return true;
}

std::string RedeParaJson(const ContagemRede& c, bool usada) {
  if (!usada) return "null";
  std::string s = "{\"sessoes\":" + std::to_string(c.sessoes);
  s += ",\"ativas\":" + std::to_string(c.ativas);
  s += ",\"bytes\":" + std::to_string(c.bytes);
  s += ",\"quadros\":" + std::to_string(c.quadros);
  s += ",\"reenviados\":" + std::to_string(c.reenviados);
  s += ",\"nacks\":" + std::to_string(c.nacks);
  s += ",\"pedidos_keyframe\":" + std::to_string(c.pedidosKeyframe);
  s += ",\"grandes\":" + std::to_string(c.grandes);
  s += ",\"descartados_fila\":" + std::to_string(c.descartadosFila);
  s += ",\"volta_invalidos\":" + std::to_string(c.voltaInvalidos);
  s += "}";
  return s;
}

#ifdef _WIN32

namespace {

using namespace protocolo;

constexpr std::int64_t kMs = 1000;                // microssegundos
constexpr std::size_t kMaxFilaQuadros = 2;        // quadros esperando a thread (nunca acumular)
constexpr int kTchauVezes = 3;
constexpr std::int64_t kTchauIntervaloUs = 20 * kMs;
constexpr int kBufferEnvio = 4 * 1024 * 1024;     // a rajada de um keyframe (P2.5)

std::int64_t AgoraUs() {
  static const std::int64_t freq = [] {
    LARGE_INTEGER f;
    QueryPerformanceFrequency(&f);
    return f.QuadPart;
  }();
  LARGE_INTEGER c;
  QueryPerformanceCounter(&c);
  return (c.QuadPart / freq) * 1000000 + (c.QuadPart % freq) * 1000000 / freq;
}

std::uint16_t Le16(const std::uint8_t* p) { return static_cast<std::uint16_t>((p[0] << 8) | p[1]); }
std::uint32_t Le32(const std::uint8_t* p) {
  return (static_cast<std::uint32_t>(p[0]) << 24) | (static_cast<std::uint32_t>(p[1]) << 16) |
         (static_cast<std::uint32_t>(p[2]) << 8) | p[3];
}

// Um datagrama de video ou FEC esperando a hora dele (ritmo.h). Sela na hora de sair: a sequencia e o
// tempo do cabecalho sao os do envio de fato.
struct Agendado {
  std::int64_t quandoUs;
  PacoteAberto p;
};

struct Sessao {
  std::uint32_t id = 0;
  std::array<std::uint8_t, TAM_CHAVE> chave{};
  std::unique_ptr<SessaoEnvio> envio;
  std::unique_ptr<HmacSha256> hmac;
  BufferReenvio reenvio;
  sockaddr_storage destino{};
  int tamDestino = 0;
  bool v6 = false;
  int fecN = FEC_N_PADRAO;
  bool olaDeVolta = false;
  std::int64_t olaEmUs = -1;
  std::int64_t ultimoVoltaUs = 0;
  std::int64_t ultimoPedidoKeyUs = -1'000'000'000;
  std::uint32_t maxSeqVolta = 0;
  std::uint32_t quadro = 0;
  bool precisaKeyframe = true;
  std::uint32_t ecoTempo = 0;
  std::int64_t ecoChegadaUs = 0;
  bool temEco = false;
  Ritmo ritmo;
  std::deque<Agendado> saida;
};

struct Pendente {
  std::int64_t quandoUs;
  std::vector<std::uint8_t> buf;
  sockaddr_storage destino;
  int tam;
  bool v6;
};

struct QuadroFila {
  std::vector<std::uint8_t> dados;
  bool keyframe;
};

}  // namespace

struct Enviador::Impl {
  std::function<void(const std::string&)> emitir;
  std::function<void()> pedirKeyframe;
  const std::atomic<int>* kbpsAlvo = nullptr;

  SOCKET s4 = INVALID_SOCKET, s6 = INVALID_SOCKET;
  WSAEVENT ev4 = WSA_INVALID_EVENT, ev6 = WSA_INVALID_EVENT;
  HANDLE acordar = nullptr;
  bool wsa = false;
  std::thread thread;
  std::atomic<bool> fim{false};

  // Dividido com as outras threads.
  mutable std::mutex mtx;
  std::deque<std::function<void()>> comandos;
  std::deque<QuadroFila> fila;
  bool perdeuQuadro = false;
  ContagemRede cont;
  bool usada = false;

  // So a thread de envio.
  std::map<std::uint32_t, Sessao> sessoes;
  std::vector<Pendente> pendentes;
  bool pausado = false;
  bool encerrando = false;
  bool periodo = false;  // timeBeginPeriod(1): espera de ~1 ms para o ritmo, so neste processo (Windows 11)
  std::int64_t ultimoPedidoGlobalUs = -1'000'000'000;

  void Postar(std::function<void()> f) {
    {
      std::lock_guard<std::mutex> t(mtx);
      comandos.push_back(std::move(f));
    }
    SetEvent(acordar);
  }

  void Contar(void (*f)(ContagemRede&, std::uint64_t), std::uint64_t n = 1) {
    std::lock_guard<std::mutex> t(mtx);
    f(cont, n);
  }

  void Emitir(const std::string& linha) {
    if (emitir) emitir(linha);
  }

  void PedirKeyframe(std::int64_t agora) {
    // Um pedido ao encoder a cada 500 ms basta para todas as sessoes (5.4).
    if (agora - ultimoPedidoGlobalUs < INTERVALO_MIN_KEYFRAME_MS * kMs) return;
    ultimoPedidoGlobalUs = agora;
    if (pedirKeyframe) pedirKeyframe();
  }

  void MandarCru(const std::uint8_t* buf, std::size_t n, const sockaddr_storage& dest, int tam, bool v6) {
    const SOCKET s = v6 ? s6 : s4;
    if (s == INVALID_SOCKET) return;
    sendto(s, reinterpret_cast<const char*>(buf), static_cast<int>(n), 0, reinterpret_cast<const sockaddr*>(&dest),
           tam);
  }

  std::size_t Selar(Sessao& s, const PacoteAberto& p, std::uint8_t* buf, std::int64_t agora) {
    return s.envio->Selar(p, static_cast<std::uint32_t>(agora & 0xffffffffu), buf);
  }

  void MandarOla(Sessao& s, std::int64_t agora) {
    PacoteAberto p;
    p.tipo = TIPO_OLA;
    const std::uint32_t espera = s.temEco ? static_cast<std::uint32_t>(agora - s.ecoChegadaUs) : 0;
    p.payload = PayloadOla(pausado ? 1 : 0, s.temEco ? s.ecoTempo : 0, espera);
    std::uint8_t buf[TAM_MAX_DATAGRAMA];
    const std::size_t n = Selar(s, p, buf, agora);
    if (n) MandarCru(buf, n, s.destino, s.tamDestino, s.v6);
    s.olaEmUs = agora;
  }

  // Tira a sessao; com `tchau`, manda TCHAU 3 vezes (agora, +20 ms, +40 ms). Emite o evento de fim.
  void Terminar(std::map<std::uint32_t, Sessao>::iterator it, int motivo, bool tchau, std::int64_t agora) {
    Sessao& s = it->second;
    if (tchau) {
      PacoteAberto p;
      p.tipo = TIPO_TCHAU;
      p.payload = PayloadTchau(static_cast<std::uint8_t>(motivo));
      for (int i = 0; i < kTchauVezes; ++i) {
        Pendente d{agora + i * kTchauIntervaloUs, std::vector<std::uint8_t>(TAM_MAX_DATAGRAMA), s.destino,
                   s.tamDestino, s.v6};
        d.buf.resize(Selar(s, p, d.buf.data(), agora));
        if (!d.buf.empty()) pendentes.push_back(std::move(d));
      }
    }
    char linha[96];
    std::snprintf(linha, sizeof linha, "{\"evento\":\"sessao-fim\",\"sessao\":%u,\"motivo\":%d}", s.id, motivo);
    sessoes.erase(it);
    Emitir(linha);
  }

  void MandarQuadro(const QuadroFila& q) {
    std::int64_t agora = AgoraUs();
    bool perdeu = false;
    {
      std::lock_guard<std::mutex> t(mtx);
      std::swap(perdeu, perdeuQuadro);
    }
    if (perdeu) {
      // A fila jogou fora um quadro: os deltas seguintes nao tem referencia (6.2).
      for (auto& [id, s] : sessoes) s.precisaKeyframe = true;
      PedirKeyframe(agora);
    }
    if (pausado) return;
    std::vector<PacoteAberto> pacotes;
    std::vector<std::size_t> tamanhos;
    std::vector<std::int64_t> horarios;
    const int kbps = kbpsAlvo ? kbpsAlvo->load() : 6000;
    for (auto it = sessoes.begin(); it != sessoes.end();) {
      Sessao& s = it->second;
      auto atual = it++;
      if (!s.olaDeVolta) continue;
      if (s.precisaKeyframe && !q.keyframe) {
        PedirKeyframe(agora);
        continue;
      }
      const std::uint32_t numero = s.quadro + 1;
      const ResultadoFragmentar r =
          FragmentarQuadro(q.dados.data(), q.dados.size(), numero, q.keyframe, s.fecN, &pacotes);
      if (r == ResultadoFragmentar::kGrandeDemais) {
        Contar([](ContagemRede& c, std::uint64_t) { ++c.grandes; });
        s.precisaKeyframe = true;
        PedirKeyframe(agora);
        continue;
      }
      if (r != ResultadoFragmentar::kOk) continue;
      s.quadro = numero;
      s.precisaKeyframe = false;
      // Ritmo (ritmo.h): cada pacote entra na fila da sessao com a hora de sair; EnviarDevidos manda.
      tamanhos.clear();
      for (const PacoteAberto& p : pacotes) tamanhos.push_back(TAM_MIN_DATAGRAMA + p.payload.size());
      s.ritmo.Planejar(agora, tamanhos, kbps, &horarios);
      for (std::size_t i = 0; i < pacotes.size(); ++i) s.saida.push_back({horarios[i], std::move(pacotes[i])});
      Contar([](ContagemRede& c, std::uint64_t) { ++c.quadros; });
    }
  }

  // Manda os datagramas de video e FEC cuja hora chegou (ritmo.h). Devolve a hora do proximo, ou
  // INT64_MAX sem nada na fila.
  std::int64_t EnviarDevidos() {
    std::int64_t proximo = INT64_MAX;
    std::uint8_t buf[TAM_MAX_DATAGRAMA];
    for (auto it = sessoes.begin(); it != sessoes.end();) {
      Sessao& s = it->second;
      auto atual = it++;
      std::uint64_t bytes = 0;
      bool noLimite = false;
      while (!s.saida.empty()) {
        const std::int64_t agora = AgoraUs();
        if (s.saida.front().quandoUs > agora) {
          proximo = (std::min)(proximo, s.saida.front().quandoUs);
          break;
        }
        const PacoteAberto& p = s.saida.front().p;
        if (p.tipo == TIPO_VIDEO) s.reenvio.Guardar(p, agora);
        const std::size_t n = Selar(s, p, buf, agora);
        if (n) {
          MandarCru(buf, n, s.destino, s.tamDestino, s.v6);
          bytes += n;
        }
        s.saida.pop_front();
        if (s.envio->NoLimite()) {
          noLimite = true;
          break;
        }
      }
      if (bytes) {
        std::lock_guard<std::mutex> t(mtx);
        cont.bytes += bytes;
      }
      if (noLimite) Terminar(atual, 4, true, AgoraUs());  // 4.6
    }
    return proximo;
  }

  void Receber(SOCKET sock) {
    if (sock == INVALID_SOCKET) return;
    std::uint8_t buf[TAM_MAX_DATAGRAMA + 64];
    for (;;) {
      sockaddr_storage de{};
      int tamDe = sizeof de;
      const int n = recvfrom(sock, reinterpret_cast<char*>(buf), sizeof buf, 0, reinterpret_cast<sockaddr*>(&de),
                             &tamDe);
      if (n == SOCKET_ERROR) {
        // WSAEWOULDBLOCK: acabou o que havia. WSAECONNRESET: ICMP "porta inalcancavel" de um envio
        // anterior (o receptor fechou a porta); o silencio de 5 s cuida da sessao.
        if (WSAGetLastError() == WSAECONNRESET) continue;
        return;
      }
      if (!Verificar(buf, static_cast<std::size_t>(n))) {
        Contar([](ContagemRede& c, std::uint64_t) { ++c.voltaInvalidos; });
      }
    }
  }

  // Passos da 4.5 para o sentido de volta e o que cada tipo faz. false = descartado.
  bool Verificar(const std::uint8_t* b, std::size_t n) {
    if (n < TAM_MIN_DATAGRAMA || n > TAM_MAX_DATAGRAMA) return false;
    if (Le16(b) != MAGIA || b[2] != VERSAO_PROTOCOLO) return false;
    const std::uint8_t tipo = b[3];
    if (tipo < TIPO_NACK || tipo > TIPO_TCHAU) return false;
    if (Le16(b + 26) != n - TAM_MIN_DATAGRAMA) return false;
    auto it = sessoes.find(Le32(b + 4));
    if (it == sessoes.end()) return false;
    Sessao& s = it->second;
    const Sha256::Resumo mac = s.hmac->Calcular(b, n - TAM_HMAC);
    if (!IguaisTempoConstante(mac.data(), b + n - TAM_HMAC, TAM_HMAC)) return false;
    if (!(b[24] & FLAG_VOLTA)) return false;
    const std::uint32_t seq = Le32(b + 8);
    if (seq == 0 || seq <= s.maxSeqVolta) return false;
    s.maxSeqVolta = seq;
    const std::int64_t agora = AgoraUs();
    s.ultimoVoltaUs = agora;
    const std::uint8_t* p = b + TAM_CABECALHO;
    const std::size_t tp = n - TAM_MIN_DATAGRAMA;

    switch (tipo) {
      case TIPO_NACK: {
        const std::size_t qtd = tp >= 2 ? p[0] : 0;
        if (qtd < 1 || qtd > static_cast<std::size_t>(NACK_MAX_ENTRADAS) || tp != 2 + 8 * qtd) return false;
        std::vector<EntradaNack> entradas(qtd);
        for (std::size_t k = 0; k < qtd; ++k) {
          entradas[k] = {Le32(p + 2 + 8 * k), Le16(p + 6 + 8 * k), Le16(p + 8 + 8 * k)};
        }
        std::vector<PacoteAberto> reenviar;
        const double bps = (kbpsAlvo ? kbpsAlvo->load() : 6000) * 1000.0;
        s.reenvio.Atender(entradas, bps, agora, &reenviar);
        std::uint8_t buf[TAM_MAX_DATAGRAMA];
        for (const PacoteAberto& r : reenviar) {
          const std::size_t m = Selar(s, r, buf, AgoraUs());
          if (m) MandarCru(buf, m, s.destino, s.tamDestino, s.v6);
        }
        std::lock_guard<std::mutex> t(mtx);
        ++cont.nacks;
        cont.reenviados += reenviar.size();
        return true;
      }
      case TIPO_PEDIR_KEYFRAME: {
        if (tp != 8) return false;
        Contar([](ContagemRede& c, std::uint64_t) { ++c.pedidosKeyframe; });
        if (agora - s.ultimoPedidoKeyUs >= INTERVALO_MIN_KEYFRAME_MS * kMs) {
          s.ultimoPedidoKeyUs = agora;
          ultimoPedidoGlobalUs = -1'000'000'000;  // pedido de receptor passa na frente do teto global
          PedirKeyframe(agora);
        }
        return true;
      }
      case TIPO_RELATORIO: {
        if (tp != 40) return false;
        char linha[512];
        std::snprintf(linha, sizeof linha,
                      "{\"evento\":\"relatorio\",\"sessao\":%u,\"intervaloUs\":%u,\"esperados\":%u,\"recebidos\":%u,"
                      "\"kbps\":%u,\"atrasoMedioUs\":%u,\"atrasoMaxUs\":%u,\"maiorSeq\":%u,\"ecoTempo\":%u,"
                      "\"ecoEsperaUs\":%u,\"quadrosCompletos\":%u,\"quadrosVencidos\":%u,\"recuperadosFec\":%u,"
                      "\"nacks\":%u}",
                      s.id, Le32(p), Le16(p + 4), Le16(p + 6), Le32(p + 8), Le32(p + 12), Le32(p + 16), Le32(p + 20),
                      Le32(p + 24), Le32(p + 28), Le16(p + 32), Le16(p + 34), Le16(p + 36), Le16(p + 38));
        Emitir(linha);
        return true;
      }
      case TIPO_OLA: {
        if (tp != 12 || p[0] != 0) return false;  // o receptor sempre manda estado 0 (5.6)
        s.ecoTempo = Le32(b + 12);
        s.ecoChegadaUs = agora;
        s.temEco = true;
        if (!s.olaDeVolta) {
          s.olaDeVolta = true;
          s.precisaKeyframe = true;
          ultimoPedidoGlobalUs = -1'000'000'000;
          PedirKeyframe(agora);
          char linha[64];
          std::snprintf(linha, sizeof linha, "{\"evento\":\"sessao-ativa\",\"sessao\":%u}", s.id);
          Emitir(linha);
        }
        return true;
      }
      case TIPO_TCHAU: {
        if (tp != 4 || p[0] < 1 || p[0] > 6) return false;
        Terminar(it, p[0], false, agora);
        return true;
      }
      default:
        return false;
    }
  }

  // OLA, silencio e os TCHAU agendados. Devolve quantos ms a thread pode dormir.
  DWORD Relogios() {
    const std::int64_t agora = AgoraUs();
    std::int64_t proximo = agora + 5 * kMs;
    for (auto it = sessoes.begin(); it != sessoes.end();) {
      Sessao& s = it->second;
      auto atual = it++;
      if (agora - s.ultimoVoltaUs >= SILENCIO_MAX_MS * kMs) {
        Terminar(atual, 5, true, agora);  // 5.8
        continue;
      }
      const std::int64_t intervalo = (s.olaDeVolta ? OLA_MS : OLA_INICIAL_MS) * kMs;
      if (s.olaEmUs < 0 || agora - s.olaEmUs >= intervalo) MandarOla(s, agora);
      proximo = (std::min)(proximo, s.olaEmUs + intervalo);
    }
    for (auto it = pendentes.begin(); it != pendentes.end();) {
      if (it->quandoUs <= agora) {
        MandarCru(it->buf.data(), it->buf.size(), it->destino, it->tam, it->v6);
        it = pendentes.erase(it);
      } else {
        proximo = (std::min)(proximo, it->quandoUs);
        ++it;
      }
    }
    const std::int64_t espera = (proximo - agora + kMs - 1) / kMs;
    return static_cast<DWORD>((std::max)(std::int64_t{0}, (std::min)(espera, std::int64_t{5})));
  }

  void Laco() {
    for (;;) {
      std::deque<std::function<void()>> cmds;
      std::deque<QuadroFila> quadros;
      {
        std::lock_guard<std::mutex> t(mtx);
        cmds.swap(comandos);
        quadros.swap(fila);
      }
      for (auto& c : cmds) c();
      for (const auto& q : quadros) MandarQuadro(q);
      Receber(s4);
      Receber(s6);
      const std::int64_t proximoVideo = EnviarDevidos();
      DWORD espera = Relogios();
      if (proximoVideo != INT64_MAX) {
        const std::int64_t ms = (proximoVideo - AgoraUs() + kMs - 1) / kMs;
        espera = (std::min)(espera, static_cast<DWORD>((std::max)(std::int64_t{0}, ms)));
      }
      {
        std::lock_guard<std::mutex> t(mtx);
        cont.sessoes = static_cast<int>(sessoes.size());
        int ativas = 0;
        for (const auto& [id, s] : sessoes) ativas += s.olaDeVolta ? 1 : 0;
        cont.ativas = ativas;
      }
      if (encerrando && sessoes.empty() && pendentes.empty()) return;
      HANDLE evs[3];
      DWORD nev = 0;
      evs[nev++] = acordar;
      if (ev4 != WSA_INVALID_EVENT) evs[nev++] = ev4;
      if (ev6 != WSA_INVALID_EVENT) evs[nev++] = ev6;
      const DWORD r = WaitForMultipleObjects(nev, evs, FALSE, espera);
      // Os eventos de socket sao de reset manual pelo WSAEnumNetworkEvents.
      if (r != WAIT_TIMEOUT) {
        WSANETWORKEVENTS ne;
        if (ev4 != WSA_INVALID_EVENT) WSAEnumNetworkEvents(s4, ev4, &ne);
        if (ev6 != WSA_INVALID_EVENT) WSAEnumNetworkEvents(s6, ev6, &ne);
      }
    }
  }

  bool AbrirSocket(int familia, SOCKET* s, WSAEVENT* ev) {
    *s = socket(familia, SOCK_DGRAM, IPPROTO_UDP);
    if (*s == INVALID_SOCKET) return false;
    sockaddr_storage local{};
    int tam = 0;
    if (familia == AF_INET) {
      auto* a = reinterpret_cast<sockaddr_in*>(&local);
      a->sin_family = AF_INET;
      tam = sizeof(sockaddr_in);
    } else {
      auto* a = reinterpret_cast<sockaddr_in6*>(&local);
      a->sin6_family = AF_INET6;
      tam = sizeof(sockaddr_in6);
    }
    // Porta efemera (9.2): o exe nao escuta porta fixa.
    if (bind(*s, reinterpret_cast<sockaddr*>(&local), tam) == SOCKET_ERROR) {
      closesocket(*s);
      *s = INVALID_SOCKET;
      return false;
    }
    setsockopt(*s, SOL_SOCKET, SO_SNDBUF, reinterpret_cast<const char*>(&kBufferEnvio), sizeof kBufferEnvio);
    *ev = WSACreateEvent();
    WSAEventSelect(*s, *ev, FD_READ);  // tambem deixa o socket nao bloqueante
    return true;
  }
};

Enviador::Enviador(std::function<void(const std::string&)> emitir, std::function<void()> pedirKeyframe,
                   const std::atomic<int>* kbpsAlvo)
    : impl_(std::make_unique<Impl>()) {
  impl_->emitir = std::move(emitir);
  impl_->pedirKeyframe = std::move(pedirKeyframe);
  impl_->kbpsAlvo = kbpsAlvo;
}

Enviador::~Enviador() {
  Parar();
  Impl& s = *impl_;
  if (s.s4 != INVALID_SOCKET) closesocket(s.s4);
  if (s.s6 != INVALID_SOCKET) closesocket(s.s6);
  if (s.ev4 != WSA_INVALID_EVENT) WSACloseEvent(s.ev4);
  if (s.ev6 != WSA_INVALID_EVENT) WSACloseEvent(s.ev6);
  if (s.acordar) CloseHandle(s.acordar);
  if (s.wsa) WSACleanup();
  if (s.periodo) timeEndPeriod(1);
}

bool Enviador::Iniciar(std::string* erro) {
  Impl& s = *impl_;
  WSADATA d;
  if (WSAStartup(MAKEWORD(2, 2), &d) != 0) {
    *erro = "WSAStartup falhou";
    return false;
  }
  s.wsa = true;
  const bool v4 = s.AbrirSocket(AF_INET, &s.s4, &s.ev4);
  const bool v6 = s.AbrirSocket(AF_INET6, &s.s6, &s.ev6);
  if (!v4 && !v6) {
    *erro = "nao abriu socket UDP";
    return false;
  }
  s.acordar = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  // O ritmo espera de 1 em 1 ms entre os pacotes de um quadro; o padrao do Windows (15,6 ms) juntaria
  // tudo em rajadas de novo.
  s.periodo = timeBeginPeriod(1) == TIMERR_NOERROR;
  s.thread = std::thread([this] { impl_->Laco(); });
  return true;
}

void Enviador::Parar() {
  Impl& s = *impl_;
  if (!s.thread.joinable()) return;
  s.Postar([&s] {
    s.encerrando = true;
    const std::int64_t agora = AgoraUs();
    while (!s.sessoes.empty()) s.Terminar(s.sessoes.begin(), 1, true, agora);
  });
  s.thread.join();
}

bool Enviador::AdicionarSessao(std::uint32_t sessao, const std::string& chaveHex, const std::string& destino, int fecN,
                               std::string* erro) {
  if (sessao == 0) {
    *erro = "sessao 0";
    return false;
  }
  std::array<std::uint8_t, TAM_CHAVE> chave{};
  if (!LerChave(chaveHex, &chave)) {
    *erro = "chave precisa de 64 digitos hex";
    return false;
  }
  if (fecN < 0 || fecN > FEC_N_MAX) {
    *erro = "fecN fora de 0..32";
    return false;
  }
  std::string ip;
  int porta = 0;
  bool v6 = false;
  if (!SepararDestino(destino, &ip, &porta, &v6)) {
    *erro = "destino invalido: " + destino;
    return false;
  }
  sockaddr_storage dest{};
  int tam = 0;
  if (v6) {
    auto* a = reinterpret_cast<sockaddr_in6*>(&dest);
    a->sin6_family = AF_INET6;
    a->sin6_port = htons(static_cast<u_short>(porta));
    if (inet_pton(AF_INET6, ip.c_str(), &a->sin6_addr) != 1) {
      *erro = "IPv6 invalido: " + ip;
      return false;
    }
    tam = sizeof(sockaddr_in6);
  } else {
    auto* a = reinterpret_cast<sockaddr_in*>(&dest);
    a->sin_family = AF_INET;
    a->sin_port = htons(static_cast<u_short>(porta));
    if (inet_pton(AF_INET, ip.c_str(), &a->sin_addr) != 1) {
      *erro = "IPv4 invalido: " + ip;
      return false;
    }
    tam = sizeof(sockaddr_in);
  }
  Impl& s = *impl_;
  {
    std::lock_guard<std::mutex> t(s.mtx);
    s.usada = true;
  }
  s.Postar([&s, sessao, chave, dest, tam, v6, fecN] {
    const std::int64_t agora = AgoraUs();
    auto velha = s.sessoes.find(sessao);
    if (velha != s.sessoes.end()) s.Terminar(velha, 6, true, agora);  // mesma sessao de novo: substituida
    Sessao& n = s.sessoes[sessao];
    n.id = sessao;
    n.chave = chave;
    n.envio = std::make_unique<SessaoEnvio>(sessao, n.chave.data());
    n.hmac = std::make_unique<HmacSha256>(n.chave.data(), n.chave.size());
    n.destino = dest;
    n.tamDestino = tam;
    n.v6 = v6;
    n.fecN = fecN;
    n.ultimoVoltaUs = agora;
    s.MandarOla(n, agora);  // 5.6: o primeiro OLA sai assim que a sessao e aceita
  });
  return true;
}

bool Enviador::FimSessao(std::uint32_t sessao, int motivo, std::string* erro) {
  if (motivo < 1 || motivo > 6) {
    *erro = "motivo fora de 1..6";
    return false;
  }
  Impl& s = *impl_;
  s.Postar([&s, sessao, motivo] {
    auto it = s.sessoes.find(sessao);
    if (it != s.sessoes.end()) s.Terminar(it, motivo, true, AgoraUs());
  });
  return true;
}

void Enviador::Pausar(bool pausado) {
  Impl& s = *impl_;
  s.Postar([&s, pausado] {
    if (s.pausado == pausado) return;
    s.pausado = pausado;
    const std::int64_t agora = AgoraUs();
    for (auto& [id, n] : s.sessoes) {
      // 5.6: o primeiro quadro depois de uma pausa e keyframe; o OLA avisa a mudanca na hora.
      if (!pausado) n.precisaKeyframe = true;
      s.MandarOla(n, agora);
    }
    if (!pausado) {
      s.ultimoPedidoGlobalUs = -1'000'000'000;
      s.PedirKeyframe(agora);
    }
  });
}

void Enviador::Quadro(const std::uint8_t* dados, std::size_t tam, bool keyframe) {
  Impl& s = *impl_;
  if (!s.thread.joinable()) return;
  {
    std::lock_guard<std::mutex> t(s.mtx);
    if (!s.usada) return;  // sem nenhuma sessao ate agora: nem copia
    if (s.fila.size() >= kMaxFilaQuadros) {
      s.fila.pop_front();
      s.perdeuQuadro = true;
      ++s.cont.descartadosFila;
    }
    s.fila.push_back({std::vector<std::uint8_t>(dados, dados + tam), keyframe});
  }
  SetEvent(s.acordar);
}

ContagemRede Enviador::Ler() const {
  std::lock_guard<std::mutex> t(impl_->mtx);
  return impl_->cont;
}

bool Enviador::Usada() const {
  std::lock_guard<std::mutex> t(impl_->mtx);
  return impl_->usada;
}

#else  // !_WIN32

struct Enviador::Impl {};
Enviador::Enviador(std::function<void(const std::string&)>, std::function<void()>, const std::atomic<int>*)
    : impl_(std::make_unique<Impl>()) {}
Enviador::~Enviador() = default;
bool Enviador::Iniciar(std::string* erro) {
  *erro = "envio UDP so no Windows";
  return false;
}
void Enviador::Parar() {}
bool Enviador::AdicionarSessao(std::uint32_t, const std::string&, const std::string&, int, std::string* erro) {
  *erro = "envio UDP so no Windows";
  return false;
}
bool Enviador::FimSessao(std::uint32_t, int, std::string* erro) {
  *erro = "envio UDP so no Windows";
  return false;
}
void Enviador::Pausar(bool) {}
void Enviador::Quadro(const std::uint8_t*, std::size_t, bool) {}
ContagemRede Enviador::Ler() const { return ContagemRede{}; }
bool Enviador::Usada() const { return false; }

#endif
