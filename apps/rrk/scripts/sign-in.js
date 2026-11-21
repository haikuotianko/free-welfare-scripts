'use strict';

/**
 * 红人库（微盟 OneCRM 签到）每日签到。
 *
 * 迁移自青龙脚本 rrk.js，保留原接口、微盟网关头和业务包结构：
 *   - POST /fe/mapi/user/loginX                          code 换 X-WX-Token / wid
 *   - POST /api3/onecrm/mactivity/sign/misc/sign/activity/c/signMainInfo
 *                                                        查询今日是否已签
 *   - POST /api3/onecrm/mactivity/sign/misc/sign/activity/core/c/sign
 *                                                        签到
 *   - POST /api3/onecrm/point/myPoint/getSimpleAccountInfo
 *                                                        查询可用积分
 *
 * 业务成功码 errcode=0；重复签到 errcode=60070013000332 视为已签到。
 * 未注册会员时抛 ctx.manualRequired(..., { details: { action: 'register' } })。
 * 一个 Run 只处理 ctx.account。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx44356198837c0121';
const API_BASE = 'https://xapi.weimob.com';
const PAGE_VERSION = '93';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

const EP_LOGIN = '/fe/mapi/user/loginX';
const EP_SIGN_STATUS = '/api3/onecrm/mactivity/sign/misc/sign/activity/c/signMainInfo';
const EP_SIGN = '/api3/onecrm/mactivity/sign/misc/sign/activity/core/c/sign';
const EP_POINT = '/api3/onecrm/point/myPoint/getSimpleAccountInfo';

// 这家小程序绑定的固定商户配置（原脚本硬编码常量，非个人凭证）。
const WEIMOB = {
  bosId: '4020386662105',
  cid: '114397105',
  vid: 6015049204105,
  vidType: 2,
  productId: 146,
  productInstanceId: 1021082105,
  productVersionId: '10003',
  merchantId: 2000027614105,
  tcode: 'weimob',
};

const SIGN_BASIC_INFO = {
  vid: WEIMOB.vid,
  vidType: WEIMOB.vidType,
  bosId: Number(WEIMOB.bosId),
  productId: WEIMOB.productId,
  productInstanceId: WEIMOB.productInstanceId,
  productVersionId: WEIMOB.productVersionId,
  merchantId: WEIMOB.merchantId,
  tcode: WEIMOB.tcode,
  cid: Number(WEIMOB.cid),
};

// 积分接口使用 productId=1 / usercenter 实例。
const POINT_BASIC_INFO = {
  vid: WEIMOB.vid,
  vidType: WEIMOB.vidType,
  bosId: Number(WEIMOB.bosId),
  productId: 1,
  productInstanceId: 1021218105,
  productVersionId: '36000',
  merchantId: WEIMOB.merchantId,
  tcode: WEIMOB.tcode,
  cid: Number(WEIMOB.cid),
};

const SIGN_EXTEND_INFO = {
  wxTemplateId: 7912,
  analysis: [],
  bosTemplateId: 1000001980,
  childTemplateIds: [
    { customId: 90004, version: 'crm@0.1.62' },
    { customId: 90002, version: 'ec@67.1' },
    { customId: 90006, version: 'hudong@0.0.227' },
    { customId: 90008, version: 'cms@0.0.503' },
  ],
  quickdeliver: { enable: 'false' },
  youshu: { enable: 'false' },
  source: 1,
  channelsource: 5,
  refer: 'onecrm-signgift',
  mpScene: 1302,
};

// 业务请求需要这组微盟网关路由头，否则网关无法定位 vid 对应的 OneCRM 签到实例。
const MERCHANT_HEADERS = {
  'x-wmsdk-vid': String(WEIMOB.vid),
  'x-biz-id': String(WEIMOB.productId),
  'x-component-is': 'onecrm/signgift',
  'cloud-bosid': WEIMOB.bosId,
  'weimob-bosId': WEIMOB.bosId,
  'weimob-cid': WEIMOB.cid,
};

// 登录只需要商户 bos/cid 头。
const LOGIN_HEADERS = {
  'weimob-bosId': WEIMOB.bosId,
  'weimob-cid': WEIMOB.cid,
};

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 登录态失效，需要重新取 code 登录。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/** 微信号还没在红人库注册会员。 */
class NotRegisteredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotRegisteredError';
  }
}

function short(value, max = 200) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  const safe = text.replace(
    /"(token|accessToken|access_token|jwt|code|wid|mobile|phone)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"',
  );
  return safe.length > max ? `${safe.slice(0, max)}...` : safe;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function extractToken(data) {
  if (!data || typeof data !== 'object') return '';
  const inner = data.data && typeof data.data === 'object' ? data.data : {};
  for (const key of ['token', 'accessToken', 'access_token', 'jwt']) {
    const value = data[key] || inner[key];
    if (value && String(value) !== 'null') return String(value);
  }
  return '';
}

