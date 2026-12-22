// Convite do Círculo ALMARE: a página que o convidado abre + a mensagem pronta pra mandar.
// /convite/geral = convite da ALMARE; /convite/<código> = convite de um membro (quem entra por ele fica
// ligado a esse membro em circulo_membros.indicado_por). ?para=Nome deixa o convite nominal.
const COOKIE_CONVITE = 'circulo_convite';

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

  app.get('/convite/:codigo', async (req, res) => {
    const codigo = req.params.codigo;
    let conviteId = '', quem = '', obras = [];
    if (codigo !== 'geral') {
      try {
        const r = await pool.query('SELECT cc.id, cm.nome FROM circulo_convites cc JOIN circulo_membros cm ON cm.id=cc.membro_id WHERE cc.codigo=$1 AND cc.ativo=true', [codigo]);
        if (r.rows.length) {
          conviteId = r.rows[0].id; quem = r.rows[0].nome;
          // Se a pessoa for ver as obras antes e se cadastrar outro dia, continua valendo quem convidou
          res.cookie(COOKIE_CONVITE, codigo, { httpOnly: true, sameSite: 'lax', maxAge: 60 * 24 * 60 * 60 * 1000 });
        }
      } catch (e) { console.error('Convite:', e.message); }
    }
    try { obras = await obrasDoConvite(); } catch (e) { console.error('Obras do convite:', e.message); }
    const para = nomeConvidado(req.query.para);
    const entrar = '/cadastro-passo2?convite=' + conviteId;
    const quadro = (o, classe, prioridade) => o ? `<figure class="quadro ${classe}"><div class="moldura"><img src="/obra-imagem/${o.id}.jpg" alt="Obra ${esc(o.nome)}" ${prioridade ? 'fetchpriority="high"' : 'loading="lazy"'}></div><figcaption>${esc(o.nome)}</figcaption></figure>` : '';
    const tituloCartao = (para ? para + ', este convite é seu' : 'Um convite para você');
    const descricao = (quem ? quem + ' convidou você' : 'A ALMARE convida você') + ' para fazer parte do Círculo. Abra para conhecer a nossa história.';

    res.set('Cache-Control', 'private, no-store');
    res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Convite para o Círculo ALMARE</title>${tagGA4()}
<meta name="description" content="${esc(descricao)}">
<meta name="theme-color" content="#0a0a0a">
<meta property="og:type" content="website"><meta property="og:site_name" content="ALMARE"><meta property="og:locale" content="pt_BR">
<meta property="og:title" content="${esc(tituloCartao)}"><meta property="og:description" content="${esc(descricao)}">
<meta property="og:image" content="${esc(BASE_URL)}/marca/convite.jpg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;1,400&family=Inter:wght@400;500&display=swap" rel="stylesheet">
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{--fundo:#0a0a0a;--papel:#eadcc3;--tinta:#1b1610;--tinta-2:#54452f;--ouro:#c9a96e;--ouro-claro:#e8d5b0;--texto:#e8e4dc;--texto-2:#b5aea1}
body{background:var(--fundo);color:var(--texto);font:400 17px/1.75 'Inter',sans-serif;-webkit-font-smoothing:antialiased}
::selection{background:var(--ouro);color:#000}
a:focus-visible{outline:2px solid var(--ouro);outline-offset:4px}
h1,h2{font-family:'Cormorant Garamond',serif;font-weight:400;line-height:1.08;text-wrap:balance}
.abertura{min-height:100svh;display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr);gap:clamp(32px,6vw,96px);align-items:center;max-width:1240px;margin:0 auto;padding:48px clamp(20px,5vw,64px)}
.cartao{background:var(--papel);color:var(--tinta);padding:clamp(32px,5vw,68px) clamp(26px,5vw,64px);box-shadow:0 30px 70px rgba(0,0,0,.6);border-radius:2px}
.cartao img{height:26px;width:auto;display:block;margin-bottom:clamp(40px,7vh,76px)}
.cartao h1{font-size:clamp(42px,5.4vw,72px);letter-spacing:-.015em;overflow-wrap:anywhere}
.cartao p{color:var(--tinta-2);margin:24px 0 36px;max-width:42ch}
.cartao p strong{color:var(--tinta);font-weight:500}
.botao{display:inline-block;font:500 15px/1.2 'Inter',sans-serif;padding:19px 34px;border-radius:2px;text-decoration:none;transition:background .25s cubic-bezier(.16,1,.3,1)}
.cartao .botao{background:var(--tinta);color:#fff}.cartao .botao:hover{background:#3a2f20}
.cartao a:focus-visible{outline-color:var(--tinta)}
.ja{display:inline-block;padding:12px 0;margin-left:26px;color:var(--tinta-2);font-size:15px;text-underline-offset:5px}
.quadro .moldura{background:#050505;padding:7px;border:5px solid #26221c;box-shadow:0 26px 50px rgba(0,0,0,.65);width:fit-content;max-width:100%}
.quadro img{display:block;max-width:100%;max-height:72svh;width:auto;height:auto}
.quadro figcaption{font:italic 400 18px/1.3 'Cormorant Garamond',serif;color:var(--texto-2);margin-top:18px}
@keyframes luz{from{filter:brightness(.28) saturate(.6)}to{filter:none}}
.capa img{animation:luz 2.6s cubic-bezier(.16,1,.3,1) both}
.trecho{max-width:1240px;margin:0 auto;padding:clamp(72px,12vh,140px) clamp(20px,5vw,64px);display:grid;gap:clamp(36px,7vw,110px);align-items:center;grid-template-columns:minmax(0,.8fr) minmax(0,1.2fr)}
.trecho.inverso{grid-template-columns:minmax(0,1.2fr) minmax(0,.8fr)}
.trecho h2,.oficina h2{font-size:clamp(34px,4.2vw,54px);margin-bottom:26px}
.trecho p,.oficina p{max-width:58ch;color:var(--texto-2)}.trecho p+p,.oficina p+p{margin-top:18px}
.trecho .fala{font:400 clamp(23px,2.3vw,29px)/1.4 'Cormorant Garamond',serif;color:var(--ouro-claro);margin-top:28px;max-width:34ch}
.oficina{border-top:1px solid #29251e;border-bottom:1px solid #29251e;background:#100e0b}
.oficina>div{max-width:1240px;margin:0 auto;padding:clamp(64px,10vh,112px) clamp(20px,5vw,64px);display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.2fr);gap:clamp(24px,6vw,96px)}
.oficina h2{margin:0}
.lista{list-style:none;margin-top:28px;max-width:58ch}
.lista li{padding:16px 0;border-top:1px solid #29251e;color:var(--texto-2)}.lista b{color:var(--texto);font-weight:500}
.fim{text-align:center;padding:clamp(88px,16vh,170px) 24px}
.fim h2{font-size:clamp(46px,7vw,84px);letter-spacing:-.015em}
.fim p{color:var(--texto-2);margin:20px auto 38px;max-width:44ch}
.fim .botao{background:var(--ouro);color:#000}.fim .botao:hover{background:var(--ouro-claro)}
.fim small{display:block;margin-top:22px;font-size:15px;color:var(--texto-2)}.fim small a{color:var(--ouro);text-underline-offset:5px}
@media(max-width:820px){
 .abertura,.trecho,.trecho.inverso,.oficina>div{grid-template-columns:minmax(0,1fr)}
 .abertura{padding-top:20px;gap:44px;align-content:start}
 .ja{display:block;margin:12px 0 -10px}
 .trecho.inverso .quadro{order:-1}
}
@media(prefers-reduced-motion:reduce){.capa img{animation:none}}
</style></head><body>
<main>
<section class="abertura">
  <div class="cartao">
    <img src="/marca/almare-preta.png" alt="ALMARE">
    <h1>${para ? esc(para) + ', este convite é seu.' : 'Este convite é seu.'}</h1>
    <p>${quem ? `<strong>${esc(quem)}</strong> quer ver você no Círculo ALMARE,` : 'Queremos você no Círculo ALMARE,'} o grupo de pessoas que vive perto das nossas obras e ajuda a levar essa história adiante.</p>
    <a class="botao" href="${entrar}">Aceitar o convite</a><a class="ja" href="/login">Já faço parte</a>
  </div>
  ${quadro(obras[0], 'capa', true)}
</section>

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
  <h2>Como uma obra chega até você</h2>
  <div>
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
  <h2>${para ? 'Falta você, ' + esc(para) + '.' : 'Falta você.'}</h2>
  <p>Entrar é gratuito e leva poucos minutos.</p>
  <a class="botao" href="${entrar}">Aceitar o convite</a>
  <small>Prefere olhar primeiro? <a href="/catalogo">Veja as obras</a></small>
</section>
</main></body></html>`);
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
      <div class="field"><label for="cv-nome">Nome de quem vai receber</label><input id="cv-nome" maxlength="40" placeholder="Ex.: Maria" autocomplete="off"></div>
      <div class="field"><label for="cv-msg">Mensagem (pode ajustar antes de enviar)</label><textarea id="cv-msg" style="min-height:430px;line-height:1.6;"></textarea></div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" id="cv-zap">Enviar pelo WhatsApp</button>
        <button type="button" class="btn btn-outline" id="cv-copiar">Copiar mensagem</button>
        <a class="btn btn-outline" id="cv-ver" target="_blank" rel="noopener">Ver o convite</a>
      </div>
    </div>
    <script>(function(){
      var OP=${paraScript(opcoes)}, $=function(i){return document.getElementById(i)}, quem=$('cv-quem');
      function atual(){ return OP[quem ? +quem.value : 0]; }
      function link(){ var n=$('cv-nome').value.trim(); return atual().link+(n?'?para='+encodeURIComponent(n):''); }
      function montar(){
        var o=atual(), n=$('cv-nome').value.trim(), daCasa=o.casa;
        $('cv-msg').value='Oi'+(n?', '+n:'')+'! Aqui é '+o.nome+(daCasa?', da ALMARE':'')+'.\\n\\n'+
          'Quero te fazer um convite: vem fazer parte do Círculo ALMARE, um grupo de pessoas que vive perto da arte e das obras '+(daCasa?'que a gente cria aqui em Teresina.':'da ALMARE.')+'\\n\\n'+
          'Este convite é seu. Nele '+(daCasa?'a gente conta':'eles contam')+' como tudo começou e como cada obra nasce:\\n'+link()+'\\n\\n'+
          'Entrar é gratuito e leva poucos minutos. Vou ficar feliz em ter você '+(daCasa?'com a gente.':'por lá.');
        $('cv-ver').href=link();
        if($('cv-nota')) $('cv-nota').textContent=daCasa?'Quem entrar por este convite não fica ligado a nenhum especificador.':'Quem entrar por este convite fica ligado a '+o.nome+', e as compras dessa pessoa geram comissão para ele(a).';
      }
      $('cv-nome').oninput=montar; if(quem) quem.onchange=montar; montar();
      $('cv-zap').onclick=function(){ window.open('https://wa.me/?text='+encodeURIComponent($('cv-msg').value),'_blank','noopener'); };
      $('cv-copiar').onclick=function(){ var b=this; function ok(){ b.textContent='Mensagem copiada'; setTimeout(function(){b.textContent='Copiar mensagem'},2500); }
        navigator.clipboard.writeText($('cv-msg').value).then(ok,function(){ $('cv-msg').select(); document.execCommand('copy'); ok(); }); };
    })();</script>`;
  }
  return { conviteDoCadastro, blocoConvite, COOKIE_CONVITE };
};
