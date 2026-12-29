/**
 * 地图商家采集器 · 本地服务
 * - /api/districts  省 / 市 / 区县 三级联动（走高德行政区划接口，进程内缓存）
 * - /api/collect    多关键词 × 多地图源采集，NDJSON 流式返回进度
 * 只用 Node 内置模块，无需 npm install。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const AUTH = require('./auth');

// 带密码版默认走 8788，方便和免密版同时开着互不干扰
const PORT = Number(process.env.PORT) || 8788;
const ROOT = __dirname;

/* ---------- Key 存档：只在本机生效，部署到公网自动关闭 ---------- */
// 平台会注入 PORT；没有 PORT 就说明是在自己电脑上跑
const IS_LOCAL = !process.env.PORT;

function pickDataDir() {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  const d = 'D:\\地图获客工具';
  try {
    if (fs.existsSync('D:\\')) {
      if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
      // 试写一次，确认真有权限
      const probe = path.join(d, '.write-test');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return d;
    }
  } catch (e) { /* 没权限就退到程序目录 */ }
  const fallback = path.join(ROOT, 'data');
  try { if (!fs.existsSync(fallback)) fs.mkdirSync(fallback, { recursive: true }); } catch (e) { }
  return fallback;
}

const DATA_DIR = IS_LOCAL ? pickDataDir() : '';
const CFG_FILE = DATA_DIR ? path.join(DATA_DIR, 'keys.json') : '';

function readCfgFile() {
  if (!CFG_FILE) return {};
  try { return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch (e) { return {}; }
}
function writeCfgFile(obj) {
  if (!CFG_FILE) return false;
  try {
    const tmp = CFG_FILE + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, CFG_FILE);
    return true;
  } catch (e) { return false; }
}
// 启动时清理上次没来得及收走的临时文件
if (CFG_FILE) {
  try {
    fs.readdirSync(DATA_DIR)
      .filter((f) => f.startsWith('keys.json') && f.endsWith('.tmp'))
      .forEach((f) => { try { fs.unlinkSync(path.join(DATA_DIR, f)); } catch (e) { } });
  } catch (e) { }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

/** 每个源、每个关键词的翻页上限（地图接口的硬限制） */
const CAP = {
  amap: { pageSize: 25, maxPages: 8, label: '高德', ceiling: 200 },
  qq: { pageSize: 20, maxPages: 25, label: '腾讯', ceiling: 500 },
  baidu: { pageSize: 20, maxPages: 20, label: '百度', ceiling: 400 },
};

/**
 * 三家个人开发者的免费额度（官方公示值，2026-01 核对）
 * 只用于界面提示和"这一跑花掉多少"的换算——真实剩余额度只能在各自控制台看
 */
const QUOTA = {
  amap: { free: 5000, unit: '月', reset: '每月 1 日 0 点重置', note: '个人认证 · 基础搜索（关键字/周边）' },
  qq: { free: 200, unit: '日', reset: '每日 0 点重置', note: '个人开发者 · 地点搜索' },
  baidu: { free: 100, unit: '日', reset: '每日 0 点重置', note: '个人认证 · 地点检索' },
};

/** 采集顺序：额度最宽的先上，够数就不再往下扣别人的额度 */
const ORDER = ['amap', 'qq', 'baidu'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJSON(url, timeout = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('上游返回的不是 JSON：' + text.slice(0, 100));
    }
  } finally {
    clearTimeout(timer);
  }
}

/* ========================= 电话 / 名称处理 ========================= */

function extractPhones(raw) {
  if (!raw) return [];
  const s = String(raw);
  const out = new Set();
  for (const m of s.match(/1[3-9]\d{9}/g) || []) out.add(m);
  for (const m of s.match(/0\d{2,3}[-\s]?\d{7,8}(?!\d)/g) || []) {
    const n = m.replace(/[\s-]/g, '');
    if (n.length >= 10) out.add(n);
  }
  for (const m of s.match(/[48]00[-\s]?\d{3}[-\s]?\d{4}/g) || []) out.add(m.replace(/[\s-]/g, ''));
  return [...out];
}

function normName(n) {
  return String(n || '')
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/[\s·.,，、\-—_/\\|]/g, '')
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .toLowerCase();
}

