'use strict';

/**
 * 旧衣小二小程序每日签到。
 *
 * 迁移自青龙脚本 jyxe.js，保留 form 编码与 body token 协议：
 *   - POST /api/login/wxMiniProgramOauth  form { code, phoneCode, token: NOAUTH_TOKEN }
 *   - POST /api/Person/index              form { token }
 *   - POST /api/Person/sign               form { token }
 *
 * 信封 { code, msg, time, token, data }，成功码 1000，1001 为业务失败。
 * token 不是请求头而是 body 参数；未登录时使用小程序写死的游客 token
 * wek2020123456788wek。登录必须带手机号授权 code（ctx.yyb.getPhoneAuth）。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

/**
 * 青龙 jyxe.js 的契约 AppID 是 wx426d52c8130b8559（host jiuyixiaoer.fzjingzhou.com）。
 * wx3f0209cc35a953a4 是同目录 jyk.js（旧衣客）的 AppID，不能用于取 jyxe 的 code。
 */
const MINI_APP_ID = 'wx426d52c8130b8559';
const API_BASE = 'https://jiuyixiaoer.fzjingzhou.com';
const NOAUTH_TOKEN = 'wek2020123456788wek';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

const EP_LOGIN = '/api/login/wxMiniProgramOauth';
const EP_INDEX = '/api/Person/index';
const EP_SIGN = '/api/Person/sign';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 缺少手机号授权或服务端拒绝，需要人工在小程序内完成注册/登录。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

const isOk = (result) => Number(result && result.code) === 1000;

function msgOf(result) {
  return String((result && (result.msg || result.message)) || short(result));
}

function isAlreadyDone(message) {
  return /已签|已经签|签到过|重复|已完成|already/i.test(String(message || ''));
}

