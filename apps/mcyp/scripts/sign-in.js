'use strict';

/**
 * 名创优品（MINISO）小程序每日签到。
 *
 * 迁移自青龙脚本 mcyp.js：
 *   - POST https://cdn-storeexpress.miniso.com/wechat/login
 *       body = AES-128-CBC(hex) 加密的 { code, appid, isreturnuserinfo: 1 }
 *       header signature = MD5(SIGN_PREFIX + time + "#" + nonce) 大写
 *   - GET  https://api-saas.miniso.com/task-manage-platform/api/activity/signInTask/taskDetail?activityId=18
 *       signature = MD5("signInTaskDetail18" + time + nonce) 大写
 *   - POST .../api/activity/signInTask/award/receive
 *       body = { activityId: "18", taskId }
 *       signature = MD5(JSON.stringify(body) + time + nonce) 大写
 *   - 业务成功码 code=200
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx2a212470bade49bf';
const AES_KEY_HEX = '0f9f8b1e791f754d2ded9dfb38a4b628';
const AES_IV_HEX = '31323334353637383930313233343535';
const SIGN_PREFIX = '#storeexpress1.0#ffe232&t%4df!67sx55eas#';
const LOGIN_URL = 'https://cdn-storeexpress.miniso.com/wechat/login';
const API_HOST = 'https://api-saas.miniso.com';
const DEFAULT_STORE_ID = 'Z6XV';
const ACTIVITY_ID = 18;

const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const LOGIN_NONCE_CHARS = '1234567890qwertyuiopasdfghjklzxc';
const BIZ_NONCE_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF';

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

/** 账号未注册/未激活，需要人工在小程序里完成注册。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || { action: 'register' };
  }
}

function short(value, limit = 220) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

function messageOf(result) {
  const text = result && (result.message || result.msg);
  return text ? String(text) : short(result);
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function genNonce(chars, length = 32) {
  let value = '';
  for (let index = 0; index < length; index += 1) {
    value += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return value;
}

function md5Upper(crypto, value) {
  return crypto.md5(String(value)).toUpperCase();
}

function aesEncryptHex(crypto, plainText) {
  return crypto.aesEncrypt(plainText, AES_KEY_HEX, {
    mode: 'cbc',
    iv: AES_IV_HEX,
    keyEncoding: 'hex',
    inputEncoding: 'utf8',
    output: 'hex',
    padding: true,
  });
}

class McypTask {
  constructor(adapter) {
    this.a = adapter;
    this.skey = '';
    this.openid = '';
    this.unionid = '';
    this.uid = '';
    this.storeId = DEFAULT_STORE_ID;
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (cached && cached.skey) {
      this.skey = String(cached.skey);
      this.openid = String(cached.openid || '');
      this.unionid = String(cached.unionid || '');
      this.uid = String(cached.uid || '');
      this.storeId = String(cached.storeId || DEFAULT_STORE_ID);
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.skey) return;
    await this.a.cacheSet(
      CACHE_KEY,
      {
        skey: this.skey,
        openid: this.openid,
        unionid: this.unionid,
        uid: this.uid,
        storeId: this.storeId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.skey = '';
    this.openid = '';
    this.unionid = '';
    this.uid = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async loginRaw() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const time = Date.now().toString();
    const nonce = genNonce(LOGIN_NONCE_CHARS);
    const signature = md5Upper(this.a.ctx.crypto, SIGN_PREFIX + time + '#' + nonce);
    const plainBody = JSON.stringify({ code, appid: MINI_APP_ID, isreturnuserinfo: 1 });
    const encryptedBody = aesEncryptHex(this.a.ctx.crypto, plainBody);

    const headers = {
      'content-type': 'application/json',
      version: 'storeexpress1.0',
      'tenant-code': 'MINISO',
      'can-flash-send': 'false',
      'content-sceneid': '1027',
      'x-client-source': 'MINISO_WX_MINI',
      'content-longitude': '[object Undefined]',
      'content-latitude': '[object Undefined]',
      'content-weappcode': '',
      'content-appcode': '',
      'content-uid': '',
      'content-skey': '',
      'content-openid': '',
      'content-unionid': '',
      nonce,
      time,
      signature,
      charset: 'utf-8',
      referer: 'https://servicewechat.com/' + MINI_APP_ID + '/1110/page-frame.html',
      'user-agent': USER_AGENT,
    };

    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: LOGIN_URL,
        headers,
        rawBody: encryptedBody,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('登录请求失败：' + (error.message || error));
    }

    return response.data && typeof response.data === 'object' ? response.data : {};
  }

  async login() {
    const body = await this.loginRaw();
    if (Number(body.code) === 200 && body.data && body.data.skey) {
      const data = body.data;
      this.skey = String(data.skey);
      this.openid = String(data.openid || '');
      this.unionid = String(data.unionid || '');
      this.uid = String(data.uid || '');
      this.storeId = DEFAULT_STORE_ID;
      await this.saveCache();
      this.a.ctx.log.info('登录成功');
      return;
    }

    const message = body.message || body.msg || short(body);
    if (Number(body.code) !== 200 && /注册|未激活|会员|绑定|授权/.test(String(message))) {
      throw new RegistrationError(message, { action: 'register', step: 'login', code: body.code });
    }
    throw new ApiError('登录失败：' + message, body.code, 200);
  }

  bizHeaders() {
    return {
      'content-type': 'application/json',
      version: 'storeexpress1.0',
      'tenant-code': 'MINISO',
      tenant: 'MINISO',
      'x-mi-version': '5.1.64',
      'x-client-source': 'MINISO_WX_MINI',
      'content-weappcode': '52',
      'content-appcode': '51',
      'content-sceneid': '1256',
      'content-pagetype': '%E6%BD%AC%E7%8E%A9%E7%AD%BE%E5%88%B0%E9%A1%B5%E9%9D%A2',
      'content-pagename': '%E6%BD%AC%E7%8E%A9%E7%AD%BE%E5%88%B0%E9%A1%B5%E9%9D%A2',
      'x-mi-store-id': this.storeId,
      'content-skey': this.skey,
      'content-openid': this.openid,
      'content-unionid': this.unionid,
      'content-uid': this.uid,
      'content-latitude': '[object Undefined]',
      'content-longitude': '[object Undefined]',
      'x-mi-city': '',
      'user-agent': USER_AGENT,
      accept: '*/*',
      referer: 'https://servicewechat.com/' + MINI_APP_ID + '/1084/page-frame.html',
      'can-flash-send': 'true',
    };
  }

  async bizGet(url, signBase) {
    const time = Date.now();
    const nonce = genNonce(BIZ_NONCE_CHARS);
    const headers = {
      ...this.bizHeaders(),
      time: String(time),
      nonce,
      signature: md5Upper(this.a.ctx.crypto, String(signBase) + time + nonce),
    };

    let response;
    try {
      response = await this.a.request({ method: 'GET', url, headers, timeoutMs: 20000 });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }
    if (response.data && typeof response.data === 'object') return response.data;
    return { code: response.status, message: 'HTTP ' + response.status + '：' + short(response.data) };
  }

  async bizPostJson(url, bodyObj) {
    const time = Date.now();
    const nonce = genNonce(BIZ_NONCE_CHARS);
    const payload = JSON.stringify(bodyObj);
    const headers = {
      ...this.bizHeaders(),
      time: String(time),
      nonce,
      signature: md5Upper(this.a.ctx.crypto, payload + time + nonce),
    };

    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url,
        headers,
        rawBody: payload,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }
    if (response.data && typeof response.data === 'object') return response.data;
    return { code: response.status, message: 'HTTP ' + response.status + '：' + short(response.data) };
  }

  isAuthErr(result) {
    const code = Number(result && result.code);
    const message = String((result && (result.message || result.msg)) || '');
    if ([401, 403, 4001, 4003, 10401].includes(code)) return true;
    return /token|登录|未授权|失效|过期|未登录|鉴权|skey|会话/i.test(message);
  }

  async getSignInTaskDetail() {
    const url =
      API_HOST +
      '/task-manage-platform/api/activity/signInTask/taskDetail?activityId=' +
      ACTIVITY_ID;
    return this.bizGet(url, 'signInTaskDetail' + ACTIVITY_ID);
  }

  async completeSignIn(taskId) {
    const url = API_HOST + '/task-manage-platform/api/activity/signInTask/award/receive';
    return this.bizPostJson(url, { activityId: String(ACTIVITY_ID), taskId });
  }

  async sign(retry = true) {
    const detail = await this.getSignInTaskDetail();
    if (Number(detail.code) !== 200) {
      const message = messageOf(detail);
      if (this.isAuthErr(detail)) {
        if (retry) {
          this.a.ctx.log.info('会话失效，重新登录后重试');
          await this.clearCache();
          await this.login();
          return this.sign(false);
        }
        throw new SessionExpiredError(message);
      }
      if (/注册|未激活|会员|绑定/.test(String(message))) {
        throw new RegistrationError(message, {
          action: 'register',
          step: 'taskDetail',
          code: detail.code,
        });
      }
      return {
        ok: false,
        alreadyDone: false,
        message: '获取签到任务详情失败：' + message,
        data: { response: detail },
      };
    }

    const task = detail.data || {};
    if (task.taskId === undefined || task.taskId === null) {
      return {
        ok: false,
        alreadyDone: false,
        message:
          '未拿到签到任务(taskId)，活动可能已结束或 activityId(' + ACTIVITY_ID + ') 需更新',
        data: { activityId: ACTIVITY_ID, response: detail },
      };
    }

    const currentDays = numeric(task.signInFinishDays);
    if (task.todaySignInFinishFlag === 1 || task.todaySignInFinishFlag === true) {
      return {
        ok: true,
        alreadyDone: true,
        message:
          '今日已签到' + (currentDays === null ? '' : '，连续签到 ' + currentDays + ' 天'),
        data: { days: currentDays },
      };
    }

    const nextDay = (currentDays === null ? 0 : currentDays) + 1;
    const result = await this.completeSignIn(task.taskId);
    if (Number(result.code) === 200) {
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功，第 ' + nextDay + ' 天',
        data: { days: nextDay },
      };
    }

    const message = messageOf(result);
    if (/已签|签到过|重复|已完成|已领取/.test(String(message))) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（' + message + '）',
        data: { days: currentDays },
      };
    }
    if (retry && this.isAuthErr(result)) {
      this.a.ctx.log.info('会话失效，重新登录后重试');
      await this.clearCache();
      await this.login();
      return this.sign(false);
    }
    if (this.isAuthErr(result)) throw new SessionExpiredError(message);
    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败：' + message,
      data: { response: result },
    };
  }

  async ensureLogin() {
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 token');
      return;
    }
    await this.login();
  }

  async run() {
    await this.ensureLogin();
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new McypTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired('该微信号还未在名创优品注册/激活会员：' + error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const days = result.data && typeof result.data.days === 'number' ? result.data.days : undefined;
    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: days === undefined ? undefined : { signDays: days },
      data: result.data,
    };
  },
  McypTask,
  RegistrationError,
  SessionExpiredError,
  ApiError,
  __test: { aesEncryptHex, genNonce, md5Upper, numeric },
};
