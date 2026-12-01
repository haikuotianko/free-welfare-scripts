'use strict';

/**
 * 美孚臻享俱乐部小程序每日签到。
 *
 * 迁移自青龙脚本 mobil.js（SHOPWIND/Yii2 商城）：
 *   - 所有请求走 /web/index.php?_mall_id=1&r=<route>
 *   - POST r=api/passport/login（form code）-> data.access_token
 *   - GET  r=api/kc/user/user-info / user-task 判断会员是否已注册
 *   - GET  r=api/kc/user/user-sign-info 判断今日是否已签
 *   - POST r=api/kc/user/sign-in（空 form）签到
 *
 * token 放 X-Access-Token；平台 HTTP 客户端不维护 Cookie，脚本按原逻辑手工保存 cookieJar。
 * 成功码 code==0；-1/登录失效重登一次；-9 ulp 未注册 -> manualRequired；
 * -11 或风控图形验证码不做绕过，按业务失败返回。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx46f9572cac706c22';
const BASE_URL = 'https://www.rewards.mobil.com.cn';
const MALL_ID = '1';
const APP_VERSION = '4.8.9';
const PAGE_VERSION = '120';
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const WX_UA =
  'Mozilla/5.0 (Linux; Android 10; MI 8 Build/QKQ1.190828.002; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 ' +
  'Mobile Safari/537.36 XWEB/1260059 MMWEBSDK/20240501 MMWEBID/3628 ' +
  'MicroMessenger/8.0.50.2701(0x28003252) WeChat/arm64 Weixin NetType/WIFI ' +
  'Language/zh_CN ABI/arm64 MiniProgramEnv/android';

const COMMON_HEADERS = {
  Host: 'www.rewards.mobil.com.cn',
  Connection: 'keep-alive',
  Accept: 'application/json, text/plain, */*',
  charset: 'utf-8',
  'User-Agent': WX_UA,
  'X-Form-Id-List': '[]',
  'X-App-Platform': 'wxapp',
  'X-Requested-With': 'XMLHttpRequest',
  'X-channel': 'WXapp',
  'X-App-Version': APP_VERSION,
  Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
};

const UNREG_MSG =
  '该微信号已完成商城登录，但尚未在美孚臻享俱乐部注册会员（ulp_user_id=0 / ' +
  'need_improve_user_info=1，服务端返回 -9 ulp:请先登录）。签到需先在小程序内完善会员信息/' +
  '绑定手机号注册后再跑。';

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

/** 需要先在小程序注册会员/完善信息。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function toObj(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (error) {
      return { _raw: value };
    }
  }
  return {};
}

function messageOf(result) {
  if (!result || typeof result !== 'object') return '';
  return String(result.msg || result.message || result.error || result.errmsg || result._raw || '');
}

function getByPath(source, keys) {
  let current = source;
  for (const key of keys) {
    if (!current || typeof current !== 'object' || !(key in current)) return undefined;
    current = current[key];
  }
  return current;
}

function extractToken(result) {
  const paths = [
    ['data', 'access_token'],
    ['data', 'accessToken'],
    ['data', 'token'],
    ['data', 'user', 'access_token'],
    ['data', 'user', 'accessToken'],
    ['data', 'user', 'token'],
    ['data', 'user_info', 'access_token'],
    ['data', 'user_info', 'accessToken'],
    ['data', 'user_info', 'token'],
    ['access_token'],
    ['accessToken'],
    ['token'],
  ];
  for (const path of paths) {
    const value = getByPath(result, path);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** -9 ulp:请先登录 = 会员积分平台(ulp/mefoto)未登录/未注册，不是 mall token 失效。 */
function isUlpUnregistered(result) {
  const message = messageOf(result);
  if (Number(result && result.code) === -9 && /ulp/i.test(message)) return true;
  return /ulp[:：]\s*请先登录/i.test(message);
}

/** mall 层 token 失效（排除 ulp 会员态误伤）。 */
function isLoginExpired(result) {
  if (!result) return false;
  const message = messageOf(result);
  if (/ulp/i.test(message)) return false;
  if (Number(result.code) === -1) return true;
  return /登录失效|未登录|token\s*(失效|过期|无效)|invalid.*token|请重新登录/i.test(message);
}

function needsCaptcha(result) {
  if (!result) return false;
  if (Number(result.code) === -11) return true;
  return /风险识别|验证码|校验码|滑块/.test(messageOf(result));
}

