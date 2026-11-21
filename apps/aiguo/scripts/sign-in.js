'use strict';

/**
 * 爱裹旧衣回收每日签到。
 *
 * 迁移自青龙脚本 aiguo.js，保留时间戳签名、token 缓存和签到判断：
 *   - GET /fuli/currentTime 取毫秒时间戳（裸文本）
 *   - POST /recy/api/user/identityIdByAuthCode，签名 = md5(字符排序后的 m+JSON)
 *   - GET /fuli/api/fuli/signedInfo 查状态，GET /fuli/api/fuli/signed 签到
 *   - POST /fuli/api/jf/account 查积分账户
 */

const crypto = require('crypto');
const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx4ff260333d3c5ddd';
const BASE_URL = 'https://alipay.haliaeetus.cn';
const TIME_PATH = '/fuli/currentTime';
const LOGIN_PATH = '/recy/api/user/identityIdByAuthCode';
const REGISTER_PATH = '/recy/api/user/registerCellphoneAuthCode';
const STATUS_PATH = '/fuli/api/fuli/signedInfo';
const SIGN_PATH = '/fuli/api/fuli/signed';
const ACCOUNT_PATH = '/fuli/api/jf/account';
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) ' +
  'MiniProgramEnv/android';

/** 把字符串的字符排序后拼回去，模拟小程序的签名规则。 */
function sortChars(text) {
  return String(text).split('').sort().join('').trim();
}

/** 小程序全局请求签名：字符排序后拼接 md5。 */
function signPayload(timestamp, data) {
  return crypto
    .createHash('md5')
    .update(sortChars(timestamp + JSON.stringify(data)), 'utf8')
    .digest('hex');
}

/** 计算登录签名。 */
function signLogin(timestamp, code) {
  return signPayload(timestamp, { authCode: code });
}

/** 爱裹的成功码是数字 200。 */
function isOk(result) {
  return Number(result && result.status) === 200;
}

function messageOf(result) {
  return String((result && (result.msg || result.message)) || '').trim();
}

/** 401 表示没有有效 token（未注册或会话过期）。 */
function isNoAccess(result) {
  return (
    Number(result && result.status) === 401 ||
    /No access|Permission verification/i.test(messageOf(result))
  );
}

/** 纯函数：解释签到结果。 */
function interpretSignResult(result) {
  const message = messageOf(result);

  if (isOk(result)) return { action: 'success', message: '签到成功' };
  if (/已签|签到过|重复|已完成/.test(message)) {
    return { action: 'duplicate', message: '今日已签到' };
  }
  if (isNoAccess(result)) {
    return {
      action: 'noaccess',
      message: '没有有效 token，微信号可能还没在爱裹注册',
    };
  }
  return {
    action: 'failed',
    message: '签到失败（status=' + (result && result.status) + '）：' + message,
  };
}

/** 积分账户接口可能直接回数字，也可能回带余额字段的对象。 */
function pointsOfAccount(data) {
  if (typeof data === 'number' && Number.isFinite(data)) return data;
  if (typeof data === 'string' && /^\d+(\.\d+)?$/.test(data.trim())) {
    return Number(data.trim());
  }
  if (data && typeof data === 'object') {
    const keys = ['points', 'balance', 'integral', 'integralCnt', 'score', 'jf', 'point', 'totalPoints'];
    for (const key of keys) {
      const value = data[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
        return Number(value.trim());
      }
    }
  }
  return null;
}

/** 服务端没发 token，通常表示账号未注册。 */
class NotRegisteredError extends Error {
  constructor(message, loginData) {
    super(message);
    this.loginData = loginData;
  }
}

