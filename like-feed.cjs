'use strict';

const fs = require('fs');
const path = require('path');

const BASE = __dirname;
const CONFIG_PATH = path.join(BASE, 'config.json');
const LOG_PATH = process.env.LOG_PATH || path.join(BASE, 'like.log');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_PATH, line + '\n', 'utf8');
    const st = fs.statSync(LOG_PATH);
    if (st.size > 512 * 1024) {
      const lines = fs.readFileSync(LOG_PATH, 'utf8').split('\n');
      fs.writeFileSync(LOG_PATH, lines.slice(-1000).join('\n'), 'utf8');
    }
  } catch {}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function maskUin(uin) {
  const s = String(uin || '');
  return s.length > 5 ? `${s.slice(0, 3)}****${s.slice(-2)}` : '****';
}

function parseCookies(cookie) {
  const out = {};
  for (const seg of String(cookie || '').split(';')) {
    const s = seg.trim();
    const idx = s.indexOf('=');
    if (idx > 0) out[s.slice(0, idx).trim()] = s.slice(idx + 1).trim();
  }
  return out;
}

function calcGtk(skey) {
  let h = 5381;
  for (const ch of String(skey || '')) h = (h + ((h << 5) + ch.codePointAt(0))) & 0x7fffffff;
  return h;
}