/** user-info(data.ulp_user_id / ulp_user_info) 判定会员是否已建立。 */
function hasUlpMember(userInfo) {
  const data = (userInfo && userInfo.data) || {};
  if (Number(data.ulp_user_id) > 0) return true;
  if (Array.isArray(data.ulp_user_info)) return data.ulp_user_info.length > 0;
  return Boolean(data.ulp_user_info);
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return headers[key];
  }
  return '';
}

/** Set-Cookie 可能是数组或被合并成一行；按 `name=` 边界拆分。 */
function splitSetCookie(raw) {
  const values = Array.isArray(raw) ? raw : [String(raw || '')];
  return values
    .flatMap((value) => String(value).split(/,(?=\s*[^;,=]+=)/))
    .map((part) => part.split(';')[0].trim())
    .filter(Boolean);
}

/** 日志展示用：手机号脱敏，昵称原样。 */
function displayName(value) {
  const text = String(value || '');
  if (/^1\d{10}$/.test(text)) return text.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
  return text;
}

class MobilTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.cookieJar = {};
    this.ulpUserId = 0;
    this.justLoggedIn = false;
  }

  cookieString() {
    return Object.entries(this.cookieJar)
      .filter(([, value]) => value !== undefined && value !== null && value !== '' && value !== 'deleted')
      .map(([key, value]) => `${key}=${value}`)
      .join('; ');
  }

  updateCookie(setCookie) {
    if (!setCookie) return;
    for (const item of splitSetCookie(setCookie)) {
      const index = item.indexOf('=');
      if (index <= 0) continue;
      const key = item.slice(0, index).trim();
      const value = item.slice(index + 1).trim();
      if (key) this.cookieJar[key] = value;
    }
  }

  async request(route, { method, body, contentType = 'form', query, useToken = true } = {}) {
    const verb = String(method || (body === undefined ? 'GET' : 'POST')).toUpperCase();
    const headers = { ...COMMON_HEADERS };
    if (useToken && this.token) headers['X-Access-Token'] = this.token;
    const cookie = this.cookieString();
    if (cookie) headers.Cookie = cookie;

    let rawBody;
    if (body !== undefined) {
      if (contentType === 'json') {
        headers['Content-Type'] = 'application/json';
        rawBody = typeof body === 'string' ? body : JSON.stringify(body);
      } else {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        rawBody = typeof body === 'string' ? body : new URLSearchParams(body).toString();
      }
    }

    let response;
    try {
      response = await this.a.request({
        method: verb,
        baseURL: BASE_URL,
        path: '/web/index.php',
        headers,
        query: { _mall_id: MALL_ID, r: route, ...(query || {}) },
        rawBody,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    this.updateCookie(headerValue(response.headers, 'set-cookie'));

    const result = toObj(response.data !== undefined && response.data !== null
      ? response.data
      : response.text);
    if (response.status < 200 || response.status >= 300) {
      // 业务结论有时躺在 4xx/5xx 的 JSON 体里；有 code/msg 就交给业务判定。
      if (result && ('code' in result || 'msg' in result || 'message' in result)) return result;
      throw new ApiError(
        `${route} HTTP ${response.status}: ${short(response.data ?? response.text)}`,
        null,
        response.status,
      );
    }
    return result;
  }

  async safeRequest(route, options) {
    try {
      return await this.request(route, options);
    } catch (error) {
      return { code: 500, msg: error.message || String(error) };
    }
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    this.token = '';
    const result = await this.request('api/passport/login', {
      method: 'POST',
      body: { code },
      useToken: false,
    });
    if (isUlpUnregistered(result)) {
      throw new RegisterRequiredError(UNREG_MSG);
    }
    if (Number(result.code) !== 0) {
      throw new ApiError(`业务登录失败：${messageOf(result) || short(result)}`, result.code);
    }
    const token = extractToken(result);
    if (!token) {
      throw new ApiError(`登录未返回 token：${short(result)}`, result.code);
    }
    this.token = token;
    this.ulpUserId = Number(getByPath(result, ['data', 'ulp_user_id']) || 0);
    this.justLoggedIn = true;
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (!cached || !cached.token) return false;
    this.token = String(cached.token);
    if (cached.cookieJar && typeof cached.cookieJar === 'object') {
      this.cookieJar = { ...cached.cookieJar };
    }
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      CACHE_KEY,
      {
        token: this.token,
        cookieJar: this.cookieJar,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async ensureLogin() {
    if (this.token) return;
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 token');
      return;
    }
    await this.login();
  }

  /** 只读预检：unregistered / signed / unsigned / expired / unknown。 */
  async precheck() {
    const info = await this.safeRequest('api/kc/user/user-info', { method: 'GET' });
    if (isLoginExpired(info)) return 'expired';
    if (isUlpUnregistered(info)) return 'unregistered';
    if (Number(info.code) === 0) {
      const data = info.data || {};
      const member = hasUlpMember(info);
      const name = data.nickname || data.nick_name || data.mobile || '';
      this.a.ctx.log.info(
        `会员信息：ulp_user_id=${data.ulp_user_id ?? 0}，手机号=${
          data.mobile ? '已绑定' : '未绑定'
        }，会员=${member ? '是' : '否'}`,
      );
      if (member) {
        this.a.ctx.log.info(`会员校验通过${name ? `（${displayName(name)}）` : ''}`);
      }
      const task = await this.safeRequest('api/kc/user/user-task', { method: 'GET' });
      const needImprove =
        Number(getByPath(task, ['data', 'data', 'need_improve_user_info'])) === 1;
      this.a.ctx.log.info(
        '会员任务：' + short(JSON.stringify(getByPath(task, ['data', 'data']) || {}), 500),
      );
      if (needImprove) {
        this.a.ctx.log.info('会员资料状态：need_improve_user_info=1（仍需完善资料）');
      }
      if (!member || needImprove) return 'unregistered';
    } else {
      this.a.ctx.log.warn(`会员信息异常：${messageOf(info) || short(info)}`);
    }

    const signInfo = await this.safeRequest('api/kc/user/user-sign-info', { method: 'GET' });
    if (isLoginExpired(signInfo)) return 'expired';
    if (isUlpUnregistered(signInfo)) return 'unregistered';
    if (Number(signInfo.code) === 0) {
      return (signInfo.data || {}).now_date_is_sign ? 'signed' : 'unsigned';
    }
    return 'unknown';
  }

  doSign() {
    return this.request('api/kc/user/sign-in', { method: 'POST', body: '' });
  }

  reportSign(result) {
    if (Number(result.code) === 0) {
      const data = result.data || {};
      const days = data.sign_continue_text || data.sign_continue_day || data.sign_continue || '';
      const points = data.sign_once_point || data.point || '';
      if (data.now_date_is_sign) {
        return {
          ok: true,
          alreadyDone: false,
          message:
            '签到成功' +
            (days ? `，已累计签到 ${days} 天` : '') +
            (points ? `，本次 +${points} 积分` : ''),
          days: days || null,
          points: points || null,
        };
      }
      return {
        ok: true,
        alreadyDone: false,
        message: `签到已处理：${short(result)}`,
        days: days || null,
        points: points || null,
      };
    }

    const message = messageOf(result);
    if (isUlpUnregistered(result)) {
      throw new RegisterRequiredError(UNREG_MSG);
    }
    if (/已签|已经签|签到过|重复|already/i.test(message)) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）` };
    }
    if (needsCaptcha(result)) {
      return {
        ok: false,
        alreadyDone: false,
        message: `触发风控图形验证码（${message || '风险识别'}）；按规则不自动绕过，请稍后手动在小程序内签到或降低频率`,
        code: Number(result.code),
      };
    }
    return {
      ok: false,
      alreadyDone: false,
      message: `签到失败：${message || short(result)}`,
      code: Number(result.code),
    };
  }

  async run() {
    await this.ensureLogin();

    let state = await this.precheck();
    if (state === 'expired' && !this.justLoggedIn) {
      this.a.ctx.log.info('token 失效，重新登录后重试');
      await this.login();
      state = await this.precheck();
    }
    if (state === 'unregistered') throw new RegisterRequiredError(UNREG_MSG);
    if (state === 'expired') throw new SessionExpiredError('登录态失效，无法读取会员信息');
    if (state === 'signed') {
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }

    await this.a.sleep(1500 + Math.floor(Math.random() * 2000));
    let result = await this.doSign();

    if (isLoginExpired(result) && !this.justLoggedIn) {
      this.a.ctx.log.info('签到时 token 失效，重新登录后重试');
      await this.login();
      await this.a.sleep(1500 + Math.floor(Math.random() * 1500));
      result = await this.doSign();
    }

    const reported = this.reportSign(result);
    return { ...reported, ulpUserId: this.ulpUserId };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MobilTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: {
        ulpUserId: result.ulpUserId || null,
        days: result.days || null,
        points: result.points || null,
      },
      details: result.ok ? undefined : { code: result.code },
    };
  },
  MobilTask,
  RegisterRequiredError,
  SessionExpiredError,
  ApiError,
  extractToken,
  isUlpUnregistered,
  __test: {
    toObj,
    getByPath,
    extractToken,
    isUlpUnregistered,
    isLoginExpired,
    needsCaptcha,
    hasUlpMember,
    splitSetCookie,
  },
};
