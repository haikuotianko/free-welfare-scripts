'use strict';

/**
 * 敷尔佳小程序签到（有赞 Youzan）。
 *
 * 迁移自青龙脚本 fej.js：
 *   - POST /wscshop/weapp/authorize.json（appId/clientId/clientSecret/grantType/code）
 *     换 access_token，缓存优先
 *   - 通用参数 app_id / kdt_id / access_token，请求头 Extra-Data 参与请求
 *   - 签到活动 show_checkin_page_v2.json，签到 checkinV2.json
 *   - 积分 user_points.json（current_points / real_points）
 *   - 有赞成功码 code === 0
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx7ff0b3a99cb13b43';
const CLIENT_ID = '4d65249d377b2c3ed8';
const CLIENT_SECRET = '1cdc05151d64f3a4a6ebd0e9de64422a';
const GRANT_TYPE = 'yz_union';
const KDT_ID = '44980544';
const USER_VERSION = '2.220.5.101';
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

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function firstString(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return '';
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return String(headers[key] || '');
  }
  return '';
}

function isTokenMessage(message) {
  return /access_token|token|登录|授权|未授权|请先登录|invalid session|session|401|403|失效|过期/i.test(
    String(message || ''),
  );
}

function isAlreadySigned(message) {
  return /已签|已经签|签到过|重复|今日已|今天已/i.test(String(message || ''));
}

/** 有赞可能把多条 Set-Cookie 合并在一个头里。 */
function parseSetCookie(raw) {
  return String(raw || '')
    .split(/,(?=\s*[^;,]+=)/)
    .map((part) => part.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

class FejTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.sessionId = '';
    this.cookie = '';
    this.kdtId = KDT_ID;
    this.points = null;
    this.checkinId = '';
    this.userInfo = {};
  }

  getHeaders(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/30/page-frame.html',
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

  getBaseParams(params = {}) {
    return {
      app_id: MINI_APP_ID,
      kdt_id: this.kdtId,
      access_token: this.token,
      ...params,
    };
  }

  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const path = options.path.startsWith('/') ? options.path : '/' + options.path;
    const query = options.skipToken ? { ...(options.params || {}) } : this.getBaseParams(options.params);

    let response;
    try {
      response = await this.a.request({
        method,
        baseURL: API_BASE,
        path,
        headers: this.getHeaders(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        query,
        body: method === 'GET' ? undefined : options.data || {},
        timeoutMs: 15000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code);
    }

    const rawCookie = headerValue(response.headers, 'set-cookie');
    if (rawCookie) this.cookie = parseSetCookie(rawCookie);

    const result = response.data && typeof response.data === 'object' ? response.data : {};
    const message = String(
      result.msg || result.message || JSON.stringify(result).slice(0, 200) || 'HTTP ' + response.status,
    );

    if (response.status === 401 || response.status === 403) {
      throw new SessionExpiredError('HTTP ' + response.status + '：' + message);
    }
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + message, response.status);
    }
    if (Number(result.code) !== 0) {
      if (isTokenMessage(message) || Number(result.code) === 401 || Number(result.code) === 403) {
        throw new SessionExpiredError(message);
      }
      throw new ApiError(message, result.code);
    }
    return result.data;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && (cached.accessToken || cached.access_token)) {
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
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.sessionId = '';
    this.cookie = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  applyToken(data = {}) {
    this.token = firstString(data.accessToken, data.access_token);
    this.sessionId = firstString(data.sessionId, data.session_id);
    this.kdtId = firstString(data.kdtId, data.kdt_id, KDT_ID);
    if (data.cookie) this.cookie = String(data.cookie);
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const data = await this.request({
      method: 'POST',
      path: '/wscshop/weapp/authorize.json',
      skipToken: true,
      data: {
        appId: MINI_APP_ID,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        grantType: GRANT_TYPE,
        code,
      },
    });
    this.applyToken(data || {});
    if (!this.token) throw new ApiError('登录未返回 access_token');
    this.userInfo = data && typeof data === 'object' ? data : {};
    await this.saveCache();
    this.a.ctx.log.info('登录成功：' + (firstString(this.userInfo.nick_name, this.userInfo.nickName) || '-'));
  }

  async loginWithHint() {
    try {
      await this.login();
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      const message = String(error.message || error);
      if (/未注册|未绑定|注册|请先授权|手机号|完善资料|完善信息|请先登录/i.test(message)) {
        throw this.a.ctx.manualRequired('敷尔佳需要先在小程序内完成登录/注册：' + message, {
          details: { action: 'register' },
        });
      }
      throw error;
    }
  }

  async checkToken() {
    try {
      const data = await this.request({ path: '/wscump/integral/user_points.json' });
      this.points = numeric(data && (data.current_points ?? data.real_points));
      return true;
    } catch (error) {
      if (error instanceof SessionExpiredError || isTokenMessage(error.message)) return false;
      this.a.ctx.log.warn('校验缓存 token 失败：' + (error.message || error));
      return false;
    }
  }

  async showCheckinPage() {
    try {
      const data = await this.request({ path: '/wscump/checkin/show_checkin_page_v2.json' });
      this.checkinId = firstString(data && data.checkinId);
      this.a.ctx.log.info(
        '签到活动：checkinId=' + (this.checkinId || '未获取') + ' isShow=' + Boolean(data && data.isShow),
      );
      return data;
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('获取签到活动失败：' + (error.message || error));
      return null;
    }
  }

  async doCheckin() {
    if (!this.checkinId) {
      return { alreadyDone: false, skipped: true, message: '未获取到签到活动' };
    }

    try {
      const data = await this.request({
        path: '/wscump/checkin/checkinV2.json',
        params: { checkinId: this.checkinId },
      });
      const awards = (Array.isArray(data && data.list) ? data.list : [])
        .map((item) => item && item.infos && item.infos.title)
        .filter(Boolean)
        .join(', ');
      return {
        alreadyDone: false,
        message:
          '签到成功' +
          (data && data.desc ? '：' + data.desc : '') +
          (awards ? ' ' + awards : ''),
      };
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      if (isAlreadySigned(error.message)) {
        return { alreadyDone: true, message: '今日已签到' };
      }
      throw error;
    }
  }

  async getPoints() {
    try {
      const data = await this.request({ path: '/wscump/integral/user_points.json' });
      const value = data && (data.current_points ?? data.real_points);
      this.points = numeric(value);
      this.a.ctx.log.info('当前积分：' + (this.points === null ? '未知' : this.points));
      return this.points;
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('查询积分失败：' + (error.message || error));
      return this.points;
    }
  }

  async execute() {
    await this.showCheckinPage();
    const result = await this.doCheckin();
    const points = await this.getPoints();
    return { ...result, points };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      if (!(await this.checkToken())) {
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.loginWithHint();

    try {
      return await this.execute();
    } catch (error) {
      if (error && (error.manual || error.code === 'manual_required')) throw error;
      if (!(error instanceof SessionExpiredError) && !isTokenMessage(error.message)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.loginWithHint();
      return await this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new FejTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.points === 'number' ? result.points : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '敷尔佳小程序签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: { balance },
    };
  },
  FejTask,
  __test: { isTokenMessage, isAlreadySigned, parseSetCookie, numeric },
};
