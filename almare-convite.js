// Convite do Círculo ALMARE: a página que o convidado abre + a mensagem pronta pra mandar.
// /convite/geral = convite da ALMARE; /convite/<código> = convite de um membro (quem entra por ele fica
// ligado a esse membro em circulo_membros.indicado_por). ?para=Nome deixa o convite nominal.
const path = require('path');
const sharp = require('sharp');
const opentype = require('opentype.js');
const { criarOnda } = require('./almare-circulo');
const COOKIE_CONVITE = 'circulo_convite';
const FONTE = opentype.loadSync(path.join(__dirname, 'marca/fontes/cormorant.woff'));

// Cada convite tem um sinal próprio (?s=), sorteado quando a mensagem é montada: duas Marias recebem desenhos diferentes
const sinalConvite = v => String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
const sementeConvite = (nome, sinal) => (nome || 'almare').toLowerCase() + '|' + sinal;

// Cartão que aparece no WhatsApp: o círculo da pessoa com o nome dela no centro. O nome vira traço (não depende de fonte no servidor)
async function cartaoConvite(nome, sinal){
  const L = 1200, A = 630, cx = L / 2, cy = A / 2, R = 345, N = 40, onda = criarOnda(sementeConvite(nome, sinal));
  let aneis = '';
  for (let k = 0; k < N; k++) {
    const u = k / (N - 1); let d = '';
    for (let i = 0; i < 240; i++) { const a = i / 240 * Math.PI * 2, r = R * onda(u, a, 0); d += (i ? 'L' : 'M') + (cx + Math.cos(a) * r).toFixed(1) + ' ' + (cy + Math.sin(a) * r).toFixed(1); }
    aneis += `<path d="${d}Z" fill="none" stroke="${k % 6 === 0 ? '#f0dcb4' : '#c9a96e'}" stroke-width="${k % 6 === 0 ? 1.7 : 1.1}" opacity="${(0.95 - 0.7 * u).toFixed(2)}"/>`;
  }
  const texto = (t, y, tam, max, cor) => {
    const w = FONTE.getAdvanceWidth(t, tam), z = Math.min(tam, tam * max / w), lw = FONTE.getAdvanceWidth(t, z);
    return `<path d="${FONTE.getPath(t, cx - lw / 2, y, z).toPathData(1)}" fill="${cor}"/>`;
  };
  const linhas = quebrarNome(nome || 'Para você');
  const tam = linhas.length > 1 ? 66 : 92, y0 = cy + tam * 0.28 - (linhas.length - 1) * tam * 0.46;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${L}" height="${A}"><defs><radialGradient id="g"><stop offset="0" stop-color="#2a2115"/><stop offset="1" stop-color="#0a0a0a"/></radialGradient></defs>
    <rect width="${L}" height="${A}" fill="#0a0a0a"/><circle cx="${cx}" cy="${cy}" r="420" fill="url(#g)"/>${aneis}${linhas.map((t, i) => texto(t, y0 + i * tam * 0.92, tam, 285, '#f6ecd8')).join('')}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
}
// Nome comprido em duas linhas, pra caber no centro do círculo
function quebrarNome(n){
  const p = n.split(' '); if (n.length <= 10 || p.length < 2) return [n];
  let melhor = [n], dif = 99;
  for (let i = 1; i < p.length; i++) { const a = p.slice(0, i).join(' '), b = p.slice(i).join(' '), d = Math.abs(a.length - b.length); if (d < dif) { dif = d; melhor = [a, b]; } }
  return melhor;
}