/** 自动注册失败，保留可展示的详情。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

class AiguoTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  headers(token) {
    return {
      'Content-Type': 'application/json',
      Accept: '*/*',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/245/page-frame.html',
      plateForm: 'WX',
      channelNo: '',
      xweb_xhr: '1',
      Authorization: token || '',
    };
  }

  async request(apiPath, options) {
    const settings = options || {};
    const method = String(settings.method || 'GET').toUpperCase();
    const response = await this.a.request({
      method,
      baseURL: BASE_URL,
      path: apiPath,
      headers: this.headers(settings.token),
      body: method === 'GET' ? undefined : settings.body || {},
      responseType: settings.raw ? 'text' : 'json',
      timeoutMs: 20000,
    });

    if (settings.raw) {
      const text = response.text !== undefined ? response.text : response.data;
      return String(text === undefined || text === null ? '' : text).trim();
    }

    if (response.data !== undefined) return response.data;
    if (String(response.text || '').trim() === '') return {};
    throw new Error(apiPath + ' 返回非 JSON（HTTP ' + response.status + '）');
  }

  /** 登录并拿 token；未注册时抛 NotRegisteredError。 */
  async login() {
    const timestamp = await this.request(TIME_PATH, { raw: true });
    if (!/^\d{10,}$/.test(String(timestamp))) {
      throw new Error('currentTime 返回的不是毫秒时间戳');
    }

    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const body = {
      data: { authCode: code },
      m: timestamp,
      s: signLogin(timestamp, code),
    };
    const result = await this.request(LOGIN_PATH, { method: 'POST', body });

    if (!isOk(result)) {
      throw new Error('登录失败：' + messageOf(result));
    }

    const data = result.data && typeof result.data === 'object' ? result.data : {};
    const token = String(data.token || '').trim();
    if (!token) {
      // 未注册账号只有 identityId/accessToken，不会发 token。
      if (data.identityId) {
        throw new NotRegisteredError('账号未注册', {
          identityId: data.identityId,
          unionId: data.unionId,
          hasAccessToken: Boolean(data.accessToken),
        });
      }
      throw new Error('登录未返回 token');
    }

    this.token = token;
    await this.a.cacheSet(
      'auth',
      { token, updatedAt: new Date().toISOString() },
      7 * 86400,
    );
    this.a.ctx.log.info('登录成功');
  }

  /** 用微信手机号授权 code 自动注册并换取 token。 */
  async register(loginData) {
    let phoneAuth;
    try {
      phoneAuth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegistrationError(
        '获取手机号授权失败：' + (error && error.message ? error.message : String(error)),
        { step: 'getPhoneAuth', message: error && error.message ? error.message : String(error) },
      );
    }

    const authCode = String(
      (phoneAuth && (phoneAuth.code || phoneAuth.authCode)) || '',
    ).trim();
    if (!authCode) {
      throw new RegistrationError('YYB 未返回手机号授权 code，无法自动注册', {
        step: 'getPhoneAuth',
        resultKeys: phoneAuth && typeof phoneAuth === 'object' ? Object.keys(phoneAuth) : [],
      });
    }

    const timestamp = await this.request(TIME_PATH, { raw: true });
    if (!/^\d{10,}$/.test(String(timestamp))) {
      throw new RegistrationError('注册时间戳无效', {
        step: 'currentTime',
        value: String(timestamp).slice(0, 80),
      });
    }

    const data = {
      authCode,
      wxOpenId: loginData.identityId,
      viteIds: '',
      scence: '',
      unionId: loginData.unionId || '',
    };
    const body = { data, m: timestamp, s: signPayload(timestamp, data) };
    const result = await this.request(REGISTER_PATH, { method: 'POST', body });

    if (!isOk(result)) {
      throw new RegistrationError('自动注册失败：' + messageOf(result), {
        step: 'register',
        status: result && result.status,
        message: messageOf(result),
      });
    }

    const token = String((result.data && result.data.token) || '').trim();
    if (!token) {
      throw new RegistrationError('注册接口未返回 token', {
        step: 'register',
        status: result && result.status,
      });
    }

    this.token = token;
    await this.a.cacheSet(
      'auth',
      { token, updatedAt: new Date().toISOString() },
      7 * 86400,
    );
    this.a.ctx.log.info('自动注册成功，已获取 token');
  }

  /** 读取签到状态；没有权限时返回 null。 */
  async queryStatus(verbose) {
    const result = await this.request(STATUS_PATH, { token: this.token });
    if (!isOk(result)) {
      if (verbose) {
        this.a.ctx.log.warn('读取签到状态失败：' + messageOf(result));
      }
      return null;
    }
    if (verbose) this.a.ctx.log.info('签到状态读取成功');
    return result.data && typeof result.data === 'object' ? result.data : {};
  }

  /** 签到并读取积分账户。 */
  async sign() {
    const result = await this.request(SIGN_PATH, { token: this.token });
    const outcome = interpretSignResult(result);

    if (outcome.action === 'success') {
      const account = await this.request(ACCOUNT_PATH, {
        method: 'POST',
        body: {},
        token: this.token,
      });
      if (isOk(account) && account.data !== undefined) {
        const points = pointsOfAccount(account.data);
        const text =
          typeof account.data === 'object'
            ? JSON.stringify(account.data)
            : String(account.data);
        return {
          ok: true,
          message: '签到成功，积分账户：' + text.slice(0, 100),
          points,
        };
      }
      return { ok: true, message: '签到成功', points: null };
    }

    if (outcome.action === 'noaccess') {
      return {
        ok: false,
        message: outcome.message + '，请先在小程序注册后重跑',
      };
    }

    return {
      ok: outcome.action === 'duplicate',
      alreadyDone: outcome.action === 'duplicate',
      message: outcome.message,
    };
  }

  /** 优先用缓存 token；失效时重新登录。 */
  async run(action) {
    const cache = await this.a.cacheGet('auth', {});
    if (cache && cache.token) {
      this.token = String(cache.token);
      if (await this.queryStatus(false)) {
        this.a.ctx.log.info('使用缓存 token');
      } else {
        this.a.ctx.log.warn('缓存 token 失效，重新登录');
        this.token = '';
      }
    }

    if (action === 'register') {
      if (!this.token) {
        try {
          await this.login();
        } catch (error) {
          if (!(error instanceof NotRegisteredError)) throw error;
          this.a.ctx.log.info('用户点击一键注册，开始手机号授权注册');
          await this.register(error.loginData);
        }
      } else {
        return { ok: true, message: '账号已注册，无需重复注册' };
      }
      return this.sign();
    }

    if (!this.token) await this.login();
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new AiguoTask(adapter);
    const action = ctx.input && typeof ctx.input.action === 'string' ? ctx.input.action : '';

    let result;
    try {
      result = await task.run(action);
    } catch (error) {
      if (error instanceof NotRegisteredError) {
        throw ctx.manualRequired(
          '登录成功但服务端没发 token，该微信号还没在爱裹注册，可点击“一键注册”',
          {
            details: {
              action: 'register',
              step: 'login',
              hasAccessToken: Boolean(error.loginData && error.loginData.hasAccessToken),
            },
          },
        );
      }
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(
          '一键注册失败：' + error.message,
          { details: { action: 'register', ...error.details } },
        );
      }
      throw error;
    }

    const points = typeof result.points === 'number' ? result.points : null;
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: false,
        rulesText: '每日签到得积分，具体以爱裹旧衣回收小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points !== null ? { pointsAfter: points } : undefined,
      data: points !== null ? { balance: points } : undefined,
    };
  },
  __test: { sortChars, signLogin, interpretSignResult, pointsOfAccount },
};
