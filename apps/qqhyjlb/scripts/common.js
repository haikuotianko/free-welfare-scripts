'use strict';

/**
 * 洽洽会员俱乐部公共登录/请求。
 *
 * 解包 wxc72491b6cd007333 坐实的链路：
 *   ① POST https://qq-tasting-hall.qiaqiafood.com/mobile/wechat/login
 *        form { code, userId: 商户ID }  -> Set-Cookie SESSION
 *   ② POST https://vip.qiaqiafood.com/upms/wechat/login/code
 *        form { code, tenantId, appId, componentAppId } -> token + loginId
 *   ③ 业务 POST https://vip.qiaqiafood.com<path>
 *        form { ..., uid: loginId, tenantId }
 *        headers Cookie: SESSION=..., Authorization: token, from_env: app
 *   ④ 未注册（mobile 回「用户状态不可用」）时：
 *        POST /upms/wechat_user/updateBase form { code: 手机号授权code }
 *        POST /vip/member/register form { channel: '' }
 *
 * 成功码：status == "0"；登录失效：status == "-2"。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxc72491b6cd007333';
const TENANT_ID = '1';
const VIP_BASE = 'https://vip.qiaqiafood.com';
const MOBILE_BASE = 'https://qq-tasting-hall.qiaqiafood.com/mobile';
/** wx.getExtConfigSync().userId 的线上兜底值，小程序也用它登录 mobile。 */
const MERCHANT_USER_ID = 'c10cff02123a9e2697d875262612399d';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/126.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效（status=-2），需要重新登录。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 该微信号还没有在洽洽 mobile 侧激活/注册。 */
class UnregisteredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'UnregisteredError';
    this.details = details;
  }
}

/** 手机号授权注册失败。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details;
  }
}

function formBody(data) {
  return Object.entries(data || {})
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value == null ? '' : value)}`)
    .join('&');
}

function maskPhone(text) {
  return String(text || '').replace(/\b(1[3-9]\d)\d{4}(\d{4})\b/g, '$1****$2');
}

function getSessionId(headers) {
  const cookies = headers && (headers['set-cookie'] || headers['Set-Cookie']);
  const list = Array.isArray(cookies) ? cookies : cookies ? [cookies] : [];
  for (const cookie of list) {
    const match = /SESSION=([^;,\s]+)/.exec(String(cookie));
    if (match) return match[1];
  }
  return '';
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 用 UTC+8 取签到用的年月和日，和小程序/青龙一致。 */
function todayParts() {
  const date = new Date(Date.now() + 8 * 3600 * 1000);
  const yearMonth =
    date.getUTCFullYear() + '-' + String(date.getUTCMonth() + 1).padStart(2, '0');
  return { yearMonth, day: String(date.getUTCDate()) };
}

function firstString(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return '';
}

