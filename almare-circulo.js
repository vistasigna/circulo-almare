// O desenho do convite: um círculo feito de ondas de maré, nascido do nome da pessoa.
// criarOnda roda igual no servidor (cartão do WhatsApp) e no navegador (página), então o desenho é o mesmo nos dois.
function criarOnda(semente){
  var h = 2166136261, i;
  for (i = 0; i < semente.length; i++) { h ^= semente.charCodeAt(i); h = Math.imul(h, 16777619); }
  function acaso(){ h = (h + 0x6D2B79F5) | 0; var t = Math.imul(h ^ (h >>> 15), 1 | h); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  var H = [2, 3, 4, 5, 7].map(function(n){ return { n: n, a: (0.35 + acaso()) * 0.09 / Math.sqrt(n), f: acaso() * 6.2832, d: (acaso() - 0.5) * 5, v: (acaso() < 0.5 ? -1 : 1) * (0.12 + acaso() * 0.2) }; });
  // u = 0 no anel de dentro, 1 no de fora: por dentro é quase um círculo perfeito, por fora vira maré
  return function(u, ang, t){
    var s = 0; for (var j = 0; j < H.length; j++) { var o = H[j]; s += o.a * Math.sin(o.n * ang + o.f + o.d * u + o.v * t); }
    return (0.5 + 0.36 * u) * (1 + s * (0.12 + 0.88 * u));
  };
}
module.exports = { criarOnda };
