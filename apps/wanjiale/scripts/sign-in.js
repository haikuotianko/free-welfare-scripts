'use strict';

/**
 * 万家乐会员俱乐部小程序每日签到。
 *
 * 迁移自青龙脚本 wanjiale.js：
 *   - POST /wd-member/member/login {code, tenantId:473, appBuId:2065, wxAppId, i3rdSystemCode:"CSP2.0"}
 *        -> success===true && Number(code)===100，会话在 data.loginInfo.sessionId
 *   - GET  /wd-member/app/member/checkSigned -> data 布尔（true=今天签过）
 *   - GET  /wd-member/app/member/detail -> code 130004 表示该微信号未注册会员
 *   - GET  /wd-member/app/member/sign -> data 为本次获得的积分；code 105 是后端兜底错误
 *   - 服务端不下 Set-Cookie，会话手工拼成 Cookie: sessionId=<...>
 *
 * 该小程序没有注册接口；未注册会员时抛 ctx.manualRequired(..., { action: 'register' })。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx07b7a339bb2cf065';
const BASE_URL = 'https://wakecloud.chinamacro.com';
const TENANT_ID = 473;
const APP_BU_ID = 2065;
const CACHE_TTL_SECONDS = 7 * 86400;
const NO_MEMBER = 130004;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) MiniProgramEnv/android';

const EP_LOGIN = '/wd-member/member/login';
const EP_CHECK_SIGNED = '/wd-member/app/member/checkSigned';
const EP_MEMBER = '/wd-member/app/member/detail';
const EP_SIGN = '/wd-member/app/member/sign';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 该微信号还没在万家乐注册会员。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || { action: 'register' };
  }
}

function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return !text ? '' : text.length > max ? `${text.slice(0, max)}...` : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 原脚本的成功判定：success===true 且 code===100。 */
function isOk(result) {
  return Boolean(result) && result.success === true && Number(result.code) === 100;
}

function codeOf(result) {
  return Number((result && result.code) || 0);
}

function msgOf(result) {
  return (result && (result.msg || result.message)) || short(result);
}

/** 每天跑一次，「已签到」必须当成成功而不是失败。 */
function isAlreadyDone(text) {
  return /已签|已经签|签到过|重复|已完成|already/i.test(String(text || ''));
}

/** 401 是它的会话失效码。 */
function isAuthError(result) {
  return codeOf(result) === 401 || /未登录|登录失效|重新登录/.test(msgOf(result));
}

/** 这个微信号还没在万家乐注册/绑定。 */
function isNotRegistered(text) {
  return /未注册|未绑定|请先注册|请先绑定|not regist/i.test(String(text || ''));
}

class WanjialeTask {
  constructor(adapter) {
    this.a = adapter;
    this.sessionId = '';
    this.hasMember = false;
    this.gained = null;
  }

