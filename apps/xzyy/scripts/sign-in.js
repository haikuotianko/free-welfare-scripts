'use strict';

/**
 * 小紫有约（xzyy）每日签到。
 *
 * 迁移自青龙脚本 xzyy.js：
 *   - GET  /api/platform/wechatAuthenticate?code&channelCode&siteId&deviceHash
 *          -> success && status==200，data.sessionId；后续 Cookie: SESSION=<id>
 *          -> msg「请用手机号登录完善用户信息」= 该微信号未做手机号注册
 *   - POST /api/mobile/eShop/eshopVipUser/getUserInfo (form siteId)
 *          -> status==200，data.phone / data.balance；401=未登录/未注册
 *   - POST /api/mobile/activity-v2/activity/launchByValidater (json {actCode,siteId})
 *          -> status==200 成功；status==412 且含「已完成签到」= 已签
 *   - actCode 按月生成候选 SG{YY}{上月}{0-9} 逐个探测，每月缓存（原脚本机制）。
 *
 * 原脚本没有手机号注册接口，未注册时抛
 * ctx.manualRequired(..., { details: { action: 'register' } })。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx3db193ecdebd3fea';
const BASE = 'https://sxkyziqidonglai.cn';
const CHANNEL_CODE = 'WXjxriol8e8293wezu';
const DEVICE_HASH = 'lkmtJuKGKQ0_S6Oem6ZIv3YoiHYGgoMf';
const SITE_ID = 'SITE_33254242630091515087';
const API_WX_AUTH = '/api/platform/wechatAuthenticate';
const API_USER_INFO = '/api/mobile/eShop/eshopVipUser/getUserInfo';
const API_SIGN = '/api/mobile/activity-v2/activity/launchByValidater';
const CACHE_TTL_SECONDS = 7 * 86400;
const ACTCODE_TTL_SECONDS = 35 * 86400;
const ACCEPTED_STATUS = [200, 201, 202, 204, 400, 401, 403, 404, 405, 409, 412, 422, 429, 500, 502, 503, 504];
const UA =
  'Mozilla/5.0 (Linux; Android 12; wv) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Version/4.0 Chrome/146.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.5 MiniProgramEnv/android';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 该微信号还没有完成小紫有约的手机号注册。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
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

function isRegisterMessage(text) {
  return /请用手机号登录|完善用户信息/.test(String(text || ''));
}

/** actCode 候选：SG + 两位年 + 上个月 + 0..9（原脚本机制）。 */
function generateCandidates(date) {
  const now = date || new Date();
  let month = now.getMonth(); // 0..11，正好是「当前月 - 1」的月份数
  let year = now.getFullYear();
  if (month === 0) {
    month = 12;
    year -= 1;
  }
  const y2 = String(year % 100).padStart(2, '0');
  return Array.from({ length: 10 }, (_, index) => 'SG' + y2 + month + index);
}

function monthKey(date) {
  const now = date || new Date();
  return now.getFullYear() + '-' + (now.getMonth() + 1);
}

class XzyyTask {
  constructor(adapter) {
    this.a = adapter;
    this.session = '';
    this.unregistered = false;
    this.balance = null;
  }

