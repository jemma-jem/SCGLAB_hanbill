/**
 * Cloudflare Pages Functions — 전 페이지 ID/PW 로그인 게이트
 * ────────────────────────────────────────────────────────────────────────
 * 이 파일은 Cloudflare Pages 로 배포했을 때만 동작한다(모든 요청 앞단에서 실행).
 *   - 세션 쿠키가 유효하면 그대로 통과(정적 파일 서빙)
 *   - 없으면 /login 으로 보내 ID/PW 입력을 요구
 *   - 로그인 성공 시 HMAC 서명된 세션 쿠키(HttpOnly)를 발급
 * ⚠️ GitHub Pages 로 열면 이 함수가 무시되어 게이트가 걸리지 않는다.
 *    실제 접근 통제를 위해서는 반드시 Cloudflare Pages 로 서빙해야 한다.
 *
 * 필수 환경변수 (Cloudflare Pages → Settings → Environment variables):
 *   AUTH_USERS     : 계정 JSON. 예) {"gangsb":"비번1","partner01":"비번2"}
 *                    (아이디는 이메일이든 사번이든 자유. 값은 비밀번호)
 *   SESSION_SECRET : 세션 쿠키 서명용 임의의 긴 랜덤 문자열
 * 선택 환경변수:
 *   SESSION_HOURS  : 로그인 유지 시간(기본 12시간)
 */

const COOKIE = 'hb_session';
const UI_COOKIE = 'hb_user';   // 표시용(비보안) — 포털 헤더에 사용자명 노출용

// 로그인 성공 기록용 Apps Script 웹앱 /exec (action=login 이 '로그인로그' 시트에 1건 기록). p.js와 동일 URL.
const LOGIN_LOG_EXEC =
  'https://script.google.com/macros/s/AKfycbzL-VwRDcNCxBZ2ftrrGZQVQA91poYEVd-l56w20OQZ9habN4Fsh2LFogVcN3nLHWlW/exec';

// 로그인 없이 누구나 볼 수 있는 공개 경로(화이트리스트).
// 여기에 넣은 페이지는 세션이 없어도 그대로 서빙된다.
// ※ Cloudflare Pages 는 `/foo.html` 을 확장자 없는 `/foo` 로 리다이렉트(clean URL)하므로
//    두 형태를 모두 등록한다. 아래 isPublicPath() 가 .html 유무를 자동 보정한다.
// (한전ON 가이드(hanjeon-on-guide)는 사용 중단되어 제거됨)
// hr_archive.json: 지자체 인사발령(공개 RSS 기반) 데이터. Apps Script 자동발송기가 로그인 없이 읽어야 해 공개.
//   (민감정보 아님 — 공개 뉴스 수집분. 다른 데이터/페이지는 여전히 로그인 필요)
// /p: 제안서 '바로 보기' 추적 리다이렉트(functions/p.js). 외부 수신자가 로그인 없이 눌러야 하므로 공개.
//   (클릭 로깅 후 즉시 드라이브 PDF로 302. 민감정보 없음 — 지자체명만 전달)
// g2b_archive.json: 나라장터(공개 입찰공고) 수집분. 솔루션 트랙 Apps Script가 로그인 없이 읽어야 해 공개.
//   (공개 공공데이터 — hr_archive.json과 동일 취지)
const PUBLIC_PATHS = new Set(['/hr_archive.json', '/g2b_archive.json', '/p']);

// 공개 접두어(디렉터리 단위). 여기서 시작하는 경로는 로그인 없이 서빙한다.
// /mail-icons/: 선제 제안 메일 본문에 들어가는 서비스 안내 아이콘 이미지.
//   외부 수신자의 메일 클라이언트(예: Gmail 이미지 프록시)가 로그인 없이 불러와야 표시된다.
//   (민감정보 아님 — 일반 서비스 소개 아이콘. hr_archive.json과 동일 취지)
const PUBLIC_PREFIXES = ['/mail-icons/'];

