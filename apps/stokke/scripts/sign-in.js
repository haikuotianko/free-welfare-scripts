'use strict';

/**
 * stokke 小程序每周签到。
 *
 * 迁移自青龙脚本 stokke.js：
 *   - POST /api/front/wechat/authorize/program/login?code= 换 token
 *   - GET /api/front/user 查昵称/积分
 *   - POST /api/front/integral-task/finishWeekSign 每周签到
 *   - 业务成功码 code="200"，认证头字段名是 Authori-zation
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxe232c36aaca3dc1a';
const API_BASE = 'https://www.stokkeshop.cn';
const PAGE_VERSION = '54';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/116.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781 NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF XWEB/50249';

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

/** 需要先绑定手机号/注册会员。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isTokenError(message) {
  return /token|登录|授权|未登录|失效|过期|401|403/i.test(String(message || ''));
}

class StokkeTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.integral = null;
    this.nickname = '';
  }

  headers(auth = false) {
    return {
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
      xweb_xhr: '1',
      'Authori-zation': auth ? this.token : '',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
  }

  async request(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + path,
        headers: this.headers(options.auth),
        body: method === 'GET' ? undefined : options.data || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }
    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200));
    }
    if (String(result.code) !== '200') {
      const message = String(result.message || result.msg || JSON.stringify(result).slice(0, 200));
      const error = new ApiError(message, result.code);
      if (isTokenError(message)) throw new SessionExpiredError(message);
      throw error;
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
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.integral = null;
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request(
      '/api/front/wechat/authorize/program/login?code=' + encodeURIComponent(code),
      {
        method: 'POST',
        data: {
          code,
          spread_spid: 0,
          type: 'routine',
          inviteCode: '',
          inviteTime: '',
        },
      },
    );
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    this.token = String(data.token || '');
    if (!this.token || data.type === 'register') {
      throw new RegisterRequiredError('该微信账号尚未绑定手机号');
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async getUserInfo(log = true) {
    const result = await this.request('/api/front/user', { auth: true });
    const data = result.data || {};
    this.nickname = String(data.nickname || '');
    this.integral = numeric(data.integral);
    if (log) {
      this.a.ctx.log.info(
        '用户：' + (this.nickname || '-') + '，积分：' + (this.integral === null ? '未知' : this.integral),
      );
    }
    return data;
  }

  async sign() {
    try {
      const result = await this.request('/api/front/user/sign/user', {
        method: 'POST',
        auth: true,
        data: {},
      });
      const data = result.data && typeof result.data === 'object' ? result.data : {};
      return {
        alreadyDone: false,
        message: '签到成功',
        signNum: numeric(data.signNum),
      };
    } catch (error) {
      const message = String(error.message || error);
      if (/已签|重复|本周|今日/.test(message)) return { alreadyDone: true, message: '今日已签到' };
      throw error;
    }
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.getUserInfo(false);
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();

    try {
      await this.getUserInfo();
      const beforePoints = this.integral;
      const result = await this.sign();
      await this.getUserInfo(false);
      const gain =
        beforePoints !== null && this.integral !== null ? this.integral - beforePoints : null;
      return { ...result, points: this.integral, gain };
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      await this.getUserInfo();
      const beforePoints = this.integral;
      const result = await this.sign();
      await this.getUserInfo(false);
      const gain =
        beforePoints !== null && this.integral !== null ? this.integral - beforePoints : null;
      return { ...result, points: this.integral, gain };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new StokkeTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired('stokke 账号未绑定手机号：' + error.message, {
          details: { action: 'register' },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: 'stokke 每日签到积分，具体以小程序页面为准',
      });
    }

    const metrics = {};
    if (typeof result.points === 'number') metrics.pointsAfter = result.points;
    if (typeof result.gain === 'number') metrics.earned = result.gain;

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: Object.keys(metrics).length ? metrics : undefined,
      data: typeof result.points === 'number' ? { balance: result.points, gain: result.gain } : undefined,
    };
  },
  StokkeTask,
  RegisterRequiredError,
  __test: { numeric, isTokenError },
};
