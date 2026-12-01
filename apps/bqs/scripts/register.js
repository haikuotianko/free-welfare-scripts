'use strict';

/**
 * 倍轻松 BREO 注册（手机号绑定）。
 *
 * 解包确认（wx61457400e4212cec，components/loginPop）：
 *   - GET  /app/minic/login/{code}  code 换 openId/unionId/uid
 *     未注册时 registered=true、uid=null
 *   - POST /app/minic/login/phone/{openId}
 *     { code, encryptedData, iv, unionId, registerSource:3, ... }
 *   - 注册成功后再次 code 登录，registered=false 且返回 uid/telephone
 *
 * 实测：YYB getPhoneAuth 的 encryptedData/iv 可直接绑定成功。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { BreoTask } = require('./sign-in');

const MINI_APP_ID = 'wx61457400e4212cec';
const PAGE_VERSION = '390';
const LOGIN_BASE = 'https://breoplus.breo.cn/app/minic';
const APP_BASE = 'https://breoplus.breo.cn/breo-app';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) ' +
  'NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF';

class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || {};
  }
}

function short(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || {});
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function firstString(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return '';
}

function phoneAuthOf(auth) {
  if (!auth || typeof auth !== 'object') return {};
  const raw = auth.raw && typeof auth.raw === 'object' ? auth.raw : {};
  let nested = auth.data;
  if (typeof nested === 'string') {
    try {
      nested = JSON.parse(nested);
    } catch (error) {
      nested = null;
    }
  }
  const data = nested && typeof nested === 'object' ? nested : {};
  const nestedRaw = data.raw && typeof data.raw === 'object' ? data.raw : {};
  return {
    code: firstString(auth.code, auth.authCode, raw.code, data.code, nestedRaw.code),
    encryptedData: firstString(
      auth.encryptedData,
      raw.encryptedData,
      data.encryptedData,
      nestedRaw.encryptedData,
    ),
    iv: firstString(auth.iv, raw.iv, data.iv, nestedRaw.iv),
    phone: firstString(
      data.purePhoneNumber,
      data.phoneNumber,
      nestedRaw.purePhoneNumber,
      nestedRaw.phoneNumber,
    ),
  };
}

function appHeaders() {
  return {
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/json',
    deviceInfo: '{}',
    Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
  };
}

async function codeLogin(task, adapter) {
  const code = await adapter.getCode({ appId: MINI_APP_ID });
  const response = await task.request({
    method: 'GET',
    url: LOGIN_BASE + '/login/' + encodeURIComponent(code),
    headers: appHeaders(),
  });
  const result = task.jsonOf(response);
  if (String(result.code) !== '200' || !result.data) {
    throw new RegistrationError('code 登录失败：' + short(result), {
      action: 'register',
      step: 'login',
    });
  }
  return result.data;
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new BreoTask(adapter);

    try {
      let data = await codeLogin(task, adapter);
      if (data.registered !== true && data.uid && data.telephone) {
        return {
          ok: true,
          message: '账号已注册',
          alreadyDone: true,
          data: { phone: data.telephone },
        };
      }
      if (!data.openId) {
        throw new RegistrationError('登录未返回 openId', {
          action: 'register',
          step: 'login',
          result: short(data),
        });
      }

      let auth;
      try {
        auth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
      } catch (error) {
        throw new RegistrationError('获取手机号授权失败：' + (error.message || error), {
          action: 'register',
          step: 'getPhoneAuth',
        });
      }
      const phone = phoneAuthOf(auth);
      if (!phone.encryptedData || !phone.iv) {
        throw new RegistrationError('YYB 未返回手机号 encryptedData/iv', {
          action: 'register',
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }

      const response = await task.request({
        method: 'POST',
        url: LOGIN_BASE + '/login/phone/' + encodeURIComponent(data.openId),
        headers: appHeaders(),
        body: {
          code: phone.code,
          encryptedData: phone.encryptedData,
          iv: phone.iv,
          unionId: data.unionId || '',
          shareErpId: null,
          qrCodeNum: null,
          registerSource: 3,
          byUid: null,
          activityCode: '',
        },
      });
      const registerResult = task.jsonOf(response);
      if (String(registerResult.code) !== '200' || !registerResult.data) {
        throw new RegistrationError(
          '手机号绑定失败：' + (registerResult.msg || registerResult.message || '未知错误'),
          { action: 'register', step: 'bind', result: short(registerResult) },
        );
      }

      // 重新 code 登录确认账号已经绑定手机号。
      data = await codeLogin(task, adapter);
      if (data.registered === true || !data.uid || !data.telephone) {
        throw new RegistrationError('绑定接口返回成功，但重新登录仍未注册', {
          action: 'register',
          step: 'verify',
          result: short(data),
        });
      }

      // 顺手换取业务 token，确认签到链路可用。
      const tokenResponse = await task.request({
        method: 'POST',
        url: APP_BASE + '/customer/loginByUid',
        headers: appHeaders(),
        body: { uid: data.uid, openId: data.openId, unionId: data.unionId },
      });
      const tokenResult = task.jsonOf(tokenResponse);
      const token = tokenResult.result && tokenResult.result.token;
      if (token) {
        task.token = String(token);
        await task.saveCache();
      }

      const registerData = registerResult.data || {};
      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: data.telephone || registerData.telephone || null,
          uid: data.uid,
          nickname: data.nickname || registerData.nickname || null,
          tokenReady: Boolean(token),
        },
      };
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, {
          details: Object.assign({ action: 'register' }, error.details),
        });
      }
      throw error;
    }
  },
};
