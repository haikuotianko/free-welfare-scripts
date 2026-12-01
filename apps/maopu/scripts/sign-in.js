'use strict';

/**
 * 毛铺草本荟（毛铺草本酒）小程序每日签到。
 *
 * 迁移自青龙脚本 maopu.js：
 *   - POST /jp/api/loginauto：code + itime + isource 静默登录，token 裸值放 Authorization
 *   - POST /api/FlanSignInDaily/mains：签到状态 / 积分，不需要签名
 *   - POST /api/FlanSignInDaily/adds：签到，需要 apptime/appsign 签名
 *   - 信封 {code, data, message}，成功码 0；-1000 = 需先完善个人信息
 *
 * 签名细节（与原脚本一致）：
 *   - md5 输出大写十六进制
 *   - isource = md5(code + SALT_LOGIN)[0:16] + md5(code + itime + SALT_LOGIN)[-16:]
 *   - appsign = md5(apptime + 白名单参数拼接 + SALT_SIGN + token)[-10:]
 *
 * 注册/补资料已拆到 register.js：解包确认手机号授权走
 * /api/FlanUser/mobileUpdateByCode，资料完善走 /api/FlanUser/drakCheck3UserinfoCreate。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxefd0fe341e06b815';
const API_BASE = 'https://mpb.jingjiu.com/proxy-he';
const X_VERSION = '0.0.1';
const SALT_SIGN = 'DYSHJS^M&.YXZRGS';
const SALT_LOGIN = 'DI9ynKTdfWqF';
const NEED_PROFILE = -1000;
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const PAGE_VERSION = '318';
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 Mobile Safari/537.36 ' +
  'MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

const EP_LOGIN = '/jp/api/loginauto';
const EP_STATE = '/api/FlanSignInDaily/mains';
const EP_SIGN = '/api/FlanSignInDaily/adds';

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

/** 账号资料不完整（-1000），需要先在小程序完善个人信息。 */
class ProfileRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProfileRequiredError';
  }
}

function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 北京时间日期，格式 YYYY-MM-DD。 */
function today() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function isOk(result) {
  return Boolean(result) && Number(result.code) === 0;
}

function codeOf(result) {
  return Number(result && result.code);
}

function messageOf(result) {
  return String((result && (result.message || result.msg)) || short(result));
}

function isAlreadyDone(message) {
  return /已签|已经签|签到过|重复|已完成|already/i.test(String(message || ''));
}

function isAuthError(result) {
  return (
    /登录|token|未授权|未登录|失效|过期/i.test(messageOf(result)) || codeOf(result) === 401
  );
}

class MaopuTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.name = '';
    this.point = null;
    this.days = null;
    this.rule = '';
    this.justLoggedIn = false;
  }

  /** 原脚本的 md5 输出大写。 */
  md5Upper(value) {
    return this.a.ctx.crypto.md5(String(value)).toUpperCase();
  }

  headers(payload, { withAuth = true, signKeys = null } = {}) {
    const headers = {
      'content-type': 'application/json',
      'x-version': X_VERSION,
      Accept: 'application/json, text/plain, */*',
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      xweb_xhr: '1',
    };
    if (withAuth && this.token) headers.Authorization = this.token;
    if (signKeys && withAuth) {
      const apptime = Math.round(Date.now() / 1000);
      let joined = '';
      for (const key of Object.keys(payload)) {
        if (signKeys.includes(key)) joined += `${key}${payload[key]}`;
      }
      headers.apptime = String(apptime);
      headers.appsign = this.md5Upper(`${apptime}${joined}${SALT_SIGN}${this.token}`).slice(-10);
    }
    return headers;
  }

  async request(apiPath, { body = null, withAuth = true, signKeys = null } = {}) {
    const payload = body || {};
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_BASE + apiPath,
        headers: this.headers(payload, { withAuth, signKeys }),
        body: payload,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status !== 200) {
      // 原脚本：4xx/5xx 的 JSON 体仍交给业务判定。
      if (response.data && typeof response.data === 'object') return response.data;
      throw new ApiError(
        `${apiPath} HTTP ${response.status}: ${short(response.data ?? response.text)}`,
        null,
        response.status,
      );
    }
    return response.data;
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (!cached || !cached.token) return false;
    this.token = String(cached.token);
    this.name = String(cached.name || '');
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      CACHE_KEY,
      {
        token: this.token,
        name: this.name,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const itime = Math.floor(Date.now() / 1000);
    const isource =
      this.md5Upper(`${code}${SALT_LOGIN}`).slice(0, 16) +
      this.md5Upper(`${code}${itime}${SALT_LOGIN}`).slice(-16);

    const result = await this.request(EP_LOGIN, {
      withAuth: false,
      body: {
        code,
        unionid: '',
        user_id: '',
        user_sources: '0',
        system: {
          platform: 'android',
          system: 'Android 12',
          model: 'M2012K11AC',
          SDKVersion: '3.4.5',
        },
        itime,
        isource,
      },
    });

    if (!isOk(result)) {
      throw new ApiError(`登录失败：${messageOf(result)}`, codeOf(result));
    }
    const data = result.data || {};
    this.token = String(data.access_token || '');
    if (!this.token) {
      throw new ApiError(`登录未返回 access_token：${short(result)}`, codeOf(result));
    }
    this.name = String(data.name || '');
    this.justLoggedIn = true;
    await this.saveCache();
    this.a.ctx.log.info('登录成功' + (this.name ? `：${this.name}` : ''));
  }

  /** 返回 { signedToday, point, days }；状态接口失败返回 null（与原脚本一致）。 */
  async state(needLog = true) {
    const result = await this.request(EP_STATE, { body: {} });
    if (!isOk(result)) {
      if (needLog && !isAuthError(result)) {
        this.a.ctx.log.warn(`读取签到状态失败：${messageOf(result)}`);
      }
      return null;
    }
    const data = result.data || {};
    const flag = Number(data.sign_in_today);
    const info = {
      // 实测未签时 sign_in_today = -1；>0 视为今天已签
      signedToday: Number.isFinite(flag) && flag > 0,
      point: numeric((data.user || {}).point),
      days: numeric(data.sign_in_day_continue),
    };
    this.point = info.point;
    this.days = info.days;
    this.rule = String(data.rule || this.rule || '');
    if (needLog) {
      this.a.ctx.log.info(
        `积分 ${info.point === null ? '-' : info.point}，连签 ${
          info.days === null ? '-' : info.days
        } 天，今日${info.signedToday ? '已签' : '未签'}`,
      );
    }
    return info;
  }

  /** 缓存 token 优先，失效后重新登录。返回缓存校验得到的签到状态或 null。 */
  async ensureLogin() {
    const cached = await this.loadCache();
    if (cached) {
      const info = await this.state(false);
      if (info !== null) {
        this.a.ctx.log.info('使用缓存 token');
        return info;
      }
      this.a.ctx.log.info('缓存 token 失效，重新登录');
      await this.clearCache();
    }
    await this.login();
    return null;
  }

  async sign(info) {
    if (info === null || info === undefined) info = await this.state();
    if (info === null) {
      throw new SessionExpiredError('会话无效，无法读取签到状态');
    }
    if (info.signedToday) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }

    const date = today();
    const result = await this.request(EP_SIGN, {
      body: { date },
      signKeys: ['date'],
    });

    if (isOk(result)) {
      const data = result.data || {};
      const gained = numeric(data.point ?? data.points);
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (gained === null ? '' : `，+${gained} 积分`),
        earned: gained,
      };
    }

    const message = messageOf(result);
    if (isAlreadyDone(message)) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）` };
    }
    if (codeOf(result) === NEED_PROFILE) {
      throw new ProfileRequiredError(message || '完善个人信息后才能参与');
    }
    if (isAuthError(result)) {
      throw new SessionExpiredError(message || '登录态失效');
    }
    return { ok: false, alreadyDone: false, message: `签到失败：${message}`, code: codeOf(result) };
  }

  async doRun() {
    const cachedInfo = await this.ensureLogin();
    let info = cachedInfo === null ? await this.state() : cachedInfo;
    if (info === null) {
      if (!this.justLoggedIn) {
        this.a.ctx.log.info('登录态失效，重新登录');
        await this.clearCache();
        await this.login();
        info = await this.state();
      }
      if (info === null) throw new SessionExpiredError('登录后仍无法读取签到状态');
    }

    const result = await this.sign(info);
    const latest = await this.state();
    const balance =
      latest && latest.point !== null ? latest.point : this.point !== null ? this.point : null;
    const days = latest && latest.days !== null ? latest.days : this.days;

    return {
      ...result,
      balance,
      days,
      rule: this.rule || null,
      name: this.name || null,
    };
  }

  async run() {
    try {
      return await this.doRun();
    } catch (error) {
      if (!(error instanceof SessionExpiredError) || this.justLoggedIn) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.doRun();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MaopuTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof ProfileRequiredError) {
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
        rulesText: '毛铺草本荟每日签到积分，具体以小程序页面为准',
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
        days: typeof result.days === 'number' ? result.days : null,
        rule: result.rule,
        nickname: result.name,
      },
      details: result.ok ? undefined : { code: result.code },
    };
  },
  MaopuTask,
  ProfileRequiredError,
  SessionExpiredError,
  __test: { today, numeric, isOk, isAuthError, isAlreadyDone, short },
};
