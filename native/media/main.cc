// golive-media: processo auxiliar de captura e encode (D-03). Controlado pelo
// main do Electron por stdin/stdout, uma linha JSON por mensagem.
//
// Le argumentos, cria o dispositivo D3D11 no adaptador da origem com prioridade
// (P1.2), captura a origem por WGC para texturas na GPU (P1.3), converte para
// NV12 na GPU numa thread propria (P1.4), codifica H.264 no encoder de hardware
// da placa (P1.5), grava o --saida, manda pela rede as sessoes que o main pedir
// (P2.6, enviador.h), emite metricas e atende comandos.
//
// `--listar-monitores` imprime uma linha JSON com os monitores (indice, nome,
// retangulo em pixels fisicos) e sai: e o que o main do Electron usa para
// casar a tela escolhida no app com o --monitor (src/main/videonativo/origem.js).
//
// Codigos de saida:
//   0  ok (--segundos cumprido, comando "parar" ou EOF no stdin)
//   2  argumentos invalidos (mensagem no stderr)
//   3  sem encoder H.264 de hardware no adaptador (P1.5)
//   4  monitor ou janela da origem inexistente (P1.2)
//   5  falha ao criar o dispositivo D3D11 (P1.2)
//   6  a captura WGC nao iniciou (P1.3)
//   7  a GPU nao converte BGRA -> NV12 (P1.4)
//   8  nao gravou o --quadro-nv12 (P1.4)
//   4  tambem quando a janela capturada fecha no meio (P1.3)
//   1  so com --gerar-vetores: o autoteste de SHA-256/HMAC falhou
//
// stdout: so metricas, uma linha JSON por segundo. stderr: so avisos e erros.
// Portavel (C++20 padrao); o que e do Windows fica atras de _WIN32.

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <thread>

#include "annexb.h"
#include "args.h"
#include "captura.h"
#include "codificador.h"
#include "controle.h"
#include "conversao.h"
#include "dispositivo.h"
#include "enviador.h"
#include "metricas.h"
#include "pacote_vetores.h"

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#endif

namespace {

constexpr int kSaidaOk = 0;
constexpr int kSaidaArgumentos = 2;
constexpr int kSaidaSemDespejo = 8;

void PrepararPlataforma() {
#ifdef _WIN32
  // Sem conversao \n -> \r\n: o main do Electron divide o stdout por '\n'.
  _setmode(_fileno(stdout), _O_BINARY);
  _setmode(_fileno(stdin), _O_BINARY);
  // Sem janela de erro do Windows se algo falhar: o main ve o codigo de saida.
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
  // Retangulos de monitor em pixels fisicos (o main converte os do Electron
  // com screen.dipToScreenRect para casar).
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
#endif
}

// _Exit, nao return: a thread do stdin (desanexada) ainda usa `controle`.
[[noreturn]] void Sair(int codigo) {
  std::fflush(stdout);
  std::fflush(stderr);
  std::_Exit(codigo);
}

}  // namespace