const joinAddress = (...p) => p.filter((x) => x && String(x).trim()).join('');

/* ========================= 行政区划 ========================= */

const districtCache = new Map();

async function getDistricts(key, parent) {
  const cacheKey = parent || 'ROOT';
  if (districtCache.has(cacheKey)) return districtCache.get(cacheKey);

  const u = new URL('https://restapi.amap.com/v3/config/district');
  u.searchParams.set('subdistrict', '1');
  u.searchParams.set('extensions', 'base');
  u.searchParams.set('key', key);
  if (parent) u.searchParams.set('keywords', parent);

  const j = await fetchJSON(u.toString());
  if (j.status !== '1') throw new Error(`行政区划接口报错：${j.info || ''}（${j.infocode || ''}）`);
  const root = (j.districts || [])[0];
  if (!root) return [];
  const list = (root.districts || []).map((d) => ({ name: d.name, adcode: d.adcode, level: d.level }));
  if (!parent) {
    // 直辖市在"省级"这一层给的是 city 级，统一保留
    districtCache.set(cacheKey, list);
  } else {
    districtCache.set(cacheKey, list);
  }
  return list;
}

/* ========================= 采集 ========================= */

function pushAmap(items, pois) {
  for (const p of pois) {
    const biz = p.business || {};
    items.push({
      name: p.name || '',
      address: joinAddress(p.pname, p.cityname, p.adname, p.address),
      category: biz.tag || '',
      phones: extractPhones(biz.tel || p.tel || ''),
      source: '高德',
      area: p.adname || '',
      latlng: p.location || '',
    });
  }
}

async function collectAmap({ key, keyword, region, send, label, budget }) {
  const items = [];
  const cfg = CAP.amap;
  for (let page = 1; page <= cfg.maxPages; page++) {
    if (items.length >= budget) break;
    const u = new URL('https://restapi.amap.com/v5/place/text');
    u.searchParams.set('key', key);
    u.searchParams.set('keywords', keyword);
    if (region) u.searchParams.set('region', region);
    u.searchParams.set('city_limit', 'true');
    u.searchParams.set('show_fields', 'business');
    u.searchParams.set('page_size', String(cfg.pageSize));
    u.searchParams.set('page_num', String(page));

    const j = await fetchJSON(u.toString());
    if (j.status !== '1') throw new Error(`高德接口报错：${j.info || '未知'}（${j.infocode || ''}）`);
    const pois = j.pois || [];
    if (!pois.length) break;
    pushAmap(items, pois);
    send({ type: 'progress', msg: `${label} 高德「${keyword}」第 ${page} 页 → 本关键词 ${items.length} 条` });
    if (pois.length < cfg.pageSize) break;
    await sleep(150);
  }
  return items.slice(0, budget);
}

async function collectQQ({ key, keyword, region, send, label, budget }) {
  const items = [];
  const cfg = CAP.qq;
  for (let page = 1; page <= cfg.maxPages; page++) {
    if (items.length >= budget) break;
    const u = new URL('https://apis.map.qq.com/ws/place/v1/search');
    u.searchParams.set('keyword', keyword);
    u.searchParams.set('boundary', `region(${region},0)`);
    u.searchParams.set('page_size', String(cfg.pageSize));
    u.searchParams.set('page_index', String(page));
    u.searchParams.set('filter', 'tel<>null'); // 只返回带电话的
    u.searchParams.set('key', key);

    let j;
    try {
      j = await fetchJSON(u.toString());
    } catch (e) {
      if (items.length) break; // 翻到上限会报错，已拿到的先留着
      throw e;
    }
    if (j.status !== 0) {
      if (items.length) break;
      throw new Error(`腾讯接口报错：${j.message || '未知'}（状态码 ${j.status}）`);
    }
    const data = j.data || [];
    if (!data.length) break;
    for (const d of data) {
      const loc = d.location || {};
      items.push({
        name: d.title || '',
        address: joinAddress(d.address, d.address_note),
        category: Array.isArray(d.category) ? d.category.join('/') : d.category || '',
        phones: extractPhones(d.tel || ''),
        source: '腾讯',
        area: '',
        latlng: loc.lat && loc.lng ? `${loc.lng},${loc.lat}` : '',
      });
    }
    send({ type: 'progress', msg: `${label} 腾讯「${keyword}」第 ${page} 页 → 本关键词 ${items.length} 条` });
    if (data.length < cfg.pageSize) break;
    await sleep(150);
  }
  return items.slice(0, budget);
}