// Só letras, espaço, ponto, hífen e apóstrofo: o nome vem do endereço, então não pode virar texto livre na página
function nomeConvidado(v){
  return String(v == null ? '' : v).normalize('NFC').replace(/[^\p{L}\p{M} .'’-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}
const paraScript = v => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ');

// Obras que ilustram o convite (código da obra). Se alguma sair do catálogo, entra outra obra visível.
const OBRAS_CONVITE = ['Revelação', 'Crepúsculo', 'Presença Múltipla'];

module.exports = function montar(app, { pool, esc, tagGA4, BASE_URL, OBRA_VISIVEL }) {
  const semAcento = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

  let obrasCache = { em: 0, lista: [] };
  async function obrasDoConvite(){
    if (Date.now() - obrasCache.em < 10 * 60 * 1000 && obrasCache.lista.length) return obrasCache.lista;
    const r = await pool.query(`SELECT id, nome, orientacao FROM almare_obras WHERE imagem_preview IS NOT NULL AND ${OBRA_VISIVEL} ORDER BY id`);
    const usadas = new Set();
    const lista = OBRAS_CONVITE.map(n => {
      const o = r.rows.find(x => semAcento(x.nome) === semAcento(n) && !usadas.has(x.id))
        || r.rows.find(x => /vertical/i.test(x.orientacao || '') && !usadas.has(x.id)) || r.rows.find(x => !usadas.has(x.id));
      if (!o) return null;
      usadas.add(o.id);
      return { id: o.id, nome: semAcento(o.nome) === semAcento(n) ? n : o.nome }; // legenda sempre com a grafia certa
    });
    obrasCache = { em: Date.now(), lista };
    return lista;
  }

  // Imagem da obra como arquivo (a mesma prévia do catálogo público), pra não embutir megas na página
  app.get('/obra-imagem/:id.jpg', async (req, res) => {
    try {
      const r = await pool.query(`SELECT imagem_preview FROM almare_obras WHERE id=$1 AND ${OBRA_VISIVEL}`, [parseInt(req.params.id) || 0]);
      const bruto = r.rows[0] && r.rows[0].imagem_preview;
      if (!bruto) return res.status(404).end();
      if (/^https?:/.test(bruto)) return res.redirect(bruto);
      const m = String(bruto).match(/^data:(image\/[a-z+]+);base64,(.*)$/s);
      res.set('Content-Type', m ? m[1] : 'image/jpeg').set('Cache-Control', 'public, max-age=86400');
      res.send(Buffer.from(m ? m[2] : String(bruto), 'base64'));
    } catch (e) { console.error('Imagem da obra:', e.message); res.status(500).end(); }
  });

  app.get('/convite', (req, res) => res.redirect('/convite/geral' + (req.query.para ? '?para=' + encodeURIComponent(nomeConvidado(req.query.para)) : '')));

  const cartoes = new Map();
  app.get('/convite/cartao.jpg', async (req, res) => {
    try {
      const nome = nomeConvidado(req.query.para), sinal = sinalConvite(req.query.s), chave = nome + '|' + sinal;
      let img = cartoes.get(chave);
      if (!img) { img = await cartaoConvite(nome, sinal); if (cartoes.size > 200) cartoes.clear(); cartoes.set(chave, img); }
      res.set('Content-Type', 'image/jpeg').set('Cache-Control', 'public, max-age=604800').send(img);
    } catch (e) { console.error('Cartão do convite:', e.message); res.redirect('/marca/convite.jpg'); }
  });

  app.get('/convite/:codigo', async (req, res) => {
    const codigo = req.params.codigo;
    let conviteId = '', quem = '', obras = [];
    if (codigo !== 'geral') {
      try {
        const r = await pool.query('SELECT cc.id, COALESCE(cm.apelido, cm.nome) AS nome FROM circulo_convites cc JOIN circulo_membros cm ON cm.id=cc.membro_id WHERE cc.codigo=$1 AND cc.ativo=true', [codigo]);
        if (r.rows.length) {
          conviteId = r.rows[0].id; quem = r.rows[0].nome;
          // Se a pessoa for ver as obras antes e se cadastrar outro dia, continua valendo quem convidou
          res.cookie(COOKIE_CONVITE, codigo, { httpOnly: true, sameSite: 'lax', maxAge: 60 * 24 * 60 * 60 * 1000 });
        }
      } catch (e) { console.error('Convite:', e.message); }
    }
    try { obras = await obrasDoConvite(); } catch (e) { console.error('Obras do convite:', e.message); }
    const para = nomeConvidado(req.query.para), sinal = sinalConvite(req.query.s);
    const linhasNome = quebrarNome(para || 'Para você'), centro = linhasNome.map(esc).join('<br>');
    const escala = Math.min(1, 7.5 / Math.max(...linhasNome.map(l => l.length))).toFixed(2); // nome comprido diminui pra caber no círculo
    const cartao = BASE_URL + '/convite/cartao.jpg?para=' + encodeURIComponent(para) + '&s=' + sinal;
    const entrar = '/cadastro-passo2?convite=' + conviteId;
    const quadro = (o, classe, prioridade) => o ? `<figure class="quadro ${classe}"><div class="moldura"><img src="/obra-imagem/${o.id}.jpg" alt="Obra ${esc(o.nome)}" ${prioridade ? 'fetchpriority="high"' : 'loading="lazy"'}></div><figcaption>${esc(o.nome)}</figcaption></figure>` : '';
    const tituloCartao = (para ? para + ', a maré trouxe um convite' : 'A maré trouxe um convite');
    const descricao = (quem ? quem + ' guardou um lugar para você' : 'Há um lugar para você') + ' no Círculo ALMARE. Toque para abrir.';

    res.set('Cache-Control', 'private, no-store');
    res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Convite para o Círculo ALMARE</title>${tagGA4()}
<meta name="description" content="${esc(descricao)}">
<meta name="theme-color" content="#0a0a0a">
<meta property="og:type" content="website"><meta property="og:site_name" content="ALMARE"><meta property="og:locale" content="pt_BR">
<meta property="og:title" content="${esc(tituloCartao)}"><meta property="og:description" content="${esc(descricao)}">
<meta property="og:image" content="${esc(cartao)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;1,400&family=Inter:wght@400;500&display=swap" rel="stylesheet">
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{--z:${escala};--fundo:#0a0a0a;--papel:#eadcc3;--tinta:#1b1610;--tinta-2:#54452f;--ouro:#c9a96e;--ouro-claro:#e8d5b0;--texto:#e8e4dc;--texto-2:#b5aea1}
body{background:var(--fundo);color:var(--texto);font:400 17px/1.75 'Inter',sans-serif;-webkit-font-smoothing:antialiased}
::selection{background:var(--ouro);color:#000}
a:focus-visible{outline:2px solid var(--ouro);outline-offset:4px}
h1,h2{font-family:'Cormorant Garamond',serif;font-weight:400;line-height:1.08;text-wrap:balance}
.botao{display:inline-block;font:500 16px/1.2 'Inter',sans-serif;padding:20px 36px;border-radius:60px;text-decoration:none;transition:background .3s cubic-bezier(.16,1,.3,1)}
.chegada{position:relative;background:var(--papel);color:var(--tinta);min-height:100svh;display:grid;align-items:center;padding:48px clamp(20px,5vw,64px) 120px}
.chegada>div{max-width:1240px;width:100%;margin:0 auto;display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);gap:clamp(24px,5vw,80px);align-items:center}
.chegada .logo{height:26px;width:auto;display:block;margin-bottom:clamp(32px,6vh,64px)}
.chegada h1{font-size:clamp(44px,6vw,84px);letter-spacing:-.02em;line-height:1;outline:none}
.chegada p{color:var(--tinta-2);margin:26px 0 38px;max-width:44ch}.chegada p strong{color:var(--tinta);font-weight:500}
.chegada .botao{background:var(--tinta);color:#fff}.chegada .botao:hover{background:#3a2f20}
.chegada a:focus-visible{outline-color:var(--tinta)}
.ja{display:inline-block;padding:14px 0;margin-left:26px;color:var(--tinta-2);font-size:15px;text-underline-offset:5px}
.selo{position:relative;aspect-ratio:1;width:min(100%,560px);margin:0 auto;display:grid;place-items:center}
.selo canvas{position:absolute;inset:0;width:100%;height:100%}
.selo span,.veu span{position:relative;font-family:'Cormorant Garamond',serif;line-height:.95;text-align:center;letter-spacing:-.01em}
.selo span{font-size:calc(clamp(32px,4.2vw,58px)*var(--z))}
.nota{font:italic 400 19px/1.4 'Cormorant Garamond',serif!important;color:var(--tinta-2);text-align:center;margin:0 auto!important;max-width:34ch!important}
.onda{position:absolute;left:0;right:0;bottom:-1px;width:100%;height:90px;display:block}
.veu{display:none;position:fixed;inset:0;z-index:10;width:100%;border:0;background:#0a0a0a;color:#f6ecd8;cursor:pointer;font:inherit;-webkit-tap-highlight-color:transparent}
.fechado .veu{display:block}.fechado,.fechado body{overflow:hidden}
.veu canvas{position:absolute;inset:0;width:100%;height:100%}
.veu .meio{position:absolute;left:50%;top:46%;transform:translate(-50%,-50%);width:min(46vw,300px);transition:opacity .5s,filter .7s,transform 1.1s cubic-bezier(.16,1,.3,1)}
.veu .meio span{display:block;font-size:calc(clamp(38px,min(11.5vw,8svh),76px)*var(--z))}
.veu .pe{position:absolute;left:24px;right:24px;bottom:clamp(28px,6svh,64px);font-size:16px;line-height:1.6;color:#cfc5b2;transition:opacity .35s}
.veu .pe b{display:block;font:400 24px/1.3 'Cormorant Garamond',serif;color:#f6ecd8;margin-bottom:6px}
.veu:focus-visible{outline:none}.veu:focus-visible .pe{text-decoration:underline;text-underline-offset:6px}
.abrindo .veu .meio{opacity:0;filter:blur(14px);transform:translate(-50%,-50%) scale(1.5)}.abrindo .veu .pe{opacity:0}
@keyframes emerge{from{opacity:0;transform:translateY(26px);filter:blur(8px)}to{opacity:1;transform:none;filter:none}}
.aberto .chegada .texto>*{animation:emerge 1.1s cubic-bezier(.16,1,.3,1) both}
.aberto .chegada .texto>:nth-child(2){animation-delay:.12s}.aberto .chegada .texto>:nth-child(3){animation-delay:.26s}.aberto .chegada .texto>:nth-child(n+4){animation-delay:.4s}
.quadro .moldura{background:#050505;padding:7px;border:5px solid #26221c;box-shadow:0 26px 50px rgba(0,0,0,.65);width:fit-content;max-width:100%}
.quadro img{display:block;max-width:100%;max-height:72svh;width:auto;height:auto}
.quadro figcaption{font:italic 400 18px/1.3 'Cormorant Garamond',serif;color:var(--texto-2);margin-top:18px}
.trecho{max-width:1240px;margin:0 auto;padding:clamp(72px,12vh,140px) clamp(20px,5vw,64px);display:grid;gap:clamp(36px,7vw,110px);align-items:center;grid-template-columns:minmax(0,.8fr) minmax(0,1.2fr)}
.trecho.inverso{grid-template-columns:minmax(0,1.2fr) minmax(0,.8fr)}
.trecho h2,.oficina h2{font-size:clamp(34px,4.2vw,54px);margin-bottom:26px}
.trecho p,.oficina p{max-width:58ch;color:var(--texto-2)}.trecho p+p,.oficina p+p{margin-top:18px}
.trecho .fala{font:400 clamp(23px,2.3vw,29px)/1.4 'Cormorant Garamond',serif;color:var(--ouro-claro);margin-top:28px;max-width:34ch}
.oficina{border-top:1px solid #29251e;border-bottom:1px solid #29251e;background:#100e0b}
.oficina>div{max-width:1240px;margin:0 auto;padding:clamp(64px,10vh,112px) clamp(20px,5vw,64px);display:grid;grid-template-columns:minmax(0,.8fr) minmax(0,1.2fr);gap:clamp(36px,7vw,110px);align-items:center}
.oficina h2{margin:0 0 26px}.oficina .quadro{order:-1}
.lista{list-style:none;margin-top:28px;max-width:58ch}
.lista li{padding:16px 0;border-top:1px solid #29251e;color:var(--texto-2)}.lista b{color:var(--texto);font-weight:500}
.fim{text-align:center;padding:clamp(72px,12vh,130px) 24px}.fim .selo{width:min(100%,460px);margin-bottom:34px}.fim .selo h2{position:relative;max-width:5.2em}
.fim h2{font-size:clamp(29px,3.6vw,42px);line-height:1}
.fim p{color:var(--texto-2);margin:20px auto 38px;max-width:44ch}
.fim .botao{background:var(--ouro);color:#000}.fim .botao:hover{background:var(--ouro-claro)}
.fim small{display:block;margin-top:22px;font-size:15px;color:var(--texto-2)}.fim small a{color:var(--ouro);text-underline-offset:5px}
@media(max-width:820px){
 .chegada>div,.trecho,.trecho.inverso,.oficina>div{grid-template-columns:minmax(0,1fr)}
 .chegada{padding-top:22px;align-items:start}
 .chegada>div{gap:18px}.chegada .lado{order:-1}.chegada .selo{width:min(74vw,300px)}.chegada .nota{font-size:17px!important;line-height:1.3!important;margin-top:4px!important}.chegada .logo{display:none}
 .chegada p{margin:18px 0 26px}
 .ja{display:block;margin:10px 0 0}
 .trecho.inverso .quadro{order:-1}
}
@media(prefers-reduced-motion:reduce){.aberto .chegada .texto>*{animation:none}.veu .meio{transition:opacity .2s}}
</style><script>document.documentElement.className='fechado'</script></head><body>
<button class="veu" id="veu" type="button" aria-label="Abrir o convite${para ? ' de ' + esc(para) : ''}"><canvas></canvas><div class="meio"><span>${centro}</span></div>
<div class="pe"><b>${quem ? esc(quem) + ' guardou um lugar para você' : 'Há um lugar guardado para você'}</b>Toque no círculo para abrir</div></button>
<main>
<section class="chegada"><div>
  <div class="texto">
    <img class="logo" src="/marca/almare-preta.png" alt="ALMARE">
    <h1 id="titulo" tabindex="-1">A maré trouxe você até aqui.</h1>
    <p>${quem ? `<strong>${esc(quem)}</strong> pensou em você e guardou` : 'Pensamos em você e guardamos'} um lugar no Círculo ALMARE, entre pessoas que vivem perto da arte e sabem parar diante dela.</p>
    <div><a class="botao" href="${entrar}">Ocupar o meu lugar</a><a class="ja" href="/login">Já faço parte</a></div>
  </div>
  <div class="lado"><div class="selo"><canvas data-circulo="papel"></canvas><span aria-hidden="true">${centro}</span></div>
  ${para ? '<p class="nota">Este círculo foi desenhado a partir do seu nome, só para este convite.</p>' : ''}</div>
</div><svg class="onda" viewBox="0 0 1440 90" preserveAspectRatio="none" aria-hidden="true"><path d="M0 52C180 12 330 10 520 40S880 92 1080 58 1340 18 1440 34V90H0Z" fill="#0a0a0a"/></svg></section>

<section class="trecho">
  ${quadro(obras[1], '')}
  <div>
    <h2>De onde a gente vem</h2>
    <p>A ALMARE nasceu em Teresina, no Piauí, dentro da Vista Signa, a nossa casa de comunicação visual. Lá, a imagem sempre teve um trabalho a fazer: indicar, informar, anunciar.</p>
    <p>A gente quis fazer também a outra imagem. A que não tem pressa. A que vai para a parede e, meses depois, ainda mostra alguma coisa que você não tinha visto.</p>
    <p class="fala">Olhar é automático. Ver é uma escolha. A ALMARE existe para quem escolhe ver.</p>
  </div>
</section>

<section class="oficina"><div>
  ${quadro(obras[0], '')}
  <div>
    <h2>Como uma obra chega até você</h2>
    <p>Cada obra é autoral e tem edição limitada e numerada. Quando a edição termina, ela não volta.</p>
    <p>A tela é impressa, esticada e emoldurada na nossa própria oficina. No verso vai o certificado, com o número que é só da sua peça.</p>
  </div>
</div></section>

<section class="trecho inverso">
  <div>
    <h2>O que é o Círculo</h2>
    <p>É como chamamos as pessoas que fazem parte disso. Quem já tem uma obra, quem ainda procura a sua e quem só gosta de estar por perto.</p>
    <ul class="lista">
      <li><b>Suas obras ficam em seu nome.</b> Um portfólio só seu, com cada peça que você tiver.</li>
      <li><b>Você vê antes de escolher.</b> Mande a foto da sua parede e veja a obra nela, em escala.</li>
      <li><b>Sua opinião chega até nós.</b> Conte o que gostaria de ver nas próximas coleções.</li>
    </ul>
  </div>
  ${quadro(obras[2], '')}
</section>

<section class="fim">
  <div class="selo"><canvas data-circulo="falta"></canvas><h2>${para ? 'Falta você, ' + esc(para.split(' ')[0]) + '.' : 'Falta você.'}</h2></div>
  <p>O círculo só se fecha com a sua chegada. Entrar é gratuito e leva poucos minutos.</p>
  <a class="botao" id="fechar" href="${entrar}">Ocupar o meu lugar</a>
  <small>Prefere olhar primeiro? <a href="/catalogo">Veja as obras</a></small>
</section>
</main>
<script>(function(){
${criarOnda.toString()}
var onda=criarOnda(${paraScript(sementeConvite(para, sinal))}), raiz=document.documentElement, calmo=matchMedia('(prefers-reduced-motion:reduce)').matches, TAU=Math.PI*2;
var CORES={noite:['201,169,110','246,230,196'],papel:['122,92,46','60,42,16'],falta:['201,169,110','246,230,196']};
function medir(c){ var d=Math.min(2,window.devicePixelRatio||1), w=c.clientWidth, h=c.clientHeight; if(c.width!==Math.round(w*d)||c.height!==Math.round(h*d)){c.width=Math.round(w*d);c.height=Math.round(h*d)} var x=c.getContext('2d'); x.setTransform(d,0,0,d,0,0); x.clearRect(0,0,w,h); return x }
// arco: quanto do círculo está desenhado (1 = fechado). abre: 0 a 1, os anéis correndo para fora como onda
function circulo(x,cx,cy,R,t,tom,arco,abre){
  var N=R<150?26:38, P=R<150?110:170, cor=CORES[tom], k, i, u, a, r, e, op;
  for(k=0;k<N;k++){ u=k/(N-1); e=Math.max(0,abre*1.7-(1-u)*0.7); op=(tom==='papel'?0.9-0.5*u:0.95-0.68*u)*Math.max(0,1-e*0.9); if(op<=0.01) continue;
    x.beginPath(); var fim=arco>=1?P:Math.floor(P*Math.min(1,arco+0.03*Math.sin(k*1.7)));
    for(i=arco<1?Math.round(P*.025*(1+Math.sin(k*2.3))):0;i<=fim;i++){ a=i/P*TAU+(arco<1?-0.35:0); r=R*onda(u,a,t)*(1+e*e*4); x.lineTo(cx+Math.cos(a)*r,cy+Math.sin(a)*r) }
    x.strokeStyle='rgba('+cor[k%6===0?1:0]+','+op.toFixed(3)+')'; x.lineWidth=(k%6===0?1.35:.9); x.stroke() }
}
function mare(x,w,h,p,t){ // três lâminas de água; a última é o papel do convite
  [['rgba(201,169,110,.35)',0,.05],['rgba(232,213,176,.6)',.1,.04],['#eadcc3',.2,.03]].forEach(function(c,n){
    var q=Math.max(0,Math.min(1,(p-c[1])/(1-.2))), y=h*(1.12-q*1.3), am=h*c[2]*(1-q*.4);
    x.beginPath(); x.moveTo(0,h); for(var i=0;i<=60;i++){var s=i/60; x.lineTo(s*w,y+Math.sin(s*5+t*2.1+n)*am+Math.sin(s*11-t*1.6+n*2)*am*.4)} x.lineTo(w,h); x.closePath(); x.fillStyle=c[0]; x.fill() }) }
var veu=document.getElementById('veu'), cv=veu.querySelector('canvas'), inicio=performance.now(), toque=0;
function quadroVeu(agora){
  if(!raiz.classList.contains('fechado')) return;
  var t=(agora-inicio)/1000, w=cv.clientWidth, h=cv.clientHeight, x=medir(cv), R=Math.min(w*.5,h*.42,420), surge=calmo?1:1-Math.pow(1-Math.min(1,t/2.2),3), p=toque?(agora-toque)/1000:0;
  var g=x.createRadialGradient(w/2,h*.46,0,w/2,h*.46,R*1.25); g.addColorStop(0,'rgba(201,169,110,'+(.17*surge)+')'); g.addColorStop(1,'rgba(201,169,110,0)'); x.fillStyle=g; x.fillRect(0,0,w,h);
  x.globalAlpha=surge; circulo(x,w/2,h*.46,R*(.86+.14*surge)*(1+.012*Math.sin(t*.9)),calmo?0:t,'noite',1,Math.min(1,p/1.5)); x.globalAlpha=1;
  if(toque) mare(x,w,h,Math.min(1,Math.max(0,(p-.35)/1.5)),t);
  if(toque&&p>1.9) return abrir();
  if(!calmo||toque) requestAnimationFrame(quadroVeu);
}
function abrir(){ raiz.className='aberto'; document.getElementById('titulo').focus({preventScroll:true}); iniciar() }
veu.onclick=function(){ if(toque) return; scrollTo(0,0); if(calmo) return abrir(); toque=performance.now(); raiz.classList.add('abrindo') };
if(location.hash==='#aberto') abrir(); else requestAnimationFrame(quadroVeu);
addEventListener('resize',function(){ if(calmo) requestAnimationFrame(quadroVeu); lista.forEach(pintar) });
// Círculos dentro da página: só se movem enquanto estão à vista
var lista=[].map.call(document.querySelectorAll('[data-circulo]'),function(c){return{c:c,tom:c.dataset.circulo,vista:false,desde:0,arco:0}}), rodando=false, fechando=false;
function pintar(o){ var agora=performance.now(), w=o.c.clientWidth, x=medir(o.c), f=calmo?1:1-Math.pow(1-Math.min(1,(agora-(o.desde||agora))/2400),3), alvo=o.tom==='falta'&&!fechando?.86:1; o.arco=calmo?alvo:(fechando?o.arco+(1-o.arco)*.16:alvo*f); if(o.arco>.995)o.arco=1;
  circulo(x,w/2,w/2,w*.46,calmo?0:agora/1000,o.tom,o.arco,0) }
function laco(){ var algum=false; lista.forEach(function(o){if(o.vista){algum=true;pintar(o)}}); rodando=algum&&!calmo; if(rodando) requestAnimationFrame(laco) }
function iniciar(){ var ob=new IntersectionObserver(function(es){es.forEach(function(e){var o=lista.find(function(z){return z.c===e.target}); o.vista=e.isIntersecting; if(o.vista&&!o.desde)o.desde=performance.now()}); if(!rodando) laco()},{threshold:.15}); lista.forEach(function(o){ob.observe(o.c)}) }
// "Falta você": ao escolher entrar, o círculo se fecha
var b=document.getElementById('fechar'); b.onpointerenter=b.onfocus=b.onpointerdown=function(){fechando=true;if(calmo)laco()}; b.onpointerleave=b.onblur=function(){fechando=false};
})();</script>
</body></html>`);
  });

  // Quem convidou: vale o convite do formulário; se não veio, o último convite aberto neste navegador
  async function conviteDoCadastro(req, conviteId){
    try {
      const id = /^\d{1,9}$/.test(String(conviteId || '')) ? parseInt(conviteId) : null;
      const codigo = req.cookies && req.cookies[COOKIE_CONVITE];
      const r = id ? await pool.query('SELECT id, membro_id FROM circulo_convites WHERE id=$1 AND ativo=true', [id])
        : codigo ? await pool.query('SELECT id, membro_id FROM circulo_convites WHERE codigo=$1 AND ativo=true', [String(codigo)]) : { rows: [] };
      return r.rows[0] || null;
    } catch (e) { console.error('Convite do cadastro:', e.message); return null; }
  }

  // Bloco "mandar convite": nome da pessoa -> mensagem pronta -> WhatsApp ou copiar.
  // opcoes = [{ rotulo, nome, link }]; com mais de uma aparece a escolha de quem convida.
  function blocoConvite(opcoes){
    return `
    <div class="card" id="bloco-convite">
      ${opcoes.length > 1 ? `<div class="field"><label for="cv-quem">Quem está convidando</label><select id="cv-quem">${opcoes.map((o, i) => `<option value="${i}">${esc(o.rotulo)}</option>`).join('')}</select>
      <p id="cv-nota" style="font-size:12px;color:#a49c8e;margin-top:8px;line-height:1.6;"></p></div>` : ''}
      <div class="field" id="cv-chamado" hidden><label for="cv-apelido" id="cv-rotulo"></label><input id="cv-apelido" maxlength="40" placeholder="O nome do dia a dia. Ex.: Júnior" autocomplete="off">
      <p id="cv-salvo" role="status" style="font-size:12px;color:#a49c8e;margin-top:8px;line-height:1.6;"></p></div>
      <div class="field"><label for="cv-nome">Nome de quem vai receber</label><input id="cv-nome" maxlength="40" placeholder="Ex.: Maria" autocomplete="off"></div>
      <div class="field"><label for="cv-msg">Mensagem (pode ajustar antes de enviar)</label><textarea id="cv-msg" style="min-height:300px;line-height:1.6;"></textarea></div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" id="cv-zap">Enviar pelo WhatsApp</button>
        <button type="button" class="btn btn-outline" id="cv-copiar">Copiar mensagem</button>
        <a class="btn btn-outline" id="cv-ver" target="_blank" rel="noopener">Ver o convite</a>
      </div>
    </div>
    <script>(function(){
      var SINAL=Math.random().toString(36).slice(2,8), OP=${paraScript(opcoes)}, $=function(i){return document.getElementById(i)}, quem=$('cv-quem');
      function atual(){ return OP[quem ? +quem.value : 0]; }
      function link(){ var n=$('cv-nome').value.trim(); return atual().link+(n?'?para='+encodeURIComponent(n)+'&s='+SINAL:''); }
      function montar(){
        var o=atual(), n=$('cv-nome').value.trim(), daCasa=o.casa;
        $('cv-msg').value='Oi'+(n?', '+n:'')+'! Aqui é '+o.nome+(daCasa?', da ALMARE':'')+'.\\n\\n'+
          'Guardei um lugar para você no Círculo ALMARE, um grupo de pessoas que vive perto da arte e das obras '+(daCasa?'que a gente cria aqui em Teresina.':'da ALMARE.')+'\\n\\n'+
          (n?'O seu convite foi desenhado a partir do seu nome. Abra com calma:':'O seu convite está aqui. Abra com calma:')+'\\n'+link();
        $('cv-ver').href=link();
        if($('cv-nota')) $('cv-nota').textContent=daCasa?'Quem entrar por este convite não fica ligado a nenhum especificador.':'Quem entrar por este convite fica ligado a '+(o.nome!==o.completo?o.nome+' ('+o.completo+')':o.nome)+', e as compras dessa pessoa geram comissão para ele(a).';
      }
      // Nome pelo qual quem convida é conhecido: grava sozinho e já entra na mensagem e no convite
      function chamado(){ var o=atual(); $('cv-chamado').hidden=!o.salvar; if(!o.salvar) return; $('cv-rotulo').textContent=o.eu?'Como você gosta de ser chamado':'Como '+o.completo+' é conhecido(a)'; $('cv-apelido').value=o.apelido;
        $('cv-salvo').textContent=o.apelido?'É assim que o convite chega assinado.':'Sem isso, o convite chega assinado com o nome completo.' }
      $('cv-apelido').oninput=function(){ var o=atual(); o.nome=this.value.trim()||o.completo; montar(); $('cv-salvo').textContent='' };
      $('cv-apelido').onchange=function(){ var o=atual(); $('cv-salvo').textContent='Salvando...';
        fetch(o.salvar,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({apelido:this.value})}).then(function(r){return r.json()}).then(function(d){ if(d.erro) throw 0; o.apelido=d.apelido; o.nome=d.apelido||o.completo; if(atual()===o){montar();chamado();$('cv-salvo').textContent='Salvo. '+$('cv-salvo').textContent} })
        .catch(function(){ if(atual()===o) $('cv-salvo').textContent='Não foi possível salvar. Atualize a página e tente de novo.' }) };
      $('cv-nome').oninput=montar; $('cv-nome').onchange=function(){SINAL=Math.random().toString(36).slice(2,8);montar()}; if(quem) quem.onchange=function(){montar();chamado()}; montar(); chamado();
      $('cv-zap').onclick=function(){ window.open('https://wa.me/?text='+encodeURIComponent($('cv-msg').value),'_blank','noopener'); };
      $('cv-copiar').onclick=function(){ var b=this; function ok(){ b.textContent='Mensagem copiada'; setTimeout(function(){b.textContent='Copiar mensagem'},2500); }
        navigator.clipboard.writeText($('cv-msg').value).then(ok,function(){ $('cv-msg').select(); document.execCommand('copy'); ok(); }); };
    })();</script>`;
  }
  return { conviteDoCadastro, blocoConvite, nomeConvidado, COOKIE_CONVITE };
};
