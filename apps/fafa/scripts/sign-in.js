'use strict';

/**
 * 发发藏宝洞小程序签到。
 *
 * 迁移自青龙脚本 fafa.js：
 *   - /appLogin 用 code 换 bearer token
 *   - 用户、积分、签到列表、签到接口保持不变
 *   - 业务错误看 error 字段
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxd15ddc3916302f35';
const PAGE_VERSION = '99';
const APP_VERSION = '2.31.2';
const ENV_VERSION = 'release';
const API_BASE = 'https://smp-api.iyouke.com/dtapi';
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
  return /token|登录|授权|401|失效|过期/i.test(String(message || ''));
}

function normalizeAuthorization(value) {
  const token = String(value || '').trim();
  if (!token) return '';
  return /^bearer/i.test(token) ? token : 'bearer' + token;
}

function formatDate(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return year + '-' + month + '-' + day;
}

function maskMobile(mobile) {
  return String(mobile || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

class FafaTask {
  constructor(adapter) {
    this.a = adapter;
    this.accessToken = '';
    this.authorization = '';
    this.userInfo = {};
    this.todayDate = formatDate();
    this.isTodaySign = false;
    this.unregistered = false;
  }

  headers(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      appId: MINI_APP_ID,
      version: APP_VERSION,
      envVersion: ENV_VERSION,
      'xy-extra-data':
        'appid=' + MINI_APP_ID + ';version=' + APP_VERSION + ';envVersion=' + ENV_VERSION + ';',
      ...extra,
    };
    if (this.authorization) headers.Authorization = this.authorization;
    return headers;
  }

  async request(options) {
    const method = String(options.method || 'POST').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + options.path,
        headers: this.headers(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        query: method === 'GET' ? options.params : undefined,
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
    if (result && typeof result === 'object' && result.error !== undefined && Number(result.error) !== 0) {
      const message = String(result.errorMsg || result.message || result.msg || JSON.stringify(result).slice(0, 200));
      if (isTokenError(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, result.error);
    }
    return result && result.data !== undefined ? result.data : result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.authorization) {
      this.accessToken = String(cached.accessToken || '');
      this.authorization = normalizeAuthorization(cached.authorization);
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.authorization) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.accessToken,
        authorization: this.authorization,
        userId: this.userInfo.userId || '',
        nickName: this.userInfo.nickName || '',
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.accessToken = '';
    this.authorization = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  applyToken(data) {
    this.accessToken = String((data && (data.accessToken || data.access_token)) || '');
    this.authorization = normalizeAuthorization(
      (data && (data.authorization || this.accessToken)) || '',
    );
    this.userInfo = { ...this.userInfo, ...(data || {}) };
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const data = await this.request({
      method: 'POST',
      path: '/appLogin',
      data: { appType: 1, principal: code },
    });
    this.applyToken(data);
    if (!this.authorization) throw new ApiError('登录未返回 token');
    this.userInfo = { ...this.userInfo, ...(data || {}) };
    this.unregistered = !data.userId;
    await this.saveCache();
    this.a.ctx.log.info(
      data.userId ? '登录成功：userId=' + data.userId : '登录成功但未返回 userId，准备注册',
    );
  }

  async register() {
    const auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    if (!auth || !auth.encryptedData || !auth.iv) {
      throw new Error('该微信号还未在发发藏宝洞注册，且 YYB 没有返回手机号授权数据');
    }
    const data = await this.request({
      method: 'PUT',
      path: '/user/registerOrBindUser',
      data: {
        appType: 1,
        encryptedData: auth.encryptedData,
        ivStr: auth.iv,
        img: this.userInfo.avatarUrl || '',
        nickName: this.userInfo.nickName || '',
        distributionCardNo: null,
        validateType: 2,
        registerOrBind: 2,
        platform: 1,
      },
    });
    this.applyToken(data);
    this.userInfo = { ...this.userInfo, ...(data || {}) };
    if (!this.userInfo.userId) {
      throw new Error('手机号注册后仍未返回 userId');
    }
    this.unregistered = false;
    await this.saveCache();
    this.a.ctx.log.info('手机号注册成功：userId=' + this.userInfo.userId);
  }

  async getUserInfo(log = true) {
    const data = await this.request({ method: 'GET', path: '/p/user/userInfo' });
    this.userInfo = { ...this.userInfo, ...(data || {}) };
    await this.saveCache();
    if (log) {
      this.a.ctx.log.info(
        '用户：' +
          (data.nickName || data.memberName || data.userId || '未知') +
          (data.userMobile ? ' ' + maskMobile(data.userMobile) : ''),
      );
    }
    return data;
  }

  async queryPoints() {
    const data = await this.request({
      method: 'GET',
      path: '/pointsSign/user/pointsInfo/query',
    });
    const balance = Number(data && data.pointsNums);
    this.a.ctx.log.info(
      '积分：' +
        (data && data.pointsNums !== undefined ? data.pointsNums : '未知') +
        ' 连签=' +
        ((data && data.seriesDays) || 0) +
        ' 今日=' +
        (data && data.signTodayResult ? '已签' : '未签'),
    );
    return Number.isFinite(balance) ? balance : null;
  }

  async getSignList() {
    const data = await this.request({
      method: 'GET',
      path: '/pointsSign/user/sign/list',
      params: { v4Flag: true },
    });
    const today = formatDate();
    const item = Array.isArray(data)
      ? data.find((entry) => entry && (entry.isToday || entry.dateStr === today))
      : null;
    this.todayDate = (item && item.dateStr) || today;
    this.isTodaySign = Number(item && item.daySignStatus) === 2 || Boolean(item && item.sign);
    this.a.ctx.log.info(
      '签到状态：' + this.todayDate + ' ' + (this.isTodaySign ? '已签' : '未签'),
    );
  }

  async sign() {
    if (this.isTodaySign) return { alreadyDone: true, message: '今日已签到' };
    const date = (this.todayDate || formatDate()).replace(/-/g, '/');
    const data = await this.request({
      method: 'GET',
      path: '/pointsSign/user/sign',
      params: { date },
    });
    const gain = data && (data.signReward ?? data.reward);
    return {
      alreadyDone: false,
      message: '签到成功' + (gain === undefined || gain === null ? '' : '，获得 ' + gain + ' 积分'),
    };
  }

  async run() {
    const cached = await this.loadCache();
    let points = null;
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.getUserInfo(false);
        points = await this.queryPoints();
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.authorization) await this.login();
    if (this.unregistered || !this.userInfo.userId) await this.register();

    try {
      await this.getUserInfo();
      points = (await this.queryPoints()) ?? points;
      await this.getSignList();
      const result = await this.sign();
      points = (await this.queryPoints()) ?? points;
      return { ...result, points };
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      await this.getUserInfo();
      points = await this.queryPoints();
      await this.getSignList();
      const result = await this.sign();
      points = (await this.queryPoints()) ?? points;
      return { ...result, points };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new FafaTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      if (/注册/.test(error.message)) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '发发藏宝洞签到积分，具体以小程序页面为准',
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
  FafaTask,
  SessionExpiredError,
  ApiError,
  __test: { normalizeAuthorization, formatDate, isTokenError },
};