async function collectBaidu({ key, keyword, region, send, label, budget }) {
  const items = [];
  const cfg = CAP.baidu;
  for (let page = 0; page < cfg.maxPages; page++) {
    if (items.length >= budget) break;
    const u = new URL('https://api.map.baidu.com/place/v2/search');
    u.searchParams.set('query', keyword);
    u.searchParams.set('region', region);
    u.searchParams.set('city_limit', 'true');
    u.searchParams.set('output', 'json');
    u.searchParams.set('scope', '2'); // 不加 scope=2，电话字段不会返回
    u.searchParams.set('page_size', String(cfg.pageSize));
    u.searchParams.set('page_num', String(page));
    u.searchParams.set('ak', key);

    let j;
    try {
      j = await fetchJSON(u.toString());
    } catch (e) {
      if (items.length) break;
      throw e;
    }
    if (j.status !== 0) {
      if (items.length) break;
      throw new Error(`百度接口报错：${j.message || '未知'}（状态码 ${j.status}）`);
    }
    const list = j.results || [];
    if (!list.length) break;
    for (const r of list) {
      const loc = r.location || {};
      items.push({
        name: r.name || '',
        address: joinAddress(r.province, r.city, r.area, r.address),
        category: (r.detail_info && r.detail_info.tag) || '',
        phones: extractPhones(r.telephone || ''),
        source: '百度',
        area: r.area || '',
        latlng: loc.lat && loc.lng ? `${loc.lng},${loc.lat}` : '',
      });
    }
    send({ type: 'progress', msg: `${label} 百度「${keyword}」第 ${page + 1} 页 → 本关键词 ${items.length} 条` });
    if (list.length < cfg.pageSize) break;
    await sleep(150);
  }
  return items.slice(0, budget);
}

/* ========================= 合并去重 ========================= */

function mergeAll(rawList) {
  const byName = new Map();

  for (const it of rawList) {
    if (!it.name) continue;
    const k = normName(it.name);
    if (!k) continue;
    const hit = byName.get(k);
    if (!hit) {
      byName.set(k, {
        name: it.name,
        regName: '',
        address: it.address,
        category: it.category,
        area: it.area,
        phones: new Set(it.phones),
        sources: new Set([it.source]),
        latlng: it.latlng,
      });
      continue;
    }
    it.phones.forEach((p) => hit.phones.add(p));
    hit.sources.add(it.source);
    if ((it.address || '').length > (hit.address || '').length) hit.address = it.address;
    if (!hit.category && it.category) hit.category = it.category;
    if (!hit.latlng && it.latlng) hit.latlng = it.latlng;
  }

  // 同一个电话出现两次 → 同一家店
  const byPhone = new Map();
  for (const rec of byName.values()) {
    let target = null;
    for (const p of rec.phones) if (byPhone.has(p)) { target = byPhone.get(p); break; }
    if (!target) { rec.phones.forEach((p) => byPhone.set(p, rec)); continue; }
    rec.phones.forEach((p) => { target.phones.add(p); byPhone.set(p, target); });
    rec.sources.forEach((s) => target.sources.add(s));
    if ((rec.address || '').length > (target.address || '').length) target.address = rec.address;
  }

  const seen = new Set();
  const items = [];
  for (const rec of byName.values()) {
    let owner = rec;
    for (const p of rec.phones) if (byPhone.has(p)) { owner = byPhone.get(p); break; }
    if (seen.has(owner)) continue;
    seen.add(owner);
    items.push({
      name: owner.name,
      regName: owner.regName,
      address: owner.address,
      category: owner.category,
      area: owner.area,
      phones: [...owner.phones],
      sources: [...owner.sources],
      latlng: owner.latlng,
    });
  }

  items.sort((a, b) => (b.phones.length > 0) - (a.phones.length > 0) || a.name.localeCompare(b.name, 'zh'));
  return items;
}

/* ========================= 主流程 ========================= */

