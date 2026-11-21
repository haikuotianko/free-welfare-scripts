'use strict';

/**
 * 劲友家小程序每日签到。
 *
 * 迁移自青龙脚本 jingyoujia.js，保留原接口、请求头和 AES 加密：
 *   - POST /login { code }                                    code 换 accessToken
 *   - GET  /app/jingyoujia/customer/detail                    校验登录态/会员资料
 *   - GET  /app/jingyoujia/customer/queryCustIntegral         查询积分
 *   - GET  /app/jingyoujia/taskContinuousRecord/findCheckTask 查询签到活动
 *   - GET  /app/jingyoujia/taskContinuousRecord/queryRecord?taskId= 查询连续签到状态
 *   - POST /app/jingyoujia/taskContinuousRecord               签到（body.v1 为 AES 密文）
 *   - POST /business/member/task/finish                       完成任务上报（best-effort）
 *
 * 成功码 200；签到 body 与小程序一致：
 *   v1 = base64(AES-128-ECB(JSON.stringify({ taskId }), 'Z0J7M480h6kppf67'))
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx10bc773e0851aedd';
const API_BASE = 'https://jjw.jingjiu.com/app-jingyoujia';
const PAGE_VERSION = '1052';
const AES_KEY = 'Z0J7M480h6kppf67';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效，需要重新取 code 登录。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 账号未注册/未绑定，需要人工注册。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

/** 签到被验证码/滑块拦截，需要人工处理。 */
class CaptchaRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CaptchaRequiredError';
  }
}

function isTokenError(message) {
  return /401|token|登录|授权|未登录|无效|过期/i.test(String(message || ''));
}

function isAlreadySigned(message) {
  return /已签到|重复|todayFinish/.test(String(message || ''));
}

function isCaptcha(message) {
  return /20230529|captcha|验证码|滑块/i.test(String(message || ''));
}

