'use strict';

/**
 * 影视飓风小程序签到。
 *
 * 迁移自青龙脚本 yingshujufeng.js：
 *   - 有赞 weapp authorize 登录，兼容 clientId 和 clientBiz 两种参数
 *   - 签到活动、签到、积分接口与请求头保持不变
 *   - 业务成功码 code=0
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx92782ef90ebc836d';
const CLIENT_ID = '4d65249d377b2c3ed8';
const CLIENT_SECRET = '1cdc05151d64f3a4a6ebd0e9de64422a';
const GRANT_TYPE = 'yz_union';
const CLIENT_BIZ = 'weapp_wsc';
const KDT_ID = '149536603';
const USER_VERSION = '2.226.7.101';
const PAGE_VERSION = '17';
const API_BASE = 'https://h5.youzan.com';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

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

function isTokenError(message) {
  return /access_token|token|登录|授权|invalid session|session|失效|过期|401/i.test(
    String(message || ''),
  );
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function pickToken(data) {
  return String((data && (data.accessToken || data.access_token)) || '');
}

class YsjfTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.sessionId = '';
    this.cookie = '';
    this.kdtId = KDT_ID;
    this.userInfo = {};
    this.checkinId = '';
  }

  headers(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      Accept: '*/*',
      'Extra-Data': JSON.stringify({
        sid: this.sessionId || '',
        version: USER_VERSION,
        clientType: 'weapp-miniprogram',
        client: 'weapp',
        bizEnv: 'wsc',
      }),
      ...extra,
    };
    if (this.cookie) headers.Cookie = this.cookie;
    return headers;
  }

  baseParams(params = {}) {
    return {
      app_id: MINI_APP_ID,
      kdt_id: this.kdtId,
      access_token: this.token,
      ...params,
    };
  }

  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + options.path,
        headers: this.headers(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        query: options.skipToken ? options.params || {} : this.baseParams(options.params || {}),
        body: method === 'GET' ? undefined : options.data || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }

    const setCookie = response.headers && response.headers['set-cookie'];
    if (setCookie) {
      const values = Array.isArray(setCookie) ? setCookie : [setCookie];
      this.cookie = values.map((item) => String(item).split(';')[0]).join('; ');
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200));
    }
    if (Number(result.code) !== 0) {
      const error = new ApiError(result.msg || JSON.stringify(result).slice(0, 200), result.code);
      if (isTokenError(error.message)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result.data;
  }

  applyToken(data) {
    this.token = pickToken(data);
    this.sessionId = String((data && (data.sessionId || data.session_id)) || '');
    this.kdtId = String((data && (data.kdtId || data.kdt_id)) || KDT_ID);
    this.cookie = String((data && data.cookie) || '');
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.accessToken) {
      this.applyToken(cached);
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.token,
        sessionId: this.sessionId,
        kdtId: this.kdtId,
        cookie: this.cookie,
        mobile: this.userInfo.mobile || '',
        nickName: this.userInfo.nick_name || this.userInfo.nickName || '',
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.sessionId = '';
    this.cookie = '';
    await this.a.cacheDelete('auth');
  }

  async authorize(code, data) {
    return this.request({
      method: 'POST',
      path: '/wscshop/weapp/authorize.json',
      skipToken: true,
      data: { ...data, code },
    });
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let data;
    try {
      data = await this.authorize(code, {
        appId: MINI_APP_ID,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        grantType: GRANT_TYPE,
      });
    } catch (error) {
      data = await this.authorize(code, { appId: MINI_APP_ID, clientBiz: CLIENT_BIZ });
    }
    this.userInfo = data || {};
    this.applyToken(data);
    if (!this.token) throw new ApiError('登录响应缺少 accessToken');
    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功：' + (this.userInfo.nick_name || this.userInfo.nickName || '') + ' ' + maskPhone(this.userInfo.mobile),
    );
  }

  async showCheckin() {
    const data = await this.request({ path: '/wscump/checkin/show_checkin_page_v2.json' });
    this.checkinId = String((data && data.checkinId) || '');
    this.a.ctx.log.info(
      '签到活动：checkinId=' + (this.checkinId || '未获取') + ' isShow=' + Boolean(data && data.isShow),
    );
    return data;
  }

  async checkin() {
    if (!this.checkinId) return { alreadyDone: false, skipped: true, message: '未获取到签到活动' };
    try {
      const data = await this.request({
        path: '/wscump/checkin/checkinV2.json',
        params: { checkinId: this.checkinId },
      });
      const awards = ((data && data.list) || [])
        .map((item) => item && item.infos && item.infos.title)
        .filter(Boolean)
        .join(', ');
      return {
        alreadyDone: false,
        message: '签到成功' + (data && data.desc ? '：' + data.desc : '') + (awards ? ' ' + awards : ''),
      };
    } catch (error) {
      if (/已达最大参与次数|已签到|重复签到/.test(error.message)) {
        return { alreadyDone: true, message: '今日已签到' };
      }
      throw error;
    }
  }

  async queryPoints() {
    const data = await this.request({ path: '/wscump/integral/user_points.json' });
    const balance = Number(data && (data.current_points ?? data.real_points));
    if (Number.isFinite(balance)) this.a.ctx.log.info('当前积分：' + balance);
    return Number.isFinite(balance) ? balance : null;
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
      await this.showCheckin();
      const result = await this.checkin();
      points = (await this.queryPoints()) ?? points;
      return { ...result, points };
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      points = await this.queryPoints();
      await this.showCheckin();
      const result = await this.checkin();
      points = (await this.queryPoints()) ?? points;
      return { ...result, points };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new YsjfTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '影视飓风签到积分，具体以小程序页面为准',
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
  YsjfTask,
  __test: { isTokenError, pickToken, maskPhone },
};
