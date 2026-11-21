'use strict';

/**
 * 汤星奇（汤星球）小程序静默登录 + 每日签到。
 *
 * 迁移自青龙脚本 txq.js：
 *   - POST /vip-api/auth/ma/login          code 换 token
 *   - POST /vip-api/sign/activity/detail   读取签到活动（activityId / signFlag）
 *   - POST /vip-api/sign/daily/create      每日签到
 *
 * 响应信封是两层的：{ success, data: { rspCode, rspMsg, result } }，
 * 业务成功码是字符串 "00"（不是 0 / 200），判定与取值都要先下钻到 data。
 * 所有请求都带 Authorization: <token>（裸 token，不加 Bearer）。
 *
 * 未注册会员时接口返回 rspCode=REGISTER_REQUIRED；原脚本没有注册接口，
 * 平台转 manualRequired，details.action = 'register'。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx9bb6d5ac457bd69d';
const BASE_URL = 'https://vip.by-health.com';
const API_PREFIX = '/vip-api';
const H5_REFERER = 'https://vip.by-health.com/web/vip-center-h5/';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

const EP_LOGIN = '/auth/ma/login';
const EP_SIGN_DETAIL = '/sign/activity/detail';
const EP_SIGN_CREATE = '/sign/daily/create';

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

/** 微信号未在汤星球注册会员，原脚本没有自动注册流程。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

/** 安全转对象。 */
function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** 截断日志/错误里的响应内容，并遮蔽 token。 */
function short(value, limit = 220) {
  let text = '';
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (error) {
    text = String(value || '');
  }
  if (!text) return '';
  text = text.replace(
    /"(token|authorization|accessToken|refreshToken)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"',
  );
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

/** 业务层永远在响应 body 的 data 里。 */
const businessOf = (body) => asObject(body && body.data);
const isOk = (body) => String(businessOf(body).rspCode) === '00';
const resultOf = (body) => asObject(businessOf(body).result);
const codeOf = (body) => String(businessOf(body).rspCode || '');
const msgOf = (body) =>
  String(businessOf(body).rspMsg || businessOf(body).rspCode || short(body));

/** 原脚本的重复签到判定。 */
function isAlreadyDone(text) {
  return /已签|已经签|签到过|重复|已完成|already/i.test(String(text || ''));
}

/** 原脚本的登录态失效判定。 */
function isAuthError(body) {
  return (
    /UNAUTHORIZED|TOKEN/i.test(codeOf(body)) ||
    /登录|未授权|未登录|失效|过期|重新/.test(msgOf(body))
  );
}

/** 原脚本的未注册会员判定。 */
function isNotRegistered(body) {
  return (
    /REGISTER_REQUIRED|NOT_REGIST/i.test(codeOf(body)) ||
    /未注册|请先注册|未成为会员/.test(msgOf(body))
  );
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 兼容平台按 JSON 解析失败、只留下 text 的情况。 */
function parseBody(response) {
  const data = response && response.data;
  if (data && typeof data === 'object') return data;
  const text = String((response && (response.data ?? response.text)) || '').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    return { raw: text.slice(0, 300) };
  }
}

class TangXingqiuTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.registerFlag = null;
  }

  headers(withAuth) {
    const headers = {
      'Content-Type': 'application/json;charset=utf-8',
      Accept: 'application/json, text/plain, */*',
      'User-Agent': USER_AGENT,
      Referer: H5_REFERER,
      xweb_xhr: '1',
    };
    if (withAuth && this.token) headers.Authorization = this.token;
    return headers;
  }

  async request(apiPath, body = {}, withAuth = true) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        baseURL: BASE_URL,
        path: API_PREFIX + apiPath,
        headers: this.headers(withAuth),
        body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
    if (response.status !== 200) {
      throw new ApiError(
        apiPath + ' HTTP ' + response.status + '：' + short(parseBody(response)),
        undefined,
        response.status,
      );
    }
    return parseBody(response);
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      return true;
    }
    return false;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.registerFlag = null;
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const body = await this.request(EP_LOGIN, { appId: MINI_APP_ID, code }, false);
    if (!isOk(body)) {
      throw new ApiError('登录失败：' + msgOf(body), codeOf(body));
    }
    const result = resultOf(body);
    this.token = String(result.token || '');
    this.registerFlag =
      result.registerFlag === undefined ? null : Number(result.registerFlag);
    if (!this.token) {
      throw new ApiError('登录未返回 token：' + short(body));
    }
    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功' + (this.registerFlag === 0 ? '（会员未注册）' : ''),
    );
  }

  /** 读签到活动详情：既验证会话，又发现 activityId 和今日是否签过。 */
  async signDetail(needLog = true) {
    const body = await this.request(EP_SIGN_DETAIL, {});
    if (!isOk(body)) {
      if (isNotRegistered(body)) return { notRegistered: true, msg: msgOf(body) };
      if (needLog) this.a.ctx.log.warn('读取签到活动失败：' + msgOf(body));
      return isAuthError(body)
        ? null
        : { failed: true, msg: msgOf(body), rspCode: codeOf(body) };
    }
    const result = resultOf(body);
    if (!result.activityId) {
      this.a.ctx.log.info('签到活动详情：' + short(result));
    }
    return {
      activityId: result.activityId,
      signed: Boolean(result.signFlag),
      statusFlag: result.statusFlag,
      startDate: result.startDate,
      accumulateDay: result.accumulateDay ?? result.continuousDay,
      remainingDay: result.remainingDay,
    };
  }

  async ensureLogin() {
    if (await this.loadCache()) {
      const probe = await this.signDetail(false);
      if (probe !== null) {
        this.a.ctx.log.info('使用缓存 token');
        return probe;
      }
      this.a.ctx.log.info('缓存 token 失效，重新登录');
      await this.clearCache();
    }
    await this.login();
    return null;
  }

  async sign(detail) {
    if (detail === null || detail === undefined) detail = await this.signDetail();
    if (detail === null) {
      throw new SessionExpiredError('会话无效');
    }
    if (detail.notRegistered) {
      throw new RegisterRequiredError(detail.msg);
    }
    if (detail.failed) {
      return {
        ok: false,
        errorCode: 'sign_detail_failed',
        message: '读取签到活动失败：' + detail.msg,
        details: { rspCode: detail.rspCode },
      };
    }
    if (!detail.activityId) {
      const inactive =
        detail.statusFlag === 0
          ? '签到活动未开始'
          : detail.statusFlag === 2
            ? '签到活动已结束'
            : '';
      return {
        ok: false,
        errorCode: 'activity_missing',
        message:
          (inactive || '签到活动详情里没有 activityId（活动可能未开始或已结束）') +
          '，不猜 id' +
          (detail.startDate ? '（开始日期：' + detail.startDate + '）' : ''),
        details: detail,
      };
    }
    if (detail.signed) {
      return {
        ok: true,
        alreadyDone: true,
        message:
          '今日已签到（活动 ' +
          detail.activityId +
          (detail.accumulateDay ? '，累计 ' + detail.accumulateDay + ' 天' : '') +
          '）',
        data: {
          activityId: detail.activityId,
          accumulateDay: detail.accumulateDay ?? null,
        },
      };
    }

    const body = await this.request(EP_SIGN_CREATE, { activityId: detail.activityId });
    if (isOk(body)) {
      const result = resultOf(body);
      const days = result.accumulateDay ?? result.continuousDay;
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (days ? '，累计 ' + days + ' 天' : ''),
        data: {
          activityId: detail.activityId,
          accumulateDay: days ?? null,
          rewardType: result.rewardType ?? null,
          undrawnFlag: result.undrawnFlag ?? null,
        },
      };
    }

    const message = msgOf(body);
    if (isAlreadyDone(message)) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + message + '）',
        data: { activityId: detail.activityId },
      };
    }
    if (isNotRegistered(body)) {
      throw new RegisterRequiredError(message);
    }
    if (isAuthError(body)) {
      throw new SessionExpiredError(message);
    }
    return {
      ok: false,
      errorCode: 'sign_failed',
      message: '签到失败：' + message,
      details: { rspCode: codeOf(body) },
    };
  }

  async run() {
    const detail = await this.ensureLogin();
    return this.sign(detail);
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TangXingqiuTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '汤星奇账号未注册会员：' +
            error.message +
            '。该微信号还没有在汤星球注册成会员（注册需要手机号），请先在小程序内注册一次再重试',
          { details: { action: 'register', step: 'sign_detail' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      errorCode: result.errorCode,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data,
      details: result.ok ? undefined : result.details,
    };
  },
  TangXingqiuTask,
  __test: {
    isOk,
    isAlreadyDone,
    isAuthError,
    isNotRegistered,
    numeric,
    short,
  },
};