function isRegisterMessage(message) {
  return /注册|未注册|绑定|不存在|register/i.test(String(message || ''));
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function short(value, limit = 240) {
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

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** 青龙脚本的积分字段优先级。 */
function pickPoints(data) {
  if (typeof data === 'number') return Number.isFinite(data) ? data : null;
  const source = asObject(data);
  const fields = ['usableIntegral', 'integral', 'custIntegral', 'points'];
  for (const field of fields) {
    const value = numeric(source[field]);
    if (value !== null) return value;
  }
  return null;
}

class JingyoujiaTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.userInfo = {};
  }

  getHeaders(extra = {}) {
    return {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      appId: MINI_APP_ID,
      Authorization: this.token || 'none',
      ...extra,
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

  async request(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const notAuth = Boolean(options.notAuth);
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + (options.apiPath.startsWith('/') ? options.apiPath : '/' + options.apiPath),
        headers: this.getHeaders(notAuth ? { Authorization: 'none' } : {}),
        query: method === 'GET' ? options.params : undefined,
        body: method === 'GET' ? undefined : options.data || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = this.jsonOf(response);
    if (response.status !== 200) {
      const message = 'HTTP ' + response.status + '：' + short(result);
      if (!notAuth && (response.status === 401 || response.status === 403)) {
        throw new SessionExpiredError(message);
      }
      throw new ApiError(message, result && result.code, response.status);
    }
    if (!result || typeof result !== 'object') {
      throw new ApiError('响应不是 JSON：' + short(result), undefined, response.status);
    }
    if (Number(result.code) !== 200 && String(result.code) !== '200') {
      const message = String(result.msg || result.message || short(result));
      if (!notAuth && isTokenError(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, result.code, response.status);
    }
    return result.data;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.accessToken) return false;
    this.token = String(cached.accessToken);
    this.userInfo = asObject(cached.userInfo);
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        accessToken: this.token,
        userInfo: this.userInfo,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let data;
    try {
      data = await this.request({
        method: 'POST',
        apiPath: '/login',
        notAuth: true,
        data: { code },
      });
    } catch (error) {
      if (isRegisterMessage(error.message)) throw new RegisterRequiredError(error.message);
      throw error;
    }

    const source = asObject(data);
    const token = String(source.accessToken || '');
    if (!token) {
      if (isRegisterMessage(JSON.stringify(source))) {
        throw new RegisterRequiredError('登录响应未返回 accessToken：' + short(source));
      }
      throw new ApiError('登录响应未返回 accessToken：' + short(source));
    }

    this.token = token;
    this.userInfo = asObject(source.userInfo);
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async getCustomerDetails() {
    const data = await this.request({ apiPath: '/app/jingyoujia/customer/detail' });
    this.userInfo = asObject(data);
    await this.saveCache();
    this.a.ctx.log.info(
      '会员：' +
        (this.userInfo.nickName || this.userInfo.nickname || '未知') +
        ' ' +
        maskPhone(this.userInfo.mobile),
    );
    return this.userInfo;
  }

  async checkToken() {
    try {
      await this.getCustomerDetails();
      return true;
    } catch (error) {
      return false;
    }
  }

  async getIntegral() {
    try {
      const data = await this.request({ apiPath: '/app/jingyoujia/customer/queryCustIntegral' });
      const points = pickPoints(data);
      this.a.ctx.log.info('当前积分：' + (points === null ? short(data) : points));
      return points;
    } catch (error) {
      const message = String(error.message || error);
      if (error instanceof SessionExpiredError || isTokenError(message)) throw error;
      this.a.ctx.log.warn('查询积分失败：' + message);
      return null;
    }
  }

  async findCheckTask() {
    try {
      const data = await this.request({ apiPath: '/app/jingyoujia/taskContinuousRecord/findCheckTask' });
      if (!data || !data.id) {
        this.a.ctx.log.info('当前无签到活动');
        return null;
      }
      const start = String(data.startTime || '').slice(0, 10);
      const end = String(data.endTime || '').slice(0, 10);
      this.a.ctx.log.info(
        '签到活动：taskId=' + data.id + (start || end ? ' ' + start + '-' + end : ''),
      );
      return data;
    } catch (error) {
      const message = String(error.message || error);
      if (error instanceof SessionExpiredError || isTokenError(message)) throw error;
      this.a.ctx.log.warn('获取签到活动失败：' + message);
      return null;
    }
  }

  async queryRecord(taskId) {
    try {
      const data = await this.request({
        apiPath: '/app/jingyoujia/taskContinuousRecord/queryRecord',
        params: { taskId },
      });
      const record = asObject(data);
      this.a.ctx.log.info(
        '签到状态：连续' +
          (record.continuousNum ?? 0) +
          '天，今日' +
          (record.todayFinish ? '已签' : '未签'),
      );
      return record;
    } catch (error) {
      const message = String(error.message || error);
      if (error instanceof SessionExpiredError || isTokenError(message)) throw error;
      this.a.ctx.log.warn('查询签到状态失败：' + message);
      return {};
    }
  }

  async signIn(task, record) {
    if (!task || !task.id) {
      return { ok: true, alreadyDone: false, message: '当前无签到活动' };
    }
    if (record && record.todayFinish) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }

    const encrypted = this.a.ctx.crypto.aesEncrypt(
      JSON.stringify({ taskId: task.id }),
      AES_KEY,
      { mode: 'ecb', output: 'base64', keyEncoding: 'utf8' },
    );

    try {
      const data = await this.request({
        method: 'POST',
        apiPath: '/app/jingyoujia/taskContinuousRecord',
        data: { v1: encrypted },
      });
      const source = asObject(data);
      const integral = numeric(source.currentSignIntegral ?? source.integral);
      await this.finishTask();
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (integral === null ? '' : '，获得 ' + integral + ' 积分'),
        earned: integral,
        continuousDays: numeric(source.continuousNum),
      };
    } catch (error) {
      const message = String(error.message || error);
      if (isAlreadySigned(message)) {
        return { ok: true, alreadyDone: true, message: '今日已签到（' + message + '）' };
      }
      if (isCaptcha(message)) throw new CaptchaRequiredError(message);
      if (error instanceof SessionExpiredError || isTokenError(message)) {
        throw new SessionExpiredError(message);
      }
      return { ok: false, alreadyDone: false, message: '签到失败：' + message };
    }
  }

  /** 签到后完成任务上报，失败不影响签到。 */
  async finishTask() {
    try {
      await this.request({
        method: 'POST',
        apiPath: '/business/member/task/finish',
        data: { latitude: 0, longitude: 0, taskType: 1 },
      });
    } catch (error) {
      this.a.ctx.log.warn('完成任务上报失败：' + (error.message || error));
    }
  }

  async ensureSession() {
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 token');
      if (await this.checkToken()) return;
      this.a.ctx.log.info('缓存 token 失效，重新登录');
      await this.clearCache();
    }
    await this.login();
    await this.getCustomerDetails();
  }

  async withRelogin(fn) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RegisterRequiredError || error instanceof CaptchaRequiredError) throw error;
      if (!(error instanceof SessionExpiredError) && !isTokenError(error.message)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      await this.getCustomerDetails();
      return fn();
    }
  }

  async run() {
    await this.ensureSession();

    return this.withRelogin(async () => {
      const before = await this.getIntegral();
      const task = await this.findCheckTask();
      const record = task ? await this.queryRecord(task.id) : {};
      const sign = await this.signIn(task, record);
      const after = await this.getIntegral();
      return {
        ...sign,
        points: after === null ? before : after,
        nickname: this.userInfo.nickName || this.userInfo.nickname || '',
        mobile: this.userInfo.mobile || '',
      };
    });
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new JingyoujiaTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '劲友家账号未注册或未绑定：' + error.message + '。请先在小程序内完成注册后重试',
          { details: { action: 'register', step: 'login' } },
        );
      }
      if (error instanceof CaptchaRequiredError) {
        throw ctx.manualRequired(
          '劲友家签到需要验证码或滑块验证，请在小程序内手动签到：' + error.message,
          { details: { action: 'verify', step: 'signIn' } },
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
        rulesText: '劲友家每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points === null ? undefined : { pointsAfter: points },
      data: {
        balance: points,
        nickname: result.nickname || undefined,
        continuousDays: result.continuousDays ?? undefined,
        earned: result.earned ?? undefined,
      },
    };
  },
  JingyoujiaTask,
  __test: { isTokenError, isAlreadySigned, isCaptcha, pickPoints, numeric, maskPhone },
};
