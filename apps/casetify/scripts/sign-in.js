'use strict';

/**
 * CASETiFY 小程序签到。
 *
 * 迁移自青龙脚本 casetify.js：
 *   - code 换 token，缓存优先，失效后重新登录
 *   - 积分商城活动、签到状态、签到接口与请求头保持不变
 *   - 业务成功码 resultCode=1
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxd0c71d6bf928a416';
const PAGE_VERSION = '160';
const API_BASE = 'https://mini-app-api.casetify.cn/api/v4';
const WECHAT_ID = 260;
const POINT_MALL_TYPE = 13;
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF';

class ApiError extends Error {
  constructor(message, resultCode) {
    super(message);
    this.name = 'ApiError';
    this.resultCode = resultCode;
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function isTokenError(message) {
  return /token|登录|授权|invalid|expire|过期|401|403/i.test(String(message || ''));
}

function today() {
  const date = new Date();
  return (
    date.getFullYear() +
    '-' +
    String(date.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(date.getDate()).padStart(2, '0')
  );
}

function normalizeDate(value) {
  const parts = String(value || '').split('-');
  if (parts.length !== 3) return String(value || '');
  return (
    parts[0] +
    '-' +
    String(Number(parts[1])).padStart(2, '0') +
    '-' +
    String(Number(parts[2])).padStart(2, '0')
  );
}

class CasetifyTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.memberId = '';
    this.customerNo = '';
    this.phone = '';
    this.levels = '';
    this.campaignId = '';
  }

  headers(withToken = true) {
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
    };
    if (withToken) headers.token = this.token || '';
    return headers;
  }

  async request(method, path, params = {}, options = {}) {
    const query = method === 'GET' ? params : undefined;
    const body = method === 'GET' ? undefined : params;
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + '/' + path,
        headers: this.headers(options.withToken !== false),
        query,
        body,
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200));
    }
    if (!options.allowAnyCode && String(result.resultCode) !== '1') {
      const error = new ApiError(
        result.msg || JSON.stringify(result).slice(0, 200),
        result.resultCode,
      );
      if (isTokenError(error.message)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result;
  }

  applyToken(data) {
    const user = data || {};
    this.token = String(user.token || '');
    this.memberId = String(user.memberId || user.id || '');
    this.customerNo = String(user.customerNo || '');
    this.phone = String(user.phone || '');
    this.levels = String(user.levels || '');
    this.campaignId = String(user.campaignId || '');
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token) {
      this.applyToken(cached);
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        memberId: this.memberId,
        customerNo: this.customerNo,
        phone: this.phone,
        levels: this.levels,
        campaignId: this.campaignId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.memberId = '';
    this.customerNo = '';
    this.campaignId = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request(
      'GET',
      'estore/member/onLogin/' + encodeURIComponent(code) + '/' + WECHAT_ID,
      {},
      { withToken: false },
    );
    this.applyToken(result.data || {});
    if (!this.token) throw new ApiError('登录响应缺少 token');
    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功：' + (this.levels || '会员') + ' ' + (this.customerNo || this.memberId || ''),
    );
  }

  async getCampaignId(silent = false) {
    if (this.campaignId) return this.campaignId;
    const result = await this.request('GET', 'estore-campaign/campaign/info/get', {
      campaignType: POINT_MALL_TYPE,
    });
    const data = result.data || {};
    const campaignId = String((data.detail && data.detail.campaignId) || data.campaignId || '');
    if (!campaignId) throw new ApiError('未找到积分商城活动');
    this.campaignId = campaignId;
    await this.saveCache();
    if (!silent) this.a.ctx.log.info('积分商城活动：' + campaignId);
    return campaignId;
  }

  async getSignInfo() {
    if (!this.campaignId) await this.getCampaignId(true);
    const result = await this.request(
      'GET',
      'estore-campaign/campaign/pointsMall/assignment/sign',
      { campaignId: this.campaignId },
    );
    return result.data || {};
  }

  async sign() {
    const before = await this.getSignInfo();
    const signDays = Array.isArray(before.signDays) ? before.signDays : [];
    const todayStatus = signDays.find((item) => normalizeDate(item.signDay) === today());
    const dailyTask = Array.isArray(before.assignDetail)
      ? before.assignDetail.find((item) => item.assignmentName && item.assignmentName.includes('单日'))
      : null;
    if ((todayStatus && todayStatus.signStatus === 1) || (dailyTask && dailyTask.completeStatus === 1)) {
      return { alreadyDone: true, message: '今日已签到', gain: null };
    }

    const result = await this.request('POST', 'estore-campaign/member/sign/do', {}, { allowAnyCode: true });
    if (String(result.resultCode) !== '1') {
      const message = result.msg || JSON.stringify(result).slice(0, 200);
      if (/已签|重复/.test(message)) return { alreadyDone: true, message: '今日已签到', gain: null };
      throw new ApiError(message, result.resultCode);
    }

    const after = await this.getSignInfo();
    const task = Array.isArray(after.assignDetail)
      ? after.assignDetail.find((item) => item.assignmentName && item.assignmentName.includes('单日'))
      : null;
    const gain = task && task.awardPrice !== undefined ? task.awardPrice : null;
    return {
      alreadyDone: false,
      message: '签到成功' + (gain === null ? '' : '，获得 ' + gain + ' 积分'),
      gain,
    };
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) {
      this.a.ctx.log.info('使用缓存 token');
      try {
        await this.getCampaignId(true);
      } catch (error) {
        if (!(error instanceof SessionExpiredError) && !isTokenError(error.message)) throw error;
        this.a.ctx.log.info('token 失效，重新登录');
        await this.clearCache();
      }
    }

    if (!this.token) await this.login();

    try {
      return await this.sign();
    } catch (error) {
      if (!(error instanceof SessionExpiredError) && !isTokenError(error.message)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.sign();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new CasetifyTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }
    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.gain === null ? undefined : { gain: result.gain },
    };
  },
  CasetifyTask,
  __test: { isTokenError, today, normalizeDate },
};
