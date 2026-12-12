// Worker da Galeria Anima.
//
// O que ela faz em https://wsengenhariadigital.com.br/anima/*:
//   1. /anima/api/*, /anima/media/* e *.php -> PROXY para a origem
//      InfinityFree (la continua o PHP 8.2 + MySQL);
//   2. codigo (.htaccess) e arquivos ocultos -> 403 (mesma regra do servidor);
//   3. todo o resto -> bundle estatico de server/public, com fallback do
//      index.html para as rotas do React (SPA).
//
// IMPORTANTE sobre o proxy: a rota da Worker cobre apenas o hostname
// "wsengenhariadigital.com.br" + /anima/*, entao o fetch e feito para
// "www.wsengenhariadigital.com.br" (mesma origem via CNAME) para NAO reentrar
// nesta Worker e criar um loop infinito. Se a origem um dia deixar de servir
// o hostname "www", troque ORIGIN abaixo.

const ORIGIN = "https://www.wsengenhariadigital.com.br";
const BASE = "/anima";

// ---------------------------------------------------------------------------
// Desafio anti-robot do WAF da origem (InfinityFree/LiteSpeed).
//
// Sem o cookie __test a origem devolve um HTML de desafio com HTTP 200 (em vez
// de JSON). Esse HTML traz tres blocos hex (chave, IV e texto cifrado em
// AES-128-CBC) que so o JavaScript do browser decifra e grava em
// document.cookie. Um fetch() NUNCA executa esse script: o login via API
// "funcionava" sem erro nenhum, o frontend lia null e devolvia o usuario para
// a tela de login (o bug relatado no celular).
//
// Aqui resolvemos o mesmo desafio aqui dentro e repetimos a chamada, entao o
// frontend sempre recebe JSON de verdade.
// ---------------------------------------------------------------------------
const RE_DESAFIO = /toNumbers\("([0-9a-f]{32})"\)/g;

function hexParaBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function bytesParaHex(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

async function resolverDesafio(html) {
  const blocos = [...html.matchAll(RE_DESAFIO)].map((m) => m[1]);
  if (blocos.length < 3) return null;
  const [chave, iv, cifrado] = blocos;
  try {
    // ATENCAO: o WAF NAO usa PKCS7 (o texto claro tem 16 bytes "cruos"), entao
    // o crypto.subtle.decrypt (que exige padding valido) sempre falharia aqui.
    // Deciframos AES-128-CBC na mao, sem stripping de padding.
    const w = expandirChave(hexParaBytes(chave));
    const bloco = decifrarBloco(hexParaBytes(cifrado), w);
    const vetIv = hexParaBytes(iv);
    for (let i = 0; i < 16; i++) bloco[i] ^= vetIv[i];
    return bytesParaHex(bloco);
  } catch {
    return null;
  }
}

// --- AES-128 (FIPS-197) ----------------------------------------------------
function mul2(a) {
  return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
}

function mul(a, b) {
  let r = 0;
  while (b) {
    if (b & 1) r ^= a;
    a = mul2(a);
    b >>= 1;
  }
  return r;
}

function rotl8(x, n) {
  return ((x << n) | (x >> (8 - n))) & 0xff;
}

// S-box e inversa derivadas da definicao (evita tabela copiada a mao).
const SBOX = new Uint8Array(256);
const SBOX_INV = new Uint8Array(256);
for (let x = 0; x < 256; x++) {
  let invx = 0;
  if (x) for (let y = 1; y < 256 && !invx; y++) if (mul(x, y) === 1) invx = y;
  const s = invx ? (invx ^ rotl8(invx, 1) ^ rotl8(invx, 2) ^ rotl8(invx, 3) ^ rotl8(invx, 4) ^ 0x63) : 0x63;
  SBOX[x] = s;
  SBOX_INV[s] = x;
}

function expandirChave(chave) {
  const w = new Uint8Array(176);
  w.set(chave);
  let rcon = 1;
  for (let i = 4; i < 44; i++) {
    let t0 = w[4 * i - 4];
    let t1 = w[4 * i - 3];
    let t2 = w[4 * i - 2];
    let t3 = w[4 * i - 1];
    if (i % 4 === 0) {
      const tmp = t0;
      t0 = SBOX[t1] ^ rcon;
      t1 = SBOX[t2];
      t2 = SBOX[t3];
      t3 = SBOX[tmp];
      rcon = mul2(rcon);
    }
    w[4 * i] = w[4 * i - 16] ^ t0;
    w[4 * i + 1] = w[4 * i - 15] ^ t1;
    w[4 * i + 2] = w[4 * i - 14] ^ t2;
    w[4 * i + 3] = w[4 * i - 13] ^ t3;
  }
  return w;
}

function decifrarBloco(ct, w) {
  const s = new Uint8Array(ct);
  for (let i = 0; i < 16; i++) s[i] ^= w[160 + i];
  for (let round = 9; round >= 1; round--) {
    const t = new Uint8Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[4 * c + r] = SBOX_INV[s[4 * ((c - r + 4) % 4) + r]];
    for (let i = 0; i < 16; i++) t[i] ^= w[16 * round + i];
    for (let c = 0; c < 4; c++) {
      const i = 4 * c;
      const a0 = t[i];
      const a1 = t[i + 1];
      const a2 = t[i + 2];
      const a3 = t[i + 3];
      t[i] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
      t[i + 1] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
      t[i + 2] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
      t[i + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
    }
    s.set(t);
  }
  const t = new Uint8Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[4 * c + r] = SBOX_INV[s[4 * ((c - r + 4) % 4) + r]];
  for (let i = 0; i < 16; i++) t[i] ^= w[i];
  return t;
}

function ehDesafio(resposta) {
  if (!resposta.ok) return false;
  const tipo = resposta.headers.get("content-type") || "";
  return tipo.includes("text/html");
}

function semCorpoCompactado(headers) {
  const h = new Headers(headers);
  h.delete("content-encoding");
  h.delete("content-length");
  return h;
}

// Cookie resolvido reaproveitado por User-Agent: a origem aceita o mesmo cookie
// em varias chamadas, entao sem esse cache cada requisicao viraria duas idas
// (desafio + retry). Se o cookie expirar/rejeitar, a origem devolve o desafio
// de novo e o fluxo abaixo o resolve — no pior caso, igual ao comportamento
// sem cache.
const CACHE_COOKIE = new Map();
const TTL_COOKIE_MS = 5 * 60 * 1000;

function montarRequest(alvo, request, corpo, cookie) {
  const headers = new Headers(request.headers);
  if (cookie) {
    const anterior = headers.get("Cookie");
    headers.set("Cookie", anterior ? `${anterior}; __test=${cookie}` : `__test=${cookie}`);
  }
  return new Request(alvo, {
    method: request.method,
    headers,
    body: corpo ? corpo.body : null,
    redirect: request.redirect,
  });
}

async function proxyParaOrigem(request, url) {
  const alvo = new URL(url.pathname + url.search, ORIGIN);

  // Corpo precisa ser reenviado no retry: clona antes do primeiro fetch.
  const corpo = request.method === "GET" || request.method === "HEAD" ? null : request.clone();
  const ua = request.headers.get("User-Agent") || "";
  const salvo = CACHE_COOKIE.get(ua);
  const cookieInicial = salvo && salvo.expira > Date.now() ? salvo.valor : null;

  let resposta = await fetch(montarRequest(alvo, request, corpo, cookieInicial));
  if (!ehDesafio(resposta)) return resposta;

  // Desafio anti-robot: decifra e repete a chamada com o cookie __test.
  const html = await resposta.text();
  const cookie = await resolverDesafio(html);
  if (!cookie) {
    // Nao deu para decifrar: devolve o desafio como esta (comportamento antigo).
    return new Response(html, {
      status: resposta.status,
      statusText: resposta.statusText,
      headers: semCorpoCompactado(resposta.headers),
    });
  }

  if (CACHE_COOKIE.size > 64) CACHE_COOKIE.clear();
  CACHE_COOKIE.set(ua, { valor: cookie, expira: Date.now() + TTL_COOKIE_MS });

  return fetch(montarRequest(alvo, request, corpo, cookie));
}

function negar() {
  return new Response("403 Forbidden", { status: 403 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const caminho = url.pathname;

    // Fora do prefixo /anima (ex.: raiz do dominio) entrega o asset direto.
    if (caminho !== BASE && !caminho.startsWith(BASE + "/")) {
      return env.ASSETS.fetch(request);
    }

    let sub = caminho.slice(BASE.length);
    if (!sub.startsWith("/")) sub = "/" + sub;

    // Backend e midias: PHP/MySQL continuam na origem.
    if (sub === "/api" || sub.startsWith("/api/")) return proxyParaOrigem(request, url);
    if (sub.startsWith("/media/")) return proxyParaOrigem(request, url);
    if (sub.endsWith(".php")) return proxyParaOrigem(request, url);

    // Espelha a protecao do .htaccess do servidor.
    if (sub.startsWith("/app/") || sub.startsWith("/storage/")) return negar();
    if (sub.includes("/.")) return negar();

    const alvo = new URL(sub + url.search, url.origin);
    let res = await env.ASSETS.fetch(new Request(alvo, request));

    // Fallback da SPA: rota desconhecida devolve o index.html.
    // Busca "/" e nao "/index.html": o assets padrao redireciona
    // /index.html -> / (307), o que mandaria o visitante para a raiz do dominio.
    if (res.status === 404 || res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) {
      res = await env.ASSETS.fetch(new Request(new URL("/", url.origin), request));
    }

    return res;
  }
};
