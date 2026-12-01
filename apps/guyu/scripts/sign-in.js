'use strict';

/**
 * 谷雨小程序签到。
 *
 * 迁移自青龙脚本 guyu.js：
 *   - 保留 sha1 签名：key+value 排序后 sha1，secretKey/ts 参与签名
 *   - code 登录换 mobileToken，缓存优先
 *   - 签到活动、签到、积分接口保持不变
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxda948f3be0afc375';
const API_BASE = 'https://mall-mobile-v6.vecrp.com/mobile';
const SECRET_KEY = 'R6WbJ830wNsEdjH9GumwKYiYxHz0K9QD';
const DEFAULT_SHOP_ID = '100186753';
const PAGE_VERSION = '65';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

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

function isTokenError(message) {
  return /token|登录|授权|失效|过期|401|未登录/i.test(String(message || ''));
}

function today() {
  const date = new Date();
  return (
    date.getFullYear() +
    '-' +
    String(date.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(date.getDate()).padStart(2, '0')
  );
}

function monthRange() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const last = new Date(year, month + 1, 0).getDate();
  const prefix = year + '-' + String(month + 1).padStart(2, '0');
  return { startDate: prefix + '-01', endDate: prefix + '-' + String(last).padStart(2, '0') };
}

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    const value = char === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

class GuyuTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.shopId = DEFAULT_SHOP_ID;
    this.integralAccount = '';
    this.activityId = '';
  }

  signature(payload) {
    const text = Object.keys(payload)
      .map((key) => key + payload[key])
      .sort()
      .join('');
    return this.a.ctx.crypto.sha1(text);
  }

  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const ts = Date.now();
    const query = options.params ? { ...options.params } : {};
    const signPayload =
      method === 'POST'
        ? { body: JSON.stringify(options.data || {}), secretKey: SECRET_KEY, ts }
        : { ...query, secretKey: SECRET_KEY, ts };
    const sign = this.signature(signPayload);
    const suffix = method === 'GET' && Object.keys(query).length
      ? '?' +
        Object.entries(query)
          .map(([key, value]) => key + '=' + encodeURIComponent(value == null ? '' : value))
          .join('&')
      : '';

    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + options.path + suffix,
        headers: {
          appid: MINI_APP_ID,
          accept: '*/*',
          'accept-language': 'zh-CN,zh;q=0.9',
          'content-type': 'application/json;charset=UTF-8',
          'user-agent': USER_AGENT,
          sign,
          starttime: String(ts),
          token: this.token || '',
          ts: String(ts),
          'x-tracedid': uuid(),
          xweb_xhr: '1',
          Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
        },
        body: method === 'GET' ? undefined : options.data || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }

    const result = response.data || {};
    if (!result.success) {
      const message = String(result.msg || result.message || JSON.stringify(result).slice(0, 200));
      if (isTokenError(message)) throw new SessionExpiredError(message);
      throw new ApiError(message);
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.shopId = String(cached.shopId || DEFAULT_SHOP_ID);
      return true;
    }
    return false;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      { token: this.token, shopId: this.shopId, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.shopId = DEFAULT_SHOP_ID;
    await this.a.cacheDelete('auth');
  }

  async login(codeOverride = '') {
    const code = codeOverride || (await this.a.getCode({ appId: MINI_APP_ID }));
    const result = await this.request({
      method: 'POST',
      path: '/wxAppLogin',
      data: {
        code,
        appid: MINI_APP_ID,
        shopId: null,
        envVersion: 'release',
        isEnterpriseWx: false,
        scene: 1168,
        referrerInfo: { appId: MINI_APP_ID },
      },
    });
    const info = result.result || {};
    this.token = String(info.mobileToken || '');
    if (!this.token) throw new ApiError('登录未返回 mobileToken');
    if (info.shopId) this.shopId = String(info.shopId);
    await this.saveCache();
    this.a.ctx.log.info('登录成功：' + (info.shopName || this.shopId));
  }

  async queryPoints() {
    const result = await this.request({
      method: 'GET',
      path: '/customer/getMyAllPoint',
      params: { shopId: this.shopId },
    });
    const list = Array.isArray(result.result) ? result.result : [];
    const balance = Number(list[0] && list[0].score);
    if (Number.isFinite(balance)) this.a.ctx.log.info('积分：' + balance);
    return Number.isFinite(balance) ? balance : null;
  }

  async findActivity() {
    const system = await this.request({
      method: 'GET',
      path: '/activity/common/queryIntegralSystemList',
      params: { shopId: this.shopId, earnSpendType: 1 },
    });
    const systems = Array.isArray(system.result) ? system.result : [];
    this.integralAccount = String((systems[0] && systems[0].integralAccount) || '');

    const list = await this.request({
      method: 'POST',
      path: '/activity/common/queryActivityList',
      data: {
        earnSpendType: 1,
        shopId: this.shopId,
        pageNo: 1,
        pageSize: 10,
        integralAccount: this.integralAccount,
        activityType: 3,
      },
    });
    const rows = Array.isArray(list.result)
      ? list.result
      : (list.result && (list.result.data || list.result.rows)) || [];
    const activity = rows.find(
      (item) => String(item.activityType) === '3' && item.canJoin !== false,
    );
    this.activityId = String((activity && activity.activityId) || '');
    this.a.ctx.log.info(
      '签到活动：' + (this.activityId ? activity.title || this.activityId : '未查到可参与活动'),
    );
  }

  async sign() {
    if (!this.activityId) return { alreadyDone: false, skipped: true, message: '没有可参与的签到活动' };
    const range = monthRange();
    try {
      const info = await this.request({
        method: 'POST',
        path: '/activity/sign/querySignInfoList',
        data: { activityId: this.activityId, ...range },
      });
      const dates =
        (info.result && Array.isArray(info.result.signDateList) && info.result.signDateList) || [];
      if (dates.some((value) => String(value).slice(0, 10) === today())) {
        return { alreadyDone: true, message: '今日已签到' };
      }
    } catch (error) {
      // 查询失败不阻塞签到，交给签到接口判断。
    }

    const result = await this.request({
      method: 'POST',
      path: '/activity/sign/sign',
      data: { activityId: this.activityId, shopId: this.shopId, signDate: today() },
    });
    return { alreadyDone: false, message: '签到成功' };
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
      await this.findActivity();
      const result = await this.sign();
      points = (await this.queryPoints()) ?? points;
      return { ...result, points };
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      points = await this.queryPoints();
      await this.findActivity();
      const result = await this.sign();
      points = (await this.queryPoints()) ?? points;
      return { ...result, points };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new GuyuTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        if (/授权失败/.test(error.message || '')) {
          throw ctx.manualRequired(
            '谷雨登录成功，但接口返回授权失败，请先在谷雨小程序完成会员注册/手机号授权',
          );
        }
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '谷雨签到积分，具体以小程序页面为准',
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
  GuyuTask,
  SessionExpiredError,
  ApiError,
  __test: { isTokenError, today, monthRange },
};
