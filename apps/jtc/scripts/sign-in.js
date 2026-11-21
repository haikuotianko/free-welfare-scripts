'use strict';

/**
 * 捷停车小程序静默登录 + 每日签到。
 *
 * 迁移自青龙脚本 jtc.js，保留原协议：
 *   - POST https://www.jslife.com.cn/wxhttp/weixin/xcx/get_openid_by_code?t=<ts>
 *         {code, userType:"WX_XCX_JTC", appId}
 *   - 从 JWT 的 sub 中解析 userId
 *   - POST /base-gateway/integral/v2/sign-in-task/query
 *   - POST /base-gateway/integral/v2/task/receive
 *   - 业务成功：resultCode == "0" 或 success；已签/已领文案视为已完成
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx24b70f0ad2a9a89a';
const APP_VERSION = '312';
const TOKEN_URL = 'https://www.jslife.com.cn/wxhttp/weixin/xcx/get_openid_by_code';
const API_BASE = 'https://sytgate.jslife.com.cn';
const PLATFORM_TYPE = 'WX_XCX_JTC';
const CACHE_TTL_SECONDS = 7 * 86400;
const PAGE_REFERER = `https://servicewechat.com/${MINI_APP_ID}/${APP_VERSION}/page-frame.html`;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

const EP_SIGN_QUERY = '/base-gateway/integral/v2/sign-in-task/query';
const EP_TASK_RECEIVE = '/base-gateway/integral/v2/task/receive';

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

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 解 JWT 的 sub（一个 JSON 字符串）里的 userId。 */
function userIdFromJwt(token) {
  try {
    let payload = String(token).split('.')[1];
    if (!payload) return '';
    payload += '='.repeat((4 - (payload.length % 4)) % 4);
    const json = JSON.parse(
      Buffer.from(
        payload.replace(/-/g, '+').replace(/_/g, '/'),
        'base64',
      ).toString('utf8'),
    );
    const sub =
      typeof json.sub === 'string' ? JSON.parse(json.sub) : json.sub || {};
    return String(sub.userId || json.userId || '');
  } catch (error) {
    return '';
  }
}

/** 保留原脚本对响应 JSON 文本的宽泛鉴权失效判断。 */
function isAuthFailure(response) {
  let text = '';
  try {
    text = JSON.stringify(response);
  } catch (error) {
    text = String(response || '');
  }
  return /(未登录|token|登录失效|鉴权|unauthorized|401)/i.test(text);
}

class JtcTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.userId = '';
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const response = await this.a.request({
      method: 'POST',
      url: TOKEN_URL,
      query: { t: Date.now() },
      headers: {
        Host: 'www.jslife.com.cn',
        applicationVersion: '1.0.1',
        'User-Agent': USER_AGENT,
        xweb_xhr: '1',
        'Content-Type': 'application/json;charset=UTF-8',
        Accept: '*/*',
        Referer: PAGE_REFERER,
      },
      body: {
        code,
        userType: PLATFORM_TYPE,
        appId: MINI_APP_ID,
      },
      timeoutMs: 20000,
    });

    const data = response.data || {};
    const loginMessage = String(data.message || data.msg || '');
    const resultCode =
      data.resultCode === undefined || data.resultCode === null
        ? 'unknown'
        : String(data.resultCode);
    this.token = String(
      (data.obj && data.obj.token) || (data.data && data.data.token) || '',
    );
    if (!this.token) {
      throw new ApiError(
        '登录失败：' + (loginMessage || `resultCode=${resultCode}`),
        data.resultCode,
        response.status,
      );
    }
    this.userId = userIdFromJwt(this.token);
    if (!this.userId) {
      throw new ApiError(
        `登录 token 未解析出 userId（resultCode=${resultCode}）`,
        data.resultCode,
        response.status,
      );
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async api(apiPath, body) {
    const response = await this.a.request({
      method: 'POST',
      url: API_BASE + apiPath,
      headers: {
        'User-Agent': USER_AGENT,
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        Referer: PAGE_REFERER,
      },
      body: body || {},
      timeoutMs: 20000,
    });
    return response.data || {};
  }

  async sign(retry = true) {
    const query = await this.api(EP_SIGN_QUERY, {
      userId: this.userId,
      platformType: PLATFORM_TYPE,
    });

    if (isAuthFailure(query)) {
      if (retry) {
        this.a.ctx.log.info('会话失效，重新登录后重试');
        this.token = '';
        this.userId = '';
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      throw new SessionExpiredError(
        String(query.message || query.msg || '') ||
          `resultCode=${query.resultCode === undefined ? 'unknown' : query.resultCode}`,
      );
    }

    const queryData = query.obj || query.data || {};
    if (
      queryData.todaySigned === true ||
      queryData.signed === true ||
      queryData.isSign === true
    ) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到',
        data: { earned: null },
      };
    }

    const result = await this.api(EP_TASK_RECEIVE, {
      userId: this.userId,
      taskNo: 'T00',
      reqSource: PLATFORM_TYPE,
      platformType: PLATFORM_TYPE,
      osType: 'WINDOWS',
      token: this.token,
    });
    const message =
      result.message ||
      result.msg ||
      `resultCode=${result.resultCode === undefined ? 'unknown' : result.resultCode}`;

    if (String(result.resultCode) === '0' || result.success) {
      const payload = result.obj || result.data || {};
      const earned = numeric(payload.point || payload.integral);
      return {
        ok: true,
        alreadyDone: false,
        message:
          '签到成功' + (earned === null ? '' : `，积分+${earned}`),
        data: { earned },
      };
    }

    if (/已签|已领|签到过|重复|已完成/.test(String(message))) {
      return {
        ok: true,
        alreadyDone: true,
        message: `今日已签到（${message}）`,
        data: { earned: null },
      };
    }

    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败：' + message,
      data: { resultCode: result.resultCode, message },
    };
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || typeof cached !== 'object' || !cached.token || !cached.userId) {
      return false;
    }
    this.token = String(cached.token);
    this.userId = String(cached.userId);
    return true;
  }

  async saveCache() {
    if (!this.token || !this.userId) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        userId: this.userId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.userId = '';
    await this.a.cacheDelete('auth');
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
    } else {
      await this.login();
    }
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new JtcTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const earned =
      result.data && typeof result.data.earned === 'number'
        ? result.data.earned
        : null;
    const metrics = {};
    if (earned !== null) metrics.earned = earned;

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: Object.keys(metrics).length ? metrics : undefined,
      data: result.data,
    };
  },
  JtcTask,
  __test: { userIdFromJwt, isAuthFailure, numeric },
};
