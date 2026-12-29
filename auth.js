'use strict';
/* 访问口令模块：只做一件事——确认来访者是不是拿到密码的自己人 */
const crypto = require('crypto');

const PASSWORD = process.env.ACCESS_PASSWORD || 'acsz.me';
const COOKIE = 'mlc_auth';

// 用密码推导出一个不可逆的令牌，写进 HttpOnly Cookie；
// 浏览器拿不到明文密码，令牌也不能反推出密码
const TOKEN = crypto.createHash('sha256').update(PASSWORD + '|map-lead-collector|v1').digest('hex');

function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function isAuthed(req) {
  return cookies(req)[COOKIE] === TOKEN;
}

// 仅供服务端内部比对（?k= 免密入口已关闭，只在登录接口里用 PASSWORD 比对）
function matches(p) {
  return String(p || '') === PASSWORD;
}

// 简单的暴力破解防护：同一 IP 10 分钟内错 8 次就锁 10 分钟
const fails = new Map();
function blocked(ip) {
  const r = fails.get(ip);
  if (!r) return 0;
  if (Date.now() > r.until) { fails.delete(ip); return 0; }
  return r.n >= 8 ? Math.ceil((r.until - Date.now()) / 1000) : 0;
}
function recordFail(ip) {
  const r = fails.get(ip) || { n: 0, until: Date.now() + 10 * 60 * 1000 };
  r.n += 1;
  fails.set(ip, r);
}
function clearFail(ip) { fails.delete(ip); }

function cookieHeader(req, days) {
  const https = String(req.headers['x-forwarded-proto'] || '').includes('https');
  return `${COOKIE}=${TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${days * 86400}${https ? '; Secure' : ''}`;
}

function clearCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Max-Age=0`;
}

module.exports = { PASSWORD, COOKIE, TOKEN, isAuthed, matches, blocked, recordFail, clearFail, cookieHeader, clearCookie };
