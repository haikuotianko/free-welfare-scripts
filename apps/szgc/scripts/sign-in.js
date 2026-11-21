'use strict';

/**
 * 深圳春茧未来荟（深圳体育湾春茧）小程序签到。
 *
 * 迁移自青龙脚本 szgc.js：
 *   - ABP / ASP.NET Boilerplate，Cookie 会话鉴权（不返回 token）
 *   - POST MiniProgramLoginAsync 用微信 code 登录，服务端下发鉴权 Cookie
 *   - GET SignIn/Index 拿 XSRF-TOKEN Cookie，回填 X-XSRF-TOKEN
 *   - POST SignInAsync 签到，success===true 为成功
 *   - 无签名 / 无加密
 *
 * 注意：青龙脚本为该校验服务器使用自定义 https.Agent
 * （SSL_OP_LEGACY_SERVER_CONNECT + SECLEVEL=1）。平台 HTTP 客户端不支持
 * 自定义 TLS Agent，当前 Node fetch 会报
 * "unsafe legacy renegotiation disabled"，因此脚本保持停用。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx6b10d95e92283e1c';
const HOST = 'program.springcocoon.com';
const BASE = 'https://' + HOST;
const TENANCY_NAME = 'szbay';
const CACHE_TTL_SECONDS = 7 * 86400;

const SIGN_ID = '6c3a00f6-b9f0-44a3-b8a0-d5d709de627d';
const SIGN_WEBAPI_UNIQUE_ID = '404e4880-25da-255b-f6e3-cded50d2cb52';

const EP_LOGIN = '/szbay/Weixin/Home/MiniProgramLoginAsync';
const EP_XSRF = '/szbay/AppInteract/SignIn/Index';
const EP_SIGN = '/szbay/api/services/app/SignInRecord/SignInAsync';

const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 Mobile Safari/537.36 XWEB/1340129 ' +
  'MMWEBSDK/20240301 MMWEBID/9871 MicroMessenger/8.0.48.2580(0x28003036) WeChat/arm64 ' +
  'Weixin NetType/WIFI Language/zh_CN ABI/arm64 MiniProgramEnv/android';

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** 微信已授权但未绑定会员。 */
class UnregisteredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnregisteredError';
  }
}

function short(value, limit = 240) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return headers[key];
  }
  return '';
}

/** 服务端可能把多条 Set-Cookie 合并成一个头；逐条解析。 */
function splitSetCookie(raw) {
  const values = Array.isArray(raw) ? raw : [String(raw || '')];
  return values
    .flatMap((value) => String(value).split(/,(?=\s*[^;,]+=)/))
    .map((part) => part.trim())
    .filter(Boolean);
}

function isAlreadyDone(message) {
  return /已签|已经签|签到过|重复|已完成|签过|today|already/i.test(String(message || ''));
}

function isAuthError(status, body) {
  if (status === 401 || status === 403) return true;
  if (body && body.unAuthorizedRequest === true) return true;
  const message = (body && body.error && body.error.message) || (body && body.message) || '';
  return /未登录|登录已过期|重新登录|未授权|无权|尚未登录|会话|身份|token/i.test(
    String(message),
  );
}

function isUnregisteredMessage(message) {
  return /未注册|未绑定|完善|注册会员|绑定手机|激活/.test(String(message || ''));
}

/** 极简 CookieJar（单 host），复刻青龙脚本的 requests.Session 行为。 */
class CookieJar {
  constructor() {
    this.jar = {};
  }

  setFromResponse(headers) {
    for (const line of splitSetCookie(headerValue(headers, 'set-cookie'))) {
      const first = line.split(';')[0];
      const index = first.indexOf('=');
      if (index <= 0) continue;
      const name = first.slice(0, index).trim();
      const value = first.slice(index + 1).trim();
      if (!value || /^deleted$/i.test(value)) {
        delete this.jar[name];
      } else {
        this.jar[name] = value;
      }
    }
  }

  header() {
    return Object.entries(this.jar)
      .map(([key, value]) => key + '=' + value)
      .join('; ');
  }

  get(name) {
    return this.jar[name];
  }

  load(source) {
    if (source && typeof source === 'object') this.jar = { ...source };
  }

  dump() {
    return { ...this.jar };
  }

  size() {
    return Object.keys(this.jar).length;
  }
}

class SzgcTask {
  constructor(adapter) {
    this.a = adapter;
    this.jar = new CookieJar();
    this.xsrf = '';
  }

  log(text) {
    this.a.ctx.log.info(text);
  }

  warn(text) {
    this.a.ctx.log.warn(text);
  }

  /**
   * 底层请求：manual redirect + 逐跳累积 Cookie（复刻 requests.Session）。
   * 平台 ctx.http 不支持自定义 TLS Agent，这里保留青龙的重定向行为，
   * TLS 握手问题由运行时/服务器解决。
   */
  async raw(method, apiPath, { data, extraHeaders } = {}, depth = 0) {
    const headers = {
      Host: HOST,
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...(this.jar.size() ? { Cookie: this.jar.header() } : {}),
      ...(this.xsrf ? { 'X-XSRF-TOKEN': this.xsrf } : {}),
      ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(extraHeaders || {}),
    };

    let response;
    try {
      response = await this.a.ctx.http.request({
        method,
        url: BASE + apiPath,
        headers,
        json: data,
        timeoutMs: 20000,
        followRedirects: false,
        responseType: 'json',
      });
    } catch (error) {
      const message = String((error && error.message) || error);
      if (/unsafe legacy renegotiation|SSL routines|fetch failed/i.test(message)) {
        throw new ApiError(
          'TLS 握手失败（目标服务器要求旧版重协商，平台 fetch 不支持自定义 https.Agent）：' +
            short(message, 300),
        );
      }
      throw new ApiError('请求失败：' + short(message, 300));
    }

    this.jar.setFromResponse(response.headers);

    const status = Number(response.status);
    const location = headerValue(response.headers, 'location');
    if ([301, 302, 303, 307, 308].includes(status) && location && depth < 5) {
      let nextPath = location;
      try {
        const url = new URL(location, BASE);
        nextPath = url.pathname + (url.search || '');
      } catch (error) {
        nextPath = location;
      }
      const nextMethod = [307, 308].includes(status) ? method : 'GET';
      const nextData = nextMethod === 'GET' ? undefined : data;
      return this.raw(nextMethod, nextPath, { data: nextData, extraHeaders }, depth + 1);
    }

    return response;
  }

