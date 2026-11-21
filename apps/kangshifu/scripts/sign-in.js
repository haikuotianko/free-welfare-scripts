'use strict';

/**
 * 康师傅畅饮社小程序签到。
 *
 * 迁移自青龙脚本 kangshifu.js：
 *   - code 登录 whale-member/api/login/login，token 放请求头 token
 *   - 会员信息 /api/member/getMemberInfo
 *   - 签到状态 /api/signIn/integralSignInList（form）
 *   - 签到 /api/signIn/integralSignIn（form）
 *   - 业务成功码 code=0
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx54f3e6a00f7973a7';
const API_BASE = 'https://club.ksf.cn/';
const FORUM_BASE = 'https://nclub.ksf.cn/pro/';
const PAGE_VERSION = '908';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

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

function isSuccess(result) {
  return Number(result && result.code) === 0;
}

function messageOf(result) {
  return String((result && (result.msg || result.message || result.error)) || '').trim();
}

function isTokenError(message) {
  return /(^|[^0-9])600([^0-9]|$)|4002|token|登录|授权|未登录|失效|过期|无效/i.test(
    String(message || ''),
  );
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function formBody(data = {}) {
  return Object.entries(data)
    .map(([key, value]) => key + '=' + encodeURIComponent(value == null ? '' : value))
    .join('&');
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

class KangshifuTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.member = {};
  }

  headers(form = false) {
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      xweb_xhr: '1',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded;';
    if (this.token) headers.token = this.token;
    return headers;
  }

  async request(base, path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: base + path,
        headers: this.headers(options.form),
        query: options.params,
        body:
          options.form || options.data === undefined
            ? undefined
            : options.data,
        rawBody: options.form ? formBody(options.data) : undefined,
        timeoutMs: 15000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200));
    }
    if (!isSuccess(result)) {
      const error = new ApiError(messageOf(result) || JSON.stringify(result).slice(0, 200), result.code);
      if (isTokenError(error.message)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.member = cached.member && typeof cached.member === 'object' ? cached.member : {};
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      { token: this.token, member: this.member, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.member = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request(FORUM_BASE, 'whale-member/api/login/login', {
      method: 'POST',
      data: {
        code,
        inviterId: '',
        inviterType: '',
        inviterMatchUserId: '',
        spUrl: '',
      },
    });
    const data = result.data || {};
    this.token = String(data.token || '');
    if (!this.token) throw new ApiError('登录响应未返回 token');
    this.member = data.member && typeof data.member === 'object' ? data.member : {};
    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功：' +
        (this.member.nickname || maskPhone(this.member.phone) || this.member.id || ''),
    );
  }

  async getMemberInfo(log = true) {
    const result = await this.request(FORUM_BASE, 'whale-member/api/member/getMemberInfo', {
      params: { token: this.token },
    });
    this.member = result.data && typeof result.data === 'object' ? result.data : {};
    await this.saveCache();
    if (log) {
      this.a.ctx.log.info(
        '用户：' +
          (this.member.nickname || maskPhone(this.member.phone) || this.member.id || '-') +
          '，积分：' +
          (this.member.integral ?? this.member.point ?? this.member.points ?? this.member.score ?? '未知'),
      );
    }
    return this.member;
  }

  async sign() {
    const statusResult = await this.request(API_BASE, 'api/signIn/integralSignInList', {
      method: 'POST',
      form: true,
      data: { token: this.token },
    });
    const status = statusResult.data || {};
    if (status.signIs) return { alreadyDone: true, message: '今日已签到' };

    try {
      const result = await this.request(API_BASE, 'api/signIn/integralSignIn', {
        method: 'POST',
        form: true,
        data: {},
      });
      return { alreadyDone: false, message: '签到成功' + (result.msg ? '：' + result.msg : '') };
    } catch (error) {
      const message = String(error.message || error);
      if (/已签到|已签|重复/.test(message)) return { alreadyDone: true, message: '今日已签到' };
      throw error;
    }
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.getMemberInfo(false);
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();

    try {
      const before = await this.getMemberInfo();
      const result = await this.sign();
      const after = await this.getMemberInfo(false);
      return {
        ...result,
        points:
          numeric(after.integral) ??
          numeric(after.point) ??
          numeric(after.points) ??
          numeric(after.score) ??
          numeric(before.integral) ??
          numeric(before.point) ??
          numeric(before.points) ??
          numeric(before.score),
      };
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      const before = await this.getMemberInfo();
      const result = await this.sign();
      const after = await this.getMemberInfo(false);
      return {
        ...result,
        points:
          numeric(after.integral) ??
          numeric(after.point) ??
          numeric(after.points) ??
          numeric(after.score) ??
          numeric(before.integral) ??
          numeric(before.point) ??
          numeric(before.points) ??
          numeric(before.score),
      };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new KangshifuTask(adapter);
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
        rulesText: '康师傅畅饮社签到积分，具体以小程序页面为准',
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
  KangshifuTask,
  __test: { isSuccess, isTokenError, formBody },
};
