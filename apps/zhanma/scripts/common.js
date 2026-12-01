'use strict';

/**
 * 战马能量星球公共请求层。
 *
 * 接口与请求头来自青龙脚本 zhanma.js 和解包 wx94dca6ef07a54c55：
 *   - 业务基址 https://warhorsechina.cojoy.com.cn/app/api
 *   - 鉴权：custom/* 使用 query 里的 safe（登录返回的 f1safe）
 *   - 固定头：CUSTOMAPPID + 小程序自定义 skey 头
 *   - 登录：POST /wxlogin（X-WX-Code=wx.login code）→ desc.data.f1safe
 *   - 失败登录：POST /wxphonelogin（X-WX-Encrypted-Data / X-WX-IV 来自手机号授权）
 *   - custom/* 成功码 status=1；status=necessaryloginerror 表示需要登录
 */

const MINI_APP_ID = 'wx94dca6ef07a54c55';
const API_BASE = 'https://warhorsechina.cojoy.com.cn/app/api';
const CUSTOM_APP_ID = 'wx94dca6ef07a54c55';
const SKEY_HEADER =
  'cGvnZetrWSWfLcdYaN40mLdFx6ObkRltdZmhS5hQkgDbuZd9bLcQevwBVEjx-war-horse-zm-2025';
const SKEY_VALUE =
  'CjkFMAxsbtJ1VFO0xTbjwthRyAXEbyYgFNQWdUwgVY21PBcefkNbehUCWYBp';
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 10; MI 8 Build/QKQ1.190828.002; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/86.0.4240.99 XWEB/3235 MMWEBSDK/20220204 ' +
  'Mobile Safari/537.36 MMWEBID/6242 MicroMessenger/8.0.20.2080(0x28001435) ' +
  'Process/appbrand0 WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64 ' +
  'miniProgram/wx532ecb3bdaaf92f9';
const CACHE_TTL_SECONDS = 7 * 86400;

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** safe 失效，需要重新登录。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 服务端拒绝微信登录，账号需要先在小程序注册/绑定手机号。 */
class RegistrationRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationRequiredError';
    this.details = details || {};
  }
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function messageOf(body) {
  if (!body) return '';
  if (typeof body === 'string') return body;
  if (body.msg) return String(body.msg);
  if (body.message) return String(body.message);
  if (typeof body.desc === 'string') return body.desc;
  if (body.desc && typeof body.desc === 'object') {
    if (body.desc.msg) return String(body.desc.msg);
    if (body.desc.message) return String(body.desc.message);
  }
  return '';
}

function isSessionMessage(message) {
  return /需要登录|请先登录|请登录|登录失效|登录已过期|重新登录|necessarylogin/i.test(
    String(message || ''),
  );
}

function buildHeaders(extra = {}) {
  return {
    CUSTOMAPPID: CUSTOM_APP_ID,
    [SKEY_HEADER]: SKEY_VALUE,
    'user-agent': USER_AGENT,
    ...extra,
  };
}

class ZhanmaClient {
  constructor(adapter) {
    this.a = adapter;
    this.safe = '';
    this.skey = '';
    this.user = {};
  }

