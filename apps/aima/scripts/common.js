'use strict';

/**
 * 爱玛会员俱乐部公共登录/请求。
 *
 * 来自解包 `analysis/packages/aima/unpacked/http/index.js` 与 `api/*`：
 *   - 登录: POST user/members:login { code }
 *   - 响应头 set-access-token 保存为 Access-Token
 *   - 请求头带 App-Id/Time-Stamp/TraceLog-Id/Sign
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx2dcfb409fd5ddfb4';
const BASE_URL = 'https://scrm.aimatech.com';
const API_PREFIX = '/aima/wxclient';
const APP_ID = 'scrm';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 15; 23013RK75C Build/AQ3A.250226.002; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/142.0.7444.173 ' +
  'Mobile Safari/537.36 XWEB/1420229 MMWEBSDK/20251101 MMWEBID/6369 ' +
  'MicroMessenger/8.0.67.3000(0x28004333) WeChat/arm64 Weixin NetType/WIFI ' +
  'Language/zh_CN ABI/arm64 MiniProgramEnv/android';

function createAima(ctx) {
  const adapter = createLegacyAdapter(ctx);
  const state = { token: '' };

  function buildSign(token, timestamp, traceLogId) {
    const text =
      'App-Id' +
      APP_ID +
      'Time-Stamp' +
      timestamp +
      'TraceLog-Id' +
      traceLogId +
      'Access-Token' +
      (token ? token.substring(50, 80) : '') +
      'AimaScrm321_^';
    return ctx.crypto.md5(text).toLowerCase();
  }

  function buildHeaders(token) {
    const timestamp = Date.now().toString();
    const traceLogId = ctx.crypto.uuid();
    return {
      'App-Id': APP_ID,
      'Time-Stamp': timestamp,
      'TraceLog-Id': traceLogId,
      'Access-Token': token || '',
      Sign: buildSign(token, timestamp, traceLogId),
      'content-type': 'application/json',
      charset: 'utf-8',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/228/page-frame.html',
      'User-Agent': USER_AGENT,
    };
  }

  async function request(path, options) {
    const settings = options || {};
    const method = String(settings.method || 'GET').toUpperCase();
    const response = await adapter.request({
      method,
      baseURL: BASE_URL,
      path: API_PREFIX + '/' + String(path).replace(/^\/+/, ''),
      headers: buildHeaders(state.token),
      query: settings.query,
      body: method === 'GET' ? undefined : settings.body || {},
      timeoutMs: settings.timeoutMs || 20000,
    });

    const headerToken = String(
      response.headers['set-access-token'] || response.headers['Set-Access-Token'] || '',
    );
    if (headerToken) state.token = headerToken;

    let data = response.data;
    if (data === undefined) {
      if (String(response.text || '').trim()) {
        throw new Error('接口返回非 JSON（HTTP ' + response.status + '）');
      }
      data = {};
    }
    return { status: response.status, data: data || {} };
  }

  async function saveToken() {
    if (!state.token) return;
    await adapter.cacheSet(
      'auth',
      { token: state.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async function login() {
    const code = await adapter.getCode({ appId: MINI_APP_ID });
    const response = await request('user/members:login', {
      method: 'POST',
      body: { code },
    });
    const payload = response.data || {};
    if (response.status !== 200 || payload.code !== 200 || !state.token) {
      throw new Error('登录失败：HTTP ' + response.status + ' ' + JSON.stringify(payload));
    }
    await saveToken();
    ctx.log.info('登录成功');
  }

  async function validate() {
    const response = await request('member/IndexInfo');
    return response.status === 200 && response.data.code === 200;
  }

  async function ensureToken() {
    const cached = await adapter.cacheGet('auth', {});
    if (cached && cached.token) {
      state.token = String(cached.token);
      ctx.log.info('使用缓存 token');
      if (await validate()) return state.token;
      ctx.log.info('缓存 token 失效，重新登录');
      state.token = '';
    }
    await login();
    return state.token;
  }

  return { adapter, request, ensureToken, state };
}

module.exports = { createAima, MINI_APP_ID, BASE_URL };
