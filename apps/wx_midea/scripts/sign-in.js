'use strict';

/**
 * 美的会员 Cookie 签到。
 *
 * 迁移自青龙脚本 wx_midea.js：
 *   - 变量格式：Cookie#ucAccessToken（多账号用 & 或换行）
 *   - 用户信息：GET /next/mucuserinfo/getmucuserinfo
 *   - 每日积分签到：GET /my/score/create_daily_score
 *   - 互动营销签到：POST /mscp_mscp/api/cms_api/activity-center-im-service/im-svr/im/game/page/sign
 *   - 成功判断：errcode=0（签到2沿用青龙脚本，只要求 HTTP 成功并记录响应）
 *
 * 这是纯 Cookie 流程，没有微信登录/刷新接口；Cookie 由用户在环境变量中提供。
 * 平台一个 Run 只处理一个账号：优先从 WX_MIDEA_ACCOUNTS 按账号 ID/备注名/yybRef 取，
 * 单账号也可直接用 WX_MIDEA_COOKIE + WX_MIDEA_UC_ACCESS_TOKEN。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx03925a39ca94b161';
const BASE_URL = 'https://mvip.midea.cn';
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 10; MI 8 Lite Build/QKQ1.190910.002; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/111.0.5563.116 Mobile Safari/537.36 ' +
  'XWEB/1110005 MMWEBSDK/20230405 MMWEBID/2585 MicroMessenger/8.0.35.2360(0x2800235D) ' +
  'WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64 MiniProgramEnv/android';
const SIGN_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 10; MI 8 Lite Build/QKQ1.190910.002; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/130.0.6723.103 Mobile Safari/537.36 ' +
  'XWEB/1300333 MMWEBSDK/20240404 MMWEBID/2585 MicroMessenger/8.0.49.2600(0x2800315A) ' +
  'WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64 miniProgram/wx03925a39ca94b161';

/** 业务或网络错误。 */
class MideaError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'MideaError';
    this.code = code;
    this.status = status;
  }
}

/** Cookie 失效，需要用户更新 Cookie。 */
class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

function isAuthMessage(message) {
  return /登录|未登录|失效|过期|token|cookie|401|403|sso|session/i.test(String(message || ''));
}

function isAlreadySigned(message) {
  return /已签|重复|今日|already|signed/i.test(String(message || ''));
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function maskMobile(value) {
  const text = String(value || '');
  if (!text) return '';
  return /^\d{11}$/.test(text) ? text.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : '***';
}

function parseCredential(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    const index = text.indexOf('#');
    const cookie = (index === -1 ? text : text.slice(0, index)).trim();
    const accessToken = index === -1 ? '' : text.slice(index + 1).trim();
    return cookie ? { cookie, accessToken } : null;
  }
  if (typeof value === 'object') {
    const cookie = String(value.cookie || value.ck || '').trim();
    const accessToken = String(
      value.accessToken || value.ucAccessToken || value.at || '',
    ).trim();
    return cookie ? { cookie, accessToken } : null;
  }
  return null;
}

function loadCredential(adapter) {
  const env = adapter.ctx.env;
  const account = adapter.ctx.account || {};
  const raw = env.get('WX_MIDEA_ACCOUNTS');

  if (raw && raw.trim()) {
    let map;
    try {
      map = JSON.parse(raw);
    } catch (error) {
      throw adapter.ctx.manualRequired(
        'WX_MIDEA_ACCOUNTS 不是合法 JSON，请填写 {"账号ID":"uid=...;sukey=...#ucAccessToken"}',
        { details: { action: 'configure' } },
      );
    }
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw adapter.ctx.manualRequired(
        'WX_MIDEA_ACCOUNTS 必须是 JSON 对象，key 为账号 ID/备注名/yybRef',
        { details: { action: 'configure' } },
      );
    }

    const keys = [account.id, account.yybRef, account.displayName]
      .filter(Boolean)
      .map((item) => String(item));
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(map, key)) {
        const credential = parseCredential(map[key]);
        if (!credential) {
          throw adapter.ctx.manualRequired(
            `WX_MIDEA_ACCOUNTS 中账号「${account.displayName || key}」的 Cookie 为空`,
            { details: { action: 'configure' } },
          );
        }
        return credential;
      }
    }
    if (map.default) {
      const credential = parseCredential(map.default);
      if (credential) return credential;
    }

    throw adapter.ctx.manualRequired(
      `WX_MIDEA_ACCOUNTS 中未找到当前账号「${account.displayName || account.id || ''}」，` +
        '请用账号 ID、备注名或 yybRef 作为 key',
      { details: { action: 'configure' } },
    );
  }

  const cookie = String(env.get('WX_MIDEA_COOKIE') || '').trim();
  if (cookie) {
    return {
      cookie,
      accessToken: String(env.get('WX_MIDEA_UC_ACCESS_TOKEN') || '').trim(),
    };
  }

  throw adapter.ctx.manualRequired(
    '美的会员是 Cookie 流程，请先在环境变量配置 WX_MIDEA_ACCOUNTS 或 WX_MIDEA_COOKIE',
    { details: { action: 'configure' } },
  );
}

