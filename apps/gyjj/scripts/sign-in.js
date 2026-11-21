'use strict';

/**
 * 国乐酱酒（国乐荟）小程序签到。
 *
 * 迁移自青龙脚本 gyjj.js：
 *   - POST /user/wxLogin 用 code 换 authorization，请求头 Authorization: Mer<token>
 *   - GET /sign/daily/sign 读取签到状态（signStatus、spanSumDays）
 *   - GET /user/sign 执行每日签到（解包确认的签到接口；青龙脚本误用了 /sign/daily/sign）
 *   - GET /user/info 读取会员积分 score
 *   - 注册由 wxLogin 自动完成；/user/decodePhone 只用于可选手机号绑定，签到不需要
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxeff120e4d11594c0';
const API_BASE = 'https://member.guoyuejiu.com/api';
const PAGE_VERSION = '87';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_15 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.70(0x1800462d) NetType/WIFI Language/zh_CN';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效，需要重新 CODE 登录。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 判断是否为 token 失效（沿用青龙脚本规则）。 */
function isTokenError(message) {
  return /1011|401|403|token|登录|授权|失效|过期/i.test(String(message || ''));
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

class GyjjTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.sessionKey = '';
    this.userId = '';
    this.userInfo = {};
    this.signStatus = 0;
    this.spanSumDays = 0;
  }

  headers(extra = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      ...extra,
    };
    if (this.token) headers.Authorization = 'Mer' + this.token;
    return headers;
  }

  async request(pathname, { method = 'GET', query, data, auth = true } = {}) {
    const upper = String(method).toUpperCase();
    const headers = this.headers();
    if (!auth) delete headers.Authorization;
    let response;
    try {
      response = await this.a.request({
        method: upper,
        url: API_BASE + pathname,
        headers,
        query: upper === 'GET' ? query : undefined,
        body: upper === 'GET' ? undefined : data,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
    }
    if (Number(result.code) !== 0) {
      const message = String(result.message || result.msg || JSON.stringify(result).slice(0, 200));
      const error = new ApiError(message, result.code, response.status);
      if (Number(result.code) === 1011 || isTokenError(message)) {
        throw new SessionExpiredError(message);
      }
      throw error;
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token).replace(/^Mer/i, '');
      this.sessionKey = String(cached.sessionKey || '');
      this.userId = String(cached.userId || '');
      this.userInfo = cached.userInfo && typeof cached.userInfo === 'object' ? cached.userInfo : {};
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
        sessionKey: this.sessionKey,
        userId: this.userId,
        userInfo: this.userInfo,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.sessionKey = '';
    this.userId = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request('/user/wxLogin', {
      method: 'POST',
      auth: false,
      data: {
        avatarUrl: '',
        city: '',
        country: '',
        gender: 0,
        nickName: '微信用户',
        province: '',
        code,
        source: 2,
      },
    });
    const data = result.data || {};
    if (!data.authorization) {
      throw new ApiError('登录响应未返回 authorization：' + JSON.stringify(result).slice(0, 200));
    }
    this.token = String(data.authorization).replace(/^Mer/i, '');
    this.sessionKey = String(data.sessionKey || '');
    this.userId = String(data.userId || '');
    await this.saveCache();
    this.a.ctx.log.info('CODE 登录成功');
  }

  async getUserInfo(log = true) {
    const result = await this.request('/user/info');
    this.userInfo = result.data && typeof result.data === 'object' ? result.data : {};
    this.userId = String(this.userInfo.userId || this.userId || '');
    await this.saveCache();
    if (log) {
      this.a.ctx.log.info(
        '用户：' +
          (this.userInfo.nickName || this.userInfo.nickname || this.userId || '-') +
          '，积分：' +
          (this.userInfo.score === undefined ? '未知' : this.userInfo.score),
      );
    }
    return this.userInfo;
  }

  async getSignStatus() {
    const result = await this.request('/sign/daily/sign');
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    this.signStatus = numeric(data.signStatus) ?? 0;
    this.spanSumDays = numeric(data.spanSumDays) ?? 0;
    this.a.ctx.log.info(
      '签到状态：' +
        (this.signStatus > 1 ? '今日已签' : '今日未签') +
        '，累计' +
        this.spanSumDays +
        '天',
    );
    return { isSigned: this.signStatus > 1, spanSumDays: this.spanSumDays };
  }

  async sign() {
    if (this.signStatus > 1) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }
    try {
      const result = await this.request('/user/sign');
      const data = result.data && typeof result.data === 'object' ? result.data : {};
      const days = numeric(data.spanSumDays) ?? this.spanSumDays;
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (days > 0 ? '，累计签到 ' + days + ' 天' : ''),
        data: { spanSumDays: days },
      };
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      const message = String(error.message || error);
      if (/已签|重复|今日/.test(message)) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      this.a.ctx.log.warn('签到失败：' + message);
      return { ok: false, message: '签到失败：' + message };
    }
  }

  /** 确保 token 可用；缓存失效会自动重新登录。 */
  async ensureLogin() {
    if (this.token) return;
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.getUserInfo(false);
        return;
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新 CODE 登录');
        await this.clearCache();
      }
    }
    await this.login();
  }

  async relogin() {
    await this.clearCache();
    await this.login();
  }

  async execute() {
    const before = await this.getUserInfo();
    await this.getSignStatus();
    const result = await this.sign();
    const after = await this.getUserInfo(false);
    return {
      ...result,
      points: numeric(after.score) ?? numeric(before.score),
      user: after,
    };
  }

  async run() {
    await this.ensureLogin();
    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.relogin();
      return this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new GyjjTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const points = typeof result.points === 'number' ? result.points : null;
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: false,
        rulesText: '国乐酱酒每日签到/会员任务积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok !== false,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points === null ? undefined : { pointsAfter: points },
      data: {
        balance: points,
        spanSumDays:
          result.data && result.data.spanSumDays !== undefined
            ? result.data.spanSumDays
            : task.spanSumDays,
      },
    };
  },
  GyjjTask,
  __test: { isTokenError, numeric },
};
