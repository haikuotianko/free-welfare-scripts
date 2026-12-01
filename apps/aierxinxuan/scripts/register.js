'use strict';

/**
 * 爱儿心选（aierxinxuan）注册。
 *
 * 解包确认（wx1fb666a33da7ac88）：
 *   - POST /auth/account/milk/powder/login  body { jsCode }  静默登录
 *     未注册时返回 registerKey（没有 accessToken）
 *   - POST /auth/account/milk/powder/register
 *     body { registerKey, code, encryptedData?, iv?, registerSource, userProfile }
 *   - 注册接口即使返回“注册失败,请稍后重试”，账号也可能已经创建；
 *     因此注册后必须重新登录，只有拿到 accessToken + mobile 才算成功。
 *
 * 实测：code + userProfile 可注册成功，手机号来自 YYB getPhoneAuth。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { AierxinxuanTask } = require('./sign-in');

const MINI_APP_ID = 'wx1fb666a33da7ac88';
const EP_LOGIN = '/auth/account/milk/powder/login';
const EP_REGISTER = '/auth/account/milk/powder/register';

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

function messageOf(result) {
  return firstString(
    result && result.error && (result.error.msg || result.error.message),
    result && (result.msg || result.message),
    result && result.error && result.error.code,
  );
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
    code: firstString(auth.code, auth.authCode, auth.phoneCode, raw.code, data.code, nestedRaw.code),
    encryptedData: firstString(
      auth.encryptedData,
      raw.encryptedData,
      data.encryptedData,
      nestedRaw.encryptedData,
    ),
    iv: firstString(auth.iv, raw.iv, data.iv, nestedRaw.iv),
  };
}

async function yybProfile(ctx) {
  try {
    const response = await ctx.yyb.operateWxData({
      app_id: MINI_APP_ID,
      payload: {
        api_name: 'webapi_getuserinfo',
        data: {},
        env: 1,
        with_credentials: true,
      },
    });
    const result =
      response && typeof response === 'object'
        ? response.data?.result ?? response.result ?? response.data ?? null
        : null;
    let profile = result && result.data ? result.data : {};
    if (typeof profile === 'string') {
      try {
        profile = JSON.parse(profile);
      } catch (error) {
        profile = {};
      }
    }
    if (!profile || typeof profile !== 'object') return {};
    return {
      nickName: firstString(profile.nickName, profile.nickname, profile.name),
      avatarUrl: firstString(profile.avatarUrl, profile.avatar_url, profile.headimgurl),
      gender: Number(profile.gender) || 1,
    };
  } catch (error) {
    ctx.log.warn('获取 YYB 微信资料失败：' + (error.message || error));
    return {};
  }
}

async function login(task, adapter) {
  const jsCode = await adapter.getCode({ appId: MINI_APP_ID });
  const result = await task.request(EP_LOGIN, {
    method: 'POST',
    auth: false,
    body: { jsCode },
  });
  if (!result || result.status !== true) {
    throw new RegistrationError('登录失败：' + (messageOf(result) || '未知错误'), {
      action: 'register',
      step: 'login',
    });
  }
  return result.data && typeof result.data === 'object' ? result.data : {};
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new AierxinxuanTask(adapter);

    try {
      const loginData = await login(task, adapter);
      if (loginData.accessToken && loginData.userInfo && loginData.userInfo.mobile) {
        return {
          ok: true,
          message: '账号已注册',
          alreadyDone: true,
          data: {
            phone: String(loginData.userInfo.mobile).replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2'),
          },
        };
      }
      if (!loginData.registerKey) {
        throw new RegistrationError('登录未返回注册凭证 registerKey', {
          action: 'register',
          step: 'login',
          result: short(loginData),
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
      if (!phone.code && !phone.encryptedData) {
        throw new RegistrationError('YYB 未返回手机号授权数据', {
          action: 'register',
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }

      const profile = await yybProfile(ctx);
      const registerResult = await task.request(EP_REGISTER, {
        method: 'POST',
        auth: false,
        body: {
          registerKey: loginData.registerKey,
          code: phone.code,
          encryptedData: phone.encryptedData,
          iv: phone.iv,
          registerSource: '',
          userProfile: {
            nickName: profile.nickName || '',
            avatarUrl: profile.avatarUrl || '',
            gender: profile.gender || 1,
          },
        },
      });

      // 注册成功后接口可能仍返回业务错误，重新登录验证真实结果。
      await task.clearCache();
      const verify = await login(task, adapter);
      if (!verify.accessToken || !verify.userInfo || !verify.userInfo.mobile) {
        throw new RegistrationError(
          '注册未生效：' + (messageOf(registerResult) || '登录仍未返回会员信息'),
          {
            action: 'register',
            step: 'verify',
            result: short(registerResult),
          },
        );
      }

      const mobile = String(verify.userInfo.mobile);
      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: mobile.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2'),
          nickName: verify.userInfo.nickName || null,
          userId: verify.userInfo.userId || null,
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