  headers(withAuth) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh',
      Charset: 'utf-8',
      'User-Agent': USER_AGENT,
      Referer: `https://servicewechat.com/${MINI_APP_ID}/117/page-frame.html`,
      xweb_xhr: '1',
    };
    if (withAuth && this.sessionId) headers.Cookie = `sessionId=${this.sessionId}`;
    return headers;
  }

  async request(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const withAuth = options.withAuth !== false;
    let response;
    try {
      response = await this.a.request({
        method,
        baseURL: BASE_URL,
        path,
        headers: this.headers(withAuth),
        body: method === 'GET' ? undefined : options.body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const raw = response.data;
    const result = raw && typeof raw === 'object' ? raw : {};
    // 401 是业务层会话失效码，直接转成重新登录信号。
    if (withAuth && isAuthError(result)) {
      throw new SessionExpiredError(msgOf(result));
    }
    if (response.status !== 200) {
      // 原脚本在响应体是对象时交给业务层判断（业务错误码可能放在 4xx 里）。
      if (raw && typeof raw === 'object') return result;
      throw new ApiError(
        'HTTP ' + response.status + '：' + short(response.text || raw),
        undefined,
        response.status,
      );
    }
    return result;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      {
        sessionId: this.sessionId,
        hasMember: this.hasMember,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.sessionId = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.request(EP_LOGIN, {
      method: 'POST',
      withAuth: false,
      body: {
        code,
        tenantId: TENANT_ID,
        appBuId: APP_BU_ID,
        wxAppId: MINI_APP_ID,
        i3rdSystemCode: 'CSP2.0',
      },
    });
    if (!isOk(res)) {
      const message = msgOf(res);
      if (isNotRegistered(message)) throw new RegisterRequiredError(message);
      throw new ApiError('登录失败：' + message, codeOf(res));
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const loginInfo = data.loginInfo && typeof data.loginInfo === 'object' ? data.loginInfo : {};
    // sessionId 在 loginInfo 里，data.sessionId 恒为 null。
    this.sessionId = String(loginInfo.sessionId || data.sessionId || '');
    if (!this.sessionId) throw new ApiError('登录未返回 sessionId：' + short(res));
    this.hasMember = Boolean(data.memberInfo || loginInfo.userId);

    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功' + (this.hasMember ? '' : '（该微信号未注册会员）'),
    );
  }

  /** 今天签过没：{ ok, signed }；会话失效时 ok=false, auth=true。 */
  async fetchSignStatus() {
    try {
      const res = await this.request(EP_CHECK_SIGNED);
      if (isOk(res)) return { ok: true, signed: res.data === true };
      const message = msgOf(res);
      if (codeOf(res) === NO_MEMBER || isNotRegistered(message)) {
        throw new RegisterRequiredError(message);
      }
      return { ok: false, auth: isAuthError(res), message };
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        return { ok: false, auth: true, message: error.message };
      }
      throw error;
    }
  }

  async ensureSession() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.sessionId) {
      this.sessionId = String(cached.sessionId);
      this.hasMember = cached.hasMember === true;
      this.a.ctx.log.info('使用缓存会话');
      const status = await this.fetchSignStatus();
      if (status.ok) return status;
      if (!status.auth) return status;
      this.a.ctx.log.info('缓存会话失效，重新登录');
      await this.clearCache();
    }

    await this.login();
    return this.fetchSignStatus();
  }

  async sign(signed) {
    if (signed) return { ok: true, alreadyDone: true, message: '今日已签到' };

    // 没有会员档案时签到接口只回「系统繁忙」，先查会员信息把原因说清楚。
    const member = await this.request(EP_MEMBER);
    if (!isOk(member)) {
      if (codeOf(member) === NO_MEMBER) throw new RegisterRequiredError(msgOf(member));
      return { ok: false, alreadyDone: false, message: '读取会员信息失败：' + msgOf(member) };
    }
    this.hasMember = true;

    const res = await this.request(EP_SIGN);
    if (isOk(res)) {
      const gain = numeric(res.data);
      this.gained = gain;
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (gain !== null && gain > 0 ? `，获得 ${gain} 积分` : ''),
      };
    }

    const message = msgOf(res);
    if (isAlreadyDone(message)) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）` };
    }
    if (codeOf(res) === 105) {
      return {
        ok: false,
        alreadyDone: false,
        message:
          '签到失败：' +
          message +
          '（105 是后端兜底码，多半仍是会员档案问题，可去小程序里手点一次签到确认）',
      };
    }
    return { ok: false, alreadyDone: false, message: '签到失败：' + message };
  }

  async execute(options = {}) {
    const status = options.sessionReady
      ? await this.fetchSignStatus()
      : await this.ensureSession();
    if (!status.ok) {
      if (status.auth) throw new SessionExpiredError(status.message);
      return {
        ok: false,
        alreadyDone: false,
        message: '读取签到状态失败：' + status.message,
      };
    }
    return this.sign(status.signed);
  }

  async run() {
    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.execute({ sessionReady: true });
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new WanjialeTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          '该微信号还没有在万家乐注册会员：' +
            error.message +
            '，请先在万家乐会员俱乐部小程序完成注册',
          { details: error.details || { action: 'register' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'sessionId 已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: task.gained === null ? undefined : { earned: task.gained },
      data: {
        gained: task.gained,
        hasMember: task.hasMember,
      },
    };
  },
  WanjialeTask,
  __test: { short, numeric, isOk, codeOf, msgOf, isAlreadyDone, isAuthError },
};
