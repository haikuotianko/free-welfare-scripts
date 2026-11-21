'use strict';

/**
 * 途虎养车小程序静默登录 + 每日签到。
 *
 * 迁移自青龙脚本 thyc.js，保留原接口、请求头与成功码：
 *   - 登录 POST /cl-user-auth-login/login/authSilentSign { channel: 'WXAPP', code }
 *       -> code === 10000，data.userSession 为后续 Bearer token
 *   - 状态 POST /cl-common-api/api/member/getSignInInfo { channel: 'WXAPP' }
 *       -> code === 10000，data.signInStatus / data.userIntegral
 *   - 签到 POST /cl-common-api/api/dailyCheckIn/userCheckIn { channel: 'WXAPP' }
 *       -> code === 10000，data.rewardIntegral / data.continuousDays
 *
 * 鉴权：Authorization: Bearer <userSession>；无签名。
 * authSilentSign 通常会自动建号；未返回 userSession 时按未注册/未激活转人工。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx27d20205249c56a3';
const PAGE_VERSION = '1319';
const API_HOST = 'https://cl-gateway.tuhu.cn';
const OK_CODE = 10000;
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF';

const EP_LOGIN = '/cl-user-auth-login/login/authSilentSign';
const EP_SIGN_INFO = '/cl-common-api/api/member/getSignInInfo';
const EP_SIGN_SUBMIT = '/cl-common-api/api/dailyCheckIn/userCheckIn';
const TOKEN_MESSAGE_RE = /token|登录|未授权|失效|过期|未登录|鉴权|401/i;

/** 接口返回业务错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 微信号未注册/未激活途虎养车。 */
class NotRegisteredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'NotRegisteredError';
    this.details = details;
  }
}

function short(value, limit = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return !text ? '' : text.length > limit ? text.slice(0, limit) + '...' : text;
}

function asObject(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      return {};
    }
  }
  return value && typeof value === 'object' ? value : {};
}