// 요청 경로가 공개 대상인지 판정(.html 유무·후행 슬래시 차이를 흡수).
function isPublicPath(pathname) {
  let p = (pathname || '').replace(/\/+$/, '') || '/';
  if (PUBLIC_PREFIXES.some(function (pre) { return (pathname || '').startsWith(pre); })) return true;
  if (PUBLIC_PATHS.has(p)) return true;
  if (PUBLIC_PATHS.has(p + '.html')) return true;
  if (p.endsWith('.html') && PUBLIC_PATHS.has(p.slice(0, -5))) return true;
  return false;
}

const enc = new TextEncoder();

function b64urlEncode(str) {
  return btoa(unescape(encodeURIComponent(str)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  return decodeURIComponent(escape(atob(str)));
}
function timingSafeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function makeToken(user, secret, sec) {
  const payload = user + '|' + (Date.now() + sec * 1000);
  return b64urlEncode(payload) + '.' + (await hmacHex(secret, payload));
}
async function verifyToken(token, secret) {
  if (!token || !secret) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 0) return null;
  const payload = b64urlDecode(token.slice(0, dot));
  const sig = token.slice(dot + 1);
  if (!timingSafeEqual(sig, await hmacHex(secret, payload))) return null;
  const bar = payload.lastIndexOf('|');
  const user = payload.slice(0, bar);
  const exp = Number(payload.slice(bar + 1));
  if (!exp || Date.now() > exp) return null;
  return user;
}
function getCookie(request, name) {
  const c = request.headers.get('Cookie') || '';
  const m = c.match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
  return m ? m[1] : '';
}
function safePath(p) {
  p = (p || '').toString();
  if (!p.startsWith('/') || p.startsWith('//')) return '/';
  return p;
}

function loginHTML(error, next) {
  const err = error
    ? '<div class="err">' + error + '</div>'
    : '';
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>로그인 · 한빌 세일즈 세이버 (SABER)</title>
<style>
:root{--sky:#0EA5E9;--sky-dark:#075985;--bg:#0b1220}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  font-family:'Malgun Gothic',system-ui,sans-serif;
  background:radial-gradient(1200px 600px at 50% -10%,#123 0,#0b1220 60%)}
.card{width:340px;max-width:92vw;background:#fff;border-radius:16px;padding:30px 26px;
  box-shadow:0 20px 60px rgba(0,0,0,.45)}
.brand{font-size:12px;letter-spacing:1px;color:var(--sky);font-weight:700;text-align:center}
h1{font-size:19px;color:#0f172a;margin:6px 0 2px;text-align:center}
.sub{font-size:12px;color:#64748b;text-align:center;margin-bottom:20px}
label{display:block;font-size:12px;color:#475569;font-weight:600;margin:12px 0 5px}
input{width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:9px;font-size:14px;font-family:inherit}
input:focus{outline:none;border-color:var(--sky);box-shadow:0 0 0 3px rgba(14,165,233,.15)}
button{width:100%;margin-top:18px;padding:12px;border:none;border-radius:9px;cursor:pointer;
  background:var(--sky-dark);color:#fff;font-size:14px;font-weight:700;font-family:inherit}
button:hover{background:#0c4a6e}
.err{background:#FEE2E2;color:#991B1B;font-size:12px;padding:9px 12px;border-radius:8px;margin-bottom:8px;text-align:center}
.foot{margin-top:16px;font-size:11px;color:#94a3b8;text-align:center;line-height:1.6}
</style></head><body>
<form class="card" method="POST" action="/login" autocomplete="off">
  <div class="brand">한빌 세일즈 세이버 (SABER)</div>
  <h1>로그인</h1>
  <div class="sub">허가된 계정만 접근할 수 있습니다</div>
  ${err}
  <input type="hidden" name="next" value="${(next || '/').replace(/"/g, '&quot;')}">
  <label for="id">아이디</label>
  <input id="id" name="id" type="text" required autofocus>
  <label for="pw">비밀번호</label>
  <input id="pw" name="pw" type="password" required>
  <button type="submit">로그인</button>
  <div class="foot">문의: 영업기획팀 · hanbill@scglab.com</div>
</form></body></html>`;
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const secret = env.SESSION_SECRET || '';
  // 세션 쿠키 유지 시간: 기본 30분(클라이언트 15분 유휴 자동로그아웃 + 연장 팝업이 슬라이딩 갱신).
  // SESSION_MINUTES(분) 우선 → 없으면 SESSION_HOURS(시간)×60 → 둘 다 없으면 30분.
  // ⚠ 쿠키 수명은 '슬라이딩 갱신 간격(10분) + 유휴 경고 시점(≈15분)'보다 반드시 길어야 한다.
  //    [버그] 쿠키 20분일 때: 마지막 슬라이딩 갱신이 유휴 시작 10분 전에 일어나면
  //           쿠키는 (유휴시작-10)+20 = 유휴시작+10분에 만료되는데,
  //           연장 팝업은 유휴시작+14분에 떠서 클릭 시점엔 이미 쿠키 만료(401)→로그아웃.
  //    [해결] 최소 30분 보장 → 최악의 경우에도 (유휴시작-10)+30 = 유휴시작+20분까지 유효,
  //           팝업(+14분)·카운트다운(+15분) 이후에도 쿠키가 살아 있어 연장이 성공한다.
  //    (클라이언트는 여전히 15분 유휴 시 자동 로그아웃하므로 접근통제는 그대로 유지된다.)
  const COOKIE_FLOOR_MIN = 30;  // 슬라이딩 간격(10) + 유휴(15) + 여유(5). 쿠키는 반드시 이보다 길게.
  const minutesRaw = Number(env.SESSION_MINUTES) || (Number(env.SESSION_HOURS) ? Number(env.SESSION_HOURS) * 60 : 30);
  const minutes = Math.max(COOKIE_FLOOR_MIN, minutesRaw);
  const maxAgeSec = Math.max(60, Math.round(minutes * 60));

  // ── 공개 경로: 로그인 없이 그대로 통과 ──
  if (isPublicPath(url.pathname)) {
    return next();
  }

  // ── 루트 진입점 통일: '/'·'/index.html' → '/ax-admin-v2' 로 바로 이동 ──
  //    포털(index.html)은 한전ON 제거 후 ax-admin-v2 단일 진입점이 되었고,
  //    로그인 후 항상 대시보드로 도착하도록 루트를 대시보드로 넘긴다.
  //    (미인증 시: /ax-admin-v2 로 갔다가 아래 인증 로직이 /login?next=/ax-admin-v2 로 유도)
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return Response.redirect(url.origin + '/ax-admin-v2', 302);
  }

  // ── 로그아웃 ──
  if (url.pathname === '/logout') {
    const h = new Headers({ Location: '/login' });
    h.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
    h.append('Set-Cookie', `${UI_COOKIE}=; Path=/; Secure; SameSite=Lax; Max-Age=0`);
    return new Response(null, { status: 302, headers: h });
  }

  // ── 세션 연장(슬라이딩) ── 현재 쿠키가 유효하면 만료시각을 갱신해 재발급(재로그인 불필요)
  if (url.pathname === '/session/extend') {
    const cur = await verifyToken(getCookie(request, COOKIE), secret);
    if (!cur) {
      return new Response(JSON.stringify({ ok: false }), {
        status: 401, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }
    const token = await makeToken(cur, secret, maxAgeSec);
    const base = `Path=/; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
    const h = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    h.append('Set-Cookie', `${COOKIE}=${token}; HttpOnly; ${base}`);
    h.append('Set-Cookie', `${UI_COOKIE}=${encodeURIComponent(cur)}; ${base}`);
    return new Response(JSON.stringify({ ok: true, minutes }), { status: 200, headers: h });
  }

  // ── 로그인 페이지 / 처리 ──
  if (url.pathname === '/login') {
    if (request.method === 'POST') {
      const form = await request.formData();
      const id = (form.get('id') || '').toString();
      const pw = (form.get('pw') || '').toString();
      const nextPath = safePath(form.get('next'));
      let users = {};
      try { users = JSON.parse(env.AUTH_USERS || '{}'); } catch (e) { users = {}; }
      const stored = Object.prototype.hasOwnProperty.call(users, id) ? String(users[id]) : null;
      const ok = !!secret && stored !== null && pw.length > 0 && timingSafeEqual(pw, stored);
      if (ok) {
        // 로그인 성공 기록(서버사이드·백그라운드) — 리다이렉트를 지연시키지 않음.
        try {
          const ip = request.headers.get('CF-Connecting-IP') || '';
          const logUrl = LOGIN_LOG_EXEC + '?action=login&u=' + encodeURIComponent(id)
            + '&ip=' + encodeURIComponent(ip);
          context.waitUntil(fetch(logUrl, { method: 'GET' }).catch(() => {}));
        } catch (_) { /* 기록 실패해도 로그인은 진행 */ }
        const token = await makeToken(id, secret, maxAgeSec);
        const h = new Headers({ Location: nextPath });
        const base = `Path=/; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
        h.append('Set-Cookie', `${COOKIE}=${token}; HttpOnly; ${base}`);
        h.append('Set-Cookie', `${UI_COOKIE}=${encodeURIComponent(id)}; ${base}`);
        return new Response(null, { status: 302, headers: h });
      }
      return new Response(loginHTML('아이디 또는 비밀번호가 올바르지 않습니다.', nextPath),
        { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    // GET
    const nextPath = safePath(url.searchParams.get('next'));
    const user = await verifyToken(getCookie(request, COOKIE), secret);
    if (user) return Response.redirect(url.origin + nextPath, 302);
    return new Response(loginHTML('', nextPath),
      { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }

  // ── 그 외 모든 경로: 인증 필요 ──
  const user = await verifyToken(getCookie(request, COOKIE), secret);
  if (!user) {
    const target = '/login?next=' + encodeURIComponent(url.pathname + url.search);
    return Response.redirect(url.origin + target, 302);
  }

  // 인증 통과분은 절대 캐시하지 않는다(no-store).
  //   ⚠ 과거 max-age/stale-while-revalidate 캐시가 심각한 보안 결함을 유발했다:
  //     로그아웃 후 보호 페이지를 브라우저가 서버 확인 없이 캐시본으로 그대로 보여줌.
  //   보호 페이지는 매 요청마다 미들웨어를 거쳐 세션을 재검증해야 하므로 no-store 필수.
  const res = await next();

  // ── 발송 토큰 주입: ax-admin-v2 페이지의 '__SB_TOKEN__' 자리표시자를
  //    로그인 계정이 'jem' 일 때만 실제 토큰(env.SB_TOKEN)으로 치환한다.
  //    그 외 계정은 공란으로 치환 → 토큰 자체를 받지 못해 대시보드에서 발송 불가(보기 전용).
  //    (토큰은 저장소가 아니라 Cloudflare 환경변수 SB_TOKEN 에만 존재)
  const cleanPath = (url.pathname || '').replace(/\/+$/, '');
  const isDash = cleanPath === '/ax-admin-v2' || cleanPath === '/ax-admin-v2.html';
  let out;
  if (isDash) {
    let html = await res.text();
    const tok = (String(user).toLowerCase() === 'jem') ? (env.SB_TOKEN || '') : '';
    html = html.split('__SB_TOKEN__').join(tok);
    out = new Response(html, res);
    out.headers.delete('Content-Length');
  } else {
    out = new Response(res.body, res);
  }
  out.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  out.headers.set('Pragma', 'no-cache');
  return out;
}