function decodeHtml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function parseLikes(html) {
  const tags = String(html || '').match(/<a\b[^>]*qz_like_btn_v3[^>]*>/gi) || [];
  const seen = new Set();
  const items = [];
  for (const tag of tags) {
    const attrs = {};
    for (const m of tag.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[m[1]] = decodeHtml(m[2]);
    const unikey = attrs['data-unikey'] || '';
    const curkey = attrs['data-curkey'] || '';
    if (!unikey || !curkey || seen.has(unikey)) continue;
    seen.add(unikey);
    const tidMatch = unikey.match(/\/mood\/([^/?#"']+)/);
    const uinMatch = unikey.match(/user\.qzone\.qq\.com\/(\d+)/);
    items.push({
      unikey,
      curkey,
      tid: tidMatch ? tidMatch[1] : unikey,
      uin: uinMatch ? uinMatch[1] : '',
      liked: attrs['data-islike'] === '1',
    });
  }
  return items;
}

async function fetchFeed(cfg, cookies) {
  const url = `https://user.qzone.qq.com/${cfg.uin}?_t_=${Math.random()}`;
  const res = await fetch(url, {
    headers: {
      Cookie: cfg.cookie,
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: `https://user.qzone.qq.com/${cfg.uin}`,
      'Cache-Control': 'no-cache',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  const html = await res.text();
  if (res.status !== 200) throw new Error(`好友动态页面 HTTP ${res.status}`);
  return { html, items: parseLikes(html), cookies };
}

async function fetchFullFeed(cfg, cookies) {
  let last = null;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    last = await fetchFeed(cfg, cookies);
    if (last.items.length) return last;
    log(`第 ${attempt} 次没有解析到点赞按钮（${last.html.length} 字节），稍后重试`);
    await sleep(1500 + attempt * 700);
  }
  return last;
}

async function likePost(cfg, cookie, gtk, item) {
  const body = new URLSearchParams({
    opuin: String(cfg.uin),
    unikey: item.unikey,
    curkey: item.curkey,
    dontadd: '0',
    op: '1',
    from: '1',
    appid: '311',
    format: 'json',
    qzreferrer: `https://user.qzone.qq.com/${cfg.uin}`,
  });
  const res = await fetch(
    `https://h5.qzone.qq.com/proxy/domain/w.qzone.qq.com/cgi-bin/likes/internal_dolike_app?g_tk=${gtk}`,
    {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'User-Agent': UA,
        Referer: `https://user.qzone.qq.com/${cfg.uin}`,
        Origin: 'https://user.qzone.qq.com',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(25000),
    }
  );
  const raw = await res.text();
  let payload = null;
  const m = raw.match(/callback\(\s*(\{[\s\S]*\})\s*\)/);
  try {
    payload = m ? JSON.parse(m[1]) : JSON.parse(raw);
  } catch {}
  const ok =
    res.ok &&
    (Number(payload?.ret) === 0 ||
      Number(payload?.code) === 0 ||
      /已赞|已经赞/.test(raw));
  return { ok, raw: raw.slice(0, 200) };
}

async function main() {
  const cfg =
    process.env.QQ_UIN && process.env.QQ_COOKIE
      ? {
          uin: process.env.QQ_UIN,
          cookie: process.env.QQ_COOKIE,
          maxLike: process.env.MAX_LIKE || process.env.QQ_LIKE_TIMES,
          intervalMs: process.env.INTERVAL_MS,
        }
      : JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  cfg.uin = String(cfg.uin || '').trim();
  cfg.cookie = String(cfg.cookie || '').trim();
  if (!/^\d+$/.test(cfg.uin)) throw new Error('config.json 里的 uin 不是纯数字 QQ 号');
  const cookies = parseCookies(cfg.cookie);
  const skey = cookies.p_skey || cookies.skey || '';
  if (!skey) throw new Error('config.json 里的 cookie 缺少 p_skey / skey');
  const gtk = calcGtk(skey);
  if (!cfg.cookie.includes(`o${cfg.uin}`) && !cfg.cookie.includes(cfg.uin)) {
    log(`警告：Cookie 里没有看到账号 ${maskUin(cfg.uin)}，请确认 uin 与 Cookie 是同一个账号`);
  }

  const { html, items } = await fetchFullFeed(cfg, cookies);
  if (!items.length) {
    if (html.includes('name="feed_data"')) {
      throw new Error(`页面里有说说但没有点赞按钮（len=${html.length}），通常是 Cookie 失效或被风控/拿到简化页`);
    }
    log(`当前好友动态没有可点赞的说说（页面 ${html.length} 字节）`);
    return 0;
  }

  const pending = items.filter((i) => !i.liked);
  log(`好友动态 ${items.length} 条：已赞 ${items.length - pending.length}，未赞 ${pending.length}`);
  if (!pending.length) return 0;

  const maxLike = Math.max(1, Number(cfg.maxLike) || 20);
  const intervalMs = Math.max(500, Number(cfg.intervalMs) || 1500);
  const targets = pending.slice(0, maxLike);
  let ok = 0;
  let failed = 0;
  const done = new Set();
  for (const item of targets) {
    try {
      const r = await likePost(cfg, cfg.cookie, gtk, item);
      if (r.ok) {
        ok += 1;
        done.add(item.unikey);
        log(`已赞 ${maskUin(item.uin)}/${item.tid}`);
      } else {
        failed += 1;
        log(`点赞失败 ${maskUin(item.uin)}/${item.tid}: ${r.raw.replace(/\s+/g, ' ')}`);
      }
    } catch (e) {
      failed += 1;
      log(`点赞异常 ${maskUin(item.uin)}/${item.tid}: ${e.message}`);
    }
    await sleep(intervalMs);
  }

  let stillUnliked = 0;
  if (done.size) {
    await sleep(1500);
    const after = await fetchFullFeed(cfg, cookies);
    const map = new Map(after.items.map((i) => [i.unikey, i]));
    let verified = 0;
    for (const key of done) {
      const now = map.get(key);
      if (now && now.liked) verified += 1;
      else if (now) stillUnliked += 1;
    }
    log(`复核：已赞 ${ok} 条，其中页面确认已赞 ${verified} 条，仍显示未赞 ${stillUnliked} 条`);
  }

  if (pending.length > targets.length) log(`还有 ${pending.length - targets.length} 条未赞，留给下一轮`);
  log(`本轮结束：成功 ${ok}，失败 ${failed}`);
  return failed > 0 || stillUnliked > 0 ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    log(`ERROR ${err && err.message ? err.message : String(err)}`);
    process.exit(2);
  });
