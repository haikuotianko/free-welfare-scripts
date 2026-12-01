'use strict';

/**
 * 麦富迪会员小程序签到。
 *
 * 对齐 2026-11 最新小程序（507）：
 *   - code 授权登录 authorizeV2，返回 status / phone / accessToken，不再返回 memberId
 *   - 后续接口只靠请求头 X-Token 鉴权
 *   - member/queryByMemberId 只需 timestamp
 *   - continuous-days 查签到状态，member/sign 签到
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx278a2ed79c5182f8';
const API_BASE = 'https://cdp.myfoodiepet.com';
const APP_ID = '6259662812989361028';
const TENANT_ID = '00ae459e842642f78b9ab0d8e7c027b4';
const PAGE_VERSION = '507';
const CACHE_TTL_SECONDS = 7 * 86400;
const MEMBER_BASE = '/tnew/myfoodiepet-member';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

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

/** 需要先在小程序注册/绑定手机号。 */
class RegistrationRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegistrationRequiredError';
  }
}

function maskPhone(phone = '') {
  return String(phone).replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function shortValue(value = '') {
  const text = String(value || '');
  return text ? text.slice(0, 4) + '***' + text.slice(-4) : '';
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isTokenError(error) {
  const code = Number(error && error.code);
  return (
    [401, 4016].includes(code) ||
    /登录|授权|401|openid|code|token/i.test(String((error && error.message) || error))
  );
}

function isRegistrationMessage(message) {
  return /未注册|请先注册|绑定手机|手机号|实名/i.test(String(message || ''));
}

class MfdTask {
  constructor(adapter) {
    this.a = adapter;
    this.openId = '';
    this.unionId = '';
    this.memberId = '';
    this.phone = '';
    this.groupId = '';
    this.agentId = '';
    this.accessToken = '';
    this.refreshToken = '';
    this.registered = false;
    this.memberInfo = {};
    this.signedToday = false;
  }

  getHeaders(extra = {}) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      appId: APP_ID,
      tenantId: TENANT_ID,
      wxAppid: MINI_APP_ID,
      groupId: this.groupId || '',
      'X-Token': this.accessToken || '',
      ...extra,
    };
    if (this.memberId) headers.userId = this.memberId;
    return headers;
  }

  /** 发起请求，返回完整业务响应（含 code/msg/data）。 */
  async request({ method = 'GET', apiPath, params = {}, body = {} }) {
    const upperMethod = String(method).toUpperCase();
    const path = apiPath.startsWith('/') ? apiPath : '/' + apiPath;
    const query = upperMethod === 'GET' ? { ...params, _: Date.now() } : { _: Date.now() };

    let response;
    try {
      response = await this.a.request({
        method: upperMethod,
        url: API_BASE + path,
        headers: this.getHeaders(),
        query,
        body: upperMethod === 'GET' ? undefined : body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data;
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200),
        undefined,
        response.status,
      );
    }
    if (!result || (String(result.code) !== '0' && Number(result.code) !== 2)) {
      const error = new ApiError(
        (result && (result.msg || result.message)) || JSON.stringify(result).slice(0, 200),
        result && result.code,
        response.status,
      );
      if (isTokenError(error)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result;
  }

  applyToken(data = {}) {
    this.openId = data.openId || '';
    this.unionId = data.unionId || '';
    this.memberId = String(data.memberId || '');
    this.accessToken = data.accessToken || '';
    this.refreshToken = data.refreshToken || '';
    this.phone = data.phone || '';
    this.groupId = data.groupId || '';
    this.agentId = data.agentId || '';
    this.registered = data.status !== false && Boolean(this.phone);
  }

  async loadCachedToken() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.accessToken) return false;
    this.applyToken(cached);
    return true;
  }

  async saveCachedToken() {
    if (!this.accessToken) return;
    await this.a.cacheSet(
      'auth',
      {
        openId: this.openId,
        unionId: this.unionId,
        memberId: this.memberId,
        phone: this.phone,
        groupId: this.groupId,
        agentId: this.agentId,
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        status: this.registered,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCachedToken() {
    this.openId = '';
    this.unionId = '';
    this.memberId = '';
    this.phone = '';
    this.groupId = '';
    this.agentId = '';
    this.accessToken = '';
    this.refreshToken = '';
    this.registered = false;
    this.memberInfo = {};
    await this.a.cacheDelete('auth');
  }

  async loginByWxCode() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    let result;
    try {
      result = await this.request({
        apiPath: MEMBER_BASE + '/v1/wechat/applet/authorizeV2',
        params: { code },
      });
    } catch (error) {
      if (isRegistrationMessage(error.message)) {
        throw new RegistrationRequiredError(error.message);
      }
      throw error;
    }

    const data = result.data || {};
    this.applyToken(data);
    this.a.ctx.log.info(
      '登录成功：status=' +
        (data.status === false ? 'false' : 'true') +
        ' ' +
        maskPhone(this.phone) +
        (this.memberId ? ' memberId=' + shortValue(this.memberId) : ''),
    );
    if (!this.registered) {
      throw new RegistrationRequiredError(
        data.phone
          ? '登录返回未注册状态，请先在麦富迪会员小程序完成注册'
          : '登录未绑定手机号，请先在麦富迪会员小程序完成注册/手机号绑定',
      );
    }
    await this.saveCachedToken();
  }

  async queryMemberById() {
    const result = await this.request({
      method: 'POST',
      apiPath: MEMBER_BASE + '/v1/member/queryByMemberId',
      body: { timestamp: Date.now() },
    });
    return result.data || {};
  }

  async checkLogin() {
    try {
      await this.queryMemberById();
      return true;
    } catch (error) {
      return false;
    }
  }

  async ensureAuth() {
    const cached = await this.loadCachedToken();
    if (cached) {
      this.a.ctx.log.info(
        '使用缓存登录态：' + (this.memberId ? shortValue(this.memberId) : maskPhone(this.phone)),
      );
      if (!(await this.checkLogin())) {
        this.a.ctx.log.info('缓存登录态失效，重新登录');
        await this.clearCachedToken();
      }
    }
    if (!this.accessToken) await this.loginByWxCode();
  }

  async getMemberInfo() {
    try {
      const data = await this.queryMemberById();
      this.memberInfo = data;
      const name = data.memberName || data.nickName || data.nickname || data.name || '未知';
      const phone = data.phone || data.mobile || this.phone;
      const point = data.balance ?? data.availablePoint ?? data.point ?? data.points ?? '未知';
      this.a.ctx.log.info(
        '会员：' + name + ' ' + maskPhone(phone) + ' 积分=' + point,
      );
      return data;
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('查询会员信息失败：' + (error.message || error));
      return {};
    }
  }

  queryPoints(data = this.memberInfo) {
    return numeric(
      data &&
        (data.balance ?? data.availablePoint ?? data.point ?? data.points ?? data.integral),
    );
  }

  async getContinuousDays() {
    try {
      const result = await this.request({
        apiPath: MEMBER_BASE + '/v1/member/continuous-days',
      });
      const data = result.data || {};
      this.signedToday = Boolean(data.signedToday);
      this.a.ctx.log.info(
        '签到状态：连续' +
          (data.continuousDays ?? 0) +
          '天，今日=' +
          (this.signedToday ? '已签' : '未签'),
      );
      return data;
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('查询签到状态失败：' + (error.message || error));
      return {};
    }
  }

  async signIn() {
    if (this.signedToday) return { alreadyDone: true, message: '今日已签到' };
    try {
      const result = await this.request({
        method: 'POST',
        apiPath: MEMBER_BASE + '/v1/member/sign',
        body: { timestamp: Date.now() },
      });
      const text = result.msg || result.message || '';
      return {
        alreadyDone: false,
        message: '签到成功' + (text ? '：' + text : ''),
      };
    } catch (error) {
      if (/已签到|重复|今日.*签/i.test(error.message || '')) {
        return { alreadyDone: true, message: '今日已签到' };
      }
      throw error;
    }
  }

  async runOnce() {
    await this.ensureAuth();
    await this.getMemberInfo();
    const continuous = await this.getContinuousDays();
    const sign = await this.signIn();
    if (!sign.alreadyDone) await this.getContinuousDays();
    const latest = await this.getMemberInfo();
    const balance = this.queryPoints(latest);
    return {
      ...sign,
      balance,
      continuousDays: continuous.continuousDays || 0,
      nickname: latest.memberName || latest.nickName || latest.nickname || latest.name || '',
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MfdTask(adapter);

    let result;
    try {
      result = await task.runOnce();
    } catch (error) {
      if (error instanceof RegistrationRequiredError) {
        throw ctx.manualRequired(error.message + '，请先在麦富迪会员小程序注册会员', {
          details: { action: 'register' },
        });
      }
      if (!(error instanceof SessionExpiredError) && !isTokenError(error)) throw error;

      ctx.log.info('登录态失效，重新登录后重试一次');
      await task.clearCachedToken();
      try {
        await task.loginByWxCode();
        result = await task.runOnce();
      } catch (retryError) {
        if (retryError instanceof RegistrationRequiredError) {
          throw ctx.manualRequired(
            retryError.message + '，请先在麦富迪会员小程序注册会员',
            { details: { action: 'register' } },
          );
        }
        if (retryError instanceof SessionExpiredError || isTokenError(retryError)) {
          throw ctx.authExpired('登录态失效：' + (retryError.message || 'token 已过期'));
        }
        throw retryError;
      }
    }

    const balance = typeof result.balance === 'number' ? result.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '麦富迪会员每日签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: {
        balance,
        nickname: result.nickname,
        continuousDays: result.continuousDays,
      },
    };
  },
  MfdTask,
  RegistrationRequiredError,
  SessionExpiredError,
  ApiError,
  __test: { isTokenError, numeric },
};
