'use strict';
// Janela de teste para a captura do golive-media (P1.3): anima sem parar, na
// taxa do monitor, para a captura de janela ter quadro novo o tempo todo.
// Roda com o Electron do projeto (quem chama e captura-janela.js):
//
//   electron tools/media-nativo/janela-animada.js [--redimensionar <s>] [--fechar <s>] [--ruido]
//                                                  [--tamanho LxA] [--sem-moldura] [--tela-cheia]
//
// stdout: uma linha JSON {"hwnd":"<decimal>"} quando a janela aparece.
// O roteiro vai por argumento, contado da hora em que a janela aparece: o
// Electron no Windows nao le o stdin do processo principal.
//   --redimensionar <s>  muda o conteudo de 800x600 para 1024x700 aos <s> segundos
//   --fechar <s>         fecha aos <s> segundos
//   --ruido              faixa de ruido aleatorio no quarto de baixo (exige taxa do encoder)
//   --tamanho LxA        conteudo inicial (padrao 800x600)
//   --sem-moldura        sem borda nem titulo, no canto (0,0); o Windows ainda encolhe a janela
//                        para caber na area de trabalho (acima da barra de tarefas)
//   --tela-cheia         tela cheia no monitor principal: a captura sai no tamanho exato do
//                        monitor (1920x1080 para a amostra 1080p do P2.5)
//   --parar <s>          para de animar aos <s> segundos (tela parada, P2.7: o WGC deixa de
//                        entregar quadro)

const { app, BrowserWindow } = require('electron');

const segundos = (nome) => {
  const i = process.argv.indexOf(nome);
  const v = i > 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isFinite(v) && v > 0 ? v : null;
};

const PAGINA = `<!doctype html><meta charset="utf-8"><title>golive-media: janela animada</title>
<style>html,body{margin:0;height:100%;background:#111;overflow:hidden}
#c{position:absolute;width:120px;height:120px;background:#e33;border-radius:12px}
#n{position:absolute;right:12px;bottom:8px;color:#eee;font:20px monospace;z-index:2}
#c{z-index:1}
#r{position:absolute;left:0;bottom:0;width:100%;height:25%;display:none}</style>
<canvas id="r"></canvas><div id="c"></div><div id="n"></div>
<script>
let q = 0;
const c = document.getElementById('c'), n = document.getElementById('n');
const r = document.getElementById('r');
const ruido = location.hash === '#ruido';
if (ruido) r.style.display = 'block';
function pintarRuido() {
  if (r.width !== r.clientWidth || r.height !== r.clientHeight) {
    r.width = r.clientWidth;
    r.height = r.clientHeight;
  }
  const ctx = r.getContext('2d');
  const img = ctx.createImageData(r.width, r.height);
  const px = new Uint32Array(img.data.buffer);
  for (let i = 0; i < px.length; i += 1) {
    const v = (Math.random() * 256) | 0;
    px[i] = 0xff000000 | (v << 16) | (v << 8) | v;
  }
  ctx.putImageData(img, 0, 0);
}
function passo(t) {
  if (window.parar) return;
  q += 1;
  if (ruido) pintarRuido();
  const w = innerWidth - 120, h = innerHeight - 120;
  c.style.left = (w / 2 + Math.sin(t / 400) * w / 2) + 'px';
  c.style.top = (h / 2 + Math.cos(t / 300) * h / 2) + 'px';
  n.textContent = q;
  requestAnimationFrame(passo);
}
requestAnimationFrame(passo);
</script>`;

const [largura, altura] = (() => {
  const i = process.argv.indexOf('--tamanho');
  const m = i > 0 ? /^(\d+)x(\d+)$/.exec(process.argv[i + 1] || '') : null;
  return m ? [Number(m[1]), Number(m[2])] : [800, 600];
})();
const semMoldura = process.argv.includes('--sem-moldura');

void app.whenReady().then(() => {
  const janela = new BrowserWindow({
    width: largura,
    height: altura,
    useContentSize: true,
    show: false,
    frame: !semMoldura,
    fullscreen: process.argv.includes('--tela-cheia'),
    ...(semMoldura ? { x: 0, y: 0, resizable: false, enableLargerThanScreen: true } : {}),
    webPreferences: { backgroundThrottling: false },
  });
  const hash = process.argv.includes('--ruido') ? '#ruido' : '';
  janela.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGINA)}${hash}`);
  janela.once('ready-to-show', () => {
    janela.showInactive();
    const hwnd = janela.getNativeWindowHandle().readBigUInt64LE(0);
    process.stdout.write(`${JSON.stringify({ hwnd: hwnd.toString() })}\n`);
    const redimensionar = segundos('--redimensionar');
    const fechar = segundos('--fechar');
    const parar = segundos('--parar');
    if (parar) setTimeout(() => janela.webContents.executeJavaScript('window.parar = true'), parar * 1000);
    if (redimensionar) setTimeout(() => janela.setContentSize(1024, 700), redimensionar * 1000);
    if (fechar) setTimeout(() => app.quit(), fechar * 1000);
  });
});

app.on('window-all-closed', () => app.quit());
