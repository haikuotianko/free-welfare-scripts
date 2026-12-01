'use strict';

/**
 * 美的会员（wx49a622805968d156）每日签到。
 *
 * 新包接口：
 *   - POST https://mcsp.midea.com/api/cms_bff/mcsp-uc-mvip-bff/app/login/wx/mini/getLoginInfo.do
 *       loginMode=1 用 wx.login code 静默登录；未注册返回 990019。
 *       loginMode=2 用手机号 code + encryptedData/iv 注册/登录。
 *   - POST .../app/login/getMallLoginInfo.do { ucAccessToken } -> uid / sukey
 *   - GET  https://mvip.midea.cn/next/mucuserinfo/getmucuserinfo -> VipScore / VipGrow
 *   - GET  https://mvip.midea.cn/my/score/create_daily_score
 *
 * 实测：`l` 手机号授权注册成功；但每日签到接口返回 D7010，未产生积分。
 * 脚本会原样上报 D7010，不把未知状态伪装成签到成功；当前保持停用。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx49a622805968d156';
const MCSP_BASE = 'https://mcsp.midea.com';
const MVIP_BASE = 'https://mvip.midea.cn';
const API_KEY = 'b6db9d5cf2d449538d3a0dd5d77b2e35';
const APP_ID = 'ee07f27990db48109efcccd322d3a873';
const APP_SECRET = '2646746f07bb46199aff49002e6dce81';
const PLATFORM_TYPE = 'WX_MEIDIDAOJIA_MINI';
const CHANNEL_CODE = '1.1.1.6.2.78.1.1';
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 10; MI 8 Lite Build/QKQ1.190910.002; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/130.0.6723.103 Mobile Safari/537.36 ' +
  'MicroMessenger/8.0.49.2600(0x2800315A) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ' +
  'ABI/arm64 miniProgram/' + MINI_APP_ID;

const EP_LOGIN = '/api/cms_bff/mcsp-uc-mvip-bff/app/login/wx/mini/getLoginInfo.do';
const EP_MALL_LOGIN = '/api/cms_bff/mcsp-uc-mvip-bff/app/login/getMallLoginInfo.do';

class MideaError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'MideaError';
    this.details = details || {};
  }
}

class NotRegisteredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotRegisteredError';
  }
}

function short(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || {});
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function maskPhone(value) {
  const text = String(value || '');
  return /^\d{11}$/.test(text) ? text.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : text;
}

function isNotRegistered(payload) {
  const code = String((payload && payload.code) || '');
  const msg = String((payload && (payload.msg || payload.msgTemp)) || '');
  return code === '990019' || /未注册用户/.test(msg);
}

class MideaTask {
  constructor(adapter) {
    this.a = adapter;
    this.ucAccessToken = '';
    this.openId = '';
    this.c4aUid = '';
    this.uid = '';
    this.sukey = '';
    this.mobile = '';
  }

  loginHeaders() {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'User-Agent': USER_AGENT,
      appId: APP_ID,
      appsecret: APP_SECRET,
      apikey: API_KEY,
      miniAppVersion: '8.0.0',
    };
  }

  sessionHeaders() {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'User-Agent': USER_AGENT,
      ucAccessToken: this.ucAccessToken,
      ...(this.uid && this.sukey ? { cookie: `uid=${this.uid}; sukey=${this.sukey}` } : {}),
    };
  }

  async post(base, apiPath, body, headers) {
    let response;
    try {
      response = await this.a.request({
        method: 'POST',
        url: base + apiPath,
        headers: headers || this.loginHeaders(),
        body: body || {},
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new MideaError(`${apiPath} 请求失败：${error.message || error}`, {
        path: apiPath,
        cause: String(error && error.code),
      });
    }

    let data = response.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        throw new MideaError(`${apiPath} 返回非 JSON：${short(data)}`, {
          path: apiPath,
          status: response.status,
        });
      }
    }
    if (!data || typeof data !== 'object') {
      throw new MideaError(`${apiPath} 返回空结果`, {
        path: apiPath,
        status: response.status,
      });
    }
    return data;
  }

  async get(base, apiPath, headers) {
    let response;
    try {
      response = await this.a.request({
        method: 'GET',
        url: base + apiPath,
        headers: headers || this.sessionHeaders(),
        timeoutMs: 20000,
      });
    } catch (error) {
      throw new MideaError(`${apiPath} 请求失败：${error.message || error}`, {
        path: apiPath,
        cause: String(error && error.code),
      });
    }

    let data = response.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        throw new MideaError(`${apiPath} 返回非 JSON：${short(data)}`, {
          path: apiPath,
          status: response.status,
        });
      }
    }
    if (!data || typeof data !== 'object') {
      throw new MideaError(`${apiPath} 返回空结果`, {
        path: apiPath,
        status: response.status,
      });
    }
    return data;
  }

  async wxLogin(mode) {
    const jsCode = await this.a.getCode({ appId: MINI_APP_ID });
    const body = {
      jsCode,
      loginMode: mode,
      platformType: PLATFORM_TYPE,
      _timeStamp: Date.now(),
    };

    if (mode === 2) {
      let auth;
      try {
        auth = await this.a.ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
      } catch (error) {
        throw new MideaError('获取手机号授权失败：' + (error.message || error), {
          step: 'getPhoneAuth',
        });
      }
      const phone = phoneAuthOf(auth);
      if (!phone.encryptedData || !phone.iv) {
        throw new MideaError('YYB 未返回手机号 encryptedData/iv', {
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }
      body.channelCode = CHANNEL_CODE;
      body.encryptedData = phone.encryptedData;
      body.ivStr = phone.iv;
    }

    const res = await this.post(MCSP_BASE, EP_LOGIN, body);
    if (String(res.code) !== '000000') {
      if (isNotRegistered(res)) {
        throw new NotRegisteredError(res.msg || res.msgTemp || '美的会员未注册');
      }
      throw new MideaError('美的登录失败：' + short(res), {
        step: 'getLoginInfo',
        code: res.code,
        message: res.msg || res.msgTemp,
      });
    }
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    this.ucAccessToken = String(data.ucAccessToken || '');
    this.openId = String(data.openId || '');
    this.c4aUid = String(data.c4aUid || '');
    if (!this.ucAccessToken) {
      throw new MideaError('美的登录未返回 ucAccessToken', {
        step: 'getLoginInfo',
        result: short(data),
      });
    }
    return data;
  }

  async mallLogin() {
    if (this.uid && this.sukey) return { uid: this.uid, sukey: this.sukey };
    const res = await this.post(
      MCSP_BASE,
      EP_MALL_LOGIN,
      { ucAccessToken: this.ucAccessToken },
      this.loginHeaders(),
    );
    if (String(res.code) !== '000000' || !res.data) {
      throw new MideaError('换取商城登录态失败：' + short(res), {
        step: 'getMallLoginInfo',
        code: res.code,
        message: res.msg || res.msgTemp,
      });
    }
    this.uid = String(res.data.uid || '');
    this.sukey = String(res.data.sukey || '');
    if (!this.uid || !this.sukey) {
      throw new MideaError('商城登录态缺少 uid/sukey', {
        step: 'getMallLoginInfo',
        result: short(res.data),
      });
    }
    return { uid: this.uid, sukey: this.sukey };
  }

  async userInfo() {
    const res = await this.get(MVIP_BASE, '/next/mucuserinfo/getmucuserinfo');
    if (Number(res.errcode) !== 0 || !res.data || !res.data.userinfo) {
      throw new MideaError('查询美的会员信息失败：' + short(res), {
        step: 'getmucuserinfo',
        errcode: res.errcode,
        message: res.errmsg,
      });
    }
    const info = res.data.userinfo;
    this.mobile = String(info.Mobile || '');
    return {
      mobile: this.mobile,
      nickname: info.NickName || '',
      points: numeric(info.VipScore),
      growth: numeric(info.VipGrow),
      level: info.LevelName || '',
    };
  }

  async signDaily() {
    const res = await this.get(MVIP_BASE, '/my/score/create_daily_score');
    const errcode = String(res.errcode ?? '');
    const code = String(res.code || '');
    if (errcode === '0') {
      return { ok: true, alreadyDone: false, message: '签到成功' };
    }
    if (code === 'D7010') {
      return {
        ok: false,
        alreadyDone: false,
        message: '签到接口返回 D7010，未能确认签到状态',
        details: {
          action: 'merchant_sign_unavailable',
          code: 'D7010',
          errcode: res.errcode,
        },
      };
    }
    return {
      ok: false,
      alreadyDone: false,
      message: '签到失败：' + (res.errmsg || short(res)),
      details: { errcode: res.errcode, code, message: res.errmsg },
    };
  }

  async run() {
    await this.wxLogin(1);
    await this.mallLogin();
    const before = await this.userInfo();
    const sign = await this.signDaily();
    const after = await this.userInfo().catch(() => before);

    const balance = after.points === null ? before.points : after.points;
    const earned =
      before.points !== null && after.points !== null && after.points > before.points
        ? after.points - before.points
        : undefined;

    return {
      ...sign,
      balance,
      earned,
      mobile: after.mobile || before.mobile,
      level: after.level,
    };
  }
}

function phoneAuthOf(auth) {
  if (!auth || typeof auth !== 'object') return {};
  const raw = auth.raw && typeof auth.raw === 'object' ? auth.raw : {};
  let nested = auth.data;
  if (typeof nested === 'string') {
    try {
      nested = JSON.parse(nested);
    } catch {
      nested = null;
    }
  }
  const data = nested && typeof nested === 'object' ? nested : {};
  const nestedRaw = data.raw && typeof data.raw === 'object' ? data.raw : {};
  return {
    encryptedData: firstString(
      auth.encryptedData,
      raw.encryptedData,
      data.encryptedData,
      nestedRaw.encryptedData,
    ),
    iv: firstString(auth.iv, raw.iv, data.iv, nestedRaw.iv),
    phone: firstString(
      auth.phone,
      auth.purePhoneNumber,
      raw.phone,
      data.mobile,
      data.phone,
      data.purePhoneNumber,
      nestedRaw.phone,
    ),
  };
}

function firstString(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return '';
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MideaTask(adapter);

    let result;
    try {
      result = await task.run();
    } catch (error) {
      if (error instanceof NotRegisteredError) {
        throw ctx.manualRequired('美的会员还未注册，请先执行注册脚本：' + error.message, {
          details: { action: 'register' },
        });
      }
      throw error;
    }

    if (typeof result.balance === 'number') {
      await ctx.points.sync({
        balance: result.balance,
        estimated: false,
        rulesText: '美的会员 VipScore 积分，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        typeof result.balance === 'number'
          ? { pointsAfter: result.balance, earned: result.earned }
          : undefined,
      details: result.details,
      data: {
        balance: typeof result.balance === 'number' ? result.balance : null,
        mobile: maskPhone(result.mobile),
        level: result.level || null,
      },
    };
  },
  MideaTask,
  phoneAuthOf,
  __test: { numeric, maskPhone, isNotRegistered, phoneAuthOf },
};
