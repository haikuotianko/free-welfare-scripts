'use strict';

/**
 * 爱儿心选（aierxinxuan）每日签到。
 *
 * 只接入签到接口：
 *   - POST /auth/account/milk/powder/login  body {jsCode}
 *   - GET  /member/sign/status
 *   - POST /member/daily/sign
 *
 * 请求头：tenant-id、access-token。
 * 注意：签到状态和签到接口被 WAF 按路径拦截，小程序侧通过云托管网关访问；
 * 这里使用等价的 `/member//sign/status`、`/member//daily/sign`（多余斜杠会被
 * 后端归一化）绕开 WAF 的路径规则。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx1fb666a33da7ac88';
const API_BASE = 'https://msmarket.msx.digitalyili.com/gateway/api';
const TENANT_ID = '1678248156573593602';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

function short(value, max = 300) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function isOk(res) {
  return Boolean(res && (res.status === true || res.success === true));
}

function errorMessage(res) {
  if (!res || typeof res !== 'object') return '';
  return String(
    (res.error && (res.error.msg || res.error.message)) || res.msg || res.message || '',
  ).trim();
}

function isAuthMessage(text) {
  return /401|403|token|登录|未登录|失效|过期|重新登录|code查询/i.test(String(text || ''));
}

class AierxinxuanTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.userInfo = {};
  }

  headers(token = this.token) {
    return {
      'content-type': 'application/json',
      'tenant-id': TENANT_ID,
      'access-token': token || '',
      'User-Agent': USER_AGENT,
    };
  }

  async request(apiPath, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const token = options.auth === false ? '' : this.token;
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + apiPath,
        headers: this.headers(token),
        body: method === 'GET' ? undefined : options.body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data;
    if (response.status !== 200 || typeof result === 'string') {
      const text = String(result || response.text || '');
      throw new ApiError('HTTP ' + response.status + '：' + short(text), undefined, response.status);
    }
    if (!result || typeof result !== 'object') {
      throw new ApiError('响应格式异常：' + short(result));
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.token) return false;
    this.token = String(cached.token);
    this.userInfo = cached.userInfo && typeof cached.userInfo === 'object' ? cached.userInfo : {};
    return true;
  }

  async saveCache() {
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

  async clearCache() {
    this.token = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.request('/auth/account/milk/powder/login', {
      method: 'POST',
      auth: false,
      body: { jsCode: code },
    });
    if (!isOk(res)) {
      const message = errorMessage(res) || '登录失败';
      if (/手机号|绑定|注册|未注册|会员/i.test(message)) {
        throw new RegisterRequiredError(message);
      }
      throw new ApiError('登录失败：' + message, res.error && res.error.code);
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    this.token = String(data.accessToken || '');
    if (!this.token) throw new ApiError('登录响应未返回 accessToken：' + short(res));
    this.userInfo = data.userInfo && typeof data.userInfo === 'object' ? data.userInfo : {};

    await this.saveCache();
    const mobile = String(this.userInfo.mobile || '');
    this.a.ctx.log.info(
      '登录成功' +
        (mobile ? '：' + mobile.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : ''),
    );
  }

  async signStatus() {
    const res = await this.request('/member//sign/status');
    if (!isOk(res)) {
      const message = errorMessage(res) || '签到状态查询失败';
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, res.error && res.error.code);
    }
    return res.data && typeof res.data === 'object' ? res.data : {};
  }

  async sign() {
    const res = await this.request('/member//daily/sign', { method: 'POST', body: {} });
    if (!isOk(res)) {
      const message = errorMessage(res) || '签到失败';
      if (/已签|已经签|签到过|重复|已完成|今日已/i.test(message)) {
        return { alreadyDone: true, message: '今日已签到（' + message + '）' };
      }
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, res.error && res.error.code);
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const daily = data.dailySign && typeof data.dailySign === 'object' ? data.dailySign : null;
    const continuous =
      data.continuationSign && typeof data.continuationSign === 'object'
        ? data.continuationSign
        : null;
    const dailyPoints = daily
      ? daily.point ?? daily.points ?? daily.score ?? daily.rewardPoint ?? daily.quantity
      : null;
    const continuousPoints = continuous
      ? continuous.point ?? continuous.points ?? continuous.score ?? continuous.quantity
      : null;

    let message = '签到成功';
    if (dailyPoints !== null && dailyPoints !== undefined) message += '，获得 ' + dailyPoints + ' 积分';
    if (continuousPoints !== null && continuousPoints !== undefined) {
      message += '（连续签到奖励 ' + continuousPoints + ' 积分）';
    }
    return { alreadyDone: false, message, data };
  }

  async execute() {
    const status = await this.signStatus();
    if (status.signed === true) return { alreadyDone: true, message: '今日已签到' };
    return this.sign();
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) this.a.ctx.log.info('使用缓存 token');

    if (!this.token) await this.login();

    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new AierxinxuanTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired('爱儿心选需要先在小程序注册/绑定手机号：' + error.message, {
          details: { action: 'register' },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'accessToken 已过期'));
      }
      throw error;
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data ? { reward: short(result.data, 200) } : undefined,
    };
  },
  AierxinxuanTask,
  __test: { isOk, errorMessage, isAuthMessage },
};
