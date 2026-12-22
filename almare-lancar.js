// Lançar pedido (admin): cliente + especificador + obra(s) + valor -> comissão calculada.
// Quem ganha a comissão é o membro_id do pedido (mesma regra do carrinho). comissao_percentual fica gravada no
// pedido: 0.10 com especificador, 0 sem. O lançamento da comissão continua num ponto só: concederBonusPedido.
const TAXA_ESPECIFICADOR = 0.10;
const cent = v => Math.round(v * 100) / 100;

// Aceita 1349 · 1349,90 · 1.349,90 · 1.349 · 1349.90
function lerValor(v){
  let s = String(v == null ? '' : v).replace(/[R$\s]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  return /^\d+(\.\d{1,2})?$/.test(s) ? Number(s) : NaN;
}

module.exports = function montar(app, d) {
  const { pool, authAdmin, html, esc, OBRA_VISIVEL, MOLDURA_NOME, tamanhosDaObra, confirmarPagamentoPedido, garantirLinkPublico, blocoConvite, nomeConvidado, BASE_URL } = d;
  const brl = v => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const dataBR = v => v ? new Date(v).toLocaleDateString('pt-BR', { timeZone: 'America/Fortaleza' }) : '';
  const voltar = (href, t) => `<a href="${href}" style="display:inline-block;padding:8px 0;margin-bottom:16px;font-size:13px;color:#a49c8e;">← ${t}</a>`;
  const STATUS = { AGUARDANDO_PAGAMENTO: ['Aguardando pagamento', 'badge-pending'], PAGO: ['Pago', 'badge-success'], CANCELADO: ['Cancelado', 'badge-muted'] };
  const selo = s => { const x = STATUS[s] || [s, 'badge-muted']; return `<span class="badge ${x[1]}" style="white-space:nowrap;">${esc(x[0])}</span>`; };

  const SQL_ESPECIFICADOR = `EXISTS (SELECT 1 FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id WHERE mf.membro_id=m.id AND mf.ativo=true AND f.slug='especificador')`;
  // No controle do admin vão sempre os dois nomes: "Júnior (José Bezerra)", porque pode haver mais de um Júnior
  const DOIS_NOMES = a => `CASE WHEN COALESCE(${a}.apelido,'')<>'' AND LOWER(${a}.apelido)<>LOWER(${a}.nome) THEN ${a}.apelido || ' (' || ${a}.nome || ')' ELSE ${a}.nome END`;
  const especificadores = async () => (await pool.query(`SELECT m.id, m.nome, m.apelido, ${DOIS_NOMES('m')} AS dois, m.cidade FROM circulo_membros m WHERE ${SQL_ESPECIFICADOR} ORDER BY m.nome`)).rows;

  // ── Busca dos três campos (cliente, especificador, obra) ──
  app.get('/admin/pedidos/buscar', authAdmin, async (req, res) => {
    try {
      const q = norm(req.query.q).trim(), dig = q.replace(/\D/g, '');
      const palavras = q.split(/\s+/).filter(Boolean);
      const bate = (texto, doc) => palavras.every(p => norm(texto).includes(p)) || (dig.length >= 4 && String(doc || '').replace(/\D/g, '').includes(dig));
      let itens = [];
      if (req.query.tipo === 'obra') {
        const r = await pool.query(`SELECT id, codigo, nome, colecao FROM almare_obras WHERE ${OBRA_VISIVEL} ORDER BY nome`);
        itens = r.rows.filter(o => bate(o.nome + ' ' + o.codigo + ' ' + (o.colecao || ''))).map(o => ({ id: o.id, titulo: o.nome, sub: [o.codigo, o.colecao].filter(Boolean).join(' · '), img: '/obra-imagem/' + o.id + '.jpg' }));
      } else if (req.query.tipo === 'especificador') {
        itens = (await especificadores()).filter(m => bate(m.nome + ' ' + (m.apelido || ''))).map(m => ({ id: m.id, titulo: m.dois, sub: m.cidade || '' }));
      } else {
        const r = await pool.query(`SELECT m.id, m.nome, m.email, m.documento, m.cidade, m.apelido, i.id AS esp_id, ${DOIS_NOMES('i')} AS esp_nome FROM circulo_membros m
          LEFT JOIN circulo_membros i ON i.id=m.indicado_por AND ${SQL_ESPECIFICADOR.replace('m.id', 'i.id')} ORDER BY m.nome`);
        itens = r.rows.filter(m => bate(m.nome + ' ' + (m.apelido || '') + ' ' + (m.email || ''), m.documento)).map(m => ({ id: m.id, titulo: m.nome, sub: [m.apelido, m.email, m.cidade].filter(Boolean).join(' · '), esp: m.esp_id ? { id: m.esp_id, titulo: m.esp_nome } : null }));
      }
      res.json({ itens: itens.slice(0, 20), total: itens.length });
    } catch (e) { console.error('Buscar (lançar pedido):', e.message); res.status(500).json({ erro: 'Não foi possível buscar agora. Tente de novo.' }); }
  });
  app.get('/admin/pedidos/tamanhos/:obraId', authAdmin, async (req, res) => {
    try { res.json({ tamanhos: await tamanhosDaObra(parseInt(req.params.obraId) || 0) }); }
    catch (e) { res.status(500).json({ erro: 'Não foi possível carregar os tamanhos.' }); }
  });

  // ── Convidar cliente ──
  app.get('/admin/convidar', authAdmin, async (req, res) => {
    const r = await pool.query(`SELECT m.id, m.nome, m.apelido, (SELECT codigo FROM circulo_convites c WHERE c.membro_id=m.id AND c.ativo=true ORDER BY id LIMIT 1) AS codigo FROM circulo_membros m WHERE ${SQL_ESPECIFICADOR} ORDER BY m.nome`);
    const op = [{ rotulo: 'Eu, pela ALMARE', nome: 'Anderson', casa: true, link: BASE_URL + '/convite/geral' }]
      .concat(r.rows.filter(m => m.codigo).map(m => ({ rotulo: (m.apelido ? m.apelido + ' · ' : '') + m.nome + ' (especificador)', nome: m.apelido || m.nome, completo: m.nome, apelido: m.apelido || '', salvar: '/admin/membros/' + m.id + '/apelido', link: BASE_URL + '/convite/' + m.codigo })));
    res.send(html('Convidar', `<div class="container-sm" style="padding:0;">${voltar('/admin', 'Painel')}<h2 style="font-size:30px;margin-bottom:8px;">Convidar para o Círculo</h2>
      <p style="color:#a49c8e;line-height:1.7;margin-bottom:24px;">Se o cliente é de um especificador, escolha o nome dele. O especificador também encontra o próprio convite em “Convidar”, na conta dele.</p>${blocoConvite(op)}</div>`));
  });

  // ── Lista ──
  app.get('/admin/pedidos', authAdmin, async (req, res) => {
    const r = await pool.query(`SELECT p.id, p.numero, p.status, p.total, p.criado_em, p.comissao_percentual, c.nome AS cliente, ${DOIS_NOMES('m')} AS membro,
        t.valor AS comissao, ${DOIS_NOMES('b')} AS beneficiario,
        (SELECT string_agg(o.nome, ', ') FROM circulo_pedido_itens i JOIN almare_obras o ON o.id=i.obra_id WHERE i.pedido_id=p.id) AS obras,
        (SELECT SUM(ROUND(i.subtotal*COALESCE(p.comissao_percentual,0),2)) FROM circulo_pedido_itens i WHERE i.pedido_id=p.id) AS prevista
      FROM circulo_pedidos p JOIN circulo_membros m ON m.id=p.membro_id LEFT JOIN circulo_membros c ON c.id=p.cliente_membro_id
      LEFT JOIN (SELECT pedido_id, MIN(membro_id) AS membro_id, SUM(valor_beneficio) AS valor FROM circulo_transacoes GROUP BY pedido_id) t ON t.pedido_id=p.id
      LEFT JOIN circulo_membros b ON b.id=t.membro_id
      WHERE p.status<>'CARRINHO' AND p.numero NOT LIKE 'TESTE-%' ORDER BY p.criado_em DESC LIMIT 500`);
    const linhas = r.rows.map(p => {
      const com = p.status === 'CANCELADO' ? 0 : Number(p.comissao || p.prevista || 0), esp = p.beneficiario || (com ? p.membro : '');
      return `<a class="lp-linha" href="/admin/pedidos/${p.id}" data-b="${esc(norm([p.numero, p.cliente, esp, p.obras].join(' ')))}">
        <span><b>${esc(p.cliente || '—')}</b><small>${esc(p.obras || '')}</small><small>${dataBR(p.criado_em)} · ${esc(p.numero)}</small></span>
        <span class="lp-dir"><b>${brl(p.total)}</b>${com ? `<small>${esc(esp)}: <span style="white-space:nowrap">${brl(com)}</span></small>` : '<small>Sem comissão</small>'}${selo(p.status)}</span></a>`;
    }).join('');
    res.send(html('Pedidos', `${ESTILO}${voltar('/admin', 'Painel')}
      <div style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:24px;"><h2 style="font-size:30px;">Pedidos</h2><a class="btn btn-primary" href="/admin/pedidos/novo">Lançar pedido</a></div>
      <div class="field"><input type="search" id="b" aria-label="Buscar pedidos" placeholder="Buscar por cliente, especificador, obra ou número"></div>
      <div class="card" style="padding:0;">${linhas || '<p style="padding:32px;color:#a49c8e;">Nenhum pedido ainda. Use “Lançar pedido” para registrar a primeira venda.</p>'}<p id="nada" hidden style="padding:32px;color:#a49c8e;">Nenhum pedido encontrado com essa busca.</p></div>
      <script>document.getElementById('b').oninput=function(){var q=this.value.toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').trim(),n=0,l=document.querySelectorAll('.lp-linha');l.forEach(function(x){var ok=x.dataset.b.includes(q);x.hidden=!ok;if(ok)n++});document.getElementById('nada').hidden=!l.length||n>0};</script>`));
  });

  // ── Formulário ──
  app.get('/admin/pedidos/novo', authAdmin, async (req, res) => {
    const numero = 'V' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, '0');
    res.set('Cache-Control', 'no-store');
    res.send(html('Lançar pedido', `${ESTILO}<div class="lp">${voltar('/admin/pedidos', 'Pedidos')}
      <h2 style="font-size:30px;margin-bottom:24px;">Lançar pedido</h2>
      <form id="f" novalidate>
        <section class="card"><h3>Cliente</h3><div class="pick" data-tipo="cliente"></div>
          <p class="dica">O cliente ainda não está no Círculo? <a href="/admin/convidar" target="_blank" rel="noopener">Mandar convite</a></p></section>
        <section class="card"><h3>Especificador</h3><div class="pick" data-tipo="especificador"></div>
          <label class="sem"><input type="checkbox" id="sem"> Venda sem especificador</label><p class="dica" id="veio" hidden></p></section>
        <section class="card"><h3>Obra</h3><div id="itens"></div><button type="button" class="btn btn-outline" id="mais">Adicionar outra obra</button></section>
        <section class="card"><h3>Pagamento</h3><div class="pag">
          <label><input type="radio" name="pago" value="nao" checked><span><b>Aguardando pagamento</b><small>Gera um link para o cliente pagar</small></span></label>
          <label><input type="radio" name="pago" value="sim"><span><b>Já recebi</b><small>O pedido entra como pago agora</small></span></label></div></section>
        <section class="card resumo" aria-live="polite"><div><span>Total do pedido</span><b id="r-total">R$ 0,00</b></div><div class="com"><span id="r-quem">Comissão do especificador</span><b id="r-com">R$ 0,00</b></div>
          <div class="msg-erro" id="erro" role="alert" hidden></div><button class="btn btn-primary btn-full" id="ok">Lançar pedido</button></section>
      </form></div>
      <script>(function(){
      var NUM='${numero}', TAXA=${TAXA_ESPECIFICADOR}, MOLD=${JSON.stringify(MOLDURA_NOME)}, sel={cliente:null,especificador:null}, itens=[], $=function(i){return document.getElementById(i)};
      function brl(v){return 'R$ '+v.toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2})}
      function E(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
      ${lerValor.toString()}
      function cent(v){return Math.round(v*100)/100}
      function pegar(u,o){return fetch(u,o).then(function(r){ if(r.redirected||(r.headers.get('content-type')||'').indexOf('json')<0) throw new Error('Sua sessão de administrador expirou. Entre de novo no painel em outra aba e tente outra vez.'); return r.json().then(function(d){ if(d.erro) throw new Error(d.erro); return d}) })}
      var DICA={cliente:'Buscar por nome, e-mail ou CPF/CNPJ',especificador:'Buscar especificador pelo nome',obra:'Buscar obra por nome ou código'};
      // Campo de busca que vira "escolhido" com botão Trocar
      function Pick(el,tipo,aoMudar){
        var valor=null, seq=0, t;
        function busca(foco){
          el.innerHTML=''; var i=E('input','lp-in'); i.type='search'; i.placeholder=DICA[tipo]; i.setAttribute('aria-label',DICA[tipo]); i.autocomplete='off';
          var l=E('div','lista'); l.hidden=true; el.append(i,l);
          function ir(){ var n=++seq; pegar('/admin/pedidos/buscar?tipo='+tipo+'&q='+encodeURIComponent(i.value)).then(function(d){
              if(n!==seq||valor) return; l.innerHTML='';
              d.itens.forEach(function(x){ var b=E('button'); b.type='button'; if(x.img){var m=E('img');m.src=x.img;m.alt='';m.loading='lazy';b.append(m)} var s=E('span'); s.append(E('b',0,x.titulo),E('small',0,x.sub)); b.append(s); b.onclick=function(){por(x);aoMudar(x)}; l.append(b) });
              if(!d.itens.length) l.append(E('p',0,tipo==='especificador'?'Nenhum especificador encontrado. Ative a função dele em Membros, no painel.':tipo==='cliente'?'Nenhum membro encontrado. Mande o convite para ele se cadastrar.':'Nenhuma obra encontrada.'));
              if(d.total>d.itens.length) l.append(E('p',0,'Mostrando '+d.itens.length+' de '+d.total+'. Digite mais para filtrar.'));
              l.hidden=false }).catch(function(e){ if(n!==seq)return; l.innerHTML=''; l.append(E('p',0,e.message)); l.hidden=false }) }
          i.onfocus=ir; i.oninput=function(){clearTimeout(t);t=setTimeout(ir,180)};
          i.onkeydown=function(e){ if(e.key==='Enter') e.preventDefault(); if(e.key==='Escape') l.hidden=true };
          el.onfocusout=function(e){ if(!el.contains(e.relatedTarget)) setTimeout(function(){ if(!el.contains(document.activeElement)) l.hidden=true },150) };
          if(foco) i.focus();
        }
        function por(x){ valor=x; seq++; el.innerHTML=''; var c=E('div','escolhido'); if(x.img){var m=E('img');m.src=x.img;m.alt='';c.append(m)} var s=E('span'); s.append(E('b',0,x.titulo)); if(x.sub) s.append(E('small',0,x.sub)); var b=E('button','btn btn-outline','Trocar'); b.type='button'; b.onclick=function(){valor=null;aoMudar(null);busca(true)}; c.append(s,b); el.append(c) }
        busca(false); return {por:por,limpar:function(){valor=null;busca(false)}};
      }
      var pe, vinculo=false;
      Pick(document.querySelector('[data-tipo=cliente]'),'cliente',function(x){ sel.cliente=x; $('veio').hidden=true;
        if(x&&x.esp){ $('sem').checked=false; sel.especificador=x.esp; pe.por(x.esp); vinculo=true; $('veio').textContent=x.titulo+' entrou pelo convite de '+x.esp.titulo+'.'; $('veio').hidden=false }
        else if(vinculo){ vinculo=false; sel.especificador=null; pe.limpar() } trava(); conta() });
      pe=Pick(document.querySelector('[data-tipo=especificador]'),'especificador',function(x){ sel.especificador=x; vinculo=false; $('veio').hidden=true; conta() });
      function trava(){ document.querySelector('[data-tipo=especificador]').hidden=$('sem').checked }
      $('sem').onchange=function(){ if(this.checked) $('veio').hidden=true; trava(); conta() };
      function campo(rot,el){var f=E('label','cp');f.append(E('span',0,rot),el);return f}
      function novo(){
        var it={obra:null}, box=E('div','item'), p=E('div'), g=E('div','grade'); g.hidden=true;
        it.tam=E('select'); it.mol=E('select'); Object.keys(MOLD).forEach(function(k){var o=E('option',0,MOLD[k]);o.value=k;it.mol.append(o)});
        it.qtd=E('input'); it.qtd.type='number'; it.qtd.min=1; it.qtd.max=20; it.qtd.value=1; it.qtd.inputMode='numeric';
        it.val=E('input'); it.val.inputMode='decimal'; it.val.placeholder='0,00';
        g.append(campo('Tamanho',it.tam),campo('Moldura',it.mol),campo('Quantidade',it.qtd),campo('Valor da peça (R$)',it.val)); it.nota=E('p','dica'); 
        box.append(p,g,it.nota); it.box=box; itens.push(it); $('itens').append(box);
        function tab(){ var t=(it.ts||[]).find(function(x){return x.id==it.tam.value}); return t }
        function nota(){ var t=tab(); it.nota.textContent=t?'Preço de tabela: '+brl(t.preco)+'. Mude o valor se a venda foi por outro preço.':'' }
        it.tam.onchange=function(){ var t=tab(); if(t) it.val.value=t.preco.toLocaleString('pt-BR',{minimumFractionDigits:2,useGrouping:false}); nota(); conta() };
        it.val.oninput=it.qtd.oninput=conta;
        Pick(p,'obra',function(x){ it.obra=x; g.hidden=true; it.ts=[]; it.tam.innerHTML=''; it.val.value=''; nota(); conta(); if(!x) return;
          pegar('/admin/pedidos/tamanhos/'+x.id).then(function(d){ if(it.obra!==x) return; it.ts=d.tamanhos; if(!d.tamanhos.length){it.nota.textContent='Esta obra está sem tamanhos cadastrados no painel curatorial.';return}
            var o=E('option',0,'Escolha o tamanho'); o.value=''; it.tam.append(o); d.tamanhos.forEach(function(t){var o=E('option',0,t.label+(t.recorte?' (com recorte)':''));o.value=t.id;it.tam.append(o)}); g.hidden=false }).catch(function(e){ if(it.obra===x) it.nota.textContent=e.message }) });
        if(itens.length>1){ var r=E('button','btn btn-outline','Remover esta obra'); r.type='button'; r.onclick=function(){itens.splice(itens.indexOf(it),1);box.remove();conta()}; box.append(r) }
      }
      function conta(){ erro(''); var tot=0,com=0,e=!$('sem').checked&&sel.especificador; itens.forEach(function(i){var v=lerValor(i.val.value),q=+i.qtd.value; if(i.obra&&v>0&&q>0){var s=cent(v*q);tot+=s;com+=cent(s*TAXA)}});
        $('r-total').textContent=brl(tot); $('r-com').textContent=brl(e?com:0); $('r-quem').textContent=$('sem').checked?'Sem comissão':e?'Comissão de '+e.titulo+' (10%)':'Comissão do especificador (10%)' }
      $('mais').onclick=novo; novo(); trava();
      function erro(m){ $('erro').textContent=m; $('erro').hidden=!m }
      $('f').onsubmit=function(ev){ ev.preventDefault(); erro('');
        if(!sel.cliente) return erro('Escolha o cliente.');
        if(!$('sem').checked&&!sel.especificador) return erro('Escolha o especificador ou marque “Venda sem especificador”.');
        var env=[]; for(var k=0;k<itens.length;k++){ var i=itens[k], n=itens.length>1?' da obra '+(k+1):''; if(!i.obra) return erro('Escolha a obra'+(n?' '+(k+1):'')+'.'); if(!i.tam.value) return erro('Escolha o tamanho'+n+'.'); if(!(lerValor(i.val.value)>0)) return erro('Confira o valor'+n+'. Exemplo: 1.349,00'); env.push({obra_id:i.obra.id,tamanho_id:+i.tam.value,moldura:i.mol.value,quantidade:+i.qtd.value,valor:i.val.value}) }
        var b=$('ok'); b.disabled=true; b.textContent='Lançando...';
        pegar('/admin/pedidos/novo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({numero:NUM,cliente_id:sel.cliente.id,especificador_id:$('sem').checked?null:sel.especificador.id,sem_especificador:$('sem').checked,pago:document.querySelector('[name=pago]:checked').value==='sim',itens:env})})
        .then(function(d){location.replace('/admin/pedidos/'+d.id)}).catch(function(e){erro(e.message);b.disabled=false;b.textContent='Lançar pedido'}) };
      })();</script>`));
  });

  app.post('/admin/pedidos/novo', authAdmin, async (req, res) => {
    const falha = m => res.status(400).json({ erro: m });
    const b = req.body || {};
    let client;
    try {
      if (!/^V[0-9A-Z]{8,14}$/.test(String(b.numero || ''))) return falha('Abra a tela de lançamento de novo.');
      const cliente = (await pool.query('SELECT id FROM circulo_membros WHERE id=$1', [parseInt(b.cliente_id) || 0])).rows[0];
      if (!cliente) return falha('Escolha o cliente.');
      let esp = null;
      if (!b.sem_especificador) {
        esp = (await pool.query(`SELECT m.id FROM circulo_membros m WHERE m.id=$1 AND ${SQL_ESPECIFICADOR}`, [parseInt(b.especificador_id) || 0])).rows[0];
        if (!esp) return falha('Este membro não está mais ativo como especificador.');
      }
      if (!Array.isArray(b.itens) || !b.itens.length || b.itens.length > 30) return falha('Escolha a obra.');
      const itens = []; let total = 0;
      for (const i of b.itens) {
        const obraId = parseInt(i.obra_id) || 0, t = (await tamanhosDaObra(obraId)).find(x => x.id === parseInt(i.tamanho_id));
        const q = Number(i.quantidade), v = lerValor(i.valor);
        if (!t) return falha('O tamanho escolhido não está mais disponível para esta obra.');
        if (!Object.prototype.hasOwnProperty.call(MOLDURA_NOME, i.moldura)) return falha('Escolha a moldura.');
        if (!Number.isInteger(q) || q < 1 || q > 20) return falha('A quantidade precisa ficar entre 1 e 20.');
        if (!(v > 0) || v > 999999) return falha('Confira o valor da peça. Exemplo: 1.349,00');
        const sub = cent(v * q); total = cent(total + sub);
        itens.push([obraId, t.id, t.label, t.largura, t.altura, i.moldura, q, v, sub]);
      }
      if (total > 9999999) return falha('Confira os valores: o total ficou alto demais.');

      client = await pool.connect();
      await client.query('BEGIN');
      // numero nasce com a tela: clique repetido ou reenvio cai no mesmo pedido, nunca em dois
      const p = await client.query(`INSERT INTO circulo_pedidos (numero, membro_id, cliente_membro_id, status, total, comissao_percentual, lancado_admin)
        VALUES ($1,$2,$3,'AGUARDANDO_PAGAMENTO',$4,$5,TRUE) ON CONFLICT (numero) DO NOTHING RETURNING id`, [b.numero, esp ? esp.id : cliente.id, cliente.id, total, esp ? TAXA_ESPECIFICADOR : 0]);
      if (!p.rows.length) {
        await client.query('ROLLBACK');
        const ja = await pool.query('SELECT id FROM circulo_pedidos WHERE numero=$1 AND lancado_admin', [b.numero]);
        return ja.rows.length ? res.json({ id: ja.rows[0].id }) : falha('Abra a tela de lançamento de novo.');
      }
      const id = p.rows[0].id;
      for (const i of itens) await client.query(`INSERT INTO circulo_pedido_itens (pedido_id,obra_id,tamanho_id,tamanho_label,largura,altura,moldura,quantidade,preco_unitario,subtotal) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, ...i]);
      await client.query('COMMIT');
      if (b.pago === true) await confirmarPagamentoPedido(id, { origem: 'LANCADO_ADMIN' }).catch(e => console.error('Confirmar pedido lançado:', e.message));
      res.json({ id });
    } catch (e) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      console.error('Lançar pedido:', e.message);
      res.status(500).json({ erro: 'Não foi possível lançar o pedido agora. Nada foi gravado, tente de novo.' });
    } finally { if (client) client.release(); }
  });

  // ── Pedido ──
  app.get('/admin/pedidos/:id(\\d+)', authAdmin, async (req, res) => {
    const id = parseInt(req.params.id);
    const p = (await pool.query(`SELECT p.*, c.nome AS cliente, ${DOIS_NOMES('m')} AS membro FROM circulo_pedidos p JOIN circulo_membros m ON m.id=p.membro_id LEFT JOIN circulo_membros c ON c.id=p.cliente_membro_id WHERE p.id=$1 AND p.status<>'CARRINHO'`, [id])).rows[0];
    if (!p) return res.redirect('/admin/pedidos');
    const it = (await pool.query(`SELECT i.*, o.nome AS obra FROM circulo_pedido_itens i JOIN almare_obras o ON o.id=i.obra_id WHERE i.pedido_id=$1 ORDER BY i.id`, [id])).rows;
    const t = (await pool.query(`SELECT ${DOIS_NOMES('b')} AS nome, SUM(t.valor_beneficio) AS valor, MIN(t.disponivel_em) AS em FROM circulo_transacoes t JOIN circulo_membros b ON b.id=t.membro_id WHERE t.pedido_id=$1 GROUP BY b.id, b.nome, b.apelido`, [id])).rows[0];
    const prevista = it.reduce((s, i) => s + cent(Number(i.subtotal) * Number(p.comissao_percentual || 0)), 0);
    const com = t ? Number(t.valor) : prevista, aberto = p.status === 'AGUARDANDO_PAGAMENTO', cancelado = p.status === 'CANCELADO';
    const link = aberto && p.lancado_admin ? BASE_URL + '/pedido/' + await garantirLinkPublico(id) : '';
    const situacao = cancelado ? 'Cancelada junto com o pedido' : aberto ? 'Entra na conta quando o pagamento for confirmado' : 'Disponível para ele(a) em ' + dataBR(t ? t.em : new Date(new Date(p.pago_em || Date.now()).getTime() + 864e6));
    res.send(html('Pedido', `${ESTILO}<div class="lp">${voltar('/admin/pedidos', 'Pedidos')}
      ${req.query.erro ? `<div class="msg-erro" role="alert">${esc(req.query.erro)}</div>` : ''}
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:24px;"><h2 style="font-size:30px;">${esc(p.cliente || 'Pedido')}</h2>${selo(p.status)}</div>
      <section class="card">${it.map(i => `<div class="lp-obra"><img src="/obra-imagem/${i.obra_id}.jpg" alt=""><span><b>${esc(i.obra)}</b><small>${esc(i.tamanho_label)} · Moldura ${esc(MOLDURA_NOME[i.moldura] || i.moldura)}${i.quantidade > 1 ? ' · ' + i.quantidade + ' peças' : ''}</small></span><b>${brl(i.subtotal)}</b></div>`).join('')}
        <p class="dica">Pedido ${esc(p.numero)} · ${dataBR(p.criado_em)}</p></section>
      <section class="card resumo"><div><span>Total do pedido</span><b>${brl(p.total)}</b></div>
        ${com ? `<div class="com"><span>Comissão de ${esc(t ? t.nome : p.membro)}<small>${situacao}</small></span><b${cancelado ? ' style="text-decoration:line-through;opacity:.6"' : ''}>${brl(com)}</b></div>` : '<div><span>Sem comissão nesta venda</span></div>'}</section>
      ${link ? `<section class="card"><h3>Link de pagamento do cliente</h3><p class="link">${esc(link)}</p><button type="button" class="btn btn-outline" id="cp">Copiar link</button><script>document.getElementById('cp').onclick=function(){var b=this;navigator.clipboard.writeText(${JSON.stringify(link)}).then(function(){b.textContent='Link copiado'})}</script></section>` : ''}
      ${p.bling_erro && !cancelado ? `<p class="dica" style="margin-bottom:16px;">Este pedido não entrou no Bling: ${esc(String(p.bling_erro).slice(0, 160))}</p>` : ''}
      ${cancelado && p.bling_pedido_id ? '<div class="msg-info">Este pedido já tinha ido para o Bling. Cancele lá também.</div>' : ''}
      <div style="display:flex;gap:12px;flex-wrap:wrap;">
        ${aberto ? `<form method="POST" action="/admin/pedidos/${id}/confirmar-pagamento" onsubmit="return confirm('Confirmar que você recebeu ${brl(p.total)}?')"><input type="hidden" name="voltar" value="pedido"><button class="btn btn-primary">Confirmar pagamento</button></form>` : ''}
        ${p.lancado_admin && !cancelado ? `<form method="POST" action="/admin/pedidos/${id}/cancelar" onsubmit="return confirm('Cancelar este pedido? A comissão dele também é cancelada.')"><button class="btn btn-outline">Cancelar pedido</button></form>` : ''}
        <a class="btn btn-outline" href="/admin/pedidos/novo">Lançar outro</a></div></div>`));
  });

  // Desfazer um lançamento: cancela o pedido e retira a comissão que ainda está na carência de 10 dias
  app.post('/admin/pedidos/:id(\\d+)/cancelar', authAdmin, async (req, res) => {
    const id = parseInt(req.params.id), client = await pool.connect();
    let erro = '';
    try {
      await client.query('BEGIN');
      const p = (await client.query(`SELECT status FROM circulo_pedidos WHERE id=$1 AND lancado_admin FOR UPDATE`, [id])).rows[0];
      const liberada = await client.query(`SELECT 1 FROM circulo_transacoes WHERE pedido_id=$1 AND status<>'pendente' LIMIT 1`, [id]);
      if (!p || p.status === 'CANCELADO') erro = 'Este pedido não pode ser cancelado por aqui.';
      else if (liberada.rows.length) erro = 'A comissão deste pedido já foi liberada para o especificador. Acerte com ele antes de desfazer a venda.';
      else {
        const t = await client.query(`DELETE FROM circulo_transacoes WHERE pedido_id=$1 RETURNING membro_id, valor_beneficio`, [id]);
        for (const x of t.rows) await client.query('UPDATE circulo_saldo_credito SET saldo_total = saldo_total - $1 WHERE membro_id=$2', [x.valor_beneficio, x.membro_id]);
        await client.query(`UPDATE circulo_pedidos SET status='CANCELADO', checkout_url=NULL, link_publico=NULL WHERE id=$1`, [id]);
      }
      await client.query(erro ? 'ROLLBACK' : 'COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error('Cancelar pedido lançado:', e.message); erro = 'Não foi possível cancelar agora. Tente de novo.'; }
    finally { client.release(); }
    res.redirect('/admin/pedidos/' + id + (erro ? '?erro=' + encodeURIComponent(erro) : ''));
  });

  // Ligar (ou desligar) um membro a um especificador à mão: quem já era cadastrado antes do convite, ou correção
  app.post('/admin/membros/:id(\\d+)/especificador', authAdmin, async (req, res) => {
    const id = parseInt(req.params.id), esp = parseInt(req.body.especificador_id) || null;
    await pool.query('UPDATE circulo_membros SET indicado_por=$1 WHERE id=$2 AND ($1::int IS NULL OR $1::int<>id)', [esp, id]);
    res.redirect('/admin/membros/' + id + '/editar?ok=1');
  });
  app.post('/admin/membros/:id(\\d+)/apelido', authAdmin, async (req, res) => {
    try { const apelido = nomeConvidado(req.body.apelido); await pool.query('UPDATE circulo_membros SET apelido=$1 WHERE id=$2', [apelido || null, parseInt(req.params.id)]); res.json({ apelido }); }
    catch (e) { console.error('Salvar apelido:', e.message); res.status(500).json({ erro: 'Não foi possível salvar agora.' }); }
  });
  async function campoEspecificador(m){
    const l = (await especificadores()).filter(e => e.id !== m.id);
    return `<div class="card" style="margin-bottom:20px;"><h3 style="font-size:18px;margin-bottom:8px;">Especificador deste cliente</h3>
      <p style="font-size:12px;color:#a49c8e;line-height:1.6;margin-bottom:16px;">As compras deste membro geram comissão para o especificador escolhido. Quem entra pelo convite de um especificador já vem ligado a ele.</p>
      <form method="POST" action="/admin/membros/${m.id}/especificador"><div class="field"><select name="especificador_id" aria-label="Especificador deste cliente"><option value="">Nenhum</option>${l.map(e => `<option value="${e.id}"${e.id === m.indicado_por ? ' selected' : ''}>${esc(e.dois)}</option>`).join('')}</select></div><button class="btn btn-outline">Salvar especificador</button></form></div>`;
  }
  return { campoEspecificador };
};

const ESTILO = `<style>
.lp{max-width:680px;margin:0 auto;padding-bottom:56px}.lp .card{padding:24px;margin-bottom:16px}.lp h3{font-size:21px;margin-bottom:14px}
[hidden]{display:none!important}
.lp b,.lp-linha b{font-weight:500}.lp small,.lp-linha small{display:block;font-size:12.5px;color:#a49c8e;line-height:1.5}
.dica{font-size:13px;color:#a49c8e;line-height:1.6;margin-top:12px}.dica:empty{display:none}
.lp input:not([type=radio]):not([type=checkbox]),.lp select{width:100%;min-height:48px;background:#0d0d0d;border:1px solid #3a352c;color:var(--text);padding:12px 14px;border-radius:3px;font:400 16px 'Inter',sans-serif}
.lp ::placeholder{color:#938b7e}.lp :focus-visible,.lp-linha:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.pick{position:relative}.item>div:first-child{position:relative}
.lista{position:absolute;z-index:5;left:0;right:0;top:52px;max-height:330px;overflow:auto;background:#191713;border:1px solid #4a4335;border-radius:3px;box-shadow:0 18px 40px rgba(0,0,0,.6)}
.lista button{display:flex;gap:12px;align-items:center;width:100%;min-height:52px;text-align:left;background:none;border:0;border-bottom:1px solid #2a261f;color:var(--text);padding:10px 14px;font:400 15px 'Inter',sans-serif;cursor:pointer}
.lista button:hover,.lista button:focus-visible{background:#2a251b}.lista p{padding:14px;font-size:13px;color:#b5ad9f;line-height:1.5}
.lista img,.escolhido img,.lp-obra img{width:44px;height:44px;object-fit:cover;border-radius:2px;flex:none}
.escolhido{display:flex;gap:14px;align-items:center;border:1.5px solid var(--gold);background:rgba(201,169,110,.12);border-radius:3px;padding:10px 12px 10px 14px}
.escolhido span{flex:1;min-width:0;overflow-wrap:anywhere}.escolhido .btn{padding:12px 14px}
.sem{display:flex;gap:10px;align-items:center;min-height:44px;margin-top:8px;font-size:14px;cursor:pointer}.lp input[type=checkbox],.lp input[type=radio]{accent-color:var(--gold);width:18px;height:18px;flex:none}
.item+.item{border-top:1px solid #3a352c;padding-top:20px}.item{margin-bottom:20px}
.grade{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:16px}.cp span{display:block;font-size:13px;color:#b5ad9f;margin-bottom:6px}.item>.btn{margin-top:12px}
.pag{display:grid;grid-template-columns:1fr 1fr;gap:12px}.pag label{display:flex;gap:12px;align-items:center;border:1.5px solid #3a352c;border-radius:3px;padding:14px;cursor:pointer}.pag label:has(:checked){border-color:var(--gold);background:rgba(201,169,110,.12)}
.resumo>div:not(.msg-erro){display:flex;justify-content:space-between;align-items:baseline;gap:16px;padding:8px 0}.resumo b{font-size:20px;white-space:nowrap;font-variant-numeric:tabular-nums}.resumo .com b{color:var(--gold);font-size:26px}.resumo .btn,.resumo .msg-erro{margin-top:16px}
.btn:disabled{opacity:.55;cursor:default}
.lp-obra{display:flex;gap:14px;align-items:center;padding:10px 0}.lp-obra span{flex:1}.link{word-break:break-all;margin-bottom:14px;color:#cfc7b8}
.lp-linha{display:flex;justify-content:space-between;gap:18px;padding:16px 20px;border-bottom:1px solid var(--border);color:var(--text)}.lp-linha:hover{background:#1a1814;color:var(--text)}.lp-dir{text-align:right;flex:none;max-width:48%}.lp-dir .badge{margin-top:6px}
@media(max-width:480px){.pag{grid-template-columns:1fr}.lp .card{padding:20px 16px}}
</style>`;
