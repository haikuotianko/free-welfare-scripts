'use strict';

/**
 * RIO 微醺俱乐部小程序每日签到。
 *
 * 迁移自青龙脚本 rio.js：
 *   - POST /api/miniprogram/auth            body { code, redirect_path }
 *   - POST /api/miniprogram/user-sign-click  header Authorization: Bearer <api_token>
 *
 * 登录成功码 code=200，data.api_token 为业务 token；未注册会员返回 code!=200（如 5001）。
 * 原脚本的 wx_server 取码与本地 token 文件已替换为 ctx.yyb.getCode / ctx.cache。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx225b10f204323da5';
const API_BASE = 'https://club.rioalc.com/api/miniprogram';
const REDIRECT = '/pages/welcome/loading-page?nocheck=&type_lk=3&path=%2Fpages%2Findex%2Findex';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 ' +
  'Chrome/134.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效，需要重新取 code。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 该微信号尚未注册 RIO 会员。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || {};
  }
}

function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

const isOk = (result) => Number(result && result.code) === 200;
const messageOf = (result) =>
  String((result && (result.message || result.msg)) || short(result));

const isAlreadyDone = (message) =>
  /已签|已经签|签到过|重复|已完成|already/i.test(String(message || ''));

const isAuthError = (result) =>
  Number(result && result.code) === 401 ||
  /登录|token|未授权|失效|过期/i.test(messageOf(result));

class RioTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.points = null;
    this.nickName = '';
  }

  headers(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/0/page-frame.html',
      ...extra,
    };
    if (this.token) headers.Authorization = 'Bearer ' + this.token;
    return headers;
  }

  async request(apiPath, body) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_BASE + apiPath,
        headers: this.headers(),
        body: body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status !== 200) {
      const data = response.data;
      if (data && typeof data === 'object') return data;
      throw new ApiError(
        apiPath + ' HTTP ' + response.status + '：' + short(data),
        undefined,
        response.status,
      );
    }
    return response.data || {};
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.token) return false;
    this.token = String(cached.token);
    this.points = numeric(cached.points);
    this.nickName = String(cached.nickName || '');
    return true;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        points: this.points,
        nickName: this.nickName,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.points = null;
    this.nickName = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request('/auth', { code, redirect_path: REDIRECT });
    const data = result.data || {};
    this.token = String(data.api_token || '');

    if (!isOk(result) || !this.token) {
      // 原脚本把 code!=200 / 无 api_token 都视为未注册会员
      throw new RegisterRequiredError('RIO 登录未返回 api_token：' + messageOf(result), {
        step: 'login',
        code: result.code,
      });
    }

    this.points = numeric(data.points);
    this.nickName = String(data.nick_name || data.nickname || '');
    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功' +
        (this.nickName ? '：' + this.nickName : '') +
        (this.points === null ? '' : '，积分 ' + this.points),
    );
  }

  async sign(retry = true) {
    const result = await this.request('/user-sign-click', {});
    if (isOk(result)) {
      return {
        ok: true,
        alreadyDone: false,
        message: result.message ? '签到成功：' + result.message : '签到成功',
      };
    }

    const message = messageOf(result);
    if (isAlreadyDone(message)) {
      return { ok: true, alreadyDone: true, message: '今日已签到' + (message ? '（' + message + '）' : '') };
    }

    if (isAuthError(result)) {
      if (retry) {
        this.a.ctx.log.info('会话失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      throw new SessionExpiredError(message || '登录态失效');
    }

    return { ok: false, alreadyDone: false, message: '签到失败：' + message };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) this.a.ctx.log.info('使用缓存 token');
    if (!this.token) await this.login();

    const result = await this.sign();
    return {
      ...result,
      balance: this.points,
      nickName: this.nickName,
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new RioTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired('RIO 微醺俱乐部需要先在小程序注册会员：' + error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('RIO 登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: 'RIO 微醺俱乐部每日签到/会员积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: { balance, nickName: result.nickName || null },
    };
  },
  RioTask,
  __test: { isAlreadyDone, isAuthError, isOk, messageOf, numeric },
};
