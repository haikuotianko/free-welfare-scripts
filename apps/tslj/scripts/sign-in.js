'use strict';

/**
 * 谢瑞麟会员小程序每日签到。
 *
 * 迁移自青龙脚本 tslj.js：
 *   - POST /api/auth/login 用 code 换 Bearer token + openid
 *   - POST /api/user/index 查会员积分和签到任务状态
 *   - POST /api/userSignIn/signIn 签到
 *   - 业务成功码 code="0"
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx439d0e0cc6742818';
const API_BASE = 'https://tslmember-crm.tslj.com.cn';
const CACHE_TTL_SECONDS = 7 * 86400;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) ' +
  'UnifiedPCWindowsWechat(0xf254173b) XWEB/19027';

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || { action: 'register' };
  }
}

function isSuccess(result) {
  return String(result && result.code) === '0';
}

function messageOf(result) {
  return String((result && (result.msg || result.message)) || JSON.stringify(result).slice(0, 200));
}

function isTokenError(message) {
  return /token|登录|授权|未登录|失效|过期|无效|401/i.test(String(message || ''));
}

function isUnregisteredError(error) {
  return (
    String(error && error.code) === '1601' ||
    String(error && error.code) === '1602' ||
    /用户没有注册|未注册/.test(String((error && error.message) || ''))
  );
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function formBody(data = {}) {
  return Object.entries(data)
    .map(([key, value]) => key + '=' + encodeURIComponent(value == null ? '' : value))
    .join('&');
}

class TsljTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.openid = '';
    this.integral = null;
    this.isSigned = false;
    this.registeredNow = false;
  }

  headers(auth = false) {
    const headers = {
      Accept: '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/0/page-frame.html',
    };
    if (auth) headers.authorization = this.token ? 'Bearer ' + this.token : '';
    return headers;
  }

  async request(path, options = {}) {
    const method = String(options.method || 'POST').toUpperCase();
    let response;
    try {
      response = await this.a.request({
        method,
        url: API_BASE + path,
        headers:
          options.json === false
            ? { ...this.headers(options.auth), 'Content-Type': 'application/x-www-form-urlencoded' }
            : { ...this.headers(options.auth), 'Content-Type': 'application/json' },
        body:
          method === 'GET'
            ? undefined
            : options.json === false
              ? formBody(options.data || {})
              : options.data || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new ApiError('请求失败：' + (error.message || error));
    }

    const result = response.data || {};
    if (response.status !== 200) {
      throw new ApiError('HTTP ' + response.status + '：' + JSON.stringify(result).slice(0, 200));
    }
    if (!isSuccess(result)) {
      const error = new ApiError(messageOf(result), result.code);
      if (isTokenError(error.message)) throw new SessionExpiredError(error.message);
      throw error;
    }
    return result;
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (cached && cached.token && cached.openid) {
      this.token = String(cached.token).replace(/^Bearer\s+/i, '');
      this.openid = String(cached.openid);
      return true;
    }
    return false;
  }

  async saveCache() {
    if (!this.token || !this.openid) return;
    await this.a.cacheSet(
      'auth',
      { token: this.token, openid: this.openid, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.openid = '';
    this.integral = null;
    this.isSigned = false;
    await this.a.cacheDelete('auth');
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.request('/api/auth/login', {
      method: 'POST',
      json: true,
      data: { code },
    });
    const info = (result.data && result.data.user_info) || {};
    this.token = String(info.token || '').replace(/^Bearer\s+/i, '');
    this.openid = String(info.openid || '');
    if (!this.token || !this.openid) throw new ApiError('登录响应缺少 token/openid');
    await this.saveCache();
    this.a.ctx.log.info('登录成功');
    if (!info.is_register) {
      this.a.ctx.log.info('账号未注册，尝试用 YYB 手机号授权自动注册');
      await this.registerByPhone();
    }
  }

  async registerByPhone() {
    let auth;
    try {
      auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
    } catch (error) {
      throw new RegistrationError(
        '获取手机号授权失败：' + (error && error.message ? error.message : String(error)),
        { action: 'register', step: 'getPhoneAuth' },
      );
    }
    const encryptedData = auth && String(auth.encryptedData || '');
    const iv = auth && String(auth.iv || '');
    if (!encryptedData || !iv) {
      throw new RegistrationError('YYB 未返回手机号授权密文', {
        action: 'register',
        step: 'getPhoneAuth',
        resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
      });
    }

    const result = await this.request('/api/user/decryptMobile', {
      method: 'POST',
      json: false,
      auth: true,
      data: {
        encrypted_data: encryptedData,
        iv,
        shopCode: '',
        salesrepId: '',
        register_source: '',
        invite_user_id: '',
      },
    });
    const data = result.data || {};
    if (!data.member_id) {
      throw new RegistrationError('手机号授权注册未返回 member_id', { action: 'register' });
    }
    this.registeredNow = true;
    this.a.ctx.log.info(
      '手机号授权注册成功：' +
        String(data.mobile || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') +
        ' member_id=' +
        data.member_id,
    );
  }

  async getUserInfo(log = true) {
    const result = await this.request('/api/user/index', {
      method: 'POST',
      json: false,
      auth: true,
      data: { openid: this.openid },
    });
    const data = result.data || {};
    this.integral = numeric(data.integral);
    const tasks = Array.isArray(data.task_list) ? data.task_list : [];
    const signTask = tasks.find((task) => task && task.name === '每日签到');
    this.isSigned = Boolean(signTask && signTask.status);
    if (log) {
      this.a.ctx.log.info(
        '用户：' +
          (data.mobile || '-') +
          '，积分：' +
          (this.integral === null ? '未知' : this.integral) +
          '，今日' +
          (this.isSigned ? '已签' : '未签'),
      );
    }
    return data;
  }

  async sign() {
    if (this.isSigned) return { alreadyDone: true, message: '今日已签到' };
    try {
      const result = await this.request('/api/userSignIn/signIn', {
        method: 'POST',
        json: false,
        auth: true,
        data: { openid: this.openid },
      });
      const data = result.data || {};
      const days = numeric(data.total_days);
      const gain = numeric(data.integral);
      return {
        alreadyDone: false,
        message:
          '签到成功' +
          (days === null ? '' : '，累计签到 ' + days + ' 天') +
          (gain === null ? '' : '，获得 ' + gain + ' 积分'),
      };
    } catch (error) {
      const message = String(error.message || error);
      if (/已签|重复|今日/.test(message)) return { alreadyDone: true, message: '今日已签到' };
      throw error;
    }
  }

  async run() {
    await this.login();

    try {
      await this.getUserInfo();
      const result = await this.sign();
      await this.getUserInfo(false);
      return { ...result, points: this.integral };
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      this.a.ctx.log.info('登录态失效，重新登录后重试一次');
      await this.clearCache();
      await this.login();
      await this.getUserInfo();
      const result = await this.sign();
      await this.getUserInfo(false);
      return { ...result, points: this.integral };
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TsljTask(adapter);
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
      if (String(error.code) === '1601' || /用户没有注册|未注册/.test(error.message || '')) {
        throw ctx.manualRequired('该微信号还未在谢瑞麟注册会员，请先在小程序完成注册', {
          details: { action: 'register', code: error.code },
        });
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '谢瑞麟签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: true,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: typeof result.points === 'number' ? { pointsAfter: result.points } : undefined,
      data: typeof result.points === 'number' ? { balance: result.points } : undefined,
    };
  },
  TsljTask,
  RegistrationError,
  SessionExpiredError,
  __test: { isSuccess, isTokenError, formBody },
};