  /** 原始 JSON 请求。 */
  async request(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = buildHeaders(options.headers);
    if (this.skey) headers[SKEY_HEADER] = this.skey;

    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + '/' + path.replace(/^\//, ''),
        headers,
        query: options.query,
        body: method === 'GET' ? undefined : options.body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    let body = response.data;
    if ((body === undefined || body === null || typeof body !== 'object') && response.text) {
      try {
        body = JSON.parse(response.text);
      } catch (error) {
        body = response.text;
      }
    }

    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + String(response.text || JSON.stringify(body)).slice(0, 200),
        body && body.status,
        response.status,
      );
    }
    if (!body || typeof body !== 'object') {
      throw new ApiError(path + ' 响应格式异常：' + String(body).slice(0, 200));
    }
    return body;
  }

  /** custom/* 接口，session 失效统一抛 SessionExpiredError。 */
  async custom(name, options = {}) {
    const body = await this.request('custom/' + name, options);
    const message = messageOf(body);
    if (body.status === 'necessaryloginerror' || isSessionMessage(message)) {
      throw new SessionExpiredError(message || '需要登录');
    }
    return body;
  }

  /** custom/* 成功码为 status=1。 */
  requireOk(body, name) {
    if (Number(body && body.status) === 1) return body;
    throw new ApiError(
      name + ' 失败：' + (messageOf(body) || JSON.stringify(body).slice(0, 200)),
      body && body.status,
    );
  }

  async loadSafe() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.safe && cached.skey) {
      this.safe = String(cached.safe);
      this.skey = String(cached.skey);
      return true;
    }
    return false;
  }

  async saveSafe() {
    if (!this.safe) return;
    await this.a.cacheSet(
      'auth',
      {
        safe: this.safe,
        skey: this.skey,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearSafe() {
    this.safe = '';
    this.skey = '';
    this.user = {};
    await this.a.cacheDelete('auth');
  }

  applyLogin(body, step) {
    const data =
      body && body.desc && body.desc.data && typeof body.desc.data === 'object'
        ? body.desc.data
        : null;
    if (body && body.status === 'ok' && data && data.f1safe) {
      this.safe = String(data.f1safe);
      this.skey = data.skey ? String(data.skey) : '';
      return true;
    }
    this.a.ctx.log.warn(
      step + ' 未返回 f1safe：' + (messageOf(body) || JSON.stringify(body).slice(0, 200)),
    );
    return false;
  }

  async loginByWxCode() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const body = await this.request('wxlogin', {
      method: 'POST',
      body: { profile: {} },
      headers: { 'X-WX-Code': code },
    });
    return this.applyLogin(body, 'wxlogin');
  }

  async loginByPhoneAuth() {
    let auth = null;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      this.a.ctx.log.warn('YYB 手机号授权失败：' + (error.message || error));
      return false;
    }
    if (!auth) return false;

    const raw = auth.raw && typeof auth.raw === 'object' ? auth.raw : {};
    const nested = auth.data && typeof auth.data === 'object' ? auth.data : {};
    const nestedRaw = nested.raw && typeof nested.raw === 'object' ? nested.raw : {};
    const encryptedData =
      auth.encryptedData ||
      raw.encryptedData ||
      nested.encryptedData ||
      nestedRaw.encryptedData;
    const iv = auth.iv || raw.iv || nested.iv || nestedRaw.iv;
    if (!encryptedData || !iv) {
      this.a.ctx.log.warn('YYB 未返回手机号授权 encryptedData/iv，无法走 wxphonelogin');
      return false;
    }

    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const body = await this.request('wxphonelogin', {
      method: 'POST',
      body: { profile: {} },
      headers: {
        'X-WX-Code': code,
        'X-WX-Encrypted-Data': String(encryptedData),
        'X-WX-IV': String(iv),
      },
    });
    return this.applyLogin(body, 'wxphonelogin');
  }

  async login() {
    let firstError = '';
    try {
      if (await this.loginByWxCode()) {
        await this.saveSafe();
        this.a.ctx.log.info('微信 code 登录成功');
        return;
      }
      firstError = 'wxlogin 未返回 f1safe';
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      firstError = error.message || String(error);
      this.a.ctx.log.warn('微信 code 登录失败：' + firstError);
    }

    try {
      if (await this.loginByPhoneAuth()) {
        await this.saveSafe();
        this.a.ctx.log.info('手机号授权登录成功');
        return;
      }
    } catch (error) {
      this.a.ctx.log.warn('手机号授权登录失败：' + (error.message || error));
    }

    throw new RegistrationRequiredError('战马微信登录失败：' + firstError, {
      step: 'wxlogin',
    });
  }

  async checkSafe() {
    try {
      await this.getUserCenter();
      return true;
    } catch (error) {
      if (error instanceof SessionExpiredError) return false;
      throw error;
    }
  }

  async ensureSafe() {
    if (await this.loadSafe()) {
      this.a.ctx.log.info('使用缓存 safe');
      if (await this.checkSafe()) return;
      this.a.ctx.log.info('缓存 safe 失效，重新登录');
      await this.clearSafe();
    }
    await this.login();
  }

  async getUserCenter() {
    const body = await this.custom('getusercenter', {
      query: { safe: this.safe },
    });
    this.requireOk(body, 'getusercenter');
    this.user = body;
    return body;
  }

  async getTel() {
    const body = await this.custom('getuserinfo', {
      query: { safe: this.safe },
    });
    return body && body.tel ? String(body.tel) : '';
  }

  async gzhkl() {
    const body = await this.custom('gzhkl', {
      query: { safe: this.safe, kl: '有能量 当燃战马！' },
    });
    return { status: numeric(body.status), message: messageOf(body) };
  }

  async checkin() {
    const body = await this.custom('checkin', { query: { safe: this.safe } });
    const message = messageOf(body);
    const already = /已签|重复|已经签到|今日已/.test(message);
    if (Number(body.status) === 1) {
      if (already) return { ok: true, alreadyDone: true, message: '今日已签到' };
      const award = numeric(body.checkscore);
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (award ? '，能量 +' + award : ''),
        award,
      };
    }
    if (already) {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }
    return { ok: false, alreadyDone: false, message: '签到失败：' + (message || '未知错误') };
  }

  async share() {
    const body = await this.custom('share', { query: { safe: this.safe } });
    return messageOf(body);
  }

  async joinRank() {
    const body = await this.custom('joinxcx', { query: { safe: this.safe } });
    return messageOf(body);
  }

  async startHorse() {
    const body = await this.custom('starthorse', { query: { safe: this.safe } });
    return messageOf(body);
  }

  async strokeHorse() {
    const body = await this.custom('strokehorse', { query: { safe: this.safe } });
    return messageOf(body);
  }

  async checkShareGift() {
    const body = await this.custom('checkslgift', { query: { safe: this.safe } });
    return messageOf(body);
  }

  /** 喂马：status!=0 表示还能继续喂，status=0 停止（和青龙脚本一致）。 */
  async feedHorse(maxAttempts = 10) {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const body = await this.custom('horseeat', { query: { safe: this.safe } });
      const message = messageOf(body);
      if (Number(body.status) === 0) {
        return message || '喂马结束';
      }
      if (attempt === maxAttempts) {
        this.a.ctx.log.warn('喂马达到最大尝试次数 ' + maxAttempts + '，停止');
        return message || '喂马达到上限';
      }
      await this.a.sleep(500);
    }
    return '';
  }

  /** 完善资料：用服务端已绑定的手机号，不再申请新的手机号授权。 */
  async completeProfile(user, options = {}) {
    const tel = await this.getTel();
    if (!tel) {
      this.a.ctx.log.warn('未获取到已绑定手机号，跳过完善个人资料');
      return '跳过（未获取到已绑定手机号）';
    }
    const now = new Date();
    const birthday =
      options.birthday ||
      now.getFullYear() + '-' + (now.getMonth() + 1) + '-' + now.getDate();
    const nickname =
      user.nickname && user.nickname !== 'null' ? String(user.nickname) : '微信用户';
    const body = await this.custom('saveuserinfo', {
      query: {
        safe: this.safe,
        avatar: user.headimgurl || '',
        nickname,
        uname: nickname,
        sex: options.sex !== undefined ? String(options.sex) : '0',
        birthday,
        tel,
      },
    });
    return messageOf(body) || '已提交';
  }
}

module.exports = {
  MINI_APP_ID,
  API_BASE,
  CUSTOM_APP_ID,
  SKEY_HEADER,
  SKEY_VALUE,
  USER_AGENT,
  ZhanmaClient,
  ApiError,
  SessionExpiredError,
  RegistrationRequiredError,
  numeric,
  messageOf,
  isSessionMessage,
  buildHeaders,
  __test: { numeric, messageOf, isSessionMessage },
};