async function runCollect(cfg, send) {
  const {
    amapKey = '', qqKey = '', baiduKey = '',
    adcode = '', areaName = '', cityName = '',
    keywords = [], sources = [], limit = 300,
  } = cfg;

  if (!adcode || !areaName) throw new Error('请先在下拉框里选好省 / 市 / 区县');
  if (!keywords.length) throw new Error('请至少选一个行业');

  // 腾讯 / 百度的 region 只稳定支持"市"一级；选了区县时先按全市拉，再按地址过滤
  const cityRegion = cityName || areaName;
  const districtFilter = areaName && areaName !== cityRegion ? areaName : '';

  const enabled = sources.filter((s) =>
    (s === 'amap' && amapKey) || (s === 'qq' && qqKey) || (s === 'baidu' && baiduKey)
  );
  if (!enabled.length) throw new Error('勾选的地图源都没有填 Key');

  const all = [];
  const errors = [];
  const cap = Number(limit) || 300;

  // 每个源这一跑花了多少次请求（每次翻页算一次，直接对应平台配额）
  const stat = { amap: { req: 0, got: 0 }, qq: { req: 0, got: 0 }, baidu: { req: 0, got: 0 } };
  const order = ORDER.filter((s) => enabled.includes(s));
  const saveQuota = cfg.stopWhenFull !== false;   // 默认开：够数就停
  let uniqueCount = 0;

  send({
    type: 'progress',
    msg: `开始：${areaName} × ${keywords.length} 个行业，顺序 ${order.map((s) => CAP[s].label).join(' → ')}，上限 ${cap} 条${saveQuota ? '（够数就停，不重复扣额度）' : ''}`,
  });

  outer:
  for (const kw of keywords) {
    for (const src of order) {
      if (all.length >= cap) { send({ type: 'progress', msg: `已达上限 ${cap} 条，其余来源不再调用（省额度）` }); break outer; }
      if (saveQuota && uniqueCount >= cap) { send({ type: 'progress', msg: `去重后已够 ${cap} 家，${CAP[src].label}及后面都不再请求` }); break outer; }

      const budget = Math.min(CAP[src].ceiling, cap - all.length);
      try {
        let got = [];
        if (src === 'amap') {
          got = await collectAmap({ key: amapKey, keyword: kw, region: adcode, send, label: `[${areaName}]`, budget });
        } else if (src === 'qq') {
          got = await collectQQ({ key: qqKey, keyword: kw, region: cityRegion, send, label: `[${areaName}]`, budget });
        } else {
          got = await collectBaidu({ key: baiduKey, keyword: kw, region: cityRegion, send, label: `[${areaName}]`, budget });
        }

        // 一次翻页一次请求；零结果也消耗了一次
        const reqs = got.length ? Math.ceil(got.length / CAP[src].pageSize) : 1;
        stat[src].req += reqs;
        stat[src].got += got.length;
        send({
          type: 'progress',
          msg: `${CAP[src].label}「${kw}」返回 ${got.length} 条，本次请求 ${reqs} 次（本跑累计 ${stat[src].req} 次）`,
        });

        // 选了区县时，腾讯/百度是按全市拉的，这里按地址过滤回区县
        if (districtFilter && src !== 'amap') {
          var before = got.length;
          got = got.filter((it) => (it.address || '').indexOf(districtFilter) >= 0);
          if (before !== got.length) {
            send({ type: 'progress', msg: `${CAP[src].label} 按「${districtFilter}」过滤：${before} → ${got.length} 条` });
          }
        }
        all.push(...got);

        uniqueCount = mergeAll(all).length;
        send({
          type: 'count',
          count: all.length,
          unique: uniqueCount,
          phones: all.filter((i) => i.phones.length).length,
        });
      } catch (e) {
        errors.push(`${CAP[src].label}「${kw}」：${e.message}`);
        stat[src].req += 1;
        send({ type: 'progress', msg: `⚠ ${CAP[src].label}「${kw}」失败：${e.message}` });
      }
    }
  }

  const items = mergeAll(all);
  send({
    type: 'result',
    items,
    stats: {
      raw: all.length,
      merged: items.length,
      withPhone: items.filter((i) => i.phones.length).length,
      errors,
      requests: stat,
      quota: QUOTA,
    },
  });
}

