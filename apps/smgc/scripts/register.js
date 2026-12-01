'use strict';

/**
 * 上美广场注册（手机号绑定）。
 *
 * 解包确认（wxd63e2335d44317ea，pages/auth/index）：
 *   - POST index.php/mini/User/getToken    { code } -> token
 *   - POST index.php/mini/User/getBaseInfo { code, nickName, avatarUrl, gender, ... }
 *     -> token / session_key / isRegister
 *   - POST index.php/mini/User/getPhoneInfo
 *     { encryptedData, iv, session_key, token } -> 授权成功
 *   - GET  index.php/mini/User/getUserInfo { token } -> phone
 *
 * 实测：YYB getPhoneAuth 的 encryptedData/iv 可直接绑定手机号；绑定后签到接口正常。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { SanmeTask } = require('./sign-in');

const MINI_APP_ID = 'wxd63e2335d44317ea';
const EP_BASE_INFO = 'index.php/mini/User/getBaseInfo';
const EP_PHONE_INFO = 'index.php/mini/User/getPhoneInfo';
const EP_USER_INFO = 'index.php/mini/User/getUserInfo';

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

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new SanmeTask(adapter);

    try {
      await task.login();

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
      const code = await adapter.getCode({ appId: MINI_APP_ID });
      const base = await task.post(EP_BASE_INFO, {
        avatarUrl: profile.avatarUrl || '',
        city: '',
        country: '',
        gender: profile.gender || 1,
        language: 'zh_CN',
        nickName: profile.nickName || '微信用户',
        province: '',
        code,
        scene: '',
        ename: '',
      });
      if (Number(base.code) !== 200) {
        throw new RegistrationError('创建会员资料失败：' + (base.msg || base.message || short(base)), {
          action: 'register',
          step: 'getBaseInfo',
          result: short(base),
        });
      }
      if (base.token) task.token = String(base.token);
      const sessionKey = String(base.session_key || '');

      const bind = await task.post(EP_PHONE_INFO, {
        encryptedData: phone.encryptedData,
        iv: phone.iv,
        session_key: sessionKey,
        token: task.token,
      });
      if (Number(bind.code) !== 200) {
        throw new RegistrationError('手机号绑定失败：' + (bind.msg || bind.message || short(bind)), {
          action: 'register',
          step: 'getPhoneInfo',
          result: short(bind),
        });
      }

      // 用用户资料接口确认手机号已经持久化。
      const info = await task.post(EP_USER_INFO, { token: task.token });
      const mobile = firstString(info.phone, info.mobile, info.phoneNumber);
      if (!mobile) {
        throw new RegistrationError('绑定接口返回成功，但用户资料没有手机号', {
          action: 'register',
          step: 'verify',
          result: short(info),
        });
      }

      await task.saveCache();
      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: maskPhone(mobile),
          name: info.name || null,
          memberRegistered: Boolean(base.isRegister),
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
