'use strict';

/**
 * 白马智选小程序每日签到。
 *
 * 迁移自青龙脚本 baimazhixuan.js：
 *   - login.html / sign.html 都是 form 表单
 *   - token 放在 body；签到额外带 act: do_sign
 *   - 成功判定兼容 status=1/200/true 和 code=0/200
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx51f8cb2a7578f42f';
const BASE = 'https://min.51afa.com/module/integralApi';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Version/4.0 Chrome/134.0.6998.136 Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

class ApiError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ApiError';
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function isOk(result) {
  return (
    Number(result && result.status) === 1 ||
    Number(result && result.status) === 200 ||
    (result && result.status === true) ||
    Number(result && result.code) === 0 ||
    Number(result && result.code) === 200
  );
}

function messageOf(result) {
  return String((result && (result.msg || result.message)) || JSON.stringify(result).slice(0, 200));
}

function isAlreadyDone(message) {
  return /已签|已经签|签到过|重复|已完成|already/i.test(String(message || ''));
}

function isAuthError(message) {
  return /登录|token|未授权|未登录|失效|过期|重新|401/i.test(String(message || ''));
}

function isNotRegistered(message) {
  return /未注册|未绑定|请先注册|请先绑定|not regist/i.test(String(message || ''));
}

function form(data) {
  return Object.entries(data)
    .map(([key, value]) => key + '=' + encodeURIComponent(value == null ? '' : value))
    .join('&');
}

class BaimaTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  headers(extra = {}) {
    return {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/0/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      xweb_xhr: '1',
      ...extra,
    };
  }

  async request(path, body, extraHeaders = {}) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE + path,
        headers: this.headers(extraHeaders),
        rawBody: form(body || {}),
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }
    const result = response.data || {};
    if (response.status < 200 || response.status >= 300) {
      if (result && typeof result === 'object') return result;
      throw new ApiError(path + ' HTTP ' + response.status);
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      return true;
    }
    return false;
  }

  async saveCache() {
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
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request('/login.html', { code, company_id: 1, _cache_: 1 });
    if (!isOk(result)) throw new ApiError('登录失败：' + messageOf(result));
    const data = result.data || {};
    this.token = String(data.token || data.accessToken || (data.userInfo && data.userInfo.token) || '');
    if (!this.token) throw new ApiError('登录未返回 token');
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async sign() {
    const result = await this.request(
      '/sign.html',
      { token: this.token, timestamp: Date.now(), company_id: 1 },
      { act: 'do_sign' },
    );
    if (isOk(result)) return { alreadyDone: false, message: '签到成功' };
    const message = messageOf(result);
    if (isAlreadyDone(message)) return { alreadyDone: true, message: '今日已签到' };
    if (isNotRegistered(message)) throw new Error(message);
    if (isAuthError(message)) throw new SessionExpiredError(message);
    throw new ApiError('签到失败：' + message);
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) this.a.ctx.log.info('使用缓存 token');
    if (!this.token) await this.login();

    try {
      return await this.sign();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.sign();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new BaimaTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      if (isNotRegistered(error.message)) {
        throw ctx.manualRequired(error.message + '，请先在白马智选小程序注册会员', {
          details: { action: 'register' },
        });
      }
      throw error;
    }
    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
    };
  },
  BaimaTask,
  SessionExpiredError,
  ApiError,
  __test: { isOk, isAlreadyDone, form },
};