const isOk = (res) => Number(res && res.errcode) === 0;
const messageOf = (res) => {
  if (!res) return '';
  return String(res.errmsg || res.msg || short(res));
};
const isAlreadyDone = (text) =>
  /已签|已经签|签到过|重复|已完成|60070013000332|already/i.test(String(text || ''));
const isAuthError = (text) =>
  /登录|token|未授权|失效|过期|未登录|1041|401|403/i.test(String(text || ''));
const isRegisterMessage = (text) => /注册|未激活|会员|绑定|授权/.test(String(text || ''));
// 活动时间窗口/实例下线，签到活动轮换时命中。
const isActivityClosed = (text) =>
  /活动未开始|活动已结束|活动不存在|活动已下线|活动未开启|活动已过期|活动结束|在用的OneCRM实例|OneCRM实例为空|60070012100039/.test(
    String(text || ''),
  );

/** 拼出签到奖励文本，字段与青龙脚本一致。 */
function rewardText(data) {
  const source = data && typeof data === 'object' ? data : {};
  const fixed = source.fixedReward || {};
  const extra = source.extraReward || {};
  const rewards = [];
  if (Number(fixed.points) > 0) rewards.push(`${fixed.points}${source.pointName || '积分'}`);
  if (Number(fixed.growth) > 0) rewards.push(`${fixed.growth}${source.growthName || '成长值'}`);
  if (Number(fixed.amount) > 0) rewards.push(`${fixed.amount}元`);
  if (Number(extra.points) > 0) rewards.push(`额外${extra.points}${source.pointName || '积分'}`);
  return rewards.join('、');
}

class RrkTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.wid = '';
  }

  headers(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
      Accept: '*/*',
      Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...extra,
    };
    if (this.token) headers['X-WX-Token'] = this.token;
    return headers;
  }

  async post(apiPath, body, extraHeaders = {}) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: API_BASE + apiPath,
        headers: this.headers(extraHeaders),
        body: body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    if (response.status !== 200) {
      // 原脚本在非 200 但返回 JSON 对象时继续按业务码判断。
      if (response.data && typeof response.data === 'object') return response.data;
      throw new ApiError(
        `${apiPath} HTTP ${response.status}: ${short(response.data || response.text)}`,
        undefined,
        response.status,
      );
    }
    return response.data;
  }

  loginBody(code) {
    return {
      appid: MINI_APP_ID,
      basicInfo: {
        bosId: WEIMOB.bosId,
        cid: WEIMOB.cid,
        tcode: 'weimob',
        vid: String(WEIMOB.vid),
      },
      env: 'production',
      extendInfo: { source: 1 },
      is_pre_fetch_open: true,
      parentVid: 0,
      pid: WEIMOB.bosId,
      storeId: '0',
      code,
      queryAuthConfig: true,
    };
  }

  bizBody() {
    return {
      appid: MINI_APP_ID,
      basicInfo: { ...SIGN_BASIC_INFO },
      extendInfo: { ...SIGN_EXTEND_INFO },
      queryParameter: 'null',
      i18n: { language: 'zh', timezone: '8' },
      pid: '',
      storeId: '',
      customInfo: { source: 0, wid: this.wid },
    };
  }

  pointBody() {
    return {
      appid: MINI_APP_ID,
      basicInfo: { ...POINT_BASIC_INFO },
      extendInfo: { ...SIGN_EXTEND_INFO, refer: 'cms-usercenter' },
      queryParameter: 'null',
      i18n: { language: 'zh', timezone: '8' },
      pid: '',
      storeId: '',
      targetBasicInfo: { productInstanceId: WEIMOB.productInstanceId },
      request: {},
    };
  }

  async loadAuth() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.token = String(cached.token);
      this.wid = String(cached.wid || '');
      return true;
    }
    return false;
  }

  async saveAuth() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      { token: this.token, wid: this.wid, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearAuth() {
    this.token = '';
    this.wid = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.post(EP_LOGIN, this.loginBody(code), LOGIN_HEADERS);
    this.token = extractToken(res);
    this.wid = String((res && res.data && res.data.wid) || '');
    if (!isOk(res) || !this.token) {
      throw new NotRegisteredError(messageOf(res) || '登录未返回 token');
    }
    await this.saveAuth();
    this.a.ctx.log.info('登录成功');
  }

  async checkSignStatus() {
    const res = await this.post(EP_SIGN_STATUS, this.bizBody(), MERCHANT_HEADERS);
    if (isOk(res)) {
      const data = (res && res.data) || {};
      return {
        ok: true,
        signed: data.hasSign === true || data.isSign === true,
        days:
          data.activityCumulativeSignDays ??
          data.monthCumulativeSignDays ??
          data.signedDate,
      };
    }
    return { ok: false, res };
  }

  async queryPoints() {
    try {
      const res = await this.post(EP_POINT, this.pointBody(), MERCHANT_HEADERS);
      if (isOk(res) && res.data) {
        const balance = numeric(res.data.availablePoint);
        if (balance !== null) this.a.ctx.log.info('积分：可用 ' + balance);
        return balance;
      }
      this.a.ctx.log.warn('查询积分失败：' + (messageOf(res) || '未知错误'));
    } catch (error) {
      // 积分只是附带信息，失败不影响签到结论。
      this.a.ctx.log.warn('查询积分失败：' + (error.message || error));
    }
    return null;
  }

  async relogin() {
    this.a.ctx.log.info('会话失效，重新登录后重试');
    await this.clearAuth();
    await this.login();
  }

  async sign(retry = true) {
    const status = await this.checkSignStatus();
    if (status.ok && status.signed) {
      return {
        ok: true,
        alreadyDone: true,
        message:
          '今日已签到' + (status.days ? `，累计 ${status.days} 天` : ''),
        days: status.days,
      };
    }

    if (!status.ok) {
      const message = messageOf(status.res);
      if (isActivityClosed(message) || isActivityClosed(status.res && status.res.errcode)) {
        return {
          ok: false,
          message:
            '该商户当前无在用的 OneCRM 签到实例/活动已下线：' +
            (message || '签到活动不可用'),
          details: {
            errcode: status.res && status.res.errcode,
            errmsg: message,
            action: 'merchant_activity_closed',
          },
        };
      }

      if (retry && isAuthError(message)) {
        await this.relogin();
        return this.sign(false);
      }
      if (isAuthError(message)) throw new SessionExpiredError(message);
      if (isRegisterMessage(message)) throw new NotRegisteredError(message);

      // 查询状态失败但非鉴权/会员问题：继续直接尝试签到。
      this.a.ctx.log.warn(`查询签到状态失败（${message}），直接尝试签到`);
    }

    const res = await this.post(EP_SIGN, this.bizBody(), MERCHANT_HEADERS);
    if (isOk(res)) {
      const data = (res && res.data) || {};
      const rewards = rewardText(data);
      return {
        ok: true,
        alreadyDone: false,
        message: '签到成功' + (rewards ? `：${rewards}` : ''),
        days: data.activityCumulativeSignDays ?? data.monthCumulativeSignDays,
        earnedPoints: numeric(data.fixedReward && data.fixedReward.points) || 0,
      };
    }

    const message = messageOf(res);
    if (isAlreadyDone(message) || isAlreadyDone(res && res.errcode)) {
      return { ok: true, alreadyDone: true, message: `今日已签到（${message}）` };
    }
    if (isActivityClosed(message)) {
      return {
        ok: false,
        message: '签到活动当前未开启/已结束：' + (message || '签到活动不可用'),
        details: {
          errcode: res && res.errcode,
          errmsg: message,
          action: 'merchant_activity_closed',
        },
      };
    }
    if (retry && isAuthError(message)) {
      await this.relogin();
      return this.sign(false);
    }
    if (isAuthError(message)) throw new SessionExpiredError(message);
    if (isRegisterMessage(message)) throw new NotRegisteredError(message);

    return {
      ok: false,
      message: '签到失败：' + (message || '未知错误'),
      details: { errcode: res && res.errcode, errmsg: message },
    };
  }

  async run() {
    const cached = await this.loadAuth();
    if (cached) this.a.ctx.log.info('使用缓存 token');
    if (!this.token) await this.login();

    const result = await this.sign();
    const points = await this.queryPoints();
    return { ...result, points };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new RrkTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof NotRegisteredError) {
        throw ctx.manualRequired(
          '该微信号还没在红人库注册会员，请先在小程序里注册一次：' + error.message,
          { details: { action: 'register' } },
        );
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.points === 'number' ? result.points : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '红人库每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        balance === null && !result.earnedPoints
          ? undefined
          : {
              pointsAfter: balance === null ? undefined : balance,
              earned: result.earnedPoints || undefined,
            },
      details: result.details,
      data: {
        balance,
        days: result.days === undefined ? null : result.days,
      },
    };
  },
  RrkTask,
  __test: {
    extractToken,
    rewardText,
    numeric,
    isOk,
    isAlreadyDone,
    isAuthError,
    isRegisterMessage,
    isActivityClosed,
  },
};
