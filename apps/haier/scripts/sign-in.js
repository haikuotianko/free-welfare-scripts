'use strict';

/**
 * 海尔智家小程序静默登录 + 每日签到。
 *
 * 迁移自青龙脚本 haier.js：
 *   - POST /api-gw/oauthserver/applet/v1/jscode2session
 *     sign = sha256(path + JSON.stringify(body) + appId + appKey + timestamp)
 *     -> retCode=00000，data.tokenInfo.accountToken
 *   - POST /api-gw/oauthserver/applet/v1/userinfo/query（登录后校验，失败忽略）
 *   - GET  /api-gw/zjBaseServer/daily/getSignStatus -> data.signStatus/totalSignDay
 *   - POST /api-gw/zjBaseServer/daily/sign -> data.totalSignDay/haibeiCount
 *
 * 请求头保持原脚本：appId/appKey/timestamp/platForm/clientId/
 * accessToken=accountToken=ak=token。签到以 retCode=00000 为成功。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxe24b2f1f4e378891';
const PAGE_VERSION = '475';
const HA_APP_ID = 'MB-SHEZJAPPWXXCX-0000';
const HA_APP_KEY = '79ce99cc7f9804663939676031b8a427';
const API_HOST = 'https://zj.haier.net';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF';

const EP_LOGIN = '/api-gw/oauthserver/applet/v1/jscode2session';
const EP_USERINFO = '/api-gw/oauthserver/applet/v1/userinfo/query';
const EP_SIGN_STATUS = '/api-gw/zjBaseServer/daily/getSignStatus';
const EP_SIGN = '/api-gw/zjBaseServer/daily/sign';

const TOKEN_RET_CODES = ['21016', '21018', '00202'];
const TOKEN_MESSAGE_RE = /token|登录|未授权|失效|过期|未登录|鉴权/i;

/** 接口返回业务错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效，需要重新取 code 登录。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 微信号未注册海尔智家会员。 */
class NotRegisteredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'NotRegisteredError';
    this.details = details;
  }
}

function short(value, limit = 200) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

function randomString(length) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += chars[Math.floor(Math.random() * chars.length)];
  }
  return result;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isTokenError(data) {
  if (!data || typeof data !== 'object') return false;
  const retCode = String(data.retCode || '');
  if (TOKEN_RET_CODES.includes(retCode)) return true;
  if (String(data.errorCode || '') === '40001') return true;
  if (retCode === '00000') return false;
  return TOKEN_MESSAGE_RE.test(String(data.retInfo || data.message || data.msg || ''));
}

class HaierTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.clientId = String(Date.now()) + randomString(12);
  }

  sign256(apiPath, body, timestamp) {
    const bodyText = body ? JSON.stringify(body) : '';
    return this.a.ctx.crypto.sha256(
      apiPath + bodyText + HA_APP_ID + HA_APP_KEY + timestamp,
    );
  }

  headers(timestamp, options) {
    const withToken = !options || !options.delToken;
    const headers = {
      'Content-Type': 'application/json;charset=UTF-8',
      appId: HA_APP_ID,
      appKey: HA_APP_KEY,
      timestamp: String(timestamp),
      platForm: 'sc-mp-wx-zjapp',
      ENV: '',
      accessToken: withToken ? this.token : '',
      accountToken: withToken ? this.token : '',
      ak: withToken ? this.token : '',
      clientId: this.clientId,
      accept: '*/*',
      'user-agent': USER_AGENT,
      referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
    };
    return headers;
  }

  async request(apiPath, data, options) {
    const method = options && options.method ? String(options.method).toUpperCase() : 'POST';
    const body = data === undefined ? {} : data;
    const timestamp = Date.now();
    const headers = this.headers(timestamp, options);
    if (options && options.isSign256) {
      headers.sign = this.sign256(apiPath, body, timestamp);
    }

    let response;
    try {
      response = await this.a.request({
        method,
        url: API_HOST + apiPath,
        headers,
        query: method === 'GET' ? body : undefined,
        body: method === 'GET' ? undefined : body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status !== 200) {
      if (response.data && typeof response.data === 'object') return response.data;
      throw new ApiError(apiPath + ' HTTP ' + response.status + '：' + short(response.data));
    }
    return response.data || {};
  }

  async getCode() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    if (!code || typeof code !== 'string') throw new Error('YYB 未返回微信 code');
    return code;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.token) return false;
    this.token = String(cached.token);
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.getCode();
    const result = await this.request(EP_LOGIN, { code }, { isSign256: true, delToken: true });
    if (result.retCode !== '00000' && result.code !== 200 && !result.success) {
      throw new ApiError(
        '登录失败：' + (result.retInfo || result.message || '接口未返回成功'),
        result.retCode,
      );
    }

    const data = result.data && typeof result.data === 'object' ? result.data : {};
    const info = data.tokenInfo && typeof data.tokenInfo === 'object' ? data.tokenInfo : data;
    const token = String(info.accountToken || '');
    if (!token) {
      const openId = data.openId || info.openId || data.unionId || info.unionId || '';
      if (openId) {
        throw new NotRegisteredError('该微信号还未注册海尔智家会员，请先在小程序内登录/注册', {
          action: 'register',
          step: 'jscode2session',
        });
      }
      throw new ApiError('登录未返回 accountToken');
    }

    this.token = token;
    try {
      await this.request(EP_USERINFO, {});
    } catch (error) {
      this.a.ctx.log.warn('读取用户信息失败：' + (error.message || error));
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async ensureLogin() {
    if (this.token) return;
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 token');
      return;
    }
    await this.login();
  }

  async querySignStatus() {
    const result = await this.request(EP_SIGN_STATUS, {}, { method: 'GET' });
    if (isTokenError(result)) {
      throw new SessionExpiredError(result.retInfo || result.message || result.msg || '登录状态已失效');
    }
    if (result.retCode !== '00000' || !result.data) return null;
    const raw = result.data.signStatus;
    return {
      signed: raw === true || raw === 'true' || Number(raw) === 1,
      totalSignDay: numeric(result.data.totalSignDay),
    };
  }

  async sign(retry = true) {
    let status = null;
    try {
      status = await this.querySignStatus();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        if (!retry) throw error;
        this.a.ctx.log.info('登录态失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      this.a.ctx.log.warn('读取签到状态失败：' + (error.message || error));
    }

    if (status && status.signed) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到' + (status.totalSignDay !== null ? '，已连续 ' + status.totalSignDay + ' 天' : ''),
        signCount: status.totalSignDay,
      };
    }

    const result = await this.request(EP_SIGN, {});
    if (result.retCode === '00000') {
      const data = result.data && typeof result.data === 'object' ? result.data : {};
      const totalSignDay = numeric(data.totalSignDay);
      const haibei = numeric(data.haibeiCount);
      return {
        ok: true,
        alreadyDone: false,
        message:
          '签到成功' +
          (totalSignDay !== null ? '，已连续 ' + totalSignDay + ' 天' : '') +
          (haibei !== null ? '，获得 ' + haibei + ' 海贝' : ''),
        signCount: totalSignDay,
        gain: haibei,
      };
    }

    const message = result.retInfo || result.message || result.msg || short(result);
    if (/已签|签到过|重复|已完成/.test(String(message))) {
      return { ok: true, alreadyDone: true, message: '今日已签到（' + message + '）' };
    }
    if (retry && isTokenError(result)) {
      this.a.ctx.log.info('登录态失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      return this.sign(false);
    }
    return { ok: false, alreadyDone: false, message: '签到失败：' + message };
  }

  async run() {
    await this.ensureLogin();
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HaierTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof NotRegisteredError) {
        throw ctx.manualRequired(error.message, {
          details: error.details || { action: 'register' },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: {
        ...(typeof result.signCount === 'number' ? { signCount: result.signCount } : {}),
        ...(typeof result.gain === 'number' ? { earned: result.gain } : {}),
      },
      data: { signCount: result.signCount, gain: result.gain },
    };
  },
  HaierTask,
  __test: { isTokenError, numeric, short },
};
