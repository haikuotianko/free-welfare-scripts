'use strict';

/**
 * 所有女生（suoyounvsheng）每日签到。
 *
 * 只接入签到接口：
 *   - POST /identity/common/login           body {code, platform:"wx_app", businessLine:1}
 *   - POST /activity/wx/task/sign/signMsg   body {cardNo}
 *   - POST /activity/wx/task/sign/signIn    header {activityCode}
 *
 * 请求头：AccessToken。
 * 默认签到活动：D2L0T1T4，可用应用环境变量 activityCode 覆盖。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx7d1403fe84339669';
const API_BASE = 'https://7.wawo.cc/api';
const DEFAULT_ACTIVITY_CODE = 'D2L0T1T4';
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
  return Boolean(res && String(res.code) === '000');
}

function messageOf(res) {
  return String((res && (res.message || res.msg)) || '').trim();
}

function isAuthMessage(text) {
  return /401|403|token|登录|未登录|失效|过期|重新登录|授权/i.test(String(text || ''));
}

function isAlreadyDoneMessage(text) {
  return /已签|已经签|签到过|重复|已完成|今日已|上限/i.test(String(text || ''));
}

class SuoyounvshengTask {
  constructor(adapter, activityCode) {
    this.a = adapter;
    this.activityCode = String(activityCode || DEFAULT_ACTIVITY_CODE);
    this.token = '';
    this.cardNo = '';
    this.userInfo = {};
  }

  headers(extra) {
    return {
      'Content-Type': 'application/json',
      AccessToken: this.token || '',
      ...(extra || {}),
      'User-Agent': USER_AGENT,
    };
  }

  async request(apiPath, options = {}) {
    const method = String(options.method || 'POST').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + apiPath,
        headers: this.headers(options.headers),
        body: method === 'GET' ? undefined : options.body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data;
    if (response.status !== 200 || typeof result === 'string') {
      throw new ApiError(
        'HTTP ' + response.status + '：' + short(result || response.text),
        result && result.code,
        response.status,
      );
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
    this.cardNo = String(cached.cardNo || '');
    this.userInfo = cached.userInfo && typeof cached.userInfo === 'object' ? cached.userInfo : {};
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        cardNo: this.cardNo,
        userInfo: this.userInfo,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.cardNo = '';
    this.userInfo = {};
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.request('/identity/common/login', {
      body: { code, platform: 'wx_app', businessLine: 1 },
    });
    if (!isOk(res)) {
      const message = messageOf(res) || '登录失败';
      if (/手机号|绑定|注册|未注册|会员/i.test(message)) {
        throw new RegisterRequiredError(message);
      }
      throw new ApiError('登录失败：' + message, res.code);
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    this.token = String(data.accessToken || '');
    if (!this.token) throw new ApiError('登录响应未返回 accessToken：' + short(res));
    this.cardNo = String(data.cardNo || '');
    this.userInfo = data;
    if (!this.cardNo || this.cardNo === '0') {
      throw new RegisterRequiredError('登录成功但账号还没有会员卡号');
    }

    await this.saveCache();
    const phone = String(data.phoneNumber || data.phone || '');
    this.a.ctx.log.info(
      '登录成功' +
        (phone ? '：' + phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : ''),
    );
  }

  async signStatus() {
    const res = await this.request('/activity/wx/task/sign/signMsg', {
      body: { cardNo: this.cardNo },
    });
    if (!isOk(res)) {
      const message = messageOf(res) || '签到状态查询失败';
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, res.code);
    }
    return res.data && typeof res.data === 'object' ? res.data : {};
  }

  async sign() {
    const res = await this.request('/activity/wx/task/sign/signIn', {
      headers: { activityCode: this.activityCode },
      body: {},
    });
    if (!isOk(res)) {
      const message = messageOf(res) || '签到失败';
      if (isAlreadyDoneMessage(message)) {
        return { alreadyDone: true, message: '今日已签到（' + message + '）' };
      }
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, res.code);
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const reward = data.cumulativeSignReward || data.reward || data.rewardText;
    let message = '签到成功';
    if (typeof reward === 'string' && reward.trim()) message += '：' + reward.trim();
    return { alreadyDone: false, message, data };
  }

  async execute() {
    const status = await this.signStatus();
    if (Number(status.signed) === 1) return { alreadyDone: true, message: '今日已签到' };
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
    const activityCode = ctx.env.get('activityCode', DEFAULT_ACTIVITY_CODE);
    const task = new SuoyounvshengTask(adapter, activityCode);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired('所有女生需要先在小程序注册/绑定手机号：' + error.message, {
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
      data: result.data ? { reward: short(result.data, 300) } : undefined,
    };
  },
  SuoyounvshengTask,
  __test: { isOk, messageOf, isAuthMessage, isAlreadyDoneMessage },
};
