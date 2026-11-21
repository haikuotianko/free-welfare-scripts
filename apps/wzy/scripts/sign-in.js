'use strict';

/**
 * 喂自由（达能爱他美育儿中心）小程序静默登录 + 每日签到。
 *
 * 迁移自青龙脚本 wzy.js：
 *   - POST /auth/v1/miniapp/login                        code 换 access_token
 *   - POST /activity/v1/miniapp/sign/MGM_SIGN            查询签到状态
 *   - POST /activity/v1/miniapp/sign/sign/MGM_SIGN       每日签到
 *   - GET  /activity/v1/miniapp/credit/getUserCredit     查询自由金余额
 *
 * 网关头 x-ca-key / x-ca-signature-method / x-ca-timestamp 原样保留；
 * 原脚本的 x-ca-nonce 与 x-ca-signature 都为空，网关不校验 HMAC，未新增签名。
 *
 * 签到结果内层：data.code=10002 今日已签；data.code=200 且 data.value=1 签到成功；
 * data.code=10001 或 text 含“活动已结束”表示当前没有每日签到活动。
 * 原脚本没有注册接口，登录返回 openId 但无 token 时转人工注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx75813e4a771649e5';
const BASE_URL = 'https://phapi.nutriciaeln.com.cn';
const CA_KEY = '203753385';
const VERSION = '1.0';
const ACTIVITY_CODE = 'MGM_SIGN';
const PAGE_VERSION = '100';
const CACHE_TTL_SECONDS = 7 * 86400;
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.75(0x18004b2b) NetType/WIFI Language/zh_CN';

const EP_LOGIN = '/auth/v1/miniapp/login';
const EP_SIGN_DETAIL = '/activity/v1/miniapp/sign/' + ACTIVITY_CODE;
const EP_SIGN = '/activity/v1/miniapp/sign/sign/' + ACTIVITY_CODE;
const EP_CREDIT = '/activity/v1/miniapp/credit/getUserCredit';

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

/** 微信号未在喂自由注册会员，原脚本没有自动注册流程。 */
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
    /"(token|access_token|accessToken|authorization|refreshToken)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"',
  );
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 原脚本的登录态失效判定。 */
function isAuthErr(resp) {
  const code = Number(resp && resp.code);
  const msg = String((resp && (resp.msg || resp.message)) || '');
  if ([401, 403, 4001, 4003, 10401].includes(code)) return true;
  return /token|登录|未授权|失效|过期|未登录|鉴权|无效/i.test(msg);
}