int main(int argc, char** argv) {
  Argumentos args;
  std::string erro;
  switch (LerArgumentos(argc, argv, &args, &erro)) {
    case ResultadoArgs::kAjuda:
      std::fputs(TextoDeUso(), stdout);
      return kSaidaOk;
    case ResultadoArgs::kErro:
      std::fprintf(stderr, "golive-media: %s\n%s", erro.c_str(), TextoDeUso());
      return kSaidaArgumentos;
    case ResultadoArgs::kGerarVetores:
      PrepararPlataforma();
      return GerarVetores();
    case ResultadoArgs::kTestarAnnexB:
      return TestarAnnexB();
    case ResultadoArgs::kListarMonitores:
      PrepararPlataforma();
      EscreverLinha(ListarMonitoresJson());
      return kSaidaOk;
    case ResultadoArgs::kOk:
      break;
  }

  PrepararPlataforma();

  Metricas metricas;
  metricas.fpsAlvo = args.fps;
  metricas.kbpsAlvo = args.kbps;

  Controle controle;
  controle.kbps = &metricas.kbpsAlvo;

  // Envio UDP (P2.6). Sobe antes do stdin para um comando de sessao nunca chegar antes dele; as
  // sessoes podem comecar antes do encoder (o OLA vai e volta enquanto o dispositivo sobe).
  Enviador enviador([](const std::string& linha) { EscreverLinha(linha); },
                    [&controle] { controle.keyframePedido = true; }, &metricas.kbpsAlvo);
  std::string erroRede;
  const bool redeOk = enviador.Iniciar(&erroRede);
  controle.rede = [&](const Comando& c, std::string* e) -> bool {
    if (!redeOk) {
      *e = "rede indisponivel: " + erroRede;
      return false;
    }
    switch (c.tipo) {
      case TipoComando::kSessao:
        return enviador.AdicionarSessao(static_cast<std::uint32_t>(c.sessao), c.chave, c.destino,
                                        static_cast<int>(c.fecN), e);
      case TipoComando::kFim:
        return enviador.FimSessao(static_cast<std::uint32_t>(c.sessao), static_cast<int>(c.motivo), e);
      case TipoComando::kPausa:
        enviador.Pausar(c.valor == 1);
        return true;
      default:
        return false;
    }
  };
  // Desanexada: o getline bloqueia ate chegar uma linha, e nao ha como acorda-la
  // de forma portavel. O processo termina com _Exit abaixo. Sobe antes do
  // dispositivo: criar o D3D11 carrega o driver (~0,6 s, segundos com a maquina
  // carregada), e um `parar` nesse meio tempo vale assim que ele terminar.
  std::thread(LacoStdin, &controle).detach();

  Dispositivo dispositivo;
  if (const int codigo = dispositivo.Criar(args, &erro); codigo != 0) {
    std::fprintf(stderr, "golive-media: %s\n", erro.c_str());
    Sair(codigo);
  }
  metricas.gpuJson = InfoParaJson(dispositivo.Info());

  Captura captura;
  if (const int codigo = captura.Iniciar(dispositivo, args, &erro); codigo != 0) {
    std::fprintf(stderr, "golive-media: %s\n", erro.c_str());
    Sair(codigo);
  }
  Conversor conversor;
  if (const int codigo = conversor.Iniciar(dispositivo, args, &erro); codigo != 0) {
    std::fprintf(stderr, "golive-media: %s\n", erro.c_str());
    Sair(codigo);
  }
  Codificador codificador;
  if (const int codigo = codificador.Iniciar(dispositivo, args, &erro); codigo != 0) {
    std::fprintf(stderr, "golive-media: %s\n", erro.c_str());
    Sair(codigo);
  }
  metricas.encoderNome = codificador.Nome();
  codificador.DefinirSaida([&enviador](const std::uint8_t* d, std::size_t n, bool idr) { enviador.Quadro(d, n, idr); });
  ContagemCaptura anterior = captura.Ler();
  ContagemConversao convAnterior = conversor.Ler();
  ContagemEncode encAnterior = codificador.Ler();
  int codigoFinal = kSaidaOk;

  // Thread do pipeline: pega sempre o quadro mais novo da captura, e so se o
  // encoder pediu entrada converte e entrega. Os outros ficam para tras (contam
  // em `descartados`): nunca acumula fila.
  std::atomic<bool> pipelineParar{false};
#ifdef _WIN32
  std::thread pipeline([&] {
    // O encoder e criado nesta thread; o apartamento MTA ja existe (captura).
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const auto t0 = std::chrono::steady_clock::now();
    std::uint64_t seq = 0;
    bool avisouConversao = false, avisouEncoder = false;
    int kbpsAplicado = args.kbps;
    Captura::Quadro q;
    const auto carimboAgora = [&t0] {
      return std::chrono::duration_cast<std::chrono::duration<std::int64_t, std::ratio<1, 10000000>>>(
                 std::chrono::steady_clock::now() - t0)
          .count();
    };
    bool temSaida = false;  // ja houve Converter + Codificar: UltimaSaida e o tamanho do encoder valem
    while (!pipelineParar) {
      if (!captura.PegarQuadro(seq, 100, &q)) {
        // Tela parada (P2.7): o WGC so entrega quadro quando a imagem muda. Keyframe pedido sem quadro
        // novo (sessao nova, perda, volta da pausa) recodifica a ultima imagem convertida; sem isso, quem
        // entra com a tela parada nao recebe nada e cai no WebRTC em 5 s. O pedido ja vem limitado a um
        // a cada 500 ms (enviador.cc), entao a tela parada custa no maximo 2 quadros por segundo.
        if (temSaida && controle.keyframePedido.load() && codificador.AceitaEntrada()) {
          controle.keyframePedido.store(false);
          codificador.PedirKeyframe();
          codificador.Codificar(conversor.UltimaSaida(), carimboAgora());
        }
        continue;
      }
      seq = q.seq;
      int sl = 0, sa = 0;
      TamanhoDeSaida(q.largura, q.altura, args.altura, &sl, &sa);
      std::string erroEnc;
      if (!codificador.Preparar(sl, sa, &erroEnc)) {
        temSaida = false;  // encoder sem o tamanho da ultima saida: nada a recodificar
        if (!avisouEncoder && !erroEnc.empty()) {
          std::fprintf(stderr, "golive-media: aviso: encoder %dx%d: %s\n", sl, sa, erroEnc.c_str());
          avisouEncoder = true;
        }
      } else if (codificador.AceitaEntrada()) {
        if (controle.keyframePedido.exchange(false)) codificador.PedirKeyframe();
        if (const int k = metricas.kbpsAlvo.load(); k != kbpsAplicado) {
          codificador.DefinirKbps(k);
          kbpsAplicado = k;
        }
        if (conversor.Converter(q.textura.Get(), q.largura, q.altura)) {
          // So depois de um Codificar aceito a ultima saida tem o tamanho do encoder atual.
          temSaida = codificador.Codificar(conversor.UltimaSaida(), carimboAgora());
        } else {
          temSaida = false;  // o encoder pode ja ter o tamanho novo, e a ultima saida e do velho
          if (!avisouConversao) {
            std::fprintf(stderr, "golive-media: aviso: a conversao NV12 falhou (%dx%d)\n", q.largura, q.altura);
            avisouConversao = true;
          }
        }
      }
      q.textura.Reset();
      captura.SoltarQuadro();
    }
  });
#endif

  using Relogio = std::chrono::steady_clock;
  const auto inicio = Relogio::now();
  int t = 0;
  while (!controle.parar) {
    const auto proximo = inicio + std::chrono::seconds(t + 1);
    // Dorme em fatias curtas para reagir a `parar` em ate ~20 ms.
    while (!controle.parar && Relogio::now() < proximo) {
      std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
    if (controle.parar) break;
    ++t;
    if (captura.Ativa()) {
      const ContagemCaptura c = captura.Ler();
      metricas.capturaFps = static_cast<double>(c.aceitos - anterior.aceitos);
      metricas.chegadaFps = static_cast<double>(c.chegados - anterior.chegados);
      metricas.largura = c.largura;
      metricas.altura = c.altura;
      metricas.idadeMs = c.idadeMs;
      metricas.redimensionamentos = static_cast<int>(c.redimensionamentos);
      anterior = c;
      const ContagemConversao v = conversor.Ler();
      metricas.conversaoFps = static_cast<double>(v.convertidos - convAnterior.convertidos);
      metricas.conversaoP50Ms = v.p50Ms;
      metricas.conversaoP95Ms = v.p95Ms;
      metricas.saidaLargura = v.largura;
      metricas.saidaAltura = v.altura;
      // Menos o quadro que pode estar na mao do pipeline agora.
      const long long faltam = static_cast<long long>(c.aceitos) - static_cast<long long>(v.convertidos) - 1;
      metricas.descartados = faltam > 0 ? faltam : 0;
      convAnterior = v;
      const ContagemEncode e = codificador.Ler();
      metricas.encodeFps = static_cast<double>(e.codificados - encAnterior.codificados);
      metricas.encodeP50Ms = e.p50Ms;
      metricas.encodeP95Ms = e.p95Ms;
      metricas.kbpsReais = static_cast<double>(e.bytes - encAnterior.bytes) * 8.0 / 1000.0;
      metricas.keyframes = static_cast<long long>(e.keyframes);
      metricas.spsInseridos = static_cast<long long>(e.spsInseridos);
      metricas.perdidos = static_cast<long long>(e.perdidos);
      metricas.recriacoes = static_cast<long long>(e.recriacoes);
      encAnterior = e;
      metricas.redeJson = RedeParaJson(enviador.Ler(), enviador.Usada());
      if (c.origemFechada) {
        EscreverLinha(FormatarLinha(t, metricas));
        std::fputs("golive-media: a origem da captura fechou\n", stderr);
        codigoFinal = kSaidaOrigemInexistente;
        break;
      }
    }
    EscreverLinha(FormatarLinha(t, metricas));
    if (args.segundos > 0 && t >= args.segundos) break;
  }

  pipelineParar = true;
#ifdef _WIN32
  pipeline.join();
#endif
  // Drena o que ainda estiver no encoder para o --saida e a rede, e fecha o arquivo; depois
  // TCHAU motivo 1 a cada sessao.
  codificador.Encerrar();
  enviador.Parar();
  if (!args.quadroNv12.empty()) {
    if (!conversor.DespejarUltima(args.quadroNv12, &erro)) {
      std::fprintf(stderr, "golive-media: %s\n", erro.c_str());
      if (codigoFinal == kSaidaOk) codigoFinal = kSaidaSemDespejo;
    }
  }
  captura.Parar();
  Sair(codigoFinal);
}
