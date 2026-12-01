'use strict';

/**
 * 趣淘卡小程序每日签到。
 *
 * 迁移自青龙脚本 qutaoka.js：
 *   - POST /api/login    form: code / nickname / headimg / pid，data 直接返回 token 字符串
 *   - POST /api/user     请求头 token 查询资料
 *   - POST /api/sign_add 每日签到
 *
 * 该后端业务成功码是 status==1（不是 code），失败原因在 msg。
 * 原脚本的 wx_server 取码与本地 token 文件已替换为 ctx.yyb.getCode / ctx.cache。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx479a4a95ec031d79';
const BASE = 'https://taotaoka.languoyun.cn';
const EP_LOGIN = '/api/login';
const EP_USER = '/api/user';
const EP_SIGN = '/api/sign_add';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 Mobile Safari/537.36 ' +
  'MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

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

/** 需要人工注册/绑定。 */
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

/** 与青龙脚本一致的 form-urlencoded 编码。 */
function form(data) {
  return Object.entries(data)
    .map(([key, value]) => key + '=' + encodeURIComponent(value === undefined || value === null ? '' : value))
    .join('&');
}

const isOk = (result) => Number(result && result.status) === 1;
const messageOf = (result) =>
  String((result && (result.msg || result.message)) || short(result));

const isAlreadyDone = (message) =>
  /已签|已经签|签到过|重复|already/i.test(String(message || ''));

const isAuthError = (message) =>
  /登录|token|未授权|失效|过期|重新/i.test(String(message || ''));

const isRegisterHint = (message) =>
  /未注册|注册|未绑定|绑定|手机号|授权|不存在/i.test(String(message || ''));

/** 积分字段：青龙脚本只打印候选字段，这里取 integral/points/score，不把 balance 当积分。 */
function pointsOf(data) {
  const source = data || {};
  for (const key of ['integral', 'points', 'score']) {
    if (source[key] === undefined || source[key] === null || source[key] === '') continue;
    const value = numeric(source[key]);
    if (value !== null) return value;
  }
  return null;
}

class QutaokaTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  headers(extra = {}) {
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      platform: 'mp-weixin',
      adid: '',
      clickid: '',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/0/page-frame.html',
      token: this.token || '',
      ...extra,
    };
    return headers;
  }

  async request(apiPath, body) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE + apiPath,
        headers: this.headers(),
        rawBody: body ? form(body) : '',
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status !== 200) {
      throw new ApiError(
        apiPath + ' HTTP ' + response.status + '：' + short(response.data),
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
    return true;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    await this.a.cacheDelete('auth');
  }

  /** 登录接口要求非空昵称/头像；优先用 YYB 微信资料。 */
  async yybProfile() {
    try {
      const response = await this.a.ctx.yyb.operateWxData({
        app_id: MINI_APP_ID,
        payload: {
          api_name: 'webapi_getuserinfo',
          data: {},
          env: 1,
          with_credentials: true,
        },
      });
      const result =
        response && typeof response === 'object'
          ? response.data?.result ?? response.result ?? response.data ?? null
          : null;
      let profile = result && result.data ? result.data : {};
      if (typeof profile === 'string') {
        try {
          profile = JSON.parse(profile);
        } catch (error) {
          profile = {};
        }
      }
      if (!profile || typeof profile !== 'object') return {};
      return {
        nickName: String(profile.nickName || profile.nickname || '').trim(),
        avatarUrl: String(profile.avatarUrl || profile.avatar_url || '').trim(),
      };
    } catch (error) {
      this.a.ctx.log.warn('获取 YYB 微信资料失败：' + (error.message || error));
      return {};
    }
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const profile = await this.yybProfile();
    const result = await this.request(EP_LOGIN, {
      code,
      nickname: profile.nickName || '微信用户',
      headimg:
        profile.avatarUrl ||
        'https://thirdwx.qlogo.cn/mmopen/vi_32/POgEwh4mIHO4nibH0KlMECNjjGxQUq24ZEaGT4poC6icRiccVGKSyXwibcPq4BWmiaIGuG1icwxaQX6grC9VemZoJ8rg/132',
      pid: '',
    });
    if (!isOk(result)) {
      const message = messageOf(result);
      if (isRegisterHint(message)) {
        throw new RegisterRequiredError('趣淘卡登录要求先注册/绑定：' + message, {
          step: 'login',
          status: result.status,
        });
      }
      throw new ApiError('登录失败：' + message, result.status);
    }

    // 这个接口的 data 直接就是 token 字符串
    this.token =
      typeof result.data === 'string' ? result.data : String((result.data && result.data.token) || '');
    if (!this.token) {
      throw new ApiError('登录未返回 token：' + short(result));
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async queryUser(needLog = true) {
    const result = await this.request(EP_USER);
    if (!isOk(result)) {
      if (needLog) this.a.ctx.log.warn('读取资料失败：' + messageOf(result));
      return null;
    }

    const data = result.data || {};
    if (needLog) {
      const bits = [];
      for (const key of ['nickname', 'nick_name', 'integral', 'points', 'score']) {
        if (data[key] !== undefined && data[key] !== '') bits.push(key + '=' + data[key]);
      }
      this.a.ctx.log.info('会员：' + (bits.join(' ') || short(data, 120)));
    }
    return data;
  }

  async ensureLogin() {
    const cached = await this.loadCache();
    if (cached) {
      if (await this.queryUser(false)) {
        this.a.ctx.log.info('使用缓存 token');
        return;
      }
      this.a.ctx.log.info('缓存 token 失效，重新登录');
      await this.clearCache();
    }
    await this.login();
  }

  async sign(retry = true) {
    const result = await this.request(EP_SIGN);
    if (isOk(result)) {
      return { ok: true, alreadyDone: false, message: '签到成功' };
    }

    const message = messageOf(result);
    if (isAlreadyDone(message)) {
      return { ok: true, alreadyDone: true, message: '今日已签到（' + message + '）' };
    }

    if (isAuthError(message)) {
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
    await this.ensureLogin();
    const before = await this.queryUser();
    const result = await this.sign();
    const after = (await this.queryUser(false)) || before;
    const balance = pointsOf(after);
    return {
      ...result,
      balance,
      nickname: (after && (after.nickname || after.nick_name)) || '',
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new QutaokaTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired('趣淘卡需要先在小程序注册/绑定：' + error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('趣淘卡登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '趣淘卡每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: { balance, nickname: result.nickname || null },
    };
  },
  QutaokaTask,
  __test: { form, isAlreadyDone, isAuthError, isOk, messageOf, numeric, pointsOf },
};