function isAuthError(message) {
  return /登录|token|未授权|未登录|失效|过期|重新/i.test(String(message || ''));
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function formBody(data) {
  return Object.entries(data || {})
    .map(([key, value]) => key + '=' + encodeURIComponent(value === undefined || value === null ? '' : value))
    .join('&');
}

function short(value, limit = 200) {
  let text = '';
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (error) {
    text = String(value || '');
  }
  if (!text) return '';
  text = text.replace(
    /"(token|accessToken|refreshToken|authorization|phone|mobile)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"',
  );
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

class JyxeTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.personInfo = {};
  }

  headers() {
    return {
      'content-type': 'application/x-www-form-urlencoded',
      platform: 'MP-WEIXIN',
      Accept: 'application/json, text/plain, */*',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/0/page-frame.html',
      xweb_xhr: '1',
    };
  }

  jsonOf(response) {
    if (response.data && typeof response.data === 'object') return response.data;
    const text = String(response.text || response.data || '').trim();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      return null;
    }
  }

  async postForm(apiPath, body) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_BASE + apiPath,
        headers: this.headers(),
        rawBody: formBody(body),
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status !== 200) {
      const data = this.jsonOf(response);
      // 青龙脚本在非 200 且响应是对象时仍交给业务码判断。
      if (data && typeof data === 'object') return data;
      throw new ApiError(
        apiPath + ' HTTP ' + response.status + '：' + short(response.data),
        undefined,
        response.status,
      );
    }
    return this.jsonOf(response);
  }

  async getLoginCode() {
    return this.a.getCode({ appId: MINI_APP_ID });
  }

  /**
   * 手机号授权 code：青龙脚本走 wx_server /wx/getphonenumber，
   * 平台等价能力是 ctx.yyb.getPhoneAuth({ appId })。
   */
  async getPhoneAuthCode() {
    let auth;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegisterRequiredError('获取手机号授权失败：' + (error.message || error));
    }
    if (!auth) throw new RegisterRequiredError('YYB 未返回手机号授权数据');

    let nested = auth.data;
    if (typeof nested === 'string') {
      try {
        nested = JSON.parse(nested);
      } catch (error) {
        nested = null;
      }
    }
    const raw = asObject(auth.raw);
    const nestedObject = asObject(nested);
    const result = asObject(auth.result);
    const code = auth.code || auth.authCode || raw.code || nestedObject.code || result.code;
    if (!code || typeof code !== 'string') {
      throw new RegisterRequiredError('YYB 未返回手机号授权 code');
    }
    return code;
  }

  async login() {
    const code = await this.getLoginCode();
    const phoneCode = await this.getPhoneAuthCode();
    const response = await this.postForm(EP_LOGIN, {
      code,
      phoneCode,
      token: NOAUTH_TOKEN,
    });
    if (!isOk(response)) {
      const message = msgOf(response);
      if (/phoneCode|手机号|授权|注册|绑定/i.test(message)) {
        throw new RegisterRequiredError('登录失败：' + message);
      }
      throw new ApiError('登录失败：' + message, response && response.code);
    }

    const data = asObject(response.data);
    const token = String(data.token || '');
    if (!token) {
      throw new RegisterRequiredError('登录未返回 token：' + short(response));
    }

    this.token = token;
    this.personInfo = asObject(data.personInfo);
    await this.a.cacheSet(
      'auth',
      { token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
    this.a.ctx.log.info(
      '登录成功' + (this.personInfo.mobile ? '：' + maskPhone(this.personInfo.mobile) : ''),
    );
    return this.personInfo;
  }

  /** 读个人信息；会话失效返回 null。 */
  async personIndex(needLog = true) {
    const response = await this.postForm(EP_INDEX, { token: this.token });
    if (!isOk(response)) {
      const message = msgOf(response);
      if (needLog && !isAuthError(message)) {
        this.a.ctx.log.warn('读取个人信息失败：' + message);
      }
      return null;
    }
    const data = asObject(response && response.data);
    if (needLog) {
      this.a.ctx.log.info(
        '积分 ' +
          (data.score ?? '-') +
          '，加入 ' +
          (data.days ?? '-') +
          ' 天，今日签到次数 ' +
          (data.sign_in_num ?? '-'),
      );
    }
    return data;
  }

  async ensureLogin() {
    const cached = await this.a.cacheGet('auth', {});
    if (cached && cached.token) {
      this.token = String(cached.token);
      const data = await this.personIndex(false);
      if (data !== null) {
        this.a.ctx.log.info('使用缓存 token');
        return data;
      }
      this.a.ctx.log.info('缓存 token 失效，重新登录');
      this.token = '';
      await this.a.cacheDelete('auth');
    }
    return this.login();
  }

  async sign(pre) {
    let profile = pre;
    if (profile === null || profile === undefined) profile = await this.personIndex();
    if (profile === null) {
      this.a.ctx.log.warn('会话无效，签到跳过');
      return { ok: false, alreadyDone: false, message: '会话无效，签到跳过' };
    }

    const beforePoints = numeric(profile.score);
    if (Number(profile.sign_in_num || 0) > 0) {
      this.a.ctx.log.info('今日已签到');
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到',
        points: beforePoints,
        days: numeric(profile.days),
        signInNum: Number(profile.sign_in_num || 0),
      };
    }

    const response = await this.postForm(EP_SIGN, { token: this.token });
    if (isOk(response)) {
      this.a.ctx.log.info('签到成功');
      const latest = await this.personIndex(false);
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功',
        points: latest ? numeric(latest.score) : beforePoints,
        days: latest ? numeric(latest.days) : numeric(profile.days),
        signInNum:
          latest && latest.sign_in_num !== undefined
            ? Number(latest.sign_in_num)
            : Number(profile.sign_in_num || 0) + 1,
      };
    }

    const message = msgOf(response);
    if (isAlreadyDone(message)) {
      this.a.ctx.log.info('今日已签到（' + message + '）');
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + message + '）',
        points: beforePoints,
        days: numeric(profile.days),
        signInNum: Number(profile.sign_in_num || 0),
      };
    }

    if (isAuthError(message)) throw new SessionExpiredError(message);
    this.a.ctx.log.warn('签到失败：' + message);
    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败：' + message,
      points: beforePoints,
      details: short(response),
    };
  }

  async run() {
    const pre = await this.ensureLogin();
    const result = await this.sign(pre);

    let points = result.points;
    if (points === null || points === undefined) {
      const data = await this.personIndex(false);
      if (data) points = numeric(data.score);
    }

    return { ...result, points: points === undefined ? null : points };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new JyxeTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '旧衣小二登录需要手机号授权：' +
            error.message +
            '。请在小程序内完成手机号登录/注册后重试',
          { details: { action: 'register', step: 'phoneAuth' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const points = numeric(result.points);
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: false,
        rulesText: '旧衣小二每日签到获得的积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points === null ? undefined : { pointsAfter: points },
      data: {
        balance: points,
        days: result.days ?? undefined,
        signInNum: result.signInNum ?? undefined,
      },
      details: result.ok ? undefined : result.details,
    };
  },
  JyxeTask,
  __test: { isOk, msgOf, isAlreadyDone, isAuthError, formBody, numeric, maskPhone },
};
