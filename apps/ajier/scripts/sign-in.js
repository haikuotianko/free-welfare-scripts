'use strict';

/**
 * 安吉尔会员每月签到。
 *
 * 迁移自青龙脚本 ajier.js：
 *   - code 登录换 token + buyerUserId
 *   - signTable 传当月起止和 userId
 *   - 业务成功码 code=200
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxc4a1f99a6c90c1a4';
const BASE = 'https://userone.angelgroup.com.cn';
const EP_LOGIN = '/api/member/app/wxLogin';
const EP_SIGN = '/api/member/marketSign/signTable';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; wv) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Version/4.0 Chrome/134.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.76.3141(0x28004C3C) MiniProgramEnv/android';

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

function isOk(result) {
  return Number(result && result.code) === 200 || Boolean(result && result.success === true);
}

function messageOf(result) {
  return String((result && (result.message || result.msg)) || JSON.stringify(result).slice(0, 200));
}

function isAlreadyDone(message) {
  return /已签|已经签|签到过|重复|已完成|already/i.test(String(message || ''));
}

function isAuthError(result) {
  const message = messageOf(result);
  return /登录|token|未授权|失效|过期|401|未登录/i.test(message) || Number(result && result.code) === 401;
}

function pad(value) {
  return value < 10 ? '0' + value : String(value);
}

function monthRange() {
  const date = new Date();
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const last = new Date(year, month, 0).getDate();
  return {
    start: year + '-' + pad(month) + '-01 00:00:00',
    end: year + '-' + pad(month) + '-' + pad(last) + ' 23:59:59',
    month,
  };
}

class AjierTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.userId = '';
  }

  headers(withAuth = false) {
    const headers = {
      behavior: '{}',
      merchantId: '10000',
      'content-type': 'application/json',
      charset: 'utf-8',
      Accept: '*/*',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/76/page-frame.html',
    };
    if (withAuth && this.token) headers.Authorization = 'Bearer ' + this.token;
    return headers;
  }

  async request(path, body, withAuth = false) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE + path,
        headers: this.headers(withAuth),
        body: body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }
    const result = response.data || {};
    if (response.status !== 200) {
      if (result && typeof result === 'object') return result;
      throw new ApiError(path + ' HTTP ' + response.status, response.status);
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token && cached.userId) {
      this.token = String(cached.token);
      this.userId = String(cached.userId);
      return true;
    }
    return false;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      { token: this.token, userId: this.userId, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.userId = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request(EP_LOGIN, { sourceType: 1, code });
    if (!isOk(result)) throw new ApiError('登录失败：' + messageOf(result), result.code);
    const data = result.data || {};
    this.token = String(data.token || '');
    this.userId = String(data.buyerUserId || data.userId || '');
    if (!this.token) throw new ApiError('登录未返回 token');
    await this.saveCache();
    this.a.ctx.log.info('登录成功' + (this.userId ? '' : '（该微信号未注册会员）'));
  }

  async sign() {
    const range = monthRange();
    const result = await this.request(
      EP_SIGN,
      {
        checkInDateStart: range.start,
        checkInDateEnd: range.end,
        month: range.month,
        userId: this.userId,
      },
      true,
    );
    if (isOk(result)) {
      return { alreadyDone: false, message: '签到成功' + (result.message ? '：' + result.message : '') };
    }
    const message = messageOf(result);
    if (isAlreadyDone(message)) return { alreadyDone: true, message: '今日已签到' };
    if (isAuthError(result)) throw new SessionExpiredError(message);
    throw new ApiError('签到失败：' + message, result.code);
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) this.a.ctx.log.info('使用缓存 token');

    if (!this.token) await this.login();
    if (!this.userId) {
      throw new Error('该微信号还没有在安吉尔注册会员，请先在小程序完成注册');
    }

    try {
      return await this.sign();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      if (!this.userId) throw new Error('该微信号还没有在安吉尔注册会员');
      return this.sign();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new AjierTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      if (/注册会员/.test(error.message)) {
        throw ctx.manualRequired(error.message);
      }
      throw error;
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
    };
  },
  AjierTask,
  SessionExpiredError,
  ApiError,
  __test: { isOk, isAlreadyDone, monthRange },
};
