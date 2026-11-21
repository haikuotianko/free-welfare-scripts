'use strict';

/**
 * BLUE DASH 布鲁大师小程序签到。
 *
 * 迁移自青龙脚本 bluedash.js：
 *   - code 换 authorization，缓存优先，失效后重新登录
 *   - 签到记录、签到、用户积分接口与请求头保持不变
 *   - 业务成功码 code=0
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx73555499305578f8';
const API_BASE = 'https://wxsc.blue-dash.com/prod-api';
const LOGIN_TYPE = '34';
const LOGIN_STATE = 'blue_dash';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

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

/** 判断响应是否为 token 失效。 */
function isTokenError(error) {
  const code = Number(error && error.code);
  const message = String((error && error.message) || '');
  return [401, 10011, 10012].includes(code) || /token|登录|授权|失效|过期|expired/i.test(message);
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

class BlueDashTask {
  constructor(adapter) {
    this.a = adapter;
    this.authorization = '';
    this.refreshToken = '';
    this.user = {};
    this.isTodaySign = false;
  }

  headers(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/39/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      ...extra,
    };
    if (this.authorization) headers.Authorization = this.authorization;
    return headers;
  }

  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = this.headers(method === 'POST' ? { 'Content-Type': 'application/json' } : {});
    if (options.skipToken) delete headers.Authorization;

    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + options.path,
        headers,
        query: options.query,
        body: method === 'GET' ? undefined : options.body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200), result.code, response.status);
    }
    if (Number(result.code) !== 0) {
      const error = new ApiError(
        result.msg || result.message || JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result.data;
  }

  applyToken(data) {
    const source = data || {};
    const accessToken = source.accessToken || source.access_token || '';
    this.authorization =
      source.authorization || source.Authorization || (accessToken ? 'Bearer ' + accessToken : '');
    this.refreshToken = source.refreshToken || source.refresh_token || '';
  }

  async loadCachedToken() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.authorization) {
      this.authorization = String(cached.authorization);
      this.refreshToken = String(cached.refreshToken || '');
      return true;
    }
    return false;
  }

  async saveToken() {
    await this.a.cacheSet(
      'auth',
      {
        authorization: this.authorization,
        refreshToken: this.refreshToken,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearToken() {
    this.authorization = '';
    this.refreshToken = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const data = await this.request({
      method: 'POST',
      path: '/app-api/member/auth/social-login',
      skipToken: true,
      body: { code, type: LOGIN_TYPE, state: LOGIN_STATE },
    });
    this.applyToken(data);
    if (!this.authorization) throw new ApiError('登录响应缺少 Authorization');
    await this.saveToken();
    this.a.ctx.log.info('登录成功');
  }

  async getUser() {
    const data = await this.request({ path: '/app-api/member/user/get' });
    this.user = data || {};
    this.a.ctx.log.info(
      '用户：' +
        (this.user.nickname || '-') +
        '，积分：' +
        (this.user.score === undefined ? '未知' : this.user.score),
    );
    return this.user;
  }

  async getSignList() {
    const data = await this.request({
      path: '/app-api/member/sign-log/page',
      query: { pageNo: 1, pageSize: 100 },
    });
    const list = (data && data.pageResult && data.pageResult.list) || [];
    const today = new Date().toISOString().slice(0, 10);
    this.isTodaySign = list.some((item) => item && item.date === today);
    this.a.ctx.log.info(
      '签到记录：连续' +
        ((data && data.coiledDay) || 0) +
        '天，今日' +
        (this.isTodaySign ? '已签' : '未签'),
    );
  }

  async sign() {
    if (this.isTodaySign) return { alreadyDone: true, message: '今日已签到' };
    const data = await this.request({
      method: 'POST',
      path: '/app-api/member/sign-log/sign',
    });
    const gain = data && typeof data === 'object' ? data.score : data;
    return {
      alreadyDone: false,
      message: '签到成功' + (gain === undefined || gain === null ? '' : '，获得 ' + gain + ' 积分'),
    };
  }

  async run() {
    const cached = await this.loadCachedToken();
    let user = null;
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        user = await this.getUser();
      } catch (error) {
        if (!(error instanceof SessionExpiredError) && !isTokenError(error)) throw error;
        this.a.ctx.log.info('token 失效，重新登录');
        await this.clearToken();
      }
    }

    if (!this.authorization) await this.login();

    try {
      user = await this.getUser();
      await this.getSignList();
      const result = await this.sign();
      const after = await this.getUser();
      const balance = numeric(after && after.score);
      return {
        ok: true,
        alreadyDone: result.alreadyDone,
        message: result.message,
        data: { balance, nickname: after && after.nickname },
      };
    } catch (error) {
      if (!(error instanceof SessionExpiredError) && !isTokenError(error)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearToken();
      await this.login();
      const after = await this.getUser();
      await this.getSignList();
      const result = await this.sign();
      const latest = await this.getUser();
      return {
        ok: true,
        alreadyDone: result.alreadyDone,
        message: result.message,
        data: { balance: numeric(latest && latest.score), nickname: latest && latest.nickname },
      };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new BlueDashTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = result.data && typeof result.data.balance === 'number' ? result.data.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: 'BLUE DASH 每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: result.data,
    };
  },
  BlueDashTask,
  __test: { isTokenError, numeric },
};