  parseBody(response) {
    let body = response && response.data;
    if (body && typeof body === 'object') return body;
    const text = typeof body === 'string' ? body : response && response.text;
    if (!text) return body || {};
    try {
      return JSON.parse(text);
    } catch (error) {
      return text;
    }
  }

  async getCode() {
    const code = String((await this.a.getCode({ appId: MINI_APP_ID })) || '').trim();
    if (!code) throw new ApiError('YYB 未返回 code');
    return code;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      { cookies: this.jar.dump(), updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    await this.a.cacheDelete('auth');
  }

  async login() {
    this.jar = new CookieJar();
    this.xsrf = '';
    const code = await this.getCode();
    const response = await this.raw('POST', EP_LOGIN, {
      data: { Code: code, TenancyName: TENANCY_NAME, AppId: MINI_APP_ID },
    });
    const body = this.parseBody(response) || {};

    if (body.success === true) {
      // bindEmpID 为空 = 微信已登录但未绑定/注册会员，签到会「请先登录」。
      const result = body.result || {};
      const bindEmpID =
        result.bindEmpID || result.bindEmpId || result.BindEmpID || null;
      if (!bindEmpID) {
        throw new UnregisteredError(
          '微信已授权但未绑定会员(bindEmpID为空)，登录页会跳转注册',
        );
      }
      this.log('登录成功');
      await this.saveCache();
      return;
    }

    const message =
      (body.error && body.error.message) || body.message || short(body);
    if (isUnregisteredMessage(message)) throw new UnregisteredError(message);
    throw new ApiError('登录失败(HTTP ' + response.status + '): ' + message, response.status);
  }

  async prepareXsrf() {
    const response = await this.raw('GET', EP_XSRF, {});
    const token = this.jar.get('XSRF-TOKEN');
    if (token) {
      this.xsrf = token;
      await this.saveCache();
      return true;
    }
    this.warn('⚠️ 未获取到 XSRF-TOKEN（HTTP ' + response.status + '），继续尝试签到');
    return false;
  }

  async sign(retry = true) {
    const response = await this.raw('POST', EP_SIGN, {
      data: { id: SIGN_ID, webApiUniqueID: SIGN_WEBAPI_UNIQUE_ID },
    });
    const body = this.parseBody(response) || {};

    if (body.success === true) {
      const rule = (((body.result || {}).listSignInRuleData) || [])[0] || {};
      const point = rule.point;
      const points = Number.isFinite(Number(point)) && point !== undefined && point !== null
        ? Number(point)
        : null;
      const message =
        '签到成功' + (point === undefined || point === null ? '' : '，获得 ' + point + ' 积分');
      this.log('✅ ' + message);
      return { ok: true, alreadyDone: false, status: 'signed', points, message };
    }

    const message =
      (body.error && body.error.message) || body.message || short(body);
    if (isAlreadyDone(message)) {
      this.log('✅ 今日已签到（' + message + '）');
      return {
        ok: true,
        alreadyDone: true,
        status: 'already',
        points: null,
        message: '今日已签到（' + message + '）',
      };
    }

    if (retry && isAuthError(response.status, body)) {
      this.log('会话失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      await this.prepareXsrf();
      return this.sign(false);
    }
    if (retry) {
      // 缓存会话/XSRF 异常时，给一次全新登录机会（与青龙脚本一致）。
      this.log('首次签到返回：' + message + '，尝试全新登录后重试');
      await this.login();
      await this.prepareXsrf();
      return this.sign(false);
    }

    this.warn('❌ 签到失败(HTTP ' + response.status + '): ' + message);
    return {
      ok: false,
      alreadyDone: false,
      status: 'failed',
      points: null,
      message: '签到失败(HTTP ' + response.status + '): ' + message,
    };
  }

  async ensureSession() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.cookies && Object.keys(cached.cookies).length) {
      this.jar.load(cached.cookies);
      this.log('使用缓存会话');
      return;
    }
    await this.login();
  }

  async run() {
    await this.ensureSession();
    await this.prepareXsrf();
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new SzgcTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof UnregisteredError) {
        throw ctx.manualRequired(
          '该微信号还未在【深圳春茧未来荟】注册/完善会员：' + (error.message || ''),
          { details: { action: 'register' } },
        );
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        typeof result.points === 'number' ? { earned: result.points } : undefined,
      data:
        typeof result.points === 'number' ? { pointsGained: result.points } : undefined,
      details: result.ok ? undefined : { status: result.status },
    };
  },
  SzgcTask,
  __test: {
    CookieJar,
    splitSetCookie,
    isAlreadyDone,
    isAuthError,
    isUnregisteredMessage,
  },
};