async function requestJson(adapter, options) {
  let response;
  try {
    response = await adapter.request({
      method: options.method || 'GET',
      url: BASE_URL + options.path,
      headers: options.headers,
      query: options.query,
      body: options.method === 'GET' ? undefined : options.body,
      timeoutMs: 20000,
      responseType: 'json',
    });
  } catch (error) {
    throw new MideaError(`${options.label}请求失败：${error.message || error}`, error.code, error.status);
  }

  let data = response.data;
  if (data === undefined && response.text) {
    try {
      data = JSON.parse(response.text);
    } catch {
      data = response.text;
    }
  }

  if (response.status === 401 || response.status === 403) {
    throw new SessionExpiredError(`${options.label} HTTP ${response.status}，Cookie 可能已失效`);
  }
  if (response.status !== 200) {
    throw new MideaError(
      `${options.label} HTTP ${response.status}：${JSON.stringify(data).slice(0, 200)}`,
      data && data.errcode,
      response.status,
    );
  }
  return data;
}

class MideaTask {
  constructor(adapter) {
    this.a = adapter;
    this.credential = loadCredential(adapter);
    if (!this.credential.accessToken) {
      adapter.ctx.log.warn('未配置 ucAccessToken，互动营销签到可能失败');
    }
  }

  userHeaders() {
    return {
      cookie: this.credential.cookie,
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
      Referer: `https://servicewechat.com/${MINI_APP_ID}/409/page-frame.html`,
      charset: 'utf-8',
    };
  }

  signHeaders() {
    return {
      'User-Agent': SIGN_USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'sec-ch-ua-platform': '"Android"',
      'sec-ch-ua': '"Chromium";v="130", "Android WebView";v="130", "Not?A_Brand";v="99"',
      ucAccessToken: this.credential.accessToken || '',
      'sec-ch-ua-mobile': '?1',
      intercept: '1',
      apiKey: '3660663068894a0d9fea574c2673f3c0',
      Origin: BASE_URL,
      'X-Requested-With': 'com.tencent.mm',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      Referer: `${BASE_URL}/mscp_weixin/apps/h5-pro-wx-interaction-marketing/`,
      'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    };
  }

  async getUserInfo() {
    const result = await requestJson(this.a, {
      label: '信息查询',
      method: 'GET',
      path: '/next/mucuserinfo/getmucuserinfo',
      headers: this.userHeaders(),
    });
    if (!result || typeof result !== 'object') {
      throw new MideaError('信息查询未返回 JSON');
    }
    const errcode = Number(result.errcode);
    if (errcode !== 0) {
      const message = result.errmsg || result.message || JSON.stringify(result).slice(0, 200);
      if (errcode === 401 || errcode === 403 || isAuthMessage(message)) {
        throw new SessionExpiredError('信息查询失败：' + message);
      }
      throw new MideaError('信息查询失败：' + message, result.errcode, 200);
    }
    const info = (result.data && result.data.userinfo) || {};
    return {
      balance: numeric(info.VipGrow),
      mobile: info.Mobile || '',
    };
  }

  async signDaily() {
    let result;
    try {
      result = await requestJson(this.a, {
        label: '签到',
        method: 'GET',
        path: '/my/score/create_daily_score',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          cookie: this.credential.cookie,
          'User-Agent': USER_AGENT,
        },
      });
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('签到失败：' + (error.message || error));
      return { ok: false, alreadyDone: false, message: error.message || String(error) };
    }

    if (!result || typeof result !== 'object') {
      return { ok: false, alreadyDone: false, message: '签到未返回 JSON' };
    }
    const errcode = Number(result.errcode);
    const message = result.errmsg || result.message || JSON.stringify(result).slice(0, 200);
    if (errcode === 0) {
      this.a.ctx.log.info('签到成功');
      return { ok: true, alreadyDone: false, message: '签到成功' };
    }
    if (errcode === 401 || errcode === 403 || isAuthMessage(message)) {
      throw new SessionExpiredError('签到失败：' + message);
    }
    if (isAlreadySigned(message)) {
      this.a.ctx.log.info('今日已签到');
      return { ok: true, alreadyDone: true, message: '今日已签到' };
    }
    this.a.ctx.log.warn('签到失败：' + message);
    return { ok: false, alreadyDone: false, message };
  }

