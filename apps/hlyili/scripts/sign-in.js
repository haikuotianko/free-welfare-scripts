'use strict';

/**
 * 活力伊利小程序每日签到。
 *
 * 迁移自青龙脚本 hlyili.js：
 *   - 微信云网关要求的 X-WX-* 请求头保持不变
 *   - code 登录换 accessToken，缓存优先
 *   - 积分接口、签到接口、status=true 成功判定不变
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx06af0ef532292cd3';
const BASE = 'https://msmarket.msx.digitalyili.com/gateway/api';
const TENANT_ID = '1559474730809618433';
const GATEWAY_DOMAIN = 'a1d5c552d-wx06af0ef532292cd3.sh.wxgateway.com';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

const EP_LOGIN = '/auth/account/login';
const EP_SIGN = '/member/daily/sign';
const EP_POINT = '/member/point';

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
  return Boolean(result && result.status === true);
}

function messageOf(result) {
  return String((result && (result.error || result.message || result.msg)) || JSON.stringify(result).slice(0, 200));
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

function short(value, length = 200) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return !text ? '' : text.length > length ? text.slice(0, length) + '...' : text;
}

class HlyiliTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  headers(withAuth = true) {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      xweb_xhr: '1',
      Origin: 'https://servicewechat.com',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/release/page-frame.html',
      'tenant-id': TENANT_ID,
      scene: '1008',
      'atv-page': '',
      'forward-appid': '',
      'register-source': '',
      'source-type': '',
      'X-WX-HTTP-MODE': 'REROUTE',
      'X-WX-CONF-VERSION': '0',
      'x-wx-call-id': Date.now() + '-' + Math.random().toString(36).slice(2, 10),
      'x-wx-route-tag': GATEWAY_DOMAIN,
      'x-wx-source': 'wx_client',
      'x-wx-appid': MINI_APP_ID,
      'x-envoy-expected-rq-timeout-ms': '15000',
    };
    if (withAuth && this.token) headers['access-token'] = this.token;
    return headers;
  }

  async request(method, path, options = {}) {
    let response;
    try {
      response = await this.a.request({
        method,
        url: BASE + path,
        headers: this.headers(options.withAuth !== false),
        query: options.query,
        body: method === 'GET' ? undefined : options.body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }

    const result = response.data;
    if (response.status < 200 || response.status >= 300) {
      if (result && typeof result === 'object') return result;
      throw new ApiError(path + ' HTTP ' + response.status + '：' + short(result));
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    const token = cached && cached.token ? String(cached.token) : '';
    if (!token) return false;
    this.token = token;
    return true;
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
    const result = await this.request('POST', EP_LOGIN, {
      withAuth: false,
      body: { jsCode: code },
    });
    if (!isOk(result)) {
      const message = messageOf(result);
      if (isNotRegistered(message)) throw new Error(message);
      throw new ApiError('登录失败：' + message);
    }
    this.token = String((result.data && result.data.accessToken) || '');
    if (!this.token) throw new ApiError('登录未返回 accessToken');
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async queryPoints() {
    const result = await this.request('GET', EP_POINT);
    if (!isOk(result)) {
      const message = messageOf(result);
      if (isAuthError(message)) throw new SessionExpiredError(message);
      throw new ApiError('积分查询失败：' + message);
    }
    const balance = Number(result.data);
    if (!Number.isFinite(balance)) return null;
    this.a.ctx.log.info('积分：' + balance);
    return balance;
  }

  async sign() {
    const result = await this.request('POST', EP_SIGN, {
      query: { isUseNewLogic: 1 },
      body: {},
    });
    if (isOk(result)) return { alreadyDone: false, message: '签到成功' };
    const message = messageOf(result);
    if (isAlreadyDone(message)) return { alreadyDone: true, message: '今日已签到' };
    if (isAuthError(message)) throw new SessionExpiredError(message);
    if (isNotRegistered(message)) throw new Error(message);
    throw new ApiError('签到失败：' + message);
  }

  async run() {
    const cached = await this.loadCache();
    let points = null;
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        points = await this.queryPoints();
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();

    try {
      points = (await this.queryPoints()) ?? points;
      const result = await this.sign();
      points = (await this.queryPoints()) ?? points;
      return { ...result, points };
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      const before = await this.queryPoints();
      const result = await this.sign();
      const after = (await this.queryPoints()) ?? before;
      return { ...result, points: after };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HlyiliTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      if (isNotRegistered(error.message)) {
        throw ctx.manualRequired(error.message + '，请先在活力伊利小程序注册会员');
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '活力伊利每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: typeof result.points === 'number' ? { pointsAfter: result.points } : undefined,
      data: typeof result.points === 'number' ? { balance: result.points } : undefined,
    };
  },
  HlyiliTask,
  __test: { isOk, messageOf, isAlreadyDone, isAuthError, isNotRegistered },
};
