'use strict';

/**
 * Babycare 官方旗舰店每日签到。
 *
 * 迁移自青龙脚本 babycare.js：
 *   - POST /common/front/login/wxMina { code, wxAppId } 换 token
 *   - POST /operation/front/bonus/userSign/v3/getSignInfo 查状态
 *   - POST /operation/front/bonus/userSign/v3/sign 签到
 * 授权头是裸 token，不加 Bearer。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxab5642d7bced2dcc';
const BASE_URL = 'https://api.bckid.com.cn';
const LOGIN_PATH = '/common/front/login/wxMina';
const STATUS_PATH = '/operation/front/bonus/userSign/v3/getSignInfo';
const SIGN_PATH = '/operation/front/bonus/userSign/v3/sign';
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 12; M2012K11AC Build/SKQ1.220303.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.136 ' +
  'Mobile Safari/537.36 MicroMessenger/8.0.48.2580(0x28003036) ' +
  'MiniProgramEnv/android';

/** Babycare 的业务成功码是字符串 "200"。 */
function isOk(result) {
  return String(result && result.code) === '200';
}

/** 取响应里的提示文本。 */
function messageOf(result) {
  return String((result && (result.message || result.msg)) || '未知错误').trim();
}

/** 纯函数：解释签到状态。 */
function interpretSignInfo(result) {
  if (!isOk(result)) {
    return {
      ok: false,
      signed: false,
      continuous: 0,
      total: 0,
      message: messageOf(result),
    };
  }

  const body = result.body && typeof result.body === 'object' ? result.body : {};
  return {
    ok: true,
    signed: Number(body.todaySignd) === 1,
    continuous: Number(body.signDaysCountMod || 0),
    total: Number(body.maxSignDay || 7),
    message: '',
  };
}

/** 纯函数：解释签到结果。 */
function interpretSignResult(result) {
  const message = messageOf(result);

  if (isOk(result)) {
    return { action: 'success', message: '签到成功' };
  }
  if (/已签|已经签|签到过|重复|已完成/.test(message)) {
    return { action: 'duplicate', message: '今日已签到' };
  }
  if (/登录|token|未授权|未登录|失效|过期|401/i.test(message)) {
    return {
      action: 'relogin',
      message: message || '会话已失效',
      details: { response: result },
    };
  }
  return {
    action: 'failed',
    message: '签到失败（code=' + (result && result.code) + '）：' + message,
    details: { response: result },
  };
}

/** 会话失效错误，保留接口返回便于页面展示。 */
class SessionExpiredError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

/** 需要先绑定手机号/注册会员。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

class BabycareTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.signedToday = false;
  }

  headers(token) {
    return {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/0/page-frame.html',
      Accept: 'application/json, text/plain, */*',
      xweb_xhr: '1',
      'user-agent-bckid': 'bckid; miniProgram; 1.0.0; ; ; ;1002;',
      ...(token ? { Authorization: token } : {}),
    };
  }

  async requestJson(apiPath, body, token) {
    const response = await this.a.request({
      method: 'POST',
      baseURL: BASE_URL,
      path: apiPath,
      headers: this.headers(token),
      body: body || {},
      responseType: 'json',
      timeoutMs: 20000,
    });

    if (response.data !== undefined) return response.data;
    if (String(response.text || '').trim() === '') return {};
    throw new Error(apiPath + ' 返回非 JSON（HTTP ' + response.status + '）');
  }

  /** 用 YYB code 换 token。 */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const result = await this.requestJson(LOGIN_PATH, {
      code,
      wxAppId: MINI_APP_ID,
    });

    if (!isOk(result)) {
      const error = new Error('登录失败：' + messageOf(result));
      error.details = { response: result };
      throw error;
    }

    const body = result.body && typeof result.body === 'object' ? result.body : {};
    const token = String(body.token || '').trim();
    if (!token) {
      const error = new Error('登录未返回 token');
      error.details = { response: result };
      throw error;
    }
    const loginStatus = Number(body.loginStatus);
    if (loginStatus === 2) {
      throw new RegisterRequiredError('该微信账号尚未绑定手机号/注册会员');
    }

    this.token = token;
    this.loginStatus = loginStatus;
    await this.a.cacheSet(
      'auth',
      { token, updatedAt: new Date().toISOString() },
      7 * 86400,
    );
    this.a.ctx.log.info('登录成功');
  }

  /** 读取签到状态；token 失效时返回 null。 */
  async queryStatus(verbose) {
    const result = await this.requestJson(STATUS_PATH, {}, this.token);
    const info = interpretSignInfo(result);

    if (!info.ok) {
      if (verbose) {
        this.a.ctx.log.warn('读取签到状态失败：' + info.message, { response: result });
      }
      return null;
    }

    this.signedToday = info.signed;
    if (verbose) {
      this.a.ctx.log.info(
        '本轮连签 ' +
          info.continuous +
          '/' +
          info.total +
          ' 天，今日' +
          (info.signed ? '已签' : '未签'),
      );
    }
    return info;
  }

  /** 签到；会话失效时抛 SessionExpiredError。 */
  async sign() {
    const result = await this.requestJson(SIGN_PATH, {}, this.token);
    const outcome = interpretSignResult(result);

    if (outcome.action === 'relogin') {
      throw new SessionExpiredError(outcome.message, outcome.details);
    }

    return {
      ok: outcome.action === 'success' || outcome.action === 'duplicate',
      alreadyDone: outcome.action === 'duplicate',
      message: outcome.message,
      errorCode: outcome.action === 'failed' ? 'babycare_sign_failed' : undefined,
      details: outcome.details,
    };
  }

  /** 优先用缓存 token；失效时重新登录，只重试一次。 */
  async run() {
    const cache = await this.a.cacheGet('auth', {});
    if (cache && cache.token) {
      this.token = String(cache.token);
      if (await this.queryStatus(false)) {
        this.a.ctx.log.info('使用缓存 token');
      } else {
        this.a.ctx.log.warn('缓存 token 失效，重新登录');
        this.token = '';
      }
    }

    if (!this.token) await this.login();
    await this.queryStatus(true);

    if (this.signedToday) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到（读取状态得知，跳过了签到请求）',
      };
    }

    try {
      return await this.sign();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;

      this.a.ctx.log.warn('会话失效，重新登录后重试一次');
      this.token = '';
      await this.login();
      return this.sign();
    }
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new BabycareTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      throw error;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      errorCode: result.errorCode,
      details: result.details,
    };
  },
  BabycareTask,
  SessionExpiredError,
  RegisterRequiredError,
  __test: { interpretSignInfo, interpretSignResult },
};
