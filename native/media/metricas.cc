#include "metricas.h"

#include <cstdio>
#include <mutex>

namespace {

std::mutex g_saida;

std::string NumOuNulo(double v, int casas = 1) {
  if (v < 0) return "null";
  char buf[32];
  std::snprintf(buf, sizeof buf, "%.*f", casas, v);
  return buf;
}

}  // namespace

std::string FormatarLinha(int t, const Metricas& m) {
  std::string s = "{\"t\":" + std::to_string(t);
  s += ",\"fps_alvo\":" + std::to_string(m.fpsAlvo);
  s += ",\"kbps_alvo\":" + std::to_string(m.kbpsAlvo.load());
  s += ",\"captura\":" + NumOuNulo(m.capturaFps);
  s += ",\"chegada\":" + NumOuNulo(m.chegadaFps);
  s += ",\"tamanho\":";
  s += m.largura > 0 ? "\"" + std::to_string(m.largura) + "x" + std::to_string(m.altura) + "\"" : std::string("null");
  s += ",\"idade_ultimo_quadro_ms\":" + NumOuNulo(m.idadeMs);
  s += ",\"redimensionamentos\":" +
       (m.redimensionamentos < 0 ? std::string("null") : std::to_string(m.redimensionamentos));
  s += ",\"conversao\":" + NumOuNulo(m.conversaoFps);
  s += ",\"conversao_ms_p50\":" + NumOuNulo(m.conversaoP50Ms, 3);
  s += ",\"conversao_ms_p95\":" + NumOuNulo(m.conversaoP95Ms, 3);
  s += ",\"saida\":";
  s += m.saidaLargura > 0 ? "\"" + std::to_string(m.saidaLargura) + "x" + std::to_string(m.saidaAltura) + "\""
                          : std::string("null");
  s += ",\"descartados\":" + (m.descartados < 0 ? std::string("null") : std::to_string(m.descartados));
  s += ",\"encode\":" + NumOuNulo(m.encodeFps);
  s += ",\"encode_ms_p50\":" + NumOuNulo(m.encodeP50Ms, 3);
  s += ",\"encode_ms_p95\":" + NumOuNulo(m.encodeP95Ms, 3);
  s += ",\"kbps_reais\":" + NumOuNulo(m.kbpsReais, 0);
  auto inteiro = [](long long v) { return v < 0 ? std::string("null") : std::to_string(v); };
  s += ",\"keyframes\":" + inteiro(m.keyframes);
  s += ",\"sps_inseridos\":" + inteiro(m.spsInseridos);
  s += ",\"perdidos\":" + inteiro(m.perdidos);
  s += ",\"recriacoes\":" + inteiro(m.recriacoes);
  s += ",\"encoder\":";
  if (m.encoderNome.empty()) {
    s += "null";
  } else {
    // Nome do MFT: sem aspas nem barras na pratica; escapa por garantia.
    s += '"';
    for (const char c : m.encoderNome) {
      if (c == '"' || c == '\\') s += '\\';
      if (static_cast<unsigned char>(c) >= 0x20) s += c;
    }
    s += '"';
  }
  s += ",\"rede\":" + m.redeJson;
  s += ",\"gpu\":" + m.gpuJson;
  s += "}";
  return s;
}

void EscreverLinha(const std::string& linha) {
  std::lock_guard<std::mutex> lock(g_saida);
  std::fwrite(linha.data(), 1, linha.size(), stdout);
  std::fputc('\n', stdout);
  std::fflush(stdout);
}
