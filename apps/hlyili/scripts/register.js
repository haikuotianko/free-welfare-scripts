'use strict';

/**
 * 活力伊利注册。
 *
 * 解包确认（wx06af0ef532292cd3）：
 *   - POST /auth/account/login   body { jsCode }  未注册时返回 registerKey
 *   - POST /auth/account/register
 *     body { registerKey, code, encryptedData, iv, registerSource, userProfile, bindTips:1 }
 *   - 注册成功后直接返回 accessToken + userInfo.mobile
 *
 * 实测：YYB getPhoneAuth + webapi_getuserinfo 可完成注册，注册后签到 +10 分。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { HlyiliTask } = require('./sign-in');

const MINI_APP_ID = 'wx06af0ef532292cd3';
const EP_LOGIN = '/auth/account/login';
const EP_REGISTER = '/auth/account/register';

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
    code: firstString(auth.code, auth.authCode, raw.code, data.code, nestedRaw.code),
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
      nickName: firstString(profile.nickName, profile.nickname),
      avatarUrl: firstString(profile.avatarUrl, profile.avatar_url),
      gender: Number(profile.gender) || 1,
    };
  } catch (error) {
    ctx.log.warn('获取 YYB 微信资料失败：' + (error.message || error));
    return {};
  }
}

async function login(task, adapter) {
  const code = await adapter.getCode({ appId: MINI_APP_ID });
  const result = await task.request('POST', EP_LOGIN, {
    withAuth: false,
    body: { jsCode: code },
  });
  if (!result || result.status !== true) {
    throw new RegistrationError('登录失败：' + (messageOf(result) || '未知错误'), {
      action: 'register',
      step: 'login',
      result: short(result),
    });
  }
  return result.data && typeof result.data === 'object' ? result.data : {};
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HlyiliTask(adapter);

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
      if (!phone.encryptedData || !phone.iv) {
        throw new RegistrationError('YYB 未返回手机号 encryptedData/iv', {
          action: 'register',
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }

      const profile = await yybProfile(ctx);
      const registerResult = await task.request('POST', EP_REGISTER, {
        withAuth: false,
        body: {
          registerKey: loginData.registerKey,
          encryptedData: phone.encryptedData,
          iv: phone.iv,
          code: phone.code,
          registerSource: '',
          userProfile: {
            nickName: profile.nickName || '微信用户',
            avatarUrl: profile.avatarUrl || '',
            gender: profile.gender || 1,
          },
          bindTips: 1,
        },
      });
      if (!registerResult || registerResult.status !== true) {
        throw new RegistrationError(
          '注册失败：' + (messageOf(registerResult) || '未知错误'),
          { action: 'register', step: 'register', result: short(registerResult) },
        );
      }

      const data = registerResult.data && typeof registerResult.data === 'object' ? registerResult.data : {};
      const userInfo = data.userInfo && typeof data.userInfo === 'object' ? data.userInfo : {};
      if (!data.accessToken || !userInfo.mobile) {
        // 再登录一次确认真实状态。
        const verify = await login(task, adapter);
        if (!verify.accessToken || !verify.userInfo || !verify.userInfo.mobile) {
          throw new RegistrationError('注册接口返回成功，但重新登录仍未生效', {
            action: 'register',
            step: 'verify',
            result: short(verify),
          });
        }
        data.accessToken = verify.accessToken;
        Object.assign(userInfo, verify.userInfo);
      }

      task.token = String(data.accessToken);
      await task.saveCache();
      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: String(userInfo.mobile).replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2'),
          nickName: userInfo.nickName || null,
          userId: userInfo.userId || null,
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
