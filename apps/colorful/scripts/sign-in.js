'use strict';

/**
 * colorful 七彩虹小程序签到。
 *
 * 迁移自青龙脚本 colorful.js（解包 wx49018277e65fc3e1）：
 *   - 固定头 AppId/Ticks/requestId/Sign：md5(AppId + Ticks + requestId + SECRET)
 *   - code 登录只换 OpenId；业务 Token 由手机号授权接口 DecryptPhoneNumber 下发
 *   - 签到状态 IsUserSign / 签到 UserSign / 用户信息 GetUserInfo
 *   - token 随响应头 access-token、x-access-token 轮换
 *   - 成功码 [0,52001,52002,50001,51001,51002,40100,40101] 且 Success !== false
 *
 * 青龙脚本使用 IsSignV2 / SignV2，但缓存包（v99）与线上实际是老接口；实测 V2 返回 404，
 * 因此以 IsUserSign / UserSign 为主，V2 仅在老接口 404 时回退。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx49018277e65fc3e1';
const PAGE_VERSION = '91';
const API_BASE = 'https://interface.skycolorful.com';
const APP_HEADER_ID = '815d8026-9a52-4445-a42c-a5443134232e';
const SIGN_SECRET = '2b5c01fb-7640-401a-8188-43a13190a626';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

const EP_ON_LOGIN = '/api/User/OnLogin';
const EP_PHONE_LOGIN = '/api/User/DecryptPhoneNumber';
const EP_USER_INFO = '/api/User/GetUserInfo';
// 缓存包（版本 99）实际使用 IsUserSign / UserSign；V2 是青龙脚本里的新路径，
// 实测线上 V2 返回 404，因此以缓存包接口为主，V2 仅作未来版本回退。
const EP_IS_SIGN = '/api/User/IsUserSign';
const EP_SIGN = '/api/User/UserSign';
const EP_IS_SIGN_V2 = '/api/User/IsSignV2';
const EP_SIGN_V2 = '/api/User/SignV2';

const SUCCESS_CODES = new Set([0, 52001, 52002, 50001, 51001, 51002, 40100, 40101]);

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function firstString(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return '';
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return String(headers[key] || '');
  }
  return '';
}

function isTokenMessage(message) {
  return /401|403|token|登录|授权|未登录|无效|过期|失效/i.test(String(message || ''));
}

/** 用于 HTTP 非 200 的错误体，避免把普通业务“无效”误判成登录失效。 */
function isAuthMessage(message) {
  return /JWT|token|登录|授权|未登录|请重新登录/i.test(String(message || ''));
}

function isAlreadySigned(message) {
  return /已签|已经签|签到过|重复|already/i.test(String(message || ''));
}

function isMissingEndpoint(error) {
  const code = Number(error && error.code);
  return (
    code === 404 ||
    /404|接口不存在|不存在|not found|未找到/i.test(String((error && error.message) || ''))
  );
}

function isSuccess(result) {
  return Boolean(result) && SUCCESS_CODES.has(Number(result.Code)) && result.Success !== false;
}

/** IsSign 可能是 Data.IsSign，也可能 Data 直接是布尔值。 */
function readIsSign(result) {
  const data = result && result.Data;
  if (typeof data === 'boolean') return data;
  if (typeof data === 'string') return data === 'true' || data === '1';
  if (data && typeof data === 'object') return Boolean(data.IsSign);
  return false;
}

function phoneCodeOf(auth) {
  if (!auth) return '';
  let source = auth;
  if (typeof auth.data === 'string') {
    try {
      const parsed = JSON.parse(auth.data);
      if (parsed && typeof parsed === 'object') source = { ...auth, ...parsed };
    } catch (error) {
      // 忽略，继续用顶层字段。
    }
  } else if (auth.data && typeof auth.data === 'object') {
    source = { ...auth, ...auth.data };
  }
  return firstString(
    source.code,
    source.authCode,
    source.phoneCode,
    source.result && source.result.code,
    source.result && source.result.authCode,
  );
}

class ColorfulTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.refreshToken = '';
    this.openId = '';
    this.userInfo = {};
  }

  signedHeaders() {
    const requestId = this.a.ctx.crypto.uuid();
    const ticks = Date.now();
    const sign = this.a.ctx.crypto.md5(
      APP_HEADER_ID + ticks + requestId + SIGN_SECRET,
    );
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      Accept: '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Content-Type': 'application/json',
      requestId,
      AppId: APP_HEADER_ID,
      Ticks: String(ticks),
      Sign: sign,
      source: 'Wx',
      UcSource: '30',
      'User-from': 'xcx',
      version: '2.0.0',
      xweb_xhr: '1',
    };
    headers.Authorization = this.token ? 'Bearer ' + this.token : '';
    headers['X-Authorization'] = this.refreshToken ? 'Bearer ' + this.refreshToken : '';
    return headers;
  }

  async request(apiPath, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = this.signedHeaders();
    if (options.auth === false) {
      delete headers.Authorization;
      delete headers['X-Authorization'];
    }

    let response;
    try {
      response = await this.a.request({
        method,
        baseURL: API_BASE,
        path: apiPath,
        headers,
        body: method === 'GET' ? undefined : options.body,
        timeoutMs: 15000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code);
    }

    // token 会随响应头轮换，先更新再判断业务结果。
    let rotated = false;
    const accessToken = headerValue(response.headers, 'access-token');
    const refreshToken = headerValue(response.headers, 'x-access-token');
    if (accessToken) {
      this.token = accessToken;
      rotated = true;
    }
    if (refreshToken) {
      this.refreshToken = refreshToken;
      rotated = true;
    }
    if (rotated) await this.saveCache();

    let result = response.data;
    if (typeof result === 'string') {
      const text = result;
      try {
        result = JSON.parse(text);
      } catch (error) {
        result = { Message: text };
      }
    }
    result = result && typeof result === 'object' ? result : {};

    const message = String(
      result.Message || result.message || result.msg || JSON.stringify(result).slice(0, 200),
    );
    if (response.status === 401 || response.status === 403) {
      throw new SessionExpiredError('HTTP ' + response.status + '：' + message);
    }
    if (response.status !== 200) {
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError('HTTP ' + response.status + '：' + message, response.status);
    }
    if (!isSuccess(result)) {
      if (isTokenMessage(message)) {
        throw new SessionExpiredError(message);
      }
      throw new ApiError((result.Code === undefined ? '' : result.Code + ' ') + message, result.Code);
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.refreshToken = String(cached.refreshToken || '');
      this.openId = String(cached.openId || '');
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        refreshToken: this.refreshToken,
        openId: this.openId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.refreshToken = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async loginByCode() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request(EP_ON_LOGIN, {
      method: 'POST',
      auth: false,
      body: { Code: code },
    });
    const data = result.Data && typeof result.Data === 'object' ? result.Data : {};
    this.openId = firstString(data.OpenId, data.openId);
    const token = firstString(data.Token, data.token, data.AccessToken, data.accessToken);
    if (token) {
      this.token = token;
      this.refreshToken = firstString(data.RefreshToken, data.refreshToken);
      await this.saveCache();
      this.a.ctx.log.info('CODE 登录成功');
    }
    if (!this.openId && !this.token) throw new ApiError('OnLogin 未返回 OpenId');
    return true;
  }

  async loginByPhone() {
    const ctx = this.a.ctx;
    let auth = null;
    try {
      auth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw ctx.manualRequired('获取手机号授权失败：' + (error.message || error), {
        details: { action: 'register' },
      });
    }
    const phoneCode = phoneCodeOf(auth);
    if (!phoneCode) {
      throw ctx.manualRequired(
        '七彩虹首次登录需要微信手机号授权（小程序的“手机号快捷登录”），未取到授权 code',
        { details: { action: 'register' } },
      );
    }

    let result;
    try {
      result = await this.request(EP_PHONE_LOGIN, {
        method: 'POST',
        auth: false,
        body: { OpenId: this.openId, Code: phoneCode },
      });
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      const message = String(error.message || error);
      if (/请求失败|timeout|network|ECONN|socket|系统异常|服务器|维护|HTTP 5\d\d/i.test(message)) {
        throw error;
      }
      throw ctx.manualRequired('七彩虹手机号授权登录失败：' + message, {
        details: { action: 'register' },
      });
    }

    const data = result.Data && typeof result.Data === 'object' ? result.Data : {};
    const token = firstString(data.Token, data.token, data.AccessToken, data.accessToken);
    if (!token) {
      throw ctx.manualRequired('七彩虹手机号授权登录未返回 Token，服务端可能拒绝了该授权', {
        details: { action: 'register' },
      });
    }
    this.token = token;
    this.refreshToken = firstString(
      data.RefreshToken,
      data.refreshToken,
      data.RefreshAccessToken,
      data.refreshAccessToken,
      this.refreshToken,
    );
    await this.saveCache();
    ctx.log.info('手机号授权登录成功');
  }

  async getUserInfo() {
    const result = await this.request(EP_USER_INFO);
    this.userInfo = result.Data && typeof result.Data === 'object' ? result.Data : {};
    await this.saveCache();
    this.a.ctx.log.info(
      '昵称：' +
        (firstString(this.userInfo.NickName, this.userInfo.Nickname) || '-') +
        '，积分：' +
        (this.userInfo.Point === undefined ? '未知' : this.userInfo.Point),
    );
    return this.userInfo;
  }

  async checkToken() {
    try {
      await this.getUserInfo();
      return true;
    } catch (error) {
      if (error instanceof SessionExpiredError || isTokenMessage(error.message)) return false;
      throw error;
    }
  }

  async prepareToken() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      if (!(await this.checkToken())) {
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) {
      await this.loginByCode();
      if (this.token && !(await this.checkToken())) {
        this.a.ctx.log.info('CODE 登录 token 不可用，尝试手机号授权');
        await this.clearCache();
      }
      if (!this.token) await this.loginByPhone();
    }
    if (!this.token) {
      throw this.a.ctx.manualRequired('七彩虹登录失败：没有可用 token', {
        details: { action: 'register' },
      });
    }
    return true;
  }

  async getSignInfo() {
    try {
      const result = await this.request(EP_IS_SIGN);
      return readIsSign(result);
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      if (isMissingEndpoint(error)) {
        try {
          const result = await this.request(EP_IS_SIGN_V2);
          return readIsSign(result);
        } catch (v2Error) {
          if (v2Error instanceof SessionExpiredError) throw v2Error;
          this.a.ctx.log.warn('查询签到状态失败：' + (v2Error.message || v2Error));
          return false;
        }
      }
      this.a.ctx.log.warn('查询签到状态失败：' + (error.message || error));
      return false;
    }
  }

  async signIn() {
    try {
      let result;
      try {
        result = await this.request(EP_SIGN, { method: 'POST' });
      } catch (error) {
        if (!isMissingEndpoint(error)) throw error;
        result = await this.request(EP_SIGN_V2, { method: 'POST' });
      }
      return { alreadyDone: false, message: '签到成功：' + (result.Message || '成功') };
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      if (isAlreadySigned(error.message)) {
        return { alreadyDone: true, message: '今日已签到' };
      }
      throw error;
    }
  }

  async execute() {
    const user = await this.getUserInfo();
    const signed = await this.getSignInfo();
    const signResult = signed
      ? { alreadyDone: true, message: '今日已签到' }
      : await this.signIn();
    const latest = await this.getUserInfo();
    return {
      alreadyDone: signResult.alreadyDone,
      message: signResult.message,
      points: numeric(latest.Point),
      nickname: firstString(latest.NickName, latest.Nickname),
      openId: firstString(this.openId, user.OpenId),
    };
  }

  async run() {
    await this.prepareToken();
    try {
      return await this.execute();
    } catch (error) {
      if (error && (error.manual || error.code === 'manual_required')) throw error;
      if (!(error instanceof SessionExpiredError) && !isTokenMessage(error.message)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.loginByCode();
      if (this.token && !(await this.checkToken())) {
        this.a.ctx.log.info('CODE 登录 token 不可用，尝试手机号授权');
        await this.clearCache();
      }
      if (!this.token) await this.loginByPhone();
      if (!this.token) {
        throw this.a.ctx.manualRequired('七彩虹登录失败：没有可用 token', {
          details: { action: 'register' },
        });
      }
      return await this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new ColorfulTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.points === 'number' ? result.points : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '七彩虹小程序每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: {
        balance,
        nickname: result.nickname || undefined,
      },
    };
  },
  ColorfulTask,
  SessionExpiredError,
  ApiError,
  __test: {
    isSuccess,
    isTokenMessage,
    isAuthMessage,
    isAlreadySigned,
    isMissingEndpoint,
    phoneCodeOf,
    headerValue,
    readIsSign,
  },
};
