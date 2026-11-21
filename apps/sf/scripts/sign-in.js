'use strict';

/**
 * 顺丰速运小程序每日签到。
 *
 * 迁移自青龙脚本 wxapp/sf.js，并按 2026-11 最新小程序（749）更新：
 *   1. ctx.yyb.getCode 取 code
 *   2. GET  https://ucmp.sf-express.com/wxaccess/weixin/appOnLogin?code=&publicId=
 *          -> { sessionId, openid }
 *   3. POST https://ucmp.sf-express.com/wxopen/weixin/wxMemIsBind
 *          判断是否已绑定顺丰会员（obj.mobile）
 *   4. GET  https://ucmp.sf-express.com/proxy/esgcempcore/memberNonactivity/
 *          integralSignV2Service/getTodaySign 判断今日是否已签
 *   5. POST https://ucmp.sf-express.com/wechat-act/wxapp/signIn 签到
 *
 * 最新签名（来自小程序 config/sign.js + @inc/utils signMD5）：
 *   sign = md5(`appId=wxapp-valid-0328&nonceStr=<32位随机>&requestBody={}&key=<key>`).toUpperCase()
 *   头 { appId, sign, nonceStr, suuid=sessionId, wxapp-version=V17.83, ... }
 *
 * 没有绑定手机号表示该微信号未注册/未绑定顺丰会员；抛出 ctx.manualRequired。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxd4185d00bf7e08ac';
const PUBLIC_ID = 'gh_f9d9fca26a50';
const PAGE_VERSION = '749';
const APP_VERSION = 'V17.83';
const SIGN_APP_ID = 'wxapp-valid-0328';
const SIGN_KEY = '2b08f7f6bf564a1dada1570535fd44ba';
const UCMP_BASE = 'https://ucmp.sf-express.com';
const MCS_BASE = 'https://mcs-mimp-web.sf-express.com';
const MCS_TOKEN = 'wwesldfs29aniversaryvdld29';
const MCS_SYS_CODE = 'MCS-MIMP-CORE';
const EP_TODAY_SIGN =
  '/proxy/esgcempcore/memberNonactivity/integralSignV2Service/getTodaySign';
const EP_MEMBER_BIND = '/wxopen/weixin/wxMemIsBind';
const EP_SIGN =
  '/mcs-mimp/commonPost/~memberNonactivity~integralSignV2Service~sign';
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT_MP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) XWEB/19027';
const USER_AGENT_H5 =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_2 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.69(0x1800452d) NetType/WIFI Language/zh_CN';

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

/** 微信号未注册/未绑定顺丰会员。 */
class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || { action: 'register' };
  }
}

function short(value, max = 240) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return headers[key];
  }
  return '';
}

/** Node fetch 会把多条 Set-Cookie 合并成一行；按 cookie-name= 边界拆分。 */
function splitSetCookie(raw) {
  if (!raw) return [];
  const values = Array.isArray(raw) ? raw : [String(raw)];
  return values.flatMap((value) => String(value).split(/,(?=\s*[^;,=\s]+=)/));
}

/** 保留原脚本的 cookie jar 行为：只取 name=value，忽略 deleted。 */
function absorbSetCookie(raw, jar) {
  for (const line of splitSetCookie(raw)) {
    const first = String(line).split(';')[0];
    const index = first.indexOf('=');
    if (index <= 0) continue;
    const key = first.slice(0, index).trim();
    const value = first.slice(index + 1).trim();
    if (key && value && value !== 'deleted') jar[key] = value;
  }
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .map(([key, value]) => `${key}=${value}`)
    .join('; ');
}

function objectOrJson(data, text) {
  if (data && typeof data === 'object') return data;
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch (error) {
      return {};
    }
  }
  if (text) {
    try {
      return JSON.parse(text);
    } catch (error) {
      return {};
    }
  }
  return {};
}

function isSessionMessage(message) {
  return /用户信息失效|退出重新进入|未登录|登录失效|未授权|请登录|会话失效|session/i.test(
    String(message || ''),
  );
}

function randomString(length = 32) {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let text = '';
  for (let index = 0; index < length; index += 1) {
    text += chars[Math.floor(Math.random() * chars.length)];
  }
  return text;
}

/** 最新小程序统一签名：appId + nonceStr + requestBody + key。 */
function signHeaders(crypto, body) {
  const nonceStr = randomString(32);
  const requestBody = JSON.stringify(body === undefined ? {} : body);
  const raw = `appId=${SIGN_APP_ID}&nonceStr=${nonceStr}&requestBody=${requestBody}&key=${SIGN_KEY}`;
  return {
    appId: SIGN_APP_ID,
    sign: crypto.md5(raw).toUpperCase(),
    nonceStr,
  };
}

/** H5/积分接口签名：token + timestamp + sysCode，头名注意大小写。 */
function mcsSignHeaders(crypto) {
  const timestamp = String(Date.now());
  const raw = `token=${MCS_TOKEN}&timestamp=${timestamp}&sysCode=${MCS_SYS_CODE}`;
  return {
    signature: crypto.md5(raw),
    timestamp,
    sysCode: MCS_SYS_CODE,
  };
}

