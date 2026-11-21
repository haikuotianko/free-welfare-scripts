'use strict';

/**
 * 风云再起北京每日签到。
 *
 * 迁移自青龙脚本 fyzq.js，保留 AES-128-ECB 签名与两套接口：
 *   - 登录走老接口 /min/min-user/find_brand_key（表单，成功码 1）
 *   - 状态/签到走 H5 的 /mobile/business/sign/info/*（header/body 信封，成功码 0）
 */

const crypto = require('crypto');
const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wxbc00cc79a68e2305';
const BRAND_KEY = 'bjfyzq';
const APPLET_BASE = 'https://applet.njqsmx.com';
const SIGN_KEY = Buffer.from('rwCyegYqZjtnBPND', 'utf8');
const SOURCE_PLATFORM = '2';
const USER_AGENT = 'Mozilla/5.0 MicroMessenger MiniProgramEnv/Windows';

/** 纯函数：生成接口签名。 */
function makeSign(params) {
  const text = Object.keys(params)
    .sort()
    .filter((key) => {
      const value = params[key];
      return value !== null && value !== undefined && value !== '';
    })
    .map((key) => key + '=' + params[key])
    .join('&');

  const cipher = crypto.createCipheriv('aes-128-ecb', SIGN_KEY, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([
    cipher.update(Buffer.from('"' + text + '"', 'utf8')),
    cipher.final(),
  ])
    .toString('base64')
    .replace(/=/g, '');
}

/** 纯函数：解释签到状态。 */
function interpretCheckinInfo(info) {
  const data = info && typeof info === 'object' ? info : {};
  return {
    signed: Number(data.checkStatus) !== 0,
    days:
      data.consecutiveDay === undefined
        ? data.consCheckDays === undefined
          ? '未知'
          : data.consCheckDays
        : data.consecutiveDay,
    integral: data.integralCnt === undefined ? '未知' : data.integralCnt,
  };
}

/** 纯函数：把签到奖励转成文本。 */
function rewardText(data) {
  const reward = data && data.currentReward;
  if (Array.isArray(reward)) return reward.join('+');
  return reward ? String(reward) : '';
}

/** 奇豆余额可能是数字或数字字符串。 */
function numericPoints(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

/** token 失效错误。 */
class TokenExpiredError extends Error {}

class FyzqTask {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  headers(contentType) {
    return {
      'Content-Type': contentType,
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/52/page-frame.html',
      'User-Agent': USER_AGENT,
    };
  }

  async post(urlPath, contentType, body) {
    const response = await this.a.request({
      method: 'POST',
      baseURL: APPLET_BASE,
      path: urlPath,
      headers: this.headers(contentType),
      rawBody: typeof body === 'string' ? body : undefined,
      body: typeof body === 'string' ? undefined : body,
      responseType: 'json',
      timeoutMs: 15000,
    });

    if (response.data !== undefined) return response.data || {};
    if (String(response.text || '').trim() === '') return {};
    throw new Error('接口返回非 JSON（HTTP ' + response.status + '）');
  }

  /** 老接口：表单 + deviceType/channel，业务成功码 1（登录用）。 */
  async appletPost(urlPath, params, token) {
    const body = Object.assign({}, params, {
      deviceType: '4',
      channel: 'wxxcx',
    });
    if (token) body.token = token;
    body.sign = makeSign(body);

    return this.post(
      urlPath,
      'application/x-www-form-urlencoded',
      new URLSearchParams(body).toString(),
    );
  }

  /** 新接口：header/body 信封，成功码 0。 */
  async envelopePost(urlPath, params) {
    const header = Object.assign({ portType: 'MIN' }, params);
    header.sign = makeSign(header);

    const data = await this.post(urlPath, 'application/json', {
      header,
      body: params,
    });

    const responseHeader = data.header || {};
    const code = String(responseHeader.code === undefined ? '' : responseHeader.code);
    const message = responseHeader.message || '';

    if (code === '-1011') {
      const error = new Error(message || '登录状态已过期');
      error.tokenExpired = true;
      throw error;
    }
    if (code !== '0') {
      throw new Error(message || '接口失败：' + JSON.stringify(data).slice(0, 200));
    }
    return data.body || {};
  }

  /** 登录换 token。 */
  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const data = await this.appletPost('/min/min-user/find_brand_key', {
      code,
      brandKey: BRAND_KEY,
    });

    if (String(data.code) !== '1') {
      throw new Error('登录失败：' + (data.message || '未返回 token'));
    }

    const token = String(
      (data.data && data.data.data && data.data.data.token) ||
        (data.data && data.data.token) ||
        '',
    );
    if (!token) throw new Error('账号未绑定或接口未返回 token');

    this.token = token;
    await this.a.cacheSet(
      'auth',
      { token, updatedAt: new Date().toISOString() },
      7 * 86400,
    );
    this.a.ctx.log.info('登录成功');
  }

  signParams() {
    return { sourcePlatform: SOURCE_PLATFORM, token: this.token };
  }

  /** 查签到状态。 */
  async checkinInfo() {
    try {
      return await this.envelopePost(
        '/mobile/business/sign/info/getCheckinInfo',
        this.signParams(),
      );
    } catch (error) {
      if (error.tokenExpired) throw new TokenExpiredError(error.message);
      throw error;
    }
  }

  /** 签到。 */
  async sign() {
    try {
      const data = await this.envelopePost(
        '/mobile/business/sign/info/signIn',
        this.signParams(),
      );
      const reward = rewardText(data);
      const day = data.currentSignDay === undefined ? '未知' : data.currentSignDay;
      return {
        ok: true,
        message: '签到成功，第 ' + day + ' 天' + (reward ? '，获得 ' + reward : ''),
      };
    } catch (error) {
      if (error.tokenExpired) throw new TokenExpiredError(error.message);
      throw error;
    }
  }

  /** 缓存 token 优先；失效时重新登录并重试一次。 */
  async run() {
    const cache = await this.a.cacheGet('auth', {});
    if (cache && cache.token) {
      this.token = String(cache.token);
      this.a.ctx.log.info('使用缓存 token');
    }

    let info;
    try {
      if (!this.token) await this.login();
      info = await this.checkinInfo();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      this.a.ctx.log.warn('token 失效，重新登录后重试一次');
      this.token = '';
      await this.login();
      info = await this.checkinInfo();
    }

    const status = interpretCheckinInfo(info);
    if (status.signed) {
      return {
        ok: true,
        alreadyDone: true,
        message: '今日已签到，连续 ' + status.days + ' 天，奇豆 ' + status.integral,
        points: numericPoints(status.integral),
      };
    }

    const result = await this.sign();
    const after = await this.checkinInfo().catch(() => null);
    const latest = after ? interpretCheckinInfo(after) : status;
    if (after) {
      result.message += '，当前奇豆 ' + latest.integral;
    }
    result.points = numericPoints(latest.integral);
    return result;
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new FyzqTask(adapter);
    const result = await task.run();

    const points = typeof result.points === 'number' ? result.points : null;
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: false,
        rulesText: '签到得奇豆，具体以风云再起北京小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: points !== null ? { pointsAfter: points } : undefined,
      data: points !== null ? { balance: points } : undefined,
    };
  },
  FyzqTask,
  TokenExpiredError,
  makeSign,
  __test: { makeSign, interpretCheckinInfo, rewardText },
};
