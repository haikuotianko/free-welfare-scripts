'use strict';

/**
 * 玛氏宠享会小程序每日签到。
 *
 * 迁移自青龙脚本 mscxh.js：
 *   - POST /index.php?r=api/passport/login：code 静默登录，参数同时放 query 和 form
 *   - GET  /index.php?r=api/user/member：积分余额 data.user_info.integral
 *   - GET  /index.php?r=api/integralmall/integralmall/register&type=1：签到
 *
 * 签名（GET/POST 通用）：business 参数按 key 升序拼成 k=v&k=v，末尾接固定 salt，
 * md5 小写十六进制 => signature；signature 本身不参与签名串。
 * 公共参数：store_id=42、_version=2.8.9、_platform=wx、timestamp=秒级。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxd96d7e6249780c6a';
const HOST = 'petcare-consumer.marschina.com';
const API_URL = `https://${HOST}/index.php`;
const STORE_ID = '42';
const SIGN_SALT = 'GQWwdCoVdn7SXtdf';
const VERSION = '2.8.9';
const PLATFORM = 'wx';
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const UA =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 XWEB/1340129 MMWEBSDK/20240301 MMWEBID/9871 ' +
  'MicroMessenger/8.0.48.2580(0x28003036) WeChat/arm64 Weixin NetType/WIFI ' +
  'Language/zh_CN ABI/arm64 MiniProgramEnv/android';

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

/** 微信号尚未注册/授权会员。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

function short(value, max = 300) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function normalize(value) {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (error) {
      return { raw: value };
    }
  }
  return value || {};
}

function formEncode(object) {
  const params = new URLSearchParams();
  for (const key of Object.keys(object)) params.append(key, String(object[key]));
  return params.toString();
}

function codeOf(result) {
  for (const key of ['code', 'errno', 'status', 'ret', 'resultCode']) {
    if (result && result[key] !== undefined && result[key] !== null) return Number(result[key]);
  }
  return NaN;
}

function messageOf(result) {
  return String((result && (result.msg || result.message || result.errmsg || result.info)) || '');
}

function isAuthMessage(message) {
  return /token|登录|未授权|失效|过期|未登录|鉴权|重新登录/i.test(String(message || ''));
}

function isAuthError(result) {
  if (!result) return false;
  if ([401, 403].includes(codeOf(result))) return true;
  return isAuthMessage(messageOf(result));
}

function isAlreadySigned(message) {
  return /已签|签过|签到过|重复|已完成|明天|已经/.test(String(message || ''));
}

function isRegisterRequired(message) {
  return /请先授权|请授权|未注册|未绑定|绑定手机|完善.*信息|注册会员/.test(String(message || ''));
}

function isLoginUnregistered(message) {
  return /未注册|不存在|未绑定|请先|注册|激活/.test(String(message || ''));
}

class MscxhTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.nickname = '';
    this.balance = null;
    this.justLoggedIn = false;
  }

  /** 原脚本签名：sorted(k=v&...) + salt 后 md5（小写）；signature 不参与签名串。 */
  signParams(object) {
    const keys = Object.keys(object).sort();
    const base = keys.map((key) => `${key}=${object[key]}`).join('&');
    const signature = this.a.ctx.crypto.md5(base + SIGN_SALT);
    return { ...object, signature };
  }

  headers(isForm) {
    const headers = {
      'User-Agent': UA,
      authority: HOST,
      Accept: 'application/json, text/plain, */*',
    };
    if (isForm) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    return headers;
  }

  async get(businessParams) {
    const signed = this.signParams(businessParams);
    let response;
    try {
      response = await this.a.request({
        method: 'GET',
        url: API_URL,
        headers: this.headers(false),
        query: signed,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
    const result = normalize(response.data !== undefined ? response.data : response.text);
    if (response.status < 200 || response.status >= 300) {
      if (result && ('code' in result || 'msg' in result || 'message' in result)) return result;
      throw new ApiError(
        `HTTP ${response.status}：${short(response.data ?? response.text)}`,
        null,
        response.status,
      );
    }
    return result;
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const signed = this.signParams({
      store_id: STORE_ID,
      r: 'api/passport/login',
      code,
      type: 'p',
      login_first: '1',
      channel: 'default',
      timestamp: nowSeconds(),
      _version: VERSION,
      _platform: PLATFORM,
    });

    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_URL,
        headers: this.headers(true),
        query: signed,
        rawBody: formEncode(signed),
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('登录请求失败：' + (error.message || error), error.code, error.status);
    }

    const body = normalize(response.data !== undefined ? response.data : response.text);
    if (codeOf(body) === 0 && body.data && body.data.access_token) {
      this.token = String(body.data.access_token);
      this.nickname = String(body.data.nickname || '');
      this.justLoggedIn = true;
      await this.saveCache();
      this.a.ctx.log.info(`登录成功${this.nickname ? `（${this.nickname}）` : ''}`);
      return;
    }

    const message = messageOf(body);
    if (isLoginUnregistered(message)) {
      throw new RegisterRequiredError(message || '该微信号尚未注册玛氏宠享会会员');
    }
    throw new ApiError(
      `登录未返回 access_token：${message || short(body)}`,
      codeOf(body),
      response.status,
    );
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (!cached || !cached.token) return false;
    this.token = String(cached.token);
    this.nickname = String(cached.nickname || '');
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      CACHE_KEY,
      {
        token: this.token,
        nickname: this.nickname,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async ensureLogin() {
    if (this.token) return;
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 token');
      return;
    }
    await this.login();
  }

  baseParams(extra) {
    return {
      store_id: STORE_ID,
      access_token: this.token,
      timestamp: nowSeconds(),
      _version: VERSION,
      _platform: PLATFORM,
      ...(extra || {}),
    };
  }

  /** 积分查询；返回 { balance, authError }，失败不阻塞签到（与原脚本一致）。 */
  async queryPoints() {
    try {
      const result = await this.get(this.baseParams({ r: 'api/user/member', type: 'p' }));
      if (isAuthError(result)) return { balance: null, authError: true, result };
      if (codeOf(result) === 0 && result.data && result.data.user_info) {
        const balance = numeric(result.data.user_info.integral);
        if (balance !== null) this.a.ctx.log.info(`当前积分：${balance}`);
        return { balance, authError: false, result };
      }
      return { balance: null, authError: false, result };
    } catch (error) {
      const authError =
        [401, 403].includes(Number(error.status)) || isAuthMessage(error.message || error);
      return { balance: null, authError, error };
    }
  }

  async sign(retry = true) {
    const result = await this.get(
      this.baseParams({ r: 'api/integralmall/integralmall/register', type: 1 }),
    );

    if (codeOf(result) === 0) {
      const earned = numeric(result.data && result.data.integral);
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (earned === null ? '' : `，获得 ${earned} 积分`),
        earned,
      };
    }

    const message = messageOf(result) || short(result);
    if (isAlreadySigned(message)) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）` };
    }
    if (retry && isAuthMessage(message)) {
      this.a.ctx.log.info('会话失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      return this.sign(false);
    }
    if (isRegisterRequired(message)) {
      throw new RegisterRequiredError(message);
    }
    return {
      ok: false,
      alreadyDone: false,
      message: `签到失败：${message}`,
      code: codeOf(result),
    };
  }

  async run() {
    await this.ensureLogin();

    let points = await this.queryPoints();
    if (points.authError && !this.justLoggedIn) {
      this.a.ctx.log.info('token 失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      points = await this.queryPoints();
    }
    if (points.authError) {
      throw new SessionExpiredError('登录态失效，无法读取会员信息');
    }

    const result = await this.sign();
    const latest = await this.queryPoints();
    if (latest.authError) {
      this.a.ctx.log.warn('签到后查询积分失败，沿用签到前余额');
    }
    const balance = latest.balance !== null ? latest.balance : points.balance;

    return {
      ...result,
      balance,
      nickname: this.nickname || null,
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MscxhTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '玛氏宠享会签到/积分，具体以小程序页面为准',
      });
    }

    const metrics = {};
    if (balance !== null) metrics.pointsAfter = balance;
    if (typeof result.earned === 'number') metrics.earned = result.earned;

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: Object.keys(metrics).length ? metrics : undefined,
      data: {
        balance,
        nickname: result.nickname || null,
      },
      details: result.ok ? undefined : { code: result.code },
    };
  },
  MscxhTask,
  __test: {
    formEncode,
    codeOf,
    messageOf,
    isAuthMessage,
    isAlreadySigned,
    isRegisterRequired,
    isLoginUnregistered,
    normalize,
  },
};