  async signActivity() {
    const body = {
      headParams: {
        language: 'CN',
        originSystem: 'MCSP',
        timeZone: '',
        userCode: '',
        tenantCode: '',
        userKey: 'TEST_',
        transactionId: '',
      },
      pagination: null,
      restParams: {
        gameId: 22,
        actvId: '401671388248692763',
        rootCode: 'MDHY',
        appCode: 'MDHY_XCX',
        imUserId: '',
        uid: '',
        openId: '',
        unionId: '',
      },
    };

    try {
      const result = await requestJson(this.a, {
        label: '签到2',
        method: 'POST',
        path: '/mscp_mscp/api/cms_api/activity-center-im-service/im-svr/im/game/page/sign',
        headers: this.signHeaders(),
        body,
      });
      let warning = '';
      if (result && typeof result === 'object' && result.errcode !== undefined) {
        if (Number(result.errcode) !== 0) {
          warning = result.errmsg || result.message || JSON.stringify(result).slice(0, 200);
          this.a.ctx.log.warn('签到2返回：' + warning);
        }
      }
      this.a.ctx.log.info('签到2成功');
      return { ok: true, alreadyDone: false, message: '签到2成功', warning };
    } catch (error) {
      this.a.ctx.log.warn('签到2失败：' + (error.message || error));
      return { ok: false, alreadyDone: false, message: error.message || String(error) };
    }
  }

  async run() {
    let before = { balance: null, mobile: '' };
    try {
      before = await this.getUserInfo();
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error;
      this.a.ctx.log.warn('签到前查询用户失败，继续签到：' + (error.message || error));
    }

    const sign1 = await this.signDaily();
    const sign2 = await this.signActivity();

    let after = before;
    try {
      after = await this.getUserInfo();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        this.a.ctx.log.warn('签到后 Cookie 失效，使用签到前积分：' + error.message);
      } else {
        this.a.ctx.log.warn('签到后查询用户失败：' + (error.message || error));
      }
    }

    const ok = sign1.ok || sign2.ok;
    const alreadyDone = !!sign1.alreadyDone && !sign2.ok;
    const parts = [];
    if (sign1.ok) {
      parts.push(sign1.message);
    } else {
      parts.push('签到失败：' + sign1.message);
    }
    if (sign2.ok) {
      parts.push(sign2.message + (sign2.warning ? '（' + sign2.warning + '）' : ''));
    } else {
      parts.push('签到2失败：' + sign2.message);
    }

    return {
      ok,
      alreadyDone,
      message: parts.join('；'),
      data: {
        balance: after.balance,
        mobile: maskMobile(after.mobile || before.mobile),
        sign1,
        sign2,
      },
    };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MideaTask(adapter);
    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired(
          '美的会员 Cookie 已失效，请更新 WX_MIDEA_ACCOUNTS / WX_MIDEA_COOKIE：' +
            (error.message || ''),
        );
      }
      throw error;
    }

    const balance =
      result.data && typeof result.data.balance === 'number' ? result.data.balance : null;
    if (balance !== null) {
      await ctx.points.sync({
        balance,
        estimated: false,
        rulesText: '美的会员每日签到和互动营销签到积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: balance === null ? undefined : { pointsAfter: balance },
      data: result.data,
    };
  },
  MideaTask,
  __test: { parseCredential, numeric, maskMobile, isAuthMessage, isAlreadySigned },
};
