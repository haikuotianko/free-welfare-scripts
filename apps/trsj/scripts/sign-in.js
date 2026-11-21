'use strict';

/**
 * 甜润世界小程序签到（签到有奖 + 石斛签到）。
 *
 * 迁移自青龙脚本 trsj.js：
 *   - GET /wx/user/appletLogin?code= 换 token（裸 token 放 Authorization）
 *   - getUserBaseInfo 校验登录态
 *   - 签到有奖：查签到记录 -> POST 签到
 *   - 石斛签到：查种植 -> 未种植则播种 -> 查签到记录 -> 签到
 *   - 无签名 / 无加密
 *   - 青龙脚本里的文章浏览/买肥料/自动施肥等养成任务不属于签到，按脚本头部契约未迁移
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx210e40a77dbe7a27';
const API_HOST = 'https://m.ahzyssl.com';
const CACHE_TTL_SECONDS = 7 * 86400;

const BUSINESS_UA =
  'Mozilla/5.0 (Linux; Android 14; PJE110) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/142.0.0.0 Mobile Safari/537.36 MiniProgramEnv/android';
const LOGIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/144.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF';

const RETRY_ATTEMPTS = 4;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

const EP_LOGIN = '/wx/user/appletLogin';
const EP_USERINFO = '/applet/user/getUserBaseInfo';
const EP_SIGN_LOG = '/applet/user/signIn/getUserSignInLog';
const EP_SIGN = '/applet/user/signIn';
const EP_DEN_GET = '/applet/game/dendrobium/get';
const EP_DEN_SOW = '/applet/game/dendrobium/sowing';
const EP_DEN_SIGN_LOG = '/applet/game/dendrobium/signIn/getUserSignInLog';
const EP_DEN_SIGN = '/applet/game/dendrobium/signIn';

class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** 微信号未在甜润世界注册/激活。 */
class UnregisteredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnregisteredError';
  }
}

/** 账号缺少手机号，服务端拒绝签到。 */
class PhoneRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PhoneRequiredError';
  }
}

function short(value, limit = 200) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

function isAlreadyDone(message) {
  return /已签|签到过|重复|已完成/.test(String(message || ''));
}

function isUnregisteredMessage(message) {
  return /未注册|未绑定|未激活|不存在|请先|注册/.test(String(message || ''));
}

function isPhoneRequiredMessage(message) {
  return /请绑定手机号|绑定手机号|手机号/.test(String(message || ''));
}

/** 与青龙脚本一致：按北京时间取 yyyy-MM-dd。 */
function chinaToday() {
  const date = new Date(Date.now() + 8 * 3600 * 1000);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return year + '-' + month + '-' + day;
}

class TrsjTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
    this.unregistered = false;
    this.phoneRequired = false;
    this.signed = false;
  }

  log(text) {
    this.a.ctx.log.info(text);
  }

  warn(text) {
    this.a.ctx.log.warn(text);
  }

  /**
   * 该服务对大流量/风控请求经常直接返回 500/502/503 HTML，属于短暂故障。
   * 对 HTTP 5xx、429 和网络异常做带退避的重试；业务 JSON 里的 code=502
   * （例如“请绑定手机号”）不重试，交给调用方按业务错误处理。
   */
  async send(options, label) {
    let lastError;
    for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
      try {
        const response = await this.a.request(options);
        if (RETRY_STATUSES.has(Number(response.status)) && attempt < RETRY_ATTEMPTS) {
          this.warn(
            '⚠️ ' + label + ' 服务端 HTTP ' + response.status + '，第 ' + attempt + '/' + RETRY_ATTEMPTS + ' 次重试',
          );
          await this.a.sleep(1500 * attempt);
          continue;
        }
        return response;
      } catch (error) {
        lastError = error;
        if (attempt < RETRY_ATTEMPTS) {
          this.warn(
            '⚠️ ' + label + ' 请求异常：' + (error.message || error) + '，第 ' + attempt + '/' + RETRY_ATTEMPTS + ' 次重试',
          );
          await this.a.sleep(1500 * attempt);
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  async request(method, apiPath, { data, params, auth = true, form = false } = {}) {
    const headers = {
      Host: 'm.ahzyssl.com',
      Connection: 'keep-alive',
      charset: 'utf-8',
      'Content-Type': form
        ? 'application/x-www-form-urlencoded'
        : 'application/json;charset=utf-8',
      'User-Agent': BUSINESS_UA,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/page-frame.html',
      Accept: '*/*',
    };
    if (auth && this.token) headers.Authorization = this.token;

    let response;
    try {
      response = await this.send(
        {
          method,
          url: API_HOST + apiPath,
          headers,
          query: params,
          rawBody: form ? '' : undefined,
          body: form
            ? undefined
            : method === 'GET'
              ? undefined
              : data === undefined
                ? {}
                : data,
          timeoutMs: 20000,
        },
        method + ' ' + apiPath,
      );
    } catch (error) {
      throw new ApiError('请求失败：' + short(error.message || error), error.code, error.status);
    }

    if (response.status !== 200 && !(response.data && typeof response.data === 'object')) {
      const retried = RETRY_STATUSES.has(Number(response.status)) ? '（已重试 ' + RETRY_ATTEMPTS + ' 次）' : '';
      throw new ApiError(
        apiPath +
          ' HTTP ' +
          response.status +
          retried +
          ': ' +
          short(response.data === undefined ? response.text : response.data),
        undefined,
        response.status,
      );
    }
    return response.data || {};
  }

  async getCode() {
    const code = String((await this.a.getCode({ appId: MINI_APP_ID })) || '').trim();
    if (!code) throw new ApiError('YYB 未返回 code');
    return code;
  }

  async saveCache() {
    await this.a.cacheSet(
      'auth',
      { token: this.token, updatedAt: new Date().toISOString() },
      CACHE_TTL_SECONDS,
    );
  }

  async login() {
    const code = await this.getCode();
    let response;
    try {
      response = await this.send(
        {
          method: 'GET',
          url: API_HOST + EP_LOGIN,
          headers: {
            Host: 'm.ahzyssl.com',
            'User-Agent': LOGIN_UA,
            Accept: '*/*',
            Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/page-frame.html',
          },
          query: { code },
          timeoutMs: 20000,
        },
        'GET ' + EP_LOGIN,
      );
    } catch (error) {
      throw new ApiError('登录请求失败：' + short(error.message || error), error.code, error.status);
    }

    const body = response.data || {};
    if (body.code === 200 && body.data) {
      this.token = String(body.data);
      await this.saveCache();
      this.log('登录成功');
      return;
    }

    const message = body.msg || body.message || short(body);
    if (isUnregisteredMessage(message)) throw new UnregisteredError('未注册甜润世界');
    throw new ApiError('登录失败(HTTP ' + response.status + '): ' + message, body.code, response.status);
  }

  /** 用 getUserBaseInfo 验证 token；未注册的号这里往往拿不到 data。 */
  async verify() {
    try {
      const result = await this.request('GET', EP_USERINFO);
      if (result && result.code === 200 && result.data) {
        this.log('ck 有效：' + (result.data.userName || result.data.nickName || '用户'));
        this.unregistered = false;
        return true;
      }
      const message = result.msg || result.message || short(result);
      if (/未注册|未绑定|未激活|不存在|无权限|登录/.test(String(message))) {
        this.unregistered = true;
      }
      this.log('ck 验证异常：' + short(result));
      return false;
    } catch (error) {
      this.log('ck 验证请求失败：' + (error.message || error));
      return false;
    }
  }

  async signAward() {
    const record = await this.request('GET', EP_SIGN_LOG);
    if (!record || record.code !== 200) {
      const message = record.msg || record.message || short(record);
      if (isPhoneRequiredMessage(message)) {
        this.phoneRequired = true;
        this.log('❌ 签到有奖需要先绑定手机号');
        return { ok: false, status: 'phone_required', message: '请绑定手机号' };
      }
      if (isUnregisteredMessage(message)) this.unregistered = true;
      this.log('❌ 查询签到有奖状态失败：' + message);
      return { ok: false, status: 'failed', message: '查询签到有奖状态失败：' + message };
    }

    const list = (record.data && record.data.userSignInList) || [];
    const today = chinaToday();
    if (list.some((item) => item && item.signInDate === today && item.signInStatus === 1)) {
      this.signed = true;
      this.log('✅ 签到有奖：今日已签到');
      return {
        ok: true,
        alreadyDone: true,
        status: 'already',
        message: '签到有奖：今日已签到',
      };
    }

    const result = await this.request('POST', EP_SIGN, { form: true });
    if (result && result.code === 200) {
      this.signed = true;
      const message = '签到有奖：签到成功' + (result.msg ? '（' + result.msg + '）' : '');
      this.log('✅ ' + message);
      return { ok: true, alreadyDone: false, status: 'signed', message };
    }

    const message = result.msg || result.message || short(result);
    if (isPhoneRequiredMessage(message)) {
      this.phoneRequired = true;
      this.log('❌ 签到有奖需要先绑定手机号');
      return { ok: false, status: 'phone_required', message: '请绑定手机号' };
    }
    if (isAlreadyDone(message)) {
      this.signed = true;
      this.log('✅ 签到有奖：今日已签到（' + message + '）');
      return {
        ok: true,
        alreadyDone: true,
        status: 'already',
        message: '签到有奖：今日已签到（' + message + '）',
      };
    }

    this.log('❌ 签到有奖失败：' + message);
    return { ok: false, status: 'failed', message: '签到有奖失败：' + message };
  }

  /** 次签到：石斛签到（best-effort，需先种植；不带作者邀请码）。 */
  async dendrobiumSign() {
    try {
      const info = await this.request('GET', EP_DEN_GET);
      let planted = !!(info && info.code === 200 && info.data);
      if (!planted && info && (info.code === 500 || /没有正在培养/.test(info.msg || ''))) {
        const sow = await this.request('GET', EP_DEN_SOW);
        planted = !!(sow && sow.code === 200);
        if (planted) {
          this.log('🌱 石斛播种成功');
        } else {
          this.warn('🌱 石斛播种未成功：' + (sow.msg || short(sow)));
        }
      }

      const record = await this.request('GET', EP_DEN_SIGN_LOG);
      if (record && record.code !== 200 && isPhoneRequiredMessage(record.msg || record.message)) {
        this.phoneRequired = true;
        this.warn('⚠️ 石斛签到需要先绑定手机号');
        return { ok: false, status: 'phone_required', message: '请绑定手机号' };
      }
      if (record && record.data && record.data.todaySignInStatus) {
        this.log('✅ 石斛签到：今日已签到');
        return { ok: true, alreadyDone: true, status: 'already', message: '今日已签到' };
      }

      const result = await this.request('GET', EP_DEN_SIGN);
      if (result && result.code === 200) {
        const message = '签到成功' + (result.msg ? '（' + result.msg + '）' : '');
        this.log('✅ 石斛签到：' + message);
        return { ok: true, alreadyDone: false, status: 'signed', message };
      }

      const message = result.msg || result.message || short(result);
      if (isPhoneRequiredMessage(message)) {
        this.phoneRequired = true;
        this.warn('⚠️ 石斛签到需要先绑定手机号');
        return { ok: false, status: 'phone_required', message: '请绑定手机号' };
      }
      if (isAlreadyDone(message)) {
        this.log('✅ 石斛签到：今日已签到（' + message + '）');
        return {
          ok: true,
          alreadyDone: true,
          status: 'already',
          message: '今日已签到（' + message + '）',
        };
      }

      this.warn('⚠️ 石斛签到未成功：' + message);
      return { ok: false, status: 'failed', message: '未成功：' + message };
    } catch (error) {
      this.warn('⚠️ 石斛签到跳过：' + (error.message || error));
      return { ok: false, status: 'skipped', message: '已跳过（' + (error.message || error) + '）' };
    }
  }

  async ensureLogin() {
    const cached = await this.a.cacheGet('auth', null);
    if (!this.token && cached && cached.token) {
      this.token = String(cached.token);
      if (await this.verify()) {
        this.log('使用缓存token');
        return;
      }
      this.token = '';
    }

    if (!this.token) {
      await this.login();
      await this.verify();
    }

    if (this.unregistered) {
      throw new UnregisteredError('该微信号还未在甜润世界注册/激活会员');
    }
  }

  async run() {
    await this.ensureLogin();
    const main = await this.signAward();
    const dendrobium = await this.dendrobiumSign();

    if (this.phoneRequired) {
      throw new PhoneRequiredError('请先在小程序绑定手机号');
    }

    return {
      ok: main.ok,
      alreadyDone: main.alreadyDone,
      message: main.message + '；石斛签到：' + dendrobium.message,
      unregistered: this.unregistered,
      signAward: main,
      dendrobium,
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TrsjTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof UnregisteredError) {
        throw ctx.manualRequired(
          '该微信号还未在甜润世界注册/激活会员，请先在小程序登录一次',
          { details: { action: 'register' } },
        );
      }
      if (error instanceof PhoneRequiredError) {
        throw ctx.manualRequired(
          '甜润世界要求先在小程序绑定手机号后才能签到；请先在“我的-绑定手机号”完成绑定',
          { details: { action: 'bind_phone' } },
        );
      }
      throw error;
    }

    if (result.unregistered) {
      throw ctx.manualRequired(
        '该微信号还未在甜润世界注册/激活会员，请先在小程序登录一次',
        { details: { action: 'register' } },
      );
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      data: {
        signAward: result.signAward,
        dendrobium: result.dendrobium,
      },
    };
  },
  TrsjTask,
  __test: {
    chinaToday,
    isAlreadyDone,
    isUnregisteredMessage,
    isPhoneRequiredMessage,
  },
};
