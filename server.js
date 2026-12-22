// VERSAO-CLAUDE-XYZ789 — se voce ve este comentario no GitHub, o arquivo certo subiu
require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const multer = require('multer');
const sharp = require('sharp');
const AdmZip = require('adm-zip');
const nodemailer = require('nodemailer');
const uploadFoto = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const app = express();
app.set('trust proxy', true); // essencial pro req.ip pegar o IP real do cliente (Railway fica atrás de proxy)
app.use('/marca', express.static(require('path').join(__dirname,'marca'), { maxAge: '7d' }));
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

// ─── E-MAIL — recuperação de senha via Gmail SMTP ─────────────────────────────
const emailTransporter = (process.env.EMAIL_USER && process.env.EMAIL_APP_PASSWORD)
  ? nodemailer.createTransport({ service: 'gmail', auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_APP_PASSWORD } })
  : null;

async function enviarEmail(destinatario, assunto, corpoHtml){
  if(!emailTransporter) throw new Error('E-mail não configurado (faltam as variáveis EMAIL_USER e EMAIL_APP_PASSWORD no Railway).');
  await emailTransporter.sendMail({ from: '"Círculo ALMARE" <'+process.env.EMAIL_USER+'>', to: destinatario, subject: assunto, html: corpoHtml });
}

const JWT_SECRET = process.env.JWT_SECRET || 'circulo-almare-secret-2026';
const ADMIN_SENHA = process.env.ADMIN_SENHA || 'admin123';
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
// Endereço técnico (Railway direto): chamadas de servidor pra servidor que NÃO podem mudar junto com o domínio
// público — aviso de pagamento da InfinitePay (sem Cloudflare no caminho) e retorno da autorização do Bling
// (tem que bater com o cadastrado no app do Bling). BASE_URL fica só pro que o cliente vê (almare.art.br).
const ENDERECO_TECNICO = (process.env.WEBHOOK_BASE_URL || 'https://circulo-almare-production.up.railway.app').replace(/\/+$/, '');
const BLING_CLIENT_ID = process.env.CIRCULO_BLING_CLIENT_ID;
const BLING_CLIENT_SECRET = process.env.CIRCULO_BLING_CLIENT_SECRET;
const BLING_REDIRECT_URI = process.env.CIRCULO_BLING_REDIRECT_URI || `${ENDERECO_TECNICO}/auth/bling/callback`;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

function gerarToken(payload, opts) { return jwt.sign(payload, JWT_SECRET, opts || { expiresIn: '7d' }); }

// Rotas que precisam continuar acessíveis mesmo com cadastro incompleto — senão vira loop
const ROTAS_LIVRES_CADASTRO_INCOMPLETO = ['/completar-cadastro', '/logout'];

function destinoLogin(req){
  if(req.method !== 'GET') return '/login';
  const exclusivo = /^\/(simulador|modelos-3d)/.test(req.path);
  const arquitetos = /^\/arquitetos/.test(req.path);
  return '/login?voltar=' + encodeURIComponent(req.originalUrl) + (exclusivo ? '&motivo=exclusivo' : arquitetos ? '&motivo=arquitetos' : '');
}
async function authMembro(req, res, next) {
  const token = req.cookies.circulo_token;
  if (!token) return res.redirect(destinoLogin(req));
  try { req.membro = jwt.verify(token, JWT_SECRET); }
  catch { res.clearCookie('circulo_token'); return res.redirect(destinoLogin(req)); }

  // Montou carrinho como visitante e acabou de entrar/se cadastrar: os itens vão pra conta e ele vai direto pro carrinho
  let transferiu = false;
  try { transferiu = await transferirCarrinhoVisitante(req, res, req.membro.id); } catch(e){ console.error(e.message); }
  if (transferiu && req.method === 'GET' && req.path === '/portal') return res.redirect('/carrinho');
  let tinhaIntencao = false;
  try { tinhaIntencao = await processarIntencaoConvenio(req, res, req.membro.id); } catch(e){ console.error(e.message); }
  if (tinhaIntencao && req.method === 'GET' && req.path === '/portal') return res.redirect('/arquitetos');

  if (ROTAS_LIVRES_CADASTRO_INCOMPLETO.includes(req.path)) return next();
  try {
    const r = await pool.query('SELECT documento, cep, numero, apelido FROM circulo_membros WHERE id=$1',[req.membro.id]);
    if (r.rows.length && (!r.rows[0].documento || !r.rows[0].cep || !r.rows[0].numero)) {
      return res.redirect('/completar-cadastro');
    }
    // Falta o "como gosta de ser chamado": pergunta uma vez, ao abrir uma página, e devolve a pessoa pra onde ela ia.
    // Nunca no meio de pagamento, de envio de formulário ou de chamada interna da tela.
    if (r.rows.length && !r.rows[0].apelido && req.method === 'GET' && req.path !== '/como-chamar' && !/^\/pedido-interno\//.test(req.path) && String(req.headers.accept||'').includes('text/html')) {
      return res.redirect('/como-chamar?voltar=' + encodeURIComponent(req.originalUrl));
    }
  } catch(e){ console.error('Checar cadastro completo:', e.message); }
  next();
}

// ════════════════════════════════════════════════════════════════
// VISITANTE — almare.art.br aberto: ver obras, molduras, tamanhos, identificar e montar carrinho sem conta.
// Conta só pra simulador, modelos 3D, área do membro e fechar pedido.
// ════════════════════════════════════════════════════════════════
const COOKIE_CARRINHO_VISITANTE = 'circulo_carrinho_visitante';
// Carrinho do visitante fica no navegador, assinado (não dá pra adulterar). Guarda só a ESCOLHA
// (obra, tamanho, moldura, quantidade): o preço é sempre recalculado pela tabela oficial.
function dadosCarrinhoVisitante(req){
  const c = req.cookies && req.cookies[COOKIE_CARRINHO_VISITANTE];
  if(!c) return { id: null, itens: [] };
  try { const d = jwt.verify(c, JWT_SECRET); return { id: d.id || null, itens: Array.isArray(d.itens) ? d.itens.slice(0, 20) : [] }; }
  catch { return { id: null, itens: [] }; }
}
function lerCarrinhoVisitante(req){ return dadosCarrinhoVisitante(req).itens; }
// Cada carrinho tem uma identidade única (mantida enquanto ele existe), usada pra nunca transferir duas vezes
function gravarCarrinhoVisitante(res, itens, req){
  if(!itens.length){ res.clearCookie(COOKIE_CARRINHO_VISITANTE); return; }
  const id = (req && dadosCarrinhoVisitante(req).id) || crypto.randomBytes(12).toString('hex');
  res.cookie(COOKIE_CARRINHO_VISITANTE, jwt.sign({ id, itens: itens.slice(0, 20) }, JWT_SECRET, { expiresIn: '30d' }),
    { httpOnly: true, sameSite: 'lax', maxAge: 30*24*60*60*1000 });
}
// Quando o visitante entra ou se cadastra, o que ele montou vai pro carrinho da conta (preço recalculado)
async function transferirCarrinhoVisitante(req, res, membroId){
  const { id, itens } = dadosCarrinhoVisitante(req);
  if(!itens.length) return false;
  // Trava atômica: se este carrinho já foi transferido (outra aba, requisição repetida), não entra de novo
  if(!id){ res.clearCookie(COOKIE_CARRINHO_VISITANTE); return false; }
  const trava = await pool.query('INSERT INTO circulo_carrinhos_transferidos (id, membro_id) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [String(id).slice(0,40), membroId]);
  if(!trava.rowCount){ res.clearCookie(COOKIE_CARRINHO_VISITANTE); return false; }
  let pedido = null, n = 0;
  for(const it of itens){
    try{
      const obraId = parseInt(it.o);
      const tamanho = (await tamanhosDaObra(obraId)).find(t=>t.id===parseInt(it.t));
      if(!tamanho || !MOLDURA_NOME[it.m]) continue;
      const quantidade = Math.max(1, Math.min(20, parseInt(it.q)||1));
      let obraLinkId = null;
      if(it.r){ const l = await pool.query('SELECT id FROM circulo_obra_links WHERE codigo=$1',[String(it.r)]); if(l.rows.length) obraLinkId = l.rows[0].id; }
      pedido = pedido || await pegarOuCriarCarrinho(membroId);
      await pool.query(
        `INSERT INTO circulo_pedido_itens (pedido_id,obra_id,obra_link_id,tamanho_id,tamanho_label,largura,altura,moldura,quantidade,preco_unitario,subtotal)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [pedido.id,obraId,obraLinkId,tamanho.id,tamanho.label,tamanho.largura,tamanho.altura,it.m,quantidade,tamanho.preco,Math.round(tamanho.preco*quantidade*100)/100]);
      n++;
    }catch(e){ console.error('Transferir carrinho do visitante:', e.message); }
  }
  if(pedido) await recalcularTotalCarrinho(pedido.id);
  res.clearCookie(COOKIE_CARRINHO_VISITANTE);
  return n > 0;
}
// Obra que pode aparecer no Círculo: aprovada E não marcada "em sigilo" (ex.: OBRA 001, a original da Peça 001).
// Vale pra tudo: catálogo, busca, compra, carrinho, simulador, identificar e modelos 3D.
const OBRA_VISIVEL = "status='aprovada' AND COALESCE(sigilo,false)=false";

function tokenMembroValido(req){
  try { return jwt.verify(req.cookies.circulo_token, JWT_SECRET); } catch { return null; }
}
// Página aberta: membro logado é reconhecido (e o carrinho de visitante vai pra conta dele); visitante segue normal
async function membroOpcional(req, res, next){
  const m = tokenMembroValido(req);
  if(m){
    req.membro = m;
    try { await transferirCarrinhoVisitante(req, res, m.id); } catch(e){ console.error(e.message); }
  } else if(req.cookies && req.cookies.circulo_token){
    res.clearCookie('circulo_token');
  }
  next();
}
// Rota com versão de membro e versão de visitante: membro passa pelo authMembro (com todas as checagens de sempre)
function membroOuVisitante(handlerVisitante){
  return (req, res, next) => tokenMembroValido(req) ? authMembro(req, res, next) : handlerVisitante(req, res);
}
function qtdCarrinhoVisitante(req){ return lerCarrinhoVisitante(req).reduce((s,i)=>s+(parseInt(i.q)||1),0); }
function navVisitante(ativo, req){
  const qtd = qtdCarrinhoVisitante(req);
  const item = (k,h,l) => `<a href="${h}" class="nav-link${ativo===k?' ativo':''}">${l}</a>`;
  return `<div class="nav-bar">${item('obras','/catalogo','Obras')}${item('identificar','/identificar','Identificar')}${item('simulador','/simulador','Simulador · membros')}${item('carrinho','/carrinho','Carrinho'+(qtd?' ('+qtd+')':''))}${item('arquitetos','/arquitetos','Para arquitetos')}${item('entrar','/login','Entrar')}<a href="/convite/geral" class="nav-link" style="color:var(--gold);">Fazer parte do Círculo</a></div>`;
}
function avisoVisitante(){
  // discreto, no canto de cima (antes era um painel grande logo na entrada)
  return `<div style="text-align:right;font-size:11px;color:var(--muted);margin:-6px 0 10px;">Sem login: algumas funções não estão liberadas · <a href="/login" style="color:var(--gold);">Entrar</a></div>`;
}
// IP real (o último endereço que o Railway registra; o primeiro o próprio visitante consegue forjar)
function ipReal(req){
  const xff = String(req.headers['x-forwarded-for']||'').split(',').map(s=>s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length-1] : (req.socket && req.socket.remoteAddress) || 'desconhecido';
}
// "Identificar" usa inteligência artificial (custa por uso): visitante tem limite
const _usosIdentificar = new Map();
let _usosIdentificarDia = { dia: '', n: 0 };
function limiteIdentificarVisitante(req, res, next){
  if(req.membro) return next();
  const agora = Date.now(), ip = ipReal(req);
  const recentes = (_usosIdentificar.get(ip) || []).filter(t => agora - t < 60*60*1000);
  const hoje = new Date().toISOString().slice(0,10);
  if(_usosIdentificarDia.dia !== hoje) _usosIdentificarDia = { dia: hoje, n: 0 };
  if(recentes.length >= 5) return res.status(429).json({ erro: 'Você já usou o identificador 5 vezes na última hora. Faça parte do Círculo para usar sem esse limite.' });
  if(_usosIdentificarDia.n >= 150) return res.status(429).json({ erro: 'O identificador está temporariamente indisponível para visitantes. Faça parte do Círculo para usar agora.' });
  recentes.push(agora); _usosIdentificar.set(ip, recentes); _usosIdentificarDia.n++;
  if(_usosIdentificar.size > 5000) _usosIdentificar.clear();
  next();
}

function authAdmin(req, res, next) {
  const token = req.cookies.circulo_admin;
  if (!token) return res.redirect('/admin/login');
  try { req.admin = jwt.verify(token, JWT_SECRET); next(); }
  catch { res.clearCookie('circulo_admin'); return res.redirect('/admin/login'); }
}

// ─── BLING (conexao propria e isolada do Circulo — nunca compartilhada com outro sistema) ──────
let _blingStateTemp = null;

app.get('/auth/bling/conectar', authAdmin, (req, res) => {
  _blingStateTemp = crypto.randomBytes(16).toString('hex');
  const url = `https://www.bling.com.br/Api/v3/oauth/authorize?response_type=code&client_id=${BLING_CLIENT_ID}&state=${_blingStateTemp}&redirect_uri=${encodeURIComponent(BLING_REDIRECT_URI)}`;
  res.redirect(url);
});

app.get('/auth/bling/callback', async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code) return res.status(400).send('Código de autorização não recebido.');
    if (state !== _blingStateTemp) return res.status(400).send('Estado inválido — tenta conectar de novo pelo painel admin.');

    const creds = Buffer.from(`${BLING_CLIENT_ID}:${BLING_CLIENT_SECRET}`).toString('base64');
    const resp = await fetch('https://api.bling.com.br/Api/v3/oauth/token', {
      method: 'POST',
      headers: { 'Authorization': `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: BLING_REDIRECT_URI })
    });
    const data = await resp.json();
    if (!data.access_token) return res.status(400).send('Erro ao obter token do Bling: ' + (data.error_description || data.error || 'desconhecido'));

    await pool.query(`
      INSERT INTO circulo_bling_config (id, access_token, refresh_token, expira_em, autorizado, renovado_em, ultimo_erro, ultimo_erro_em)
      VALUES (1, $1, $2, $3, TRUE, NOW(), NULL, NULL)
      ON CONFLICT (id) DO UPDATE SET access_token=$1, refresh_token=$2, expira_em=$3, autorizado=TRUE, renovado_em=NOW(), ultimo_erro=NULL, ultimo_erro_em=NULL
    `, [data.access_token, data.refresh_token, new Date(Date.now() + data.expires_in * 1000)]);

    res.redirect('/admin');
  } catch (e) {
    res.status(500).send('Erro ao conectar com o Bling: ' + e.message);
  }
});

// ─── Acesso ao Bling: renovação segura e automática ─────────────────────────
// O Bling dá um acesso de ~6h e uma chave de renovação que também vence se ficar sem uso. Antes o Círculo só
// renovava quando precisava usar o Bling (e com pouco movimento a chave vencia -> "reconectar" na mão), duas
// renovações ao mesmo tempo se atropelavam (o Bling troca a chave na 1ª e a 2ª falha), e o card do /admin
// continuava dizendo "Conectado" mesmo com tudo falhando. Agora: uma renovação por vez (trava no processo e no
// banco), renovação automática a cada poucas horas, e o motivo de qualquer falha fica registrado.
let _renovacaoBlingEmAndamento = null;
function renovarTokenBling(){
  if (_renovacaoBlingEmAndamento) return _renovacaoBlingEmAndamento;
  _renovacaoBlingEmAndamento = (async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query('SELECT * FROM circulo_bling_config WHERE id=1 FOR UPDATE');
      const cfg = r.rows[0];
      if (!cfg || !cfg.autorizado) { await client.query('ROLLBACK'); throw new Error('Bling do Círculo não conectado. Vá em /admin e clique em Conectar Bling.'); }
      // outra renovação terminou enquanto esperávamos a trava: usa a que já foi feita
      if (cfg.expira_em && new Date(cfg.expira_em) > new Date(Date.now() + 2*60*60*1000) && cfg.renovado_em && (Date.now() - new Date(cfg.renovado_em)) < 5*60*1000) {
        await client.query('COMMIT'); return cfg.access_token;
      }
      const creds = Buffer.from(`${BLING_CLIENT_ID}:${BLING_CLIENT_SECRET}`).toString('base64');
      let data = {}, status = 0;
      try {
        const resp = await fetch('https://api.bling.com.br/Api/v3/oauth/token', {
          method: 'POST',
          headers: { 'Authorization': `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: cfg.refresh_token }),
          signal: AbortSignal.timeout(15000)
        });
        status = resp.status;
        data = await resp.json().catch(() => ({}));
      } catch (e) { data = { error: { description: 'sem resposta do Bling (' + e.message + ')' } }; }
      if (!data.access_token) {
        const motivo = (data.error && (data.error.description || data.error.message || data.error.type)) || data.error_description || (typeof data.error === 'string' ? data.error : '') || ('resposta ' + status + ' do Bling');
        await client.query('UPDATE circulo_bling_config SET ultimo_erro=$1, ultimo_erro_em=NOW() WHERE id=1', [String(motivo).slice(0, 300)]);
        await client.query('COMMIT');
        throw new Error('Não foi possível renovar o acesso ao Bling: ' + motivo);
      }
      await client.query('UPDATE circulo_bling_config SET access_token=$1, refresh_token=$2, expira_em=$3, renovado_em=NOW(), ultimo_erro=NULL, ultimo_erro_em=NULL WHERE id=1',
        [data.access_token, data.refresh_token || cfg.refresh_token, new Date(Date.now() + (data.expires_in || 21600) * 1000)]);
      await client.query('COMMIT');
      return data.access_token;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
      _renovacaoBlingEmAndamento = null;
    }
  })();
  return _renovacaoBlingEmAndamento;
}

async function getBlingToken() {
  const r = await pool.query('SELECT * FROM circulo_bling_config WHERE id=1');
  if (!r.rows.length || !r.rows[0].autorizado) throw new Error('Bling do Círculo não conectado. Vá em /admin e clique em Conectar Bling.');
  const config = r.rows[0];
  // renova com folga (10 min antes de vencer), nunca em cima da hora
  if (!config.expira_em || new Date(config.expira_em) <= new Date(Date.now() + 10*60*1000)) return renovarTokenBling();
  return config.access_token;
}

// Manutenção automática: mantém o acesso sempre renovado, mesmo semanas sem venda ou cadastro
async function manterBlingRenovado(){
  try {
    const r = await pool.query('SELECT autorizado, expira_em FROM circulo_bling_config WHERE id=1');
    const cfg = r.rows[0];
    if (!cfg || !cfg.autorizado) return;
    if (!cfg.expira_em || new Date(cfg.expira_em) <= new Date(Date.now() + 3*60*60*1000)) {
      await renovarTokenBling();
      console.log('Bling do Círculo: acesso renovado automaticamente');
    }
  } catch (e) { console.error('Bling do Círculo (manutenção automática):', e.message); }
}

// Teste real da conexão (usado no card do /admin): renova se precisar e faz uma consulta leve no Bling
async function testarConexaoBling(){
  const r = await pool.query('SELECT autorizado, renovado_em, ultimo_erro, ultimo_erro_em FROM circulo_bling_config WHERE id=1').catch(() => ({ rows: [] }));
  const cfg = r.rows[0];
  if (!cfg || !cfg.autorizado) return { conectado: false, ok: false };
  try {
    const token = await getBlingToken();
    const resp = await fetch('https://api.bling.com.br/Api/v3/contatos?limite=1', { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (resp.status === 401) {
      // acesso recusado mesmo dentro da validade: força uma renovação e testa de novo
      await pool.query("UPDATE circulo_bling_config SET expira_em = NOW() - INTERVAL '1 minute' WHERE id=1");
      const t2 = await getBlingToken();
      const r2 = await fetch('https://api.bling.com.br/Api/v3/contatos?limite=1', { headers: { Authorization: 'Bearer ' + t2, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!r2.ok) throw new Error('o Bling recusou o acesso (resposta ' + r2.status + ')');
    } else if (!resp.ok) {
      throw new Error('o Bling respondeu com erro ' + resp.status);
    }
    const atual = (await pool.query('SELECT renovado_em FROM circulo_bling_config WHERE id=1')).rows[0];
    return { conectado: true, ok: true, renovadoEm: atual && atual.renovado_em };
  } catch (e) {
    const motivo = e.message.replace(/^Não foi possível renovar o acesso ao Bling: /, '');
    await pool.query('UPDATE circulo_bling_config SET ultimo_erro=$1, ultimo_erro_em=NOW() WHERE id=1', [motivo.slice(0, 300)]).catch(() => {});
    return { conectado: true, ok: false, motivo };
  }
}


async function buscarContatoBling(documento) {
  const token = await getBlingToken();
  const doc = documento.replace(/\D/g, '');
  const resp = await fetch(`https://api.bling.com.br/Api/v3/contatos?pesquisa=${doc}&limite=100`, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error('Bling não respondeu à busca de contato (' + resp.status + ')');
  if (!data?.data?.length) return null;
  // O Bling (API v3) devolve o documento em "numeroDocumento". Se houver mais de um, usa o mais antigo.
  const iguais = data.data.filter(c => {
    const d = String(c.numeroDocumento || c.cpf || c.cnpj || '').replace(/\D/g, '');
    return d && d === doc;
  }).sort((a, b) => Number(a.id) - Number(b.id));
  return iguais[0] || null;
}

// Contato antigo SEM CPF com o mesmo nome e o mesmo e-mail (criado pelo antigo botão / formato errado).
// Só considera contatos sem documento: nunca vincula a um contato de outra pessoa/empresa.
async function buscarContatoLegadoBling(nome, email) {
  const alvoNome = normNome(nome), alvoEmail = String(email || '').trim().toLowerCase();
  if (!alvoNome || !alvoEmail) return null;
  const token = await getBlingToken();
  const resp = await fetch('https://api.bling.com.br/Api/v3/contatos?pesquisa=' + encodeURIComponent(String(nome).trim()) + '&limite=100', { headers: { Authorization: 'Bearer ' + token } });
  if (!resp.ok) throw new Error('Bling não respondeu à busca de contato (' + resp.status + ')');
  const data = await resp.json();
  const candidatos = (data.data || []).filter(c => normNome(c.nome) === alvoNome && !String(c.numeroDocumento || '').replace(/\D/g, '')).sort((a, b) => Number(a.id) - Number(b.id)).slice(0, 5);
  for (const cand of candidatos) {
    const r = await fetch('https://api.bling.com.br/Api/v3/contatos/' + cand.id, { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) continue;
    const det = ((await r.json()) || {}).data || {};
    if (String(det.email || '').trim().toLowerCase() === alvoEmail) return cand;
  }
  return null;
}

async function salvarContatoBling(dados, blingId) {
  const token = await getBlingToken();
  const documentoLimpo = (dados.documento || '').replace(/\D/g, '');
  const isCNPJ = documentoLimpo.length > 11;

  // Formato da API v3 do Bling: documento em "numeroDocumento" e endereço em "endereco.geral"
  // (antes ia em "cpf"/"cnpj" e endereço solto — o Bling ignorava, e os contatos ficavam sem CPF e sem endereço)
  const body = { nome: dados.nome, tipo: isCNPJ ? 'J' : 'F', situacao: 'A' };
  if (dados.email) body.email = dados.email;
  if (dados.telefone) body.telefone = String(dados.telefone).replace(/\D/g, '');
  if (dados.celular) body.celular = String(dados.celular).replace(/\D/g, '');
  if (documentoLimpo && !/^0+$/.test(documentoLimpo)) body.numeroDocumento = documentoLimpo;
  if (dados.ie) body.ie = dados.ie;

  const geral = {};
  if (dados.endereco) geral.endereco = dados.endereco;
  if (dados.numero) geral.numero = dados.numero;
  if (dados.complemento) geral.complemento = dados.complemento;
  if (dados.bairro) geral.bairro = dados.bairro;
  if (dados.cep) geral.cep = String(dados.cep).replace(/\D/g, '');
  if (dados.cidade) geral.municipio = dados.cidade;
  if (dados.estado) geral.uf = dados.estado;
  if (Object.keys(geral).length) body.endereco = { geral };

  if (blingId) {
    const resp = await fetch(`https://api.bling.com.br/Api/v3/contatos/${blingId}`, {
      method: 'PUT',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (resp.status === 404) { const e404 = new Error('contato ' + blingId + ' não existe mais no Bling'); e404.code = 'NAO_EXISTE'; throw e404; }
    const result = await resp.json().catch(() => ({}));
    if (!resp.ok || result.error) {
      throw new Error(JSON.stringify(result));
    }
    return blingId;
  } else {
    const resp = await fetch('https://api.bling.com.br/Api/v3/contatos', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const result = await resp.json();
    if (!resp.ok || result.error) {
      throw new Error(JSON.stringify(result));
    }
    return result?.data?.id || null;
  }
}


// ─── CADASTRO DO GRUPO (Vista Signa) — o contato do membro mora lá ──────────
// O Bling está sendo desativado: o cadastro único do grupo é a tabela "pessoas" do Vista Signa.
// Daqui o Círculo só grava — o Vista Signa é que decide se acha, completa ou cria, e nunca duplica
// (POST /api/integracao/erp/pessoas é idempotente: acha pelo CPF/CNPJ, ou pelo vínculo circulo:m<id>).
// Então todo o trabalho que o Círculo fazia à mão (procurar por documento, achar contato legado, decidir
// entre criar e atualizar) saiu daqui: virou uma chamada só.
const VISTA_SIGNA_BASE_URL = process.env.VISTA_SIGNA_BASE_URL || 'https://vistasigna.com.br';
const VISTA_SIGNA_TOKEN = process.env.VISTA_SIGNA_TOKEN || '';
const TRAVA_CADASTRO_MEMBRO = 71002;

async function gravarPessoaVistaSigna(dados){
  if (!VISTA_SIGNA_TOKEN) throw new Error('integração com o Vista Signa não configurada (falta VISTA_SIGNA_TOKEN)');
  const resp = await fetch(VISTA_SIGNA_BASE_URL + '/api/integracao/erp/pessoas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-integracao-token': VISTA_SIGNA_TOKEN },
    body: JSON.stringify(dados),
    signal: AbortSignal.timeout(15000)
  });
  let d = null;
  try { d = await resp.json(); } catch (e) { d = null; }
  if (!resp.ok) throw new Error((d && d.erro) || ('o Vista Signa respondeu ' + resp.status));
  if (!d || !d.id) throw new Error('o Vista Signa não devolveu o número do cadastro');
  return d;
}

// Trava por membro: duas chamadas ao mesmo tempo (cadastro + rotina automática) nunca gravam em paralelo.
async function garantirCadastroMembro(membroId){
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1,$2)', [TRAVA_CADASTRO_MEMBRO, membroId]);
    const m = (await client.query('SELECT * FROM circulo_membros WHERE id=$1', [membroId])).rows[0];
    if (!m) return null;
    const doc = String(m.documento || '').replace(/\D/g, '');
    // Sem CPF/CNPJ e sem cadastro ainda: espera completar (sem documento não há como emitir nota).
    if (!m.vista_signa_id && doc.length < 11) return null;

    const d = await gravarPessoaVistaSigna({
      origem: 'circulo', origem_id: 'm' + m.id,
      nome: m.nome, email: m.email, documento: m.documento, ie: m.ie,
      telefone: m.celular || m.telefone,
      cep: m.cep, endereco: m.endereco, numero: m.numero, complemento: m.complemento,
      bairro: m.bairro, cidade: m.cidade, uf: m.estado
    });

    await client.query('UPDATE circulo_membros SET vista_signa_id=$1, vista_signa_erro=NULL, vista_signa_erro_em=NULL WHERE id=$2', [String(d.id), membroId]);
    return String(d.id);
  } catch (e) {
    await client.query('UPDATE circulo_membros SET vista_signa_erro=$1, vista_signa_erro_em=NOW() WHERE id=$2', [String(e.message).slice(0, 300), membroId]).catch(() => {});
    throw e;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1,$2)', [TRAVA_CADASTRO_MEMBRO, membroId]).catch(() => {});
    client.release();
  }
}

// Em segundo plano (nunca segura a tela do membro); se falhar, a rotina automática tenta de novo
function sincronizarMembroEmSegundoPlano(membroId){
  setImmediate(() => garantirCadastroMembro(membroId).catch(e => console.error('Cadastro do grupo, membro ' + membroId + ':', e.message)));
}

// Rotina automática: pega quem ficou pendente (cadastro completo, sem vínculo) — nada de botão
let _sincronizandoCadastros = false;
async function sincronizarPendentesCadastro(){
  if (_sincronizandoCadastros) return;
  if (!VISTA_SIGNA_TOKEN) return;
  _sincronizandoCadastros = true;
  try {
    const pend = await pool.query(`SELECT id FROM circulo_membros WHERE vista_signa_id IS NULL AND length(regexp_replace(COALESCE(documento,''),'\\D','','g')) >= 11 ORDER BY id LIMIT 20`);
    for (const r of pend.rows) {
      try { await garantirCadastroMembro(r.id); } catch (e) { console.error('Cadastro do grupo, membro ' + r.id + ':', e.message); }
      await new Promise(ok => setTimeout(ok, 300));
    }
  } catch (e) { console.error('Rotina de cadastros do grupo:', e.message); }
  finally { _sincronizandoCadastros = false; }
}

// ─── BLING — contato do membro (DESLIGADO) ──────────────────────────────────
// Guardado só para consulta enquanto o Bling não é encerrado de vez: nada mais chama isto para
// contato de membro. Quem vale é garantirCadastroMembro, acima.
const TRAVA_CONTATO_BLING = 71001;
function normNome(s){ return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9 ]+/g,' ').replace(/\s+/g,' ').trim(); }
async function garantirContatoBlingMembro(membroId){
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1,$2)', [TRAVA_CONTATO_BLING, membroId]);
    const m = (await client.query('SELECT * FROM circulo_membros WHERE id=$1', [membroId])).rows[0];
    if (!m) return null;
    const doc = String(m.documento || '').replace(/\D/g, '');
    if (!m.bling_id && doc.length < 11) return null;   // espera completar o cadastro
    const dados = { nome: m.nome, email: m.email, documento: m.documento, ie: m.ie, telefone: m.telefone, celular: m.celular,
      cep: m.cep, endereco: m.endereco, numero: m.numero, complemento: m.complemento, bairro: m.bairro, cidade: m.cidade, estado: m.estado };
    // Qual contato do Bling é desta pessoa:
    // 1) existe contato com o CPF/CNPJ dela? É ele (tem prioridade, inclusive sobre um vínculo antigo sem CPF);
    // 2) senão, o vínculo que já existe;
    // 3) senão, um contato antigo SEM CPF com o mesmo nome e o mesmo e-mail (criado pelo defeito antigo);
    // 4) senão, cria.
    const escolherContato = async (ignorarVinculo) => {
      if (doc.length >= 11) { const porDoc = await buscarContatoBling(doc); if (porDoc) return String(porDoc.id); }
      if (!ignorarVinculo && m.bling_id) return String(m.bling_id);
      const legado = await buscarContatoLegadoBling(m.nome, m.email);
      return legado ? String(legado.id) : null;
    };
    let blingId = await escolherContato(false);
    let id;
    try {
      id = await salvarContatoBling(dados, blingId);
    } catch (e) {
      if (e.code !== 'NAO_EXISTE') throw e;
      // o contato vinculado foi apagado no Bling (ex.: limpeza de duplicados): passa para o que ficou
      blingId = await escolherContato(true);
      if (blingId === String(m.bling_id)) blingId = null;
      id = await salvarContatoBling(dados, blingId);
    }
    if (!id) throw new Error('o Bling não devolveu o número do contato');
    await client.query('UPDATE circulo_membros SET bling_id=$1, bling_erro=NULL, bling_erro_em=NULL WHERE id=$2', [String(id), membroId]);
    return String(id);
  } catch (e) {
    await client.query('UPDATE circulo_membros SET bling_erro=$1, bling_erro_em=NOW() WHERE id=$2', [String(e.message).slice(0, 300), membroId]).catch(() => {});
    throw e;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1,$2)', [TRAVA_CONTATO_BLING, membroId]).catch(() => {});
    client.release();
  }
}
// Em segundo plano (nunca segura a tela do membro); se falhar, a rotina automática tenta de novo
function sincronizarMembroBlingEmSegundoPlano(membroId){
  setImmediate(() => garantirContatoBlingMembro(membroId).catch(e => console.error('Bling contato membro ' + membroId + ':', e.message)));
}
// Rotina automática: pega quem ficou pendente (cadastro completo, sem vínculo) — nada de botão
let _sincronizandoContatosBling = false;
async function sincronizarPendentesBling(){
  if (_sincronizandoContatosBling) return;
  _sincronizandoContatosBling = true;
  try {
    const cfg = (await pool.query('SELECT autorizado FROM circulo_bling_config WHERE id=1').catch(() => ({ rows: [] }))).rows[0];
    if (!cfg || !cfg.autorizado) return;
    const pend = await pool.query(`SELECT id FROM circulo_membros WHERE bling_id IS NULL AND length(regexp_replace(COALESCE(documento,''),'\\D','','g')) >= 11 ORDER BY id LIMIT 20`);
    for (const r of pend.rows) {
      try { await garantirContatoBlingMembro(r.id); } catch (e) { console.error('Bling contato membro ' + r.id + ':', e.message); }
      await new Promise(ok => setTimeout(ok, 700)); // bem abaixo do limite de 3 req/s do Bling
    }
  } catch (e) { console.error('Rotina de contatos Bling:', e.message); }
  finally { _sincronizandoContatosBling = false; }
}

// Uma vez só: completa (CPF e endereço) os contatos já vinculados que ficaram incompletos pelo formato antigo.
// Pula quem está em algum grupo de duplicados do relatório (esses se acertam quando a limpeza for feita).
async function completarContatosAntigosBling(){
  try {
    const cfg = (await pool.query('SELECT autorizado FROM circulo_bling_config WHERE id=1').catch(() => ({ rows: [] }))).rows[0];
    if (!cfg || !cfg.autorizado) return;
    const ja = await pool.query("SELECT 1 FROM circulo_migracoes WHERE nome='completar_contatos_bling_v1'");
    if (ja.rows.length) return;
    const rel = (await pool.query("SELECT resultado FROM circulo_relatorios WHERE nome='duplicados_bling' AND status='pronto'").catch(() => ({ rows: [] }))).rows[0];
    const emGrupo = new Set();
    if (rel && rel.resultado && rel.resultado.grupos) rel.resultado.grupos.forEach(g => g.contatos.forEach(x => emGrupo.add(String(x.id))));
    const membros = (await pool.query(`SELECT id, bling_id FROM circulo_membros WHERE bling_id IS NOT NULL AND length(regexp_replace(COALESCE(documento,''),'\\D','','g')) >= 11 ORDER BY id`)).rows;
    let feitos = 0, pulados = 0;
    for (const m of membros) {
      if (emGrupo.has(String(m.bling_id))) { pulados++; continue; }
      try { await garantirContatoBlingMembro(m.id); feitos++; } catch (e) { console.error('Completar contato membro ' + m.id + ':', e.message); }
      await new Promise(ok => setTimeout(ok, 700));
    }
    await pool.query("INSERT INTO circulo_migracoes (nome) VALUES ('completar_contatos_bling_v1') ON CONFLICT (nome) DO NOTHING");
    console.log('Contatos antigos completados no Bling: ' + feitos + ' (pulados por estarem em grupo de duplicados: ' + pulados + ')');
  } catch (e) { console.error('Completar contatos antigos:', e.message); }
}

// ─── BLING — sincroniza pedido de venda quando o pagamento é confirmado ──────
const MOLDURA_NOME_BLING = { preta:'Preta', carvalho:'Carvalho', aco_escovado:'Aço Escovado' };

// Garante que existe um produto no Bling pra essa combinação obra+tamanho+moldura.
// Busca pelo código antes de criar, pra nunca duplicar produto.
async function garantirProdutoBling(item){
  const token = await getBlingToken();
  const codigo = `${item.obra_codigo||'ALM'}-${String(item.tamanho_label||'').replace(/[^0-9x]/gi,'').toUpperCase()}-${(item.moldura||'preta').slice(0,3).toUpperCase()}`;

  const buscaResp = await fetch('https://api.bling.com.br/Api/v3/produtos?codigo='+encodeURIComponent(codigo), {
    headers: { 'Authorization': 'Bearer '+token }
  });
  const busca = await buscaResp.json();
  if(busca?.data?.length) return busca.data[0].id;

  const nome = `${item.obra_nome} — ${item.tamanho_label} — Moldura ${MOLDURA_NOME_BLING[item.moldura]||item.moldura}`;
  const criarResp = await fetch('https://api.bling.com.br/Api/v3/produtos', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer '+token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ nome, codigo, tipo:'P', situacao:'A', formato:'S', unidade:'UN', preco: parseFloat(item.preco_unitario) })
  });
  const criar = await criarResp.json();
  if(!criarResp.ok || criar.error) throw new Error('Erro ao criar produto no Bling: '+JSON.stringify(criar));
  return criar.data.id;
}

// Cria o pedido de venda no Bling pra um pedido do Círculo já pago. Idempotente —
// se já tiver sido sincronizado antes, não cria de novo.
async function sincronizarPedidoBling(pedidoId){
  const pedidoRes = await pool.query(`
    SELECT p.*, c.nome as cliente_nome, c.bling_id as cliente_bling_id, c.documento, c.email,
           c.telefone, c.celular, c.cep, c.endereco, c.numero, c.complemento, c.bairro, c.cidade, c.estado
    FROM circulo_pedidos p LEFT JOIN circulo_membros c ON c.id = p.cliente_membro_id
    WHERE p.id=$1`, [pedidoId]);
  const pedido = pedidoRes.rows[0];
  if(!pedido) throw new Error('Pedido não encontrado.');
  if(pedido.bling_pedido_id) return pedido.bling_pedido_id; // já sincronizado, não duplica

  let blingContatoId = pedido.cliente_bling_id;
  if(!blingContatoId) blingContatoId = await garantirContatoBlingMembro(pedido.cliente_membro_id);
  if(!blingContatoId) throw new Error('Não foi possível vincular o cliente ao Bling.');

  const itensRes = await pool.query(`
    SELECT pi.*, o.nome as obra_nome, o.codigo as obra_codigo
    FROM circulo_pedido_itens pi JOIN almare_obras o ON o.id=pi.obra_id
    WHERE pi.pedido_id=$1`, [pedidoId]);
  if(!itensRes.rows.length) throw new Error('Pedido sem itens — nada pra sincronizar.');

  const itensBling = [];
  for(const it of itensRes.rows){
    const produtoId = await garantirProdutoBling({
      obra_codigo: it.obra_codigo, obra_nome: it.obra_nome, tamanho_label: it.tamanho_label,
      moldura: it.moldura, preco_unitario: it.preco_unitario
    });
    itensBling.push({ produto:{ id: produtoId }, quantidade: it.quantidade, valor: parseFloat(it.preco_unitario) });
  }

  const token = await getBlingToken();
  const hoje = new Date().toISOString().slice(0,10);
  const resp = await fetch('https://api.bling.com.br/Api/v3/pedidos/vendas', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer '+token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      data: hoje, contato: { id: blingContatoId }, itens: itensBling,
      observacoes: `Círculo ALMARE — Pedido ${pedido.numero}`
    })
  });
  const resultado = await resp.json();
  if(!resp.ok || resultado.error){
    await pool.query('UPDATE circulo_pedidos SET bling_erro=$1 WHERE id=$2',[JSON.stringify(resultado).slice(0,500), pedidoId]);
    throw new Error('Erro ao criar pedido de venda no Bling: '+JSON.stringify(resultado));
  }
  const blingPedidoId = resultado?.data?.id;
  await pool.query('UPDATE circulo_pedidos SET bling_pedido_id=$1, bling_erro=NULL WHERE id=$2',[blingPedidoId, pedidoId]);
  return blingPedidoId;
}

// Dispara a sincronização sem nunca travar a confirmação do pagamento — se o Bling
// falhar (ou não estiver conectado), só registra o erro, o pedido continua PAGO.
async function sincronizarPedidoBlingSeguro(pedidoId){
  try{
    await sincronizarPedidoBling(pedidoId);
  }catch(e){
    console.error('Sincronizar Bling pedido '+pedidoId+':', e.message);
    await pool.query('UPDATE circulo_pedidos SET bling_erro=$1 WHERE id=$2',[String(e.message).slice(0,500), pedidoId]).catch(()=>{});
  }
}


// ─── IMPACTO — cashback pro Embaixador/Especificador quando o pedido é confirmado ──
// Embaixador: 5% cashback. Especificador: 10% cashback. Um lançamento por obra vendida
// (não por pedido inteiro), com carência de 10 dias antes de virar saldo sacável.
async function concederBonusPedido(pedidoId){
  try{
    const pedidoRes = await pool.query('SELECT * FROM circulo_pedidos WHERE id=$1',[pedidoId]);
    const pedido = pedidoRes.rows[0];
    if(!pedido) return;

    // Já concedeu bônus pra esse pedido? Nunca concede duas vezes.
    const jaExiste = await pool.query('SELECT 1 FROM circulo_transacoes WHERE pedido_id=$1 LIMIT 1',[pedidoId]);
    if(jaExiste.rows.length) return;

    let taxa = null, beneficiario = pedido.membro_id;
    if(pedido.comissao_percentual != null){
      taxa = parseFloat(pedido.comissao_percentual); // pedido lançado pelo admin: a taxa já veio definida (0 = sem comissão)
    } else {
      const funcoes = await pool.query(
        `SELECT f.slug FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id WHERE mf.membro_id=$1 AND mf.ativo=true`,
        [pedido.membro_id]
      );
      const slugs = funcoes.rows.map(r=>r.slug);
      if(slugs.includes('especificador')) taxa = 0.10;
      else if(slugs.includes('embaixador')) taxa = 0.05;
      else {
        // Cliente comprou por conta própria: a comissão é do especificador que o convidou
        const esp = await pool.query(
          `SELECT c.indicado_por FROM circulo_membros c
             JOIN circulo_membro_funcoes mf ON mf.membro_id=c.indicado_por AND mf.ativo=true
             JOIN circulo_funcoes f ON f.id=mf.funcao_id AND f.slug='especificador'
            WHERE c.id=$1 LIMIT 1`, [pedido.cliente_membro_id || pedido.membro_id]);
        if(esp.rows.length){ taxa = 0.10; beneficiario = esp.rows[0].indicado_por; }
      }
    }
    if(!taxa) return; // venda sem comissão

    const itensRes = await pool.query('SELECT * FROM circulo_pedido_itens WHERE pedido_id=$1',[pedidoId]);
    if(!itensRes.rows.length) return;

    const disponivelEm = new Date(Date.now() + 10*24*60*60*1000);

    for(const item of itensRes.rows){
      const valorBeneficio = Math.round(parseFloat(item.subtotal) * taxa * 100) / 100;
      await pool.query(
        `INSERT INTO circulo_transacoes (membro_id, obra_id, pedido_id, valor_obra, modalidade, percentual, valor_beneficio, status, disponivel_em)
         VALUES ($1,$2,$3,$4,'cashback',$5,$6,'pendente',$7)`,
        [beneficiario, item.obra_id, pedidoId, item.subtotal, taxa, valorBeneficio, disponivelEm]
      );
      await pool.query(
        'UPDATE circulo_saldo_credito SET saldo_total = saldo_total + $1 WHERE membro_id=$2',
        [valorBeneficio, beneficiario]
      );
    }
  }catch(e){
    console.error('Conceder bônus pedido '+pedidoId+':', e.message);
  }
}

// Solta pro saldo disponível qualquer bônus que já passou dos 10 dias de carência.
// Chamado sempre que o membro abre a tela de Impacto — sem depender de cron.
async function liberarBonusVencidos(membroId){
  try{
    const vencidos = await pool.query(
      `UPDATE circulo_transacoes SET status='pago' WHERE membro_id=$1 AND status='pendente' AND disponivel_em <= NOW() RETURNING valor_beneficio`,
      [membroId]
    );
    if(vencidos.rows.length){
      const soma = vencidos.rows.reduce((s,r)=>s+parseFloat(r.valor_beneficio),0);
      await pool.query('UPDATE circulo_saldo_credito SET saldo_disponivel = saldo_disponivel + $1 WHERE membro_id=$2',[soma, membroId]);
    }
  }catch(e){ console.error('Liberar bonus vencidos:', e.message); }
}


// ─── CSS ──────────────────────────────────────────────────────────────────────
const CSS = `
  @import url('https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@300;400;500;600&family=Inter:wght@300;400;500&display=swap');
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  :root{--bg:#0a0a0a;--surface:#111;--border:#222;--gold:#c9a96e;--gold-light:#e8d5b0;--text:#e8e8e8;--muted:#666;--danger:#c0392b;--success:#2ecc71;--warning:#f0a500}
  body{background:var(--bg);color:var(--text);font-family:'Inter',sans-serif;font-size:14px;min-height:100vh}
  h1,h2,h3{font-family:'Cormorant Garamond',serif;font-weight:400;letter-spacing:.05em}
  a{color:var(--gold);text-decoration:none} a:hover{color:var(--gold-light)}
  .container{max-width:960px;margin:0 auto;padding:0 24px}
  .container-sm{max-width:540px;margin:0 auto;padding:0 24px}
  .logo{font-family:'Cormorant Garamond',serif;font-size:22px;letter-spacing:.3em;color:var(--gold);text-transform:uppercase}
  .logo-img{height:24px;width:auto;display:block}
  .logo-sub{font-size:10px;letter-spacing:.5em;color:var(--muted);text-transform:uppercase;margin-top:2px}
  header{padding:24px 0;border-bottom:1px solid var(--border);margin-bottom:40px}
  .card{background:var(--surface);border:1px solid var(--border);border-radius:4px;padding:32px}
  .field{margin-bottom:18px}
  .field label{display:block;font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);margin-bottom:7px}
  .field input,.field select{width:100%;background:#0d0d0d;border:1px solid var(--border);color:var(--text);padding:12px 14px;border-radius:3px;font-family:'Inter',sans-serif;font-size:14px;outline:none;transition:border .2s}
  .field input:focus,.field select:focus{border-color:var(--gold)}
  .grid-2{display:grid;grid-template-columns:1fr 1fr;gap:16px}
  .grid-3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:16px}
  .btn{display:inline-block;padding:13px 28px;font-size:11px;letter-spacing:.2em;text-transform:uppercase;font-family:'Inter',sans-serif;cursor:pointer;border:none;border-radius:3px;transition:all .2s}
  .btn-primary{background:var(--gold);color:#000;font-weight:500} .btn-primary:hover{background:var(--gold-light)}
  .btn-outline{background:transparent;border:1px solid var(--border);color:var(--text)} .btn-outline:hover{border-color:var(--gold);color:var(--gold)}
  .btn-danger{background:var(--danger);color:#fff}
  .btn-full{width:100%;text-align:center} .btn-lg{padding:18px 48px;font-size:12px}
  .badge{display:inline-block;padding:3px 10px;font-size:10px;letter-spacing:.15em;text-transform:uppercase;border-radius:20px}
  .badge-gold{background:rgba(201,169,110,.15);color:var(--gold);border:1px solid rgba(201,169,110,.3)}
  .badge-muted{background:rgba(255,255,255,.05);color:var(--muted);border:1px solid var(--border)}
  .badge-success{background:rgba(46,204,113,.1);color:var(--success);border:1px solid rgba(46,204,113,.2)}
  .badge-pending{background:rgba(240,165,0,.1);color:var(--warning);border:1px solid rgba(240,165,0,.2)}
  .divider{border:none;border-top:1px solid var(--border);margin:28px 0}
  .msg-erro{background:rgba(192,57,43,.1);border:1px solid rgba(192,57,43,.3);color:#e74c3c;padding:12px 16px;border-radius:3px;margin-bottom:20px;font-size:13px}
  .msg-ok{background:rgba(46,204,113,.1);border:1px solid rgba(46,204,113,.3);color:var(--success);padding:12px 16px;border-radius:3px;margin-bottom:20px;font-size:13px}
  .msg-info{background:rgba(201,169,110,.1);border:1px solid rgba(201,169,110,.3);color:var(--gold);padding:12px 16px;border-radius:3px;margin-bottom:20px;font-size:13px}
  .steps{display:flex;margin-bottom:40px;border-bottom:1px solid var(--border)}
  .step{flex:1;text-align:center;padding:12px;font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);border-bottom:2px solid transparent;margin-bottom:-1px}
  .step.ativo{color:var(--gold);border-color:var(--gold)}
  .step.feito{color:var(--muted);border-color:var(--success)}
  .funcao-item{display:flex;align-items:flex-start;gap:14px;padding:16px;border:1px solid var(--border);border-radius:4px;cursor:pointer;transition:all .2s;margin-bottom:8px;user-select:none}
  .funcao-item:hover{border-color:var(--gold)}
  .funcao-item.sel{border-color:var(--gold);background:rgba(201,169,110,.05)}
  .funcao-item.fixo{opacity:.55;cursor:default}
  .chk{width:18px;height:18px;border:1px solid var(--border);border-radius:3px;flex-shrink:0;margin-top:2px;display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--gold);transition:all .2s}
  .funcao-item.sel .chk,.funcao-item.fixo .chk{background:rgba(201,169,110,.2);border-color:var(--gold)}
  .fn{font-family:'Cormorant Garamond',serif;font-size:17px;margin-bottom:2px}
  .fd{font-size:12px;color:var(--muted);line-height:1.5}
  table{width:100%;border-collapse:collapse}
  th{text-align:left;font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);padding:10px 14px;border-bottom:1px solid var(--border);font-weight:400}
  td{padding:13px 14px;border-bottom:1px solid var(--border);font-size:13px;vertical-align:middle}
  tr:last-child td{border-bottom:none}
  .nav-bar{display:flex;gap:8px;margin-bottom:32px;flex-wrap:wrap}
  .nav-link{padding:8px 16px;font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);border:1px solid var(--border);border-radius:3px;transition:all .2s}
  .nav-link:hover,.nav-link.ativo{color:var(--gold);border-color:var(--gold)}
  .stat-box{background:var(--surface);border:1px solid var(--border);border-radius:4px;padding:20px;text-align:center}
  .stat-box .num{font-family:'Cormorant Garamond',serif;font-size:36px;color:var(--gold)}
  .stat-box .lbl{font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);margin-top:4px}
  textarea{width:100%;background:#0d0d0d;border:1px solid var(--border);color:var(--text);padding:12px;border-radius:3px;font-size:14px;min-height:80px;resize:vertical;font-family:'Inter',sans-serif;outline:none}
  textarea:focus{border-color:var(--gold)}
  #aviso-bling{display:none;margin-bottom:20px}
  .spinner{display:inline-block;width:14px;height:14px;border:2px solid var(--border);border-top-color:var(--gold);border-radius:50%;animation:spin .6s linear infinite;vertical-align:middle;margin-right:6px}
  @keyframes spin{to{transform:rotate(360deg)}}
  @media(max-width:600px){.grid-2,.grid-3{grid-template-columns:1fr}.steps{flex-direction:column}}
`;

// ─── Google Analytics 4 ──────────────────────────────────────────────────────
// Uma única tag, colocada no <head> de cada modelo de página (cada página usa um só → nunca carrega duas vezes).
// Privacidade: o endereço é LIMPO antes de ir pro Google — tokens e códigos pessoais viram ":token"/":codigo" e
// todos os parâmetros saem, menos os de campanha (utm_* e gclid); nada de user_id, sinais de anúncio desligados.
// Área /admin não é medida. Visualização de página manual (send_page_view:false) com proteção contra repetição.
// Trocar ou desligar sem mexer no código: variável GA4_ID no Railway ("off" desliga).
const GA4_ID = String(process.env.GA4_ID || 'G-J6PSQNTNGM').trim();
function tagGA4(){
  if (!/^G-[A-Z0-9]{4,20}$/.test(GA4_ID)) return '';
  return `<script>
(function(){
  var ID = '${GA4_ID}';
  if (location.pathname === '/admin' || location.pathname.indexOf('/admin/') === 0) return;
  if (window.__ga4Iniciado) return;
  window.__ga4Iniciado = true;
  var s = document.createElement('script');
  s.async = true;
  s.src = 'https://www.googletagmanager.com/gtag/js?id=' + ID;
  document.head.appendChild(s);
  window.dataLayer = window.dataLayer || [];
  window.gtag = function(){ window.dataLayer.push(arguments); };
  function caminhoLimpo(caminho){
    var partes = caminho.split('/');
    for (var i = 1; i < partes.length; i++){
      var ant = partes[i - 1], seg = partes[i];
      if (!seg) continue;
      if (ant === 'pedido' || ant === 'redefinir-senha') partes[i] = ':token';
      else if (ant === 'pedido-interno' || ant === 'salva') partes[i] = ':id';
      else if (ant === 'convite' && seg !== 'geral') partes[i] = ':codigo';
      else if (/^[A-Za-z0-9_-]{20,}$/.test(seg)) partes[i] = ':id';
    }
    return partes.join('/');
  }
  var MANTER = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid'];
  function urlLimpa(endereco){
    var u = new URL(endereco, location.origin);
    var q = new URLSearchParams();
    MANTER.forEach(function(k){ var v = u.searchParams.get(k); if (v) q.set(k, v.slice(0, 100)); });
    var qs = q.toString();
    return u.origin + caminhoLimpo(u.pathname) + (qs ? '?' + qs : '');
  }
  function referenciaLimpa(){
    if (!document.referrer) return '';
    try {
      var r = new URL(document.referrer);
      return r.origin === location.origin ? urlLimpa(document.referrer) : r.origin + '/';
    } catch (e) { return ''; }
  }
  var referencia = referenciaLimpa();
  window.gtag('js', new Date());
  window.gtag('config', ID, {
    send_page_view: false,
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    page_location: urlLimpa(location.href),
    page_referrer: referencia
  });
  var ultimaEnviada = null;
  function enviarVisualizacao(){
    var endereco = urlLimpa(location.href);
    if (endereco === ultimaEnviada) return;
    ultimaEnviada = endereco;
    window.gtag('event', 'page_view', { page_location: endereco, page_title: document.title, page_referrer: referencia });
    referencia = endereco;
  }
  enviarVisualizacao();
  ['pushState', 'replaceState'].forEach(function(nome){
    var original = history[nome];
    if (typeof original !== 'function') return;
    history[nome] = function(){ var r = original.apply(this, arguments); setTimeout(enviarVisualizacao, 0); return r; };
  });
  window.addEventListener('popstate', enviarVisualizacao);
})();
</script>`;
}

function html(titulo, corpo, nav=false) {
  const sairHtml = nav ? `<a href="/logout" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--danger);margin-top:12px;display:inline-block">Sair</a>` : '';
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  ${tagGA4()}
  <title>${titulo} — Círculo ALMARE</title><style>${CSS}</style></head>
  <body><div class="container"><header><img class="logo-img" src="/marca/almare-branca.png" alt="ALMARE"><div class="logo-sub">Círculo</div><div style="text-align:right">${sairHtml}</div></header>${corpo}</div></body></html>`;
}

async function ehEspecificador(membroId) {
  const r = await pool.query(`
    SELECT 1 FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id
    WHERE mf.membro_id=$1 AND mf.ativo=true AND f.slug='especificador' LIMIT 1`, [membroId]);
  return r.rows.length > 0;
}

async function temFuncaoComImpacto(membroId) {
  const r = await pool.query(`
    SELECT 1 FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id
    WHERE mf.membro_id=$1 AND mf.ativo=true AND f.slug IN ('embaixador','especificador','artista','colaborador') LIMIT 1`, [membroId]);
  return r.rows.length > 0;
}

function navBar(ativo, temImpacto=false, ehEspec=false) {
  const base = [
    { key: 'passaporte', href: '/portal', label: 'Passaporte' },
    { key: 'portfolio', href: '/portfolio', label: 'Portfólio' },
    { key: 'obras', href: '/catalogo', label: 'Obras' },
    { key: 'simulador', href: '/simulador', label: 'Simulador' },
    { key: 'identificar', href: '/identificar', label: 'Identificar' },
    { key: 'carrinho', href: '/carrinho', label: 'Carrinho' },
    { key: 'pedidos', href: '/meus-pedidos', label: 'Pedidos' },
    { key: 'meusdados', href: '/meus-dados', label: 'Meus dados' },
  ];
  // discreto, no fim: espaço para arquitetos e designers de interiores
  const arquitetos = [{ key: 'arquitetos', href: '/arquitetos', label: ehEspec ? 'Kit do especificador' : 'Para arquitetos e designers' }];
  const especLink = ehEspec ? [{ key: 'modelos3d', href: '/modelos-3d', label: 'Modelos 3D' }] : [];
  const impacto = temImpacto ? [{ key: 'impacto', href: '/meu-impacto', label: 'Impacto' }] : [];
  const fim = [
    { key: 'voz', href: '/sugestoes', label: 'Voz' },
    { key: 'convidar', href: '/meu-convite', label: 'Convidar' },
  ];
  const item = l => `<a href="${l.href}" class="nav-link${ativo===l.key?' ativo':''}">${l.label}</a>`;
  return `<div class="nav-bar">${base.map(item).join('')}${especLink.map(item).join('')}${impacto.map(item).join('')}${fim.map(item).join('')}${arquitetos.map(item).join('')}</div>`;
}

// Convênio de arquitetos e designers de interiores = função Especificador (o tipo fica em "detalhe")
const TIPOS_CONVENIO = { arquiteto: 'Arquiteto(a)', designer_interiores: 'Designer de interiores' };

// ─── Funil de arquitetos (tráfego pago → /arquitetos → cadastro → pedido → aprovado) ───
// Visitante identificado por um cookie próprio do site (sem dado pessoal); origem = utm do anúncio.
function idVisitante(req, res){
  let v = req.cookies && req.cookies.circulo_vid;
  if (!v || !/^[a-f0-9]{24}$/.test(v)) {
    v = crypto.randomBytes(12).toString('hex');
    res.cookie('circulo_vid', v, { httpOnly: true, sameSite: 'lax', maxAge: 365*24*60*60*1000 });
  }
  return v;
}
function origemDaUrl(q){
  const partes = [q.utm_source, q.utm_campaign, q.utm_content].map(x => String(x||'').trim().slice(0, 40)).filter(Boolean);
  return partes.length ? partes.join(' / ') : null;
}
async function registrarFunil(evento, dados){
  try {
    await pool.query('INSERT INTO circulo_funil (evento, visitante, origem, membro_id) VALUES ($1,$2,$3,$4)',
      [evento, dados.visitante || null, dados.origem ? String(dados.origem).slice(0,120) : null, dados.membroId || null]);
  } catch (e) { console.error('Funil:', e.message); }
}
// Pedido de convênio (função Especificador pendente). Só cria se não estiver ativa nem já pendente.
async function criarPedidoConvenio(membroId, tipo){
  const f = (await pool.query("SELECT id FROM circulo_funcoes WHERE slug='especificador'")).rows[0];
  if (!f || !TIPOS_CONVENIO[tipo]) return false;
  const r = await pool.query(`INSERT INTO circulo_membro_funcoes (membro_id, funcao_id, ativo, status, detalhe, solicitado_em)
      VALUES ($1, $2, false, 'pendente', $3, NOW())
    ON CONFLICT (membro_id, funcao_id) DO UPDATE SET status='pendente', ativo=false, detalhe=$3, solicitado_em=NOW(), decidido_em=NULL
      WHERE circulo_membro_funcoes.status NOT IN ('ativa','pendente')`, [membroId, f.id, tipo]);
  return r.rowCount > 0;
}
// Visitante clicou em "quero ser conveniado" e foi se cadastrar/entrar: ao voltar logado, o pedido sai sozinho
async function processarIntencaoConvenio(req, res, membroId){
  const tipo = req.cookies && req.cookies.circulo_intencao_convenio;
  if (!tipo) return false;
  res.clearCookie('circulo_intencao_convenio');
  if (!TIPOS_CONVENIO[tipo]) return false;
  const criou = await criarPedidoConvenio(membroId, tipo).catch(() => false);
  if (criou) {
    const m = (await pool.query('SELECT origem FROM circulo_membros WHERE id=$1', [membroId])).rows[0];
    await registrarFunil('pedido', { visitante: req.cookies.circulo_vid, origem: (m && m.origem) || req.cookies.circulo_origem, membroId });
  }
  return true;
}

// Funções que o membro pode pedir no cadastro
// Funções concedidas apenas pelo admin (Embaixador e Especificador geram cashback,
// nunca ficam abertas pra autosserviço; Artista/Colaborador reservadas pro mesmo caminho).
const FUNCOES_CADASTRO = [
  {slug:'artista',nome:'Artista',desc:'Submete obras originais para o catálogo ALMARE.'},
  {slug:'colaborador',nome:'Colaborador',desc:'Contribui para o ecossistema ALMARE.'},
];

// Todas as funções (Embaixador, Especificador, Curador, Guardião — só admin atribui)
const TODAS_FUNCOES = [
  ...FUNCOES_CADASTRO,
  {slug:'embaixador',nome:'Embaixador',desc:'Apresenta a ALMARE para outras pessoas.'},
  {slug:'especificador',nome:'Especificador',desc:'Arquiteto ou designer que incorpora obras em projetos.'},
  {slug:'curador',nome:'Curador',desc:'Participa de decisões curatoriais.'},
  {slug:'guardiao',nome:'Guardião',desc:'Possui obra ou matriz especial da ALMARE.'},
];

// ════════════════════════════════════════════════════════════════
// API — busca contato no Bling por CPF/CNPJ
// ════════════════════════════════════════════════════════════════
// Era uma rota ABERTA que devolvia nome, e-mail, telefone e endereço de qualquer contato do Bling a partir
// de um CPF/CNPJ digitado (vazamento de dados pessoais). Fechada: o vínculo com um contato já existente agora
// é feito pelo servidor, depois do cadastro, sem mostrar nada pra quem está digitando.
app.get('/api/buscar-contato', (req, res) => res.json({ encontrado: false }));

// ════════════════════════════════════════════════════════════════
// PASSO 1 — APRESENTAÇÃO
// ════════════════════════════════════════════════════════════════
app.get('/', (req,res) => {
  try { jwt.verify(req.cookies.circulo_token, JWT_SECRET); return res.redirect('/portal'); } catch {}
  res.redirect('/catalogo');   // almare.art.br aberto: visitante entra direto nas obras
});
app.get('/versao', (req,res) => res.json({ versao: 'XYZ789', tabela_precos: true, alm001_excluido: true, deploy: new Date().toISOString() }));
const { conviteDoCadastro, blocoConvite, nomeConvidado, COOKIE_CONVITE } = require('./almare-convite')(app, { pool, esc, tagGA4, BASE_URL, OBRA_VISIVEL });

// ════════════════════════════════════════════════════════════════
// PASSO 2 — DADOS PESSOAIS
// ════════════════════════════════════════════════════════════════
app.get('/cadastro-passo2', (req,res) => {
  const convite = esc(req.query.convite||'');
  res.send(html('Seus dados', `
    <div class="container-sm">
      <div class="steps">
        <div class="step feito">1 · Apresentação</div>
        <div class="step ativo">2 · Seus dados</div>
        <div class="step">3 · Criar senha</div>
      </div>
      <a href="/convite" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-bottom:24px;">← Voltar</a>
      <h2 style="font-size:26px;margin-bottom:8px;">Seus dados</h2>
      <p style="color:var(--muted);margin-bottom:28px;">Preencha seus dados para completar o cadastro.</p>
      ${req.query.erro?`<div class="msg-erro">${req.query.erro}</div>`:''}
      <div id="aviso-bling"></div>
      <form method="POST" action="/cadastro-passo2">
        <input type="hidden" name="convite_id" value="${convite}">
        <input type="hidden" name="bling_id" id="bling_id" value="">
        <div class="field">
          <label>CPF / CNPJ *</label>
          <div style="display:flex;gap:10px;align-items:center;">
            <input name="documento" id="documento" required placeholder="CPF ou CNPJ" style="flex:1" oninput="formatarDoc(this)" onblur="buscarNoBling(this.value)">
            <span id="status-busca" style="font-size:11px;color:var(--muted);white-space:nowrap;min-width:80px;"></span>
          </div>
        </div>
        <div id="campos-restantes" style="display:none;">
          <div class="field"><label>Nome completo / Razão social *</label><input name="nome" id="nome" required placeholder="Seu nome ou empresa"></div>
          <div class="field"><label>Como gosta de ser chamado *</label><input name="apelido" id="apelido" required maxlength="40" placeholder="O nome do dia a dia. Ex.: Júnior"></div>
          <div class="grid-2">
            <div class="field"><label id="ie-label">RG / IE</label><input name="ie" id="ie" placeholder="Opcional"></div>
            <div class="field"><label>E-mail *</label><input name="email" id="email" type="email" required placeholder="seu@email.com"></div>
          </div>
          <div class="grid-2">
            <div class="field"><label>Telefone</label><input name="telefone" id="telefone" placeholder="(00) 0000-0000"></div>
            <div class="field"><label>Celular / WhatsApp</label><input name="celular" id="celular" placeholder="(00) 00000-0000"></div>
          </div>
          <hr class="divider">
          <h3 style="font-size:18px;margin-bottom:20px;">Endereço</h3>
          <div class="grid-2">
            <div class="field"><label>CEP *</label><input name="cep" id="cep" required placeholder="00000-000" oninput="buscarCep(this.value)"></div>
            <div class="field"><label>Estado</label><input name="estado" id="estado" placeholder="UF" maxlength="2"></div>
          </div>
          <div class="field"><label>Endereço *</label><input name="endereco" id="endereco" required placeholder="Rua, Avenida..."></div>
          <div class="grid-2">
            <div class="field"><label>Número *</label><input name="numero" id="numero" required placeholder="Nº"></div>
            <div class="field"><label>Complemento</label><input name="complemento" id="complemento" placeholder="Apto, sala..."></div>
          </div>
          <div class="grid-2">
            <div class="field"><label>Bairro</label><input name="bairro" id="bairro" placeholder="Bairro"></div>
            <div class="field"><label>Cidade *</label><input name="cidade" id="cidade" required placeholder="Cidade"></div>
          </div>

          <hr class="divider">
          <div class="msg-info">Você está entrando no Círculo como <strong>Membro</strong>. Funções adicionais (Embaixador, Especificador etc.) podem ser solicitadas depois em "Minhas Funções", ou concedidas pela ALMARE.</div>

          <hr class="divider">
          <h3 style="font-size:18px;margin-bottom:8px;">Criar senha</h3>
          <div class="grid-2">
            <div class="field"><label>Senha *</label><input type="password" name="senha" required minlength="8" placeholder="Mínimo 8 caracteres"></div>
            <div class="field"><label>Confirme a senha *</label><input type="password" name="senha2" required placeholder="Repita a senha"></div>
          </div>
          <button type="submit" class="btn btn-primary btn-full" style="margin-top:8px;">Entrar no Círculo</button>
        </div>
      </form>
    </div>
    <script>
      function formatarDoc(el){
        const n=el.value.replace(/\\D/g,'');
        document.getElementById('ie-label').textContent=n.length>11?'Inscrição Estadual':'RG';
        document.getElementById('ie').placeholder=n.length>11?'IE (opcional)':'RG (opcional)';
      }
      async function buscarNoBling(val){
        const doc=val.replace(/\\D/g,'');
        if(doc.length<11)return;
        const status=document.getElementById('status-busca');
        const aviso=document.getElementById('aviso-bling');
        const campos=document.getElementById('campos-restantes');
        status.innerHTML='<span class="spinner"></span>Buscando...';
        try{
          const r=await fetch('/api/buscar-contato?doc='+encodeURIComponent(doc));
          const d=await r.json();
          if(d.encontrado){
            document.getElementById('bling_id').value=d.bling_id;
            preencherCampo('nome',d.nome);preencherCampo('email',d.email);
            preencherCampo('telefone',d.telefone);preencherCampo('celular',d.celular);
            preencherCampo('ie',d.ie);preencherCampo('cep',d.cep);
            preencherCampo('endereco',d.endereco);preencherCampo('numero',d.numero);
            preencherCampo('complemento',d.complemento);preencherCampo('bairro',d.bairro);
            preencherCampo('cidade',d.cidade);preencherCampo('estado',d.estado);
            aviso.innerHTML='<div class="msg-info">✓ Cadastro encontrado — dados preenchidos. Confira e corrija se necessário.</div>';
            aviso.style.display='block';status.textContent='✓ Encontrado';
          }else{
            document.getElementById('bling_id').value='';
            aviso.innerHTML='<div class="msg-ok">Cadastro novo — preencha seus dados abaixo.</div>';
            aviso.style.display='block';status.textContent='Não encontrado';
          }
          campos.style.display='block';
        }catch(e){status.textContent='';campos.style.display='block';}
      }
      function preencherCampo(id,val){const el=document.getElementById(id);if(el)el.value=val||'';}
      async function buscarCep(v){
        const cep=v.replace(/\\D/g,'');
        if(cep.length!==8)return;
        try{
          const r=await fetch('https://viacep.com.br/ws/'+cep+'/json/');
          const d=await r.json();
          if(d.erro)return;
          preencherCampo('endereco',d.logradouro);preencherCampo('bairro',d.bairro);
          preencherCampo('cidade',d.localidade);preencherCampo('estado',d.uf);
          document.getElementById('numero').focus();
        }catch{}
      }
    </script>
  `));
});

app.post('/cadastro-passo2', async (req,res) => {
  const apelido = nomeConvidado(req.body.apelido) || null; // nome do dia a dia; o completo fica pra nota e pedido
  const {nome,documento,ie,email,telefone,celular,cep,endereco,numero,complemento,bairro,cidade,estado,convite_id,bling_id,senha,senha2} = req.body;

  if (senha !== senha2) return res.redirect(`/cadastro-passo2?convite=${convite_id||''}&erro=As+senhas+não+coincidem`);

  // Verifica email duplicado
  try {
    const existe = await pool.query('SELECT id FROM circulo_membros WHERE email=$1',[email]);
    if (existe.rows.length) return res.redirect(`/cadastro-passo2?convite=${convite_id||''}&erro=Este+e-mail+já+está+cadastrado`);
  } catch {}

  try {
    // Cria membro (o contato no Bling é garantido logo depois, já com o vínculo gravado no membro)
    const hash = await bcrypt.hash(senha, 12);
    const total = await pool.query('SELECT COUNT(*) FROM circulo_membros');
    const codigo = `ALM-${String(parseInt(total.rows[0].count)+1).padStart(4,'0')}`;
    const {rows} = await pool.query(
      `INSERT INTO circulo_membros (nome,email,senha_hash,status,aprovado_em,codigo_membro,documento,ie,telefone,celular,cep,endereco,numero,complemento,bairro,cidade,estado,apelido)
       VALUES ($1,$2,$3,'ativo',NOW(),$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [nome, email, hash, codigo, documento||null, ie||null, telefone||null, celular||null, cep||null, endereco||null, numero||null, complemento||null, bairro||null, cidade||null, estado||null, apelido]
    );
    const mid = rows[0].id;

    // Infraestrutura do membro
    await pool.query('INSERT INTO circulo_saldo_credito (membro_id) VALUES ($1)',[mid]);
    await pool.query('INSERT INTO circulo_convites (membro_id,codigo) VALUES ($1,$2)',[mid,crypto.randomBytes(6).toString('hex')]);
    await pool.query('INSERT INTO circulo_links_aquisicao (membro_id,codigo) VALUES ($1,$2)',[mid,crypto.randomBytes(6).toString('hex')]);
    await pool.query(`INSERT INTO circulo_passaporte_eventos (membro_id,tipo,descricao) VALUES ($1,'entrada',$2)`,[mid,`${nome} entrou para o Círculo ALMARE`]);

    // Registra convite e guarda QUEM convidou: se for especificador, as compras deste membro geram comissão pra ele
    const convidou = await conviteDoCadastro(req, convite_id);
    if (convidou) {
      await pool.query('UPDATE circulo_convites SET usos=usos+1 WHERE id=$1',[convidou.id]).catch(e=>console.error('Usos do convite:', e.message));
      await pool.query('UPDATE circulo_membros SET indicado_por=$1 WHERE id=$2',[convidou.membro_id, mid]).catch(e=>console.error('Gravar quem convidou:', e.message));
      res.clearCookie(COOKIE_CONVITE);
    }

    // Cadastro do grupo (Vista Signa): automático, em segundo plano, sem duplicar
    sincronizarMembroEmSegundoPlano(mid);

    // Funil de arquitetos: veio da página /arquitetos (ou de anúncio)? registra o cadastro e guarda a origem
    if (req.cookies && (req.cookies.circulo_intencao_convenio || req.cookies.circulo_origem)) {
      const origem = req.cookies.circulo_origem ? String(req.cookies.circulo_origem).slice(0,120) : null;
      if (origem) await pool.query('UPDATE circulo_membros SET origem=$1 WHERE id=$2', [origem, mid]).catch(()=>{});
      await registrarFunil('cadastro', { visitante: req.cookies.circulo_vid, origem, membroId: mid });
    }

    // Membro entra direto, sem nenhuma função extra — só como Membro. Funções
    // adicionais (Embaixador, Especificador etc.) agora só via "Minhas Funções"
    // (autosserviço, quando aplicável) ou concedidas diretamente pelo admin.

    // Login automático
    const token = gerarToken({id:mid, nome, email});
    res.cookie('circulo_token', token, {httpOnly:true, maxAge:7*24*60*60*1000});
    res.redirect('/portal');
  } catch(e) {
    console.error(e);
    res.redirect(`/cadastro-passo2?convite=${convite_id||''}&erro=Erro+ao+cadastrar:+${encodeURIComponent(e.message)}`);
  }
});

// ════════════════════════════════════════════════════════════════
// LOGIN
// ════════════════════════════════════════════════════════════════
app.get('/login',(req,res)=>res.send(html('Entrar',`
  <div class="container-sm">
    <h2 style="font-size:28px;margin-bottom:32px;">Círculo ALMARE</h2>
    ${req.query.erro?`<div class="msg-erro">${esc(req.query.erro)}</div>`:''}
    ${req.query.ok?`<div class="msg-ok">${esc(req.query.ok)}</div>`:''}
    ${req.query.motivo==='exclusivo'?`<div class="msg-ok" style="border-color:rgba(201,169,110,.4);color:var(--gold);">O simulador é exclusivo de quem faz parte do Círculo. Entre com sua conta ou <a href="/convite/geral" style="color:var(--gold);text-decoration:underline;">faça parte do Círculo</a>.</div>`:''}
    ${req.query.motivo==='arquitetos'?`<div class="msg-ok" style="border-color:rgba(201,169,110,.4);color:var(--gold);">O espaço para arquitetos e designers é para quem faz parte do Círculo. Entre com sua conta ou <a href="/convite/geral" style="color:var(--gold);text-decoration:underline;">faça parte do Círculo</a>.</div>`:''}
    ${String(req.query.voltar||'')==='/carrinho'?`<div class="msg-ok">Entre para fechar seu pedido — seu carrinho continua guardado.</div>`:''}
    <a href="/catalogo" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-bottom:24px;">← Voltar às obras</a>
    <form method="POST" action="/login">
      <input type="hidden" name="voltar" value="${esc(req.query.voltar||'')}">
      <div class="field"><label>E-mail</label><input name="email" type="email" required></div>
      <div class="field"><label>Senha</label><input name="senha" type="password" required></div>
      <button type="submit" class="btn btn-primary btn-full">Entrar</button>
    </form>
    <p style="margin-top:16px;text-align:center;font-size:12px;"><a href="/esqueci-senha">Esqueci minha senha</a></p>
    <p style="margin-top:8px;text-align:center;font-size:12px;color:var(--muted);">Ainda não é membro? <a href="/convite/geral">Quero entrar no Círculo</a></p>
  </div>
`)));

app.get('/esqueci-senha', (req,res)=>{
  res.send(html('Esqueci minha senha',`
    <div class="container-sm">
      <a href="/login" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-bottom:24px;">← Voltar ao login</a>
      <h2 style="font-size:26px;margin-bottom:8px;">Esqueci minha senha</h2>
      <p style="color:var(--muted);margin-bottom:28px;">Informe seu e-mail. Se ele estiver cadastrado, enviaremos um link para redefinir sua senha.</p>
      ${req.query.enviado?'<div class="msg-ok">Se esse e-mail estiver cadastrado, você vai receber um link em instantes. Confira também o spam.</div>':''}
      ${req.query.erro?`<div class="msg-erro">${esc(req.query.erro)}</div>`:''}
      <div class="card">
        <form method="POST" action="/esqueci-senha">
          <div class="field"><label>E-mail</label><input name="email" type="email" required></div>
          <button type="submit" class="btn btn-primary btn-full">Enviar link de recuperação</button>
        </form>
      </div>
    </div>
  `));
});

app.post('/esqueci-senha', async(req,res)=>{
  const { email } = req.body;
  try{
    if(email && email.trim()){
      const r = await pool.query('SELECT id, nome FROM circulo_membros WHERE email=$1',[email.trim()]);
      if(r.rows.length){
        const token = crypto.randomBytes(32).toString('hex');
        const expiraEm = new Date(Date.now() + 60*60*1000); // 1 hora
        await pool.query('INSERT INTO circulo_reset_senha (membro_id, token, expira_em) VALUES ($1,$2,$3)',[r.rows[0].id, token, expiraEm]);
        const link = BASE_URL+'/redefinir-senha/'+token;
        try{
          await enviarEmail(email.trim(), 'Redefinir sua senha — Círculo ALMARE', `
            <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;">
              <h2 style="color:#c9a96e;letter-spacing:.1em;">CÍRCULO ALMARE</h2>
              <p>Olá, ${esc(r.rows[0].nome)}.</p>
              <p>Recebemos um pedido para redefinir sua senha. Clique no botão abaixo — o link vale por 1 hora:</p>
              <p style="margin:28px 0;"><a href="${link}" style="background:#c9a96e;color:#000;padding:14px 28px;text-decoration:none;border-radius:4px;display:inline-block;font-weight:bold;">Redefinir minha senha</a></p>
              <p style="color:#888;font-size:12px;">Se você não pediu isso, pode ignorar este e-mail — sua senha continua a mesma.</p>
            </div>`);
        }catch(e){ console.error('Erro ao enviar e-mail de recuperação:', e.message); }
      }
      // Sempre mostra a mesma mensagem, exista ou não o e-mail — evita revelar quem é cadastrado
    }
    res.redirect('/esqueci-senha?enviado=1');
  }catch(e){
    res.redirect('/esqueci-senha?erro='+encodeURIComponent(e.message));
  }
});

app.get('/redefinir-senha/:token', async(req,res)=>{
  const r = await pool.query('SELECT * FROM circulo_reset_senha WHERE token=$1 AND usado=false AND expira_em > NOW()',[req.params.token]);
  if(!r.rows.length) return res.send(html('Link inválido',`<div class="container-sm"><div class="msg-erro">Este link expirou ou já foi usado.</div><p style="margin-top:16px;"><a href="/esqueci-senha">Solicitar um novo link</a></p></div>`));
  res.send(html('Redefinir senha',`
    <div class="container-sm">
      <h2 style="font-size:26px;margin-bottom:28px;">Defina sua nova senha</h2>
      ${req.query.erro?`<div class="msg-erro">${esc(req.query.erro)}</div>`:''}
      <form method="POST" action="/redefinir-senha/${esc(req.params.token)}">
        <div class="field"><label>Nova senha</label><input type="password" name="senha" required minlength="8" placeholder="Mínimo 8 caracteres"></div>
        <div class="field"><label>Confirme a senha</label><input type="password" name="senha2" required minlength="8"></div>
        <button type="submit" class="btn btn-primary btn-full">Redefinir senha</button>
      </form>
    </div>
  `));
});

app.post('/redefinir-senha/:token', async(req,res)=>{
  const { senha, senha2 } = req.body;
  try{
    const r = await pool.query('SELECT * FROM circulo_reset_senha WHERE token=$1 AND usado=false AND expira_em > NOW()',[req.params.token]);
    if(!r.rows.length) return res.send(html('Link inválido',`<div class="container-sm"><div class="msg-erro">Este link expirou ou já foi usado.</div><p style="margin-top:16px;"><a href="/esqueci-senha">Solicitar um novo link</a></p></div>`));
    if(senha !== senha2) return res.redirect(`/redefinir-senha/${req.params.token}?erro=As+senhas+não+coincidem`);
    if(!senha || senha.length < 8) return res.redirect(`/redefinir-senha/${req.params.token}?erro=A+senha+precisa+ter+pelo+menos+8+caracteres`);

    const hash = await bcrypt.hash(senha, 12);
    await pool.query('UPDATE circulo_membros SET senha_hash=$1 WHERE id=$2',[hash, r.rows[0].membro_id]);
    await pool.query('UPDATE circulo_reset_senha SET usado=true WHERE id=$1',[r.rows[0].id]);
    res.redirect('/login?ok=Senha+redefinida+com+sucesso.+Faça+login.');
  }catch(e){
    res.redirect(`/redefinir-senha/${req.params.token}?erro=${encodeURIComponent(e.message)}`);
  }
});

app.post('/login',async(req,res)=>{
  try{
    const {rows}=await pool.query('SELECT * FROM circulo_membros WHERE email=$1',[req.body.email]);
    if(!rows.length)return res.redirect('/login?erro=E-mail+ou+senha+inválidos');
    const m=rows[0];
    if(m.status!=='ativo')return res.redirect('/login?erro=Conta+não+ativa');
    if(!await bcrypt.compare(req.body.senha,m.senha_hash))return res.redirect('/login?erro=E-mail+ou+senha+inválidos');
    res.cookie('circulo_token',gerarToken({id:m.id,nome:m.nome,email:m.email}),{httpOnly:true,maxAge:7*24*60*60*1000});
    // volta pra onde estava (só caminho interno do próprio site)
    const voltar = String(req.body.voltar||'');
    res.redirect(voltar.startsWith('/') && !voltar.startsWith('//') && !voltar.includes('\\') ? voltar : '/portal');
  }catch{res.redirect('/login?erro=Erro+interno');}
});
app.get('/logout',(req,res)=>{res.clearCookie('circulo_token');res.redirect('/login');});

// ════════════════════════════════════════════════════════════════
// PORTAL
// ════════════════════════════════════════════════════════════════
app.get('/portal',authMembro,async(req,res)=>{
  try{
    const resumo=await pool.query('SELECT * FROM circulo_resumo_membro WHERE id=$1',[req.membro.id]);
    const m=resumo.rows[0]||{};
    const funcoes=await pool.query(`
      SELECT f.nome, f.slug, f.descricao, mf.ativo FROM circulo_membro_funcoes mf
      JOIN circulo_funcoes f ON f.id=mf.funcao_id
      WHERE mf.membro_id=$1`,[req.membro.id]);
    const convite=await pool.query('SELECT codigo FROM circulo_convites WHERE membro_id=$1 LIMIT 1',[req.membro.id]);
    const eventos=await pool.query('SELECT * FROM circulo_passaporte_eventos WHERE membro_id=$1 ORDER BY data_evento DESC LIMIT 10',[req.membro.id]);
    const link=convite.rows.length?`${BASE_URL}/convite/${convite.rows[0].codigo}`:'';
    const data=m.membro_desde?new Date(m.membro_desde).toLocaleDateString('pt-BR',{month:'long',year:'numeric'}):'';

    const funcoesAtivas = funcoes.rows.filter(f=>f.ativo);
    const funcoesCards = funcoesAtivas.map(f=>`
      <div style="background:linear-gradient(135deg,rgba(212,175,55,.12),rgba(212,175,55,.03));border:1px solid var(--gold);border-radius:6px;padding:14px 18px;">
        <div style="font-family:'Cormorant Garamond',serif;font-size:18px;color:var(--gold);margin-bottom:3px;">${f.nome}</div>
        ${f.descricao ? `<div style="font-size:12px;color:var(--muted);">${f.descricao}</div>` : ''}
      </div>`).join('');
    // Membro sempre aparece

    const evHtml=eventos.rows.map(e=>`<div style="padding:12px 0;border-bottom:1px solid var(--border);font-size:13px;"><span>${e.descricao}</span><span style="float:right;font-size:11px;color:var(--muted)">${new Date(e.data_evento).toLocaleDateString('pt-BR')}</span></div>`).join('');
    const temFuncaoExtra = funcoes.rows.some(f=>f.ativo && ['embaixador','especificador','artista','colaborador'].includes(f.slug));

    res.send(html('Portal',`
      ${navBar('passaporte', temFuncaoExtra, funcoes.rows.some(f=>f.ativo && f.slug==='especificador'))}
      <div class="card" style="margin-bottom:24px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:16px;">
          <div>
            <h2 style="font-size:26px;margin-bottom:4px;">${m.nome||req.membro.nome}</h2>
            <div style="font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);margin-bottom:12px;">Membro desde ${data} · ${m.codigo_membro||''}</div>
          </div>
        </div>
      </div>
      <div style="margin-bottom:24px;">
        <div style="font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);margin-bottom:12px;">Suas funções no Círculo</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;">
          ${funcoesCards || '<div style="padding:14px 18px;border:1px solid var(--border);border-radius:6px;color:var(--muted);font-size:13px;">Nenhuma função ativa ainda.</div>'}
        </div>
        <a href="/minhas-funcoes" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--gold);display:inline-block;margin-top:12px;">+ Gerenciar funções</a>
      </div>
      </div>
      <div class="grid-3" style="margin-bottom:24px;">
        <div class="stat-box"><div class="num">${m.obras_que_encontraram_lar||0}</div><div class="lbl">Obras que encontraram lar</div></div>
        <div class="stat-box"><div class="num">${m.total_indicacoes||0}</div><div class="lbl">Pessoas indicadas</div></div>
        <div class="stat-box"><div class="num">${m.sugestoes_incorporadas||0}</div><div class="lbl">Sugestões incorporadas</div></div>
      </div>
      <div class="card"><h3 style="font-size:18px;margin-bottom:20px;color:var(--gold);">Sua história no Círculo</h3>${evHtml||'<p style="color:var(--muted);font-size:13px;">Nada registrado ainda.</p>'}</div>
      ${link?`<div style="margin-top:20px;padding:14px;border:1px solid var(--border);border-radius:4px;"><div style="font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);margin-bottom:8px;">Seu link de convite</div><div style="font-size:12px;word-break:break-all;">${link}</div></div>`:''}
    `,true));
  }catch(e){res.send(html('Erro',`<div class="msg-erro">${e.message}</div>`,true));}
});

// ─── MINHAS FUNÇÕES — ativar/desativar ───────────────────────────────────────
// ─── MEUS DADOS — membro edita email, telefone e endereço (nunca nome/CPF) ────
// ─── PORTFÓLIO — obras que o membro possui de verdade (registradas em seu nome) ──
// Vínculo é pelo e-mail no cadastro do certificado (almare_exemplares.cliente_email),
// não pelo pagamento — cobre doações/fragmentos que não passam pelo checkout.
app.get('/portfolio', authMembro, async(req,res)=>{
  const fRows = await pool.query(`SELECT f.slug FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id WHERE mf.membro_id=$1 AND mf.ativo=true`,[req.membro.id]);
  const slugs = fRows.rows.map(r=>r.slug);
  const temImpacto = slugs.some(s=>['embaixador','especificador','artista','colaborador'].includes(s));
  const ehEspec = slugs.includes('especificador');

  const r = await pool.query(`
    SELECT e.id as exemplar_id, e.numero, e.tamanho, e.tecnica_impressao, e.data_venda, e.arca_codigo,
           o.id as obra_id, o.codigo, o.nome, o.colecao, o.imagem_preview, o.tiragem_total, o.essencia,
           reg.codigo_arca, reg.token_verificacao, reg.ano
    FROM almare_exemplares e
    JOIN almare_obras o ON o.id = e.obra_id
    JOIN arca_registros reg ON reg.exemplar_id = e.id
    WHERE LOWER(e.cliente_email) = LOWER($1) AND e.status = 'vendido'
    ORDER BY e.data_venda DESC NULLS LAST, e.created_at DESC`, [req.membro.email]);

  const pecas = r.rows.map(p=>{
    const totalTiragem = p.tiragem_total || null;
    const peca = totalTiragem ? `Peça ${p.numero} de ${totalTiragem}` : (p.numero ? `Exemplar nº ${p.numero}` : '');
    const codigoArca = p.codigo_arca || p.arca_codigo || null;
    const qrUrl = p.token_verificacao
      ? `https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent('https://almare-production.up.railway.app/arca/verificar/'+p.token_verificacao)}`
      : null;
    const dataAquisicao = p.data_venda ? new Date(p.data_venda).toLocaleDateString('pt-BR') : null;
    // Peça 001 é mantida em sigilo — nunca mostra a foto no portfólio, só ela.
    const sigilo = (p.codigo === 'ALM-001');

    return `
      <div class="card" style="margin-bottom:24px;overflow:hidden;padding:0;">
        <div style="background:#0d0d0d;text-align:center;${sigilo?'padding:60px 24px;':''}">
          ${sigilo
            ? `<div style="color:var(--muted);font-size:11px;letter-spacing:.15em;text-transform:uppercase;">Imagem mantida em sigilo</div>`
            : (p.imagem_preview?`<img src="${esc(p.imagem_preview)}" style="max-width:100%;max-height:420px;display:inline-block;">`:'')
          }
        </div>
        <div style="padding:24px;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;margin-bottom:8px;flex-wrap:wrap;">
            <div>
              <div style="font-size:10px;letter-spacing:.25em;text-transform:uppercase;color:var(--muted);margin-bottom:4px;">${esc(p.colecao||'')}</div>
              <h3 style="font-family:'Cormorant Garamond',serif;font-size:26px;">${esc(p.nome)}</h3>
            </div>
            ${peca?`<span class="badge badge-gold">${esc(peca)}</span>`:''}
          </div>
          ${p.essencia?`<p style="font-style:italic;color:var(--gold-light);font-size:14px;margin:12px 0;">${esc(p.essencia)}</p>`:''}
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px 24px;font-size:13px;margin-top:16px;padding-top:16px;border-top:1px solid var(--border);">
            ${p.tamanho?`<div><span style="color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.1em;">Tamanho</span><br>${esc(p.tamanho)}</div>`:''}
            ${p.tecnica_impressao?`<div><span style="color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.1em;">Técnica</span><br>${esc(p.tecnica_impressao)}</div>`:''}
            ${codigoArca?`<div><span style="color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.1em;">Código ARCA</span><br>${esc(codigoArca)}</div>`:''}
            ${dataAquisicao?`<div><span style="color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.1em;">Desde</span><br>${esc(dataAquisicao)}</div>`:''}
          </div>
          ${qrUrl?`
            <div style="display:flex;align-items:center;gap:14px;margin-top:20px;padding-top:20px;border-top:1px solid var(--border);">
              <img src="${qrUrl}" style="width:72px;height:72px;border-radius:4px;background:#fff;padding:4px;">
              <div style="font-size:12px;color:var(--muted);">Escaneie para verificar a autenticidade desta obra no registro ARCA.</div>
            </div>`:''}
        </div>
      </div>`;
  }).join('');

  res.send(html('Meu Portfólio',`
    ${navBar('portfolio', temImpacto, ehEspec)}
    <h2 style="font-size:28px;margin-bottom:8px;">Meu Portfólio</h2>
    <p style="color:var(--muted);margin-bottom:32px;">As obras registradas em seu nome — sua coleção pessoal ALMARE.</p>
    ${pecas || '<div class="card" style="text-align:center;padding:48px 24px;"><p style="color:var(--muted);">Você ainda não tem nenhuma obra registrada em seu nome.</p></div>'}
  `,true));
});

// ─── COMPLETAR CADASTRO — obrigatório para quem se cadastrou antes de CPF/endereço
// existirem no formulário. Bloqueia o resto do sistema até preencher. ────────────
app.get('/completar-cadastro', authMembro, async(req,res)=>{
  const r = await pool.query('SELECT * FROM circulo_membros WHERE id=$1',[req.membro.id]);
  const m = r.rows[0];
  res.send(html('Complete seu cadastro',`
    <div class="msg-info" style="margin-bottom:24px;">Seu cadastro está incompleto. Preencha os dados abaixo para continuar usando o Círculo ALMARE — são necessários para emissão de certificado e nota fiscal.</div>
    ${req.query.erro?`<div class="msg-erro">${esc(req.query.erro)}</div>`:''}
    <div class="card">
      <div class="field"><label>Nome</label><input value="${esc(m.nome)}" disabled style="opacity:.5"></div>
      <form method="POST" action="/completar-cadastro">
        <div class="field"><label>CPF / CNPJ *</label><input name="documento" required value="${esc(m.documento||'')}" placeholder="CPF ou CNPJ"></div>
        <div class="grid-2">
          <div class="field"><label>Telefone</label><input name="telefone" value="${esc(m.telefone||'')}"></div>
          <div class="field"><label>Celular / WhatsApp *</label><input name="celular" required value="${esc(m.celular||'')}"></div>
        </div>
        <hr class="divider">
        <h3 style="font-size:18px;margin-bottom:20px;">Endereço</h3>
        <div class="grid-2">
          <div class="field"><label>CEP *</label><input name="cep" id="cep" required value="${esc(m.cep||'')}" oninput="buscarCepCompletar(this.value)"></div>
          <div class="field"><label>Estado</label><input name="estado" id="estado" maxlength="2" value="${esc(m.estado||'')}"></div>
        </div>
        <div class="field"><label>Endereço</label><input name="endereco" id="endereco" value="${esc(m.endereco||'')}"></div>
        <div class="grid-2">
          <div class="field"><label>Número *</label><input name="numero" id="numero" required value="${esc(m.numero||'')}"></div>
          <div class="field"><label>Complemento</label><input name="complemento" id="complemento" value="${esc(m.complemento||'')}"></div>
        </div>
        <div class="grid-2">
          <div class="field"><label>Bairro</label><input name="bairro" id="bairro" value="${esc(m.bairro||'')}"></div>
          <div class="field"><label>Cidade</label><input name="cidade" id="cidade" value="${esc(m.cidade||'')}"></div>
        </div>
        <button type="submit" class="btn btn-primary btn-full" style="margin-top:8px;">Salvar e continuar</button>
      </form>
    </div>
    <script>
      async function buscarCepCompletar(v){
        const cep=v.replace(/\\D/g,'');
        if(cep.length!==8)return;
        try{
          const r=await fetch('https://viacep.com.br/ws/'+cep+'/json/');
          const d=await r.json();
          if(d.erro)return;
          document.getElementById('endereco').value=d.logradouro||'';
          document.getElementById('bairro').value=d.bairro||'';
          document.getElementById('cidade').value=d.localidade||'';
          document.getElementById('estado').value=d.uf||'';
        }catch{}
      }
    </script>
  `));
});

app.post('/completar-cadastro', authMembro, async(req,res)=>{
  const { documento, telefone, celular, cep, endereco, numero, complemento, bairro, cidade, estado } = req.body;
  try{
    if(!documento || !documento.trim()) return res.redirect('/completar-cadastro?erro=CPF/CNPJ+é+obrigatório');
    if(!cep || !numero) return res.redirect('/completar-cadastro?erro=CEP+e+número+são+obrigatórios');
    await pool.query(
      `UPDATE circulo_membros SET documento=$1,telefone=$2,celular=$3,cep=$4,endereco=$5,numero=$6,complemento=$7,bairro=$8,cidade=$9,estado=$10 WHERE id=$11`,
      [documento.trim(), telefone||null, celular||null, cep, endereco||null, numero, complemento||null, bairro||null, cidade||null, estado||null, req.membro.id]
    );
    // Cadastro do grupo (Vista Signa): automático, em segundo plano, sem duplicar
    sincronizarMembroEmSegundoPlano(req.membro.id);
    res.redirect('/portal');
  }catch(e){
    res.redirect('/completar-cadastro?erro='+encodeURIComponent(e.message));
  }
});

app.get('/meus-dados', authMembro, async(req,res)=>{
  const r = await pool.query('SELECT * FROM circulo_membros WHERE id=$1',[req.membro.id]);
  const m = r.rows[0];
  res.send(html('Meus dados',`
    ${navBar('meusdados', await temFuncaoComImpacto(req.membro.id), await ehEspecificador(req.membro.id))}
    <h2 style="font-size:28px;margin-bottom:8px;">Meus dados</h2>
    <p style="color:var(--muted);margin-bottom:28px;">Você pode atualizar seu contato e endereço a qualquer momento. Nome e CPF/CNPJ não podem ser alterados por aqui — se precisar corrigi-los, fale com a ALMARE.</p>
    ${req.query.ok?'<div class="msg-ok">Dados atualizados com sucesso.</div>':''}
    ${req.query.erro?`<div class="msg-erro">${esc(req.query.erro)}</div>`:''}
    <div class="card">
      <div class="field"><label>Nome</label><input value="${esc(m.nome)}" disabled style="opacity:.5"></div>
      <div class="field"><label>CPF / CNPJ</label><input value="${esc(m.documento||'—')}" disabled style="opacity:.5"></div>
      <hr class="divider">
      <form method="POST" action="/meus-dados">
        <div class="field"><label>Como gosta de ser chamado</label><input name="apelido" maxlength="40" value="${esc(m.apelido||'')}" placeholder="O nome do dia a dia. Ex.: Júnior"></div>
        <div class="field"><label>E-mail *</label><input type="email" name="email" required value="${esc(m.email)}"></div>
        <div class="grid-2">
          <div class="field"><label>Telefone</label><input name="telefone" value="${esc(m.telefone||'')}" placeholder="(00) 0000-0000"></div>
          <div class="field"><label>Celular / WhatsApp</label><input name="celular" value="${esc(m.celular||'')}" placeholder="(00) 00000-0000"></div>
        </div>
        <hr class="divider">
        <h3 style="font-size:18px;margin-bottom:20px;">Endereço</h3>
        <div class="grid-2">
          <div class="field"><label>CEP</label><input name="cep" id="cep" value="${esc(m.cep||'')}" oninput="buscarCepDados(this.value)"></div>
          <div class="field"><label>Estado</label><input name="estado" id="estado" maxlength="2" value="${esc(m.estado||'')}"></div>
        </div>
        <div class="field"><label>Endereço</label><input name="endereco" id="endereco" value="${esc(m.endereco||'')}"></div>
        <div class="grid-2">
          <div class="field"><label>Número</label><input name="numero" id="numero" value="${esc(m.numero||'')}"></div>
          <div class="field"><label>Complemento</label><input name="complemento" id="complemento" value="${esc(m.complemento||'')}"></div>
        </div>
        <div class="grid-2">
          <div class="field"><label>Bairro</label><input name="bairro" id="bairro" value="${esc(m.bairro||'')}"></div>
          <div class="field"><label>Cidade</label><input name="cidade" id="cidade" value="${esc(m.cidade||'')}"></div>
        </div>
        <button type="submit" class="btn btn-primary btn-full" style="margin-top:8px;">Salvar alterações</button>
      </form>
    </div>
    <script>
      async function buscarCepDados(v){
        const cep=v.replace(/\\D/g,'');
        if(cep.length!==8)return;
        try{
          const r=await fetch('https://viacep.com.br/ws/'+cep+'/json/');
          const d=await r.json();
          if(d.erro)return;
          document.getElementById('endereco').value=d.logradouro||'';
          document.getElementById('bairro').value=d.bairro||'';
          document.getElementById('cidade').value=d.localidade||'';
          document.getElementById('estado').value=d.uf||'';
        }catch{}
      }
    </script>
  `,true));
});

app.post('/meus-dados', authMembro, async(req,res)=>{
  const { email, telefone, celular, cep, endereco, numero, complemento, bairro, cidade, estado } = req.body;
  try{
    if(!email || !email.trim()) return res.redirect('/meus-dados?erro=E-mail+é+obrigatório');
    const dup = await pool.query('SELECT id FROM circulo_membros WHERE email=$1 AND id<>$2',[email.trim(), req.membro.id]);
    if(dup.rows.length) return res.redirect('/meus-dados?erro=Este+e-mail+já+está+em+uso+por+outra+conta');

    await pool.query(
      `UPDATE circulo_membros SET email=$1,telefone=$2,celular=$3,cep=$4,endereco=$5,numero=$6,complemento=$7,bairro=$8,cidade=$9,estado=$10 WHERE id=$11`,
      [email.trim(), telefone||null, celular||null, cep||null, endereco||null, numero||null, complemento||null, bairro||null, cidade||null, estado||null, req.membro.id]
    );

    if(req.body.apelido !== undefined) await pool.query('UPDATE circulo_membros SET apelido=$1 WHERE id=$2',[nomeConvidado(req.body.apelido)||null, req.membro.id]);

    // Cadastro do grupo (Vista Signa): completa o mesmo cadastro, em segundo plano
    sincronizarMembroEmSegundoPlano(req.membro.id);

    // Se o e-mail mudou, renova o token com o e-mail novo
    const token = gerarToken({id:req.membro.id, nome:req.membro.nome, email: email.trim()});
    res.cookie('circulo_token', token, {httpOnly:true, maxAge:7*24*60*60*1000});
    res.redirect('/meus-dados?ok=1');
  }catch(e){
    res.redirect('/meus-dados?erro='+encodeURIComponent(e.message));
  }
});

app.get('/minhas-funcoes',authMembro,async(req,res)=>{
  const funcoes=await pool.query(`
    SELECT f.nome,f.slug,f.descricao,mf.ativo,mf.status,mf.detalhe,mf.id as mf_id FROM circulo_membro_funcoes mf
    JOIN circulo_funcoes f ON f.id=mf.funcao_id WHERE mf.membro_id=$1 AND mf.status IN ('ativa','pendente','recusada')`,[req.membro.id]);

  const itens=funcoes.rows.map(f=>`
    <div style="display:flex;justify-content:space-between;align-items:center;padding:16px 0;border-bottom:1px solid var(--border);">
      <div style="display:flex;align-items:center;gap:12px;">
        <div style="width:10px;height:10px;border-radius:50%;background:${f.status==='ativa'?'#2ecc71':f.status==='pendente'?'#f0a500':'#777'};flex-shrink:0;"></div>
        <div>
          <div style="font-family:'Cormorant Garamond',serif;font-size:17px;margin-bottom:3px;">${f.nome}${f.detalhe && TIPOS_CONVENIO[f.detalhe] ? ' · ' + TIPOS_CONVENIO[f.detalhe] : ''}</div>
          <div style="font-size:12px;color:var(--muted);">${f.status==='pendente' ? 'Solicitação em análise.' : f.status==='recusada' ? 'Solicitação não aprovada. Você pode solicitar novamente quando quiser.' : f.descricao}</div>
        </div>
      </div>
      <div style="flex-shrink:0;margin-left:16px;">
        ${f.status==='ativa' ? `<form method="POST" action="/minhas-funcoes/${f.slug}/desativar"><button class="btn btn-outline" style="padding:6px 14px;font-size:10px;">Desativar</button></form>` : f.status==='recusada' && f.slug==='especificador' ? `<a href="/arquitetos" class="btn btn-outline" style="padding:6px 14px;font-size:10px;">Solicitar de novo</a>` : ''}
      </div>
    </div>`).join('');

  res.send(html('Minhas funções',`
    ${navBar('funcoes', funcoes.rows.some(f=>f.ativo && ['embaixador','especificador','artista','colaborador'].includes(f.slug)), funcoes.rows.some(f=>f.ativo && f.slug==='especificador'))}
    <a href="/portal" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-bottom:24px;">← Voltar ao portal</a>
    <h2 style="font-size:28px;margin-bottom:8px;">Suas funções</h2>
    <p style="color:var(--muted);margin-bottom:32px;">Funções ativas podem ser desativadas a qualquer momento. Funções aguardando estão pendentes de aprovação.</p>
    <div class="card">
      <div style="padding:16px 0;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;">
        <div><div style="font-family:'Cormorant Garamond',serif;font-size:17px;margin-bottom:3px;">Membro</div><div style="font-size:12px;color:var(--muted);">Acesso ao Círculo. Permanente.</div></div>
        <span class="badge badge-gold">Ativo</span>
      </div>
      ${itens||'<p style="color:var(--muted);padding:16px 0;">Nenhuma função adicional solicitada.</p>'}
    </div>
  `,true));
});

// ════════════════════════════════════════════════════════════════
// ESPAÇO PARA ARQUITETOS E DESIGNERS DE INTERIORES (só para quem é do Círculo)
// Apresenta o kit de especificação; a bonificação aparece de forma discreta. O pedido de convênio vira um
// pedido da função Especificador na fila do admin — uma vez por pedido.
// ════════════════════════════════════════════════════════════════
app.get('/arquitetos', membroOpcional, async (req, res) => {
  // Funil: identifica o visitante, guarda a origem do anúncio (utm) e registra a visita
  const visitante = idVisitante(req, res);
  const origemUrl = origemDaUrl(req.query);
  if (origemUrl) res.cookie('circulo_origem', origemUrl, { httpOnly: true, sameSite: 'lax', maxAge: 30*24*60*60*1000 });
  const origem = origemUrl || (req.cookies && req.cookies.circulo_origem) || null;
  await registrarFunil('visita', { visitante, origem, membroId: req.membro && req.membro.id });

  let estado = null, tipo = '';
  if (req.membro) {
    await processarIntencaoConvenio(req, res, req.membro.id).catch(() => {});
    const reg = (await pool.query(`SELECT mf.status, mf.detalhe FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id
      WHERE mf.membro_id=$1 AND f.slug='especificador'`, [req.membro.id])).rows[0];
    estado = reg ? reg.status : null;
    tipo = reg && TIPOS_CONVENIO[reg.detalhe] ? TIPOS_CONVENIO[reg.detalhe] : '';
  }
  const botoes = `
      <form method="POST" action="/arquitetos/solicitar" style="display:flex;gap:12px;flex-wrap:wrap;margin-top:18px;">
        <button name="tipo" value="arquiteto" class="btn btn-outline">Sou arquiteto(a) — quero ser conveniado(a)</button>
        <button name="tipo" value="designer_interiores" class="btn btn-outline">Sou designer de interiores — quero ser conveniado(a)</button>
      </form>
      <p style="font-size:12px;color:var(--muted);margin-top:12px;">Cada solicitação é analisada pessoalmente.${req.membro ? '' : ' Você cria seu acesso ao Círculo em poucos minutos e o pedido segue automaticamente. Já faz parte? <a href="/login?voltar=%2Farquitetos" style="color:var(--gold);">Entrar</a>.'}</p>`;
  const situacao =
    estado === 'ativa' ? `<div class="card" style="border-color:rgba(46,204,113,.4);">
        <div style="font-family:'Cormorant Garamond',serif;font-size:22px;margin-bottom:6px;">Você é ${tipo ? tipo.toLowerCase() : 'especificador(a)'} conveniado(a)</div>
        <p style="color:#ccc;font-size:13px;margin-bottom:16px;">Seu kit de especificação está liberado.</p>
        <div style="display:flex;gap:12px;flex-wrap:wrap;"><a href="/modelos-3d" class="btn btn-primary">Modelos 3D</a><a href="/simulador" class="btn btn-outline">Simulador de ambiente</a><a href="/catalogo" class="btn btn-outline">Obras</a></div>
      </div>`
    : estado === 'pendente' ? `<div class="card" style="border-color:rgba(240,165,0,.4);">
        <div style="font-family:'Cormorant Garamond',serif;font-size:22px;margin-bottom:6px;">Solicitação em análise</div>
        <p style="color:#ccc;font-size:13px;">Recebemos seu pedido${tipo ? ' como ' + tipo.toLowerCase() : ''}. Assim que for analisado, o kit aparece liberado aqui e em "Minhas funções".</p>
      </div>`
    : `<div class="card" id="convenio">
        <div style="font-family:'Cormorant Garamond',serif;font-size:22px;margin-bottom:6px;">Solicitar convênio</div>
        ${estado === 'recusada' ? `<p style="color:#ccc;font-size:13px;">Sua solicitação anterior não foi aprovada. Se quiser, você pode solicitar novamente.</p>` : `<p style="color:#ccc;font-size:13px;">Para arquitetos e designers de interiores que querem especificar ALMARE em seus projetos.</p>`}
        ${botoes}
      </div>`;
  const recurso = (titulo, texto) => `<div class="card" style="flex:1;min-width:220px;"><div style="font-family:'Cormorant Garamond',serif;font-size:19px;margin-bottom:6px;">${titulo}</div><p style="color:var(--muted);font-size:13px;line-height:1.7;">${texto}</p></div>`;
  const nav = req.membro ? navBar('arquitetos', await temFuncaoComImpacto(req.membro.id), await ehEspecificador(req.membro.id)) : navVisitante('arquitetos', req);
  res.send(html('Para arquitetos e designers', `
    ${nav}
    <h2 style="font-size:30px;margin-bottom:10px;">Espaço para arquitetos e designers de interiores</h2>
    <p style="color:#ccc;max-width:720px;line-height:1.8;margin-bottom:20px;">A ALMARE foi pensada para entrar no projeto desde o início — não como o quadro escolhido no fim, mas como parte da especificação.</p>
    ${estado === 'ativa' || estado === 'pendente' ? '' : '<a href="#convenio" class="btn btn-primary" style="margin-bottom:28px;display:inline-block;">Solicitar convênio</a>'}
    <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:28px;">
      ${recurso('Modelos 3D de cada obra', 'Arquivos para SketchUp, OBJ e DXF no tamanho e na moldura reais, prontos para importar no seu projeto.')}
      ${recurso('Simulador de ambiente', 'Envie a foto do espaço e veja as obras que dialogam com ele, em escala.')}
      ${recurso('Especificação pronta', 'Ficha técnica, dimensões e opções de moldura para o memorial descritivo.')}
      ${recurso('Parceria com o seu trabalho', 'Quando uma obra especificada por você encontra lar, você também participa do valor que ajudou a criar. Os detalhes são apresentados após a aprovação.')}
    </div>
    ${situacao}
  `, !!req.membro));
});

app.post('/arquitetos/solicitar', membroOpcional, async (req, res) => {
  const tipo = TIPOS_CONVENIO[req.body.tipo] ? req.body.tipo : null;
  if (!tipo) return res.redirect('/arquitetos');
  const visitante = idVisitante(req, res);
  const origem = (req.cookies && req.cookies.circulo_origem) || null;
  await registrarFunil('clique', { visitante, origem, membroId: req.membro && req.membro.id });
  if (!req.membro) {
    // ainda não é do Círculo: guarda a intenção e manda pro cadastro; o pedido sai sozinho ao voltar logado
    res.cookie('circulo_intencao_convenio', tipo, { httpOnly: true, sameSite: 'lax', maxAge: 30*24*60*60*1000 });
    return res.redirect('/convite/geral');
  }
  if (await criarPedidoConvenio(req.membro.id, tipo)) {
    const m = (await pool.query('SELECT origem FROM circulo_membros WHERE id=$1', [req.membro.id])).rows[0];
    await registrarFunil('pedido', { visitante, origem: (m && m.origem) || origem, membroId: req.membro.id });
  }
  res.redirect('/arquitetos');
});

app.post('/minhas-funcoes/:slug/desativar',authMembro,async(req,res)=>{
  await pool.query(`UPDATE circulo_membro_funcoes SET ativo=false, status='encerrada', decidido_em=NOW() WHERE membro_id=$1 AND funcao_id=(SELECT id FROM circulo_funcoes WHERE slug=$2) AND status='ativa'`,[req.membro.id,req.params.slug]);
  res.redirect('/minhas-funcoes');
});

// ════════════════════════════════════════════════════════════════
// SIMULADOR DE AMBIENTE — IA sugere obra para o espaço do cliente
// ════════════════════════════════════════════════════════════════

// Extrai medidas em cm de qualquer formato (array PG ou texto livre)
function extrairTamanhos(raw){
  if(!raw) return [];
  const txt = String(raw);
  const matches = txt.match(/(\d+)\s*[x×]\s*(\d+)/gi) || [];
  return matches.map(m=>{
    const p = m.match(/(\d+)\s*[x×]\s*(\d+)/i);
    return { largura: parseInt(p[1]), altura: parseInt(p[2]), label: `${p[1]}×${p[2]}cm` };
  });
}

// Tabela oficial de tamanhos por proporção — fonte de verdade fixa, porque o campo de texto
// preenchido no cadastro (tamanhos_recomendados) é inconsistente e não reflete o catálogo real
// de tamanhos que a ALMARE efetivamente produz para cada proporção de obra.
// A tabela vem do banco (almare_tamanhos), que e a FONTE UNICA desde 04/12/2026.
// Antes ela estava escrita a mao aqui e divergia do painel, do prompt da IA e da
// propria tabela do banco: o simulador vendia 120x120 e 265x150 que nenhuma
// outra parte do sistema conhecia. Agora mudar preco ou tamanho e no painel.
//
// Cada medida cadastrada gera as duas orientacoes (90x60 e 60x90); o filtro de
// orientacao da obra escolhe qual aparece. Medida quadrada entra uma vez so.
let TABELA_TAMANHOS_POR_FORMATO = {};
let tamanhosCarregadosEm = 0;
const TAMANHOS_TTL_MS = 5 * 60 * 1000;

async function carregarTamanhos(){
  const r = await pool.query(`
    SELECT formato, largura_cm, altura_cm, preco_num
    FROM almare_tamanhos
    WHERE ativo AND largura_cm IS NOT NULL AND altura_cm IS NOT NULL AND preco_num IS NOT NULL
    ORDER BY formato, largura_cm, altura_cm
  `);
  const tabela = {};
  for(const t of r.rows){
    const L = Number(t.largura_cm), A = Number(t.altura_cm), P = Number(t.preco_num);
    const lista = (tabela[t.formato] = tabela[t.formato] || []);
    lista.push({ largura:L, altura:A, preco:P });
    if(L !== A) lista.push({ largura:A, altura:L, preco:P });
  }
  if(Object.keys(tabela).length){
    TABELA_TAMANHOS_POR_FORMATO = tabela;
    tamanhosCarregadosEm = Date.now();
  }
  return TABELA_TAMANHOS_POR_FORMATO;
}

// Mantem a tabela fresca sem ir ao banco a cada consulta de tamanho.
async function garantirTamanhos(){
  if(Date.now() - tamanhosCarregadosEm > TAMANHOS_TTL_MS){
    try { await carregarTamanhos(); }
    catch(e){ console.error('Catalogo de tamanhos: falha ao ler do banco —', e.message); }
  }
  return TABELA_TAMANHOS_POR_FORMATO;
}

// Famílias que uma obra pode usar ALÉM da própria, aceitando recorte da imagem.
// A obra panorâmica (16:9, que sai em 265×150) cabe num 3:2 perdendo cerca de
// 16% da largura — corte pequeno, e em troca ela passa a ter os tamanhos do
// catálogo corrente (225×150, 180×120, 150×100, 90×60...) em vez de um único
// tamanho de R$ 5.390. O contrário nao vale: cortar uma 3:2 para panorâmico
// tira altura do meio da composicao, que e onde a obra costuma viver.
const FAMILIAS_COM_RECORTE = {
  '16:9': ['3:2'],
};

function tamanhosOficiais(formatoRecomendado, raw){
  const bruto = String(formatoRecomendado||'').trim();
  const chave = bruto.replace(/\s+/g,'').replace(/\(adaptar\)/i,'').trim();

  const fmt = (arr, recorte) => arr.map(t => ({
    ...t,
    recorte: !!recorte,
    label: `${t.largura}×${t.altura}cm`,
    precoLabel: `R$ ${t.preco.toLocaleString('pt-BR')}`
  }));

  // Tamanhos nativos da familia primeiro; os que exigem recorte vem depois,
  // marcados, para a tela poder avisar que a imagem sera cortada.
  const daFamilia = familia => {
    const nativos = fmt(TABELA_TAMANHOS_POR_FORMATO[familia] || [], false);
    const extras = (FAMILIAS_COM_RECORTE[familia] || [])
      .flatMap(f => fmt(TABELA_TAMANHOS_POR_FORMATO[f] || [], true));
    return [...nativos, ...extras];
  };

  // Proporcao real de cada familia, medida nas medidas cadastradas — assim,
  // mudar o panoramico no painel muda tambem a conta de qual familia e a mais
  // proxima. Nada de razao escrita a mao em paralelo com o catalogo.
  const familiasDoCatalogo = () => Object.entries(TABELA_TAMANHOS_POR_FORMATO)
    .map(([nome, lista]) => {
      const razoes = lista
        .map(t => Math.max(t.largura, t.altura) / Math.min(t.largura, t.altura))
        .filter(r => isFinite(r) && r > 0);
      if(!razoes.length) return null;
      return [nome, razoes.reduce((a,b)=>a+b,0) / razoes.length];
    })
    .filter(Boolean);

  // Match direto na tabela oficial (1:1, 3:2, 16:9 exatos)
  if(TABELA_TAMANHOS_POR_FORMATO[chave]){
    return daFamilia(chave);
  }
  // 2:3 e 9:16 são as versões verticais de 3:2 e 16:9 (mesma tabela, o filtro de orientação cuida do resto)
  if(chave === '2:3') return daFamilia('3:2');
  if(chave === '9:16') return daFamilia('16:9');

  // Formato "(adaptar)" ou proporção exótica: extrai a razão e escolhe a família mais próxima
  const m = bruto.match(/([\d.]+)\s*:\s*([\d.]+)/);
  if(m){
    let razao = parseFloat(m[1]) / parseFloat(m[2]);
    if(razao < 1) razao = 1/razao; // normaliza vertical pra comparar proporção (1.5, 1.78, etc)
    // famílias produzíveis, com a razão medida no proprio catalogo do banco
    const familias = familiasDoCatalogo();
    if(!familias.length) return [];
    // Distancia MULTIPLICATIVA (log da razao), nao subtracao. Proporcao e razao:
    // por subtracao, 1.25 fica a 0.25 do 1:1 e a 0.25 do 3:2 — empate exato, que
    // o sort desempatava pela ordem da lista e jogava a obra para o quadrado.
    // Era por isso que a ALM-069 (vertical 1.25:1) so oferecia tamanhos quadrados.
    // Em escala de razao, 1.25 esta mais perto de 3:2 (0.182) que de 1:1 (0.223),
    // que e o que o olho ve: a obra e retangular, nao quadrada.
    const distancia = fam => Math.abs(Math.log(razao / fam));
    familias.sort((a,b)=>distancia(a[1])-distancia(b[1]));
    return daFamilia(familias[0][0]);
  }

  // Sem formato reconhecível — assume 3:2 como padrão do catálogo (maioria retangular)
  return daFamilia('3:2');
}

// Analisa a foto do local (onde o quadro vai) + fotos de ambiente com Claude visão.
// Retorna leitura de estilo/paleta E a área da parede (bbox) calibrada por objetos de referência reais.
async function analisarAmbiente(fotoLocalBase64, fotosAmbienteBase64, dados){
  const content = [];

  const mLocal = fotoLocalBase64.match(/^data:(image\/\w+);base64,(.+)$/);
  if(mLocal) content.push({ type:'image', source:{ type:'base64', media_type:mLocal[1], data:mLocal[2] } });

  for(const f of (fotosAmbienteBase64||[])){
    const m = f.match(/^data:(image\/\w+);base64,(.+)$/);
    if(m) content.push({ type:'image', source:{ type:'base64', media_type:m[1], data:m[2] } });
  }

  content.push({ type:'text', text:`Você é um consultor curatorial de arte da ALMARE analisando fotos para sugerir onde e qual obra pendurar.

A PRIMEIRA imagem é a foto exata do local/parede onde o quadro vai ficar — é nela que você deve identificar a área da parede disponível. As imagens seguintes (se houver) são fotos adicionais do ambiente só para entender o estilo geral, não para posicionamento.

O cliente informou que o tipo de ambiente é: ${dados.finalidade || 'não especificado'}. Leve isso em conta na leitura do caráter do espaço — um lavabo, um corredor ou um quarto pedem uma curadoria diferente de uma sala de estar ou uma recepção corporativa, tanto em escala quanto em tom.
${dados.observacao ? `\nO cliente deixou esta observação adicional, que deve pesar na sua análise e recomendação: "${dados.observacao}"` : ''}

IMPORTANTE: o cliente foi instruído a fotografar a parede mostrando seus 4 limites reais — teto, chão, lateral esquerda e lateral direita, sem cortar nenhum. Ou seja, você pode assumir que as bordas da PRIMEIRA foto correspondem aproximadamente aos limites reais da parede informada (${dados.parede_largura}cm de largura × ${dados.parede_altura}cm de altura). Se a foto claramente NÃO seguir essa instrução (por exemplo, mostrando só um pedaço da parede, ou mostrando muito mais do ambiente do que só a parede), sinalize isso em "aviso_precisao".

Na primeira imagem, procure objetos de referência de tamanho real conhecido para calibrar a escala: porta padrão (altura aproximadamente 210cm), interruptor de luz (aproximadamente 110cm do chão), tomada (aproximadamente 30cm do chão), rodapé, altura de sofá (aproximadamente 85cm), pé-direito padrão (aproximadamente 270-300cm). Use o que estiver visível.

O cliente informou que a parede disponível mede ${dados.parede_largura}cm de largura por ${dados.parede_altura}cm de altura. Compare essa informação com o que você vê na imagem usando os objetos de referência. Se a proporção da parede que você identifica na foto for claramente incompatível com a medida informada, sinalize isso em "aviso_precisao".

Retorne SOMENTE um JSON válido, sem texto antes ou depois, com esta estrutura exata:
{
  "paleta_dominante": "descrição curta das cores predominantes do ambiente",
  "temperatura": "quente | fria | neutra",
  "estilo": "minimalista | classico | contemporaneo | industrial | organico",
  "carga_visual": "clean | equilibrado | carregado",
  "recomendacao_composicao": "obra_unica_protagonista | obra_unica_suave | composicao_multipla",
  "cor_parede": "cor da parede onde iria a obra",
  "moldura_recomendada": "preta | carvalho | aco_escovado",
  "justificativa_moldura": "1 frase curta sobre por que essa moldura combina com o ambiente",
  "justificativa_ambiente": "2 frases sobre o caráter visual do ambiente, considerando o tipo de ambiente informado",
  "moveis_identificados": "liste rapidamente os móveis/objetos visíveis na parede ou na frente dela (ex: sofá baixo à esquerda, luminária de chão à direita)",
  "parede_bbox": { "top_pct": 0, "left_pct": 0, "width_pct": 0, "height_pct": 0 },
  "parede_bbox_largura_cm": 0,
  "referencia_usada": "qual objeto real você usou para calibrar a escala",
  "aviso_precisao": "aviso curto se a proporção parecer inconsistente com o que o cliente informou, ou null se estiver coerente"
}

Sobre "recomendacao_composicao" — LEIA COM ATENÇÃO: "composicao_multipla" não significa necessariamente várias obras iguais ou de uma mesma série. A curadoria contemporânea usa com frequência conjuntos de 2 ou 3 obras DIFERENTES entre si — de coleções distintas, com temas e até paletas levemente desencontradas propositalmente — dispostas juntas na mesma parede, criando uma composição eclética e autoral, não um conjunto simétrico e combinando. Considere "composicao_multipla" sempre que a parede for grande o bastante para isso (tipicamente acima de 200cm de largura) e o ambiente pedir personalidade — não reserve essa opção só para paredes enormes ou só para quando as obras "combinam" perfeitamente. Prefira "obra_unica_protagonista" apenas quando o ambiente realmente pedir um único ponto focal forte (ex: hall de entrada, recepção, espaço mais formal) ou quando a parede for pequena demais para uma composição.

Sobre "parede_bbox_largura_cm": este é o campo MAIS IMPORTANTE para a simulação ficar correta. É a largura REAL em centímetros da área de parede que você marcou em "parede_bbox", calculada usando os objetos de referência que você identificou na foto — NÃO copie o número que o cliente informou, calcule você mesmo pela imagem. Se a porta na foto mede visualmente cerca de 1/3 da largura da parede disponível, e porta padrão tem 80-90cm, então a parede tem por volta de 240-270cm — é esse tipo de cálculo que você deve fazer. Seja o mais preciso possível, porque um erro aqui faz o quadro aparecer do tamanho errado na simulação.

Sobre "moldura_recomendada": a ALMARE oferece três opções — preta, carvalho (madeira clara) e aço escovado. Escolha a que melhor combina com a cor da parede, o estilo do ambiente e a paleta da obra que será usada (você pode não saber a obra ainda, então baseie-se só no ambiente: paredes claras/neutras combinam bem com preta ou aço escovado para contraste, ambientes com madeira ou tom quente combinam com carvalho, ambientes industriais combinam com aço escovado ou preta). Este campo é obrigatório, sempre escolha uma das três opções.

Sobre "parede_bbox": são as coordenadas em PORCENTAGEM de 0 a 100 da área de parede vazia e disponível na PRIMEIRA imagem, usada apenas para saber a LARGURA disponível e a posição horizontal. top_pct e left_pct são a posição do canto superior esquerdo dessa área útil, width_pct e height_pct são o tamanho dela, todos relativos ao tamanho total da imagem.

ISSO É CRÍTICO E OBRIGATÓRIO: antes de definir "parede_bbox", primeiro identifique mentalmente TODOS os móveis e objetos visíveis na foto que ocupam a parede ou ficam na frente dela — sofás, poltronas, mesas, aparadores, estantes, plantas, portas, janelas, interruptores, tomadas, luminárias. A área de "parede_bbox" NUNCA pode se sobrepor a nenhum desses elementos, nem parcialmente. Se houver um móvel (como um sofá) na parte de baixo da parede, a área da bbox deve começar ACIMA do topo desse móvel, com uma margem de segurança equivalente a pelo menos 20-25cm reais de folga entre o topo do móvel e o início da bbox (isso é a distância mínima real entre um quadro pendurado e o encosto de um sofá, por exemplo). É um erro grave e inaceitável a bbox incluir qualquer parte de um móvel — verifique isso com atenção antes de responder.

ATENÇÃO ESPECIAL À LARGURA HORIZONTAL — REGRA CRÍTICA E OBRIGATÓRIA: Por padrão, "left_pct" deve ser próximo de 0 e "width_pct" próximo de 100 — ou seja, a bbox cobre QUASE A LARGURA INTEIRA da foto. Você só deve reduzir a largura da bbox nos casos abaixo:

(a) uma PORTA (que vai do chão até a altura de porta) — nesse caso comece a bbox depois da porta;
(b) um móvel que vai literalmente do CHÃO ATÉ O TETO (armário alto fechado, estante que encosta no teto, painel de parede inteiro).

NUNCA reduza a largura da bbox por causa de: estantes de prateleiras abertas/vazadas (mesmo que altas), aparadores, racks de TV, bancadas, cômodas, sofás, mesas, luminárias, ou qualquer móvel que tenha PAREDE VISÍVEL acima dele. Esses móveis têm parede livre em cima e o quadro pode ser pendurado acima deles usando a largura toda. Uma estante de prateleiras abertas (onde se vê a parede preta/colorida atrás das prateleiras) NÃO bloqueia a parede — ela é vazada, a parede continua ali.

EXEMPLO CONCRETO: numa foto com uma porta de madeira à esquerda, parede branca no meio, e uma estante de prateleiras abertas à direita com um aparador baixo embaixo — a bbox deve ir da borda direita da porta até a borda direita da FOTO (cobrindo por cima da estante vazada e do aparador), porque só a porta bloqueia. A largura seria algo como left_pct:12, width_pct:85. É ERRADO parar a bbox antes da estante (algo como width_pct:45) — isso espreme o quadro no meio e está errado.

MAS: móveis que NÃO ocupam toda a altura — estantes de prateleiras vazadas, aparadores baixos, racks de TV, bancadas, cômodas, sofás — NÃO redefinem a largura da parede. A parede continua inteira acima e atrás deles, e o quadro deve ser centralizado na PAREDE INTEIRA, usando toda a largura disponível, não espremido só no pedaço "vazio". Um quadro pendurado ACIMA de um aparador baixo é normal e correto.

Então a regra é: para a largura da bbox (left_pct e width_pct), só exclua as áreas bloqueadas por móveis/portas que vão do chão ao teto. Aparadores, estantes vazadas e móveis baixos NÃO reduzem a largura — o quadro pode e deve ser centralizado na parede toda, na altura correta (acima desses móveis se necessário). Só a ALTURA (top_pct/height_pct) precisa respeitar o topo de um móvel baixo, não a largura.

Regra importante: se o ambiente estiver "carregado", recomende obra_unica_suave ou uma obra que não compita com o que já existe. Se estiver "clean", pode recomendar obra protagonista.` });

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method:'POST',
    headers:{ 'x-api-key':ANTHROPIC_API_KEY, 'anthropic-version':'2023-06-01', 'content-type':'application/json' },
    body: JSON.stringify({ model:'claude-sonnet-5', max_tokens:4096, thinking:{type:'disabled'}, messages:[{ role:'user', content }] })
  });
  if(!resp.ok){
    const errTxt = await resp.text();
    throw new Error('API Anthropic retornou erro '+resp.status+': '+errTxt.substring(0,300));
  }
  const data = await resp.json();
  if(data.error){
    throw new Error('Erro Anthropic: '+(data.error.message||JSON.stringify(data.error)));
  }
  const txt = (data.content||[]).filter(c=>c.type==='text').map(c=>c.text).join('');
  const jsonMatch = txt.match(/\{[\s\S]*\}/);
  if(!jsonMatch) throw new Error('IA não retornou análise válida. stop_reason: '+(data.stop_reason||'?')+' | resposta bruta: '+JSON.stringify(data).substring(0,500));
  const analise = JSON.parse(jsonMatch[0]);

  const b = analise.parede_bbox;
  if(!b || typeof b.top_pct!=='number' || typeof b.left_pct!=='number' || typeof b.width_pct!=='number' || typeof b.height_pct!=='number'){
    analise.parede_bbox = { top_pct:25, left_pct:20, width_pct:60, height_pct:50 };
    analise.aviso_precisao = analise.aviso_precisao || 'Não foi possível calibrar a posição exata pela imagem — a simulação usa uma posição aproximada.';
  }

  // Fallback: se a IA não calculou a largura real da parede na foto, usa a medida informada pelo cliente
  if(!analise.parede_bbox_largura_cm || analise.parede_bbox_largura_cm <= 0){
    analise.parede_bbox_largura_cm = parseInt(dados.parede_largura) || 300;
  }
  // Fallback: se a IA não recomendou moldura, decide por heurística simples
  if(!['preta','carvalho','aco_escovado'].includes(analise.moldura_recomendada)){
    const cp = (analise.cor_parede||'').toLowerCase();
    if(/madeira|amadeirad|quente|terroso|bege/.test(cp)) analise.moldura_recomendada = 'carvalho';
    else if(/industrial|cimento|concreto|cinza/.test(cp)) analise.moldura_recomendada = 'aco_escovado';
    else analise.moldura_recomendada = 'preta';
    if(!analise.justificativa_moldura) analise.justificativa_moldura = 'Recomendação padrão com base no tom geral do ambiente.';
  }

  return analise;
}

// Gera um watermark SVG real (padrão diagonal repetido) como data URI
// Curadoria REAL por IA: recebe as obras que já foram fisicamente filtradas (cabem na
// parede) e pede pra IA reordenar por afinidade curatorial de verdade — cor, estilo,
// personalidade, caráter do ambiente — em vez de só comparar palavras-chave nos campos
// cadastrados. Se a IA falhar por qualquer motivo, cai de volta pro ranking algorítmico
// (o score/_motivos que rankearObras já calculou), nunca quebra a simulação.
async function curarComIA(candidatos, analise, dados){
  if(!ANTHROPIC_API_KEY || !candidatos.length) return { ordenados: candidatos, parComposicao: null };

  const lista = candidatos.map(o => ({
    id: o.id,
    nome: o.nome,
    colecao: o.colecao,
    paleta: o.paleta,
    paleta_detalhe: o.paleta_detalhe,
    personalidade: o.personalidade_da_obra,
    nivel_de_destaque: o.nivel_de_destaque,
    ambientes_compativeis: o.ambientes_compativeis,
    formato: o.formato_recomendado
  }));

  const prompt = `Você é o curador-chefe da ALMARE, decidindo quais obras do catálogo abaixo melhor combinam com o ambiente descrito — uma curadoria real, considerando harmonia de cor, estilo, personalidade da obra e o caráter do espaço, não uma comparação superficial de palavras.

LEITURA DO AMBIENTE:
- Paleta dominante: ${analise.paleta_dominante}
- Temperatura: ${analise.temperatura}
- Estilo: ${analise.estilo}
- Carga visual: ${analise.carga_visual}
- Caráter do ambiente: ${analise.justificativa_ambiente}
- Tipo de ambiente informado pelo cliente: ${dados.finalidade || 'não especificado'}
- A obra deve ser: ${dados.destaque === 'ponto_focal' ? 'o ponto focal do ambiente' : 'integrada, em harmonia'}
${dados.pref_paleta ? `- Preferência de paleta do cliente: ${dados.pref_paleta}` : ''}
${dados.observacao ? `- Observação do cliente: "${dados.observacao}"` : ''}

CATÁLOGO DISPONÍVEL (já filtrado — todas cabem fisicamente nessa parede):
${JSON.stringify(lista)}

Você tem DUAS tarefas:

TAREFA 1 — Ordene TODAS as obras da lista da melhor pra pior combinação com ESSE ambiente específico.

TAREFA 2 — Escolha, dentre as obras de MESMO "formato" (só obras do mesmo formato podem virar composição, por causa do tamanho), UM PAR que funcione bem como composição na mesma parede — duas obras penduradas lado a lado, coladas. Isso é uma decisão diferente da Tarefa 1: aqui você está avaliando as DUAS OBRAS UMA CONTRA A OUTRA, não contra o ambiente. Elas precisam ter uma linguagem visual conectada — mesma paleta, ou paletas complementares, estilo/personalidade que conversem entre si (ex: duas obras orgânicas, duas geométricas, duas com a mesma temperatura de cor). NUNCA junte estilos totalmente diferentes (ex: uma geométrica em blocos preto/branco com uma minimalista de gradiente quente) só porque cabem no mesmo tamanho — isso fica errado visualmente, mesmo que cada uma isoladamente combine com o ambiente. REGRA OBRIGATÓRIA: as duas obras do par NUNCA podem ser ambas horizontais/paisagem — nesse caso a composição lado a lado fica desproporcional demais. Pelo menos uma das duas (idealmente as duas) precisa ser vertical, quadrada, ou sem orientação cadastrada. Se DE VERDADE nenhum par do catálogo disponível formar uma composição coerente respeitando essa regra, retorne "melhor_par_composicao": null — não force um par ruim só pra ter uma composição.

Retorne SOMENTE um JSON válido, sem texto antes ou depois:
{
  "ranking": [
    { "id": 0, "motivo": "1 frase curta e específica sobre por que essa obra combina com ESSE ambiente (não genérica)" }
  ],
  "melhor_par_composicao": { "ids": [0, 0], "motivo": "1 frase específica sobre por que essas DUAS obras combinam ENTRE SI" }
}`;

  try{
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method:'POST',
      headers:{ 'x-api-key':ANTHROPIC_API_KEY, 'anthropic-version':'2023-06-01', 'content-type':'application/json' },
      body: JSON.stringify({ model:'claude-sonnet-5', max_tokens:2048, thinking:{type:'disabled'}, messages:[{ role:'user', content: prompt }] })
    });
    if(!resp.ok) return { ordenados: candidatos, parComposicao: null };
    const data = await resp.json();
    const txt = (data.content||[]).filter(c=>c.type==='text').map(c=>c.text).join('');
    const jsonMatch = txt.match(/\{[\s\S]*\}/);
    if(!jsonMatch) return { ordenados: candidatos, parComposicao: null };
    const parsed = JSON.parse(jsonMatch[0]);
    if(!parsed.ranking || !Array.isArray(parsed.ranking) || !parsed.ranking.length) return { ordenados: candidatos, parComposicao: null };

    const porId = {};
    candidatos.forEach(o => { porId[o.id] = o; });
    const ordenados = [];
    parsed.ranking.forEach(r => {
      const obra = porId[r.id];
      if(obra){ obra._motivos = [r.motivo || 'combina com o ambiente']; ordenados.push(obra); delete porId[r.id]; }
    });
    // Qualquer obra que a IA não tenha mencionado (não deveria acontecer) entra no final,
    // na ordem algorítmica original — nunca some uma obra silenciosamente.
    Object.values(porId).forEach(o => ordenados.push(o));

    // Valida o par de composição: os dois ids precisam existir de verdade entre as
    // candidatas e ser dois ids diferentes. Se a IA mandou null (ou algo inválido),
    // não força nada — sem par não tem composição nessa simulação.
    let parComposicao = null;
    const pc = parsed.melhor_par_composicao;
    if(pc && Array.isArray(pc.ids) && pc.ids.length === 2 && pc.ids[0] !== pc.ids[1]){
      const idsPorObra = {};
      candidatos.forEach(o => { idsPorObra[o.id] = o; });
      const o1 = idsPorObra[pc.ids[0]], o2 = idsPorObra[pc.ids[1]];
      if(o1 && o2) parComposicao = { obras:[o1,o2], motivo: pc.motivo || 'composição curada pela IA' };
    }

    return { ordenados, parComposicao };
  }catch(e){
    console.error('Curadoria IA:', e.message);
    return { ordenados: candidatos, parComposicao: null };
  }
}

function gerarMarcaDagua(codigo){
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="360">' +
    '<g transform="rotate(-32 180 180)" font-family="Georgia, serif" fill="rgba(255,255,255,0.5)">' +
    '<text x="-40" y="40" font-size="19" letter-spacing="4">ALMARE</text>' +
    '<text x="-40" y="80" font-size="10" letter-spacing="2">' + codigo + '</text>' +
    '<text x="-40" y="140" font-size="19" letter-spacing="4">ALMARE</text>' +
    '<text x="-40" y="180" font-size="10" letter-spacing="2">' + codigo + '</text>' +
    '<text x="-40" y="240" font-size="19" letter-spacing="4">ALMARE</text>' +
    '<text x="-40" y="280" font-size="10" letter-spacing="2">' + codigo + '</text>' +
    '<text x="-40" y="340" font-size="19" letter-spacing="4">ALMARE</text>' +
    '</g></svg>';
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}


// Rankeia obras do catálogo contra a análise do ambiente
// ─── HELPERS para e-commerce ───────────────────────────────────────────────────
function esc(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
function gerarCodigo(){ return crypto.randomBytes(5).toString('hex'); }

function rankearObras(obras, analise, dados){
  const paredeL = parseInt(dados.parede_largura)||0;
  const paredeA = parseInt(dados.parede_altura)||0;

  return obras.map(o=>{
    let score = 0;
    const motivos = [];

    // 1. Tamanho compatível — padrão real de curadoria: quadro ocupa 50-60% da largura da parede (alvo ideal 55%)
    let tamanhos = tamanhosOficiais(o.formato_recomendado, o.tamanhos_recomendados);
    // Trava pela orientação real cadastrada — nunca deixa o algoritmo escolher a variante
    // horizontal de uma obra vertical (ou o contrário) só porque a largura bateu melhor
    const orientacaoObra = String(o.orientacao||'').toLowerCase();
    if(/vertical|retrato/.test(orientacaoObra)){
      const filtradoVert = tamanhos.filter(t => t.altura >= t.largura);
      if(filtradoVert.length) tamanhos = filtradoVert;
    } else if(/horizontal|paisagem/.test(orientacaoObra)){
      const filtradoHoriz = tamanhos.filter(t => t.largura >= t.altura);
      if(filtradoHoriz.length) tamanhos = filtradoHoriz;
    }
    // LIMITE FÍSICO DE ALTURA: centro do quadro fica a 160cm do chão, e precisa de 20cm de folga
    // até o teto. Logo a altura máxima do quadro = (altura_parede - 160 - 20) * 2.
    // Um quadro mais alto que isso não cabe fisicamente e deve ser eliminado.
    const alturaMaxObra = Math.max(0, (paredeA - 160 - 20) * 2);
    if(alturaMaxObra > 0){
      const cabemNaAltura = tamanhos.filter(t => t.altura <= alturaMaxObra);
      if(cabemNaAltura.length) tamanhos = cabemNaAltura;
      // se NENHUM tamanho cabe na altura, a obra inteira é incompatível — marca pra descarte
      else tamanhos = [];
    }
    // LIMITE FÍSICO DE LARGURA: o quadro nunca pode ser mais largo que a parede.
    // Elimina de verdade os tamanhos que não cabem (não mantém por fallback).
    const larguraMaxObra = paredeL; // largura da parede é o teto absoluto
    if(tamanhos.length && larguraMaxObra > 0){
      tamanhos = tamanhos.filter(t => t.largura <= larguraMaxObra);
    }
    const larguraIdeal = paredeL * 0.55;
    const alturaIdeal = paredeA * 0.55;
    // Teto de segurança apertado nos DOIS eixos — 65%, não 85%. Um quadro tecnicamente "cabe"
    // até quase encostar no teto, mas isso não significa que fica proporcional/curatorial.
    const dentroDoLimite = tamanhos.filter(t => t.largura <= paredeL*0.65 && t.altura <= paredeA*0.65);
    const candidatos = dentroDoLimite.length ? dentroDoLimite : tamanhos;
    // escolhe o tamanho mais próximo do alvo de 55% considerando LARGURA E ALTURA juntas —
    // nunca otimiza só um eixo deixando o outro desproporcional
    const melhorTamanho = candidatos.length
      ? candidatos.sort((a,b)=>{
          const distA = Math.abs(a.largura-larguraIdeal) + Math.abs(a.altura-alturaIdeal);
          const distB = Math.abs(b.largura-larguraIdeal) + Math.abs(b.altura-alturaIdeal);
          return distA - distB;
        })[0]
      : (tamanhos[0] || null);
    // Obra sem nenhum tamanho que caiba fisicamente na parede — descarta com score muito negativo
    if(!melhorTamanho){
      return { ...o, _score:-999, _melhorTamanho:null, _motivos:[], _tamanhosCabem:[] };
    }
    // Penaliza obras cujo tamanho disponível fica longe do ideal (55% da parede) — evita
    // recomendar peças pequenas demais numa parede grande só porque "tecnicamente cabe"
    const diffProporcional = (Math.abs(melhorTamanho.largura - larguraIdeal)/larguraIdeal + Math.abs(melhorTamanho.altura - alturaIdeal)/alturaIdeal) / 2;
    score += Math.max(0, 30 - diffProporcional*45);

    // 2. Paleta — harmônica ou conforme preferência
    if(dados.pref_paleta && o.paleta){
      if(o.paleta.toLowerCase().includes(dados.pref_paleta.toLowerCase())){ score += 20; motivos.push('paleta compatível com a preferência'); }
    }
    // temperatura
    if(analise.temperatura && o.paleta_detalhe){
      const pd = o.paleta_detalhe.toLowerCase();
      const quentes = /laranja|vermelho|ocre|ambar|dourado|terroso|bege|marrom/;
      const frios = /azul|verde|cinza|grafite|prata|off-white/;
      if(analise.temperatura==='quente' && quentes.test(pd)){ score+=12; }
      if(analise.temperatura==='fria' && frios.test(pd)){ score+=12; }
    }

    // 3. Personalidade vs carga visual
    const dest = (o.nivel_de_destaque||'').toLowerCase();
    if(analise.carga_visual==='carregado'){
      if(analise.recomendacao_composicao==='obra_unica_suave' && /suave|discret|complement|secund/.test(dest)){ score+=18; motivos.push('perfil suave para ambiente já carregado'); }
      if(/protagonist|hero|forte|impact/.test(dest)){ score-=10; }
    } else if(analise.carga_visual==='clean'){
      if(/protagonist|hero|forte|impact|destaque/.test(dest)){ score+=18; motivos.push('protagonista para ambiente clean'); }
    } else {
      score += 6;
    }

    // 4. Preferência de destaque do cliente
    if(dados.destaque==='ponto_focal' && /protagonist|hero|forte|impact|destaque/.test(dest)){ score+=10; }
    if(dados.destaque==='harmonia' && /suave|discret|complement|integr/.test(dest)){ score+=10; }

    // 5. Ambiente compatível
    if(o.ambientes_compativeis && dados.finalidade){
      const amb = String(o.ambientes_compativeis).toLowerCase();
      if(amb.includes(dados.finalidade.toLowerCase())){ score+=10; motivos.push('indicada para ambiente '+dados.finalidade); }
    }

    return { ...o, _score:score, _melhorTamanho:melhorTamanho, _motivos:motivos, _tamanhosCabem:tamanhos };
  })
  .filter(o=>o._melhorTamanho && o._score > -900) // só obras com tamanho que cabe fisicamente
  .sort((a,b)=>b._score-a._score);

  return diversificarPorOrientacao(candidatas);
}

// Evita entregar 3 sugestões da mesma orientação quando existem boas alternativas variadas.
// Só diversifica DENTRO das obras que realmente competem bem (score próximo do topo) —
// nunca puxa uma obra fraca só pra preencher variedade de orientação.
function diversificarPorOrientacao(candidatas){
  if(!candidatas.length) return [];
  const orientacaoDe = t => t.largura === t.altura ? 'quadrado' : (t.largura > t.altura ? 'horizontal' : 'vertical');
  const scoreTopo = candidatas[0]._score;
  // só entram no "pool competitivo" obras com pelo menos 65% do score da melhor colocada
  const pool = candidatas.filter(o => o._score >= scoreTopo*0.65);

  const escolhidas = [];
  const usadas = new Set();
  for(const o of pool){
    if(escolhidas.length >= 3) break;
    const orient = orientacaoDe(o._melhorTamanho);
    if(escolhidas.length < 2 && usadas.has(orient)) continue;
    escolhidas.push(o);
    usadas.add(orient);
  }
  // Completa com os melhores restantes (do ranking completo, não só do pool) se não fechou 3
  if(escolhidas.length < 3){
    for(const o of candidatas){
      if(escolhidas.length >= 3) break;
      if(!escolhidas.includes(o)) escolhidas.push(o);
    }
  }
  return escolhidas;
}

// GET — tela do simulador
app.get('/simulador', authMembro, async(req,res)=>{
  const fRows=await pool.query(`SELECT f.slug FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id WHERE mf.membro_id=$1 AND mf.ativo=true`,[req.membro.id]);
  const slugs=fRows.rows.map(r=>r.slug);
  const navImpacto=slugs.some(s=>['embaixador','especificador','artista','colaborador'].includes(s))?'<a href="/meu-impacto" class="nav-link">Impacto</a>':'';

  res.send(html('Simulador',`
    ${navBar('simulador', !!navImpacto, slugs.includes('especificador'))}
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:24px;flex-wrap:wrap;gap:12px;">
      <a href="/portal" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);">← Voltar ao portal</a>
      <a href="/simulador/minhas" class="btn btn-outline" style="padding:8px 16px;font-size:10px;">Minhas simulações</a>
    </div>
    <h2 style="font-size:28px;margin-bottom:8px;">Simulador de ambiente</h2>
    <p style="color:var(--muted);margin-bottom:32px;">Envie a foto do local exato e informe as medidas. A curadoria ALMARE sugere as obras que melhor se integram ao espaço.</p>

    <form id="form-sim" onsubmit="return enviar(event)">
      <div class="card" style="margin-bottom:20px;">
        <h3 style="font-size:18px;margin-bottom:8px;color:var(--gold);">Foto do local exato</h3>
        <p style="font-size:12px;color:var(--muted);margin-bottom:16px;">A foto da parede onde o quadro vai ficar. <strong style="color:var(--gold);">Importante:</strong> enquadre a parede inteira mostrando os 4 limites — teto, chão, lateral esquerda e lateral direita — sem cortar nenhum deles. Isso é essencial para o cálculo de escala ficar correto.</p>
        <div style="display:flex;gap:10px;">
          <button type="button" class="btn btn-outline" style="flex:1;" onclick="document.getElementById('foto-local-camera').click()">📷 Tirar foto agora</button>
          <button type="button" class="btn btn-outline" style="flex:1;" onclick="document.getElementById('foto-local-arquivo').click()">📁 Escolher arquivo</button>
        </div>
        <input type="file" id="foto-local-camera" accept="image/*" capture="environment" onchange="previewFotoLocal(this)" style="display:none;">
        <input type="file" id="foto-local-arquivo" accept="image/*" onchange="previewFotoLocal(this)" style="display:none;">
        <div id="preview-local" style="margin-top:16px;"></div>
      </div>

      <div class="card" style="margin-bottom:20px;">
        <h3 style="font-size:18px;margin-bottom:8px;color:var(--gold);">Outras fotos do ambiente <span style="color:var(--muted);font-weight:400;">(opcional)</span></h3>
        <p style="font-size:12px;color:var(--muted);margin-bottom:16px;">Fotos adicionais do cômodo ajudam a IA a entender o estilo geral — não são usadas na simulação, só na leitura.</p>
        <div style="display:flex;gap:10px;">
          <button type="button" class="btn btn-outline" style="flex:1;" onclick="document.getElementById('fotos-ambiente-camera').click()">📷 Tirar foto agora</button>
          <button type="button" class="btn btn-outline" style="flex:1;" onclick="document.getElementById('fotos-ambiente-arquivo').click()">📁 Escolher arquivos</button>
        </div>
        <input type="file" id="fotos-ambiente-camera" accept="image/*" capture="environment" onchange="previewFotosAmbiente(this)" style="display:none;">
        <input type="file" id="fotos-ambiente-arquivo" accept="image/*" multiple onchange="previewFotosAmbiente(this)" style="display:none;">
        <div id="preview-ambiente" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;"></div>
      </div>

      <div class="card" style="margin-bottom:20px;">
        <h3 style="font-size:18px;margin-bottom:20px;color:var(--gold);">Medida da parede</h3>
        <div class="grid-2">
          <div class="field"><label>Largura disponível (cm) *</label><input type="number" id="parede_largura" required placeholder="Ex: 300"></div>
          <div class="field"><label>Altura disponível (cm) *</label><input type="number" id="parede_altura" required placeholder="Ex: 250"></div>
        </div>
      </div>

      <div class="card" style="margin-bottom:20px;">
        <h3 style="font-size:18px;margin-bottom:20px;color:var(--gold);">Sobre o espaço</h3>
        <div class="grid-2">
          <div class="field"><label>Tipo de ambiente *</label>
            <select id="finalidade" required>
              <option value="Sala de estar">Sala de estar</option>
              <option value="Sala de jantar">Sala de jantar</option>
              <option value="Quarto">Quarto</option>
              <option value="Cozinha">Cozinha</option>
              <option value="Lavabo">Lavabo</option>
              <option value="Corredor / hall">Corredor / hall</option>
              <option value="Home office">Home office</option>
              <option value="Escritório corporativo">Escritório corporativo</option>
              <option value="Recepção">Recepção</option>
              <option value="Sala de reuniões">Sala de reuniões</option>
              <option value="Varanda">Varanda</option>
              <option value="Closet">Closet</option>
              <option value="Quarto de hóspedes">Quarto de hóspedes</option>
              <option value="Suíte de hotel">Suíte de hotel</option>
              <option value="Outro">Outro</option>
            </select>
          </div>
          <div class="field"><label>A obra deve ser... *</label>
            <select id="destaque" required>
              <option value="ponto_focal">O ponto focal do ambiente</option>
              <option value="harmonia">Integrada, em harmonia</option>
            </select>
          </div>
        </div>
        <div class="field"><label>Preferência de paleta <span style="color:var(--muted)">(opcional)</span></label>
          <select id="pref_paleta">
            <option value="">Sem preferência — deixar a curadoria decidir</option>
            <option value="quente">Cores quentes</option>
            <option value="fria">Cores frias</option>
            <option value="neutro">Neutros</option>
            <option value="monocromatico">Monocromático (P&B)</option>
          </select>
        </div>
        <div class="field"><label>Observação <span style="color:var(--muted)">(opcional)</span></label>
          <textarea id="observacao" rows="3" placeholder="Alguma informação que ajude na seleção — ex: 'ambiente de leitura, gosto de texturas', 'quero algo que converse com o quadro azul que já tenho na sala ao lado', 'prefiro um conjunto de 2 ou 3 obras pequenas em vez de uma só grande'..." style="width:100%;background:#0d0d0d;border:1px solid var(--border);color:var(--text);padding:12px 14px;border-radius:3px;font-size:14px;font-family:'Inter',sans-serif;resize:vertical;"></textarea>
        </div>
      </div>

      <button type="submit" class="btn btn-primary btn-full" id="btn-analisar">Analisar ambiente e sugerir obras</button>
    </form>

    <div id="loading" style="display:none;text-align:center;padding:60px 0;">
      <div style="display:inline-block;width:28px;height:28px;border:3px solid var(--border);border-top-color:var(--gold);border-radius:50%;animation:spin .8s linear infinite;"></div>
      <p style="margin-top:20px;color:var(--muted);font-size:14px;">A curadoria está analisando o ambiente...</p>
      <p style="margin-top:6px;color:var(--muted);font-size:12px;">Isso pode levar até 30 segundos.</p>
    </div>

    <div id="resultado" style="margin-top:40px;"></div>

    <!-- MODAL GALERIA DE TROCA DE OBRA -->
    <div id="galeria-modal" onclick="if(event.target===this)fecharGaleria()" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.85);z-index:1000;overflow-y:auto;padding:30px 20px;">
      <div style="max-width:900px;margin:0 auto;background:#111;border:1px solid #222;border-radius:4px;">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:20px 24px;border-bottom:1px solid #222;position:sticky;top:0;background:#111;z-index:1;">
          <h3 style="font-size:20px;">Escolher outra obra</h3>
          <button onclick="fecharGaleria()" style="background:none;border:none;color:var(--muted);font-size:22px;cursor:pointer;">✕</button>
        </div>
        <div style="padding:20px 24px;">
          <input type="text" placeholder="Buscar por nome, código ou coleção..." oninput="renderGaleria(this.value)" style="width:100%;background:#0d0d0d;border:1px solid var(--border);color:var(--text);padding:12px 14px;border-radius:3px;font-size:14px;font-family:'Inter',sans-serif;outline:none;margin-bottom:20px;">
          <div id="galeria-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px;"></div>
        </div>
      </div>
    </div>

    <style>@keyframes spin{to{transform:rotate(360deg)}}</style>

    <script>
      let fotoLocalBase64 = null;
      let fotosAmbienteBase64 = [];

      function previewFotoLocal(input){
        const file = input.files[0];
        if(!file) return;
        const reader = new FileReader();
        reader.onload = e=>{
          fotoLocalBase64 = e.target.result;
          document.getElementById('preview-local').innerHTML = '<img src="'+e.target.result+'" style="width:100%;max-height:280px;object-fit:cover;border-radius:3px;border:1px solid var(--border);">';
        };
        reader.readAsDataURL(file);
      }

      function previewFotosAmbiente(input){
        const files = Array.from(input.files).slice(0,3);
        fotosAmbienteBase64 = [];
        const cont = document.getElementById('preview-ambiente');
        cont.innerHTML = '';
        files.forEach(file=>{
          const reader = new FileReader();
          reader.onload = e=>{
            fotosAmbienteBase64.push(e.target.result);
            const img = document.createElement('img');
            img.src = e.target.result;
            img.style.cssText = 'width:80px;height:80px;object-fit:cover;border-radius:3px;border:1px solid var(--border);';
            cont.appendChild(img);
          };
          reader.readAsDataURL(file);
        });
      }

      async function enviar(e){
        e.preventDefault();
        if(!fotoLocalBase64){ alert('Envie a foto do local onde o quadro vai ficar.'); return false; }

        document.getElementById('form-sim').style.display='none';
        document.getElementById('loading').style.display='block';
        document.getElementById('resultado').innerHTML='';

        const payload = {
          foto_local: fotoLocalBase64,
          fotos_ambiente: fotosAmbienteBase64,
          parede_largura: document.getElementById('parede_largura').value,
          parede_altura: document.getElementById('parede_altura').value,
          finalidade: document.getElementById('finalidade').value,
          destaque: document.getElementById('destaque').value,
          pref_paleta: document.getElementById('pref_paleta').value,
          observacao: document.getElementById('observacao').value
        };

        try{
          const r = await fetch('/simulador/analisar', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) });
          const data = await r.json();
          document.getElementById('loading').style.display='none';
          if(data.erro){ document.getElementById('resultado').innerHTML='<div class="msg-erro">'+data.erro+'</div><button onclick="location.reload()" class="btn btn-outline" style="margin-top:16px;">Tentar de novo</button>'; return false; }
          renderResultado(data);
        }catch(err){
          document.getElementById('loading').style.display='none';
          document.getElementById('resultado').innerHTML='<div class="msg-erro">Erro ao analisar: '+err.message+'</div><button onclick="location.reload()" class="btn btn-outline" style="margin-top:16px;">Tentar de novo</button>';
        }
        return false;
      }

      // Estado global — guarda os dados da simulação atual para permitir edições (trocar tamanho/obra)
      let SIM = { data:null, cards:[] };

      // Se veio ?abrir=ID na URL, carrega uma simulação salva direto
      (function(){
        const params = new URLSearchParams(window.location.search);
        const abrirId = params.get('abrir');
        if(abrirId){
          document.addEventListener('DOMContentLoaded', async ()=>{
            const formEl = document.getElementById('form-sim');
            if(formEl) formEl.style.display='none';
            const load = document.getElementById('loading');
            if(load) load.style.display='block';
            try{
              const r = await fetch('/simulador/salva/'+abrirId);
              const d = await r.json();
              if(load) load.style.display='none';
              if(d.erro){ document.getElementById('resultado').innerHTML='<div class="msg-erro">'+d.erro+'</div>'; return; }
              // Normaliza simulações salvas ANTES desta mudança (formato antigo: obra/tamanho
              // direto no card) para o formato novo (lista de peças por composição).
              const cardsNormalizados = d.cards.map(c => c.pecas ? c : { pecas: [c] });
              renderResultado({
                analise: d.analise || { parede_bbox:{left_pct:5,top_pct:5,width_pct:90,height_pct:90}, moldura_recomendada:'preta', paleta_dominante:'', temperatura:'', estilo:'', carga_visual:'', justificativa_ambiente:'' },
                grupos: cardsNormalizados.map(c => c.pecas.map(p => ({ ...p.obra, _melhorTamanho:p.tamanho, _tamanhosDisponiveis:p.obra._tamanhosDisponiveis }))),
                watermark: d.watermark || '',
                foto_local: d.foto_local,
                parede_largura: d.parede_largura,
                parede_altura: d.parede_altura,
                _cardsRestore: cardsNormalizados
              });
            }catch(e){ if(load) load.style.display='none'; }
          });
        }
      })();

      function renderResultado(data){
        document.getElementById('resultado').innerHTML = '';
        SIM.data = data;
        const a = data.analise;
        // O servidor já manda os 3 grupos finais prontos — cada um é uma lista de 1 ou 2
        // obras, já com tamanho e escala decididos lá (curadoria de IA + variedade de
        // escala entre as 3 sugestões). O front só monta os cards, sem decidir nada.
        const grupos = (data.grupos || []).filter(g => g.length);

        SIM.cards = grupos.map((grupo, idx) => {
          const restore = (data._cardsRestore && data._cardsRestore[idx]) ? data._cardsRestore[idx] : null;
          if(restore && restore.pecas && restore.pecas.length){
            return { pecas: restore.pecas };
          }
          return {
            pecas: grupo.map(o => ({ obra:o, tamanho:o._melhorTamanho, moldura: a.moldura_recomendada || 'preta' }))
          };
        });

        const nomesMoldura = {preta:'Preta', carvalho:'Carvalho', aco_escovado:'Aço escovado'};

        // ── Leitura do ambiente + curadoria em destaque ──
        let html = '<div class="card" style="margin-bottom:24px;">';
        html += '<h3 style="font-size:18px;margin-bottom:16px;color:var(--gold);">Leitura do ambiente</h3>';
        html += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px 24px;font-size:13px;margin-bottom:16px;">';
        html += '<div><span style="color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.1em;">Paleta</span><br>'+a.paleta_dominante+'</div>';
        html += '<div><span style="color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.1em;">Temperatura</span><br>'+a.temperatura+'</div>';
        html += '<div><span style="color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.1em;">Estilo</span><br>'+a.estilo+'</div>';
        html += '<div><span style="color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.1em;">Carga visual</span><br>'+a.carga_visual+'</div>';
        html += '</div>';
        html += '<p style="font-size:13px;color:#ccc;font-style:italic;line-height:1.7;">'+a.justificativa_ambiente+'</p>';

        if(a.moldura_recomendada){
          html += '<div style="margin-top:20px;padding:16px;background:rgba(201,169,110,.06);border:1px solid rgba(201,169,110,.25);border-radius:4px;">';
          html += '<div style="font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:var(--gold);margin-bottom:6px;">Recomendação de curadoria</div>';
          html += '<div style="font-size:14px;margin-bottom:4px;">Moldura <strong style="color:var(--gold);">'+(nomesMoldura[a.moldura_recomendada]||a.moldura_recomendada)+'</strong></div>';
          if(a.justificativa_moldura) html += '<div style="font-size:12px;color:#bbb;line-height:1.6;">'+a.justificativa_moldura+'</div>';
          html += '</div>';
        }
        if(a.referencia_usada){ html += '<p style="margin-top:10px;font-size:11px;color:var(--muted);">Escala calibrada por: '+a.referencia_usada+'</p>'; }
        if(a.aviso_precisao){ html += '<div class="msg-info" style="margin-top:14px;">⚠ '+a.aviso_precisao+'</div>'; }
        html += '</div>';

        html += '<h3 style="font-size:22px;margin-bottom:8px;">Obras sugeridas</h3>';
        html += '<p style="font-size:12px;color:var(--muted);margin-bottom:20px;">Nossa curadoria escolheu estas três. Em cada uma você pode ajustar tamanho, trocar a obra, ou incluir mais obras para montar uma composição na mesma parede.</p>';

        html += '<div id="cards-container">';
        SIM.cards.forEach((c,i)=>{ html += '<div id="card-slot-'+i+'"></div>'; });
        html += '</div>';

        html += '<div style="display:flex;gap:10px;margin-top:16px;flex-wrap:wrap;">';
        html += '<button onclick="abrirSalvar()" class="btn btn-outline" style="flex:1;min-width:180px;">Salvar esta simulação</button>';
        html += '<button onclick="location.reload()" class="btn btn-outline" style="flex:1;min-width:180px;">Simular outro ambiente</button>';
        html += '</div>';

        document.getElementById('resultado').innerHTML = html;
        SIM.cards.forEach((c,i)=> montarCard(i));
      }

      // Mostra o preço só quando a pessoa pede — e só da sugestão que ela está olhando.
      // Cada sugestão é uma simulação independente; nunca soma entre sugestões diferentes.
      async function adicionarSugestaoAoCarrinho(i, btn){
        const c = SIM.cards[i];
        const pecas = c.pecas
          .filter(p => p.tamanho)
          .map(p => ({ obra_id: p.obra.id, largura: p.tamanho.largura, altura: p.tamanho.altura, moldura: p.moldura }));
        if(!pecas.length) return;
        btn.disabled = true; btn.textContent = 'Adicionando...';
        try{
          const r = await fetch('/simulador/adicionar-ao-carrinho', {
            method:'POST', headers:{'Content-Type':'application/json'},
            body: JSON.stringify({ pecas })
          });
          const d = await r.json();
          if(d.erro){ alert(d.erro); btn.disabled=false; btn.textContent='Adicionar ao carrinho'; return; }
          window.location.href = '/carrinho';
        }catch(e){ alert('Erro ao adicionar ao carrinho.'); btn.disabled=false; btn.textContent='Adicionar ao carrinho'; }
      }

      function verOrcamento(i){
        const c = SIM.cards[i];
        let total = 0;
        let linhas = '';
        c.pecas.forEach(p=>{
          if(p.tamanho && p.tamanho.preco){
            total += p.tamanho.preco;
            linhas += '<div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);font-size:13px;">';
            linhas += '<span>'+p.obra.nome+' <span style="color:var(--muted);">· '+p.tamanho.label+'</span></span>';
            linhas += '<span style="color:var(--gold);">R$ '+p.tamanho.preco.toLocaleString('pt-BR')+'</span>';
            linhas += '</div>';
          }
        });
        const html =
          '<div class="card" style="border-color:var(--gold);margin-top:10px;">' +
          '<h3 style="font-size:16px;margin-bottom:14px;">Orçamento desta sugestão</h3>' +
          linhas +
          '<div style="display:flex;justify-content:space-between;align-items:center;padding-top:14px;margin-top:6px;margin-bottom:16px;">' +
          '<span style="font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);">Total</span>' +
          '<span style="font-family:\\'Cormorant Garamond\\',serif;font-size:24px;color:var(--gold);">R$ '+total.toLocaleString('pt-BR')+'</span>' +
          '</div>' +
          '<button type="button" class="btn btn-primary btn-full" onclick="adicionarSugestaoAoCarrinho('+i+', this)">Adicionar ao carrinho</button>' +
          '</div>';
        document.getElementById('orcamento-area-'+i).innerHTML = html;
      }

      // Desenha (ou redesenha) o card i — uma sugestão pode ter várias peças (composição)
      // dentro da MESMA foto/simulação.
      function montarCard(i){
        const data = SIM.data;
        const a = data.analise;
        const c = SIM.cards[i];
        const nomesMoldura = {preta:'Preta', carvalho:'Carvalho', aco_escovado:'Aço escovado'};
        const coresMoldura = { preta:'#1a1a1a', carvalho:'#5c4a2e', aco_escovado:'#9a9a9a' };

        const bbox = a.parede_bbox;
        const bx = (bbox && typeof bbox.left_pct==='number') ? bbox : {left_pct:15, top_pct:10, width_pct:70, height_pct:75};
        const larguraRealParede = parseInt(data.parede_largura) || 300;
        const alturaParedeCm = parseInt(data.parede_altura) || 270;
        const centroXpadrao = bx.left_pct + bx.width_pct/2;
        const centroYpadrao = Math.max(12, Math.min(88, ((alturaParedeCm - 160) / alturaParedeCm) * 100));
        const numPecas = c.pecas.length;

        let html = '<div class="card" style="margin-bottom:24px;">';
        const scoreRef = c.pecas[0] && c.pecas[0].obra ? c.pecas[0].obra._score : null;
        html += '<div style="display:flex;gap:8px;align-items:center;margin-bottom:16px;"><span class="badge badge-gold">'+(i+1)+'ª sugestão</span>'+(numPecas>1?'<span style="font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--gold);border:1px solid var(--gold);border-radius:20px;padding:3px 10px;">Composição</span>':'')+(scoreRef?'<span style="font-size:11px;color:var(--muted);">'+Math.round(scoreRef)+' pontos de compatibilidade</span>':'')+'</div>';

        // ── Uma única foto, com TODAS as peças desta composição sobrepostas ──
        html += '<div id="sim-container-'+i+'" style="position:relative;background:#0d0d0d;border-radius:4px;overflow:hidden;margin-bottom:12px;line-height:0;">';
        html += '<img src="'+data.foto_local+'" style="width:100%;display:block;" draggable="false" onload="recalcularMolduraCard('+i+')">';

        // Layout em BLOCO: as peças ficam coladas umas nas outras (vão real fixo de 8cm,
        // nunca espalhadas pela largura toda da parede) — e é o bloco inteiro que fica
        // centralizado no espaço disponível. Precisa saber a largura de todas as peças
        // ANTES do loop, pra calcular onde o bloco começa.
        const GAP_CM = 8;
        const pctPorCm = larguraRealParede ? (bx.width_pct / larguraRealParede) : 0;
        let larguraBlocoCm = 0;
        c.pecas.forEach(p=>{ larguraBlocoCm += (p.tamanho ? p.tamanho.largura : larguraRealParede*0.4); });
        larguraBlocoCm += GAP_CM * Math.max(0, numPecas-1);
        const larguraBlocoPct = larguraBlocoCm * pctPorCm;
        let cursorEsquerdaPct = centroXpadrao - larguraBlocoPct/2;

        c.pecas.forEach((p,j)=>{
          const t = p.tamanho;
          const larguraFracao = t ? (t.largura / larguraRealParede) : 0.4;
          const larguraNaFoto = larguraFracao * bx.width_pct;
          const larguraFinal = Math.min(Math.max(larguraNaFoto, 1.5), bx.width_pct*0.98);
          const molduraCor = coresMoldura[p.moldura] || '#1a1a1a';
          let posX, posY;
          if(typeof p.posX === 'number'){ posX = p.posX; posY = p.posY; }
          else if(numPecas>1){
            posX = cursorEsquerdaPct + larguraNaFoto/2;
            posY = centroYpadrao;
            cursorEsquerdaPct += larguraNaFoto + GAP_CM*pctPorCm;
          }
          else { posX = centroXpadrao; posY = centroYpadrao; }

          html += '<div id="quadro-wrap-'+i+'-'+j+'" style="position:absolute;top:'+posY+'%;left:'+posX+'%;transform:translate(-50%,-50%);width:'+larguraFinal+'%;aspect-ratio:'+(t?t.largura:1)+'/'+(t?t.altura:1)+';'+(c.ajustando?'cursor:move;box-shadow:0 0 0 2px var(--gold);z-index:10;':'z-index:2;')+'">';
          html += '<div id="moldura-real-'+i+'-'+j+'" style="border:1px solid '+molduraCor+';padding:1px;background:#000;box-sizing:border-box;width:100%;height:100%;">';
          html += '<div style="position:relative;width:100%;height:100%;">';
          // cover, nunca fill: quando o tamanho escolhido tem proporcao diferente
          // da obra, a imagem e RECORTADA (mantendo o centro) em vez de esticada.
          // Esticar deformaria a obra e mostraria ao arquiteto algo que a producao
          // nao entrega.
          html += '<img src="'+p.obra.imagem_preview+'" style="width:100%;height:100%;object-fit:cover;object-position:center;background:#f4f2ee;display:block;" draggable="false">';
          html += '<div style="position:absolute;inset:0;background-image:url('+data.watermark+');background-repeat:repeat;mix-blend-mode:overlay;pointer-events:none;"></div>';
          html += '</div></div></div>';
        });
        html += '</div>';

        // ── Um único controle de posição pra composição toda ──
        if(c.ajustando){
          html += '<div style="display:flex;gap:8px;margin-bottom:12px;">';
          html += '<button type="button" onclick="finalizarAjuste('+i+')" class="btn btn-primary" style="flex:1;font-size:12px;padding:9px;">✓ Concluir</button>';
          html += '<button type="button" onclick="resetarPosicao('+i+')" class="btn btn-outline" style="font-size:12px;padding:9px 14px;">Centralizar</button>';
          html += '</div>';
          if(numPecas>1){ html += '<div style="font-size:11px;color:var(--gold);text-align:center;margin-bottom:12px;">Arraste qualquer obra para reposicionar</div>'; }
        } else {
          html += '<button type="button" onclick="iniciarAjuste('+i+')" class="btn btn-outline" style="width:100%;margin-bottom:12px;font-size:12px;padding:9px;">✥ Ajustar posição'+(numPecas>1?' das obras':'')+'</button>';
        }

        // ── Lista compacta: miniatura + nome + tamanho + ícones (trocar/remover) ──
        html += '<div style="border:1px solid var(--border);border-radius:4px;overflow:hidden;margin-bottom:10px;">';
        c.pecas.forEach((p,j)=>{
          const o = p.obra;
          const t = p.tamanho;
          const tamanhos = o._tamanhosDisponiveis || (t?[t]:[]);
          html += '<div style="display:flex;align-items:center;gap:10px;padding:12px;'+(j<numPecas-1?'border-bottom:1px solid var(--border);':'')+'">';
          html += '<img src="'+o.imagem_preview+'" style="width:42px;height:42px;object-fit:cover;border-radius:3px;flex-shrink:0;background:#0d0d0d;">';
          html += '<div style="flex:1;min-width:0;">';
          html += '<div style="font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:\\'Cormorant Garamond\\',serif;">'+o.nome+'</div>';
          if(tamanhos.length){
            // Sem preço aqui de propósito — a experiência de simular não deve empurrar valor
            // o tempo todo. O preço só aparece quando a pessoa pede o orçamento, no final.
            html += '<select onchange="mudarTamanho('+i+','+j+',this.value)" style="font-size:11px;background:#0d0d0d;border:1px solid var(--border);color:var(--muted);padding:3px 5px;border-radius:2px;margin-top:3px;max-width:100%;">';
            tamanhos.forEach((tm,idx)=>{
              const sel = (t && tm.largura===t.largura && tm.altura===t.altura) ? 'selected' : '';
              // tamanho de outra proporcao: a obra entra recortada, e isso precisa
              // estar dito na propria opcao, nao escondido.
              html += '<option value="'+idx+'" '+sel+'>'+tm.label+(tm.recorte?' · com recorte':'')+'</option>';
            });
            html += '</select>';
            if(t && t.recorte){
              html += '<div style="font-size:10px;color:var(--muted);margin-top:3px;line-height:1.4;">Esta medida tem proporção diferente da obra — a imagem entra recortada pelo centro.</div>';
            }
          }
          html += '</div>';
          // molduras mini
          html += '<div style="display:flex;gap:4px;flex-shrink:0;">';
          [['preta','#1a1a1a'],['carvalho','#5c4a2e'],['aco_escovado','linear-gradient(135deg,#aaa,#777)']].forEach(([slug,bg])=>{
            const borda = p.moldura===slug ? 'var(--gold)' : 'var(--border)';
            html += '<button type="button" onclick="mudarMoldura('+i+','+j+',\\''+slug+'\\')" style="width:18px;height:18px;background:'+bg+';border:1.5px solid '+borda+';border-radius:2px;cursor:pointer;padding:0;" title="'+(nomesMoldura[slug])+'"></button>';
          });
          html += '</div>';
          // trocar — com texto, bem visível
          html += '<button type="button" onclick="abrirGaleria('+i+','+j+')" style="flex-shrink:0;display:flex;align-items:center;gap:5px;background:rgba(201,169,110,.08);border:1px solid var(--gold);color:var(--gold);border-radius:4px;padding:8px 12px;font-size:12px;cursor:pointer;font-weight:500;">⇄ Trocar</button>';
          // remover (só se tiver mais de 1)
          if(numPecas>1){
            html += '<button type="button" onclick="removerPeca('+i+','+j+')" title="Remover esta obra" style="flex-shrink:0;background:none;border:1px solid #e77;color:#e77;border-radius:4px;padding:8px 10px;font-size:13px;cursor:pointer;line-height:1;">✕</button>';
          }
          html += '</div>';
        });
        html += '</div>';

        // Incluir obra — botão claro, centralizado, com destaque real
        html += '<button type="button" onclick="abrirGaleriaAdicionar('+i+')" style="display:block;margin:0 auto;background:rgba(201,169,110,.08);border:1.5px dashed var(--gold);color:var(--gold);border-radius:4px;padding:10px 22px;font-size:13px;cursor:pointer;font-weight:500;">+ Incluir outra obra</button>';

        // Orçamento desta sugestão — só aparece quando pedido, nunca somado com outra sugestão
        html += '<button type="button" onclick="verOrcamento('+i+')" class="btn btn-outline" style="width:100%;margin-top:12px;">Ver orçamento desta sugestão</button>';
        html += '<div id="orcamento-area-'+i+'"></div>';

        html += '</div>'; // fecha .card

        document.getElementById('card-slot-'+i).innerHTML = html;

        if(c.ajustando){ setTimeout(()=>{ c.pecas.forEach((p,j)=>ativarArrastar(i,j)); }, 0); }
        // Fileto (6mm) e vão (7mm) em pixel real, por peça — CSS não aceita borda em porcentagem.
        c.pecas.forEach((p,j)=>{ setTimeout(()=>ajustarMolduraReal(i,j,p.tamanho), 0); });
      }

      function ajustarMolduraReal(i,j,t){
        const wrap = document.getElementById('quadro-wrap-'+i+'-'+j);
        const moldura = document.getElementById('moldura-real-'+i+'-'+j);
        if(!wrap || !moldura || !t) return;
        const larguraPxReal = wrap.offsetWidth;
        if(!larguraPxReal || !t.largura) return;
        const pxPorCm = larguraPxReal / t.largura;
        const filetoPx = Math.max(1, Math.round(pxPorCm * 0.6)); // 6mm
        const vaoPx = Math.max(1, Math.round(pxPorCm * 0.7));    // 7mm
        moldura.style.borderWidth = filetoPx + 'px';
        moldura.style.padding = vaoPx + 'px';
      }

      // Recalcula a moldura de TODAS as peças de um card — chamado quando a foto termina
      // de carregar de verdade (mais confiável que um timeout cego, especialmente no celular,
      // onde a imagem pode demorar mais a assentar no layout).
      function recalcularMolduraCard(i){
        const c = SIM.cards[i];
        if(!c) return;
        c.pecas.forEach((p,j)=>ajustarMolduraReal(i,j,p.tamanho));
      }

      // Recalcula tudo que está na tela — chamado ao girar o celular ou redimensionar a
      // janela, pra moldura nunca ficar desproporcional por causa de mudança de layout.
      function recalcularTodasMolduras(){
        if(!SIM.cards) return;
        SIM.cards.forEach((c,i)=>recalcularMolduraCard(i));
      }
      window.addEventListener('resize', recalcularTodasMolduras);
      window.addEventListener('orientationchange', ()=>setTimeout(recalcularTodasMolduras, 200));

      function mudarTamanho(i,j,idx){
        const tamanhos = SIM.cards[i].pecas[j].obra._tamanhosDisponiveis || [];
        if(tamanhos[idx]){ SIM.cards[i].pecas[j].tamanho = tamanhos[idx]; montarCard(i); }
      }

      function mudarMoldura(i,j,slug){
        SIM.cards[i].pecas[j].moldura = slug;
        montarCard(i);
      }

      // ── Salvar simulação ──
      function abrirSalvar(){
        const nome = prompt('Dê um nome para esta simulação (ex: Sala do cliente João):');
        if(nome === null) return;
        if(!nome.trim()){ alert('Digite um nome.'); return; }
        salvarSimulacao(nome.trim());
      }
      async function salvarSimulacao(nome){
        const cardsSalvar = SIM.cards.map(c => ({
          pecas: c.pecas.map(p => ({
            obra: {
              id: p.obra.id, codigo: p.obra.codigo, nome: p.obra.nome, colecao: p.obra.colecao,
              imagem_preview: p.obra.imagem_preview, _tamanhosDisponiveis: p.obra._tamanhosDisponiveis || [],
              _motivos: p.obra._motivos || []
            },
            tamanho: p.tamanho, moldura: p.moldura, posX: p.posX, posY: p.posY
          }))
        }));
        try{
          const r = await fetch('/simulador/salvar', {
            method:'POST', headers:{'Content-Type':'application/json'},
            body: JSON.stringify({
              nome, foto_local: SIM.data.foto_local,
              parede_largura: SIM.data.parede_largura, parede_altura: SIM.data.parede_altura,
              analise: SIM.data.analise, watermark: SIM.data.watermark,
              cards: cardsSalvar
            })
          });
          const d = await r.json();
          if(d.erro){ alert(d.erro); return; }
          alert('Simulação salva! Você pode consultá-la em "Minhas simulações".');
        }catch(e){ alert('Erro ao salvar: '+e.message); }
      }

      // ── Ajuste manual de posição (arrastar), pra composição TODA de uma vez ──
      function iniciarAjuste(i){
        SIM.cards[i].ajustando = true;
        montarCard(i);
        SIM.cards[i].pecas.forEach((p,j)=>ativarArrastar(i,j));
      }
      function finalizarAjuste(i){
        SIM.cards[i].ajustando = false;
        montarCard(i);
      }
      function resetarPosicao(i){
        SIM.cards[i].pecas.forEach(p=>{ delete p.posX; delete p.posY; });
        montarCard(i);
        if(SIM.cards[i].ajustando){ SIM.cards[i].pecas.forEach((p,j)=>ativarArrastar(i,j)); }
      }
      // Controle de arrastar CENTRALIZADO e único — evita qualquer sobra de "escutadores"
      // de uma peça interferindo na próxima. Só existe UM arrasto ativo por vez, sempre.
      let ARRASTAR_ATIVO = null; // { i, j, container, wrap }

      function ativarArrastar(i,j){
        const wrap = document.getElementById('quadro-wrap-'+i+'-'+j);
        const container = document.getElementById('sim-container-'+i);
        if(!wrap || !container) return;
        wrap.onmousedown = function(e){ iniciarArrasto(e,i,j,container,wrap); };
        wrap.ontouchstart = function(e){ iniciarArrasto(e,i,j,container,wrap); };
      }

      function iniciarArrasto(e,i,j,container,wrap){
        e.preventDefault();
        // Limpa qualquer arrasto anterior que por algum motivo não tenha sido finalizado
        soltarArrasto();
        ARRASTAR_ATIVO = { i:i, j:j, container:container, wrap:wrap };
        document.addEventListener('mousemove', moverArrasto);
        document.addEventListener('mouseup', soltarArrasto);
        document.addEventListener('touchmove', moverArrasto, {passive:false});
        document.addEventListener('touchend', soltarArrasto);
      }

      function moverArrasto(e){
        if(!ARRASTAR_ATIVO) return;
        e.preventDefault();
        const { i, j, container, wrap } = ARRASTAR_ATIVO;
        const rect = container.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        let px = ((clientX - rect.left) / rect.width) * 100;
        let py = ((clientY - rect.top) / rect.height) * 100;
        px = Math.max(0, Math.min(100, px));
        py = Math.max(0, Math.min(100, py));
        SIM.cards[i].pecas[j].posX = px;
        SIM.cards[i].pecas[j].posY = py;
        wrap.style.left = px + '%';
        wrap.style.top = py + '%';
      }

      function soltarArrasto(){
        ARRASTAR_ATIVO = null;
        document.removeEventListener('mousemove', moverArrasto);
        document.removeEventListener('mouseup', soltarArrasto);
        document.removeEventListener('touchmove', moverArrasto);
        document.removeEventListener('touchend', soltarArrasto);
      }

      // ── Galeria de obras — "trocar" (substitui uma peça) ou "adicionar" (nova peça na composição) ──
      let GALERIA = { obras:null, alvo:null, modo:'trocar' };

      async function abrirGaleria(i,j){
        GALERIA.alvo = {i:i,j:j};
        GALERIA.modo = 'trocar';
        abrirModalGaleria();
      }

      async function abrirGaleriaAdicionar(i){
        GALERIA.alvo = {i:i};
        GALERIA.modo = 'adicionar';
        abrirModalGaleria();
      }

      async function abrirModalGaleria(){
        const modal = document.getElementById('galeria-modal');
        modal.style.display = 'block';
        document.body.style.overflow = 'hidden';
        document.getElementById('galeria-grid').innerHTML = '<p style="color:var(--muted);text-align:center;padding:40px;">Carregando obras...</p>';
        if(!GALERIA.obras){
          try{
            const r = await fetch('/simulador/obras');
            const d = await r.json();
            GALERIA.obras = d.obras || [];
          }catch(e){ GALERIA.obras = []; }
        }
        renderGaleria('');
      }

      function fecharGaleria(){
        document.getElementById('galeria-modal').style.display = 'none';
        document.body.style.overflow = '';
      }

      function renderGaleria(busca){
        const b = (busca||'').toLowerCase();
        const filtradas = GALERIA.obras.filter(o =>
          !b || (o.nome||'').toLowerCase().includes(b) || (o.codigo||'').toLowerCase().includes(b) || (o.colecao||'').toLowerCase().includes(b)
        );
        let html = '';
        filtradas.forEach(o=>{
          html += '<div onclick="escolherObra('+o.id+')" style="cursor:pointer;border:1px solid var(--border);border-radius:4px;overflow:hidden;transition:border-color .2s;" onmouseover="this.style.borderColor=\\'var(--gold)\\'" onmouseout="this.style.borderColor=\\'var(--border)\\'">';
          html += '<div style="height:150px;background:#0d0d0d;display:flex;align-items:center;justify-content:center;overflow:hidden;">';
          html += o.imagem_preview ? '<img src="'+o.imagem_preview+'" style="max-width:100%;max-height:100%;object-fit:contain;">' : '<span style="color:var(--muted);font-size:10px;">SEM IMAGEM</span>';
          html += '</div>';
          html += '<div style="padding:10px;">';
          html += '<div style="font-size:9px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);">'+(o.colecao||'')+'</div>';
          html += '<div style="font-family:\\'Cormorant Garamond\\',serif;font-size:15px;">'+o.nome+'</div>';
          html += '<div style="font-size:10px;color:var(--muted);">'+o.codigo+'</div>';
          html += '</div></div>';
        });
        document.getElementById('galeria-grid').innerHTML = html || '<p style="color:var(--muted);text-align:center;padding:40px;grid-column:1/-1;">Nenhuma obra encontrada.</p>';
      }

      // Escolhe, dentro dos tamanhos disponíveis de uma obra, o mais parecido com um
      // tamanho-alvo — usado tanto pra "trocar obra" quanto pra "incluir mais uma" numa
      // composição, sempre tentando MANTER o tamanho que já estava, só mudando se a
      // proporção da obra nova for incompatível (aí pega o mais próximo em largura).
      function escolherTamanhoIgual(tamanhos, alvo){
        if(!tamanhos || !tamanhos.length) return null;
        if(!alvo) return tamanhos[0];
        const exato = tamanhos.find(t => t.largura===alvo.largura && t.altura===alvo.altura);
        if(exato) return exato;
        return tamanhos.slice().sort((a,b)=>Math.abs(a.largura-alvo.largura)-Math.abs(b.largura-alvo.largura))[0];
      }

      function escolherObra(id){
        const nova = GALERIA.obras.find(o=>o.id===id);
        if(!nova) return;
        const objObra = {
          id: nova.id, codigo: nova.codigo, nome: nova.nome, colecao: nova.colecao,
          imagem_preview: nova.imagem_preview,
          _tamanhosDisponiveis: nova.tamanhos,
          _motivos: ['escolha do cliente']
        };

        if(GALERIA.modo === 'adicionar'){
          const i = GALERIA.alvo.i;
          // Mantém o mesmo tamanho das peças que já existem nessa composição (todas do
          // mesmo tamanho é a regra) — se não houver nenhuma ainda, usa a menor opção.
          const alvoTamanho = (SIM.cards[i].pecas[0] && SIM.cards[i].pecas[0].tamanho) || null;
          const tamanhoEscolhido = escolherTamanhoIgual(nova.tamanhos, alvoTamanho);
          SIM.cards[i].pecas.push({ obra: objObra, tamanho: tamanhoEscolhido, moldura: (SIM.data.analise.moldura_recomendada || 'preta') });
          fecharGaleria();
          montarCard(i);
        } else {
          const i = GALERIA.alvo.i, j = GALERIA.alvo.j;
          // Mantém o tamanho que a peça JÁ TINHA antes da troca — só muda se a obra nova
          // não tiver essa opção (proporção diferente), aí pega o mais próximo.
          const tamanhoAntigo = SIM.cards[i].pecas[j].tamanho;
          const tamanhoEscolhido = escolherTamanhoIgual(nova.tamanhos, tamanhoAntigo);
          SIM.cards[i].pecas[j].obra = objObra;
          SIM.cards[i].pecas[j].tamanho = tamanhoEscolhido;
          fecharGaleria();
          montarCard(i);
        }
      }

      // Remove uma peça específica da composição (nunca remove a última peça de uma sugestão)
      function removerPeca(i,j){
        if(!confirm('Remover esta obra da composição?')) return;
        SIM.cards[i].pecas.splice(j,1);
        montarCard(i);
      }
    </script>
  `,true));
});

// POST — processa a análise
app.post('/simulador/analisar', authMembro, async(req,res)=>{
  await garantirTamanhos();
  try{
    const { foto_local, fotos_ambiente, parede_largura, parede_altura, finalidade, destaque, pref_paleta, observacao } = req.body;
    if(!foto_local) return res.json({ erro:'Nenhuma foto do local recebida.' });
    if(!ANTHROPIC_API_KEY) return res.json({ erro:'API de análise não configurada. Adicione ANTHROPIC_API_KEY nas variáveis do Railway.' });

    const dados = { parede_largura, parede_altura, finalidade, destaque, pref_paleta, observacao };

    const analise = await analisarAmbiente(foto_local, fotos_ambiente||[], dados);

    const obras = await pool.query(`
      SELECT id, codigo, nome, colecao, paleta, paleta_detalhe, personalidade_da_obra,
             nivel_de_destaque, ambientes_compativeis, tamanhos_recomendados,
             formato_recomendado, orientacao, imagem_preview
      FROM almare_obras WHERE ${OBRA_VISIVEL}`);

    // Rankeia TODAS as candidatas válidas de uma vez — precisamos da lista inteira tanto
    // pras sugestões "sozinhas" quanto pra escolher o par da composição.
    const rankeadas = rankearObras(obras.rows, analise, dados).filter(o => o._score > -999);
    if(!rankeadas.length) return res.json({ erro:'Nenhuma obra do catálogo é compatível com essas medidas. Tente uma parede maior.' });

    // Anota os tamanhos disponíveis em todas (não só nas 4 que viram sugestão solo) —
    // a composição pode escolher uma obra fora do top 4.
    for(const o of rankeadas){
      o._tamanhosDisponiveis = (o._tamanhosCabem && o._tamanhosCabem.length)
        ? o._tamanhosCabem
        : (o._melhorTamanho ? [o._melhorTamanho] : []);
    }

    // Curadoria real por IA: reordena as candidatas (que já passaram pelo filtro físico
    // de tamanho/orientação) por afinidade de verdade com o ambiente, não só por
    // palavra-chave. Limita a 20 pra não estourar o prompt em catálogos grandes — o resto
    // (fora do top 20 algorítmico) entra depois, sem reordenar. A mesma chamada também
    // decide, explicitamente, qual par de obras forma uma composição de verdade — avaliando
    // as duas obras UMA CONTRA A OUTRA (paleta, estilo, personalidade), não só cada uma
    // contra o ambiente. Nunca junta duas obras só porque cabem no mesmo tamanho.
    const universoParaIA = rankeadas.slice(0, 20);
    const idsUniverso = new Set(universoParaIA.map(o => o.id));
    const restoNaoEnviado = rankeadas.filter(o => !idsUniverso.has(o.id));
    const { ordenados: curadas, parComposicao } = await curarComIA(universoParaIA, analise, dados);
    const rankeadasFinal = [...curadas, ...restoNaoEnviado];

    const sugestoes = rankeadasFinal.slice(0, 4);

    // ── Composição (2 obras, sempre do MESMO tamanho) ──
    // O PAR em si (quais duas obras) vem da IA (parComposicao) — ela é quem julga se as
    // duas combinam entre si. Aqui só resta a parte física: achar, dentro do que as duas
    // obras têm disponível, um tamanho IDÊNTICO pra ambas que não estoure o espaço que uma
    // composição pode ocupar (mesmo alvo de 55% da parede que uma obra sozinha usaria, com
    // vão real de 8cm entre elas). Se a IA não achou par nenhum coerente, ou o par que ela
    // escolheu não tem tamanho em comum que caiba, não força composição nessa simulação.
    const GAP_CM = 8;
    const paredeLnum = parseInt(parede_largura) || 0;
    const larguraAlvoComposicao = paredeLnum * 0.55;
    const alvoPorPeca = Math.max(20, (larguraAlvoComposicao - GAP_CM) / 2);

    let composicao = [];
    if(parComposicao){
      const [a1, a2] = parComposicao.obras;
      const or1 = String(a1.orientacao||'').toLowerCase();
      const or2 = String(a2.orientacao||'').toLowerCase();
      const ambasHorizontais = /horizontal|paisagem/.test(or1) && /horizontal|paisagem/.test(or2);
      const tamsA = a1._tamanhosDisponiveis || [];
      const tamsB = a2._tamanhosDisponiveis || [];
      const comuns = tamsA.filter(ta => tamsB.some(tb => tb.largura===ta.largura && tb.altura===ta.altura));
      if(!ambasHorizontais && comuns.length){
        const tamanhoEscolhido = comuns.slice().sort((x,y) => Math.abs(x.largura-alvoPorPeca) - Math.abs(y.largura-alvoPorPeca))[0];
        const larguraTotalReal = tamanhoEscolhido.largura*2 + GAP_CM;
        if(larguraTotalReal <= larguraAlvoComposicao * 1.15){
          composicao = [
            { ...a1, _melhorTamanho: tamanhoEscolhido, _motivos: [parComposicao.motivo] },
            { ...a2, _melhorTamanho: tamanhoEscolhido, _motivos: [parComposicao.motivo] }
          ];
        }
      }
    }

    // ── Variedade de escala entre as 3 sugestões ──
    // Nem toda sugestão precisa mirar os mesmos 55% da parede — uma parede de 3m também
    // comporta bem um quadro de 2m ou 2,25m. Em vez de as 3 sempre irem pro maior tamanho
    // possível (o que fica "chapado"/previsível), monta-se aqui um leque real de escalas:
    // uma opção grande (a que o ranking já calculou, ~55%), e pelo menos uma opção
    // deliberadamente menor — usando o MESMO catálogo de tamanhos oficiais de cada obra,
    // nunca inventando um tamanho novo.
    function escolherTamanhoParaAlvo(tamanhos, alvoLargura, alvoAltura){
      if(!tamanhos || !tamanhos.length) return null;
      return tamanhos.slice().sort((a,b)=>{
        const distA = Math.abs(a.largura-alvoLargura) + Math.abs(a.altura-alvoAltura);
        const distB = Math.abs(b.largura-alvoLargura) + Math.abs(b.altura-alvoAltura);
        return distA - distB;
      })[0];
    }
    const paredeAnum = parseInt(parede_altura) || 0;
    function comEscalaMenor(obra, percentual){
      if(!obra) return obra;
      const tam = escolherTamanhoParaAlvo(obra._tamanhosDisponiveis, paredeLnum*percentual, paredeAnum*percentual) || obra._melhorTamanho;
      return { ...obra, _melhorTamanho: tam };
    }

    const idsComposicao = new Set(composicao.map(o => o.id));
    const poolSolo = rankeadasFinal.filter(o => !idsComposicao.has(o.id));

    let grupos;
    if(composicao.length === 2){
      // 1ª sugestão = maior/protagonista (tamanho que o ranking já mirou, ~55%)
      // 2ª sugestão = a composição
      // 3ª sugestão = outra obra, mas em escala deliberadamente menor (~38%) — dá variedade
      grupos = [
        poolSolo[0] ? [poolSolo[0]] : [],
        composicao,
        poolSolo[1] ? [comEscalaMenor(poolSolo[1], 0.38)] : []
      ];
    } else {
      // Sem composição: 3 obras solo em 3 escalas diferentes de propósito — grande, média, pequena
      grupos = [
        poolSolo[0] ? [poolSolo[0]] : [],
        poolSolo[1] ? [comEscalaMenor(poolSolo[1], 0.46)] : [],
        poolSolo[2] ? [comEscalaMenor(poolSolo[2], 0.35)] : []
      ];
    }
    grupos = grupos.filter(g => g.length);

    // Marca d'água genérica (uma só, o código muda visualmente por obra no front se quiser evoluir depois)
    const watermark = gerarMarcaDagua('ALMARE');

    res.json({
      analise, grupos, watermark,
      foto_local,
      parede_largura: parseInt(parede_largura),
      parede_altura: parseInt(parede_altura)
    });
  }catch(e){
    console.error('Simulador:', e.message);
    res.json({ erro:'Erro ao processar: '+e.message });
  }
});

// Rota que devolve todas as obras (pra galeria de troca de obra no simulador)
app.get('/simulador/obras', authMembro, async(req,res)=>{
  try{
    await garantirTamanhos();
    const obras = await pool.query(`
      SELECT id, codigo, nome, colecao, formato_recomendado, orientacao,
             tamanhos_recomendados, imagem_preview
      FROM almare_obras WHERE ${OBRA_VISIVEL}
      ORDER BY colecao, nome`);
    const lista = obras.rows.map(o => {
      let tams = tamanhosOficiais(o.formato_recomendado, o.tamanhos_recomendados);
      const orient = String(o.orientacao||'').toLowerCase();
      if(/vertical|retrato/.test(orient)){
        const v = tams.filter(t => t.altura >= t.largura);
        if(v.length) tams = v;
      } else if(/horizontal|paisagem/.test(orient)){
        const h = tams.filter(t => t.largura >= t.altura);
        if(h.length) tams = h;
      }
      return {
        id: o.id, codigo: o.codigo, nome: o.nome, colecao: o.colecao,
        imagem_preview: o.imagem_preview, tamanhos: tams
      };
    });
    res.json({ obras: lista });
  }catch(e){
    res.json({ erro: e.message });
  }
});

// ── SALVAR / LISTAR / APAGAR SIMULAÇÕES ──
const DIAS_EXPIRACAO_SIM = 20;

// Limpa simulações expiradas (roda oportunisticamente quando alguém acessa)
async function limparSimulacoesExpiradas(){
  try{
    await pool.query(`DELETE FROM circulo_simulacoes WHERE criado_em < NOW() - INTERVAL '${DIAS_EXPIRACAO_SIM} days'`);
  }catch(e){ console.error('Limpeza simulacoes:', e.message); }
}

// Salvar uma simulação
app.post('/simulador/salvar', authMembro, async(req,res)=>{
  try{
    await limparSimulacoesExpiradas();
    const { nome, foto_local, parede_largura, parede_altura, analise, cards } = req.body;
    if(!nome || !nome.trim()) return res.json({ erro:'Dê um nome para a simulação.' });
    if(!foto_local || !cards) return res.json({ erro:'Dados da simulação incompletos.' });

    // Checa limite de 10
    const cont = await pool.query('SELECT COUNT(*) FROM circulo_simulacoes WHERE membro_id=$1', [req.membro.id]);
    if(parseInt(cont.rows[0].count) >= 10){
      return res.json({ erro:'Você atingiu o limite de 10 simulações salvas. Apague uma antes de salvar outra.' });
    }

    await pool.query(
      `INSERT INTO circulo_simulacoes (membro_id, nome, foto_local, parede_largura, parede_altura, cards_json, analise_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [req.membro.id, nome.trim(), foto_local, parseInt(parede_largura)||null, parseInt(parede_altura)||null, JSON.stringify(cards), JSON.stringify(analise||null)]
    );
    res.json({ ok:true });
  }catch(e){
    console.error('Salvar simulacao:', e.message);
    res.json({ erro:'Erro ao salvar: '+e.message });
  }
});

// Listar simulações salvas do membro
app.get('/simulador/salvas', authMembro, async(req,res)=>{
  try{
    await limparSimulacoesExpiradas();
    const r = await pool.query(
      `SELECT id, nome, criado_em, criado_em + INTERVAL '${DIAS_EXPIRACAO_SIM} days' AS expira_em
       FROM circulo_simulacoes WHERE membro_id=$1 ORDER BY criado_em DESC`, [req.membro.id]
    );
    res.json({ simulacoes: r.rows });
  }catch(e){ res.json({ erro:e.message }); }
});

// Abrir uma simulação salva (dados completos)
app.get('/simulador/salva/:id', authMembro, async(req,res)=>{
  try{
    const r = await pool.query('SELECT * FROM circulo_simulacoes WHERE id=$1 AND membro_id=$2', [req.params.id, req.membro.id]);
    if(!r.rows.length) return res.json({ erro:'Simulação não encontrada.' });
    const s = r.rows[0];
    res.json({
      nome: s.nome, foto_local: s.foto_local,
      parede_largura: s.parede_largura, parede_altura: s.parede_altura,
      analise: s.analise_json ? JSON.parse(s.analise_json) : null,
      cards: JSON.parse(s.cards_json)
    });
  }catch(e){ res.json({ erro:e.message }); }
});

// Apagar uma simulação
app.post('/simulador/salva/:id/apagar', authMembro, async(req,res)=>{
  try{
    await pool.query('DELETE FROM circulo_simulacoes WHERE id=$1 AND membro_id=$2', [req.params.id, req.membro.id]);
    res.json({ ok:true });
  }catch(e){ res.json({ erro:e.message }); }
});

// Tela: Minhas simulações
app.get('/simulador/minhas', authMembro, async(req,res)=>{
  const fRows=await pool.query(`SELECT f.slug FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id WHERE mf.membro_id=$1 AND mf.ativo=true`,[req.membro.id]);
  const slugs=fRows.rows.map(r=>r.slug);
  const navImpacto=slugs.some(s=>['embaixador','especificador','artista','colaborador'].includes(s))?'<a href="/meu-impacto" class="nav-link">Impacto</a>':'';
  res.send(html('Minhas simulações',`
    ${navBar('simulador', !!navImpacto, slugs.includes('especificador'))}
    <a href="/simulador" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-bottom:24px;">← Voltar ao simulador</a>
    <h2 style="font-size:28px;margin-bottom:8px;">Minhas simulações</h2>
    <p style="color:var(--muted);margin-bottom:32px;">Suas simulações salvas. Elas ficam disponíveis por 20 dias. Limite de 10 salvas.</p>
    <div id="lista-sim"><p style="color:var(--muted);">Carregando...</p></div>
    <script>
      async function carregarSalvas(){
        try{
          const r = await fetch('/simulador/salvas');
          const d = await r.json();
          if(d.erro){ document.getElementById('lista-sim').innerHTML='<div class="msg-erro">'+d.erro+'</div>'; return; }
          if(!d.simulacoes.length){ document.getElementById('lista-sim').innerHTML='<p style="color:var(--muted);">Nenhuma simulação salva ainda.</p>'; return; }
          let html='';
          d.simulacoes.forEach(s=>{
            const data = new Date(s.criado_em).toLocaleDateString('pt-BR');
            const exp = new Date(s.expira_em).toLocaleDateString('pt-BR');
            html+='<div class="card" style="margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;">';
            html+='<div><div style="font-family:\\'Cormorant Garamond\\',serif;font-size:20px;margin-bottom:4px;">'+s.nome+'</div>';
            html+='<div style="font-size:11px;color:var(--muted);">Criada em '+data+' · expira em '+exp+'</div></div>';
            html+='<div style="display:flex;gap:8px;">';
            html+='<a href="/simulador?abrir='+s.id+'" class="btn btn-primary" style="padding:8px 16px;font-size:10px;">Abrir</a>';
            html+='<button onclick="apagarSim('+s.id+')" class="btn btn-outline" style="padding:8px 16px;font-size:10px;">Apagar</button>';
            html+='</div></div>';
          });
          document.getElementById('lista-sim').innerHTML=html;
        }catch(e){ document.getElementById('lista-sim').innerHTML='<div class="msg-erro">Erro: '+e.message+'</div>'; }
      }
      async function apagarSim(id){
        if(!confirm('Apagar esta simulação?')) return;
        await fetch('/simulador/salva/'+id+'/apagar', {method:'POST'});
        carregarSalvas();
      }
      carregarSalvas();
    </script>
  `,true));
});




// ════════════════════════════════════════════════════════════════
// CARRINHO DE COMPRAS (checkout/pagamento vem na função 3)
// ════════════════════════════════════════════════════════════════
const MOLDURA_NOME = { preta:'Preta', carvalho:'Carvalho', aco_escovado:'Aço escovado' };

// Retorna os tamanhos de uma obra (com id sequencial pro select), respeitando orientação
async function tamanhosDaObra(obraId){
  await garantirTamanhos();
  const o = await pool.query(`SELECT formato_recomendado, tamanhos_recomendados, orientacao FROM almare_obras WHERE id=$1 AND ${OBRA_VISIVEL}`,[obraId]);
  if(!o.rows.length) return [];
  let tams = tamanhosOficiais(o.rows[0].formato_recomendado, o.rows[0].tamanhos_recomendados);
  const orient = String(o.rows[0].orientacao||'').toLowerCase();
  if(/vertical|retrato/.test(orient)){ const v=tams.filter(t=>t.altura>=t.largura); if(v.length) tams=v; }
  else if(/horizontal|paisagem/.test(orient)){ const h=tams.filter(t=>t.largura>=t.altura); if(h.length) tams=h; }
  // id derivado do próprio tamanho (120x120 -> 120120): incluir um tamanho novo na tabela nunca muda o id dos
  // outros. Antes era a posição na lista, e um tamanho novo no meio fazia o 150x150 virar o id do 120x120.
  return tams.map(t=>({ id:t.largura*1000+t.altura, label:t.label, largura:t.largura, altura:t.altura, preco:t.preco, recorte:!!t.recorte }));
}

async function pegarOuCriarCarrinho(membroId){
  let p = await pool.query(`SELECT * FROM circulo_pedidos WHERE membro_id=$1 AND status='CARRINHO' ORDER BY criado_em DESC LIMIT 1`,[membroId]);
  if(p.rows.length) return p.rows[0];
  const numero = 'C'+Date.now().toString(36).toUpperCase();
  const r = await pool.query(
    `INSERT INTO circulo_pedidos (numero,membro_id,status,total) VALUES ($1,$2,'CARRINHO',0) RETURNING *`,
    [numero, membroId]
  );
  return r.rows[0];
}

async function recalcularTotalCarrinho(pedidoId){
  const r = await pool.query('SELECT COALESCE(SUM(subtotal),0) as t FROM circulo_pedido_itens WHERE pedido_id=$1',[pedidoId]);
  await pool.query('UPDATE circulo_pedidos SET total=$1 WHERE id=$2',[r.rows[0].t, pedidoId]);
}

// Adicionar obra ao carrinho
// Adicionar ao carrinho direto do simulador — recebe uma ou mais peças (uma composição
// inteira de uma vez) e casa cada uma pelo tamanho real (largura×altura), não por um id
// que pode não corresponder entre o cálculo do simulador e o catálogo de compra.
app.post('/simulador/adicionar-ao-carrinho', authMembro, async(req,res)=>{
  try{
    const pecas = req.body.pecas || [];
    if(!pecas.length) return res.json({ erro:'Nenhuma peça pra adicionar.' });
    const pedido = await pegarOuCriarCarrinho(req.membro.id);
    let adicionadas = 0;
    for(const p of pecas){
      const obraId = parseInt(p.obra_id);
      if(!obraId || !MOLDURA_NOME[p.moldura]) continue;
      const tamanhos = await tamanhosDaObra(obraId);
      const tamanho = tamanhos.find(t => t.largura===p.largura && t.altura===p.altura);
      if(!tamanho) continue; // pula peça sem tamanho correspondente, não trava as outras
      const subtotal = Math.round(tamanho.preco*100)/100;
      await pool.query(
        `INSERT INTO circulo_pedido_itens (pedido_id,obra_id,obra_link_id,tamanho_id,tamanho_label,largura,altura,moldura,quantidade,preco_unitario,subtotal)
         VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,1,$8,$9)`,
        [pedido.id, obraId, tamanho.id, tamanho.label, tamanho.largura, tamanho.altura, p.moldura, tamanho.preco, subtotal]
      );
      adicionadas++;
    }
    if(!adicionadas) return res.json({ erro:'Não foi possível adicionar essas peças ao carrinho.' });
    await recalcularTotalCarrinho(pedido.id);
    res.json({ ok:true, adicionadas });
  }catch(e){
    res.json({ erro: e.message });
  }
});

// Visitante: a escolha vai pro carrinho do navegador (conta só pra fechar o pedido)
async function adicionarCarrinhoVisitante(req, res){
  try{
    const obraId = parseInt(req.params.obraId);
    const { tamanho_id, moldura, codigo_indicacao } = req.body;
    const quantidade = Math.max(1, Math.min(20, parseInt(req.body.quantidade)||1));
    const tamanho = (await tamanhosDaObra(obraId)).find(t=>t.id===parseInt(tamanho_id));
    if(!tamanho || !MOLDURA_NOME[moldura]) return res.redirect('/catalogo');
    const itens = lerCarrinhoVisitante(req);
    if(itens.length >= 20) return res.redirect('/carrinho');
    itens.push({ o: obraId, t: tamanho.id, m: moldura, q: quantidade, r: codigo_indicacao ? String(codigo_indicacao).slice(0,40) : undefined });
    gravarCarrinhoVisitante(res, itens, req);
    res.redirect('/carrinho');
  }catch(e){ res.send(html('Erro',`<div class="container-sm"><div class="msg-erro">${esc(e.message)}</div></div>`)); }
}

app.post('/comprar/:obraId/adicionar', membroOuVisitante(adicionarCarrinhoVisitante), async(req,res)=>{
  const obraId = parseInt(req.params.obraId);
  const { tamanho_id, moldura, codigo_indicacao } = req.body;
  const quantidade = Math.max(1, Math.min(20, parseInt(req.body.quantidade)||1));
  try{
    const tamanhos = await tamanhosDaObra(obraId);
    const tamanho = tamanhos.find(t=>t.id===parseInt(tamanho_id));
    if(!tamanho || !MOLDURA_NOME[moldura]) return res.redirect('/catalogo');

    let obraLinkId = null;
    if(codigo_indicacao){
      const link = await pool.query('SELECT id FROM circulo_obra_links WHERE codigo=$1',[codigo_indicacao]);
      if(link.rows.length) obraLinkId = link.rows[0].id;
    }
    const pedido = await pegarOuCriarCarrinho(req.membro.id);
    const subtotal = Math.round(tamanho.preco*quantidade*100)/100;
    await pool.query(
      `INSERT INTO circulo_pedido_itens (pedido_id,obra_id,obra_link_id,tamanho_id,tamanho_label,largura,altura,moldura,quantidade,preco_unitario,subtotal)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [pedido.id,obraId,obraLinkId,tamanho.id,tamanho.label,tamanho.largura,tamanho.altura,moldura,quantidade,tamanho.preco,subtotal]
    );
    await recalcularTotalCarrinho(pedido.id);
    res.redirect('/carrinho');
  }catch(e){
    res.send(html('Erro',`<div class="container-sm"><div class="msg-erro">${esc(e.message)}</div></div>`,true));
  }
});

// Ver o carrinho
// ─── MEUS PEDIDOS — histórico de pedidos (feitos por mim ou pra mim), pagos ou não ──
app.get('/meus-pedidos', authMembro, async(req,res)=>{
  const fRows = await pool.query(`SELECT f.slug FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id WHERE mf.membro_id=$1 AND mf.ativo=true`,[req.membro.id]);
  const slugs = fRows.rows.map(r=>r.slug);
  const temImpacto = slugs.some(s=>['embaixador','especificador','artista','colaborador'].includes(s));
  const ehEspec = slugs.includes('especificador');

  const r = await pool.query(`
    SELECT p.id, p.numero, p.status, p.total, p.criado_em, p.membro_id, p.cliente_membro_id, p.lancado_admin,
           m.nome as membro_nome, c.nome as cliente_nome, c.documento as cliente_documento
    FROM circulo_pedidos p
    LEFT JOIN circulo_membros m ON m.id = p.membro_id
    LEFT JOIN circulo_membros c ON c.id = p.cliente_membro_id
    WHERE (p.membro_id = $1 OR p.cliente_membro_id = $1) AND p.status <> 'CARRINHO'
    ORDER BY p.criado_em DESC`, [req.membro.id]);

  const idsPedidos = r.rows.map(p=>p.id);
  let itensPorPedido = {};
  if(idsPedidos.length){
    const itensRes = await pool.query(`
      SELECT pi.pedido_id, o.nome as obra_nome, o.imagem_preview, pi.tamanho_label, pi.moldura, pi.quantidade
      FROM circulo_pedido_itens pi JOIN almare_obras o ON o.id = pi.obra_id
      WHERE pi.pedido_id = ANY($1) ORDER BY pi.criado_em`, [idsPedidos]);
    itensRes.rows.forEach(it=>{
      if(!itensPorPedido[it.pedido_id]) itensPorPedido[it.pedido_id] = [];
      itensPorPedido[it.pedido_id].push(it);
    });
  }

  const statusInfo = {
    AGUARDANDO_PAGAMENTO: { label:'Aguardando pagamento', cor:'var(--gold)' },
    PAGO: { label:'Pago', cor:'#4caf6a' },
    CANCELADO: { label:'Cancelado', cor:'#e77' },
  };
  const nomesMoldura = {preta:'Preta', carvalho:'Carvalho', aco_escovado:'Aço escovado'};

  const linhas = r.rows.map(p=>{
    const info = statusInfo[p.status] || { label:p.status, cor:'var(--muted)' };
    const data = new Date(p.criado_em).toLocaleDateString('pt-BR');
    const itens = itensPorPedido[p.id] || [];
    const obrasTexto = itens.map(it=>it.obra_nome).join(', ');
    const itensDetalhe = itens.map(it=>
      `<div style="display:flex;align-items:center;gap:8px;padding:4px 0;">
        <div style="width:26px;height:26px;border-radius:3px;overflow:hidden;background:#0d0d0d;flex-shrink:0;">
          ${it.imagem_preview?`<img src="${esc(it.imagem_preview)}" style="width:100%;height:100%;object-fit:cover;">`:''}
        </div>
        <div style="font-size:12px;color:var(--muted);">${esc(it.obra_nome)} · ${esc(it.tamanho_label||'')} · ${esc(nomesMoldura[it.moldura]||it.moldura||'')}${it.quantidade>1?' · Qtd '+it.quantidade:''}</div>
      </div>`
    ).join('');

    return `
      <div class="card" style="margin-bottom:12px;" data-busca="${esc((p.numero+' '+(p.cliente_nome||'')+' '+(p.membro_nome||'')+' '+obrasTexto).toLowerCase())}" data-status="${esc(p.status)}">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;margin-bottom:10px;">
          <div>
            <div style="font-family:'Cormorant Garamond',serif;font-size:18px;margin-bottom:2px;">Pedido ${esc(p.numero)}</div>
            <div style="font-size:12px;color:var(--muted);">${data}</div>
          </div>
          <div style="display:flex;align-items:center;gap:16px;">
            <span style="font-size:12px;color:${info.cor};font-weight:600;">${info.label}</span>
            <span style="font-family:'Cormorant Garamond',serif;font-size:20px;color:var(--gold);">R$ ${parseFloat(p.total).toLocaleString('pt-BR',{minimumFractionDigits:2})}</span>
          </div>
        </div>
        <div style="border-top:1px solid var(--border);padding-top:10px;">
          ${itensDetalhe || '<div style="font-size:12px;color:var(--muted);">Sem itens.</div>'}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:12px;color:var(--muted);margin-top:10px;padding-top:10px;border-top:1px solid var(--border);">
          <div><span style="text-transform:uppercase;letter-spacing:.05em;">Cliente:</span> ${esc(p.cliente_nome||'—')}${p.cliente_documento?' · '+esc(p.cliente_documento):''}</div>
          <div><span style="text-transform:uppercase;letter-spacing:.05em;">Processado por:</span> ${esc(p.membro_nome||'—')}</div>
        </div>
        ${p.status === 'AGUARDANDO_PAGAMENTO' ? `
          <div style="display:flex;gap:8px;margin-top:14px;">
            <a href="/pedido-interno/${p.id}/pagar" class="btn btn-primary" style="flex:1;">Pagar agora</a>
            ${p.lancado_admin ? '' : `<button type="button" onclick="editarPedido(${p.id})" class="btn btn-outline">Editar</button>
            <button type="button" onclick="cancelarPedido(${p.id})" class="btn btn-outline" style="color:#e77;border-color:#e77;">Cancelar</button>`}
          </div>` : ''}
      </div>`;
  }).join('');

  res.send(html('Meus Pedidos',`
    ${navBar('pedidos', temImpacto, ehEspec)}
    <h2 style="font-size:28px;margin-bottom:8px;">Meus Pedidos</h2>
    <p style="color:var(--muted);margin-bottom:24px;">Pedidos que você fez ou que foram faturados em seu nome.</p>
    <div class="field" style="margin-bottom:14px;">
      <input type="text" id="busca-pedidos" placeholder="Buscar por número, cliente ou obra..." oninput="filtrarPedidos()">
    </div>
    <div style="display:flex;gap:8px;margin-bottom:24px;flex-wrap:wrap;">
      <button type="button" onclick="filtrarStatus('TODOS', this)" class="btn btn-outline filtro-status" style="padding:8px 16px;font-size:11px;">Todos</button>
      <button type="button" onclick="filtrarStatus('PADRAO', this)" class="btn btn-outline filtro-status ativo" style="padding:8px 16px;font-size:11px;border-color:var(--gold);color:var(--gold);">Ativos</button>
      <button type="button" onclick="filtrarStatus('AGUARDANDO_PAGAMENTO', this)" class="btn btn-outline filtro-status" style="padding:8px 16px;font-size:11px;">Aguardando pagamento</button>
      <button type="button" onclick="filtrarStatus('PAGO', this)" class="btn btn-outline filtro-status" style="padding:8px 16px;font-size:11px;">Pagos</button>
      <button type="button" onclick="filtrarStatus('CANCELADO', this)" class="btn btn-outline filtro-status" style="padding:8px 16px;font-size:11px;">Cancelados</button>
    </div>
    <div id="lista-pedidos">
      ${linhas || '<div class="card" style="text-align:center;padding:48px 24px;"><p style="color:var(--muted);">Nenhum pedido ainda.</p></div>'}
    </div>
    <script>
      // "Ativos" (padrão) esconde cancelados — só aparecem se escolher "Todos" ou "Cancelados" direto.
      let STATUS_ATIVO = 'PADRAO';
      function filtrarStatus(status, btn){
        STATUS_ATIVO = status;
        document.querySelectorAll('.filtro-status').forEach(b=>{ b.style.borderColor='var(--border)'; b.style.color='var(--text)'; });
        btn.style.borderColor = 'var(--gold)'; btn.style.color = 'var(--gold)';
        filtrarPedidos();
      }
      function filtrarPedidos(){
        const termo = document.getElementById('busca-pedidos').value.toLowerCase();
        document.querySelectorAll('#lista-pedidos [data-busca]').forEach(el=>{
          const bateBusca = el.dataset.busca.includes(termo);
          let bateStatus;
          if(STATUS_ATIVO === 'TODOS') bateStatus = true;
          else if(STATUS_ATIVO === 'PADRAO') bateStatus = el.dataset.status !== 'CANCELADO';
          else bateStatus = el.dataset.status === STATUS_ATIVO;
          el.style.display = (bateBusca && bateStatus) ? '' : 'none';
        });
      }
      async function cancelarPedido(id){
        if(!confirm('Cancelar este pedido? Isso não pode ser desfeito.')) return;
        try{
          const r = await fetch('/pedido-interno/'+id+'/cancelar', { method:'POST' });
          const d = await r.json();
          if(d.erro){ alert(d.erro); return; }
          location.reload();
        }catch(e){ alert('Erro ao cancelar pedido.'); }
      }
      async function editarPedido(id){
        if(!confirm('Reabrir este pedido para edição? A cobrança pendente será descartada e uma nova será gerada quando você finalizar de novo.')) return;
        try{
          const r = await fetch('/pedido-interno/'+id+'/reabrir', { method:'POST' });
          const d = await r.json();
          if(d.erro){ alert(d.erro); return; }
          window.location.href = '/carrinho';
        }catch(e){ alert('Erro ao reabrir pedido.'); }
      }
    </script>
  `,true));
});

async function carrinhoVisitante(req, res){
  const itens = lerCarrinhoVisitante(req);
  const linhas = []; let total = 0;
  for(let i=0;i<itens.length;i++){
    const it = itens[i];
    const o = await pool.query(`SELECT id,nome,imagem_preview FROM almare_obras WHERE id=$1 AND ${OBRA_VISIVEL}`,[parseInt(it.o)]);
    const t = o.rows.length ? (await tamanhosDaObra(o.rows[0].id)).find(x=>x.id===parseInt(it.t)) : null;
    if(!o.rows.length || !t || !MOLDURA_NOME[it.m]) continue;
    const q = Math.max(1, Math.min(20, parseInt(it.q)||1));
    const sub = t.preco*q; total += sub;
    linhas.push(`
    <div style="display:flex;align-items:center;gap:16px;padding:16px 0;border-bottom:1px solid var(--border);">
      <div style="width:64px;height:64px;border-radius:4px;overflow:hidden;background:#0d0d0d;flex-shrink:0;">
        ${o.rows[0].imagem_preview?`<img src="${esc(o.rows[0].imagem_preview)}" style="width:100%;height:100%;object-fit:cover;">`:''}
      </div>
      <div style="flex:1;">
        <div style="font-family:'Cormorant Garamond',serif;font-size:17px;">${esc(o.rows[0].nome)}</div>
        <div style="font-size:12px;color:var(--muted);">${esc(t.label)} · Moldura ${esc(MOLDURA_NOME[it.m])} · Qtd ${q}</div>
        <div style="font-size:13px;color:var(--gold);margin-top:2px;">R$ ${sub.toFixed(2).replace('.',',')}</div>
      </div>
      <form method="POST" action="/carrinho/visitante/${i}/remover"><button class="btn btn-outline" style="padding:6px 12px;font-size:10px;">Remover</button></form>
    </div>`);
  }
  const corpo = linhas.length ? `
    <div class="card">${linhas.join('')}
      <div style="display:flex;justify-content:space-between;align-items:center;padding-top:18px;">
        <span style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);">Total</span>
        <span style="font-size:22px;color:var(--gold);">R$ ${total.toFixed(2).replace('.',',')}</span>
      </div>
    </div>
    <div class="card" style="margin-top:20px;border-color:rgba(201,169,110,.35);">
      <div style="font-family:'Cormorant Garamond',serif;font-size:22px;margin-bottom:8px;">Fechar o pedido</div>
      <p style="color:#ccc;font-size:13px;line-height:1.7;margin-bottom:18px;">Para fechar o pedido, entre na sua conta ou faça parte do Círculo. Seu carrinho continua guardado e vai junto.</p>
      <div style="display:flex;gap:12px;flex-wrap:wrap;">
        <a href="/login?voltar=%2Fcarrinho" class="btn btn-primary">Entrar e fechar o pedido</a>
        <a href="/convite/geral" class="btn btn-outline">Fazer parte do Círculo</a>
      </div>
    </div>
    <a href="/catalogo" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-top:20px;">← Continuar vendo obras</a>`
  : `<div class="card" style="text-align:center;padding:48px 24px;"><p style="color:var(--muted);margin-bottom:20px;">Seu carrinho está vazio.</p><a href="/catalogo" class="btn btn-primary">Ver as obras</a></div>`;
  res.send(html('Carrinho', `${navVisitante('carrinho', req)}<h2 style="font-size:28px;margin-bottom:16px;">Seu carrinho</h2>${corpo}`));
}
app.post('/carrinho/visitante/:idx/remover', (req,res)=>{
  const itens = lerCarrinhoVisitante(req);
  const i = parseInt(req.params.idx);
  if(i >= 0 && i < itens.length){ itens.splice(i, 1); gravarCarrinhoVisitante(res, itens, req); }
  res.redirect('/carrinho');
});

app.get('/carrinho', membroOuVisitante(carrinhoVisitante), async(req,res)=>{
  const pedidoRes = await pool.query(`SELECT * FROM circulo_pedidos WHERE membro_id=$1 AND status='CARRINHO' ORDER BY criado_em DESC LIMIT 1`,[req.membro.id]);
  const navBarHtml = navBar('carrinho', await temFuncaoComImpacto(req.membro.id), await ehEspecificador(req.membro.id));
  if(!pedidoRes.rows.length){
    return res.send(html('Carrinho',`${navBarHtml}<h2 style="font-size:28px;margin-bottom:16px;">Seu carrinho</h2><div class="card" style="text-align:center;padding:48px 24px;"><p style="color:var(--muted);margin-bottom:20px;">Seu carrinho está vazio.</p><a href="/catalogo" class="btn btn-primary">Ver obras no catálogo</a></div>`,true));
  }
  const p = pedidoRes.rows[0];
  const itens = await pool.query(`
    SELECT pi.*, o.nome as obra_nome, o.imagem_preview
    FROM circulo_pedido_itens pi JOIN almare_obras o ON o.id=pi.obra_id
    WHERE pi.pedido_id=$1 ORDER BY pi.criado_em`, [p.id]);

  const linhas = itens.rows.map(it=>`
    <div style="display:flex;align-items:center;gap:16px;padding:16px 0;border-bottom:1px solid var(--border);">
      <div style="width:64px;height:64px;border-radius:4px;overflow:hidden;background:#0d0d0d;flex-shrink:0;">
        ${it.imagem_preview?`<img src="${esc(it.imagem_preview)}" style="width:100%;height:100%;object-fit:cover;">`:''}
      </div>
      <div style="flex:1;">
        <div style="font-family:'Cormorant Garamond',serif;font-size:17px;">${esc(it.obra_nome)}</div>
        <div style="font-size:12px;color:var(--muted);">${esc(it.tamanho_label)} · Moldura ${esc(MOLDURA_NOME[it.moldura]||it.moldura)} · Qtd ${it.quantidade}</div>
        <div style="font-size:13px;color:var(--gold);margin-top:2px;">R$ ${parseFloat(it.subtotal).toFixed(2).replace('.',',')}</div>
      </div>
      <form method="POST" action="/carrinho/${it.id}/remover"><button class="btn btn-outline" style="padding:6px 12px;font-size:10px;">Remover</button></form>
    </div>`).join('');

  // Cliente já vinculado a este pedido? Mostra os dados que confirmam a identidade dele.
  let clienteBox = `
    <div id="cliente-confirmado" style="display:none;padding:16px;background:rgba(46,204,113,.06);border:1px solid rgba(46,204,113,.25);border-radius:4px;margin-bottom:16px;">
      <div style="font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--success);margin-bottom:8px;">✓ Cliente deste pedido — a obra será faturada e registrada no nome dele</div>
      <div id="cliente-confirmado-dados" style="font-size:15px;margin-bottom:12px;"></div>
      <button type="button" onclick="trocarCliente()" class="btn btn-outline" style="padding:6px 12px;font-size:10px;">Trocar cliente</button>
    </div>`;

  let clienteInicialScript = '';
  if(p.cliente_membro_id){
    const cliente = await pool.query('SELECT id,nome,documento,cidade,estado FROM circulo_membros WHERE id=$1',[p.cliente_membro_id]);
    if(cliente.rows.length){
      const c = cliente.rows[0];
      clienteInicialScript = `mostrarClienteConfirmado(${JSON.stringify({id:c.id,nome:c.nome,documento:c.documento,cidade:c.cidade,estado:c.estado})});`;
    }
  }

  res.send(html('Carrinho',`
    ${navBarHtml}
    <h2 style="font-size:28px;margin-bottom:24px;">Seu carrinho</h2>
    <div class="card" style="margin-bottom:20px;">
      ${linhas}
      <div style="display:flex;justify-content:space-between;align-items:center;padding-top:20px;margin-top:8px;border-top:1px solid var(--border);">
        <span style="font-size:14px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);">Total</span>
        <span style="font-family:'Cormorant Garamond',serif;font-size:28px;color:var(--gold);">R$ ${parseFloat(p.total).toFixed(2).replace('.',',')}</span>
      </div>
    </div>
    <a href="/catalogo" class="btn btn-outline btn-full" style="margin-bottom:20px;">+ Adicionar outra obra</a>

    <div class="card" style="margin-bottom:20px;">
      <h3 style="font-size:18px;margin-bottom:6px;">Cliente do pedido</h3>
      <p style="color:var(--muted);font-size:13px;margin-bottom:16px;">Quem vai ficar com a obra. Mesmo que seja você mesmo comprando, informe seus dados aqui. O cliente precisa ser membro do Círculo.</p>
      ${clienteBox}
      <div id="busca-cliente-area">
        <div class="field">
          <label>Nome ou CPF/CNPJ do cliente</label>
          <div style="display:flex;gap:8px;">
            <input type="text" id="termo-cliente" placeholder="Digite o nome ou CPF/CNPJ" style="flex:1;">
            <button type="button" onclick="buscarCliente()" class="btn btn-outline" style="white-space:nowrap;">Buscar</button>
          </div>
        </div>
        <div id="resultado-busca-cliente" style="margin-top:12px;"></div>
      </div>
    </div>

    <div class="card">
      <h3 style="font-size:18px;margin-bottom:16px;">Finalizar compra</h3>
      ${p.cliente_membro_id
        ? `<a href="/carrinho/finalizar" class="btn btn-primary btn-full">Ir para o pagamento</a>`
        : `<p style="color:var(--muted);font-size:13px;margin-bottom:16px;">Vincule um cliente ao pedido acima antes de continuar.</p><button class="btn btn-primary btn-full" disabled style="opacity:.5;cursor:not-allowed;">Ir para o pagamento</button>`
      }
    </div>

    <script>
      function mostrarClienteConfirmado(c){
        const linhaDoc = c.documento ? ' · '+c.documento : '';
        const linhaCidade = (c.cidade ? ' · '+c.cidade+(c.estado?'/'+c.estado:'') : '');
        document.getElementById('cliente-confirmado-dados').innerHTML = '<strong>'+c.nome+'</strong>'+linhaDoc+linhaCidade;
        document.getElementById('cliente-confirmado').style.display = 'block';
        document.getElementById('busca-cliente-area').style.display = 'none';
      }
      function trocarCliente(){
        document.getElementById('cliente-confirmado').style.display = 'none';
        document.getElementById('busca-cliente-area').style.display = 'block';
        document.getElementById('resultado-busca-cliente').innerHTML = '';
        document.getElementById('termo-cliente').value = '';
      }
      async function buscarCliente(){
        const termo = document.getElementById('termo-cliente').value.trim();
        const areaResultado = document.getElementById('resultado-busca-cliente');
        if(!termo){ areaResultado.innerHTML='<div class="msg-erro">Digite o nome ou CPF/CNPJ.</div>'; return; }
        areaResultado.innerHTML = '<p style="color:var(--muted);font-size:13px;">Buscando...</p>';
        try{
          const r = await fetch('/carrinho/buscar-cliente?termo='+encodeURIComponent(termo));
          const d = await r.json();
          if(!d.resultados || !d.resultados.length){
            areaResultado.innerHTML = '<div class="msg-info">Nenhum membro encontrado com esse nome/CPF. O cliente precisa se cadastrar no Círculo primeiro. <a href="/convite">Enviar convite</a></div>';
            return;
          }
          let htmlLista = '';
          d.resultados.forEach(c=>{
            const linhaDoc = c.documento ? c.documento : 'sem CPF/CNPJ cadastrado';
            const linhaCidade = c.cidade ? (c.cidade+(c.estado?'/'+c.estado:'')) : '';
            htmlLista += '<div style="display:flex;justify-content:space-between;align-items:center;padding:14px;border:1px solid var(--border);border-radius:4px;margin-bottom:8px;">';
            htmlLista += '<div><div style="font-size:15px;margin-bottom:2px;">'+c.nome+'</div><div style="font-size:12px;color:var(--muted);">'+linhaDoc+(linhaCidade?' · '+linhaCidade:'')+'</div></div>';
            htmlLista += '<button onclick=\\'selecionarCliente('+JSON.stringify(c)+')\\' class="btn btn-primary" style="padding:8px 16px;font-size:11px;">Selecionar</button>';
            htmlLista += '</div>';
          });
          areaResultado.innerHTML = htmlLista;
        }catch(e){ areaResultado.innerHTML = '<div class="msg-erro">Erro ao buscar.</div>'; }
      }
      async function selecionarCliente(c){
        try{
          await fetch('/carrinho/definir-cliente', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ cliente_membro_id: c.id }) });
          location.reload();
        }catch(e){ alert('Erro ao vincular cliente.'); }
      }
      ${clienteInicialScript}
    </script>
  `,true));
});

// Busca membros por nome OU CPF/CNPJ (para identificar e vincular como cliente do pedido)
app.get('/carrinho/buscar-cliente', authMembro, async(req,res)=>{
  const termo = String(req.query.termo||'').trim();
  if(!termo) return res.json({ resultados:[] });
  const soDigitos = termo.replace(/\D/g,'');
  let r;
  if(soDigitos.length >= 5){
    // parece CPF/CNPJ — busca por documento (ignorando pontuação) OU nome, o que vier
    r = await pool.query(
      `SELECT id,nome,documento,cidade,estado FROM circulo_membros
       WHERE regexp_replace(COALESCE(documento,''),'\\D','','g') LIKE $1 OR nome ILIKE $2
       LIMIT 8`,
      ['%'+soDigitos+'%', '%'+termo+'%']
    );
  } else {
    r = await pool.query(
      `SELECT id,nome,documento,cidade,estado FROM circulo_membros WHERE nome ILIKE $1 LIMIT 8`,
      ['%'+termo+'%']
    );
  }
  res.json({ resultados: r.rows.map(c=>({ id:c.id, nome:esc(c.nome), documento:c.documento||'', cidade:c.cidade||'', estado:c.estado||'' })) });
});

// Vincula o cliente (membro) ao pedido/carrinho atual
app.post('/carrinho/definir-cliente', authMembro, async(req,res)=>{
  try{
    const { cliente_membro_id } = req.body;
    // Busca o pedido mais recente do membro que ainda pode receber cliente (carrinho aberto
    // ou aguardando pagamento) — nunca um pedido antigo/esquecido de uma tentativa anterior.
    const pedido = await pool.query(
      `SELECT id, cliente_membro_id FROM circulo_pedidos WHERE membro_id=$1 AND lancado_admin IS NOT TRUE AND status IN ('CARRINHO','AGUARDANDO_PAGAMENTO') ORDER BY criado_em DESC LIMIT 1`,
      [req.membro.id]
    );
    if(!pedido.rows.length) return res.json({ erro:'Carrinho não encontrado.' });
    const pedidoId = pedido.rows[0].id;
    const clienteMudou = pedido.rows[0].cliente_membro_id !== parseInt(cliente_membro_id);

    if(clienteMudou){
      // O cliente mudou — qualquer cobrança já gerada era pro cliente ANTERIOR e não vale
      // mais. Limpa tudo e volta pro status de carrinho, forçando gerar uma cobrança nova
      // na próxima vez que a pessoa for pro pagamento.
      await pool.query(
        `UPDATE circulo_pedidos SET cliente_membro_id=$1, checkout_url=NULL, link_publico=NULL, status='CARRINHO' WHERE id=$2`,
        [cliente_membro_id, pedidoId]
      );
    } else {
      await pool.query('UPDATE circulo_pedidos SET cliente_membro_id=$1 WHERE id=$2',[cliente_membro_id, pedidoId]);
    }
    res.json({ ok:true });
  }catch(e){ res.json({ erro:e.message }); }
});


// Remover item do carrinho
app.post('/carrinho/:itemId/remover', authMembro, async(req,res)=>{
  const item = await pool.query(`SELECT pi.*, p.membro_id FROM circulo_pedido_itens pi JOIN circulo_pedidos p ON p.id=pi.pedido_id WHERE pi.id=$1`,[req.params.itemId]);
  if(item.rows.length && item.rows[0].membro_id===req.membro.id){
    const pedidoId = item.rows[0].pedido_id;
    await pool.query('DELETE FROM circulo_pedido_itens WHERE id=$1',[req.params.itemId]);
    const restantes = await pool.query('SELECT COUNT(*) as n FROM circulo_pedido_itens WHERE pedido_id=$1',[pedidoId]);
    if(parseInt(restantes.rows[0].n)===0) await pool.query('DELETE FROM circulo_pedidos WHERE id=$1',[pedidoId]);
    else await recalcularTotalCarrinho(pedidoId);
  }
  res.redirect('/carrinho');
});


// ════════════════════════════════════════════════════════════════
// FUNÇÃO 3 — CHECKOUT E PAGAMENTO (InfinitePay)
// ════════════════════════════════════════════════════════════════
const infinitepay = require('./infinitepay');

// Gera um link público único para o pedido (usado quando o cliente vai pagar sozinho)
async function garantirLinkPublico(pedidoId){
  const r = await pool.query('SELECT link_publico FROM circulo_pedidos WHERE id=$1',[pedidoId]);
  if(r.rows[0] && r.rows[0].link_publico) return r.rows[0].link_publico;
  const token = crypto.randomBytes(8).toString('hex');
  await pool.query('UPDATE circulo_pedidos SET link_publico=$1 WHERE id=$2',[token, pedidoId]);
  return token;
}

// Cria o link de pagamento da InfinitePay pro pedido e devolve a URL. O cliente escolhe PIX ou cartão
// na página deles. origem: 'membro' (quem monta o pedido paga) ou 'publico' (o cliente abriu o link
// público) — só muda pra onde a pessoa volta depois de pagar. A fatura continua em nome do CLIENTE FINAL.
async function criarCheckoutPedido(pedidoId, origem){
  const pRes = await pool.query('SELECT * FROM circulo_pedidos WHERE id=$1',[pedidoId]);
  const p = pRes.rows[0];
  if(!p) throw new Error('Pedido não encontrado.');
  if(!p.cliente_membro_id) throw new Error('Vincule um cliente ao pedido antes de gerar o pagamento.');
  if(p.status === 'PAGO') throw new Error('Este pedido já foi pago.');
  if(!['CARRINHO','AGUARDANDO_PAGAMENTO'].includes(p.status)) throw new Error('Este pedido não pode mais ser pago.');
  if(!(parseFloat(p.total) > 0)) throw new Error('O pedido está sem valor.');

  const cRes = await pool.query('SELECT nome, email, telefone, celular FROM circulo_membros WHERE id=$1',[p.cliente_membro_id]);
  const cliente = cRes.rows[0] || {};
  const itens = await pool.query(
    `SELECT pi.*, o.nome AS obra_nome FROM circulo_pedido_itens pi JOIN almare_obras o ON o.id=pi.obra_id WHERE pi.pedido_id=$1 ORDER BY pi.criado_em`,
    [pedidoId]
  );

  let retorno;
  if(origem === 'publico'){
    const token = await garantirLinkPublico(pedidoId);
    retorno = BASE_URL + '/pedido/' + token + '/retorno';
  } else {
    retorno = BASE_URL + '/pedido-interno/' + pedidoId + '/retorno';
  }

  const { url } = await infinitepay.criarLinkCheckout({
    orderNsu: 'circulo-' + p.id,
    numero: p.numero,
    total: p.total,
    itens: itens.rows.map(it => ({
      descricao: it.obra_nome + ' — ' + (it.tamanho_label || '') + ' — Moldura ' + (MOLDURA_NOME[it.moldura] || it.moldura) + (it.quantidade > 1 ? ' (x' + it.quantidade + ')' : ''),
      subtotal: it.subtotal
    })),
    cliente: { nome: cliente.nome, email: cliente.email, fone: cliente.celular || cliente.telefone },
    redirectUrl: retorno,
    webhookUrl: infinitepay.urlWebhook(ENDERECO_TECNICO, '/webhook/infinitepay')
  });

  await pool.query(
    `UPDATE circulo_pedidos SET checkout_url=$1, status='AGUARDANDO_PAGAMENTO' WHERE id=$2 AND status IN ('CARRINHO','AGUARDANDO_PAGAMENTO')`,
    [url, p.id]
  );
  return url;
}

// ÚNICO ponto que marca um pedido como PAGO (webhook, retorno do cliente e confirmação manual do admin).
// Atômico e idempotente: o UPDATE só pega pedidos AGUARDANDO_PAGAMENTO, então aviso repetido ou webhook +
// retorno ao mesmo tempo nunca duplicam Bling nem cashback. Uma mesma transação nunca libera dois pedidos.
async function confirmarPagamentoPedido(pedidoId, info){
  info = info || {};
  let upd;
  try{
    upd = await pool.query(
      `UPDATE circulo_pedidos
          SET status='PAGO', metodo_pagamento=COALESCE($2, metodo_pagamento),
              pagamento_transacao_nsu=$3, pagamento_recibo_url=$4, pagamento_valor_pago=$5,
              pagamento_parcelas=$6, pagamento_origem=$7, pago_em=NOW()
        WHERE id=$1 AND status='AGUARDANDO_PAGAMENTO'
        RETURNING id, numero`,
      [pedidoId, info.metodo || null, info.transacaoNsu || null, info.reciboUrl || null,
       info.valorPago != null ? info.valorPago : null, info.parcelas != null ? info.parcelas : null, info.origem || null]
    );
  }catch(e){
    if(e.code === '23505'){
      console.error('[PAGAMENTO] ATENÇÃO: a transação ' + info.transacaoNsu + ' já foi usada em outro pedido. Pedido ' + pedidoId + ' NÃO foi liberado.');
      return { processado:false, duplicado:true };
    }
    throw e;
  }
  if(!upd.rows.length){
    const a = await pool.query('SELECT status FROM circulo_pedidos WHERE id=$1',[pedidoId]);
    const st = a.rows[0] && a.rows[0].status;
    if(st === 'CANCELADO' || st === 'CARRINHO'){
      console.error('[PAGAMENTO] ATENÇÃO: pagamento recebido para pedido ' + pedidoId + ' com status ' + st + ' — precisa de análise/estorno manual no app da InfinitePay.');
    }
    return { processado:false, statusAtual: st || null };
  }
  console.log('[PAGAMENTO] Pedido ' + upd.rows[0].numero + ' marcado como PAGO via ' + (info.origem || '?'));
  sincronizarPedidoBlingSeguro(pedidoId); // não bloqueia a resposta
  concederBonusPedido(pedidoId);
  return { processado:true };
}

// Cliente voltou da InfinitePay: a URL traz transaction_nsu e slug. Confere na InfinitePay e libera na hora,
// sem depender do webhook chegar primeiro. Se o webhook já liberou, só responde "pago".
async function confirmarRetornoPagamento(pedidoId, q){
  q = q || {};
  const r = await pool.query('SELECT id, numero, status, total FROM circulo_pedidos WHERE id=$1',[pedidoId]);
  const p = r.rows[0];
  if(!p) return { pago:false, naoEncontrado:true };
  if(p.status === 'PAGO') return { pago:true };
  if(p.status !== 'AGUARDANDO_PAGAMENTO') return { pago:false, status:p.status };
  if(!q.transaction_nsu || !q.slug) return { pago:false, aguardando:true };

  const check = await infinitepay.verificarPagamento({ orderNsu: 'circulo-' + p.id, transactionNsu: q.transaction_nsu, slug: q.slug });
  if(!check.pago) return { pago:false, aguardando:true };
  if(check.valor !== infinitepay.centavos(p.total)){
    console.error('[PAGAMENTO] ATENÇÃO: valor pago diverge do pedido ' + p.numero + ' | esperado (centavos): ' + infinitepay.centavos(p.total) + ' | recebido: ' + check.valor);
    return { pago:false, divergente:true };
  }
  await confirmarPagamentoPedido(p.id, {
    metodo: infinitepay.mapearMetodo(check.metodo), transacaoNsu: q.transaction_nsu,
    reciboUrl: q.receipt_url || null, valorPago: check.valorPago != null ? check.valorPago/100 : null,
    parcelas: check.parcelas, origem: 'RETORNO'
  });
  const dep = await pool.query('SELECT status FROM circulo_pedidos WHERE id=$1',[p.id]);
  return { pago: dep.rows[0].status === 'PAGO' };
}

// Monta a área de pagamento: um botão que leva ao checkout seguro da InfinitePay (PIX ou cartão).
// Reaproveitada na tela do membro e na página pública do cliente.
function montarUiPagamento(urlCheckout, total){
  return `
    <p style="color:var(--muted);font-size:13px;margin-bottom:16px;">Você será levado ao checkout seguro da InfinitePay e escolhe lá: <strong>PIX</strong> ou <strong>cartão de crédito</strong> (até 12x). Depois de pagar, você volta automaticamente para cá.</p>
    <button type="button" id="btn-checkout" class="btn btn-primary btn-full" onclick="irParaCheckout()">Pagar R$ ${parseFloat(total||0).toFixed(2).replace('.',',')}</button>
    <div id="resultado-checkout" style="margin-top:16px;"></div>
    <script>
      const PG_URL_CHECKOUT = '${urlCheckout}';
      async function irParaCheckout(){
        const btn = document.getElementById('btn-checkout');
        const textoOriginal = btn.textContent;
        btn.disabled = true; btn.textContent = 'Abrindo o pagamento...';
        const areaR = document.getElementById('resultado-checkout');
        areaR.innerHTML = '';
        try{
          const r = await fetch(PG_URL_CHECKOUT, { method:'POST' });
          const d = await r.json();
          if(d.erro || !d.url){
            btn.disabled = false; btn.textContent = textoOriginal;
            areaR.innerHTML = '<div class="msg-erro">' + (d.erro || 'Não foi possível abrir o pagamento agora.') + '</div>';
            return;
          }
          window.location.href = d.url;
        }catch(e){
          btn.disabled = false; btn.textContent = textoOriginal;
          areaR.innerHTML = '<div class="msg-erro">Não foi possível abrir o pagamento agora.</div>';
        }
      }
    </script>
  `;
}

// Tela mostrada quando o cliente voltou da InfinitePay mas a confirmação ainda não chegou:
// recarrega sozinha a cada 3s (até ~45s) e, quando o pagamento é confirmado, a rota redireciona.
function telaAguardandoPagamento(r){
  if(r && r.divergente){
    return `<div class="container-sm"><div class="msg-erro" style="margin-bottom:16px;">O valor pago não confere com o pedido. Fale com a ALMARE para resolvermos.</div><a href="/meus-pedidos" class="btn btn-outline">Meus pedidos</a></div>`;
  }
  return `
    <div class="container-sm" style="text-align:center;padding:32px 0;">
      <h2 style="font-size:26px;margin-bottom:12px;">Confirmando seu pagamento…</h2>
      <p id="msg-aguardando" style="color:var(--muted);font-size:14px;">Estamos confirmando com a InfinitePay. Leva alguns segundos — não feche esta página.</p>
    </div>
    <script>
      (function(){
        var chave = 'ip_retorno_' + location.pathname;
        var n = parseInt(sessionStorage.getItem(chave) || '0');
        if(n >= 15){
          document.getElementById('msg-aguardando').innerHTML = 'Ainda não recebemos a confirmação. Se você já pagou, ela chega em instantes: o pedido aparece como pago em Meus pedidos.';
          sessionStorage.removeItem(chave);
          return;
        }
        sessionStorage.setItem(chave, String(n + 1));
        setTimeout(function(){ location.reload(); }, 3000);
      })();
    </script>
  `;
}

// Casca das páginas públicas (sem login) — o cliente final não é obrigado a estar logado
function paginaPublicaHtml(titulo, corpo){
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${titulo} — ALMARE</title>${tagGA4()}<style>${CSS}</style></head>
    <body><div class="container" style="max-width:640px;padding-top:48px;">
      <img class="logo-img" src="/marca/almare-branca.png" alt="ALMARE" style="margin-bottom:32px;">
      ${corpo}
    </div></body></html>`;
}

// Tela de confirmação — celebra a compra, mostra número do pedido e resumo, com
// botão de baixar (imprimir/salvar) e um botão de fechar que volta pro Círculo.
function montarTelaConfirmacaoHtml(pedido, linhas, linkFechar, textoFechar){
  return `
    <div style="text-align:center;padding:20px 0 32px;">
      <div style="font-size:48px;margin-bottom:16px;">🎉</div>
      <h1 style="font-family:'Cormorant Garamond',serif;font-size:32px;margin-bottom:8px;">Parabéns!</h1>
      <p style="color:var(--gold);font-size:16px;margin-bottom:4px;">Você fez uma ótima compra.</p>
      <p style="color:var(--muted);font-size:13px;">Seu pedido está confirmado.</p>
    </div>
    <div class="card" style="margin-bottom:20px;">
      <div style="text-align:center;margin-bottom:20px;">
        <div style="font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);margin-bottom:4px;">Número do pedido</div>
        <div style="font-family:'Cormorant Garamond',serif;font-size:26px;color:var(--gold);">${esc(pedido.numero)}</div>
      </div>
      ${linhas}
      <div style="display:flex;justify-content:space-between;align-items:center;padding-top:20px;margin-top:8px;border-top:1px solid var(--border);">
        <span style="font-size:14px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);">Total pago</span>
        <span style="font-family:'Cormorant Garamond',serif;font-size:28px;color:var(--gold);">R$ ${parseFloat(pedido.total).toFixed(2).replace('.',',')}</span>
      </div>
    </div>
    <div style="display:flex;gap:10px;flex-wrap:wrap;">
      <button onclick="window.print()" class="btn btn-outline" style="flex:1;min-width:160px;">Baixar confirmação</button>
      ${linkFechar ? `<a href="${linkFechar}" class="btn btn-primary" style="flex:1;min-width:160px;text-align:center;">${esc(textoFechar)}</a>` : `<div style="flex:1;min-width:160px;text-align:center;color:var(--muted);font-size:12px;padding:13px 0;">Você já pode fechar esta janela.</div>`}
    </div>
  `;
}

// Monta o HTML do resumo do pedido (reaproveitado na tela do membro e na página pública)
async function montarResumoPedidoHtml(pedidoId){
  const pRes = await pool.query('SELECT * FROM circulo_pedidos WHERE id=$1',[pedidoId]);
  const pedido = pRes.rows[0];
  const itens = await pool.query(`
    SELECT pi.*, o.nome as obra_nome, o.imagem_preview
    FROM circulo_pedido_itens pi JOIN almare_obras o ON o.id=pi.obra_id
    WHERE pi.pedido_id=$1 ORDER BY pi.criado_em`, [pedidoId]);
  const cliente = pedido.cliente_membro_id ? (await pool.query('SELECT * FROM circulo_membros WHERE id=$1',[pedido.cliente_membro_id])).rows[0] : null;

  const linhas = itens.rows.map(it=>`
    <div style="display:flex;align-items:center;gap:16px;padding:14px 0;border-bottom:1px solid var(--border);">
      <div style="width:56px;height:56px;border-radius:4px;overflow:hidden;background:#0d0d0d;flex-shrink:0;">
        ${it.imagem_preview?`<img src="${esc(it.imagem_preview)}" style="width:100%;height:100%;object-fit:cover;">`:''}
      </div>
      <div style="flex:1;">
        <div style="font-family:'Cormorant Garamond',serif;font-size:16px;">${esc(it.obra_nome)}</div>
        <div style="font-size:12px;color:var(--muted);">${esc(it.tamanho_label)} · Moldura ${esc(MOLDURA_NOME[it.moldura]||it.moldura)} · Qtd ${it.quantidade}</div>
      </div>
      <div style="font-size:14px;color:var(--gold);">R$ ${parseFloat(it.subtotal).toFixed(2).replace('.',',')}</div>
    </div>`).join('');

  return { pedido, cliente, itens: itens.rows, linhas };
}

// ─── ROTA: membro finaliza o pedido (resumo + pagamento embutido: PIX ou cartão) ──
// ─── Retomar pagamento de um pedido específico (a partir de "Meus Pedidos") ──
app.post('/pedido-interno/:id/cancelar', authMembro, async(req,res)=>{
  try{
    const pedidoId = parseInt(req.params.id);
    const r = await pool.query(
      `UPDATE circulo_pedidos SET status='CANCELADO' WHERE id=$1 AND (membro_id=$2 OR cliente_membro_id=$2) AND lancado_admin IS NOT TRUE AND status='AGUARDANDO_PAGAMENTO' RETURNING id`,
      [pedidoId, req.membro.id]
    );
    if(!r.rows.length) return res.json({ erro:'Não foi possível cancelar este pedido.' });
    res.json({ ok:true });
  }catch(e){ res.json({ erro: e.message }); }
});

// Reabre um pedido AGUARDANDO_PAGAMENTO pra edição — nunca mexe em pedido já PAGO.
// Limpa a cobrança pendente (senão ficaria órfã, vinculada a um pedido que vai mudar)
// e devolve pro estado de carrinho, onde a edição normal já existe.
app.post('/pedido-interno/:id/reabrir', authMembro, async(req,res)=>{
  try{
    const pedidoId = parseInt(req.params.id);
    const r = await pool.query(
      `UPDATE circulo_pedidos SET status='CARRINHO', checkout_url=NULL, link_publico=NULL
       WHERE id=$1 AND (membro_id=$2 OR cliente_membro_id=$2) AND lancado_admin IS NOT TRUE AND status='AGUARDANDO_PAGAMENTO' RETURNING id`,
      [pedidoId, req.membro.id]
    );
    if(!r.rows.length) return res.json({ erro:'Não foi possível reabrir este pedido.' });
    res.json({ ok:true });
  }catch(e){ res.json({ erro: e.message }); }
});

app.get('/pedido-interno/:id/pagar', authMembro, async(req,res)=>{
  const pedidoId = parseInt(req.params.id);
  const check = await pool.query(
    `SELECT id, status FROM circulo_pedidos WHERE id=$1 AND (membro_id=$2 OR cliente_membro_id=$2)`,
    [pedidoId, req.membro.id]
  );
  if(!check.rows.length) return res.redirect('/meus-pedidos');
  if(check.rows[0].status === 'PAGO') return res.redirect('/meus-pedidos');

  const { pedido, cliente, linhas } = await montarResumoPedidoHtml(pedidoId);
  const uiPagamento = montarUiPagamento('/pedido-interno/'+pedidoId+'/pagamento/checkout', pedido.total);

  res.send(html('Pagar pedido',`
    <a href="/meus-pedidos" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-bottom:24px;">← Voltar aos pedidos</a>
    <h2 style="font-size:28px;margin-bottom:8px;">Pedido ${esc(pedido.numero)}</h2>
    <div class="card" style="margin-bottom:20px;">
      <div style="font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);margin-bottom:12px;">Faturado em nome de</div>
      <div style="font-size:16px;margin-bottom:20px;">${esc(cliente.nome)} ${cliente.documento?'· '+esc(cliente.documento):''}</div>
      ${linhas}
      <div style="display:flex;justify-content:space-between;align-items:center;padding-top:20px;margin-top:8px;border-top:1px solid var(--border);">
        <span style="font-size:14px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);">Total</span>
        <span style="font-family:'Cormorant Garamond',serif;font-size:28px;color:var(--gold);">R$ ${parseFloat(pedido.total).toFixed(2).replace('.',',')}</span>
      </div>
    </div>
    <div class="card">
      <h3 style="font-size:18px;margin-bottom:16px;">Pagar agora</h3>
      ${uiPagamento}
    </div>
  `,true));
});

app.post('/pedido-interno/:id/pagamento/checkout', authMembro, async(req,res)=>{
  try{
    const pedidoId = parseInt(req.params.id);
    const check = await pool.query(`SELECT id FROM circulo_pedidos WHERE id=$1 AND (membro_id=$2 OR cliente_membro_id=$2)`,[pedidoId, req.membro.id]);
    if(!check.rows.length) return res.json({ erro:'Pedido não encontrado.' });
    res.json({ url: await criarCheckoutPedido(pedidoId, 'membro') });
  }catch(e){ console.error('Checkout pedido:', e.message); res.json({ erro: e.message }); }
});

// Volta da InfinitePay (membro): confirma na hora e leva pra tela de pedido confirmado
app.get('/pedido-interno/:id/retorno', authMembro, async(req,res)=>{
  const pedidoId = parseInt(req.params.id);
  const check = await pool.query(`SELECT id FROM circulo_pedidos WHERE id=$1 AND (membro_id=$2 OR cliente_membro_id=$2)`,[pedidoId, req.membro.id]);
  if(!check.rows.length) return res.redirect('/meus-pedidos');
  let r;
  try{ r = await confirmarRetornoPagamento(pedidoId, req.query); }
  catch(e){ console.error('Retorno pagamento:', e.message); r = { pago:false, aguardando:true }; }
  if(r.pago) return res.redirect('/pedido-interno/'+pedidoId+'/confirmado');
  res.send(html('Confirmando pagamento', telaAguardandoPagamento(r), true));
});

app.get('/pedido-interno/:id/confirmado', authMembro, async(req,res)=>{
  const pedidoId = parseInt(req.params.id);
  const check = await pool.query(`SELECT id FROM circulo_pedidos WHERE id=$1 AND (membro_id=$2 OR cliente_membro_id=$2)`,[pedidoId, req.membro.id]);
  if(!check.rows.length) return res.redirect('/meus-pedidos');
  const { pedido, linhas } = await montarResumoPedidoHtml(pedidoId);
  res.send(html('Pedido confirmado', montarTelaConfirmacaoHtml(pedido, linhas, '/portal', 'Fechar'), true));
});

app.get('/carrinho/finalizar', authMembro, async(req,res)=>{
  const pedidoRes = await pool.query(`SELECT * FROM circulo_pedidos WHERE membro_id=$1 AND lancado_admin IS NOT TRUE AND status IN ('CARRINHO','AGUARDANDO_PAGAMENTO') ORDER BY criado_em DESC LIMIT 1`,[req.membro.id]);
  if(!pedidoRes.rows.length) return res.redirect('/carrinho');
  const pedido = pedidoRes.rows[0];
  if(!pedido.cliente_membro_id) return res.redirect('/carrinho');

  const { cliente, linhas } = await montarResumoPedidoHtml(pedido.id);
  const uiPagamento = montarUiPagamento('/carrinho/pagamento/checkout', pedido.total);

  res.send(html('Finalizar pedido',`
    <a href="/carrinho" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-bottom:24px;">← Voltar ao carrinho</a>
    <h2 style="font-size:28px;margin-bottom:8px;">Finalizar pedido</h2>
    <p style="color:var(--muted);margin-bottom:24px;">Confira tudo antes de seguir para o pagamento.</p>
    <div class="card" style="margin-bottom:20px;">
      <div style="font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);margin-bottom:12px;">Faturado em nome de</div>
      <div style="font-size:16px;margin-bottom:20px;">${esc(cliente.nome)} ${cliente.documento?'· '+esc(cliente.documento):''}</div>
      ${linhas}
      <div style="display:flex;justify-content:space-between;align-items:center;padding-top:20px;margin-top:8px;border-top:1px solid var(--border);">
        <span style="font-size:14px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);">Total</span>
        <span style="font-family:'Cormorant Garamond',serif;font-size:28px;color:var(--gold);">R$ ${parseFloat(pedido.total).toFixed(2).replace('.',',')}</span>
      </div>
    </div>
    <div class="card" style="margin-bottom:20px;">
      <h3 style="font-size:18px;margin-bottom:16px;">Pagar agora</h3>
      ${uiPagamento}
    </div>
    <div class="card">
      <h3 style="font-size:16px;margin-bottom:12px;">Ou envie para o cliente pagar sozinho</h3>
      <button onclick="gerarLinkCliente()" class="btn btn-outline btn-full" id="btn-link-cliente">Gerar link para o cliente</button>
      <div id="resultado-link" style="margin-top:16px;"></div>
    </div>
    <script>
      async function gerarLinkCliente(){
        const btn=document.getElementById('btn-link-cliente'); btn.disabled=true; btn.textContent='Gerando link...';
        try{
          const r = await fetch('/carrinho/gerar-link', { method:'POST' });
          const d = await r.json();
          btn.disabled=false; btn.textContent='Gerar link para o cliente';
          if(d.erro){ document.getElementById('resultado-link').innerHTML='<div class="msg-erro">'+d.erro+'</div>'; return; }
          document.getElementById('resultado-link').innerHTML =
            '<div style="background:#0d0d0d;border:1px solid var(--border);border-radius:3px;padding:14px;font-size:13px;word-break:break-all;margin-bottom:12px;">'+d.linkPublico+'</div>'+
            '<button onclick="navigator.clipboard.writeText(\\''+d.linkPublico+'\\');this.textContent=\\'Copiado ✓\\'" class="btn btn-outline">Copiar link</button>';
        }catch(e){ document.getElementById('resultado-link').innerHTML='<div class="msg-erro">Erro ao gerar link.</div>'; btn.disabled=false; }
      }
    </script>
  `,true));
});

app.post('/carrinho/gerar-link', authMembro, async(req,res)=>{
  try{
    const pedidoRes = await pool.query(`SELECT id FROM circulo_pedidos WHERE membro_id=$1 AND lancado_admin IS NOT TRUE AND status IN ('CARRINHO','AGUARDANDO_PAGAMENTO') ORDER BY criado_em DESC LIMIT 1`,[req.membro.id]);
    if(!pedidoRes.rows.length) return res.json({ erro:'Pedido não encontrado.' });
    const token = await garantirLinkPublico(pedidoRes.rows[0].id);
    res.json({ linkPublico: BASE_URL+'/pedido/'+token });
  }catch(e){ res.json({ erro: e.message }); }
});

app.post('/carrinho/pagamento/checkout', authMembro, async(req,res)=>{
  try{
    const pedidoRes = await pool.query(`SELECT id FROM circulo_pedidos WHERE membro_id=$1 AND lancado_admin IS NOT TRUE AND status IN ('CARRINHO','AGUARDANDO_PAGAMENTO') ORDER BY criado_em DESC LIMIT 1`,[req.membro.id]);
    if(!pedidoRes.rows.length) return res.json({ erro:'Pedido não encontrado.' });
    res.json({ url: await criarCheckoutPedido(pedidoRes.rows[0].id, 'membro') });
  }catch(e){ console.error('Checkout carrinho:', e.message); res.json({ erro: e.message }); }
});

// ─── PÁGINA PÚBLICA — cliente vê o pedido e paga sozinho, sem precisar de login ──
app.get('/pedido/:token', async(req,res)=>{
  const r = await pool.query('SELECT id FROM circulo_pedidos WHERE link_publico=$1',[req.params.token]);
  if(!r.rows.length) return res.status(404).send(html('Pedido',`<div class="container-sm"><div class="msg-erro">Este link não existe mais.</div></div>`));
  const { pedido, cliente, linhas } = await montarResumoPedidoHtml(r.rows[0].id);
  const tokenEsc = esc(req.params.token);
  const uiPagamento = montarUiPagamento('/pedido/'+tokenEsc+'/pagamento/checkout', pedido.total);

  res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Seu pedido — ALMARE</title>${tagGA4()}<style>${CSS}</style></head>
    <body><div class="container" style="max-width:640px;padding-top:48px;">
      <img class="logo-img" src="/marca/almare-branca.png" alt="ALMARE" style="margin-bottom:32px;">
      <h1 style="font-size:28px;margin-bottom:8px;">Seu pedido</h1>
      <p style="color:var(--muted);margin-bottom:24px;">Confira os itens abaixo antes de pagar.</p>
      <div class="card" style="margin-bottom:20px;">
        <div style="font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);margin-bottom:12px;">Faturado em nome de</div>
        <div style="font-size:16px;margin-bottom:20px;">${esc(cliente.nome)} ${cliente.documento?'· '+esc(cliente.documento):''}</div>
        ${linhas}
        <div style="display:flex;justify-content:space-between;align-items:center;padding-top:20px;margin-top:8px;border-top:1px solid var(--border);">
          <span style="font-size:14px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);">Total</span>
          <span style="font-family:'Cormorant Garamond',serif;font-size:28px;color:var(--gold);">R$ ${parseFloat(pedido.total).toFixed(2).replace('.',',')}</span>
        </div>
      </div>
      <div class="card">
        <h3 style="font-size:18px;margin-bottom:16px;">Pagamento</h3>
        <p style="color:var(--muted);font-size:12px;margin-bottom:16px;">PIX ou cartão de crédito (até 12x), processado com segurança pela InfinitePay.</p>
        ${uiPagamento}
      </div>
    </div></body></html>`);
});

app.post('/pedido/:token/pagamento/checkout', async(req,res)=>{
  try{
    const r = await pool.query('SELECT id FROM circulo_pedidos WHERE link_publico=$1',[req.params.token]);
    if(!r.rows.length) return res.json({ erro:'Pedido não encontrado.' });
    res.json({ url: await criarCheckoutPedido(r.rows[0].id, 'publico') });
  }catch(e){ console.error('Checkout público:', e.message); res.json({ erro: e.message }); }
});

// Volta da InfinitePay (cliente, sem login): confirma na hora e leva pra tela de pedido confirmado
app.get('/pedido/:token/retorno', async(req,res)=>{
  const r = await pool.query('SELECT id FROM circulo_pedidos WHERE link_publico=$1',[req.params.token]);
  if(!r.rows.length) return res.status(404).send(html('Pedido',`<div class="container-sm"><div class="msg-erro">Este link não existe mais.</div></div>`));
  let resultado;
  try{ resultado = await confirmarRetornoPagamento(r.rows[0].id, req.query); }
  catch(e){ console.error('Retorno pagamento (público):', e.message); resultado = { pago:false, aguardando:true }; }
  if(resultado.pago) return res.redirect('/pedido/'+req.params.token+'/confirmado');
  res.send(paginaPublicaHtml('Confirmando pagamento', telaAguardandoPagamento(resultado)));
});

app.get('/pedido/:token/confirmado', async(req,res)=>{
  const r = await pool.query('SELECT id FROM circulo_pedidos WHERE link_publico=$1',[req.params.token]);
  if(!r.rows.length) return res.status(404).send(html('Pedido',`<div class="container-sm"><div class="msg-erro">Este link não existe mais.</div></div>`));
  const { pedido, linhas } = await montarResumoPedidoHtml(r.rows[0].id);
  res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Pedido confirmado — ALMARE</title>${tagGA4()}<style>${CSS}</style></head>
    <body><div class="container" style="max-width:640px;padding-top:48px;">
      <img class="logo-img" src="/marca/almare-branca.png" alt="ALMARE" style="margin-bottom:32px;">
      ${montarTelaConfirmacaoHtml(pedido, linhas, null, 'Fechar')}
    </div></body></html>`);
});

// ─── WEBHOOK INFINITEPAY — confirma pagamento automaticamente ─────────────────
// A InfinitePay chama esta rota quando um pagamento é concluído. O endereço (com o segredo) é enviado pelo
// próprio sistema em cada link de pagamento — NÃO existe nada pra configurar no painel deles.
// Regra deles: 200 = recebido; 400 = eles tentam de novo. Por isso: erro nosso / conferência indisponível
// responde 400 (o pagamento não pode se perder); pedido inexistente, já processado ou valor divergente
// respondem 200 (não gera retentativa infinita).
app.post('/webhook/infinitepay', async(req,res)=>{
  try{
    if(!infinitepay.segredoConfere(req.query.s)){
      console.error('Webhook InfinitePay: segredo inválido, requisição rejeitada.');
      return res.status(401).json({ received:false });
    }
    const b = req.body || {};
    const m = String(b.order_nsu || '').match(/^circulo-(\d{1,9})$/);
    if(!m || !b.transaction_nsu || !b.invoice_slug){
      console.log('Webhook InfinitePay: ignorado (payload sem order_nsu/transaction_nsu/invoice_slug válidos).');
      return res.json({ received:true, ignorado:true });
    }
    const pedidoId = parseInt(m[1]);
    console.log('Webhook InfinitePay: recebido pedido ' + pedidoId + ' | NSU ' + b.transaction_nsu + ' | método ' + b.capture_method + ' | valor ' + b.amount);

    const pRes = await pool.query('SELECT id, numero, status, total FROM circulo_pedidos WHERE id=$1',[pedidoId]);
    if(!pRes.rows.length){
      console.log('Webhook InfinitePay: nenhum pedido com id ' + pedidoId);
      return res.json({ received:true, ignorado:true });
    }
    const p = pRes.rows[0];
    if(p.status !== 'AGUARDANDO_PAGAMENTO'){
      if(p.status === 'PAGO') console.log('Webhook InfinitePay: pedido ' + p.numero + ' já estava PAGO — nada a fazer.');
      else console.error('Webhook InfinitePay: ATENÇÃO — pagamento recebido para pedido ' + p.numero + ' com status ' + p.status + ' — precisa de análise/estorno manual no app da InfinitePay.');
      return res.json({ received:true, jaProcessado:true });
    }

    // Conferência independente na InfinitePay: só libera o que eles confirmam como pago, no valor exato.
    let check;
    try{
      check = await infinitepay.verificarPagamento({ orderNsu: b.order_nsu, transactionNsu: b.transaction_nsu, slug: b.invoice_slug });
    }catch(e){
      console.error('Webhook InfinitePay: não consegui conferir o pagamento agora (' + e.message + ') — 400 pra tentarem de novo.');
      return res.status(400).json({ received:false });
    }
    if(!check.pago){
      console.error('Webhook InfinitePay: aviso de pagamento, mas a conferência diz que NÃO está pago (pedido ' + p.numero + ') — 400 pra tentarem de novo.');
      return res.status(400).json({ received:false });
    }
    if(check.valor !== infinitepay.centavos(p.total)){
      console.error('Webhook InfinitePay: ATENÇÃO — valor diverge no pedido ' + p.numero + ' | esperado (centavos): ' + infinitepay.centavos(p.total) + ' | pago: ' + check.valor + ' — pedido NÃO liberado.');
      return res.json({ received:true, divergente:true });
    }

    await confirmarPagamentoPedido(p.id, {
      metodo: infinitepay.mapearMetodo(check.metodo || b.capture_method),
      transacaoNsu: b.transaction_nsu,
      reciboUrl: b.receipt_url || null,
      valorPago: check.valorPago != null ? check.valorPago/100 : null,
      parcelas: check.parcelas != null ? check.parcelas : (b.installments != null ? Number(b.installments) : null),
      origem: 'WEBHOOK'
    });
    res.json({ received:true });
  }catch(e){
    console.error('Webhook InfinitePay erro:', e.message);
    res.status(400).json({ received:false });
  }
});


// Página de compra de uma obra (escolher tamanho, moldura, quantidade)
// Tamanhos oficiais da obra (com preço), pra exibir no catálogo assim que a pessoa abre a obra
app.get('/obra/:obraId/tamanhos-json', membroOpcional, async(req,res)=>{
  try{
    const tamanhos = await tamanhosDaObra(parseInt(req.params.obraId));
    res.json({ tamanhos: tamanhos.map(t=>({ id:t.id, label:t.label, preco:t.preco, precoLabel: 'R$ '+t.preco.toLocaleString('pt-BR') })) });
  }catch(e){ res.status(500).json({ erro: e.message }); }
});

app.get('/obra/:obraId/comprar', membroOpcional, async(req,res)=>{
  const obraId = parseInt(req.params.obraId);
  const obra = await pool.query(`SELECT id,nome,colecao,imagem_preview FROM almare_obras WHERE id=$1 AND ${OBRA_VISIVEL}`,[obraId]);
  if(!obra.rows.length) return res.send(html('Comprar',`<div class="msg-erro">Obra não encontrada.</div>`,!!req.membro));
  const o = obra.rows[0];
  const tamanhos = await tamanhosDaObra(obraId);
  if(!tamanhos.length) return res.send(html('Comprar',`<div class="msg-erro">Esta obra não tem tamanhos disponíveis.</div>`,!!req.membro));

  const opcoesTam = tamanhos.map(t=>`<option value="${t.id}">${esc(t.label)} · R$ ${t.preco.toLocaleString('pt-BR')}</option>`).join('');
  const codigoInd = req.query.ref || '';

  res.send(html('Comprar',`
    ${req.membro ? '' : navVisitante('obras', req)}
    <a href="/catalogo" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-bottom:24px;">← Voltar às obras</a>
    <h2 style="font-size:26px;margin-bottom:4px;">${esc(o.nome)}</h2>
    <div style="font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);margin-bottom:24px;">${esc(o.colecao||'')}</div>
    ${o.imagem_preview?`<img src="${esc(o.imagem_preview)}" style="max-width:100%;max-height:360px;display:block;margin:0 auto 24px;border-radius:4px;">`:''}
    <div class="card">
      <form method="POST" action="/comprar/${obraId}/adicionar">
        <input type="hidden" name="codigo_indicacao" value="${esc(codigoInd)}">
        <div class="field"><label>Tamanho</label><select name="tamanho_id" required>${opcoesTam}</select></div>
        <div class="field"><label>Moldura</label>
          <select name="moldura" required>
            <option value="preta">Preta</option>
            <option value="carvalho">Carvalho</option>
            <option value="aco_escovado">Aço escovado</option>
          </select>
        </div>
        <div class="field"><label>Quantidade</label><input type="number" name="quantidade" value="1" min="1" max="20"></div>
        <button type="submit" class="btn btn-primary btn-full">Adicionar ao carrinho</button>
      </form>
    </div>
  `,!!req.membro));
});

// ─── CATÁLOGO ─────────────────────────────────────────────────────────────────
// ─── ESPECIFICADOR — modelos 3D gerados SOB DEMANDA (.skp/.obj/.dxf) ──
// Nao ha arquivo pre-fabricado: cada download e gerado na hora do pedido,
// a partir da imagem real da obra + tamanho + moldura escolhidos.
const { gerarModelo3D, NOMES_MOLDURA } = require('./gerador3d');

app.get('/modelos-3d', authMembro, async(req,res)=>{
  if(!(await ehEspecificador(req.membro.id))){
    return res.send(html('Modelos 3D', `<div class="card"><p style="color:var(--muted)">Esta ferramenta é exclusiva de membros com a função <strong style="color:var(--gold)">Especificador</strong> ativa. <a href="/minhas-funcoes" style="color:var(--gold)">Ativar função →</a></p></div>`, true));
  }
  const temImpacto = await temFuncaoComImpacto(req.membro.id);
  const obras = await pool.query(`
    SELECT id, codigo, nome, colecao, formato_recomendado, tamanhos_recomendados, orientacao, imagem_preview
    FROM almare_obras WHERE ${OBRA_VISIVEL} AND imagem_preview IS NOT NULL
    ORDER BY nome`);

  let corpo = navBar('modelos3d', temImpacto, true);
  corpo += `<h2 style="font-size:28px;margin-bottom:8px;">Modelos 3D</h2>`;
  corpo += `<p style="color:var(--muted);margin-bottom:24px;">Escolha a obra, o tamanho, a moldura e o formato. O arquivo é gerado na hora — monte sua lista e baixe tudo de uma vez.</p>`;

  corpo += `<div id="carrinho-3d-resumo" class="card" style="margin-bottom:24px;display:none;position:sticky;top:12px;z-index:10;border-color:var(--gold);">
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <div><strong id="carrinho-3d-contagem">0</strong> arquivo(s) na lista</div>
      <div style="display:flex;gap:8px;">
        <button onclick="limparCarrinho3d()" class="btn btn-outline" style="padding:8px 14px;font-size:11px;">Limpar</button>
        <button onclick="baixarCarrinho3d()" class="btn btn-primary" style="padding:8px 14px;font-size:11px;">Gerar e baixar (.zip)</button>
      </div>
    </div>
    <div id="carrinho-3d-itens" style="margin-top:10px;font-size:12px;color:var(--muted);"></div>
  </div>`;

  obras.rows.forEach(o=>{
    corpo += `<div class="card" style="margin-bottom:16px;" data-obra="${o.id}" data-codigo="${o.codigo}" data-nome="${o.nome.replace(/"/g,'&quot;')}">
      <div style="display:flex;gap:14px;align-items:center;margin-bottom:14px;">
        <img src="${o.imagem_preview}" style="width:56px;height:56px;object-fit:cover;border-radius:4px;">
        <div><div style="font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);">${o.colecao||''}</div>
        <div style="font-family:'Cormorant Garamond',serif;font-size:19px;">${o.nome}</div></div>
      </div>
      <div id="opcoes-${o.id}" style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;">
        <div style="flex:1;min-width:140px;"><label style="font-size:10px;color:var(--muted);">Tamanho</label>
          <select id="tam-${o.id}" style="width:100%;padding:8px;background:#0d0d0d;border:1px solid var(--border);color:#fff;border-radius:3px;">Carregando...</select></div>
        <div style="min-width:130px;"><label style="font-size:10px;color:var(--muted);">Moldura</label>
          <select id="mold-${o.id}" style="width:100%;padding:8px;background:#0d0d0d;border:1px solid var(--border);color:#fff;border-radius:3px;">
            <option value="preta">Preta</option><option value="carvalho">Carvalho</option><option value="aco_escovado">Aço escovado</option>
          </select></div>
        <div style="min-width:100px;"><label style="font-size:10px;color:var(--muted);">Formato</label>
          <select id="fmt-${o.id}" style="width:100%;padding:8px;background:#0d0d0d;border:1px solid var(--border);color:#fff;border-radius:3px;">
            <option value="skp">.skp</option><option value="obj">.obj</option><option value="dxf">.dxf</option>
          </select></div>
        <button type="button" onclick="adicionarItem3d(${o.id})" class="btn btn-outline" style="padding:8px 14px;font-size:11px;">+ Adicionar</button>
      </div>
    </div>`;
  });

  corpo += `<script>
    let CARRINHO3D = [];

    document.querySelectorAll('[data-obra]').forEach(async (cardEl) => {
      const obraId = cardEl.dataset.obra;
      const r = await fetch('/modelos-3d/tamanhos/' + obraId);
      const d = await r.json();
      const sel = document.getElementById('tam-' + obraId);
      sel.innerHTML = (d.tamanhos||[]).map((t,idx)=>'<option value=\\''+t.largura+'x'+t.altura+'\\'>'+t.label+'</option>').join('');
    });

    function adicionarItem3d(obraId){
      const cardEl = document.querySelector('[data-obra="'+obraId+'"]');
      const [largura, altura] = document.getElementById('tam-'+obraId).value.split('x').map(Number);
      const moldura = document.getElementById('mold-'+obraId).value;
      const formato = document.getElementById('fmt-'+obraId).value;
      CARRINHO3D.push({ obraId: Number(obraId), obraCodigo: cardEl.dataset.codigo, obraNome: cardEl.dataset.nome, largura, altura, moldura, formato });
      atualizarResumoCarrinho3d();
    }

    function atualizarResumoCarrinho3d(){
      const resumo = document.getElementById('carrinho-3d-resumo');
      const contagem = document.getElementById('carrinho-3d-contagem');
      const itens = document.getElementById('carrinho-3d-itens');
      if(CARRINHO3D.length === 0){ resumo.style.display = 'none'; return; }
      resumo.style.display = 'block';
      contagem.textContent = CARRINHO3D.length;
      const nomesMoldura = { preta:'Preta', carvalho:'Carvalho', aco_escovado:'Aço escovado' };
      itens.innerHTML = CARRINHO3D.map((i,idx) => i.obraNome+' · '+i.largura+'×'+i.altura+'cm · '+(nomesMoldura[i.moldura]||i.moldura)+' · .'+i.formato+' <a href="#" onclick="removerItem3d('+idx+');return false;" style="color:var(--danger);margin-left:6px;">✕</a>').join('<br>');
    }

    function removerItem3d(idx){ CARRINHO3D.splice(idx,1); atualizarResumoCarrinho3d(); }
    function limparCarrinho3d(){ CARRINHO3D = []; atualizarResumoCarrinho3d(); }

    async function baixarCarrinho3d(){
      if(!CARRINHO3D.length) return;
      const btn = event.target;
      const textoOriginal = btn.textContent;
      btn.disabled = true; btn.textContent = 'Gerando arquivos...';
      try{
        const r = await fetch('/modelos-3d/baixar', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ itens: CARRINHO3D }) });
        if(!r.ok){ const t = await r.text(); alert('Erro: '+t); btn.disabled=false; btn.textContent=textoOriginal; return; }
        const blob = await r.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'ALMARE_modelos-3d.zip';
        document.body.appendChild(a); a.click(); a.remove();
        window.URL.revokeObjectURL(url);
      }catch(e){ alert('Erro ao gerar: '+e.message); }
      btn.disabled = false; btn.textContent = textoOriginal;
    }
  </script>`;

  res.send(html('Modelos 3D', corpo, true));
});

// Tamanhos validos pra essa obra (mesma regra ja usada no simulador — respeita formato/orientacao)
app.get('/modelos-3d/tamanhos/:obraId', authMembro, async(req,res)=>{
  try{
    const o = await pool.query(`SELECT formato_recomendado, tamanhos_recomendados, orientacao FROM almare_obras WHERE id=$1 AND ${OBRA_VISIVEL}`, [req.params.obraId]);
    if(!o.rows.length) return res.json({ tamanhos: [] });
    let tams = tamanhosOficiais(o.rows[0].formato_recomendado, o.rows[0].tamanhos_recomendados);
    const orient = String(o.rows[0].orientacao||'').toLowerCase();
    if(/vertical|retrato/.test(orient)){ const v = tams.filter(t=>t.altura>=t.largura); if(v.length) tams=v; }
    else if(/horizontal|paisagem/.test(orient)){ const h = tams.filter(t=>t.largura>=t.altura); if(h.length) tams=h; }
    res.json({ tamanhos: tams });
  }catch(e){ res.status(500).json({ erro: e.message }); }
});

app.post('/modelos-3d/baixar', authMembro, async(req,res)=>{
  try{
    if(!(await ehEspecificador(req.membro.id))) return res.status(403).send('Acesso restrito a especificadores.');
    const { itens } = req.body;
    if(!itens || !itens.length) return res.status(400).send('Nenhum item selecionado.');
    if(itens.length > 30) return res.status(400).send('Máximo de 30 arquivos por download.');

    const zip = new AdmZip();
    for(const item of itens){
      const obra = await pool.query(`SELECT imagem_preview FROM almare_obras WHERE id=$1 AND ${OBRA_VISIVEL}`, [item.obraId]);
      if(!obra.rows.length || !obra.rows[0].imagem_preview) continue;
      const base64Img = obra.rows[0].imagem_preview.replace(/^data:image\/\w+;base64,/, '');
      const imagemBytes = Buffer.from(base64Img, 'base64');

      const resultado = await gerarModelo3D({
        obraCodigo: item.obraCodigo, obraNome: item.obraNome,
        larguraCm: item.largura, alturaCm: item.altura, moldura: item.moldura, formato: item.formato,
        imagemBytes
      });
      zip.addFile(resultado.nomeArquivo, resultado.buffer);
      if(resultado.mtlBuffer) zip.addFile(resultado.nomeArquivoMtl, resultado.mtlBuffer);

      await pool.query(
        `INSERT INTO circulo_downloads_3d (membro_id, obra_id, obra_nome, largura, altura, moldura, formato) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [req.membro.id, item.obraId, item.obraNome, item.largura, item.altura, item.moldura, item.formato]);
    }

    const buf = zip.toBuffer();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="ALMARE_modelos-3d.zip"');
    res.send(buf);
  }catch(e){
    console.error('ERRO GERACAO 3D:', e.message);
    res.status(500).send('Erro ao gerar modelo: ' + e.message);
  }
});

app.get('/identificar', membroOpcional, async(req,res)=>{
  const navHtml = req.membro
    ? navBar('identificar', await temFuncaoComImpacto(req.membro.id), await ehEspecificador(req.membro.id))
    : navVisitante('identificar', req);
  res.send(html('Identificar obra',`
    ${navHtml}
    <h2 style="font-size:28px;margin-bottom:8px;">Identificar obra</h2>
    <p style="color:var(--muted);margin-bottom:32px;">Tire uma foto de uma peça física e o sistema reconhece qual obra do acervo ALMARE ela é.</p>
    <div class="card">
      <div class="field">
        <label>Foto da peça</label>
        <input type="file" id="id-foto" accept="image/*" capture="environment" style="width:100%;padding:10px;background:#0d0d0d;border:1px solid var(--border);border-radius:3px;color:#fff">
      </div>
      <div id="id-preview" style="margin:16px 0;"></div>
      <button class="btn btn-primary" id="id-btn" onclick="identificarFoto()">Identificar</button>
      <div id="id-resultado" style="margin-top:20px;"></div>
    </div>
    <script>
      document.getElementById('id-foto').addEventListener('change', function(e){
        const f = e.target.files[0];
        if (!f) return;
        document.getElementById('id-preview').innerHTML = '<img src="'+URL.createObjectURL(f)+'" style="max-width:240px;border-radius:4px;">';
      });
      async function identificarFoto(){
        const inp = document.getElementById('id-foto');
        const btn = document.getElementById('id-btn');
        const res = document.getElementById('id-resultado');
        if (!inp.files[0]) { alert('Escolhe uma foto primeiro.'); return; }
        btn.disabled = true; btn.textContent = 'Identificando...';
        res.innerHTML = '';
        try {
          const fd = new FormData();
          fd.append('foto', inp.files[0]);
          const r = await fetch('/identificar', { method: 'POST', body: fd });
          const texto = await r.text();
          let d; try { d = JSON.parse(texto); } catch(e) { throw new Error('O servidor demorou ou teve uma instabilidade. Tenta de novo.'); }
          if (!r.ok) throw new Error(d.erro || 'Erro ao identificar');
          if (!d.encontrado) {
            res.innerHTML = '<div class="msg-erro">Não consegui identificar com segurança. '+(d.justificativa||'')+'</div>';
          } else {
            res.innerHTML = '<div style="display:flex;gap:16px;align-items:center;padding:16px;border:1px solid var(--gold);border-radius:4px;">'
              + (d.obra.imagem_preview ? '<img src="'+d.obra.imagem_preview+'" style="width:80px;height:80px;object-fit:cover;border-radius:4px;flex-shrink:0;">' : '')
              + '<div><div style="font-family:\\'Cormorant Garamond\\',serif;font-size:20px;">'+d.obra.nome+'</div>'
              + '<div style="font-size:12px;color:var(--muted);margin-bottom:8px;">'+d.obra.codigo+' · '+(d.obra.colecao||'')+' · Confiança: '+d.confianca+'</div>'
              + '<a href="/obra/'+d.obra.id+'/comprar" class="btn btn-outline" style="padding:6px 14px;font-size:11px;">Ver obra</a></div></div>';
          }
        } catch(e) {
          res.innerHTML = '<div class="msg-erro">'+e.message+'</div>';
        }
        btn.disabled = false; btn.textContent = 'Identificar';
      }
    </script>
  `,!!req.membro));
});

app.post('/identificar', membroOpcional, limiteIdentificarVisitante, uploadFoto.single('foto'), async(req,res)=>{
  try {
    if (!req.file) return res.status(400).json({ erro: 'Nenhuma foto enviada' });

    const fotoResized = await sharp(req.file.buffer).resize({ width: 500, height: 500, fit: 'inside' }).jpeg({ quality: 75 }).toBuffer();
    const fotoB64 = fotoResized.toString('base64');

    // Só compara com obras que podem aparecer no Círculo (nada de não publicada, descartada ou em sigilo)
    const obras = await pool.query(`SELECT id, codigo, nome, colecao, imagem_preview FROM almare_obras WHERE imagem_preview IS NOT NULL AND ${OBRA_VISIVEL} ORDER BY id`);
    if (!obras.rows.length) return res.status(404).json({ erro: 'Nenhuma obra cadastrada no acervo ainda' });

    const referencias = [];
    for (const o of obras.rows) {
      try {
        const base64Original = o.imagem_preview.replace(/^data:image\/\w+;base64,/, '');
        const buf = Buffer.from(base64Original, 'base64');
        const mini = await sharp(buf).resize({ width: 300, height: 300, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
        referencias.push({ codigo: o.codigo, nome: o.nome, colecao: o.colecao, b64: mini.toString('base64') });
      } catch (e) {}
    }

    const content = [
      { type: 'text', text: `Voce e um especialista em reconhecimento visual de obras de arte. A primeira imagem abaixo e uma FOTO de uma peca fisica que precisa ser identificada. As imagens seguintes sao referencias do banco de dados, cada uma com um codigo.\n\nCompare a foto com cada referencia considerando: padrao de cores, textura, composicao, formas — mesmo com variacao de iluminacao, angulo ou reflexo.\n\nResponda APENAS com JSON, sem markdown:\n{"codigo_identificado":"ALM-XXX ou null se nenhuma bater","confianca":"Alta/Media/Baixa/Nenhuma","justificativa":"1 frase curta"}` },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: fotoB64 } }
    ];
    referencias.forEach(r => {
      content.push({ type: 'text', text: `Referencia ${r.codigo} — ${r.nome || 'sem nome'} (${r.colecao || 'sem colecao'}):` });
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: r.b64 } });
    });

    const apiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 500, messages: [{ role: 'user', content }] })
    });
    const apiData = await apiRes.json();
    if (apiData.error) throw new Error(apiData.error.message);
    const txt = apiData.content?.map(i => i.text || '').join('') || '';
    const resultado = JSON.parse(txt.replace(/```json|```/g, '').trim());

    if (!resultado.codigo_identificado || resultado.confianca === 'Nenhuma') {
      return res.json({ encontrado: false, justificativa: resultado.justificativa });
    }
    // Devolve só o que a tela mostra — nunca a ficha interna (nota do curador, potencial, produção...)
    const obraEncontrada = await pool.query(`SELECT id, codigo, nome, colecao, imagem_preview FROM almare_obras WHERE codigo=$1 AND ${OBRA_VISIVEL}`, [resultado.codigo_identificado]);
    if (!obraEncontrada.rows.length) return res.json({ encontrado: false, justificativa: 'Código identificado não encontrado no banco' });

    res.json({ encontrado: true, confianca: resultado.confianca, justificativa: resultado.justificativa, obra: obraEncontrada.rows[0] });
  } catch (e) {
    console.error('ERRO IDENTIFICAR:', e.message);
    res.status(500).json({ erro: e.message });
  }
});


// ===== Busca do catálogo =====
// Texto normalizado: minúsculo, sem acento, só letras/números (e "&", "/", ":" pra "P&B", "p/b", "1:1").
// A tela normaliza a busca do mesmo jeito (função normalizar no script do catálogo) — as duas têm que bater.
function normalizarBusca(s){
  const t = String(s==null?'':s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'')
    .replace(/\s*&\s*/g,'&').replace(/[^a-z0-9&\/:]+/g,' ').trim();
  return ' ' + t + ' ';
}
function chaveFiltro(s){ return normalizarBusca(s).trim().replace(/ /g,'-'); }
function textoDeTags(tags){
  if(Array.isArray(tags)) return tags.join(' , ');
  if(tags && typeof tags === 'object') return Object.values(tags).join(' , ');
  return String(tags||'');
}
// Índice por obra, separado por peso: t = nome/código, g = tags, p = cor/paleta, c = coleção, f = ficha curatorial.
// O índice vai dentro da página: só entra o que quem está vendo PODE ver (mesmas regras da ficha da obra).
// Visitante e membro comum: descrição da obra. Embaixador+: perfil de cliente. Especificador/curador: dados de
// especificação. Curador: nota, descrição comercial. Direção artística (interna de produção) nunca entra.
function indiceDeBusca(o, ver){
  ver = ver || {};
  const formato = String(o.formato_recomendado||'').replace(/\s+/g,'');
  const quadrado = formato.startsWith('1:1') || /quadrad/i.test(String(o.orientacao||'')) ? ' quadrado ' : '';
  const campos = [
    o.conceito, o.essencia, o.sensacao_provocada, o.sensacao_central, o.o_que_permanece, o.leitura_da_obra,
    o.analise_estetica, o.elementos_predominantes, o.textura_materia, o.composicao, o.luz,
    o.experiencia_observador, o.ambiente_ideal, o.ambientes_compativeis, o.ambientes_secundarios,
    o.segmento, o.orientacao, o.texto_curatorial
  ];
  if (ver.embaixador || ver.especificador || ver.curador) campos.push(o.perfil_de_cliente);
  if (ver.especificador || ver.curador) campos.push(o.personalidade_da_obra, o.perfil_arquitetonico, o.possibilidade_composicao, o.formato_recomendado, o.nivel_de_destaque);
  if (ver.curador) campos.push(o.nota_curador, o.descricao_comercial);
  const ficha = campos.filter(Boolean).join(' . ') + quadrado;
  return {
    t: normalizarBusca((o.nome||'') + ' ' + (o.codigo||'')),
    g: normalizarBusca(textoDeTags(o.tags)),
    p: normalizarBusca((o.paleta||'') + ' . ' + (o.paleta_detalhe||'')),
    c: normalizarBusca(o.colecao),
    f: normalizarBusca(ficha)
  };
}

app.get('/catalogo',membroOpcional,async(req,res)=>{
  try{
    // Visitante (sem conta) vê o acervo com a ficha pública; membro vê conforme as funções dele
    const fRows=req.membro?await pool.query(`SELECT f.slug FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id WHERE mf.membro_id=$1 AND mf.ativo=true`,[req.membro.id]):{rows:[]};
    const slugs=fRows.rows.map(r=>r.slug);
    const isCurador=slugs.includes('curador');
    const isEspecificador=slugs.includes('especificador');
    const isEmbaixador=slugs.includes('embaixador');
    const navImpacto=slugs.some(s=>['embaixador','especificador','artista','colaborador'].includes(s))?'<a href="/meu-impacto" class="nav-link">Impacto</a>':'';

    // Obra inteira: tags e a ficha curatorial completa entram na busca
    const obras=await pool.query(`SELECT o.* FROM almare_obras o WHERE ${OBRA_VISIVEL} ORDER BY o.colecao, o.nome`);

    // Listas únicas para filtros — sem duplicar por acento ("Dourados e Ambar" = "Dourados e Âmbar");
    // o rótulo mostrado é a grafia mais usada
    const colecoes=[...new Set(obras.rows.map(o=>o.colecao).filter(Boolean))].sort();
    const grafias={};
    obras.rows.forEach(o=>{ if(!o.paleta) return; const k=chaveFiltro(o.paleta); grafias[k]=grafias[k]||{}; grafias[k][o.paleta]=(grafias[k][o.paleta]||0)+1; });
    // rótulo: prefere a grafia com acento ("Dourados e Âmbar"); empate, a mais usada
    const temAcento = s => /[^\x00-\x7f]/.test(s);
    const paletas=Object.keys(grafias).sort().map(k=>({chave:k,label:Object.entries(grafias[k]).sort((a,b)=>(temAcento(b[0])-temAcento(a[0]))||(b[1]-a[1]))[0][0]}));
    // Formato da obra (orientação da ficha; reserva: proporção 1:1 = quadrada)
    const formatoDaObra = o => {
      const ori = String(o.orientacao||'').toLowerCase();
      if (ori.includes('quadrad')) return 'quadrada';
      if (ori.includes('vertical')) return 'vertical';
      if (ori.includes('horizontal')) return 'horizontal';
      return String(o.formato_recomendado||'').replace(/\s+/g,'').startsWith('1:1') ? 'quadrada' : '';
    };
    const contar = f => { const n = {}; obras.rows.forEach(o => { const k = f(o); if (k) n[k] = (n[k]||0) + 1; }); return n; };
    const nFormato = contar(formatoDaObra), nColecao = contar(o => o.colecao ? chaveFiltro(o.colecao) : ''), nPaleta = contar(o => o.paleta ? chaveFiltro(o.paleta) : '');
    const chip = (grupo, valor, rotulo, n) => n ? `<button type="button" class="chip-filtro" data-grupo="${grupo}" data-valor="${esc(valor)}" aria-pressed="false">${esc(rotulo)} <span class="chip-n">${n}</span></button>` : '';
    const gruposFiltro = [
      ['Formato', [['quadrada','Quadrada'],['horizontal','Horizontal'],['vertical','Vertical']].map(([v,r]) => chip('formato', v, r, nFormato[v])).join('')],
      ['Coleção', colecoes.map(cn => chip('colecao', chaveFiltro(cn), cn, nColecao[chaveFiltro(cn)])).join('')],
      ['Cor', paletas.map(pl => chip('paleta', pl.chave, pl.label, nPaleta[pl.chave])).join('')]
    ];
    const indiceBusca={};
    obras.rows.forEach(o=>{ indiceBusca[o.id]=indiceDeBusca(o,{embaixador:isEmbaixador,especificador:isEspecificador,curador:isCurador}); });

    function campo(label,valor){
      if(!valor)return '';
      return `<div style="margin-bottom:14px;"><div style="font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);margin-bottom:4px;">${label}</div><div style="font-size:13px;line-height:1.7;color:#ccc;">${valor}</div></div>`;
    }

    const cardsHtml=obras.rows.map(o=>{
      let detalhe=campo('Conceito',o.conceito)+campo('Essência',o.essencia)+campo('Sensação',o.sensacao_provocada)+campo('O que permanece',o.o_que_permanece)+campo('Ambientes',o.ambientes_compativeis)+campo('Texto curatorial',o.texto_curatorial)+campo('Paleta',o.paleta)+campo('Cores',o.paleta_detalhe);
      if(isEmbaixador||isEspecificador||isCurador) detalhe+=campo('Perfil de cliente',o.perfil_de_cliente);
      if(isEspecificador||isCurador) detalhe+=campo('Nível de destaque',o.nivel_de_destaque)+campo('Personalidade',o.personalidade_da_obra)+campo('Perfil arquitetônico',o.perfil_arquitetonico)+campo('Composição múltipla',o.possibilidade_composicao)+campo('Formato recomendado',o.formato_recomendado);
      // Decisão do Anderson: o Círculo não mostra a nota de potencial (uma obra não vale "mais" que outra pro cliente)
      // nem "tamanhos recomendados" (quem escolhe o tamanho é o cliente). Esses dados ficam só no painel curatorial.
      if(isCurador) detalhe+=campo('Nota do curador',o.nota_curador)+campo('Obs. produção',o.observacoes_producao)+campo('Descrição comercial',o.descricao_comercial);

      const palataAttr=o.paleta?chaveFiltro(o.paleta):'';
      const colecaoAttr=o.colecao?chaveFiltro(o.colecao):'';

      return `<div class="obra-card" data-id="${o.id}" data-colecao="${colecaoAttr}" data-paleta="${palataAttr}" data-formato="${formatoDaObra(o)}" data-nome="${esc((o.nome||'').toLowerCase())}">
        <div onclick="abrirObra(${o.id})" style="cursor:pointer;">
          <div style="position:relative;background:#0d0d0d;border-radius:4px 4px 0 0;overflow:hidden;height:300px;display:flex;align-items:center;justify-content:center;">
            ${o.imagem_preview?`<img src="${o.imagem_preview}" style="max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;" loading="lazy">`:`<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:11px;letter-spacing:.15em;">SEM IMAGEM</div>`}
          </div>
          <div style="padding:16px;background:var(--surface);border:1px solid var(--border);border-top:none;border-radius:0 0 4px 4px;">
            <div style="font-size:10px;letter-spacing:.25em;text-transform:uppercase;color:var(--muted);margin-bottom:4px;">${o.colecao||'—'}</div>
            <div style="font-family:'Cormorant Garamond',serif;font-size:18px;margin-bottom:8px;">${o.nome||'Sem título'}</div>
            <div style="font-size:11px;color:var(--muted);">${o.paleta||''}</div>
            <div class="motivo-busca" style="display:none;margin-top:8px;font-size:11px;color:var(--gold);"></div>
          </div>
        </div>
        <!-- DETALHE (oculto, abre no modal) -->
        <div id="detalhe-${o.id}" style="display:none">${detalhe}${o.tiragem_total?`<div style="margin-top:16px;"><strong style="font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);">Tiragem</strong><div style="font-family:'Cormorant Garamond',serif;font-size:18px;color:var(--gold);margin-top:4px;">${o.tiragem_total} exemplares</div></div>`:''}</div>
      </div>`;
    }).join('');

    const opcoesColecao=colecoes.map(c=>`<option value="${chaveFiltro(c)}">${esc(c)}</option>`).join('');
    const opcoesPaleta=paletas.map(p=>`<option value="${p.chave}">${esc(p.label)}</option>`).join('');
    const exemplosBusca=['branco e preto','azul','dourado','textura','corporativo','quadrado'];

    res.send(html('Catálogo',`
      ${req.membro ? navBar('obras', !!navImpacto, slugs.includes('especificador')) : avisoVisitante() + navVisitante('obras', req)}

      <!-- BARRA DE BUSCA E FILTROS (filtros recolhidos: abrem numa janelinha ao clicar) -->
      <style>
        .barra-catalogo{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:28px;}
        .busca-wrap{position:relative;flex:1;min-width:220px;}
        .sugestoes-busca{display:none;position:absolute;top:calc(100% + 6px);left:0;right:0;z-index:60;background:#111;border:1px solid var(--border);border-radius:4px;padding:10px;gap:6px;flex-wrap:wrap;align-items:center;box-shadow:0 12px 30px rgba(0,0,0,.5);}
        .sugestoes-busca.aberta{display:flex;}
        .sugestoes-busca span{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);margin-right:4px;}
        .exemplo-busca{background:transparent;border:1px solid var(--border);color:var(--text);padding:5px 12px;border-radius:999px;font-size:12px;cursor:pointer;}
        .filtro-drop{position:relative;}
        .filtro-botao{background:#0d0d0d;border:1px solid var(--border);color:var(--text);padding:10px 14px;border-radius:3px;font-size:12px;cursor:pointer;font-family:'Inter',sans-serif;white-space:nowrap;}
        .filtro-botao.tem{border-color:var(--gold);color:var(--gold);font-weight:700;}
        .filtro-painel{display:none;position:absolute;top:calc(100% + 6px);left:0;z-index:60;background:#111;border:1px solid var(--border);border-radius:4px;padding:6px;min-width:230px;max-width:calc(100vw - 40px);max-height:340px;overflow:auto;box-shadow:0 12px 30px rgba(0,0,0,.5);}
        .filtro-drop.ultimo .filtro-painel{left:auto;right:0;}
        .filtro-drop.aberto .filtro-painel{display:block;}
        .chip-filtro{display:flex;align-items:center;gap:10px;width:100%;background:transparent;border:0;color:var(--text);padding:9px 10px;border-radius:3px;font-size:13px;cursor:pointer;font-family:'Inter',sans-serif;text-align:left;}
        .chip-filtro:hover{background:rgba(255,255,255,.05);}
        .chip-filtro::before{content:'';flex-shrink:0;width:15px;height:15px;border:1px solid #666;border-radius:3px;}
        .chip-filtro.ativo{color:var(--gold);font-weight:700;}
        .chip-filtro.ativo::before{content:'✓';background:var(--gold);border-color:var(--gold);color:#0a0a0a;font-size:11px;line-height:15px;text-align:center;font-weight:700;}
        .chip-filtro .chip-n{margin-left:auto;color:var(--muted);font-size:11px;font-weight:400;}
        #limpar-filtros{display:none;background:transparent;border:0;color:var(--gold);text-decoration:underline;font-size:12px;cursor:pointer;padding:4px 0;}
        /* celular: a janelinha ocupa a largura da barra, logo abaixo dela (nunca passa da tela) */
        @media (max-width:640px){
          .barra-catalogo{position:relative;}
          .filtro-drop{position:static;}
          .filtro-painel,.filtro-drop.ultimo .filtro-painel{left:0;right:0;min-width:0;max-width:none;}
        }
      </style>
      <div class="barra-catalogo">
        <div class="busca-wrap">
          <input id="busca" type="search" placeholder="Busque por nome, cor, tag, sensação, ambiente…" aria-label="Buscar obras" oninput="filtrar()" autocomplete="off" style="width:100%;background:#0d0d0d;border:1px solid var(--border);color:var(--text);padding:10px 14px;border-radius:3px;font-size:13px;font-family:'Inter',sans-serif;outline:none;">
          <div class="sugestoes-busca" id="sugestoes-busca"><span>Experimente:</span>${exemplosBusca.map(x=>`<button type="button" class="exemplo-busca" data-q="${esc(x)}">${esc(x)}</button>`).join('')}</div>
        </div>
        ${gruposFiltro.map(([titulo, chips], k) => chips ? `<div class="filtro-drop${k === gruposFiltro.length - 1 ? ' ultimo' : ''}"><button type="button" class="filtro-botao" data-rotulo="${titulo}" aria-expanded="false">${titulo} ▾</button><div class="filtro-painel">${chips}</div></div>` : '').join('')}
        <button type="button" id="limpar-filtros">Limpar filtros</button>
        <span id="contagem" style="font-size:12px;color:var(--muted);white-space:nowrap;">${obras.rows.length} obras</span>
      </div>

      <!-- GRADE -->
      <div id="grade" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:20px;">
        ${cardsHtml}
      </div>
      <div id="sem-resultado" style="display:none;text-align:center;padding:60px 0;color:var(--muted);">Nenhuma obra encontrada.</div>
      <script>var INDICE_BUSCA = ${JSON.stringify(indiceBusca).replace(/</g,'\\u003c')};</script>

      <!-- MODAL DE DETALHE -->
      <div id="modal" onclick="fecharModal(event)" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.85);z-index:1000;overflow-y:auto;padding:40px 20px;">
        <div id="modal-conteudo" onclick="event.stopPropagation()" style="max-width:720px;margin:0 auto;background:#111;border:1px solid #222;border-radius:4px;overflow:hidden;">
          <div style="display:flex;justify-content:flex-end;padding:12px 16px;border-bottom:1px solid #222;">
            <button onclick="fecharModal()" style="background:none;border:none;color:var(--muted);font-size:20px;cursor:pointer;">✕</button>
          </div>
          <div id="modal-body" style="padding:32px;"></div>
        </div>
      </div>

            <style>
        /* Só o FUNDO da prévia muda, e só na moldura preta (cimento queimado pra dar contraste). Carvalho e aço: fundo preto original. A moldura não é alterada. */
        .parede-preta{background-color:#cfcbc4;background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'><filter id='f'><feTurbulence type='fractalNoise' baseFrequency='.95' numOctaves='3' seed='3' stitchTiles='stitch'/><feColorMatrix type='matrix' values='0 0 0 0 .2 0 0 0 0 .19 0 0 0 0 .18 0 0 0 .9 0'/></filter><rect width='240' height='240' filter='url(%23f)'/></svg>"),url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'><filter id='f'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' seed='7' stitchTiles='stitch'/><feColorMatrix type='matrix' values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .6 0'/></filter><rect width='240' height='240' filter='url(%23f)'/></svg>"),url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='500' height='500'><filter id='f'><feTurbulence type='fractalNoise' baseFrequency='.035' numOctaves='4' seed='21' stitchTiles='stitch'/><feColorMatrix type='matrix' values='0 0 0 0 .25 0 0 0 0 .24 0 0 0 0 .22 0 0 0 .75 0'/></filter><rect width='500' height='500' filter='url(%23f)'/></svg>"),url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='900' height='900'><filter id='f'><feTurbulence type='fractalNoise' baseFrequency='.005' numOctaves='5' seed='11' stitchTiles='stitch'/><feColorMatrix type='matrix' values='0 0 0 0 .2 0 0 0 0 .19 0 0 0 0 .18 0 0 0 1.1 0'/></filter><rect width='900' height='900' filter='url(%23f)'/></svg>");}
        .parede-aco_escovado,.parede-carvalho{background:#0d0d0d;}
      </style>
      <script>
        // ===== Busca do catálogo =====
        // Procura em nome, código, tags, cor/paleta, coleção e ficha curatorial inteira; entende sinônimos de cor
        // e de ideia, ignora acento e plural, combina palavras (todas precisam aparecer) e ordena por relevância.
        // (Sem crase, sem cifrão-chave e sem barra invertida: este script vive dentro do modelo da página do servidor.)
        var RE_ACENTO = new RegExp('[' + String.fromCharCode(0x300) + '-' + String.fromCharCode(0x36f) + ']', 'g');
        function normalizar(s){
          var t = String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(RE_ACENTO, '');
          var out = '';
          for (var i = 0; i < t.length; i++){
            var ch = t[i];
            var ok = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '&' || ch === '/' || ch === ':';
            out += ok ? ch : ' ';
          }
          out = out.split(' ').filter(function(x){ return x; }).join(' ');
          out = out.split(' & ').join('&').split('& ').join('&').split(' &').join('&');
          return ' ' + out + ' ';
        }
        // Expressões de várias palavras (procuradas antes de quebrar a busca em palavras)
        var FRASES = [
          { busca: ['preto e branco', 'branco e preto', 'preto branco', 'branco preto', 'p&b', 'p/b', 'pb'],
            acha: ['monocromat', 'monocromia', 'p&b', 'preto e branco', 'branco e preto'] },
          { busca: ['alto padrao'], acha: ['alto padrao', 'premium', 'luxo', 'sofisticad'] },
          { busca: ['obra ancora', 'peca ancora'], acha: ['ancora'] }
        ];
        // Palavras equivalentes (radicais: "dourad" acha dourado, dourada, dourados...)
        var SINONIMOS = [
          ['monocromat', 'monocromia', 'p&b', 'preto e branco', 'branco e preto'],
          ['preto', 'preta', 'negro', 'negra', 'carvao'],
          ['branco', 'branca', 'off white', 'alvo'],
          ['azul', 'azuis', 'anil', 'indigo', 'marinho', 'cobalto', 'turquesa'],
          ['verde', 'verdes', 'esmeralda', 'oliva', 'musgo'],
          ['vermelh', 'rubro', 'carmim', 'escarlate'],
          ['dourad', 'ouro', 'ambar'],
          ['amarel', 'ocre', 'mostarda'],
          ['laranja', 'alaranjad', 'cobre', 'ferrugem'],
          ['marrom', 'terros', 'terra', 'argila', 'terracota'],
          ['bege', 'areia', 'neutro', 'neutra', 'creme'],
          ['cinza', 'grafite', 'chumbo', 'concreto', 'prata', 'pratead'],
          ['rosa', 'rosad'],
          ['roxo', 'violeta', 'lilas', 'purpura'],
          ['brilhant', 'brilho', 'lumino', 'luz', 'polid', 'metalic', 'reflex', 'cintilant'],
          ['colorid', 'vibrant', 'cores'],
          ['quadrad', '1:1'],
          ['vertical', 'retrato'],
          ['horizontal', 'paisagem'],
          ['mar', 'oceano', 'agua', 'onda', 'maritim'],
          ['calm', 'seren', 'tranquil', 'contemplat', 'contemplac', 'silencio', 'paz'],
          ['impactant', 'intens', 'marcant', 'forte'],
          ['corporativ', 'escritorio', 'empresa', 'reuniao', 'recepcao'],
          ['abstrat', 'abstrac'],
          ['geometri', 'geometric']
        ];
        var PALAVRAS_VAZIAS = ' e de da do das dos com para pra em no na nos nas o a os as um uma que por tipo quadro quadros obra obras peca pecas ';
        var PESO = { t: 10, g: 6, p: 6, c: 4, f: 1 };
        var MOTIVO = { t: 'nome', g: 'tags', p: 'cor/paleta', c: 'coleção', f: 'ficha curatorial' };

        function grupoDe(palavra){
          for (var i = 0; i < SINONIMOS.length; i++){
            for (var j = 0; j < SINONIMOS[i].length; j++){
              var s = SINONIMOS[i][j];
              if (palavra === s || (s.length >= 4 && palavra.indexOf(s) === 0)) return SINONIMOS[i];
            }
          }
          return null;
        }
        function alternativasDe(palavra){
          var alts = [palavra];
          if (palavra.length > 4 && palavra.slice(-2) === 'es') alts.push(palavra.slice(0, -2));
          if (palavra.length > 3 && palavra.slice(-1) === 's') alts.push(palavra.slice(0, -1));
          var g = grupoDe(palavra) || grupoDe(alts[alts.length - 1]);
          return g ? alts.concat(g) : alts;
        }
        // Palavra curta (até 3 letras) só vale inteira; maior vale como começo de palavra ("azu" não, "textur" sim)
        function contem(texto, alt){
          if (!texto) return false;
          return alt.length <= 3 ? texto.indexOf(' ' + alt + ' ') >= 0 : texto.indexOf(' ' + alt) >= 0;
        }
        function entenderBusca(q){
          var s = normalizar(q);
          var grupos = [];
          FRASES.forEach(function(f){
            f.busca.forEach(function(b){
              var alvo = ' ' + b + ' ';
              if (s.indexOf(alvo) >= 0){ grupos.push(f.acha); s = s.split(alvo).join(' '); }
            });
          });
          s.split(' ').forEach(function(p){
            if (!p || PALAVRAS_VAZIAS.indexOf(' ' + p + ' ') >= 0) return;
            grupos.push(alternativasDe(p));
          });
          return grupos;
        }
        function pontuar(idx, grupos){
          var total = 0, motivos = {};
          for (var i = 0; i < grupos.length; i++){
            var melhor = 0, campo = null, outrosFortes = 0;
            for (var k in PESO){
              var achou = false;
              for (var j = 0; j < grupos[i].length; j++){
                if (contem(idx[k], grupos[i][j])){ achou = true; break; }
              }
              if (!achou) continue;
              if (PESO[k] > melhor){ if (campo && PESO[campo] > 1) outrosFortes++; melhor = PESO[k]; campo = k; }
              else if (PESO[k] > 1) outrosFortes++;
            }
            if (!melhor) return null;          // todas as palavras precisam aparecer
            // Bater em mais de um campo importante (ex.: paleta E tags) sobe a obra na lista
            total += melhor + outrosFortes * 3;
            motivos[MOTIVO[campo]] = true;
          }
          return { pontos: total, motivos: Object.keys(motivos) };
        }

        var ORDEM_ORIGINAL = null;
        function filtrar(){
          var grade = document.getElementById('grade');
          var cards = Array.prototype.slice.call(document.querySelectorAll('.obra-card'));
          if (!ORDEM_ORIGINAL) ORDEM_ORIGINAL = cards.slice();
          var q = document.getElementById('busca').value;
          var F = FILTROS_ATIVOS;
          var grupos = entenderBusca(q);
          var resultados = [];
          cards.forEach(function(c){
            var r = grupos.length ? pontuar(INDICE_BUSCA[c.dataset.id] || {}, grupos) : { pontos: 0, motivos: [] };
            // dentro de um grupo as escolhas SOMAM (quadrada OU horizontal); entre grupos se COMBINAM
            var ok = !!r
              && (!F.formato.length || F.formato.indexOf(c.dataset.formato) >= 0)
              && (!F.colecao.length || F.colecao.indexOf(c.dataset.colecao) >= 0)
              && (!F.paleta.length || F.paleta.indexOf(c.dataset.paleta) >= 0);
            c.style.display = ok ? '' : 'none';
            var m = c.querySelector('.motivo-busca');
            if (m){
              if (ok && grupos.length){ m.textContent = 'Encontrada por: ' + r.motivos.join(', '); m.style.display = 'block'; }
              else { m.textContent = ''; m.style.display = 'none'; }
            }
            if (ok) resultados.push({ card: c, pontos: r.pontos });
          });
          // Mais relevante primeiro; sem busca, volta à ordem original
          if (grupos.length){
            resultados.slice().sort(function(a, b){ return b.pontos - a.pontos; }).forEach(function(x){ grade.appendChild(x.card); });
          } else {
            ORDEM_ORIGINAL.forEach(function(c){ grade.appendChild(c); });
          }
          var n = resultados.length;
          document.getElementById('contagem').textContent = n + ' obra' + (n !== 1 ? 's' : '');
          var sem = document.getElementById('sem-resultado');
          sem.textContent = q.trim()
            ? 'Nenhuma obra para "' + q.trim() + '". Tente uma cor, uma sensação, um ambiente ou parte do nome.'
            : 'Nenhuma obra encontrada.';
          sem.style.display = n === 0 ? 'block' : 'none';
        }
        // Filtros de várias escolhas: Formato, Coleção e Cor (pode marcar mais de uma opção em cada)
        var FILTROS_ATIVOS = { formato: [], colecao: [], paleta: [] };
        function atualizarLimparFiltros(){
          var algum = FILTROS_ATIVOS.formato.length || FILTROS_ATIVOS.colecao.length || FILTROS_ATIVOS.paleta.length;
          document.getElementById('limpar-filtros').style.display = algum ? 'inline-block' : 'none';
          // cada botão mostra quantas opções estão marcadas: "Cor (2)"
          document.querySelectorAll('.filtro-drop').forEach(function(d){
            var botao = d.querySelector('.filtro-botao');
            var n = d.querySelectorAll('.chip-filtro.ativo').length;
            botao.textContent = botao.getAttribute('data-rotulo') + (n ? ' (' + n + ')' : '') + ' ▾';
            botao.classList.toggle('tem', n > 0);
          });
        }
        function fecharJanelinhas(exceto){
          document.querySelectorAll('.filtro-drop.aberto').forEach(function(d){ if (d !== exceto){ d.classList.remove('aberto'); d.querySelector('.filtro-botao').setAttribute('aria-expanded', 'false'); } });
        }
        document.querySelectorAll('.filtro-drop').forEach(function(d){
          d.querySelector('.filtro-botao').addEventListener('click', function(e){
            e.stopPropagation();
            fecharJanelinhas(d);
            var abre = !d.classList.contains('aberto');
            d.classList.toggle('aberto', abre);
            this.setAttribute('aria-expanded', abre ? 'true' : 'false');
          });
          d.querySelector('.filtro-painel').addEventListener('click', function(e){ e.stopPropagation(); });
        });
        var caixaSugestoes = document.getElementById('sugestoes-busca');
        var campoBusca = document.getElementById('busca');
        function mostrarSugestoes(){ caixaSugestoes.classList.toggle('aberta', !campoBusca.value.trim()); }
        campoBusca.addEventListener('focus', function(){ fecharJanelinhas(null); mostrarSugestoes(); });
        campoBusca.addEventListener('input', mostrarSugestoes);
        campoBusca.addEventListener('click', function(e){ e.stopPropagation(); });
        caixaSugestoes.addEventListener('mousedown', function(e){ e.preventDefault(); });
        document.addEventListener('click', function(){ fecharJanelinhas(null); caixaSugestoes.classList.remove('aberta'); });
        document.addEventListener('keydown', function(e){ if (e.key === 'Escape'){ fecharJanelinhas(null); caixaSugestoes.classList.remove('aberta'); } });
        document.querySelectorAll('.chip-filtro').forEach(function(b){
          b.addEventListener('click', function(){
            var lista = FILTROS_ATIVOS[b.getAttribute('data-grupo')];
            var valor = b.getAttribute('data-valor');
            var pos = lista.indexOf(valor);
            if (pos >= 0) lista.splice(pos, 1); else lista.push(valor);
            b.classList.toggle('ativo', pos < 0);
            b.setAttribute('aria-pressed', pos < 0 ? 'true' : 'false');
            atualizarLimparFiltros();
            filtrar();
          });
        });
        document.getElementById('limpar-filtros').addEventListener('click', function(){
          FILTROS_ATIVOS = { formato: [], colecao: [], paleta: [] };
          document.querySelectorAll('.chip-filtro').forEach(function(b){ b.classList.remove('ativo'); b.setAttribute('aria-pressed', 'false'); });
          atualizarLimparFiltros();
          filtrar();
        });
        document.querySelectorAll('.exemplo-busca').forEach(function(b){
          b.addEventListener('click', function(){
            document.getElementById('busca').value = b.getAttribute('data-q');
            caixaSugestoes.classList.remove('aberta');
            filtrar();
            document.getElementById('busca').focus();
          });
        });

        function abrirObra(id){
          if (window.gtag) window.gtag('event', 'ver_obra', { obra_id: String(id) });
          const src=document.getElementById('detalhe-'+id);
          if(!src)return;
          const card=src.closest('.obra-card');
          const img=card.querySelector('img');
          const nome=card.querySelector('[style*="Cormorant"]').textContent;
          const colecao=card.querySelector('[style*="text-transform"]').textContent;
          let html='';
          if(img){
            html+=\`<div id="parede-preview" class="parede-preta" style="text-align:center;margin-bottom:16px;padding:24px;">
              <div id="moldura-preview" style="display:inline-block;border:2px solid #1a1a1a;padding:3px;background:#0a0a0a;">
                <img src="\${img.src}" style="max-width:100%;max-height:480px;width:auto;height:auto;object-fit:contain;display:block;">
              </div>
            </div>\`;
            html+=\`<div style="display:flex;gap:8px;align-items:center;justify-content:center;margin-bottom:24px;">
              <span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);margin-right:8px;">Moldura:</span>
              <button type="button" onclick="trocarMolduraModal('#1a1a1a',this)" data-cor="preta" style="width:32px;height:32px;background:#1a1a1a;border:2px solid var(--gold);border-radius:3px;cursor:pointer;" title="Preta"></button>
              <button type="button" onclick="trocarMolduraModal('#5c4a2e',this)" data-cor="carvalho" style="width:32px;height:32px;background:#5c4a2e;border:2px solid var(--border);border-radius:3px;cursor:pointer;" title="Carvalho"></button>
              <button type="button" onclick="trocarMolduraModal('#9a9a9a',this)" data-cor="aco_escovado" style="width:32px;height:32px;background:linear-gradient(135deg,#aaa,#777);border:2px solid var(--border);border-radius:3px;cursor:pointer;" title="Aço escovado"></button>
            </div>\`;
          }
          html+=\`<div style="font-size:10px;letter-spacing:.25em;text-transform:uppercase;color:var(--muted);margin-bottom:6px;">\${colecao}</div>\`;
          html+=\`<h2 style="font-family:'Cormorant Garamond',serif;font-size:28px;font-weight:400;margin-bottom:24px;">\${nome}</h2>\`;
          html+=\`<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 32px;">\${src.innerHTML}</div>\`;
          html+=\`<a href="/obra/\${id}/comprar" class="btn btn-primary btn-full" style="margin-top:24px;">Adicionar ao carrinho</a>\`;
          document.getElementById('modal-body').innerHTML=html;
          document.getElementById('modal').style.display='block';
          document.body.style.overflow='hidden';
        }

        function trocarMolduraModal(cor, btn){
          const el = document.getElementById('moldura-preview');
          if(el) el.style.borderColor = cor;
          const parede = document.getElementById('parede-preview');
          if(parede && btn.dataset.cor) parede.className = 'parede-' + btn.dataset.cor;
          const grupo = btn.parentElement;
          grupo.querySelectorAll('button').forEach(b=>{ b.style.borderColor = 'var(--border)'; });
          btn.style.borderColor = 'var(--gold)';
        }

        function fecharModal(e){
          if(e&&e.target!==document.getElementById('modal')&&e.type!=='click')return;
          document.getElementById('modal').style.display='none';
          document.body.style.overflow='';
        }
        document.addEventListener('keydown',e=>{if(e.key==='Escape')fecharModal();});
      </script>
    `,!!req.membro));
  }catch(e){res.send(html('Catálogo',`<div class="msg-erro">${esc(e.message)}</div>`,!!req.membro));}
});

// ─── IMPACTO ──────────────────────────────────────────────────────────────────
app.get('/meu-impacto',authMembro,async(req,res)=>{
  try{
    await liberarBonusVencidos(req.membro.id); // solta pro saldo qualquer bônus que já passou da carência de 10 dias
    const trans=await pool.query('SELECT * FROM circulo_transacoes WHERE membro_id=$1 ORDER BY criado_em DESC',[req.membro.id]);
    const saldo=await pool.query('SELECT * FROM circulo_saldo_credito WHERE membro_id=$1',[req.membro.id]);
    const s=saldo.rows[0]||{saldo_disponivel:0,saldo_total:0};
    const linhas=trans.rows.map(t=>{
      const dataDisp = t.disponivel_em ? new Date(t.disponivel_em).toLocaleDateString('pt-BR') : '—';
      const celulaData = t.status==='pago' ? '<span style="color:var(--muted)">liberado</span>' : dataDisp;
      return `<tr><td>Obra #${t.obra_id}</td><td>R$ ${parseFloat(t.valor_obra).toFixed(2).replace('.',',')}</td><td><span class="badge ${t.modalidade==='credito'?'badge-gold':'badge-muted'}">${t.modalidade==='credito'?'Crédito':'Cashback'}</span></td><td style="color:var(--gold)">R$ ${parseFloat(t.valor_beneficio).toFixed(2).replace('.',',')}</td><td><span class="badge ${t.status==='pago'?'badge-success':'badge-pending'}">${t.status}</span></td><td style="font-size:12px;color:var(--muted)">${celulaData}</td></tr>`;
    }).join('');
    res.send(html('Impacto',`${await navBar('impacto', true, await ehEspecificador(req.membro.id))}<div class="grid-2" style="margin-bottom:32px;"><div class="stat-box"><div class="num">R$ ${parseFloat(s.saldo_disponivel).toFixed(2).replace('.',',')}</div><div class="lbl">Crédito disponível</div></div><div class="stat-box"><div class="num">R$ ${parseFloat(s.saldo_total).toFixed(2).replace('.',',')}</div><div class="lbl">Total histórico</div></div></div><div class="card"><h3 style="font-size:18px;margin-bottom:20px;">Histórico</h3>${trans.rows.length?`<table><thead><tr><th>Obra</th><th>Valor</th><th>Modalidade</th><th>Benefício</th><th>Status</th><th>Disponível em</th></tr></thead><tbody>${linhas}</tbody></table>`:'<p style="color:var(--muted)">Nenhuma venda ainda.</p>'}</div>`,true));
  }catch(e){res.send(html('Impacto',`<div class="msg-erro">${e.message}</div>`,true));}
});

// ─── VOZ ──────────────────────────────────────────────────────────────────────
app.get('/sugestoes',authMembro,async(req,res)=>{
  const lista=await pool.query('SELECT * FROM circulo_sugestoes WHERE membro_id=$1 ORDER BY criado_em DESC',[req.membro.id]);
  const itens=lista.rows.map(s=>`<div style="padding:16px 0;border-bottom:1px solid var(--border);"><div style="display:flex;justify-content:space-between;margin-bottom:6px;"><span class="badge ${s.status==='incorporada'?'badge-success':s.status==='em_analise'?'badge-pending':'badge-muted'}">${s.status}</span><span style="font-size:11px;color:var(--muted)">${new Date(s.criado_em).toLocaleDateString('pt-BR')}</span></div><p style="font-size:13px;line-height:1.6;">${s.texto}</p>${s.resposta?`<p style="font-size:12px;color:var(--gold);margin-top:8px;font-style:italic;">↳ ${s.resposta}</p>`:''}</div>`).join('');
  res.send(html('Voz',`${await navBar('voz', await temFuncaoComImpacto(req.membro.id), await ehEspecificador(req.membro.id))}<h2 style="font-size:28px;margin-bottom:8px;">Sua voz no Círculo</h2><p style="color:var(--muted);margin-bottom:32px;">Sugira temas, formatos, ambientes. Anderson lê tudo.</p><div class="card" style="margin-bottom:24px;"><form method="POST" action="/sugestoes"><div class="field"><label>Sua sugestão</label><textarea name="texto" required placeholder="Uma ideia..."></textarea></div><button type="submit" class="btn btn-primary">Enviar</button></form></div>${lista.rows.length?`<div class="card"><h3 style="font-size:16px;margin-bottom:16px;">Anteriores</h3>${itens}</div>`:''}`,true));
});
app.post('/sugestoes',authMembro,async(req,res)=>{
  await pool.query('INSERT INTO circulo_sugestoes (membro_id,texto) VALUES ($1,$2)',[req.membro.id,req.body.texto]);
  res.redirect('/sugestoes');
});

// ─── CONVIDAR ─────────────────────────────────────────────────────────────────
const destinoInterno = v => /^\/(?![\/\\])[^\s\\]*$/.test(String(v||'')) ? String(v) : '/portal';
app.get('/como-chamar', authMembro, async(req,res)=>{
  const voltar = destinoInterno(req.query.voltar);
  const m = (await pool.query('SELECT nome, apelido FROM circulo_membros WHERE id=$1',[req.membro.id])).rows[0];
  if(!m || m.apelido) return res.redirect(voltar);
  res.send(html('Como podemos chamar você?',`<div class="container-sm" style="padding:24px 0 64px;">
    <h2 style="font-size:36px;line-height:1.1;margin-bottom:14px;">Como podemos chamar você?</h2>
    <p style="color:#b5ad9f;font-size:15px;line-height:1.7;margin-bottom:28px;">Seu cadastro está em nome de ${esc(m.nome)}. Conte o nome do dia a dia, aquele que as pessoas usam com você. É com ele que os seus convites chegam assinados.</p>
    ${req.query.erro?'<div class="msg-erro" role="alert">Escreva o nome como você gosta de ser chamado.</div>':''}
    <form method="POST" action="/como-chamar">
      <input type="hidden" name="voltar" value="${esc(voltar)}">
      <div class="field"><label for="apelido">Como gosta de ser chamado</label><input id="apelido" name="apelido" required maxlength="40" autofocus autocomplete="nickname" placeholder="Ex.: Júnior" style="font-size:18px;padding:16px;"></div>
      <button class="btn btn-primary btn-full">Continuar</button>
    </form>
    <p style="color:#a49c8e;font-size:13px;margin-top:18px;">Você pode mudar depois em Meus dados.</p></div>`,true));
});
app.post('/como-chamar', authMembro, async(req,res)=>{
  const voltar = destinoInterno(req.body.voltar), apelido = nomeConvidado(req.body.apelido);
  if(!apelido) return res.redirect('/como-chamar?erro=1&voltar='+encodeURIComponent(voltar));
  await pool.query('UPDATE circulo_membros SET apelido=$1 WHERE id=$2',[apelido, req.membro.id]);
  res.redirect(voltar);
});
app.post('/meu-convite/nome',authMembro,async(req,res)=>{
  try{ const apelido=nomeConvidado(req.body.apelido); await pool.query('UPDATE circulo_membros SET apelido=$1 WHERE id=$2',[apelido||null, req.membro.id]); res.json({ apelido }); }
  catch(e){ console.error('Salvar apelido:', e.message); res.status(500).json({ erro:'Não foi possível salvar agora.' }); }
});
app.get('/meu-convite',authMembro,async(req,res)=>{
  const c=(await pool.query('SELECT c.codigo, c.usos, m.nome, m.apelido FROM circulo_convites c JOIN circulo_membros m ON m.id=c.membro_id WHERE c.membro_id=$1 AND c.ativo=true ORDER BY c.id LIMIT 1',[req.membro.id])).rows[0];
  const espec=await ehEspecificador(req.membro.id);
  const nav=navBar('convidar', await temFuncaoComImpacto(req.membro.id), espec);
  res.send(html('Convidar',`${nav}<div class="container-sm" style="padding:0;"><h2 style="font-size:30px;margin-bottom:8px;">Convidar para o Círculo</h2>
    <p style="color:#a49c8e;line-height:1.7;margin-bottom:24px;">${espec?'Escreva o nome do seu cliente e envie. Quem entra pelo seu convite fica ligado a você.':'Escreva o nome da pessoa e envie o convite para quem você acredita que pertence ao Círculo.'}</p>
    ${c?blocoConvite([{nome:c.apelido||c.nome,completo:c.nome,apelido:c.apelido||'',salvar:'/meu-convite/nome',eu:true,link:`${BASE_URL}/convite/${c.codigo}`}]):'<div class="msg-erro">Seu convite ainda não foi criado. Fale com a ALMARE.</div>'}
    <p style="margin-top:20px;font-size:13px;color:#a49c8e;">${c&&c.usos?(c.usos==1?'1 pessoa entrou':c.usos+' pessoas entraram')+' pelo seu convite.':'Ninguém entrou pelo seu convite ainda.'}</p></div>`,true));
});

// ════════════════════════════════════════════════════════════════
// ADMIN
// ════════════════════════════════════════════════════════════════
app.get('/admin/login',(req,res)=>res.send(html('Admin',`<div class="container-sm"><h2 style="font-size:24px;margin-bottom:32px;">Painel Admin</h2>${req.query.erro?`<div class="msg-erro">${req.query.erro}</div>`:''}<form method="POST" action="/admin/login"><div class="field"><label>Senha</label><input type="password" name="senha" required></div><button type="submit" class="btn btn-primary btn-full">Entrar</button></form></div>`)));
app.post('/admin/login',(req,res)=>{
  if(req.body.senha!==ADMIN_SENHA)return res.redirect('/admin/login?erro=Senha+incorreta');
  res.cookie('circulo_admin',gerarToken({admin:true}),{httpOnly:true,maxAge:8*60*60*1000});
  res.redirect('/admin');
});
app.get('/admin/logout',(req,res)=>{res.clearCookie('circulo_admin');res.redirect('/admin/login');});


// ─── SINCRONIZAR MEMBROS ANTIGOS COM O BLING (retroativo, so nome+email — sem documento/endereco que nunca foram guardados) ──
// ─── Relatório de contatos duplicados no Bling (SOMENTE LEITURA: não cria, não altera, não apaga) ─────
// Junta grupos com mesmo CPF/CNPJ, mesmo nome ou mesmo e-mail, e contatos sem CPF com nome de membro
// (criados pelo antigo botão "Sincronizar pendentes"). Em cada grupo sugere qual MANTER: o vinculado a um
// membro do Círculo; senão o mais completo (com CPF e endereço); senão o mais antigo.
async function blingGetLento(caminho){
  for (let tentativa = 0; tentativa < 4; tentativa++) {
    const token = await getBlingToken();
    const r = await fetch('https://api.bling.com.br/Api/v3' + caminho, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    await new Promise(ok => setTimeout(ok, 380)); // abaixo do limite de 3 req/s do Bling
    if (r.status === 429) { await new Promise(ok => setTimeout(ok, 1500)); continue; }
    if (!r.ok) throw new Error('Bling respondeu ' + r.status + ' em ' + caminho);
    return r.json();
  }
  throw new Error('Bling limitou as consultas (429) em ' + caminho);
}
// Roda em segundo plano (pode levar minutos: o e-mail só vem consultando contato por contato, e o Bling
// limita a 3 consultas/s). Resultado e progresso ficam guardados em circulo_relatorios.
let _relatorioDuplicadosRodando = false;
async function salvarRelatorio(campos){
  await pool.query(`INSERT INTO circulo_relatorios (nome, status, progresso, resultado, atualizado_em) VALUES ('duplicados_bling', $1, $2, $3, NOW())
    ON CONFLICT (nome) DO UPDATE SET status=$1, progresso=$2, resultado=COALESCE($3, circulo_relatorios.resultado), atualizado_em=NOW()`,
    [campos.status, campos.progresso || '', campos.resultado ? JSON.stringify(campos.resultado) : null]);
}
async function gerarRelatorioDuplicados(){
  if (_relatorioDuplicadosRodando) return;
  _relatorioDuplicadosRodando = true;
  try {
    await salvarRelatorio({ status: 'rodando', progresso: 'lendo a lista de contatos' });
    const todos = [];
    for (let pagina = 1; pagina <= 200; pagina++) {
      const d = await blingGetLento('/contatos?pagina=' + pagina + '&limite=100');
      const lista = (d && d.data) || [];
      todos.push(...lista);
      if (lista.length < 100) break;
    }
    const detalhe = {};
    for (let k = 0; k < Math.min(todos.length, 5000); k++) {
      const id = String(todos[k].id);
      try { const d = await blingGetLento('/contatos/' + id); detalhe[id] = (d && d.data) || {}; } catch (e) { detalhe[id] = { erro: e.message }; }
      if (k % 25 === 0) await salvarRelatorio({ status: 'rodando', progresso: 'detalhes ' + k + ' de ' + todos.length });
    }
    const membros = (await pool.query('SELECT id, nome, email, bling_id FROM circulo_membros')).rows;
    const vinculo = {}; membros.forEach(m => { if (m.bling_id) vinculo[String(m.bling_id)] = m; });
    const nomesMembros = new Set(membros.map(m => normNome(m.nome)));
    const docDe = c => String(c.numeroDocumento || '').replace(/\D/g, '');
    const agrupar = chave => { const g = {}; todos.forEach(c => { const k = chave(c); if (k) (g[k] = g[k] || []).push(c); }); return Object.values(g).filter(x => x.length > 1); };
    const porDoc = agrupar(c => docDe(c).length >= 11 ? docDe(c) : null);
    const porNome = agrupar(c => normNome(c.nome) || null);
    const porEmail = agrupar(c => { const e = String((detalhe[String(c.id)] || {}).email || '').trim().toLowerCase(); return e || null; });
    const semCpfDeMembro = todos.filter(c => docDe(c).length < 11 && nomesMembros.has(normNome(c.nome)));
    const linha = c => {
      const d = detalhe[String(c.id)] || {}; const g = (d.endereco && d.endereco.geral) || {};
      const m = vinculo[String(c.id)];
      return { id: String(c.id), nome: c.nome || '', documento: docDe(c), email: d.email || '', telefone: d.celular || d.telefone || c.celular || c.telefone || '',
        cidade: [g.municipio, g.uf].filter(Boolean).join('/'), endereco: [g.endereco, g.numero].filter(Boolean).join(', '), situacao: c.situacao || '',
        membro_vinculado: m ? (m.nome + ' (membro #' + m.id + ')') : '' };
    };
    const montar = (grupos, tipo) => grupos.map((grupo, i) => {
      const linhas = grupo.map(linha);
      const pontos = l => (l.membro_vinculado ? 1000 : 0) + (l.documento ? 100 : 0) + (l.endereco ? 10 : 0) - Number(l.id) / 1e12;
      const manter = linhas.slice().sort((a, b) => pontos(b) - pontos(a))[0];
      return { tipo, grupo: i + 1, manter: manter.id, contatos: linhas.map(l => Object.assign(l, { sugestao: l.id === manter.id ? 'MANTER' : 'Duplicado de #' + manter.id + ' — mesclar ou apagar' })) };
    });
    await salvarRelatorio({ status: 'pronto', progresso: todos.length + ' contatos analisados', resultado: {
      gerado_em: new Date().toISOString(), total_contatos: todos.length,
      grupos: [].concat(montar(porDoc, 'Mesmo CPF/CNPJ'), montar(porNome, 'Mesmo nome'), montar(porEmail, 'Mesmo e-mail')),
      sem_cpf_com_nome_de_membro: semCpfDeMembro.map(linha)
    } });
  } catch (e) {
    await salvarRelatorio({ status: 'erro', progresso: e.message }).catch(() => {});
  } finally { _relatorioDuplicadosRodando = false; }
}
// ?gerar=1 dispara (se não estiver rodando); sem parâmetro, devolve progresso e o último resultado
app.get('/admin/bling/duplicados.json', authAdmin, async (req, res) => {
  try {
    if (req.query.gerar === '1' && !_relatorioDuplicadosRodando) { gerarRelatorioDuplicados(); await new Promise(ok => setTimeout(ok, 300)); }
    const r = await pool.query("SELECT status, progresso, resultado, atualizado_em FROM circulo_relatorios WHERE nome='duplicados_bling'");
    res.json(r.rows[0] || { status: 'nunca gerado' });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

app.post('/admin/bling/sincronizar', authAdmin, async (req, res) => {
  // Não há mais botão: a sincronização é automática. A rota fica só por compatibilidade e não duplica nada.
  await sincronizarPendentesCadastro();
  res.redirect('/admin');
});

// ─── ADMIN — MODELOS 3D: dashboard de downloads (a geracao e sob demanda, nao ha upload) ──
app.get('/admin/modelos-3d', authAdmin, async(req,res)=>{
  const stats = await pool.query(`SELECT COUNT(*) total, COUNT(DISTINCT membro_id) especificadores FROM circulo_downloads_3d`);
  const topObras = await pool.query(`SELECT obra_nome, COUNT(*) qtd FROM circulo_downloads_3d GROUP BY obra_nome ORDER BY qtd DESC LIMIT 10`);
  const recentes = await pool.query(`
    SELECT d.*, m.nome as membro_nome FROM circulo_downloads_3d d
    LEFT JOIN circulo_membros m ON m.id=d.membro_id
    ORDER BY d.baixado_em DESC LIMIT 20`);
  const nomesMoldura = {preta:'Preta', carvalho:'Carvalho', aco_escovado:'Aço escovado'};

  let corpo = `<a href="/admin" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);">← Voltar ao admin</a>`;
  corpo += `<h2 style="font-size:28px;margin:12px 0 8px;">Modelos 3D</h2>`;
  corpo += `<p style="color:var(--muted);font-size:13px;margin-bottom:24px;">Os arquivos sao gerados na hora do pedido do especificador — nao ha upload manual.</p>`;

  corpo += `<div class="grid-3" style="margin-bottom:24px;">
    <div class="stat-box"><div class="num">${stats.rows[0].total}</div><div class="lbl">Downloads totais</div></div>
    <div class="stat-box"><div class="num">${stats.rows[0].especificadores}</div><div class="lbl">Especificadores ativos</div></div>
  </div>`;

  if(topObras.rows.length){
    corpo += `<div class="card" style="margin-bottom:24px;"><div style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);margin-bottom:10px;">Mais baixadas</div>`;
    topObras.rows.forEach(t => { corpo += `<div style="display:flex;justify-content:space-between;padding:6px 0;font-size:13px;"><span>${t.obra_nome}</span><span style="color:var(--gold);">${t.qtd}</span></div>`; });
    corpo += `</div>`;
  }

  if(recentes.rows.length){
    corpo += `<div class="card"><div style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);margin-bottom:10px;">Downloads recentes</div>`;
    recentes.rows.forEach(d => {
      corpo += `<div style="display:flex;justify-content:space-between;padding:6px 0;border-top:1px solid var(--border);font-size:12px;">
        <span>${d.obra_nome} · ${d.largura}×${d.altura}cm · ${nomesMoldura[d.moldura]||d.moldura} · .${d.formato}</span>
        <span style="color:var(--muted);">${d.membro_nome||'—'}</span>
      </div>`;
    });
    corpo += `</div>`;
  } else {
    corpo += `<div class="card"><p style="color:var(--muted)">Nenhum download ainda.</p></div>`;
  }

  res.send(html('Modelos 3D', corpo));
});



const instagramAlmare = require('./almare-instagram')(app, { pool, authAdmin, html, esc });
const { campoEspecificador } = require('./almare-lancar')(app, { pool, authAdmin, html, esc, OBRA_VISIVEL, MOLDURA_NOME, tamanhosDaObra, confirmarPagamentoPedido, garantirLinkPublico, blocoConvite, nomeConvidado, BASE_URL });
require('./almare-fila')(app, { pool, authAdmin, html, esc, instagram: instagramAlmare });
app.get('/admin',authAdmin,async(req,res)=>{
  // Estado REAL do cadastro do grupo: grava uma pessoa de teste? Não basta "tem token".
  const cadastroStatus = await (async () => {
    if (!VISTA_SIGNA_TOKEN) return { ligado:false, ok:false, motivo:'falta a chave de integração (VISTA_SIGNA_TOKEN)' };
    try {
      const r = await fetch(VISTA_SIGNA_BASE_URL + '/api/integracao/erp/pessoas?q=' + Date.now(),
        { headers:{ Accept:'application/json', 'x-integracao-token': VISTA_SIGNA_TOKEN }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error('o Vista Signa respondeu ' + r.status);
      return { ligado:true, ok:true };
    } catch (e) { return { ligado:true, ok:false, motivo:e.message }; }
  })();
  const cadastroOk = cadastroStatus.ligado && cadastroStatus.ok;
  const fmtDataHora = d => d ? new Date(d).toLocaleString('pt-BR',{timeZone:'America/Fortaleza',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}) : '';
  const situacaoContatos = await pool.query(`SELECT
      COUNT(*) FILTER (WHERE vista_signa_id IS NULL AND length(regexp_replace(COALESCE(documento,''),'\\D','','g')) >= 11 AND vista_signa_erro IS NULL) AS aguardando,
      COUNT(*) FILTER (WHERE vista_signa_id IS NULL AND length(regexp_replace(COALESCE(documento,''),'\\D','','g')) < 11) AS sem_documento,
      COUNT(*) FILTER (WHERE vista_signa_id IS NULL AND vista_signa_erro IS NOT NULL) AS com_erro
    FROM circulo_membros`).catch(()=>({rows:[{aguardando:0,sem_documento:0,com_erro:0}]}));
  const sc = situacaoContatos.rows[0];
  const errosContatos = parseInt(sc.com_erro) ? (await pool.query(`SELECT nome, vista_signa_erro FROM circulo_membros WHERE vista_signa_id IS NULL AND vista_signa_erro IS NOT NULL ORDER BY vista_signa_erro_em DESC LIMIT 5`)).rows : [];
  // Funções pendentes de aprovação
  // Funil de arquitetos — últimos 30 dias, total e por origem (campanha do anúncio)
  const funilSql = `SELECT COUNT(DISTINCT visitante) FILTER (WHERE evento='visita') AS visitantes,
      COUNT(DISTINCT COALESCE(visitante, 'm'||membro_id)) FILTER (WHERE evento='clique') AS cliques,
      COUNT(*) FILTER (WHERE evento='cadastro') AS cadastros, COUNT(*) FILTER (WHERE evento='pedido') AS pedidos,
      COUNT(*) FILTER (WHERE evento='aprovado') AS aprovados`;
  const funilTotal = (await pool.query(funilSql + ` FROM circulo_funil WHERE criado_em > NOW() - INTERVAL '30 days'`).catch(()=>({rows:[{}]}))).rows[0] || {};
  const funilOrigem = (await pool.query(funilSql + `, COALESCE(origem,'direto (sem campanha)') AS origem FROM circulo_funil WHERE criado_em > NOW() - INTERVAL '30 days' GROUP BY 6 ORDER BY 1 DESC LIMIT 8`).catch(()=>({rows:[]}))).rows;
  const pendentes=await pool.query(`
    SELECT mf.id as mf_id, m.nome, m.email, m.codigo_membro, f.nome as funcao, f.slug, m.id as membro_id, mf.detalhe, mf.solicitado_em
    FROM circulo_membro_funcoes mf
    JOIN circulo_membros m ON m.id=mf.membro_id
    JOIN circulo_funcoes f ON f.id=mf.funcao_id
    WHERE mf.status='pendente' ORDER BY mf.solicitado_em ASC NULLS FIRST, mf.id ASC`);
  const membros=await pool.query('SELECT * FROM circulo_resumo_membro ORDER BY membro_desde DESC');
  const aguardando=await pool.query(`
    SELECT p.id, p.numero, p.total, p.criado_em, m.nome AS membro_nome, c.nome AS cliente_nome
    FROM circulo_pedidos p JOIN circulo_membros m ON m.id=p.membro_id LEFT JOIN circulo_membros c ON c.id=p.cliente_membro_id
    WHERE p.status='AGUARDANDO_PAGAMENTO' AND p.criado_em > NOW() - INTERVAL '30 days'
    ORDER BY p.criado_em DESC LIMIT 20`).catch(()=>({rows:[]}));
  const linhaAguardando=aguardando.rows.map(p=>`
    <tr>
      <td><strong>${esc(p.numero)}</strong><br><span style="font-size:11px;color:var(--muted)">${new Date(p.criado_em).toLocaleString('pt-BR')}</span></td>
      <td>${esc(p.cliente_nome||'—')}<br><span style="font-size:11px;color:var(--muted)">pedido de ${esc(p.membro_nome)}</span></td>
      <td style="color:var(--gold)">R$ ${parseFloat(p.total).toFixed(2).replace('.',',')}</td>
      <td>
        <form method="POST" action="/admin/pedidos/${p.id}/confirmar-pagamento" style="display:inline" onsubmit="return confirm('Confirmar o pagamento do pedido ${esc(p.numero)}? Só faça isso depois de VER o valor entrando na sua conta InfinitePay.')">
          <button class="btn btn-outline" style="padding:6px 14px;font-size:10px;">✔ Confirmar pagamento</button>
        </form>
      </td>
    </tr>`).join('');

  const linhaPendentes=pendentes.rows.map(p=>`
    <tr>
      <td><strong>${p.nome}</strong><br><span style="font-size:11px;color:var(--muted)">${p.email}</span></td>
      <td><span class="badge badge-gold">${p.funcao}${p.detalhe && TIPOS_CONVENIO[p.detalhe] ? ' · ' + TIPOS_CONVENIO[p.detalhe] : ''}</span>${p.solicitado_em ? `<br><span style="font-size:11px;color:var(--muted)">pedido em ${new Date(p.solicitado_em).toLocaleDateString('pt-BR')}</span>` : ''}</td>
      <td>
        <form method="POST" action="/admin/funcoes/${p.mf_id}/aprovar" style="display:inline">
          <button class="btn btn-primary" style="padding:6px 14px;font-size:10px;">Aprovar</button>
        </form>
        <form method="POST" action="/admin/funcoes/${p.mf_id}/recusar" style="display:inline;margin-left:6px">
          <button class="btn btn-outline" style="padding:6px 14px;font-size:10px;">Recusar</button>
        </form>
      </td>
    </tr>`).join('');

  const linhaMembros=membros.rows.map(m=>`
    <tr>
      <td>${m.nome}</td>
      <td style="color:var(--muted)">${m.codigo_membro||'—'}</td>
      <td style="color:var(--muted)">${m.email}</td>
      <td style="color:var(--gold)">R$ ${parseFloat(m.credito_disponivel).toFixed(2).replace('.',',')}</td>
      <td>${m.obras_que_encontraram_lar}</td>
      <td>${m.total_indicacoes}</td>
      <td><a href="/admin/membros/${m.id}/editar" class="btn btn-outline" style="padding:5px 12px;font-size:10px;">Editar</a></td>
    </tr>`).join('');

  res.send(html('Admin',`
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:32px;">
      <h2 style="font-size:24px;">Painel do Círculo</h2>
      <a href="/admin/logout" class="btn btn-outline" style="padding:8px 16px;font-size:10px;">Sair</a>
    </div>
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:32px;">
      <a href="/admin/pedidos/novo" class="btn btn-primary">Lançar pedido</a>
      <a href="/admin/pedidos" class="btn btn-outline">Ver pedidos</a>
      <a href="/admin/convidar" class="btn btn-outline">Convidar cliente</a>
    </div>
    <div class="grid-3" style="margin-bottom:32px;">
      <div class="stat-box"><div class="num">${pendentes.rows.length}</div><div class="lbl">Funções pendentes</div></div>
      <div class="stat-box"><div class="num">${membros.rows.length}</div><div class="lbl">Membros ativos</div></div>
      <div class="stat-box"><div class="num">${membros.rows.reduce((a,m)=>a+parseInt(m.obras_que_encontraram_lar||0),0)}</div><div class="lbl">Obras que encontraram lar</div></div>
    </div>
    <div class="card" style="margin-bottom:24px;display:flex;justify-content:space-between;align-items:center;">
      <div><strong>Modelos 3D para especificadores</strong><br><span style="font-size:12px;color:var(--muted)">Gerados sob demanda (.skp/.obj/.dxf) — dashboard de downloads</span></div>
      <a href="/admin/modelos-3d" class="btn btn-outline" style="padding:8px 16px;font-size:11px;">Gerenciar</a>
    </div>
    <div class="card" style="margin-bottom:24px;display:flex;justify-content:space-between;align-items:center;">
      <div><strong>Instagram da ALMARE</strong><br><span style="font-size:12px;color:var(--muted)">Conexão do @galeriaalmare para os posts e stories automáticos</span></div>
      <a href="/admin/instagram" class="btn btn-outline" style="padding:8px 16px;font-size:11px;">Conectar</a>
    </div>
    <div class="card" style="margin-bottom:24px;display:flex;justify-content:space-between;align-items:center;">
      <div><strong>Teste de pagamento</strong><br><span style="font-size:12px;color:var(--muted)">Gera pedido de R$ 1,00 pelo caminho real — mesmo checkout, mesmo webhook</span></div>
      <button type="button" class="btn btn-outline" style="padding:8px 16px;font-size:11px;" onclick="gerarPedidoTesteAdmin(this)">Gerar pedido de teste</button>
    </div>
    <script>
      async function gerarPedidoTesteAdmin(btn){
        const textoOriginal = btn.textContent;
        btn.disabled = true; btn.textContent = 'Gerando...';
        try{
          const r = await fetch('/admin/pedido-teste', { method:'POST' });
          const d = await r.json();
          if(!r.ok || d.erro){ alert(d.erro || 'Não foi possível gerar o pedido de teste.'); }
          else { window.location.href = d.url; }
        }catch(e){ alert('Não conseguiu falar com o servidor.'); }
        btn.disabled = false; btn.textContent = textoOriginal;
      }
    </script>
    <div class="card" style="margin-bottom:24px;display:flex;justify-content:space-between;align-items:center;">
      <div class="card" style="margin-bottom:24px;">
      <strong>Funil de arquitetos e designers</strong> <span style="font-size:11px;color:var(--muted)">· últimos 30 dias · página almare.art.br/arquitetos</span>
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px;">
        ${[['Visitantes', funilTotal.visitantes], ['Clicaram em convênio', funilTotal.cliques], ['Cadastros', funilTotal.cadastros], ['Pedidos', funilTotal.pedidos], ['Aprovados', funilTotal.aprovados]].map(([r, n], k) => `<div style="flex:1;min-width:110px;border:1px solid var(--border);border-radius:3px;padding:10px 12px;"><div style="font-size:22px;color:var(--gold)">${parseInt(n)||0}</div><div style="font-size:11px;color:var(--muted)">${k ? '→ ' : ''}${r}</div></div>`).join('')}
      </div>
      ${funilOrigem.length ? `<table style="width:100%;margin-top:14px;font-size:12px;"><tr style="color:var(--muted);text-align:left"><th>Origem (utm)</th><th>Visitantes</th><th>Cliques</th><th>Cadastros</th><th>Pedidos</th><th>Aprovados</th></tr>${funilOrigem.map(o => `<tr><td>${esc(o.origem)}</td><td>${o.visitantes}</td><td>${o.cliques}</td><td>${o.cadastros}</td><td>${o.pedidos}</td><td>${o.aprovados}</td></tr>`).join('')}</table>` : `<p style="font-size:12px;color:var(--muted);margin-top:12px;">Sem visitas ainda. Para separar por anúncio, use no link: almare.art.br/arquitetos?utm_source=instagram&amp;utm_campaign=nome-do-video</p>`}
    </div>
    <div>
        <strong>Cadastro do grupo (Vista Signa)</strong><br>
        ${cadastroOk
          ? `<span style="font-size:12px;color:#7fd8a0">✓ Ligado e funcionando</span><br><span style="font-size:11px;color:var(--muted)">Cada membro entra no cadastro único do grupo, no painel do Vista Signa. Nada a reconectar.</span>`
          : cadastroStatus.ligado
            ? `<span style="font-size:12px;color:#ff8a8a">⚠ O Vista Signa não está respondendo</span><br><span style="font-size:11px;color:var(--muted)">Motivo: ${esc(cadastroStatus.motivo||'desconhecido')}. O Círculo tenta de novo a cada 5 min, sozinho.</span>`
            : `<span style="font-size:12px;color:var(--muted)">⚠ Não ligado — ${esc(cadastroStatus.motivo||'')}; os cadastros ficam só aqui</span>`}
        ${cadastroOk ? `<br><span style="font-size:11px;color:var(--muted)">Os cadastros entram sozinhos, sem duplicar.${parseInt(sc.aguardando) ? ' ' + sc.aguardando + ' entrando agora (alguns minutos).' : ''}${parseInt(sc.sem_documento) ? ' ' + sc.sem_documento + ' sem CPF/CNPJ ainda — entram quando completarem o cadastro.' : ''}</span>` : ''}
        ${errosContatos.length ? `<br><span style="font-size:11px;color:#ff8a8a">Não entraram (o sistema tenta de novo a cada 5 min): ${errosContatos.map(x=>esc(x.nome)+' — '+esc(x.vista_signa_erro)).join('; ')}</span>` : ''}
      </div>
    </div>
    ${req.query.bling_sync !== undefined ? `
    <div class="card" style="margin-bottom:24px;background:rgba(0,255,150,0.05);">
      <strong>Sincronização concluída:</strong> ${req.query.bling_sync} membro(s) enviado(s) ao cadastro do grupo com sucesso.
      ${req.query.bling_falhas ? `<br><span style="font-size:12px;color:var(--muted)">Falharam: ${decodeURIComponent(req.query.bling_falhas)}</span>` : ''}
    </div>` : ''}
    ${aguardando.rows.length?`
    <div class="card" style="margin-bottom:24px;">
      <h3 style="font-size:18px;margin-bottom:6px;">Pedidos aguardando pagamento</h3>
      <p style="font-size:12px;color:var(--muted);margin-bottom:16px;">Normalmente a confirmação é automática. Use o botão só se o pagamento já apareceu na sua conta InfinitePay e o pedido continua aqui.</p>
      <table><thead><tr><th>Pedido</th><th>Cliente</th><th>Total</th><th>Ação</th></tr></thead>
      <tbody>${linhaAguardando}</tbody></table>
    </div>`:''}
    ${pendentes.rows.length?`
    <div class="card" style="margin-bottom:24px;">
      <h3 style="font-size:18px;margin-bottom:20px;color:var(--gold);">Funções aguardando aprovação</h3>
      <table><thead><tr><th>Membro</th><th>Função solicitada</th><th>Ação</th></tr></thead>
      <tbody>${linhaPendentes}</tbody></table>
    </div>`:''}
    <div class="card" style="margin-bottom:16px;">
      <h3 style="font-size:18px;margin-bottom:20px;">Membros do Círculo</h3>
      <table><thead><tr><th>Nome</th><th>Código</th><th>E-mail</th><th>Crédito</th><th>Obras</th><th>Indicações</th><th>Ação</th></tr></thead>
      <tbody>${linhaMembros||'<tr><td colspan="6" style="color:var(--muted);text-align:center;padding:24px;">Nenhum membro ainda</td></tr>'}</tbody></table>
    </div>
    <a href="/admin/sugestoes" class="btn btn-outline">Ver sugestões dos membros</a>
  `));
});

// Confirmação MANUAL de pagamento — trava de segurança. Passa pelo mesmo caminho do webhook
// (libera o pedido, sincroniza o Bling e concede o cashback), e fica registrada como MANUAL_ADMIN.
app.post('/admin/pedidos/:id/confirmar-pagamento', authAdmin, async(req,res)=>{
  try{
    await confirmarPagamentoPedido(parseInt(req.params.id), { origem:'MANUAL_ADMIN' });
  }catch(e){ console.error('Confirmar pagamento manual:', e.message); }
  res.redirect(req.body && req.body.voltar==='pedido' ? '/admin/pedidos/'+parseInt(req.params.id) : '/admin');
});

// Gera um pedido de teste (R$1 por padrao) pelo caminho REAL do sistema — mesma criacao de pedido,
// mesmo link da InfinitePay, mesmo webhook — so o preco muda. Existe pra nao precisar montar um
// pedido de verdade (tamanho normal, R$300+) so pra testar se o pagamento esta funcionando.
app.post('/admin/pedido-teste', authAdmin, async(req,res)=>{
  try{
    const valor = Number(req.body?.valor) > 0 ? Number(req.body.valor) : 1.0;
    const membro = await pool.query('SELECT id FROM circulo_membros ORDER BY id ASC LIMIT 1');
    if(!membro.rows.length) return res.status(400).json({ erro: 'Nenhum membro cadastrado para atribuir o pedido de teste.' });
    const membroId = membro.rows[0].id;
    const obra = await pool.query(`SELECT id FROM almare_obras WHERE ${OBRA_VISIVEL} ORDER BY id ASC LIMIT 1`);
    if(!obra.rows.length) return res.status(400).json({ erro: 'Nenhuma obra aprovada para o item de teste.' });
    const obraId = obra.rows[0].id;

    const numero = 'TESTE-' + Date.now();
    const pedido = await pool.query(
      `INSERT INTO circulo_pedidos (numero, membro_id, cliente_membro_id, status, total) VALUES ($1,$2,$2,'AGUARDANDO_PAGAMENTO',$3) RETURNING id`,
      [numero, membroId, valor]
    );
    const pedidoId = pedido.rows[0].id;
    await pool.query(
      `INSERT INTO circulo_pedido_itens (pedido_id,obra_id,tamanho_label,largura,altura,moldura,quantidade,preco_unitario,subtotal)
       VALUES ($1,$2,'Teste',1,1,'preta',1,$3,$3)`,
      [pedidoId, obraId, valor]
    );

    const url = await criarCheckoutPedido(pedidoId, 'membro');
    res.json({ pedidoId, numero, url });
  }catch(e){
    console.error('Pedido de teste:', e.message);
    res.status(500).json({ erro: e.message });
  }
});

// ─── APROVAR / RECUSAR FUNÇÃO ─────────────────────────────────────────────────
// Admin edita o e-mail de um membro (para quando o cliente pede correção diretamente)
app.get('/admin/membros/:id/editar', authAdmin, async(req,res)=>{
  const r = await pool.query('SELECT * FROM circulo_membros WHERE id=$1',[req.params.id]);
  if(!r.rows.length) return res.redirect('/admin');
  const m = r.rows[0];

  const funcoesMembro = await pool.query(
    `SELECT f.slug, mf.ativo FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id WHERE mf.membro_id=$1`,
    [req.params.id]
  );
  const statusPorSlug = {};
  funcoesMembro.rows.forEach(f=>{ statusPorSlug[f.slug] = f.ativo; });

  const funcoesHtml = TODAS_FUNCOES.map(f=>{
    const ativa = statusPorSlug[f.slug] === true;
    return `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:14px 0;border-bottom:1px solid var(--border);">
        <div>
          <div style="font-family:'Cormorant Garamond',serif;font-size:16px;">${esc(f.nome)}</div>
          <div style="font-size:11px;color:var(--muted);">${esc(f.desc)}</div>
        </div>
        ${ativa
          ? `<form method="POST" action="/admin/membros/${m.id}/funcoes/${f.slug}/remover"><button class="btn btn-outline" style="padding:6px 14px;font-size:10px;color:#e77;border-color:#e77;">Remover</button></form>`
          : `<form method="POST" action="/admin/membros/${m.id}/funcoes/${f.slug}/conceder"><button class="btn btn-primary" style="padding:6px 14px;font-size:10px;">Conceder</button></form>`}
      </div>`;
  }).join('');

  res.send(html('Editar membro',`
    <div class="container-sm">
      <a href="/admin" style="font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted);display:inline-block;margin-bottom:24px;">← Voltar</a>
      <h2 style="font-size:24px;margin-bottom:8px;">Editar ${esc(m.nome)}</h2>
      <p style="color:var(--muted);font-size:12px;margin-bottom:24px;">Como administrador, você pode alterar qualquer dado deste membro, inclusive a senha.</p>
      ${req.query.erro?`<div class="msg-erro">${esc(req.query.erro)}</div>`:''}
      ${req.query.ok?`<div class="msg-ok">Dados atualizados com sucesso.</div>`:''}
      <div class="card" style="margin-bottom:20px;">
        <h3 style="font-size:16px;margin-bottom:8px;">Funções</h3>
        <p style="font-size:12px;color:var(--muted);margin-bottom:8px;">Conceda ou remova funções diretamente — inclusive Embaixador e Especificador, que não podem mais ser solicitadas pelo próprio membro.</p>
        ${funcoesHtml}
      </div>
      ${await campoEspecificador(m)}
      <div class="card">
        <form method="POST" action="/admin/membros/${m.id}/editar">
          <div class="field"><label>Nome</label><input name="nome" required value="${esc(m.nome)}"></div>
          <div class="field"><label>Como gosta de ser chamado</label><input name="apelido" maxlength="40" value="${esc(m.apelido||'')}" placeholder="O nome do dia a dia. Ex.: Júnior"></div>
          <div class="field"><label>E-mail</label><input type="email" name="email" required value="${esc(m.email)}"></div>
          <div class="grid-2">
            <div class="field"><label>CPF/CNPJ</label><input name="documento" value="${esc(m.documento||'')}"></div>
            <div class="field"><label>RG/IE</label><input name="ie" value="${esc(m.ie||'')}"></div>
          </div>
          <div class="grid-2">
            <div class="field"><label>Telefone</label><input name="telefone" value="${esc(m.telefone||'')}"></div>
            <div class="field"><label>Celular</label><input name="celular" value="${esc(m.celular||'')}"></div>
          </div>
          <hr class="divider">
          <h3 style="font-size:16px;margin-bottom:16px;">Endereço</h3>
          <div class="grid-2">
            <div class="field"><label>CEP</label><input name="cep" value="${esc(m.cep||'')}"></div>
            <div class="field"><label>Estado</label><input name="estado" maxlength="2" value="${esc(m.estado||'')}"></div>
          </div>
          <div class="field"><label>Endereço</label><input name="endereco" value="${esc(m.endereco||'')}"></div>
          <div class="grid-2">
            <div class="field"><label>Número</label><input name="numero" value="${esc(m.numero||'')}"></div>
            <div class="field"><label>Complemento</label><input name="complemento" value="${esc(m.complemento||'')}"></div>
          </div>
          <div class="field"><label>Bairro</label><input name="bairro" value="${esc(m.bairro||'')}"></div>
          <div class="field"><label>Cidade</label><input name="cidade" value="${esc(m.cidade||'')}"></div>
          <hr class="divider">
          <h3 style="font-size:16px;margin-bottom:8px;">Senha</h3>
          <p style="font-size:12px;color:var(--muted);margin-bottom:16px;">Deixe em branco para manter a senha atual.</p>
          <div class="field"><label>Nova senha</label><input type="password" name="senha" placeholder="Mínimo 8 caracteres" minlength="8"></div>
          <button type="submit" class="btn btn-primary btn-full" style="margin-top:8px;">Salvar</button>
        </form>
      </div>
    </div>
  `));
});

app.post('/admin/membros/:id/funcoes/:slug/conceder', authAdmin, async(req,res)=>{
  const fr = await pool.query('SELECT id FROM circulo_funcoes WHERE slug=$1',[req.params.slug]);
  if(fr.rows.length){
    const existe = await pool.query('SELECT id FROM circulo_membro_funcoes WHERE membro_id=$1 AND funcao_id=$2',[req.params.id, fr.rows[0].id]);
    if(existe.rows.length){
      await pool.query("UPDATE circulo_membro_funcoes SET ativo=true, status='ativa', decidido_em=NOW() WHERE id=$1",[existe.rows[0].id]);
    } else {
      await pool.query("INSERT INTO circulo_membro_funcoes (membro_id,funcao_id,ativo,status,decidido_em) VALUES ($1,$2,true,'ativa',NOW())",[req.params.id, fr.rows[0].id]);
    }
  }
  res.redirect(`/admin/membros/${req.params.id}/editar`);
});

app.post('/admin/membros/:id/funcoes/:slug/remover', authAdmin, async(req,res)=>{
  await pool.query(
    `UPDATE circulo_membro_funcoes SET ativo=false, status='encerrada', decidido_em=NOW() WHERE membro_id=$1 AND funcao_id=(SELECT id FROM circulo_funcoes WHERE slug=$2)`,
    [req.params.id, req.params.slug]
  );
  res.redirect(`/admin/membros/${req.params.id}/editar`);
});

app.post('/admin/membros/:id/editar', authAdmin, async(req,res)=>{
  const { nome, email, documento, ie, telefone, celular, cep, endereco, numero, complemento, bairro, cidade, estado, senha } = req.body;
  try{
    if(!nome || !nome.trim()) return res.redirect(`/admin/membros/${req.params.id}/editar?erro=Nome+obrigatório`);
    if(!email || !email.trim()) return res.redirect(`/admin/membros/${req.params.id}/editar?erro=E-mail+obrigatório`);
    const dup = await pool.query('SELECT id FROM circulo_membros WHERE email=$1 AND id<>$2',[email.trim(), req.params.id]);
    if(dup.rows.length) return res.redirect(`/admin/membros/${req.params.id}/editar?erro=Este+e-mail+já+está+em+uso`);
    if(senha && senha.trim() && senha.trim().length < 8) return res.redirect(`/admin/membros/${req.params.id}/editar?erro=Senha+precisa+ter+pelo+menos+8+caracteres`);

    await pool.query(
      `UPDATE circulo_membros SET nome=$1,email=$2,documento=$3,ie=$4,telefone=$5,celular=$6,cep=$7,endereco=$8,numero=$9,complemento=$10,bairro=$11,cidade=$12,estado=$13 WHERE id=$14`,
      [nome.trim(), email.trim(), documento||null, ie||null, telefone||null, celular||null, cep||null, endereco||null, numero||null, complemento||null, bairro||null, cidade||null, estado||null, req.params.id]
    );

    if(req.body.apelido !== undefined) await pool.query('UPDATE circulo_membros SET apelido=$1 WHERE id=$2',[nomeConvidado(req.body.apelido)||null, req.params.id]);

    if(senha && senha.trim()){
      const hash = await bcrypt.hash(senha.trim(), 12);
      await pool.query('UPDATE circulo_membros SET senha_hash=$1 WHERE id=$2',[hash, req.params.id]);
    }

    res.redirect(`/admin/membros/${req.params.id}/editar?ok=1`);
  }catch(e){
    res.redirect(`/admin/membros/${req.params.id}/editar?erro=${encodeURIComponent(e.message)}`);
  }
});

app.post('/admin/funcoes/:id/aprovar',authAdmin,async(req,res)=>{
  await pool.query("UPDATE circulo_membro_funcoes SET ativo=true, status='ativa', decidido_em=NOW() WHERE id=$1",[req.params.id]);
  // funil: convênio de arquiteto/designer aprovado
  const conv = (await pool.query(`SELECT mf.membro_id, m.origem FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id
    JOIN circulo_membros m ON m.id=mf.membro_id WHERE mf.id=$1 AND f.slug='especificador'`, [req.params.id])).rows[0];
  if (conv) await registrarFunil('aprovado', { origem: conv.origem, membroId: conv.membro_id });
  // registra no passaporte
  const mf=await pool.query('SELECT mf.*,f.nome as fn,m.nome as mn FROM circulo_membro_funcoes mf JOIN circulo_funcoes f ON f.id=mf.funcao_id JOIN circulo_membros m ON m.id=mf.membro_id WHERE mf.id=$1',[req.params.id]);
  if(mf.rows.length){
    await pool.query(`INSERT INTO circulo_passaporte_eventos (membro_id,tipo,descricao) VALUES ($1,'funcao_aprovada',$2)`,[mf.rows[0].membro_id,`Função ${mf.rows[0].fn} aprovada`]);
  }
  res.redirect('/admin');
});

app.post('/admin/funcoes/:id/recusar',authAdmin,async(req,res)=>{
  // recusado sai da fila e NÃO volta — só um novo pedido do próprio membro aparece de novo
  await pool.query("UPDATE circulo_membro_funcoes SET ativo=false, status='recusada', decidido_em=NOW() WHERE id=$1",[req.params.id]);
  res.redirect('/admin');
});

// ─── SUGESTÕES ADMIN ──────────────────────────────────────────────────────────
app.get('/admin/sugestoes',authAdmin,async(req,res)=>{
  const lista=await pool.query('SELECT s.*,m.nome as mn FROM circulo_sugestoes s JOIN circulo_membros m ON m.id=s.membro_id ORDER BY s.status ASC,s.criado_em DESC');
  const itens=lista.rows.map(s=>`<div style="padding:20px;border:1px solid var(--border);border-radius:4px;margin-bottom:12px;"><div style="display:flex;justify-content:space-between;margin-bottom:8px;"><span style="font-size:12px;color:var(--gold)">${s.mn}</span><span class="badge ${s.status==='incorporada'?'badge-success':s.status==='em_analise'?'badge-pending':'badge-muted'}">${s.status}</span></div><p style="font-size:13px;margin-bottom:12px;">${s.texto}</p><form method="POST" action="/admin/sugestoes/${s.id}/responder" style="display:flex;gap:8px;flex-wrap:wrap;"><input name="resposta" placeholder="Resposta" value="${s.resposta||''}" style="flex:1;background:#0d0d0d;border:1px solid var(--border);color:var(--text);padding:8px 12px;border-radius:3px;font-size:13px;"><select name="status" style="background:#0d0d0d;border:1px solid var(--border);color:var(--text);padding:8px 12px;border-radius:3px;font-size:13px;"><option value="aberta" ${s.status==='aberta'?'selected':''}>Aberta</option><option value="em_analise" ${s.status==='em_analise'?'selected':''}>Em análise</option><option value="incorporada" ${s.status==='incorporada'?'selected':''}>Incorporada</option><option value="descartada" ${s.status==='descartada'?'selected':''}>Descartada</option></select><button type="submit" class="btn btn-primary" style="padding:8px 16px;">Salvar</button></form></div>`).join('');
  res.send(html('Sugestões',`<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:32px;"><h2 style="font-size:24px;">Sugestões dos membros</h2><a href="/admin" class="btn btn-outline" style="padding:8px 16px;font-size:10px;">← Voltar</a></div>${itens||'<p style="color:var(--muted)">Nenhuma sugestão ainda.</p>'}`));
});
app.post('/admin/sugestoes/:id/responder',authAdmin,async(req,res)=>{
  const{resposta,status}=req.body;
  await pool.query('UPDATE circulo_sugestoes SET status=$1,resposta=$2,respondido_em=NOW() WHERE id=$3',[status,resposta||null,req.params.id]);
  if(status==='incorporada'){const s=await pool.query('SELECT * FROM circulo_sugestoes WHERE id=$1',[req.params.id]);if(s.rows.length)await pool.query(`INSERT INTO circulo_passaporte_eventos (membro_id,tipo,descricao) VALUES ($1,'sugestao_incorporada','Sua sugestão foi incorporada à curadoria ALMARE')`,[s.rows[0].membro_id]);}
  res.redirect('/admin/sugestoes');
});


// ─── GARANTE ESTRUTURA DO BANCO (cria o que faltar ao iniciar, nunca apaga nada) ──────────
async function garantirTabelas(){
  try{
    // Guarda a análise de IA (paleta, bbox da parede, largura real calculada etc.) junto
    // com a simulação salva — sem isso, reabrir usa um valor genérico no lugar do que a IA
    // realmente calculou pra aquela foto, e os tamanhos saem desproporcionais.
    await pool.query(`ALTER TABLE circulo_simulacoes ADD COLUMN IF NOT EXISTS analise_json TEXT;`).catch(()=>{});

    // Corrige a view circulo_resumo_membro: "obras que encontraram um lar" tem que
    // contar da fonte de verdade única (almare_exemplares.status='vendido'), a mesma
    // que o painel curatorial usa — não do lançamento de cashback (que é outra coisa
    // e usava um status que nunca é gravado, ficando sempre zerado).
    await pool.query(`
      CREATE OR REPLACE VIEW circulo_resumo_membro AS
      SELECT m.id,
          m.nome,
          m.email,
          m.codigo_membro,
          m.profissao,
          m.status,
          m.membro_desde,
          count(DISTINCT mf.funcao_id) AS total_funcoes,
          COALESCE(sc.saldo_disponivel, 0::numeric) AS credito_disponivel,
          COALESCE(sc.saldo_total, 0::numeric) AS credito_total_acumulado,
          ( SELECT count(*) FROM circulo_convites c WHERE c.membro_id = m.id AND c.ativo = true) AS convites_ativos,
          ( SELECT COALESCE(sum(c.usos), 0::bigint) FROM circulo_convites c WHERE c.membro_id = m.id) AS total_indicacoes,
          ( SELECT count(*) FROM almare_exemplares e WHERE LOWER(e.cliente_email) = LOWER(m.email) AND e.status = 'vendido') AS obras_que_encontraram_lar,
          ( SELECT count(*) FROM circulo_sugestoes s WHERE s.membro_id = m.id) AS total_sugestoes,
          ( SELECT count(*) FROM circulo_sugestoes s WHERE s.membro_id = m.id AND s.status::text = 'incorporada'::text) AS sugestoes_incorporadas
      FROM circulo_membros m
      LEFT JOIN circulo_membro_funcoes mf ON mf.membro_id = m.id AND mf.ativo = true
      LEFT JOIN circulo_saldo_credito sc ON sc.membro_id = m.id
      GROUP BY m.id, m.nome, m.email, m.codigo_membro, m.profissao, m.status, m.membro_desde, sc.saldo_disponivel, sc.saldo_total;
    `).catch(e=>console.error('Corrigir view circulo_resumo_membro:', e.message));

    // Conexao Bling PROPRIA do Circulo — isolada de qualquer outro sistema (nunca compartilha tabela/token com o ALMARE)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS circulo_bling_config (
        id INTEGER PRIMARY KEY DEFAULT 1,
        access_token TEXT,
        refresh_token TEXT,
        expira_em TIMESTAMPTZ,
        autorizado BOOLEAN DEFAULT FALSE,
        CONSTRAINT circulo_bling_config_singleton CHECK (id = 1)
      );`);
    await pool.query(`ALTER TABLE circulo_bling_config ADD COLUMN IF NOT EXISTS renovado_em TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE circulo_bling_config ADD COLUMN IF NOT EXISTS ultimo_erro TEXT`);
    await pool.query(`ALTER TABLE circulo_bling_config ADD COLUMN IF NOT EXISTS ultimo_erro_em TIMESTAMPTZ`);
    // Registro de downloads de modelos 3D (gerados sob demanda) — pro dashboard do admin
    await pool.query(`
      CREATE TABLE IF NOT EXISTS circulo_downloads_3d (
        id SERIAL PRIMARY KEY,
        membro_id INTEGER REFERENCES circulo_membros(id) ON DELETE SET NULL,
        obra_id INTEGER,
        obra_nome VARCHAR(255),
        largura INTEGER, altura INTEGER,
        moldura VARCHAR(20), formato VARCHAR(10),
        baixado_em TIMESTAMPTZ DEFAULT NOW()
      );`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS circulo_obra_links (
        id SERIAL PRIMARY KEY,
        membro_id INTEGER NOT NULL REFERENCES circulo_membros(id),
        obra_id INTEGER NOT NULL,
        codigo VARCHAR(20) UNIQUE NOT NULL,
        criado_em TIMESTAMP DEFAULT NOW(),
        UNIQUE(membro_id, obra_id)
      );`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS circulo_indicacoes (
        id SERIAL PRIMARY KEY,
        obra_link_id INTEGER NOT NULL REFERENCES circulo_obra_links(id),
        nome_lead VARCHAR(200),
        contato_lead VARCHAR(200),
        mensagem TEXT,
        status VARCHAR(20) DEFAULT 'novo',
        criado_em TIMESTAMP DEFAULT NOW()
      );`);
    // Carência de 10 dias antes do crédito/cashback ficar disponível (dá tempo da venda confirmar)
    await pool.query(`ALTER TABLE circulo_transacoes ADD COLUMN IF NOT EXISTS disponivel_em TIMESTAMP;`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_transacoes ADD COLUMN IF NOT EXISTS pedido_id INTEGER;`).catch(()=>{});
    // Tokens de recuperação de senha — expiram em 1h, uso único
    await pool.query(`CREATE TABLE IF NOT EXISTS circulo_reset_senha (
      id SERIAL PRIMARY KEY,
      membro_id INTEGER NOT NULL REFERENCES circulo_membros(id),
      token VARCHAR(80) UNIQUE NOT NULL,
      usado BOOLEAN DEFAULT false,
      expira_em TIMESTAMP NOT NULL,
      criado_em TIMESTAMP DEFAULT NOW()
    );`).catch(()=>{});
    // Dados do membro reaproveitados no faturamento
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS bling_id VARCHAR(50);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS bling_erro TEXT;`).catch(()=>{});
    // Cadastro do grupo (tabela "pessoas" do Vista Signa) — substitui o contato no Bling
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS vista_signa_id VARCHAR(20);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS vista_signa_erro TEXT;`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS vista_signa_erro_em TIMESTAMPTZ;`).catch(()=>{});
    // Funil de arquitetos: cada etapa registrada (visita, clique, cadastro, pedido, aprovado) com a origem (utm)
    await pool.query(`CREATE TABLE IF NOT EXISTS circulo_funil (id SERIAL PRIMARY KEY, evento VARCHAR(20), visitante VARCHAR(40), origem VARCHAR(120), membro_id INTEGER, criado_em TIMESTAMP DEFAULT NOW())`).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS circulo_funil_data ON circulo_funil (criado_em)`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS origem VARCHAR(120)`).catch(()=>{});
    // Funções com ESTADO claro: pendente (pedido de verdade) | ativa | recusada | encerrada (desativada/removida).
    // Antes "pendente" era qualquer função inativa: desativar ou remover jogava a pessoa de novo na fila de
    // aprovação, e cópias da mesma função faziam o pedido recusado "voltar".
    await pool.query(`ALTER TABLE circulo_membro_funcoes ADD COLUMN IF NOT EXISTS status VARCHAR(20)`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membro_funcoes ADD COLUMN IF NOT EXISTS detalhe VARCHAR(40)`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membro_funcoes ADD COLUMN IF NOT EXISTS solicitado_em TIMESTAMP`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membro_funcoes ADD COLUMN IF NOT EXISTS decidido_em TIMESTAMP`).catch(()=>{});
    // registros antigos: ativa continua ativa; inativa vira encerrada (eram restos, não pedidos)
    await pool.query(`UPDATE circulo_membro_funcoes SET status = CASE WHEN ativo THEN 'ativa' ELSE 'encerrada' END WHERE status IS NULL`).catch(()=>{});
    // cópias da mesma função do mesmo membro: fica a ativa (ou a mais antiga)
    await pool.query(`DELETE FROM circulo_membro_funcoes a USING circulo_membro_funcoes b
      WHERE a.membro_id=b.membro_id AND a.funcao_id=b.funcao_id AND a.id<>b.id
        AND ((b.status='ativa' AND a.status<>'ativa') OR ((b.status='ativa')=(a.status='ativa') AND b.id<a.id))`).catch(e=>console.error('Limpeza de funções duplicadas:', e.message));
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS circulo_membro_funcoes_unica ON circulo_membro_funcoes (membro_id, funcao_id)`).catch(e=>console.error('Trava de função única:', e.message));
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS bling_erro_em TIMESTAMPTZ;`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS documento VARCHAR(20);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS telefone VARCHAR(20);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS celular VARCHAR(20);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS ie VARCHAR(30);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS cep VARCHAR(10);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS endereco VARCHAR(200);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS numero VARCHAR(20);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS complemento VARCHAR(100);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS bairro VARCHAR(100);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS cidade VARCHAR(100);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS estado VARCHAR(2);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS cliente_membro_id INTEGER REFERENCES circulo_membros(id);`).catch(()=>{});
    await pool.query(`ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS link_publico VARCHAR(20) UNIQUE;`).catch(()=>{});
    // Carrinho e checkout de obras
    await pool.query(`
      CREATE TABLE IF NOT EXISTS circulo_pedidos (
        id SERIAL PRIMARY KEY,
        numero VARCHAR(30) UNIQUE NOT NULL,
        membro_id INTEGER NOT NULL REFERENCES circulo_membros(id),
        status VARCHAR(30) NOT NULL DEFAULT 'CARRINHO',
        total NUMERIC(10,2) DEFAULT 0,
        metodo_pagamento VARCHAR(20),
        bling_pedido_id VARCHAR(50),
        bling_erro TEXT,
        criado_em TIMESTAMP DEFAULT NOW()
      );`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS circulo_pedido_itens (
        id SERIAL PRIMARY KEY,
        pedido_id INTEGER NOT NULL REFERENCES circulo_pedidos(id),
        obra_id INTEGER NOT NULL,
        obra_link_id INTEGER REFERENCES circulo_obra_links(id),
        tamanho_id INTEGER,
        tamanho_label VARCHAR(100),
        largura NUMERIC(6,2),
        altura NUMERIC(6,2),
        moldura VARCHAR(20) NOT NULL DEFAULT 'preta',
        quantidade INTEGER NOT NULL DEFAULT 1,
        preco_unitario NUMERIC(10,2) NOT NULL,
        subtotal NUMERIC(10,2) NOT NULL,
        bling_produto_id VARCHAR(50),
        criado_em TIMESTAMP DEFAULT NOW()
      );`);
    // Obra "em sigilo": não aparece em lugar nenhum do Círculo (mesmo aprovada)
    await pool.query(`ALTER TABLE almare_obras ADD COLUMN IF NOT EXISTS sigilo BOOLEAN DEFAULT FALSE`);
    await pool.query(`CREATE TABLE IF NOT EXISTS circulo_migracoes (nome VARCHAR(80) PRIMARY KEY, feita_em TIMESTAMP DEFAULT NOW())`);
    // Uma vez só: a OBRA 001 (original da Peça 001) está em sigilo. Depois disso a marcação é de quem cuida do acervo.
    const mig = await pool.query(`INSERT INTO circulo_migracoes (nome) VALUES ('sigilo_obra_001') ON CONFLICT (nome) DO NOTHING`);
    if (mig.rowCount) await pool.query(`UPDATE almare_obras SET sigilo = TRUE WHERE codigo = 'ALM-001'`);
    // Relatórios gerados em segundo plano (ex.: contatos duplicados no Bling)
    await pool.query(`CREATE TABLE IF NOT EXISTS circulo_relatorios (nome VARCHAR(60) PRIMARY KEY, status VARCHAR(20), progresso TEXT, resultado JSONB, atualizado_em TIMESTAMP DEFAULT NOW())`);
    // Carrinho de visitante já transferido pra uma conta: garante que o mesmo carrinho nunca entra duas vezes
    await pool.query(`
      CREATE TABLE IF NOT EXISTS circulo_carrinhos_transferidos (
        id VARCHAR(40) PRIMARY KEY,
        membro_id INTEGER,
        criado_em TIMESTAMP DEFAULT NOW()
      );`);
    console.log('garantirTabelas: estrutura verificada/criada com sucesso');
  }catch(e){
    console.error('garantirTabelas erro:', e.message);
  }
}

// Colunas do pagamento (InfinitePay). Função INDEPENDENTE de garantirTabelas: roda sempre logo depois dela,
// mesmo que algum passo anterior falhe. Só ADICIONA — as colunas antigas do Asaas (asaas_cliente_id,
// asaas_cobranca_id, invoice_url e a tabela circulo_asaas_eventos) ficam no banco só pelo histórico.
async function garantirColunasPagamento(){
  let falhas = 0;
  for(const sql of [
    `ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS checkout_url TEXT`,
    // pedido lançado pelo admin (almare-lancar.js) e quem convidou cada membro (almare-convite.js)
    `ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS lancado_admin BOOLEAN`,
    `ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS comissao_percentual NUMERIC(5,4)`,
    `ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS apelido VARCHAR(40)`,
    `ALTER TABLE circulo_membros ADD COLUMN IF NOT EXISTS indicado_por INTEGER REFERENCES circulo_membros(id) ON DELETE SET NULL`,
    `ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS pagamento_transacao_nsu VARCHAR(100)`,
    `ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS pagamento_recibo_url TEXT`,
    `ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS pagamento_valor_pago NUMERIC(12,2)`,
    `ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS pagamento_parcelas INTEGER`,
    `ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS pagamento_origem VARCHAR(30)`,
    `ALTER TABLE circulo_pedidos ADD COLUMN IF NOT EXISTS pago_em TIMESTAMP`,
    // uma mesma transação da InfinitePay nunca pode liberar dois pedidos
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_circulo_pedidos_transacao_nsu ON circulo_pedidos (pagamento_transacao_nsu) WHERE pagamento_transacao_nsu IS NOT NULL`
  ]){
    try{ await pool.query(sql); }
    catch(e){ falhas++; console.error('garantirColunasPagamento falhou (o servidor segue no ar):', sql, '->', e.message); }
  }
  console.log('garantirColunasPagamento: ' + (falhas ? falhas + ' passo(s) com erro, veja acima' : 'ok'));
}

const PORT=process.env.PORT||3000;
app.listen(PORT,()=>{
  console.log(`Círculo ALMARE rodando na porta ${PORT}`);
  if(!infinitepay.configurado()) console.error('[PAGAMENTO] ATENÇÃO: INFINITEPAY_HANDLE não está configurado — ninguém conseguirá pagar até essa variável ser definida no Railway.');
  garantirTabelas().finally(garantirColunasPagamento);
  // Catalogo de tamanhos: carrega assim que sobe, para a primeira simulacao
  // ja encontrar a tabela pronta.
  carregarTamanhos()
    .then(t => console.log('Catálogo de tamanhos carregado do banco:',
      Object.entries(t).map(([f,l])=>`${f}=${l.length}`).join(' ') || 'VAZIO'))
    .catch(e => console.error('Catálogo de tamanhos: falha ao carregar —', e.message));
// Bling: renova o acesso sozinho. Os CONTATOS de membro já não vão mais para lá (vão para o cadastro
// do grupo, abaixo) — o que ainda usa o Bling é só o pedido de venda, por enquanto.
setTimeout(manterBlingRenovado, 60*1000);
setInterval(manterBlingRenovado, 2*60*60*1000);
// Cadastro do grupo (Vista Signa): os membros entram sozinhos (1ª rodada 90 s após subir, depois a cada 5 min)
setTimeout(sincronizarPendentesCadastro, 90*1000);
setInterval(sincronizarPendentesCadastro, 5*60*1000);
});
