'use strict';

/**
 * 植白说小程序每日签到。
 *
 * 迁移自青龙脚本 zbs.js，接口与解包 wx6b6c5243359fe265 的请求层保持一致：
 *   - POST /demo/wx/auth/login_by_weixin { code, userInfo, shareUserId } → data.token
 *   - GET  /demo/wx/user/getUserIntegral?userId=       → data.integer
 *   - GET  /demo/wx/home/signDay?userId=               → data.isSign / signCount
 *   - GET  /demo/wx/home/sign?userId=                  → 签到（errno=0）
 *   - 鉴权头 X-Dts-Token；errno 501 视为登录失效
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx6b6c5243359fe265';
const API_BASE = 'https://www.kozbs.com/demo/wx/';
const PAGE_VERSION = '171';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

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

/** 501 是登录失效；753「无效用户」同样按失效处理，交给重新登录。 */
function isTokenError(error) {
  const code = Number(error && error.code);
  const message = String((error && error.message) || '');
  return (
    code === 501 ||
    code === 753 ||
    /token|登录|授权|未登录|失效|过期|无效用户/i.test(message)
  );
}

/** 签到接口重复/已签到的提示。 */
function isAlreadySigned(message) {
  return /已签到|已签|重复|今日已签/i.test(String(message || ''));
}

class ZbsTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.userInfo = {};
  }

  headers(extra = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Accept: '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      xweb_xhr: '1',
      ...extra,
    };
    if (this.token) headers['X-Dts-Token'] = this.token;
    return headers;
  }

  async request(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const data = options.data || {};
    const headers = this.headers();
    if (options.auth === false) delete headers['X-Dts-Token'];

    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + path,
        headers,
        query: method === 'GET' ? data : undefined,
        body: method === 'GET' ? undefined : data,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data && typeof response.data === 'object' ? response.data : {};
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result.errno,
        response.status,
      );
    }

    const errno = Number(result.errno);
    if (errno !== 0) {
      const error = new ApiError(
        (result.errno === undefined ? '' : String(result.errno)) +
          ' ' +
          (result.errmsg || result.message || JSON.stringify(result).slice(0, 200)).trim(),
        errno,
        response.status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result;
  }

  get userId() {
    return this.userInfo.userId || this.userInfo.id || 1;
  }

  async loadCachedToken() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.userInfo =
        cached.userInfo && typeof cached.userInfo === 'object' ? cached.userInfo : {};
      return true;
    }
    return false;
  }

  async saveToken() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        userInfo: this.userInfo,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearToken() {
    this.token = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request('auth/login_by_weixin', {
      method: 'POST',
      auth: false,
      data: { code, userInfo: {}, shareUserId: 1 },
    });
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    const token = data.token || '';
    if (!token) throw new ApiError('登录响应未返回 token');
    this.token = String(token);
    this.userInfo = data.userInfo && typeof data.userInfo === 'object' ? data.userInfo : {};
    await this.saveToken();
    this.a.ctx.log.info(
      '登录成功：' + (this.userInfo.nickname || this.userInfo.mobile || '用户' + this.userId),
    );
  }

  async getPoints() {
    const result = await this.request('user/getUserIntegral', {
      data: { userId: this.userId },
    });
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    return numeric(data.integer ?? data.integral ?? data.point);
  }

  async checkToken() {
    try {
      await this.getPoints();
      return true;
    } catch (error) {
      if (error instanceof SessionExpiredError) return false;
      throw error;
    }
  }

  async getSignStatus() {
    const result = await this.request('home/signDay', {
      data: { userId: this.userId },
    });
    return result.data && typeof result.data === 'object' ? result.data : {};
  }

  async sign() {
    try {
      await this.request('home/sign', {
        data: { userId: this.userId },
      });
      return { ok: true, alreadyDone: false, message: '签到成功' };
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      if (isAlreadySigned(error.message)) {
        return { ok: true, alreadyDone: true, message: '今日已签到' };
      }
      return { ok: false, alreadyDone: false, message: '签到失败：' + (error.message || error) };
    }
  }

  async runOnce() {
    const pointsBefore = await this.getPoints();
    const status = await this.getSignStatus();
    this.a.ctx.log.info(
      '签到状态：累计' +
        numeric(status.signCount) +
        '天，今日' +
        (status.isSign ? '已签' : '未签'),
    );
    if (status.isSign) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到',
        pointsBefore,
        pointsAfter: pointsBefore,
      };
    }

    const result = await this.sign();
    if (!result.ok) {
      return { ...result, pointsBefore, pointsAfter: pointsBefore };
    }

    const pointsAfter = await this.getPoints();
    const gain =
      pointsBefore !== null && pointsAfter !== null && pointsAfter > pointsBefore
        ? pointsAfter - pointsBefore
        : null;
    return {
      ok: true,
      alreadyDone: result.alreadyDone,
      message: result.message + (gain ? '，积分 +' + gain : ''),
      pointsBefore,
      pointsAfter,
    };
  }

  async run() {
    if (await this.loadCachedToken()) {
      this.a.ctx.log.info('使用缓存 token');
      if (!(await this.checkToken())) {
        this.a.ctx.log.info('缓存 token 失效，重新登录');
        await this.clearToken();
      }
    }
    if (!this.token) await this.login();

    try {
      return await this.runOnce();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearToken();
      await this.login();
      return this.runOnce();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new ZbsTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.pointsAfter === 'number' ? result.pointsAfter : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '植白说每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        balance === null
          ? undefined
          : {
              pointsBefore: result.pointsBefore ?? undefined,
              pointsAfter: balance,
            },
      data: {
        balance,
        nickname: task.userInfo.nickname || undefined,
      },
    };
  },
  ZbsTask,
  __test: { numeric, isTokenError, isAlreadySigned },
};
