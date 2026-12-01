'use strict';

/**
 * 海澜之家（种树游戏）小程序每日签到。
 *
 * 迁移自青龙脚本 hlzj.js：
 *   - ctx.yyb.getCode 取新鲜 code
 *   - POST wxa-tp.ezrpro.com WxAppOnLoginNew 用 code 换 unionId
 *   - POST /server/api/authorized-login 用 unionId 换业务 token / userId
 *   - 业务体签名 md5("ff"+nonce+"nn"+timestamp+userId+"mm")
 *   - POST /server/api/day-list 查签到状态
 *   - POST /server/api/day-sign 签到
 *   - POST /server/api/user/get-today-water 领今日电力（best-effort）
 *   - 业务成功码 code=200
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx315431cc3b5e930f';
const EZR_BRAND_ID = '5896';
const CONVERT_URL = 'https://wxa-tp.ezrpro.com/myvip/Base/User/WxAppOnLoginNew';
const BASE_URL = 'https://gmdevpro.hlzjppgl.cn';
const PAGE_VERSION = '38';

const EP_LOGIN = '/server/api/authorized-login';
const EP_DAY_LIST = '/server/api/day-list';
const EP_DAY_SIGN = '/server/api/day-sign';
const EP_TODAY_WATER = '/server/api/user/get-today-water';

const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const SIGNATURE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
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

function randChars(length) {
  let value = '';
  for (let index = 0; index < length; index += 1) {
    value += SIGNATURE_CHARS[Math.floor(Math.random() * SIGNATURE_CHARS.length)];
  }
  return value;
}

function getPingDate(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    now.getFullYear() +
    '-' +
    pad(now.getMonth() + 1) +
    '-' +
    pad(now.getDate()) +
    ' ' +
    pad(now.getHours()) +
    ':' +
    pad(now.getMinutes()) +
    ':' +
    pad(now.getSeconds())
  );
}

/** 业务签名体：md5("ff"+nonce+"nn"+timestamp+userId+"mm")。 */
function createSignedBody(crypto, data, userId) {
  const nonce = randChars(20);
  const timestamp = Date.now().toString();
  return {
    ...data,
    nonce,
    timestamp,
    sign: crypto.md5('ff' + nonce + 'nn' + timestamp + (userId || '') + 'mm'),
  };
}

class HlzjTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.unionId = '';
    this.userId = '';
    this.treeId = '';
    this.inviteId = String(
      adapter.ctx.env.get('HLZJ_INVITE_ID') || adapter.ctx.env.get('hlzj_invite') || '',
    ).trim();
  }

  referer() {
    return 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html';
  }

  /** 用新鲜 code 换取 EZR 登录会话（UnionId/SessionId/VipId/Fields）。 */
  async fetchLoginSession() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const headers = {
      'Content-Type': 'application/json',
      'ezr-sp': '2',
      'ezr-source': 'weapp',
      'ezr-brand-id': EZR_BRAND_ID,
      'uber-trace-id': randChars(16) + ':' + randChars(16) + ':0:1',
      'ezr-client-name': 'EZR.FE.MultiMall.Mini',
      Referer: this.referer(),
      'User-Agent': USER_AGENT,
      charset: 'utf-8',
    };
    const body = {
      code,
      CommonIdType: '',
      CommonId: '',
      ShopId: 0,
      CommonIdSource: 0,
      Latitude: 0,
      Longitude: 0,
      PingId: randChars(32),
      PingDate: getPingDate(),
    };

    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: CONVERT_URL,
        headers,
        body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('code 换 unionId 请求失败：' + (error.message || error));
    }

    const data = response.data;
    if (!data || typeof data !== 'object') {
      throw new ApiError(
        'code 换 unionId 失败：HTTP ' + response.status + '：' + short(data),
        undefined,
        response.status,
      );
    }
    if (!data.Success) {
      throw new ApiError('code 换 unionId 失败：' + (data.Msg || short(data)));
    }
    const result = data.Result || {};
    if (!result.UnionId) {
      throw new ApiError('code 换 unionId 未返回 UnionId：' + short(data));
    }
    return result;
  }

  /** 用新鲜 code 走厂商服务端 code->session 换取 unionId。 */
  async convertCodeToUnion() {
    const result = await this.fetchLoginSession();
    return String(result.UnionId);
  }

  async bizRequest(apiPath, bodyData = {}, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: '*/*',
      Origin: BASE_URL,
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'User-Agent': USER_AGENT,
      Referer: this.referer(),
    };
    if (!options.delToken && this.token) headers.Authorization = 'Bearer ' + this.token;

    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: BASE_URL + apiPath,
        headers,
        body: createSignedBody(this.a.ctx.crypto, bodyData, this.userId || ''),
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }

    const data = response.data;
    if (data && typeof data === 'object') return data;
    return {
      code: response.status,
      message: 'HTTP ' + response.status + '：' + short(data),
    };
  }

  isAuthErr(result) {
    const code = Number(result && result.code);
    const message = String((result && (result.message || result.msg)) || '');
    if ([309, 401, 403, 4001, 4003].includes(code)) return true;
    return /token|登录|未授权|失效|过期|未登录|鉴权|授权|会话/i.test(message);
  }

  isUnregistered(message) {
    return /未注册.*会员|注册商城会员|绑定手机号|未绑定手机|未激活|请先.*绑定|请先.*注册/.test(
      String(message || ''),
    );
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (cached && cached.token && cached.userId) {
      this.token = String(cached.token);
      this.unionId = String(cached.unionId || '');
      this.userId = String(cached.userId);
      this.treeId = String(cached.treeId || '');
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token || !this.userId) return;
    await this.a.cacheSet(
      CACHE_KEY,
      {
        token: this.token,
        unionId: this.unionId,
        userId: this.userId,
        treeId: this.treeId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.unionId = '';
    this.userId = '';
    this.treeId = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async login() {
    this.unionId = await this.convertCodeToUnion();
    this.a.ctx.log.info('换取 unionId 成功');

    // 登录请求以空 userId 签名。
    this.userId = '';
    const result = await this.bizRequest(
      EP_LOGIN,
      { union_id: this.unionId, invite_user_id: this.inviteId },
      { delToken: true },
    );

    if (Number(result.code) !== 200) {
      const message = messageOf(result);
      if (/注册|未激活|会员|绑定/.test(message)) {
        throw new RegistrationError(message, { action: 'register', step: 'login' });
      }
      throw new ApiError('授权登录失败：' + message, result.code);
    }

    const data = result.data || {};
    const info = data.user_info || {};
    this.token = String(data.token || '');
    this.userId = info.id !== undefined && info.id !== null ? String(info.id) : '';
    this.treeId = info.tree_id !== undefined && info.tree_id !== null ? String(info.tree_id) : '';
    if (!this.token || !this.userId) {
      throw new ApiError('授权登录未返回 token/userId：' + short(result));
    }

    await this.saveCache();
    this.a.ctx.log.info('登录成功' + (info.nick_name ? '（' + info.nick_name + '）' : ''));
  }

  /** 每日电力奖励，best-effort，不影响签到判定。 */
  async claimWater() {
    try {
      const result = await this.bizRequest(EP_TODAY_WATER, {});
      if (Number(result.code) === 200 && result.data) {
        this.a.ctx.log.info('已领取今日电力：' + (result.data.get_water ?? '?'));
      }
    } catch (error) {
      this.a.ctx.log.warn('领取今日电力失败（忽略）：' + (error.message || error));
    }
  }

  async sign(retry = true) {
    const list = await this.bizRequest(EP_DAY_LIST, {});
    if (Number(list.code) === 200) {
      if (list.data && list.data.day_sign_status) {
        await this.claimWater();
        return { ok: true, alreadyDone: true, message: '今日已签到', data: {} };
      }
    } else {
      const listMessage = messageOf(list);
      if (this.isUnregistered(listMessage)) {
        throw new RegistrationError(listMessage, { action: 'register', step: 'day-list', code: list.code });
      }
      if (this.isAuthErr(list)) {
        if (retry) {
          this.a.ctx.log.info('会话失效，重新登录后重试');
          await this.clearCache();
          await this.login();
          return this.sign(false);
        }
        throw new SessionExpiredError(listMessage);
      }
      this.a.ctx.log.warn('day-list 返回异常，仍尝试签到：' + short(list));
    }

    const result = await this.bizRequest(EP_DAY_SIGN, {});
    if (Number(result.code) === 200) {
      const data = result.data || {};
      const days = numeric(data.day_sign_list && data.day_sign_list.day_num);
      const water = numeric(data.water_num);
      await this.claimWater();
      return {
        ok: true,
        alreadyDone: false,
        message:
          '签到成功' +
          (water === null ? '' : '，电力 +' + water) +
          (days === null ? '' : '，已连续签到 ' + days + ' 天'),
        data: { water, days },
      };
    }

    const message = messageOf(result);
    if (/已签|签到过|重复|已完成/.test(String(message))) {
      await this.claimWater();
      return { ok: true, alreadyDone: true, message: '今日已签到（' + message + '）', data: {} };
    }
    if (this.isUnregistered(message)) {
      throw new RegistrationError(message, { action: 'register', step: 'day-sign', code: result.code });
    }
    if (this.isAuthErr(result)) {
      if (retry) {
        this.a.ctx.log.info('会话失效，重新登录后重试');
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      throw new SessionExpiredError(message);
    }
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
    const task = new HlzjTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired('该微信号还未在海澜之家注册/激活会员：' + error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const water = result.data && typeof result.data.water === 'number' ? result.data.water : undefined;
    const days = result.data && typeof result.data.days === 'number' ? result.data.days : undefined;
    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        water === undefined && days === undefined
          ? undefined
          : { ...(water === undefined ? {} : { water }), ...(days === undefined ? {} : { signDays: days }) },
      data: result.data,
    };
  },
  HlzjTask,
  __test: { createSignedBody, getPingDate, randChars, numeric },
};