function createQqTask(ctx) {
  const adapter = createLegacyAdapter(ctx);
  const state = {
    token: '',
    sessionId: '',
    loginId: '',
    nickname: '',
    customerId: '',
  };

  function commonHeaders(extra = {}) {
    return {
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/516/page-frame.html',
      ...extra,
    };
  }

  async function postForm(base, path, data, options = {}) {
    const headers = commonHeaders(options.headers || {});
    if (options.cookie) headers.Cookie = 'SESSION=' + options.cookie;
    if (options.authorization) headers.Authorization = options.authorization;

    const response = await adapter.request({
      method: 'POST',
      url: base + path,
      headers,
      rawBody: formBody(data),
      timeoutMs: 20000,
    });

    let payload = response.data;
    if (payload === undefined) {
      const text = String(response.text || '').trim();
      if (!text) {
        payload = {};
      } else {
        try {
          payload = JSON.parse(text);
        } catch {
          throw new ApiError(
            path + ' 返回非 JSON（HTTP ' + response.status + '）：' + text.slice(0, 200),
            undefined,
            response.status,
          );
        }
      }
    }
    const sessionId = getSessionId(response.headers);
    if (sessionId) state.sessionId = sessionId;
    return {
      httpStatus: response.status,
      headers: response.headers || {},
      data: payload && typeof payload === 'object' ? payload : {},
    };
  }

  function messageOf(data) {
    return maskPhone(String((data && (data.msg || data.message)) || '').trim());
  }

  async function loginMobile() {
    const code = await adapter.getCode({ appId: MINI_APP_ID });
    const response = await postForm(
      MOBILE_BASE,
      '/wechat/login',
      { code, userId: MERCHANT_USER_ID },
      { headers: { from_env: 'app' } },
    );
    const data = response.data;
    if (String(data.status) !== '0') {
      const message = messageOf(data) || JSON.stringify(data).slice(0, 200);
      if (/用户状态不可用|不可用|未注册|未激活/.test(message)) {
        throw new UnregisteredError(message, { step: 'mobileLogin', message });
      }
      throw new ApiError('mobile 登录失败：' + message, data.status, response.httpStatus);
    }

    const sessionId = getSessionId(response.headers);
    if (!sessionId) {
      throw new ApiError(
        'mobile 登录未返回 SESSION：' + JSON.stringify(data).slice(0, 200),
        data.status,
        response.httpStatus,
      );
    }
    state.sessionId = sessionId;
    const customer = (data.data && data.data.customer) || data.customer || {};
    state.customerId = firstString(customer.id);
    state.nickname = firstString(customer.nickName, customer.nickname);
  }

  async function loginUpms() {
    const code = await adapter.getCode({ appId: MINI_APP_ID });
    const response = await postForm(
      VIP_BASE,
      '/upms/wechat/login/code',
      { code, tenantId: TENANT_ID, appId: MINI_APP_ID, componentAppId: MINI_APP_ID },
      { authorization: state.token },
    );
    const data = response.data;
    if (String(data.status) !== '0') {
      throw new ApiError(
        'upms 登录失败：' + (messageOf(data) || JSON.stringify(data).slice(0, 200)),
        data.status,
        response.httpStatus,
      );
    }

    const payload = (data.data && data.data.data) || data.data || {};
    const account = payload.account || {};
    state.token = firstString(payload.token, state.token);
    state.loginId = firstString(payload.loginId, account.loginId);
    state.nickname = firstString(payload.nickname, account.nickname, state.nickname);
    state.customerId = firstString(payload.customerId, account.customerId, state.customerId);
    if (!state.loginId) {
      throw new ApiError('upms 未返回 loginId：' + JSON.stringify(data).slice(0, 200), data.status);
    }
  }

  async function saveCache() {
    if (!state.sessionId && !state.token) return;
    await adapter.cacheSet(
      'auth',
      {
        token: state.token,
        sessionId: state.sessionId,
        loginId: state.loginId,
        nickname: state.nickname,
        customerId: state.customerId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async function loadCache() {
    const cached = await adapter.cacheGet('auth', null);
    if (!cached || !cached.sessionId) return false;
    state.token = String(cached.token || '');
    state.sessionId = String(cached.sessionId || '');
    state.loginId = String(cached.loginId || '');
    state.nickname = String(cached.nickname || '');
    state.customerId = String(cached.customerId || '');
    return true;
  }

  async function clearCache() {
    state.token = '';
    state.sessionId = '';
    state.loginId = '';
    state.nickname = '';
    state.customerId = '';
    await adapter.cacheDelete('auth');
  }

  async function login() {
    await loginMobile();
    await loginUpms();
    await saveCache();
    ctx.log.info('登录成功' + (state.nickname ? '（' + state.nickname + '）' : ''));
  }

  async function mobilePost(path, data) {
    if (!state.sessionId) throw new ApiError('缺少 SESSION，请先登录');
    if (!state.loginId) throw new ApiError('缺少 loginId，请先登录');
    const response = await postForm(
      VIP_BASE,
      path,
      { ...(data || {}), uid: state.loginId, tenantId: TENANT_ID },
      {
        cookie: state.sessionId,
        authorization: state.token,
        headers: { from_env: 'app' },
      },
    );
    const sessionId = getSessionId(response.headers);
    if (sessionId) state.sessionId = sessionId;

    const result = response.data;
    if (String(result.status) === '-2') {
      throw new SessionExpiredError(messageOf(result) || '登录信息已失效');
    }
    return result;
  }

  async function checkSession() {
    try {
      const result = await mobilePost('/vip/member/getVipExtInfo', { tenantId: TENANT_ID });
      return String(result.status) === '0' || Array.isArray(result.data);
    } catch (error) {
      if (error instanceof SessionExpiredError) return false;
      return false;
    }
  }

  async function ensureSession() {
    const cached = await loadCache();
    if (cached) {
      ctx.log.info('使用缓存登录态');
      if (await checkSession()) return;
      ctx.log.info('缓存登录态失效，重新登录');
      await clearCache();
    }
    await login();
  }

  async function getExtInfo() {
    const result = await mobilePost('/vip/member/getVipExtInfo', { tenantId: TENANT_ID });
    if (String(result.status) !== '0') {
      throw new ApiError(
        '查询会员积分失败：' + (messageOf(result) || JSON.stringify(result).slice(0, 200)),
        result.status,
      );
    }
    return result.data && typeof result.data === 'object' ? result.data : {};
  }

  /**
   * 手机号授权注册：
   * updateBase 把手机号绑定到 upms 账号，register 创建洽洽会员。
   */
  async function register() {
    if (!state.token || !state.loginId) {
      try {
        await loginUpms();
      } catch (error) {
        throw new RegistrationError('注册前 upms 登录失败：' + (error.message || error), {
          step: 'loginUpms',
        });
      }
    }

    let phoneAuth;
    try {
      phoneAuth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegistrationError('获取手机号授权失败：' + (error.message || error), {
        step: 'getPhoneAuth',
      });
    }
    const authCode = firstString(
      phoneAuth && (phoneAuth.code || phoneAuth.authCode),
      phoneAuth && phoneAuth.data && (phoneAuth.data.code || phoneAuth.data.authCode),
    );
    if (!authCode) {
      throw new RegistrationError('YYB 未返回手机号授权 code，无法一键注册', {
        step: 'getPhoneAuth',
        resultKeys: phoneAuth && typeof phoneAuth === 'object' ? Object.keys(phoneAuth) : [],
      });
    }

    let update;
    try {
      update = await postForm(
        VIP_BASE,
        '/upms/wechat_user/updateBase',
        { code: authCode, uid: state.loginId, tenantId: TENANT_ID },
        { cookie: state.sessionId, authorization: state.token, headers: { from_env: 'app' } },
      );
    } catch (error) {
      throw new RegistrationError('绑定手机号请求失败：' + (error.message || error), {
        step: 'updateBase',
      });
    }
    if (String(update.data.status) !== '0') {
      throw new RegistrationError(
        '绑定手机号失败：' + (messageOf(update.data) || JSON.stringify(update.data).slice(0, 200)),
        { step: 'updateBase', status: update.data.status, message: messageOf(update.data) },
      );
    }

    let registered;
    try {
      registered = await postForm(
        VIP_BASE,
        '/vip/member/register',
        { channel: '', uid: state.loginId, tenantId: TENANT_ID },
        { cookie: state.sessionId, authorization: state.token, headers: { from_env: 'app' } },
      );
    } catch (error) {
      throw new RegistrationError('注册会员请求失败：' + (error.message || error), {
        step: 'register',
      });
    }
    const registerMessage = messageOf(registered.data);
    if (String(registered.data.status) !== '0' && !/已注册/.test(registerMessage)) {
      throw new RegistrationError('注册会员失败：' + (registerMessage || JSON.stringify(registered.data).slice(0, 200)), {
        step: 'register',
        status: registered.data.status,
        message: registerMessage,
      });
    }

    ctx.log.info('手机号授权注册成功');
    state.sessionId = '';
    state.token = '';
    state.loginId = '';
    try {
      await login();
    } catch (error) {
      throw new RegistrationError('注册后登录失败：' + (error.message || error), {
        step: 'loginAfterRegister',
      });
    }
  }

  async function checkRegistered() {
    await ensureSession();

    // 小程序签到页用 getVipExtInfo().vipLevel 判断是否已注册会员。
    let ext = null;
    try {
      ext = await getExtInfo();
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      ctx.log.warn('查询会员状态失败，继续尝试签到：' + (error.message || error));
    }
    if (
      ext &&
      typeof ext === 'object' &&
      !Array.isArray(ext) &&
      Object.keys(ext).length > 0 &&
      !ext.vipLevel
    ) {
      throw new UnregisteredError('账号缺少 vipLevel，未注册会员', { step: 'vipExtInfo' });
    }
    return ext;
  }

  return {
    adapter,
    state,
    login,
    loginMobile,
    loginUpms,
    ensureSession,
    checkRegistered,
    register,
    checkSession,
    getExtInfo,
    mobilePost,
    saveCache,
    loadCache,
    clearCache,
  };
}

module.exports = {
  createQqTask,
  MINI_APP_ID,
  TENANT_ID,
  VIP_BASE,
  MOBILE_BASE,
  MERCHANT_USER_ID,
  ApiError,
  SessionExpiredError,
  UnregisteredError,
  RegistrationError,
  formBody,
  getSessionId,
  maskPhone,
  numeric,
  todayParts,
};