/** 原脚本的未注册会员判定。 */
function needsRegister(message) {
  return /注册|未激活|会员|绑定/.test(String(message || ''));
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

class WeiZiYouTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.uuid = '';
  }

  headers() {
    const headers = {
      Host: 'phapi.nutriciaeln.com.cn',
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': UA,
      'x-ca-key': CA_KEY,
      'x-ca-signature-method': 'HmacSHA256',
      'x-ca-timestamp': String(Date.now()),
      'x-ca-nonce': '',
      'x-ca-signature': '',
      'x-ca-signature-headers': 'x-ca-timestamp,x-ca-key,x-ca-nonce,x-ca-signature-method',
      version: VERSION,
      web_id: '',
      deviceId: '',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
    };
    if (this.token) headers.Authorization = 'Bearer ' + this.token;
    return headers;
  }

  async request(method, apiPath, data) {
    const verb = String(method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method: verb,
        baseURL: BASE_URL,
        path: apiPath,
        headers: this.headers(),
        query: verb === 'GET' ? data || undefined : undefined,
        body: verb === 'POST' ? data || {} : undefined,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const raw = response.data !== undefined ? response.data : response.text;
    if (response.status !== 200 && !(raw && typeof raw === 'object')) {
      throw new ApiError(
        apiPath + ' HTTP ' + response.status + '：' + short(raw),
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
      this.uuid = String(cached.uuid || '');
      return true;
    }
    return false;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        uuid: this.uuid,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.uuid = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.request('POST', EP_LOGIN, { code, appid: MINI_APP_ID });
    const data = asObject(res.data);
    const token = String(data.access_token || data.accessToken || '');

    if (Number(res.code) === 200 && token) {
      this.token = token;
      this.uuid = String(data.uuid || '');
      await this.saveCache();
      this.a.ctx.log.info('登录成功');
      return;
    }

    // 有 openId/unionId 但无 access_token = 该微信号未在喂自由注册会员。
    const openId = data.openId || data.unionId;
    const message = String(res.msg || res.message || short(res));
    if (openId && !token) {
      throw new RegisterRequiredError('登录返回 openId 但无 token');
    }
    if (Number(res.code) !== 200 && /注册|未激活|会员|绑定|授权|未登录/.test(message)) {
      throw new RegisterRequiredError(message);
    }
    throw new ApiError('登录失败：' + message, res.code);
  }

  async getSignDetail() {
    return this.request('POST', EP_SIGN_DETAIL, {});
  }

  async doSign() {
    return this.request('POST', EP_SIGN, {});
  }

  async sign(retry = true) {
    // 先查状态（拿连续天数 + 今日是否已签）。
    const detail = await this.getSignDetail();
    if (Number(detail.code) !== 200) {
      if (retry && isAuthErr(detail)) {
        this.a.ctx.log.info('会话失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      const detailMessage = String(detail.msg || detail.message || short(detail));
      if (needsRegister(detailMessage)) {
        throw new RegisterRequiredError(detailMessage);
      }
      if (isAuthErr(detail)) {
        throw new SessionExpiredError(detailMessage);
      }
      // 状态查询失败不阻断，继续尝试直接签到。
      this.a.ctx.log.warn('签到状态查询失败（' + detailMessage + '），直接尝试签到');
    }

    const detailData = asObject(detail.data);
    const continueDays = detailData.continueDays;
    const signList = Array.isArray(detailData.signList) ? detailData.signList : [];
    const todaySigned =
      signList.length > 0 && signList[signList.length - 1].status === 1;
    if (todaySigned) {
      return {
        ok: true,
        alreadyDone: true,
        continueDays: continueDays ?? null,
        message:
          '今日已签到' +
          (continueDays !== undefined ? '，已连续 ' + continueDays + ' 天' : ''),
      };
    }

    const response = await this.doSign();
    const data = asObject(response.data);
    const innerCode = String(data.code);
    const text = String(data.text || '');

    if (Number(response.code) === 200) {
      if (
        innerCode === '10001' ||
        /活动已结束|活动不存在|活动未开始|暂未开始/.test(text)
      ) {
        return {
          ok: true,
          alreadyDone: false,
          noActivity: true,
          continueDays: continueDays ?? null,
          message:
            '当前无每日签到活动（' +
            (text || '活动已结束') +
            '）——喂自由已下线每日签到，改为一次性任务/邀请榜',
        };
      }
      if (innerCode === '10002') {
        return {
          ok: true,
          alreadyDone: true,
          continueDays: continueDays ?? null,
          message: '今日已签到（' + (text || '已签') + '）',
        };
      }
      if (innerCode === '200' && Number(data.value) === 1) {
        return {
          ok: true,
          alreadyDone: false,
          continueDays:
            continueDays === undefined ? null : Number(continueDays) + 1,
          message:
            '签到成功' +
            (text ? '：' + text : '') +
            (continueDays !== undefined
              ? '，已连续 ' + (Number(continueDays || 0) + 1) + ' 天'
              : ''),
        };
      }
      if (/成功|已签|签到过|重复/.test(text)) {
        return {
          ok: true,
          alreadyDone: /已签|签到过|重复/.test(text),
          continueDays: continueDays ?? null,
          message: '签到成功（' + text + '）',
        };
      }
      return {
        ok: false,
        errorCode: 'sign_unknown',
        continueDays: continueDays ?? null,
        message: '签到结果：' + (text || short(response)),
        details: response,
      };
    }

    const message = String(response.msg || response.message || short(response));
    if (/已签|签到过|重复|已完成/.test(message)) {
      return {
        ok: true,
        alreadyDone: true,
        continueDays: continueDays ?? null,
        message: '今日已签到（' + message + '）',
      };
    }
    if (retry && isAuthErr(response)) {
      this.a.ctx.log.info('会话失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      return this.sign(false);
    }
    if (isAuthErr(response)) {
      throw new SessionExpiredError(message);
    }
    return {
      ok: false,
      errorCode: 'sign_failed',
      continueDays: continueDays ?? null,
      message: '签到失败：' + message,
      details: response,
    };
  }

  /** 自由金查询是非致命步骤，失败不影响签到结果。 */
  async fetchCredit() {
    try {
      const res = await this.request('GET', EP_CREDIT, null);
      if (Number(res.code) === 200) {
        const credit = numeric(asObject(res.data).credit);
        if (credit !== null) {
          this.a.ctx.log.info('自由金余额：' + credit);
          return credit;
        }
      }
      this.a.ctx.log.warn('自由金查询失败：' + short(res));
    } catch (error) {
      this.a.ctx.log.warn('自由金查询失败，忽略：' + (error.message || error));
    }
    return null;
  }

  async run() {
    if (!(await this.loadCache())) {
      await this.login();
    } else {
      this.a.ctx.log.info('使用缓存 token');
    }
    const sign = await this.sign();
    const credit = await this.fetchCredit();
    return { ...sign, credit };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new WeiZiYouTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '喂自由账号未注册会员：' +
            error.message +
            '。该微信号还没有在喂自由注册会员，请先在小程序内登录/注册一次再重试',
          { details: { action: 'register', step: 'login' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const credit = numeric(result.credit);
    if (credit !== null) {
      await ctx.points.sync({
        balance: credit,
        estimated: false,
        rulesText: '自由金余额来自 /activity/v1/miniapp/credit/getUserCredit，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      errorCode: result.errorCode,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: credit === null ? undefined : { pointsAfter: credit },
      data: {
        credit,
        continueDays: result.continueDays ?? null,
        noActivity: result.noActivity === true,
      },
      details: result.ok ? undefined : result.details,
    };
  },
  WeiZiYouTask,
  __test: { isAuthErr, needsRegister, numeric, short },
};
