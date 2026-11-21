'use strict';

/**
 * 蜜雪冰城 App 接口签到（青龙模式）。
 *
 * 数据来源：青龙脚本 mxbc.js / 抓包 https://mxsa.mxbc.net/api
 * 凭据：环境变量 MXBC_ACCESS_TOKEN（App 抓包得到的 Access-Token）
 *       MXBC_PRIVATE_KEY（App RSA 私钥，账号环境变量里配置，不写死在仓库）
 *
 * 请求：
 *   GET /v1/customer/info?appId=...&t=...&sign=...
 *   GET /v1/customer/signin?appId=...&t=...&sign=...
 *
 * 签名：SHA256withRSA(appId=<APP_ID>&t=<毫秒时间戳>)，base64url。
 * 注意：签名内容和 URL 必须使用同一个 t，不能调用两次时间函数。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const APP_ID = 'd82be6bbc1da11eb9dd000163e122ecb';
const API_BASE = 'https://mxsa.mxbc.net/api';
const DEFAULT_APP_VERSION = '3.3.3';
const DEFAULT_APP_CHANNEL = 'xiaomi';
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRY_ATTEMPTS = 3;

// App RSA 私钥从账号环境变量 MXBC_PRIVATE_KEY 读取，不再写死在脚本里。

class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

class ManualTokenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ManualTokenError';
  }
}

function short(value, limit = 240) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > limit ? text.slice(0, limit) + '...' : text;
}

function messageOf(result) {
  return String((result && (result.msg || result.message)) || short(result)).trim();
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function base64Url(value) {
  return String(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

class MxbcAppTask {
  constructor(adapter) {
    this.a = adapter;
    this.env = adapter.ctx.env;
    this.token = String(
      this.env.get('MXBC_ACCESS_TOKEN') || this.env.get('mxbc_access_token') || '',
    ).trim();
    this.privateKey = String(
      this.env.get('MXBC_PRIVATE_KEY') || this.env.get('mxbc_private_key') || '',
    ).trim();
    this.appVersion =
      String(this.env.get('MXBC_APP_VERSION') || DEFAULT_APP_VERSION).trim() || DEFAULT_APP_VERSION;
    this.appChannel =
      String(this.env.get('MXBC_APP_CHANNEL') || DEFAULT_APP_CHANNEL).trim() || DEFAULT_APP_CHANNEL;
    this.mobilePhone = '';
    this.customerPoint = null;
  }

  headers() {
    return {
      app: 'mxbc',
      appchannel: this.appChannel,
      appversion: this.appVersion,
      'Access-Token': this.token,
      Host: 'mxsa.mxbc.net',
      Connection: 'Keep-Alive',
      'User-Agent': 'okhttp/4.4.1',
    };
  }

  /** 每次请求独立签名，但 URL 和签名内容共用同一个时间戳。 */
  signQuery() {
    const t = Date.now();
    const content = 'appId=' + APP_ID + '&t=' + t;
    if (!this.privateKey) {
      throw new ManualTokenError(
        '缺少 MXBC_PRIVATE_KEY（蜜雪冰城 App RSA 私钥），请在账号环境变量里配置',
      );
    }
    const signature = base64Url(this.a.ctx.crypto.rsaSign(content, this.privateKey, 'sha256'));
    return 'appId=' + APP_ID + '&t=' + t + '&sign=' + encodeURIComponent(signature);
  }

  async request(apiPath) {
    let response;
    for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
      try {
        response = await this.a.request({
          method: 'GET',
          url: API_BASE + apiPath + '?' + this.signQuery(),
          headers: this.headers(),
          timeoutMs: 20000,
        });
      } catch (error) {
        if (attempt < RETRY_ATTEMPTS) {
          this.a.ctx.log.warn(
            '⚠️ ' + apiPath + ' 请求异常：' + (error.message || error) + '，第 ' + attempt + '/' + RETRY_ATTEMPTS + ' 次重试',
          );
          await this.a.sleep(1200 * attempt);
          continue;
        }
        throw new ApiError('请求失败：' + short(error.message || error), error.code, error.status);
      }

      if (RETRY_STATUSES.has(Number(response.status)) && attempt < RETRY_ATTEMPTS) {
        this.a.ctx.log.warn(
          '⚠️ ' + apiPath + ' 服务端 HTTP ' + response.status + '，第 ' + attempt + '/' + RETRY_ATTEMPTS + ' 次重试',
        );
        await this.a.sleep(1200 * attempt);
        continue;
      }
      break;
    }

    const result = response && response.data;
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new ApiError(
        apiPath + ' HTTP ' + (response ? response.status : '?') + '：' + short(result || (response && response.text)),
        undefined,
        response && response.status,
      );
    }
    if (Number(response.status) !== 200) {
      throw new ApiError(
        apiPath + ' HTTP ' + response.status + '：' + short(result),
        result.code,
        response.status,
      );
    }
    if (Number(result.code) !== 0) {
      throw new ApiError(messageOf(result), result.code, response.status);
    }
    return result;
  }

  async queryUser(log = true) {
    const result = await this.request('/v1/customer/info');
    const data = result.data && typeof result.data === 'object' ? result.data : {};
    this.mobilePhone = String(data.mobilePhone || this.mobilePhone || '');
    this.customerPoint = numeric(data.customerPoint);
    if (log) {
      this.a.ctx.log.info(
        '用户：' +
          (this.mobilePhone || '未绑定手机号') +
          '，雪王币：' +
          (this.customerPoint === null ? '未知' : this.customerPoint),
      );
    }
    return data;
  }

  async signIn() {
    try {
      const result = await this.request('/v1/customer/signin');
      const data = result.data && typeof result.data === 'object' ? result.data : {};
      const growth = numeric(data.ruleValueGrowth);
      const point = numeric(data.ruleValuePoint);
      return {
        alreadyDone: false,
        message:
          '签到成功' +
          (growth === null ? '' : '，累计 ' + growth + ' 天') +
          (point === null ? '' : '，获得 ' + point + ' 雪王币'),
      };
    } catch (error) {
      const message = String(error.message || error);
      if (/已签|重复|今日|已完成/.test(message)) {
        return { alreadyDone: true, message: '今日已签到' };
      }
      throw error;
    }
  }

  async run() {
    if (!this.token) {
      throw new ManualTokenError(
        '缺少 MXBC_ACCESS_TOKEN。请抓包蜜雪冰城 App 的 https://mxsa.mxbc.net/api 请求，把 Access-Token 填入应用或当前账号的环境变量。',
      );
    }

    this.a.ctx.log.info('使用手动 App Access-Token');
    const info = await this.queryUser();
    const signed = info.isSignin === true || Number(info.isSignin) === 1;
    const result = signed
      ? { alreadyDone: true, message: '今日已签到' }
      : await this.signIn();
    if (!signed) await this.queryUser(false);
    return { ...result, points: this.customerPoint };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MxbcAppTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof ManualTokenError) {
        const env = /MXBC_PRIVATE_KEY/.test(error.message || '')
          ? 'MXBC_PRIVATE_KEY'
          : 'MXBC_ACCESS_TOKEN';
        throw ctx.manualRequired(error.message, {
          details: { action: 'configure', env },
        });
      }
      if (Number(error.code) === 401 || Number(error.code) === 403) {
        throw ctx.manualRequired(
          '蜜雪冰城 Access-Token 已失效，请重新抓包 App 的 mxsa.mxbc.net/api 请求并更新 MXBC_ACCESS_TOKEN。',
          { details: { action: 'configure', env: 'MXBC_ACCESS_TOKEN' } },
        );
      }
      if (/请升级至最新版本/.test(String(error.message || error))) {
        throw ctx.manualRequired(
          '蜜雪冰城签到返回“请升级至最新版本”。请确认 MXBC_ACCESS_TOKEN 来自蜜雪冰城 App 抓包（不是小程序 token），并检查 MXBC_APP_VERSION / MXBC_APP_CHANNEL 是否与抓包客户端一致。',
          { details: { action: 'configure', env: 'MXBC_ACCESS_TOKEN' } },
        );
      }
      throw error;
    }

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '蜜雪冰城签到雪王币，具体以 App/小程序页面为准',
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
  MxbcAppTask,
  __test: { numeric, base64Url, messageOf },
};
