'use strict';

/**
 * 比亚迪海洋（微信小程序）每日签到。
 *
 * 迁移自青龙脚本 mini-program/bydhy.js，改用平台 ctx：
 *   - ctx.yyb.getCode() 取 wx.login code
 *   - ctx.http 走应用白名单（mina.bydoceanauto.com）
 *   - ctx.cache 按账号保存当天 session
 *   - ctx.log 输出日志
 *
 * 接口：
 *   POST https://mina.bydoceanauto.com/?service=mina.decryptCode
 *        body = AES-128-CBC({ code })
 *        -> 解密后取 session_id
 *   POST https://mina.bydoceanauto.com/?s=ForCommonUcSrv.forward&serviceDir=activity/sign/signIn
 *        body = AES-128-CBC({ date, belong_brand, session_id, app_version, app_client })
 *        -> ret=0 成功；ret=200 或 msg 含已签到视为重复签到；
 *           ret=50010 清缓存重登重试一次，仍失败说明账号未完成升级/注册。
 *
 * 注意：AES_KEY / AES_IV / APP_KEY / APP_SECRET 是该小程序固定的应用常量，
 * 不是个人账号凭据；小程序换版本时可能变化。
 */

const crypto = require('crypto');
const { createLegacyAdapter } = require('@free-welfare/sdk');

// ==================== 固定配置 ====================
const MINI_APP_ID = 'wxf62054ec313d6f53';
const BASE_URL = 'https://mina.bydoceanauto.com';
const LOGIN_URL = BASE_URL + '/?service=mina.decryptCode';
const SIGN_URL =
  BASE_URL +
  '/?s=ForCommonUcSrv.forward&serviceDir=activity/sign/signIn';

// 小程序固定加密参数（应用级常量，不是个人凭据）。
const AES_KEY = '3993014457161851';
const AES_IV = 'PDVcDRWMrBlLHTqh';
const APP_KEY = 'hyMinaApi';
const APP_SECRET = 'Kfl%BOk6C5PwARw8';

const APP_VERSION = '460';
const PAGE_VERSION = '115';
const REQUEST_TIMEOUT_MS = 20000;
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;

const USER_AGENT = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  'AppleWebKit/537.36 (KHTML, like Gecko)',
  'Chrome/126.0.0.0 Safari/537.36',
  'MicroMessenger/7.0.20.1781(0x6700143B)',
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF',
].join(' ');

// ==================== AES / 请求头 ====================
function aesEncrypt(text) {
  const cipher = crypto.createCipheriv('aes-128-cbc', AES_KEY, AES_IV);
  return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString(
    'base64'
  );
}