/* ========================= HTTP ========================= */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '-';

  /* ---------- 口令闸门 ---------- */
  // 已取消「?k=密码」免密入口，只能走登录页

  // 登录：POST { password }
  if (url.pathname === '/api/login' && req.method === 'POST') {
    const wait = AUTH.blocked(ip);
    if (wait) { json(res, 429, { ok: false, message: `试错太频繁，请 ${wait} 秒后再试` }); return; }
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1024) req.destroy();
    });
    req.on('end', () => {
      let pwd = '';
      try { pwd = String(JSON.parse(body || '{}').password || ''); } catch { }
      if (pwd !== AUTH.PASSWORD) {
        AUTH.recordFail(ip);
        json(res, 401, { ok: false, message: '密码不对' });
        return;
      }
      AUTH.clearFail(ip);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': AUTH.cookieHeader(req, 365),
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // 退出
  if (url.pathname === '/api/logout') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': AUTH.clearCookie() });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 登录页与图标放行，其余一律要口令（只放行品牌图，其他图片仍需登录）
  const PUBLIC_ASSETS = ['/logo-mark-dark.png', '/logo-mark-orig.png', '/favicon.png'];
  const open = url.pathname === '/login.html' || url.pathname === '/favicon.ico'
    || PUBLIC_ASSETS.indexOf(url.pathname) >= 0;
  if (!open && !AUTH.isAuthed(req)) {
    if (url.pathname.startsWith('/api/')) { json(res, 401, { ok: false, message: '未登录或登录已过期' }); return; }
    res.writeHead(302, { Location: '/login.html', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (open && url.pathname === '/login.html' && AUTH.isAuthed(req)) {
    res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  // 三家免费额度（界面显示用）
  if (url.pathname === '/api/quota') {
    json(res, 200, { ok: true, quota: QUOTA, order: ORDER });
    return;
  }

  // Key 存档：只在本机用，公网部署时明确拒绝（否则会把别人的 Key 落到服务器上）
  if (url.pathname === '/api/config') {
    if (!IS_LOCAL) {
      json(res, 200, { ok: false, local: false, message: '部署在公网时不保存 Key，请每次现填' });
      return;
    }
    if (req.method === 'GET') {
      json(res, 200, { ok: true, local: true, path: CFG_FILE, config: readCfgFile() });
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 16384) req.destroy();
      });
      req.on('end', () => {
        let obj = {};
        try { obj = JSON.parse(body || '{}'); } catch (e) { json(res, 400, { ok: false, message: '格式不对' }); return; }
        const clean = {};
        ['amapKey', 'qqKey', 'baiduKey'].forEach((k) => {
          if (typeof obj[k] === 'string') clean[k] = obj[k].replace(/[^\w\-.:]/g, '').slice(0, 64);
        });
        if (Array.isArray(obj.keywords)) clean.keywords = obj.keywords.slice(0, 8).map((s) => String(s).slice(0, 20));
        clean.savedAt = new Date().toISOString();
        const okw = writeCfgFile(clean);
        json(res, okw ? 200 : 500, {
          ok: okw, local: true, path: CFG_FILE,
          message: okw ? '已保存到本机' : '写入失败，检查 D 盘权限',
        });
      });
      return;
    }
  }

  // 行政区划
  if (url.pathname === '/api/districts') {
    const key = url.searchParams.get('key') || '';
    const parent = url.searchParams.get('parent') || '';
    if (!key) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, message: '缺少高德 Key' })); return; }
    getDistricts(key, parent)
      .then((list) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, list }));
      })
      .catch((e) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, message: e.message }));
      });
    return;
  }

  // 采集
  if (url.pathname === '/api/collect' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      });
      const send = (o) => { try { res.write(JSON.stringify(o) + '\n'); } catch {} };
      try {
        await runCollect(JSON.parse(body || '{}'), send);
      } catch (e) {
        send({ type: 'error', message: e.message });
      }
      res.end();
    });
    return;
  }

  // 静态
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  file = path.join(ROOT, decodeURIComponent(file));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

// 本地跑：只监听 127.0.0.1，别人碰不到
// 部署到云（Render 等）：平台会注入 PORT，此时监听 0.0.0.0 才能被公网访问
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  拓客雷达（安创数智）已启动');
  console.log(`  监听： ${HOST}:${PORT}`);
  console.log('  关闭此窗口即停止服务');
  console.log('');
});
