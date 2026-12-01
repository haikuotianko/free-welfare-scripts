'use strict';

/**
 * Babycare 注册（绑定手机号）。
 *
 * 解包确认（wxab5642d7bced2dcc）：
 *   - POST /common/front/login/wxMina  { code, wxAppId }
 *     未注册时 code=200 且 body.loginStatus=2，body.token 是临时 loginToken
 *   - POST /common/front/login/wxMina/wxMinaBind
 *     { token, wxAppId, encryptedData, iv, code? }
 *     绑定手机号成功返回正式 JWT token，loginStatus=0/1
 *
 * 实测：YYB getPhoneAuth 返回的 encryptedData/iv 可直接绑定成功。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { BabycareTask } = require('./sign-in');

const MINI_APP_ID = 'wxab5642d7bced2dcc';
const LOGIN_PATH = '/common/front/login/wxMina';
const BIND_PATH = '/common/front/login/wxMina/wxMinaBind';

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
      data.phone,
      nestedRaw.purePhoneNumber,
      nestedRaw.phoneNumber,
    ),
  };
}

async function loginRaw(task, adapter) {
  const code = await adapter.getCode({ appId: MINI_APP_ID });
  const result = await task.requestJson(LOGIN_PATH, { code, wxAppId: MINI_APP_ID });
  if (String(result && result.code) !== '200') {
    throw new RegistrationError('登录失败：' + (result && (result.message || result.msg) || '未知错误'), {
      action: 'register',
      step: 'login',
      result: short(result),
    });
  }
  const body = result.body && typeof result.body === 'object' ? result.body : {};
  return {
    token: firstString(body.token),
    loginStatus: Number(body.loginStatus),
    body,
  };
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new BabycareTask(adapter);

    try {
      const loginData = await loginRaw(task, adapter);
      if (loginData.loginStatus !== 2 && loginData.token) {
        return {
          ok: true,
          message: '账号已注册',
          alreadyDone: true,
          data: { loginStatus: loginData.loginStatus },
        };
      }
      if (!loginData.token) {
        throw new RegistrationError('登录未返回临时 token', {
          action: 'register',
          step: 'login',
          result: short(loginData.body),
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

      const bind = await task.requestJson(
        BIND_PATH,
        {
          token: loginData.token,
          wxAppId: MINI_APP_ID,
          encryptedData: phone.encryptedData,
          iv: phone.iv,
          code: phone.code,
        },
        loginData.token,
      );
      if (String(bind && bind.code) !== '200') {
        throw new RegistrationError(
          '手机号绑定失败：' + (bind && (bind.message || bind.msg) || '未知错误'),
          { action: 'register', step: 'bind', result: short(bind) },
        );
      }

      // 重新登录确认 loginStatus 已从 2 变为 1，且返回正式 token。
      const verify = await loginRaw(task, adapter);
      if (verify.loginStatus === 2 || !verify.token) {
        throw new RegistrationError('绑定接口返回成功，但重新登录仍未注册', {
          action: 'register',
          step: 'verify',
          result: short(verify.body),
        });
      }

      const bindBody = bind.body && typeof bind.body === 'object' ? bind.body : {};
      const phoneText = phone.phone || bindBody.phone || bindBody.mobile || '';
      return {
        ok: true,
        message: '注册成功',
        data: {
          loginStatus: verify.loginStatus,
          phone: phoneText ? maskPhone(phoneText) : null,
          isFirstBind: bindBody.isFirstBind ?? null,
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