function aesDecrypt(encoded) {
  try {
    const decipher = crypto.createDecipheriv('aes-128-cbc', AES_KEY, AES_IV);
    return Buffer.concat([
      decipher.update(Buffer.from(encoded, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch (error) {
    return '';
  }
}

function randomString(length) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let value = '';
  for (let index = 0; index < length; index += 1) {
    value += chars[Math.floor(Math.random() * chars.length)];
  }
  return value;
}

/** 每次请求生成 Nonce/Curtime/Checksum，checksum = sha256(APPSECRET+nonce+curtime)。 */
function buildHeaders() {
  const nonce = randomString(16);
  const curtime = String(Math.floor(Date.now() / 1000));
  const traceId =
    typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : crypto.randomBytes(16).toString('hex');
  return {
    'Content-Type': 'application/json',
    'X-Clienttraceid': 'mina-' + traceId,
    Nonce: nonce,
    Curtime: curtime,
    Checksum: crypto
      .createHash('sha256')
      .update(APP_SECRET + nonce + curtime)
      .digest('hex'),
    Appkey: APP_KEY,
    'User-Agent': USER_AGENT,
    Xweb_xhr: '1',
    Accept: '*/*',
    Referer:
      'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
  };
}

/** 隐藏 session_id/code/token 等字段，错误日志只保留有限摘要。 */
function safeSummary(value) {
  let text = '';
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (error) {
    text = String(value);
  }
  return String(text || '')
    .replace(/"(session_id|sessionId|code|token)"\s*:\s*"[^"]*"/gi, '"$1":"***"')
    .slice(0, 200);
}

/**
 * 解析 BYD 响应：
 *   - 服务端可能直接返回 JSON；
 *   - 也可能返回 AES 加密后的 base64（甚至 JSON 字符串里再包一层）。
 */
function decodeResponse(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    parsed = raw;
  }

  if (typeof parsed === 'string') {
    const decrypted = aesDecrypt(parsed);
    if (!decrypted) return null;
    try {
      return JSON.parse(decrypted);
    } catch (error) {
      return null;
    }
  }

  if (parsed && typeof parsed === 'object') return parsed;
  return null;
}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function localDay(date) {
  return (
    date.getFullYear() +
    '-' +
    String(date.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(date.getDate()).padStart(2, '0')
  );
}

function isSameLocalDay(isoText, now) {
  const date = new Date(isoText);
  if (Number.isNaN(date.getTime())) return false;
  return localDay(date) === localDay(now || new Date());
}

/**
 * 纯函数：把签到接口返回解释成统一动作，方便离线测试。
 *
 * - ret=0：签到成功
 * - ret=200 或 msg 含“已签/重复”：当天已签到，按成功处理，不算失败
 * - ret=50010：缓存 session 可能已失效，调用方清缓存重登后重试一次
 * - msg 含 session/登录/失效：session 过期，需要重新登录
 * - 其他：失败，原样带回 ret 和 msg
 *
 * @param {object} result 解密后的签到响应
 * @returns {{ action: 'success'|'duplicate'|'relogin'|'expired'|'failed', message: string, integral: number|null, continuous: number|null }}
 */
function interpretSignResult(result) {
  const payload = result && typeof result === 'object' ? result : {};
  const ret = Number(payload.ret);
  const message = String(payload.msg || payload.message || '').trim();
  const data =
    payload.data && typeof payload.data === 'object' ? payload.data : {};

  const integral = toNumber(data.integral);
  const continuous = toNumber(
    data.continuous !== undefined ? data.continuous : data.durationDays
  );

  const details = [];
  if (data.integral !== undefined) details.push('积分 ' + data.integral);
  const days = data.continuous !== undefined ? data.continuous : data.durationDays;
  if (days !== undefined) details.push('连续 ' + days + ' 天');
  const detailText = details.length ? '，' + details.join('，') : '';
  const suffix = message ? '（' + message + '）' : '';

  if (ret === 0) {
    return {
      action: 'success',
      message: '签到成功' + detailText + suffix,
      integral,
      continuous,
    };
  }

  if (ret === 200) {
    return {
      action: 'duplicate',
      message: '今日已签到' + detailText + suffix,
      integral,
      continuous,
    };
  }

  if (/已签|签到过|重复|已完成/.test(message)) {
    return {
      action: 'duplicate',
      message: '今日已签到' + suffix,
      integral,
      continuous,
    };
  }

  if (ret === 50010) {
    return {
      action: 'relogin',
      message: message || '接口返回 50010',
      integral,
      continuous,
    };
  }

  if (/session|登录|未授权|失效|过期|token/i.test(message)) {
    return {
      action: 'expired',
      message: message || 'session 已失效',
      integral,
      continuous,
    };
  }

  return {
    action: 'failed',
    message:
      '签到失败（ret=' +
      (Number.isFinite(ret) ? ret : '未知') +
      '）' +
      (message ? '：' + message : '：' + safeSummary(payload)),
    integral,
    continuous,
  };
}

class SessionExpiredError extends Error {}

// ==================== 单个账号 ====================
class BydhyTask {
  constructor(adapter) {
    this.a = adapter;
    this.sessionId = '';
  }

  /** 加密请求体 -> POST -> 解密/解析响应。 */
  async postEncrypted(url, payload) {
    const body = aesEncrypt(JSON.stringify(payload));
    const response = await this.a.request({
      method: 'POST',
      url,
      headers: buildHeaders(),
      rawBody: body,
      responseType: 'text',
      timeoutMs: REQUEST_TIMEOUT_MS,
    });

    const data = decodeResponse(response.text);
    if (!data || typeof data !== 'object') {
      throw new Error('接口返回无法解析（HTTP ' + response.status + '）');
    }
    return data;
  }

  async readSession() {
    const cache = await this.a.cacheGet(CACHE_KEY, {});
    const item = cache && typeof cache === 'object' ? cache : {};
    if (typeof item.sessionId !== 'string' || !item.updatedAt) return '';
    // 只复用当天获取的 session；跨天重新登录，减少旧会话导致的 50010。
    return isSameLocalDay(item.updatedAt) ? item.sessionId : '';
  }

  async saveSession(sessionId) {
    await this.a.cacheSet(
      CACHE_KEY,
      { sessionId, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS
    );
  }

  async clearSession() {
    await this.a.cacheDelete(CACHE_KEY);
  }

  /** 用 YYB code 换 BYD session_id。 */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.postEncrypted(LOGIN_URL, { code });
    const data =
      result.data && typeof result.data === 'object' ? result.data : {};
    const sessionId = String(result.session_id || data.session_id || '').trim();

    if (!sessionId) {
      throw new Error('登录未返回 session_id：' + safeSummary(result));
    }

    this.sessionId = sessionId;
    await this.saveSession(sessionId);
    this.a.ctx.log.info('登录成功');
  }

  /** 签到；session 失效或返回 50010 时抛出 SessionExpiredError，由 run() 重登重试。 */
  async sign() {
    const result = await this.postEncrypted(SIGN_URL, {
      date: '',
      belong_brand: 'hy',
      session_id: this.sessionId,
      app_version: APP_VERSION,
      app_client: 'mina',
    });

    const outcome = interpretSignResult(result);
    if (outcome.action === 'expired' || outcome.action === 'relogin') {
      const error = new SessionExpiredError(outcome.message);
      error.reason = outcome.action;
      throw error;
    }

    return {
      ok: outcome.action === 'success' || outcome.action === 'duplicate',
      alreadyDone: outcome.action === 'duplicate',
      message: outcome.message,
      integral: outcome.integral,
      continuous: outcome.continuous,
    };
  }

  /** 优先用当天缓存 session；失效或 50010 时清缓存、重新登录，只重试一次。 */
  async run() {
    this.sessionId = await this.readSession();
    if (this.sessionId) {
      this.a.ctx.log.info('使用当天缓存 session');
    } else {
      await this.login();
    }

    try {
      return await this.sign();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;

      this.a.ctx.log.warn(
        error.reason === 'relogin'
          ? '签到返回 50010，清除缓存 session 后重新登录，重试一次'
          : 'session 失效，重新登录后重试一次'
      );
      await this.clearSession();
      this.sessionId = '';
      await this.login();

      try {
        return await this.sign();
      } catch (retryError) {
        // 重登后仍返回 50010，才判定账号未升级，避免把临时异常当成账号问题。
        if (
          retryError instanceof SessionExpiredError &&
          retryError.reason === 'relogin'
        ) {
          return {
            ok: false,
            alreadyDone: false,
            message:
              '账号未在比亚迪 App 完成升级/注册（ret=50010）：' +
              retryError.message,
            integral: null,
            continuous: null,
          };
        }
        if (retryError instanceof SessionExpiredError) {
          throw this.a.ctx.authExpired(retryError.message);
        }
        throw retryError;
      }
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new BydhyTask(adapter);
    const result = await task.run();

    if (result.ok) {
      ctx.log.info(result.message);
    } else {
      ctx.log.warn(result.message);
    }

    // 源脚本只有签到接口：data.integral 是签到响应里的积分数值，
    // 无法确认是账户余额；源脚本也没有积分余额查询接口，所以不同步 ctx.points。
    const data = {};
    if (typeof result.integral === 'number') data.integral = result.integral;
    if (typeof result.continuous === 'number') data.continuous = result.continuous;

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: Object.keys(data).length ? data : undefined,
    };
  },
  __test: {
    aesEncrypt,
    aesDecrypt,
    decodeResponse,
    buildHeaders,
    interpretSignResult,
    isSameLocalDay,
  },
};