  commonHeaders(extra = {}) {
    const headers = {
      'User-Agent': UA,
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      origin: BASE,
      referer:
        BASE + '/mall/personal?siteId=' + SITE_ID + '&channelCode=' + CHANNEL_CODE,
      'x-requested-with': 'com.tencent.mm',
      ...extra,
    };
    if (this.session) headers.cookie = 'SESSION=' + this.session;
    return headers;
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });

    let response;
    try {
      response = await this.a.request({
        method: 'GET',
        url: BASE + API_WX_AUTH,
        query: {
          code,
          channelCode: CHANNEL_CODE,
          siteId: SITE_ID,
          deviceHash: DEVICE_HASH,
        },
        headers: this.commonHeaders(),
        timeoutMs: 20000,
        acceptedStatus: ACCEPTED_STATUS,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const data = response.data || {};
    const message = String(data.msg || '');
    const sessionId = data.data && data.data.sessionId;
    if (!(data.success && Number(data.status) === 200) || !sessionId) {
      if (isRegisterMessage(message)) {
        throw new RegisterRequiredError(message);
      }
      throw new ApiError(
        '登录失败[' + response.status + ']：' + (message || short(data)),
        data.status,
        response.status,
      );
    }

    this.session = String(sessionId);
    this.unregistered = isRegisterMessage(message);
    await this.a.cacheSet(
      'auth',
      { session: this.session, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
    this.a.ctx.log.info(
      '登录成功' + (this.unregistered ? '（该微信号未做手机号注册）' : ''),
    );
  }

  async checkUser() {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE + API_USER_INFO,
        headers: {
          ...this.commonHeaders(),
          'content-type': 'application/x-www-form-urlencoded',
        },
        rawBody: 'siteId=' + encodeURIComponent(SITE_ID),
        timeoutMs: 20000,
        acceptedStatus: ACCEPTED_STATUS,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (Number(result.status) === 200) {
      const data = result.data && typeof result.data === 'object' ? result.data : {};
      return {
        ok: true,
        phone: data.phone,
        balance: numeric(data.balance),
        raw: data,
      };
    }
    return {
      ok: false,
      status: numeric(result.status),
      msg: String(result.msg || ''),
      raw: result,
    };
  }

  async trySign(actCode) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE + API_SIGN,
        headers: this.commonHeaders(),
        body: { actCode, siteId: SITE_ID },
        timeoutMs: 20000,
        acceptedStatus: ACCEPTED_STATUS,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    const status = numeric(result.status);
    const message = String(result.msg || '');
    if (result.success || status === 200) {
      return { done: true, already: false, status, msg: message, raw: result };
    }
    if (status === 412 && /已完成签到/.test(message)) {
      return { done: true, already: true, status, msg: message, raw: result };
    }
    return { done: false, status, msg: message, raw: result };
  }

  /** 取本月缓存的 actCode，没有则用候选逐个探测。 */
  async resolveActCodeAndSign() {
    const key = monthKey();
    const cached = await this.a.cacheGet('actcode', null);
    if (cached && cached.month === key && cached.actCode) {
      const cachedResult = await this.trySign(String(cached.actCode));
      if (cachedResult.done) return cachedResult;
      if (cachedResult.status === 401) return cachedResult;
      this.a.ctx.log.info('缓存的 actCode 失效，重新探测');
    }

    const candidates = generateCandidates();
    this.a.ctx.log.info(
      '探测 actCode（' + candidates[0] + '..' + candidates[candidates.length - 1] + '）',
    );

    let last = null;
    for (const actCode of candidates) {
      const result = await this.trySign(actCode);
      last = result;
      if (result.done) {
        await this.a.cacheSet(
          'actcode',
          { month: key, actCode },
          ACTCODE_TTL_SECONDS,
        );
        return result;
      }
      // 身份校验失败=账号未注册，无需继续探测。
      if (result.status === 401) return result;
      await this.a.sleep(1200 + Math.floor(Math.random() * 800));
    }

    return {
      done: false,
      status: last && last.status,
      msg: (last && last.msg) || '未找到有效 actCode',
      raw: last && last.raw,
    };
  }

  async sign() {
    const user = await this.checkUser();
    if (!user.ok || this.unregistered) {
      if (this.unregistered) {
        throw new RegisterRequiredError(
          '登录提示需要用手机号完善用户信息，请先在小程序内完成手机号登录',
        );
      }
      throw new RegisterRequiredError(
        '读取会员信息失败（' + (user.msg || user.status || '未登录') + '），该微信号可能未完成手机号注册',
      );
    }
    this.balance = user.balance;

    const result = await this.resolveActCodeAndSign();
    if (result.done && result.already) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + result.msg + '）',
        data: { status: result.status, msg: result.msg },
      };
    }
    if (result.done) {
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (result.msg ? '：' + result.msg : ''),
        data: { status: result.status, msg: result.msg },
      };
    }
    if (result.status === 401) {
      throw new RegisterRequiredError(
        '身份校验失败（' + (result.msg || '401') + '），该微信号可能未完成注册',
      );
    }
    return {
      ok: false,
      message: '签到失败：' + (result.msg || '未知错误'),
      data: { status: result.status, msg: result.msg },
    };
  }

  async ensureLogin() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.session) {
      this.session = String(cached.session);
      const user = await this.checkUser();
      if (user.ok) {
        this.a.ctx.log.info('使用缓存 session');
        return;
      }
      this.a.ctx.log.info('缓存 session 失效，重新登录');
      this.session = '';
      await this.a.cacheDelete('auth');
    }
    if (!this.session) await this.login();
  }

  async run() {
    await this.ensureLogin();
    const result = await this.sign();

    let balance = this.balance;
    if (result.ok) {
      try {
        const latest = await this.checkUser();
        if (latest.ok) balance = latest.balance;
      } catch (error) {
        this.a.ctx.log.warn('签到后查询会员信息失败：' + (error.message || error));
      }
    }

    return { ...result, points: balance };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new XzyyTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '该微信号还没在小紫有约完成手机号注册，请先在小程序里手机号登录一次：' +
            (error.message || ''),
          { details: { action: 'register' } },
        );
      }
      throw error;
    }

    const points = numeric(result.points);
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: false,
        rulesText: '小紫有约签到活动积分/余额，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points === null ? undefined : { pointsAfter: points },
      data: result.data,
    };
  },
  XzyyTask,
  __test: { generateCandidates, monthKey, numeric, isRegisterMessage },
};
