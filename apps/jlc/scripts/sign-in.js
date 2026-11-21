'use strict';

/**
 * 嘉立创（JLC）小程序静默登录 + 每日签到（豆豆）。
 *
 * 迁移自青龙脚本 jlc.js，保留原协议：
 *   - POST /api/integrated/secret/update 动态获取 secretkey（keyId）
 *   - passport.jlc.com CAS 两步换 AC- 授权码
 *   - POST /api/login/login-by-code multipart 表单登录（code=<cas_code>）
 *   - 签到状态 / 签到 / 第七天领取 / 豆豆总数接口
 *   - 业务成功判定 success === true；secret 过期码 29001/29003、HTTP 460
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx6c7b851c877dba42';
const PAGE_VERSION = '154';
const BASE_URL = 'https://m.jlc.com';
const CAS_BASE_URL = 'https://passport.jlc.com';
const CAS_APP_ID = 'JLC_MOBILE_APP';
const PLATFORM_TYPE = 'MP-WEIXIN';
const SOURCE = '2';
const MP_ENV = 'release';
const MP_VERSION = '1.117.4';

const SECRET_UPDATE_URL = BASE_URL + '/api/integrated/secret/update';
const CAS_CHECK_URL = CAS_BASE_URL + '/api/cas/sso/login/check-applet-login';
const CAS_LOGIN_URL = CAS_BASE_URL + '/api/cas/sso/login/applet-silent-login';
const LOGIN_URL = BASE_URL + '/api/login/login-by-code';

const SECRET_EXPIRED_CODES = [29001, 29003];
const CACHE_TTL_SECONDS = 7 * 86400;
const WECHAT_REFERER = `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

/** 业务或网络错误。 */
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 该微信尚未绑定嘉立创账号，需要人工注册/绑定。 */
class RegisterRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegisterRequiredError';
  }
}

function short(value, max = 220) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function messageOf(value) {
  if (!value || typeof value !== 'object') return String(value || '');
  return String(value.message || value.msg || value.error || '');
}

function codeText(value) {
  const code = value && typeof value === 'object' ? value.code : undefined;
  return code === undefined || code === null ? 'unknown' : String(code);
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return headers[key];
  }
  return '';
}

/** 递归从 CAS 响应里取 "AC-" 前缀授权码。 */
function extractCasAuthCode(payload) {
  if (typeof payload === 'string') return payload.startsWith('AC-') ? payload : null;
  if (Array.isArray(payload)) {
    for (const value of payload) {
      const code = extractCasAuthCode(value);
      if (code) return code;
    }
    return null;
  }
  if (payload && typeof payload === 'object') {
    for (const key of Object.keys(payload)) {
      const code = extractCasAuthCode(payload[key]);
      if (code) return code;
    }
  }
  return null;
}

/** 登录态失效判断，保留原脚本的 code / 文案规则。 */
function isAuthError(response) {
  const code = Number(response && response.code);
  const message = String((response && (response.message || response.msg)) || '');
  if ([401, 403, 460].includes(code)) return true;
  return /token|登录|未授权|失效|过期|未登录|鉴权/i.test(message);
}

/** 连续签到天数，保留原脚本候选字段。 */
function extractStreakDay(data) {
  for (const key of ['day', 'continuousDay', 'continueDay', 'signDay']) {
    const value = data && data[key];
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  }
  return null;
}

class JlcTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.secret = '';
  }

  platformHeaders(accessToken) {
    return {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json;charset=UTF-8',
      'X-JLC-AccessToken': accessToken || 'NONE',
      'X-JLC-ClientType': PLATFORM_TYPE,
      'X-JLC-MP-AppId': MINI_APP_ID,
      'X-JLC-MP-Env': MP_ENV,
      'X-JLC-MP-Version': MP_VERSION,
      origin: BASE_URL,
      referer: BASE_URL + '/',
      'user-agent': USER_AGENT,
    };
  }

  /** 动态获取/刷新 secretkey（keyId）。 */
  async refreshSecret(previousKey = '') {
    const response = await this.a.request({
      method: 'POST',
      url: SECRET_UPDATE_URL,
      headers: this.platformHeaders(this.token),
      body: previousKey ? { keyId: previousKey } : {},
      timeoutMs: 30000,
    });
    const data = response.data || {};
    const keyId = data.data && data.data.keyId;
    if (Number(data.code) !== 200 || !keyId) {
      throw new ApiError(
        '更新secretkey失败：' + (messageOf(data) || `code=${codeText(data)}`),
        data.code,
        response.status,
      );
    }
    this.secret = String(keyId);
    return this.secret;
  }

  /** wx.login code -> CAS AC- 授权码。 */
  async getCasAuthCode() {
    const wxCode = await this.a.getCode({ appId: MINI_APP_ID });
    const headers = {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      referer: WECHAT_REFERER,
      'user-agent': USER_AGENT,
    };

    // 1) check-applet-login
    const checkResponse = await this.a.request({
      method: 'POST',
      url: CAS_CHECK_URL,
      headers,
      body: { appId: CAS_APP_ID, appletAuthCode: wxCode },
      timeoutMs: 30000,
    });
    const checkData = checkResponse.data || {};
    const checkInfo = checkData.data || {};
    const appletLoginToken = checkInfo.token;
    if (Number(checkData.code) !== 200 || !appletLoginToken) {
      throw new ApiError(
        'CAS检查小程序登录失败：' +
          (messageOf(checkData) || `code=${codeText(checkData)}`),
        checkData.code,
        checkResponse.status,
      );
    }
    if (checkInfo.isLoginBind === false || checkInfo.bind === false) {
      throw new RegisterRequiredError('嘉立创账号尚未绑定当前微信');
    }

    // 2) applet-silent-login
    const loginHeaders = {
      ...headers,
      referer: `${CAS_BASE_URL}/m/login/mp-login?appId=${CAS_APP_ID}`,
    };
    const loginResponse = await this.a.request({
      method: 'POST',
      url: CAS_LOGIN_URL,
      headers: loginHeaders,
      body: { token: appletLoginToken, appId: CAS_APP_ID },
      timeoutMs: 30000,
    });
    const loginData = loginResponse.data || {};
    const casCode = extractCasAuthCode(loginData);
    if (Number(loginData.code) !== 200 || !casCode) {
      throw new ApiError(
        'CAS小程序静默登录失败：' +
          (messageOf(loginData) || `code=${codeText(loginData)}`),
        loginData.code,
        loginResponse.status,
      );
    }
    return casCode;
  }

  /** 用 CAS AC- code 登录，secretkey 过期自动刷新重试。 */
  async login() {
    await this.refreshSecret();
    const errors = [];

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const casCode = await this.getCasAuthCode();
        const boundary =
          '----JLCFormBoundary' + this.a.ctx.crypto.randomBytes(16, 'hex');
        const rawBody =
          `--${boundary}\r\n` +
          'Content-Disposition: form-data; name="code"\r\n\r\n' +
          `${casCode}\r\n` +
          `--${boundary}--\r\n`;
        const headers = {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          accept: 'application/json, text/plain, */*',
          referer: WECHAT_REFERER,
          'X-JLC-AccessToken': 'NONE',
          'X-JLC-ClientType': PLATFORM_TYPE,
          'X-JLC-MP-AppId': MINI_APP_ID,
          'X-JLC-MP-Env': MP_ENV,
          'X-JLC-MP-Version': MP_VERSION,
          secretkey: this.secret,
          xweb_xhr: '1',
          'user-agent': USER_AGENT,
        };
        const response = await this.a.request({
          method: 'POST',
          url: LOGIN_URL,
          headers,
          rawBody,
          timeoutMs: 30000,
        });

        // token：响应头优先，其次 body。
        let token = headerValue(response.headers, 'x-jlc-accesstoken');
        let secret = headerValue(response.headers, 'secretkey') || this.secret;
        const payload = response.data || {};
        const candidates = [];
        if (payload && typeof payload.data === 'object' && payload.data) {
          candidates.push(payload.data);
        }
        candidates.push(payload);
        for (const item of candidates) {
          if (!item || typeof item !== 'object') continue;
          token = token || item.accessToken || item.token || item.access_token;
          secret = item.secretkey || item.secretKey || secret;
        }

        if (token && String(token).toUpperCase() !== 'NONE') {
          this.token = String(token);
          this.secret = String(secret || this.secret);
          await this.saveCache();
          this.a.ctx.log.info('登录成功');
          return;
        }

        errors.push(
          `第${attempt + 1}次: status=${response.status}, ` +
            `code=${codeText(payload)}, message=${messageOf(payload)}`,
        );
        const responseCode = Number(payload && payload.code);
        if (
          attempt === 0 &&
          (SECRET_EXPIRED_CODES.includes(responseCode) || response.status === 460)
        ) {
          await this.refreshSecret(this.secret);
          this.a.ctx.log.info('登录未通过，已刷新secretkey并用新CAS授权码重试');
          continue;
        }
        break;
      } catch (error) {
        if (error instanceof RegisterRequiredError) throw error;
        errors.push(`第${attempt + 1}次: ${error.message || error}`);
        break;
      }
    }

    throw new ApiError('CAS登录失败；' + errors.join('；'));
  }

  /** 业务 GET，secretkey 过期自动刷新并重试一次。 */
  async apiGet(apiPath, params) {
    let data = {};
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers = {
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json;charset=UTF-8',
        'x-jlc-accesstoken': this.token,
        secretkey: this.secret,
        origin: BASE_URL,
        referer: BASE_URL + '/',
        'user-agent': USER_AGENT,
      };
      const response = await this.a.request({
        method: 'GET',
        url: BASE_URL + apiPath,
        query: params,
        headers,
        timeoutMs: 20000,
      });
      data = response.data || {};
      if (attempt === 0 && SECRET_EXPIRED_CODES.includes(Number(data.code))) {
        await this.refreshSecret(this.secret);
        await this.saveCache();
        this.a.ctx.log.info('secretkey 已过期，刷新后重试');
        continue;
      }
      return data;
    }
    return data;
  }

  getSignStatus() {
    return this.apiGet('/api/activity/sign/getCurrentUserSignInConfig', {
      platformType: PLATFORM_TYPE,
    });
  }

  doSignIn() {
    return this.apiGet('/api/activity/sign/signIn', {
      platformType: PLATFORM_TYPE,
      source: SOURCE,
    });
  }

  receiveVoucher() {
    return this.apiGet('/api/activity/sign/receiveVoucher', {
      platformType: PLATFORM_TYPE,
    });
  }

  getIntegral() {
    return this.apiGet('/api/activity/front/getCustomerIntegral', {});
  }

  async validateToken() {
    try {
      const status = await this.getSignStatus();
      return Boolean(status && status.success === true);
    } catch (error) {
      return false;
    }
  }

  async loadCache() {
    const cached = await this.a.cacheGet('auth', null);
    if (!cached || typeof cached !== 'object' || !cached.token) return false;
    this.token = String(cached.token);
    this.secret = String(cached.secret || '');
    return true;
  }

  async saveCache() {
    if (!this.token) return;
    await this.a.cacheSet(
      'auth',
      {
        token: this.token,
        secret: this.secret,
        updatedAt: new Date().toISOString(),
      },
      CACHE_TTL_SECONDS,
    );
  }

  async clearCache() {
    this.token = '';
    this.secret = '';
    await this.a.cacheDelete('auth');
  }

  async ensureLogin() {
    const cached = await this.loadCache();
    if (cached) {
      if (!this.secret) {
        try {
          await this.refreshSecret();
          await this.saveCache();
        } catch (error) {
          this.a.ctx.log.warn('刷新 secretkey 失败：' + (error.message || error));
        }
      }
      if (await this.validateToken()) {
        this.a.ctx.log.info('使用缓存 token');
        return;
      }
      this.a.ctx.log.info('缓存 token 失效，重新登录');
      await this.clearCache();
    }
    await this.login();
  }

  async sign(retry = true) {
    const status = await this.getSignStatus();
    if (!status || status.success !== true) {
      if (retry && isAuthError(status)) {
        this.a.ctx.log.info('会话失效，重新登录后重试');
        this.token = '';
        await this.clearCache();
        await this.login();
        return this.sign(false);
      }
      return {
        ok: false,
        alreadyDone: false,
        message:
          '查询签到状态失败：' +
          (messageOf(status) || `code=${codeText(status)}`),
        data: { status },
      };
    }

    let data = status.data || {};
    let haveSignIn = data.haveSignIn === true;
    let haveReceive = data.haveReceive === true;
    let streak = extractStreakDay(data);
    let streakVerified = haveSignIn;
    let alreadyDone = false;
    let signGain = null;
    let signResult = null;
    let failure = null;

    if (haveSignIn) {
      alreadyDone = true;
    } else {
      signResult = await this.doSignIn();
      if (signResult && signResult.success === true) {
        signGain = numeric(signResult.data && signResult.data.gainNum);
        if (signGain === null) signGain = 0;
        const latest = await this.getSignStatus();
        if (latest && latest.success === true) {
          data = latest.data || {};
          haveSignIn = data.haveSignIn === true;
          haveReceive = data.haveReceive === true;
          streak = extractStreakDay(data);
          streakVerified = true;
        }
      } else {
        const message =
          (signResult && (signResult.message || signResult.msg)) ||
          `code=${codeText(signResult)}`;
        if (/已签|签到过|重复|已完成/.test(String(message))) {
          alreadyDone = true;
        } else if (/违反签到规则|疑似|风控|联系工作人员/.test(String(message))) {
          failure = {
            message: '签到被嘉立创风控拦截：' + message,
            risk: true,
          };
        } else {
          failure = { message: '签到失败：' + message, risk: false };
        }
      }
    }

    let voucherGain = null;
    let voucherError = '';
    if (streak === 7 && haveSignIn && !haveReceive) {
      try {
        const voucher = await this.receiveVoucher();
        if (voucher && voucher.success === true) {
          voucherGain = voucher.data;
          this.a.ctx.log.info('连续第7天奖励领取成功');
        } else {
          voucherError =
            messageOf(voucher) || `code=${codeText(voucher)}`;
          this.a.ctx.log.warn('第七天领取失败：' + voucherError);
        }
      } catch (error) {
        voucherError = error.message || String(error);
        this.a.ctx.log.warn('第七天领取失败：' + voucherError);
      }
    } else if (streak === 7 && haveSignIn && haveReceive) {
      this.a.ctx.log.info('连续第7天奖励已领取');
    }

    let balance = null;
    let expireTime = '';
    try {
      const integral = await this.getIntegral();
      if (integral && integral.success === true) {
        const integralData = integral.data || {};
        balance = numeric(integralData.integralVoucher);
        expireTime = String(integralData.expireTime || '');
        this.a.ctx.log.info(
          '当前豆豆总数：' +
            (balance === null ? '未知' : balance) +
            (expireTime ? `，有效期至 ${expireTime}` : ''),
        );
      } else {
        this.a.ctx.log.warn(
          '查询豆豆总数失败：' +
            (messageOf(integral) || `code=${codeText(integral)}`),
        );
      }
    } catch (error) {
      this.a.ctx.log.warn('查询豆豆总数失败：' + (error.message || error));
    }

    if (failure) {
      const suffix = balance !== null ? `；豆豆余额 ${balance}` : '';
      return {
        ok: false,
        alreadyDone: false,
        message: failure.message + suffix,
        data: {
          balance,
          streak,
          signGain: null,
          voucherGain: null,
          expireTime,
          status: data,
          signResult,
          risk: failure.risk,
        },
      };
    }

    const parts = [];
    if (alreadyDone) {
      parts.push(
        streak === null || !streakVerified
          ? '今日已签到'
          : `今日已签到，已连续 ${streak} 天`,
      );
    } else {
      let message = `签到成功，获得 ${signGain === null ? 0 : signGain} 豆豆`;
      if (streak !== null && streakVerified) message += `，已连续 ${streak} 天`;
      parts.push(message);
    }
    if (voucherGain !== null && voucherGain !== undefined) {
      parts.push(`第七天奖励 +${short(voucherGain, 100)} 豆豆`);
    } else if (voucherError) {
      parts.push(`第七天奖励领取失败：${voucherError}`);
    }
    if (balance !== null) parts.push(`豆豆余额 ${balance}`);

    return {
      ok: true,
      alreadyDone,
      message: parts.join('；'),
      data: {
        balance,
        streak,
        signGain,
        voucherGain,
        expireTime,
        status: data,
      },
    };
  }

  async run() {
    await this.ensureLogin();
    return this.sign();
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new JlcTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(
          error.message + '，请先在小程序内登录并绑定嘉立创账号',
          { details: { action: 'register' } },
        );
      }
      throw error;
    }

    const balance =
      result.data && typeof result.data.balance === 'number'
        ? result.data.balance
        : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '嘉立创每日签到豆豆，具体以小程序的签到规则为准',
      });
    }

    const metrics = {};
    if (balance !== null) metrics.pointsAfter = balance;
    if (result.data && typeof result.data.signGain === 'number') {
      metrics.earned = result.data.signGain;
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: Object.keys(metrics).length ? metrics : undefined,
      data: result.data,
    };
  },
  JlcTask,
  __test: { extractCasAuthCode, extractStreakDay, isAuthError, numeric },
};
