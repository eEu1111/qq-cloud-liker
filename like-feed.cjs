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

function decodeJsEscapes(s) {
  return String(s || '')
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'");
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

function parseFeedApiPage(raw) {
  const dec = decodeJsEscapes(raw);
  const ext = decodeJsEscapes((dec.match(/externparam:'([^']*)'/) || [])[1] || '');
  const hasMore = /hasMoreFeeds:true/.test(dec);
  const codeMatch = raw.match(/"code"\s*:\s*(-?\d+)/);
  const blocks = dec.split(/(?=id="hex_)/).slice(1);
  const items = [];
  for (const block of blocks) {
    const idm = block.match(/^id="hex_(\d+)_(\d+)_(\d+)_(\d{9,})_/);
    const anchor = block.match(/<a\b[^>]*qz_like_btn_v3[^>]*>/i);
    if (!anchor) continue;
    const get = (name) =>
      decodeHtml((anchor[0].match(new RegExp(`${name}="([^"]*)"`, 'i')) || [])[1] || '');
    const unikey = get('data-unikey');
    const curkey = get('data-curkey');
    if (!unikey || !curkey) continue;
    const tidMatch = unikey.match(/\/mood\/([^/?#"']+)/);
    const uinMatch = unikey.match(/user\.qzone\.qq\.com\/(\d+)/);
    items.push({
      unikey,
      curkey,
      tid: tidMatch ? tidMatch[1] : unikey,
      uin: uinMatch ? uinMatch[1] : idm ? idm[1] : '',
      liked: get('data-islike') === '1',
      ts: idm ? Number(idm[4]) * 1000 : 0,
    });
  }
  return {
    code: codeMatch ? Number(codeMatch[1]) : 0,
    ext,
    hasMore,
    items,
  };
}

function buildFeedApiParams(uin, gtk, page, ext, first) {
  const extPairs = new URLSearchParams(ext || '');
  const basetime = extPairs.get('basetime') || String(Math.floor(Date.now() / 1000));
  const rd = String(Math.random());
  return {
    uin: String(uin),
    scope: '0',
    view: '1',
    daylist: '',
    uinlist: '',
    gid: '',
    flag: '1',
    filter: 'all',
    applist: 'all',
    refresh: first ? '1' : '0',
    aisortEndTime: '0',
    aisortOffset: '0',
    getAisort: '0',
    aisortBeginTime: '0',
    pagenum: String(page),
    externparam: ext || '',
    firstGetGroup: '0',
    icServerTime: '0',
    mixnocache: '0',
    scene: '0',
    begintime: basetime,
    count: '10',
    dayspac: '0',
    sidomain: 'qzonestyle.gtimg.cn',
    useutf8: '1',
    outputhtmlfeed: '1',
    rd,
    usertime: String(Date.now()),
    windowId: rd,
    g_tk: String(gtk),
    callback: '_Callback',
    format: 'jsonp',
  };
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
    if (process.env.QQ_QUIET_IDLE !== '1') {
      log(`第 ${attempt} 次没有解析到点赞按钮（${last.html.length} 字节），稍后重试`);
    }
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

async function runWindowFeed(cfg, cookies, gtk, windowMinutes) {
  const cutoff = Date.now() - windowMinutes * 60 * 1000;
  const maxPages = 30;
  const headers = {
    Cookie: cfg.cookie,
    'User-Agent': UA,
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: `https://user.qzone.qq.com/${cfg.uin}`,
  };
  let ext = '';
  let page = 0;
  let oldest = Infinity;
  let trunc = false;
  const byKey = new Map();

  while (page < maxPages) {
    page += 1;
    const params = buildFeedApiParams(cfg.uin, gtk, page, ext, page === 1);
    const url =
      'https://h5.qzone.qq.com/proxy/domain/ic2.qzone.qq.com/cgi-bin/feeds/feeds3_html_more?' +
      new URLSearchParams(params).toString();
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(25000) });
    if (!res.ok) throw new Error(`feeds API HTTP ${res.status}`);
    const raw = await res.text();
    const parsed = parseFeedApiPage(raw);
    if (parsed.code && parsed.code !== 0) throw new Error(`feeds API code=${parsed.code}`);
    if (page === 1 && !parsed.items.length && !parsed.ext && !parsed.hasMore) {
      throw new Error('好友动态接口没有返回内容，Cookie 可能失效');
    }
    for (const item of parsed.items) {
      if (item.ts) oldest = Math.min(oldest, item.ts);
      if (item.ts && item.ts < cutoff) continue;
      const prev = byKey.get(item.unikey);
      if (!prev) byKey.set(item.unikey, item);
      else if (item.liked && !prev.liked) prev.liked = true;
    }
    log(`第 ${page} 页：解析 ${parsed.items.length} 条，最早 ${oldest === Infinity ? '未知' : new Date(oldest).toISOString()}`);
    if (!parsed.hasMore || !parsed.ext || oldest < cutoff) break;
    ext = parsed.ext;
  }
  if (page >= maxPages && oldest >= cutoff) trunc = true;

  const all = [...byKey.values()];
  const pending = all.filter((i) => !i.liked);
  log(`最近 ${windowMinutes} 分钟：共 ${all.length} 条，已赞 ${all.length - pending.length}，未赞 ${pending.length}`);
  if (!pending.length) return trunc ? 1 : 0;

  const maxLike = Math.max(1, Number(cfg.maxLike) || 80);
  const intervalMs = Math.max(500, Number(cfg.intervalMs) || 1500);
  const targets = pending.slice(0, maxLike);
  let ok = 0;
  let failed = 0;
  for (const item of targets) {
    try {
      const r = await likePost(cfg, cfg.cookie, gtk, item);
      if (r.ok) {
        ok += 1;
        log(`已赞 ${maskUin(item.uin)}/${item.tid}${item.ts ? ` (${new Date(item.ts).toISOString().slice(11, 19)} UTC)` : ''}`);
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
  if (pending.length > targets.length) log(`还有 ${pending.length - targets.length} 条未赞，留给下一轮`);
  if (trunc) log(`警告：达到最大页数 ${maxPages}，仍未回溯到 ${windowMinutes} 分钟前，可能漏掉更早动态`);
  log(`本轮结束：成功 ${ok}，失败 ${failed}`);
  return failed > 0 || trunc ? 1 : 0;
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

  const windowMinutes = Number(process.env.QQ_WINDOW_MINUTES || cfg.windowMinutes || 0);
  if (windowMinutes > 0) return runWindowFeed(cfg, cookies, gtk, windowMinutes);

  const { html, items } = await fetchFullFeed(cfg, cookies);
  if (!items.length) {
    if (html.includes('name="feed_data"')) {
      throw new Error(`页面里有说说但没有点赞按钮（len=${html.length}），通常是 Cookie 失效或被风控/拿到简化页`);
    }
    if (process.env.QQ_QUIET_IDLE !== '1') {
      log(`当前好友动态没有可点赞的说说（页面 ${html.length} 字节）`);
    }
    return 0;
  }

  const pending = items.filter((i) => !i.liked);
  if (pending.length || process.env.QQ_QUIET_IDLE !== '1') {
    log(`好友动态 ${items.length} 条：已赞 ${items.length - pending.length}，未赞 ${pending.length}`);
  }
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

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      log(`ERROR ${err && err.message ? err.message : String(err)}`);
      process.exit(2);
    });
}

module.exports = { main };
