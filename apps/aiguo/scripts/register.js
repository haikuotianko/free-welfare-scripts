'use strict';

/**
 * 爱裹旧衣回收注册。
 *
 * 独立脚本，便于在「应用脚本」里直接运行测试：
 *   - 先尝试缓存 token / 登录，已注册时直接返回
 *   - 未注册时用 YYB 手机号授权 code 调用注册接口
 *   - 注册成功后缓存 token，签到脚本可直接复用
 */

const crypto = require('crypto');
const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx4ff260333d3c5ddd';
const BASE_URL = 'https://alipay.haliaeetus.cn';
const TIME_PATH = '/fuli/currentTime';
const LOGIN_PATH = '/recy/api/user/identityIdByAuthCode';
const REGISTER_PATH = '/recy/api/user/registerCellphoneAuthCode';
const STATUS_PATH = '/fuli/api/fuli/signedInfo';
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

/** 服务端没发 token，通常表示账号未注册。 */
class NotRegisteredError extends Error {
  constructor(message, loginData) {
    super(message);
    this.loginData = loginData;
  }
}

/** 注册失败，保留可展示的详情。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

class AiguoRegister {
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

  /** 缓存 token 还能读取签到状态，说明账号已注册。 */
  async hasValidToken() {
    if (!this.token) return false;
    const result = await this.request(STATUS_PATH, { token: this.token });
    return isOk(result);
  }

  async run() {
    const cache = await this.a.cacheGet('auth', {});
    if (cache && cache.token) {
      this.token = String(cache.token);
      if (await this.hasValidToken()) {
        this.a.ctx.log.info('使用缓存 token，账号已注册');
        return { ok: true, message: '账号已注册，无需重复注册' };
      }
      this.a.ctx.log.warn('缓存 token 失效，重新登录确认注册状态');
      this.token = '';
    }

    try {
      await this.login();
      return { ok: true, message: '账号已注册，无需重复注册' };
    } catch (error) {
      if (!(error instanceof NotRegisteredError)) throw error;
      this.a.ctx.log.info('账号未注册，开始手机号授权注册');
      await this.register(error.loginData);
      return { ok: true, message: '注册成功，可以运行签到脚本了' };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new AiguoRegister(adapter);

    try {
      return await task.run();
    } catch (error) {
      if (error && (error.manual || error.code === 'manual_required')) throw error;
      throw ctx.manualRequired(
        '注册失败：' + (error && error.message ? error.message : String(error)),
        {
          details: {
            action: 'register',
            ...(error && error.details ? error.details : {}),
          },
        },
      );
    }
  },
  __test: { sortChars, signLogin, isOk },
};