function toInt(value) {
  const number = parseInt(value, 10);
  return Number.isFinite(number) ? number : 0;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function randomDigits(length) {
  let result = '';
  for (let index = 0; index < length; index += 1) {
    result += String(Math.floor(Math.random() * 10));
  }
  return result;
}

function messageOf(response) {
  const body = asObject(response);
  return body.message || body.msg || short(response);
}

class TuhuTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.nickname = '';
    this.distinctId = adapter.ctx.crypto.uuid();
    this.deviceId = Date.now() + '-' + randomDigits(7) + '-0f6cb850fc64da-24853921';
    this.fingerprint = 'sMPVY' + Math.floor(Date.now() / 1000) + 'QPV2wLVhl8f';
  }

  headers(withAuth) {
    const headers = {
      Host: 'cl-gateway.tuhu.cn',
      Connection: 'keep-alive',
      xweb_xhr: '1',
      distinct_id: this.distinctId,
      currentPage: 'memberMallPackage/pages/pointCenter/pointCenter',
      deviceId: this.deviceId,
      authType: 'oauth',
      api_level: '2',
      vehicleClass: 'CAR',
      channel: 'wechat-miniprogram',
      'Content-Type': 'application/json',
      fingerprint: this.fingerprint,
      'User-Agent': USER_AGENT,
      version: '7.62.8',
      Accept: '*/*',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      Referer:
        'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    if (withAuth && this.token) headers.Authorization = 'Bearer ' + this.token;
    return headers;
  }

  async request(apiPath, data, options = {}) {
    const withAuth = options.withAuth === undefined ? true : Boolean(options.withAuth);
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_HOST + apiPath,
        headers: this.headers(withAuth),
        body: data || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError(apiPath + ' 请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status !== 200) {
      if (response.data && typeof response.data === 'object') return response.data;
      throw new ApiError(apiPath + ' HTTP ' + response.status + '：' + short(response.data));
    }
    return response.data || {};
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || typeof cached !== 'object' || !cached.token) return false;
    this.token = String(cached.token);
    this.nickname = String(cached.nickname || '');
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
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
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    if (!code) throw new Error('YYB 未返回微信 code');

    const result = await this.request(
      EP_LOGIN,
      { channel: 'WXAPP', code },
      { withAuth: false },
    );
    const body = asObject(result);
    if (Number(body.code) !== OK_CODE) {
      const message = messageOf(body);
      if (/未注册|未激活|注册|register/i.test(message)) {
        throw new NotRegisteredError(
          '该微信号还未在途虎养车注册/激活，请先在小程序内登录一次：' + message,
          { action: 'register', step: 'authSilentSign' },
        );
      }
      throw new ApiError('登录失败：' + message, body.code);
    }

    const data = asObject(body.data);
    const token = String(data.userSession || '');
    if (!token) {
      throw new NotRegisteredError(
        '登录未返回 userSession，该微信号可能还未在途虎养车注册/激活，请先在小程序内登录一次',
        { action: 'register', step: 'authSilentSign' },
      );
    }

    this.token = token;
    this.nickname = String(data.nickName || data.nickname || '微信用户');
    await this.saveCache();
    this.a.ctx.log.info('登录成功（' + this.nickname + '）');
  }

  async ensureLogin() {
    if (this.token) return;
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 token');
      return;
    }
    await this.login();
  }

  async getSignInfo() {
    const response = await this.request(EP_SIGN_INFO, { channel: 'WXAPP' });
    const body = asObject(response);
    if (Number(body.code) !== OK_CODE) return { ok: false, res: body };

    const data = asObject(body.data);
    const balance = numeric(data.userIntegral);
    return {
      ok: true,
      signed: Boolean(data.signInStatus),
      integral: balance === null ? 0 : balance,
      balance,
      res: body,
    };
  }

  async submitSign() {
    const response = await this.request(EP_SIGN_SUBMIT, { channel: 'WXAPP' });
    const body = asObject(response);
    if (Number(body.code) === OK_CODE) {
      const data = asObject(body.data);
      return {
        ok: true,
        reward: toInt(data.rewardIntegral),
        days: toInt(data.continuousDays),
        res: body,
      };
    }
    return {
      ok: false,
      msg: body.message || body.msg || short(body),
      res: body,
    };
  }

  async sign(retry = true) {
    let info;
    try {
      info = await this.getSignInfo();
    } catch (error) {
      if (retry && TOKEN_MESSAGE_RE.test(String(error.message || error))) {
        this.a.ctx.log.info('会话失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      throw error;
    }

    if (!info.ok) {
      const message = info.res && (info.res.message || info.res.msg)
        ? info.res.message || info.res.msg
        : short(info.res);
      if (retry && TOKEN_MESSAGE_RE.test(String(message))) {
        this.a.ctx.log.info('会话失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      return {
        ok: false,
        alreadyDone: false,
        message: '查询签到状态失败：' + message,
        balance: null,
      };
    }

    if (info.signed) {
      this.a.ctx.log.info('今日已签到，当前积分 ' + info.integral);
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到，当前积分 ' + info.integral,
        balance: info.balance,
        estimated: false,
      };
    }

    this.a.ctx.log.info('未签到，当前积分 ' + info.integral + '，开始签到');
    const result = await this.submitSign();
    if (result.ok) {
      let balance = info.balance;
      let estimated = false;
      try {
        const latest = await this.getSignInfo();
        if (latest.ok && typeof latest.balance === 'number') {
          balance = latest.balance;
        } else if (typeof info.balance === 'number') {
          balance = info.balance + result.reward;
          estimated = true;
        }
      } catch (error) {
        this.a.ctx.log.warn('签到后积分查询失败：' + (error.message || error));
        if (typeof info.balance === 'number') {
          balance = info.balance + result.reward;
          estimated = true;
        }
      }

      this.a.ctx.log.info(
        '签到成功 +' + result.reward + ' 积分，连续签到 ' + result.days + ' 天',
      );
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功 +' + result.reward + ' 积分，连续签到 ' + result.days + ' 天',
        reward: result.reward,
        days: result.days,
        balance,
        estimated,
      };
    }

    if (/已签|签到过|重复|已完成/.test(String(result.msg))) {
      this.a.ctx.log.info('今日已签到（' + result.msg + '）');
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + result.msg + '）',
        balance: info.balance,
        estimated: false,
      };
    }

    this.a.ctx.log.warn('签到失败：' + result.msg);
    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败：' + result.msg,
      balance: info.balance,
      estimated: false,
    };
  }

  async run() {
    await this.ensureLogin();
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TuhuTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof NotRegisteredError) {
        throw ctx.manualRequired(error.message, {
          details: error.details || { action: 'register' },
        });
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: Boolean(result.estimated),
        rulesText: '途虎养车每日签到获得积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: {
        ...(balance === null ? {} : { pointsAfter: balance }),
        ...(typeof result.reward === 'number' ? { earned: result.reward } : {}),
      },
      data: {
        balance,
        reward: result.reward,
        continuousDays: result.days,
      },
    };
  },
  TuhuTask,
  __test: { toInt, numeric, messageOf },
};
