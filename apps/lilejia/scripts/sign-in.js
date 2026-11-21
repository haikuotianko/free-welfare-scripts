'use strict';

/**
 * 立乐家（lilejia）每日签到。
 *
 * 只接入签到接口：
 *   - POST /miniprogram/auth/loginMiniProgramB2cV2.htm  body {type:1, code, flag:0, registerChannel:"", userInfo:{}}
 *   - GET  /miniprogram/benefits/activity/sign/reward/get.htm?marketingCode=
 *   - GET  /miniprogram/benefits/activity/sign/execute.htm?taskId=<signData.id>
 *
 * 请求头：appId、platformCode、unionId、X-<appId>-Token。
 * 签到成功后如果返回抽奖机会，只提示到小程序领奖，不调用抽奖接口。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxb9f68ca2da513bb2';
const PLATFORM_CODE = 'LiLeJia';
const API_BASE = 'https://clubwx.hm.liby.com.cn';
const CACHE_TTL_SECONDS = 30 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

class RegisterRequiredError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegisterRequiredError';
    this.details = details || {};
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function short(value, max = 300) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function isOk(res) {
  return Number(res && res.code) === 200;
}

function messageOf(res) {
  return String((res && (res.msg || res.message || res.info)) || '').trim();
}

function isAuthMessage(text) {
  return /401|403|token|登录|未登录|失效|过期|重新登录|code查询/i.test(String(text || ''));
}

function isAlreadyDoneMessage(text) {
  return /已签|已经签|签到过|重复|已完成|今日已/i.test(String(text || ''));
}

function isRegisterMessage(text) {
  return /手机号|绑定|注册|未注册|会员|授权/i.test(String(text || ''));
}

class LilejiaTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.unionId = '';
    this.userInfo = {};
    this.mobile = '';
    this.userId = '';
  }

  headers() {
    return {
      'Content-Type': 'application/json',
      appId: MINI_APP_ID,
      platformCode: PLATFORM_CODE,
      unionId: this.unionId || '',
      ['X-' + MINI_APP_ID + '-Token']: this.token || '',
      'User-Agent': USER_AGENT,
    };
  }

  async request(apiPath, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + apiPath,
        headers: this.headers(),
        query: options.query,
        body: method === 'GET' ? undefined : options.body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error), error.code, error.status);
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError(
        'HTTP ' + response.status + '：' + short(result || response.text),
        result && result.code,
        response.status,
      );
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || !cached.token) return false;
    this.token = String(cached.token);
    this.unionId = String(cached.unionId || '');
    this.userInfo = cached.userInfo && typeof cached.userInfo === 'object' ? cached.userInfo : {};
    this.mobile = String(cached.mobile || '');
    this.userId = String(cached.userId || '');
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        unionId: this.unionId,
        userInfo: this.userInfo,
        mobile: this.mobile,
        userId: this.userId,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.unionId = '';
    this.userInfo = {};
    this.mobile = '';
    this.userId = '';
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const res = await this.request('/miniprogram/auth/loginMiniProgramB2cV2.htm', {
      method: 'POST',
      body: { type: 1, code, flag: 0, registerChannel: '', userInfo: {} },
    });
    if (!isOk(res)) {
      const message = messageOf(res) || '登录失败';
      if (isRegisterMessage(message)) throw new RegisterRequiredError(message);
      throw new ApiError('登录失败：' + message, res && res.code);
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    this.token = String(data.token || '');
    if (!this.token) throw new ApiError('登录响应未返回 token：' + short(res));

    let userInfo = data.userInfo;
    if (typeof userInfo === 'string') {
      try {
        userInfo = JSON.parse(userInfo);
      } catch (error) {
        userInfo = {};
      }
    }
    this.userInfo = userInfo && typeof userInfo === 'object' ? userInfo : {};
    this.unionId = String(
      this.userInfo.weixin_unionID || this.userInfo.unionId || data.unionId || '',
    );
    this.mobile = String(data.mobile || '');
    this.userId = String(data.userId || '');

    await this.saveCache();
    this.a.ctx.log.info(
      '登录成功' +
        (this.mobile ? '：' + this.mobile.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : ''),
    );
  }

  async signStatus() {
    const res = await this.request('/miniprogram/benefits/activity/sign/reward/get.htm', {
      query: { marketingCode: '' },
    });
    if (!isOk(res)) {
      const message = messageOf(res) || '签到状态查询失败';
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, res && res.code);
    }
    return res.data && typeof res.data === 'object' ? res.data : {};
  }

  async sign(taskId) {
    const res = await this.request('/miniprogram/benefits/activity/sign/execute.htm', {
      query: { taskId },
    });
    if (!isOk(res)) {
      const message = messageOf(res) || '签到失败';
      if (isAlreadyDoneMessage(message)) {
        return { alreadyDone: true, message: '今日已签到（' + message + '）' };
      }
      if (isAuthMessage(message)) throw new SessionExpiredError(message);
      throw new ApiError(message, res && res.code);
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const resultDesc = String(data.resultDesc || data.memberDayDesc || '').trim();
    let message = resultDesc || '签到成功';
    if (Number(data.rewardType) === 1 || data.lotteryId) {
      message += '（有抽奖机会，请在小程序领奖）';
    }
    return { alreadyDone: false, message, resultDesc, data };
  }

  async execute() {
    const status = await this.signStatus();
    if (status.isSign) return { alreadyDone: true, message: '今日已签到' };
    const taskId = status.id;
    if (!taskId) throw new ApiError('签到活动未返回 taskId：' + short(status));
    return this.sign(taskId);
  }

  async run() {
    const cached = await this.loadCache();
    if (cached) this.a.ctx.log.info('使用缓存 token');

    if (!this.token) await this.login();

    try {
      return await this.execute();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      return this.execute();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new LilejiaTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired('立乐家需要先在小程序登录/绑定手机号：' + error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: result.resultDesc ? { reward: result.resultDesc } : undefined,
    };
  },
  LilejiaTask,
  __test: { isOk, messageOf, isAuthMessage, isAlreadyDoneMessage, isRegisterMessage },
};