class SfTask {
  constructor(adapter) {
    this.a = adapter;
    this.jar = {};
    this.sessionId = '';
    this.fromCache = false;
    this.bound = false;
  }

  async getCode() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    if (!code || typeof code !== 'string') throw new ApiError('YYB 未返回 code');
    return code;
  }

  async appOnLogin(code) {
    const data = await this.requestJson('/wxaccess/weixin/appOnLogin', {
      method: 'GET',
      query: { code, publicId: PUBLIC_ID },
    });
    const sessionId =
      data.sessionId || data.sessionID || (data.obj && data.obj.sessionId) || '';
    const openid = data.openid || data.openId || (data.obj && data.obj.openid) || '';
    if (!sessionId) {
      throw new ApiError('appOnLogin 未返回 sessionId：' + short(data), data.code, 200);
    }
    return { sessionId: String(sessionId), openid: String(openid || '') };
  }

  headers(signBody = {}) {
    return {
      'User-Agent': USER_AGENT_MP,
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'wxapp-version': APP_VERSION,
      envVersion: 'release',
      deviceId: 'WA' + randomString(16),
      msgid: 'WA' + randomString(16),
      suuid: this.sessionId || '',
      'grey-mobile-rem': String(Math.floor(Math.random() * 10)),
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      ...signHeaders(this.a.ctx.crypto, signBody),
    };
  }

  async requestJson(apiPath, { method = 'POST', body = {}, query } = {}) {
    const upper = String(method).toUpperCase();
    const response = await this.a.request({
      method: upper,
      url: UCMP_BASE + apiPath,
      headers: this.headers(body),
      ...(query ? { query } : {}),
      body: upper === 'GET' ? undefined : body,
      timeoutMs: 25000,
    });
    absorbSetCookie(
      response.setCookies || headerValue(response.headers, 'set-cookie'),
      this.jar,
    );

    const result = objectOrJson(response.data, response.text);
    if (response.status < 200 || response.status >= 300) {
      throw new ApiError(
        `${apiPath} HTTP ${response.status}：${short(result)}`,
        result.errorCode || result.code,
        response.status,
      );
    }
    return result;
  }

  /** 手动跟随重定向，逐跳吸收 Set-Cookie（平台 HTTP 客户端不维护 cookie jar）。 */
  async getFollow(url, headers, maxHops = 10) {
    let currentUrl = url;
    let response = null;
    for (let hop = 0; hop < maxHops; hop += 1) {
      response = await this.a.ctx.http.request({
        method: 'GET',
        url: currentUrl,
        headers: { ...headers, Cookie: cookieHeader(this.jar) },
        responseType: 'text',
        timeoutMs: 25000,
        followRedirects: false,
      });
      absorbSetCookie(
        response.setCookies || headerValue(response.headers, 'set-cookie'),
        this.jar,
      );
      const location = headerValue(response.headers, 'location');
      if (response.status >= 300 && response.status < 400 && location) {
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      break;
    }
    return response;
  }

  /** 打开积分 H5，补全 H5 侧会话 Cookie；H5 的签到接口依赖这些 Cookie。 */
  async enrichSession(sessionId) {
    const bizCode = JSON.stringify({
      path: '/up-member/newPoints',
      linkCode: 'SFAC20230803190840424',
      supportShare: 'YES',
      subCategoryCode: '1',
      from: 'mypoint',
      categoryCode: '1',
    });
    const url =
      `${UCMP_BASE}/wechat-act/weixin/activity/sfnewactivity?bizCode=${encodeURIComponent(bizCode)}` +
      `&regSource=mypoint&citycode=025&cityname=${encodeURIComponent('广州')}` +
      `&wxapp-version=${APP_VERSION}&suuid=${sessionId}`;
    const response = await this.getFollow(url, {
      'User-Agent': USER_AGENT_H5,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });
    return response;
  }

  async login() {
    const code = await this.getCode();
    const { sessionId } = await this.appOnLogin(code);
    this.sessionId = sessionId;
    this.fromCache = false;
    try {
      await this.enrichSession(sessionId);
    } catch (error) {
      this.a.ctx.log.warn('打开积分 H5 失败：' + (error.message || error));
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功（UCMP sessionId 已获取）');
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (cached && cached.sessionId && cached.jar) {
      this.jar = { ...cached.jar };
      this.sessionId = String(cached.sessionId);
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.sessionId) return;
    await this.a.cacheSet(
      CACHE_KEY,
      { sessionId: this.sessionId, jar: this.jar, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.jar = {};
    this.sessionId = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async ensureLogin() {
    if (await this.loadCache()) {
      this.fromCache = true;
      this.a.ctx.log.info('使用缓存会话');
      return;
    }
    await this.login();
  }

  /** 绑定信息：obj.mobile / obj.memId 表示已注册顺丰会员。 */
  async memberBind(retry = true) {
    const result = await this.requestJson(EP_MEMBER_BIND, { method: 'POST', body: {} });
    if (!result || result.success !== true) {
      const message = (result && (result.errorMessage || result.msg)) || short(result);
      if (retry && this.fromCache && isSessionMessage(message)) {
        this.a.ctx.log.info('缓存会话失效，重新登录后重试：' + message);
        await this.clearCache();
        await this.login();
        return this.memberBind(false);
      }
      return { bound: false, message };
    }
    const obj = result.obj || {};
    this.bound = Boolean(obj.mobile || obj.memId);
    if (this.bound) {
      this.a.ctx.log.info('会员校验通过（已绑定顺丰会员）');
    }
    return { bound: this.bound, message: '', raw: obj };
  }

  async todaySigned(retry = true) {
    const result = await this.requestJson(EP_TODAY_SIGN, { method: 'GET', body: {} });
    if (!result || result.success !== true) {
      const message = (result && (result.errorMessage || result.msg)) || short(result);
      if (retry && this.fromCache && isSessionMessage(message)) {
        this.a.ctx.log.info('查询签到状态时会话失效，重新登录后重试：' + message);
        await this.clearCache();
        await this.login();
        return this.todaySigned(false);
      }
      this.a.ctx.log.warn('查询今日签到状态失败：' + message);
      return false;
    }
    return Boolean(result.obj && result.obj.signed === true);
  }

  async mcsPost(apiPath, body) {
    const response = await this.a.request({
      method: 'POST',
      url: MCS_BASE + apiPath,
      headers: {
        Host: 'mcs-mimp-web.sf-express.com',
        'User-Agent': USER_AGENT_MP,
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        platform: 'OTHER',
        channel: 'mypoint',
        Origin: 'https://mcs-mimp-web.sf-express.com',
        Referer: 'https://mcs-mimp-web.sf-express.com/up-member/newPoints',
        Cookie: cookieHeader(this.jar),
        ...mcsSignHeaders(this.a.ctx.crypto),
      },
      body: body || {},
      timeoutMs: 25000,
    });
    absorbSetCookie(
      response.setCookies || headerValue(response.headers, 'set-cookie'),
      this.jar,
    );
    const result = objectOrJson(response.data, response.text);
    if (!result || result.success === undefined) {
      this.a.ctx.log.info(
        '签到接口响应：HTTP ' +
          response.status +
          ' ' +
          short(response.data === undefined ? response.text : response.data),
      );
    }
    return result;
  }

  async sign(retry = true) {
    const result = await this.mcsPost(EP_SIGN, { tab: 2 });

    if (result && result.success) {
      const obj = result.obj || {};
      const day = obj.dayCount === undefined || obj.dayCount === null ? '-' : obj.dayCount;
      const total =
        obj.totalCount === undefined || obj.totalCount === null ? '-' : obj.totalCount;
      const award = obj.award || {};
      const awardName = award.giftBagName || '';
      const data = {
        signed: obj.signed !== false,
        dayCount: day,
        totalCount: total,
        awardType: obj.awardType || null,
        awardNum: obj.awardNum ?? null,
        awardName: awardName || null,
      };
      const awardText = awardName ? `，获得【${awardName}】` : '';
      if (obj.signed === false) {
        return {
          ok: true,
          alreadyDone: false,
          message: `签到已处理：第 ${day} 天，累计 ${total} 天${awardText}`,
          data,
        };
      }
      return {
        ok: true,
        alreadyDone: false,
        message: `签到成功：第 ${day} 天，累计 ${total} 天${awardText}`,
        data,
      };
    }

    const message = (result && (result.errorMessage || result.msg)) || short(result);
    if (/已签|签到过|重复|已完成/.test(String(message))) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）`, data: null };
    }
    if (retry && this.fromCache && isSessionMessage(message)) {
      this.a.ctx.log.info('签到时缓存会话失效，重新登录后重试：' + message);
      await this.clearCache();
      await this.login();
      return this.sign(false);
    }
    if (isSessionMessage(message)) {
      throw new SessionExpiredError('签到返回登录态失效：' + message);
    }
    return { ok: false, alreadyDone: false, message: `签到失败：${message}`, data: null };
  }

  async run() {
    await this.ensureLogin();
    const bind = await this.memberBind();
    if (!bind.bound) {
      throw new RegisterRequiredError(
        '未注册/未绑定顺丰会员：' + (bind.message || 'wxMemIsBind 未返回手机号'),
        { action: 'register' },
      );
    }
    if (await this.todaySigned()) {
      return { ok: true, alreadyDone: true, message: '今日已签到', data: { bound: true } };
    }
    const result = await this.sign();
    if (result.ok) await this.saveCache();
    return { ...result, data: { ...(result.data || {}), bound: this.bound } };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new SfTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, {
          details: error.details || { action: 'register' },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('顺丰登录态失效：' + (error.message || '会话已过期'));
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.data,
    };
  },
  SfTask,
  __test: {
    absorbSetCookie,
    cookieHeader,
    objectOrJson,
    signHeaders,
    splitSetCookie,
  },
};
