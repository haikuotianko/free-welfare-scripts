'use strict';

/**
 * 慕思（DeRUCCI）小程序每日签到。
 *
 * 迁移自青龙脚本 wxapp/musi.js，接口、请求头与签名保持不变：
 *   - code -> POST /user/wechatlogin/applets（form-urlencoded）换 token + openId，code=0 成功
 *   - POST /member/wechatlogin/selectuserinfo 取 memberId 与积分，msg=success 成功
 *   - POST /member/memberbehavior/getBehaviorInfos 判断今日是否已签
 *   - POST /member/memberbehavior/add 签到，msg=success 成功，data.point 为本次积分
 *
 * 签名：api_sign = MD5(签名串).toUpperCase()
 *   - 登录：api_client_code=65&api_version=1.0.0&api_timestamp=<ms>
 *   - 其它：api_token=<token>&api_client_code=65&api_version=1.0.0&api_timestamp=<ms>
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx03527497c5369a2c';
const API_BASE = 'https://atom.musiyoujia.com';
const CLIENT_CODE = '65';
const API_VERSION = '1.0.0';
const APP_TYPE = 'WECHAT_MINI_PROGRAM';
const CACHE_KEY = 'auth';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_5 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.31(0x18001e31) NetType/WIFI Language/zh_CN miniProgram';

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

/** 账号未在慕思小程序注册/登录过。 */
class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || { action: 'register' };
  }
}

/** 取数字，失败返回 null。 */
function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 判断文案是否为登录态失效。 */
function isAuthMessage(message) {
  return /token|登录|授权|失效|过期|expired|401/i.test(String(message || ''));
}

/** 北京时间日期；separator='.' 时返回 yyyy.MM.dd（签到埋点 eventAttr2）。 */
function beijingDate(separator) {
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  return separator === '.' ? day.replace(/-/g, '.') : day;
}

/** 表单编码，保持 axios 对 x-www-form-urlencoded 的序列化结果。 */
function encodeForm(data) {
  return Object.keys(data)
    .map((key) => encodeURIComponent(key) + '=' + encodeURIComponent(String(data[key])))
    .join('&');
}

/** 从响应里取错误文案。 */
function messageOf(result) {
  if (!result || typeof result !== 'object') return String(result || '').slice(0, 200);
  return String(result.msg || result.message || JSON.stringify(result).slice(0, 200));
}

class MusiTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.openId = '';
    this.memberId = '';
    this.signed = false;
  }

  /** 原脚本的 api_sign：登录签名不含 api_token，其余接口带 token。 */
  apiSign(token, timestamp) {
    const source = token
      ? `api_token=${token}&api_client_code=${CLIENT_CODE}&api_version=${API_VERSION}&api_timestamp=${timestamp}`
      : `api_client_code=${CLIENT_CODE}&api_version=${API_VERSION}&api_timestamp=${timestamp}`;
    return this.a.ctx.crypto.md5(source).toUpperCase();
  }

  headers(timestamp, form) {
    const token = this.token || '';
    return {
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      'User-Agent': USER_AGENT,
      api_client_code: CLIENT_CODE,
      api_version: API_VERSION,
      api_timestamp: String(timestamp),
      api_token: token,
      api_sign: this.apiSign(token, timestamp),
    };
  }

  async post(path, body, options = {}) {
    const timestamp = Date.now();
    try {
      return await this.a.request({
        method: 'POST',
        url: API_BASE + path,
        headers: this.headers(timestamp, options.form),
        ...(options.form ? { rawBody: encodeForm(body) } : { body }),
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }
  }

  async loadCache() {
    const cached = await this.a.cacheGet(CACHE_KEY, null);
    if (cached && cached.token && cached.openId) {
      this.token = String(cached.token);
      this.openId = String(cached.openId);
      this.memberId = String(cached.memberId || '');
      return true;
    }
    return false;
  }

  async saveCache() {
    await this.a.cacheSet(
      CACHE_KEY,
      {
        token: this.token,
        openId: this.openId,
        memberId: this.memberId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.openId = '';
    this.memberId = '';
    await this.a.cacheDelete(CACHE_KEY);
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const response = await this.post(
      '/user/wechatlogin/applets',
      {
        appId: MINI_APP_ID,
        appType: APP_TYPE,
        code: String(code),
        systemCode: CLIENT_CODE,
      },
      { form: true },
    );
    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(
        '登录 HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        result.code,
        response.status,
      );
    }
    if (String(result.code) !== '0') {
      const message = messageOf(result);
      // 微信拒绝 code（40029/45011 等）属于运行期错误，不当作未注册
      if (/openid|code|40029|45011/i.test(message)) {
        throw new ApiError('微信 code 换取 openid 失败：' + message, result.code, response.status);
      }
      throw new RegistrationError(message || '登录失败', { action: 'register', code: result.code });
    }
    const data = result.data || {};
    this.token = String(data.token || '');
    this.openId = String(data.openId || '');
    if (!this.token || !this.openId) {
      throw new ApiError('登录响应缺少 token/openId', result.code, response.status);
    }
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
  }

  async fetchUser() {
    const response = await this.post('/member/wechatlogin/selectuserinfo', {
      appId: MINI_APP_ID,
      appType: APP_TYPE,
      openId: this.openId,
    });
    const result = response.data || {};
    if (String(result.msg) !== 'success') {
      const message = messageOf(result);
      if (/未注册|不存在|无会员|未绑定|注册/i.test(message)) {
        throw new RegistrationError(message, { action: 'register', code: result.code });
      }
      if (response.status !== 200 || isAuthMessage(message)) {
        throw new SessionExpiredError(message || '查询用户信息失败');
      }
      throw new ApiError(message, result.code, response.status);
    }
    const data = result.data || {};
    const member = data.resMemberInfo || {};
    if (member.memberId) this.memberId = String(member.memberId);
    const points = numeric(data.memberInfo && data.memberInfo.pointInfo && data.memberInfo.pointInfo.point);
    this.a.ctx.log.info('查询个人信息成功，积分：' + (points === null ? '未知' : points));
    await this.saveCache();
    return { points, memberId: this.memberId };
  }

  async getJob() {
    const response = await this.post('/member/memberbehavior/getBehaviorInfos', {
      appId: MINI_APP_ID,
      appType: APP_TYPE,
      behaviorIds: [1, 2, 10203, 10204, 10205, 5],
      sourceChannel: '会员小程序',
      source: this.memberId,
      openId: this.openId,
    });
    const result = response.data || {};
    if (String(result.msg) !== 'success') {
      // 原脚本只记录日志，仍然继续尝试签到
      this.a.ctx.log.warn('获取任务列表失败：' + messageOf(result));
      this.signed = false;
      return;
    }
    const list = Array.isArray(result.data) ? result.data : [];
    const acts = (list[0] && list[0].acts) || {};
    this.signed = numeric(acts['每天已获得积分次数']) === 1;
    this.a.ctx.log.info('获取任务列表成功，' + (this.signed ? '已签到' : '未签到'));
  }

  async doSign() {
    const response = await this.post('/member/memberbehavior/add', {
      appId: MINI_APP_ID,
      appType: APP_TYPE,
      osType: 'windows',
      model: 'microsoft',
      browser: '微信小程序',
      platform: '1',
      sourceType: '5',
      sourceChannel: '会员小程序',
      siteId: '',
      visitorId: '',
      deviceId: '',
      spotId: '',
      campaignId: '',
      deviceType: '',
      eventLabel: '',
      eventValue: '',
      eventAttr2: beijingDate('.'),
      eventAttr3: '',
      eventAttr4: '',
      eventAttr5: '',
      eventAttr6: '',
      googleCampaignName: '',
      googleCampaignSource: '',
      googleCampaignMedium: '',
      googleCampaignContent: '',
      memberType: 'DeRUCCI',
      customId: this.memberId,
      locationUrl: '/pages/user/signIn',
      url: '/pages/user/signIn',
      pageTitle: '每日签到',
      logType: 'event',
      behaviorIds: [1, 3],
      eventCategory: '用户签到',
      eventAction: '签到',
      eventAttr1: 2,
      openId: this.openId,
    });
    const result = response.data || {};
    if (String(result.msg) !== 'success') {
      const message = messageOf(result);
      if (/已签到|已签|重复|已完成/.test(message)) {
        return { alreadyDone: true, gained: null, message: '今日已签到' };
      }
      throw new ApiError(message, result.code, response.status);
    }
    const gained = numeric(result.data && result.data.point);
    return {
      alreadyDone: false,
      gained,
      message: '签到成功' + (gained === null ? '' : '，获得 ' + gained + ' 积分'),
    };
  }

  async execute() {
    const before = await this.fetchUser();
    await this.getJob();
    const sign = this.signed
      ? { alreadyDone: true, gained: null, message: '今日已签到' }
      : await this.doSign();

    let after = null;
    try {
      after = await this.fetchUser();
    } catch (error) {
      if (error instanceof RegistrationError || error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('签到后查询积分失败：' + (error.message || error));
    }

    let balance = after ? after.points : null;
    if (balance === null && before.points !== null && sign.gained) {
      balance = before.points + sign.gained;
    }
    if (balance === null && before.points !== null) balance = before.points;

    return {
      ok: true,
      alreadyDone: sign.alreadyDone,
      message: sign.message,
      gained: sign.gained,
      balance,
      memberId: this.memberId,
    };
  }

  async run() {
    if (await this.loadCache()) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        return await this.execute();
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.a.ctx.log.info('缓存 token 失效，重新取 code 登录');
        await this.clearCache();
      }
    }

    await this.login();
    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新取 code 登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MusiTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, { details: error.details || { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '慕思会员小程序每日签到得积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: {
        balance,
        gained: result.gained,
        memberId: result.memberId || null,
      },
    };
  },
  MusiTask,
  __test: { numeric, isAuthMessage, beijingDate, encodeForm, messageOf },
};
