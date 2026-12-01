'use strict';

/**
 * stokke 注册（手机号绑定）。
 *
 * 解包确认（wxe232c36aaca3dc1a，CRMEB Java）：
 *   - POST /api/front/wechat/authorize/program/login?code=
 *     未注册返回 { type: "register", key, token: null }
 *   - POST /api/front/wechat/register/decrypt/phone
 *     { encryptedData, iv, code, key, type:"routine" } -> { phone, key }
 *   - POST /api/front/wechat/register/user/init
 *     { phone, key, nickname, avatar } -> { token, uid, phone }
 *
 * 实测：YYB getPhoneAuth + 微信昵称/头像可注册，注册后每日签到 +10。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { StokkeTask } = require('./sign-in');

const MINI_APP_ID = 'wxe232c36aaca3dc1a';
const API_BASE = 'https://www.stokkeshop.cn';
const PAGE_VERSION = '54';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/116.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781 NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF XWEB/50249';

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
  return firstString(result && (result.message || result.msg));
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
    };
  } catch (error) {
    ctx.log.warn('获取 YYB 微信资料失败：' + (error.message || error));
    return {};
  }
}

function headers(token) {
  return {
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/json',
    xweb_xhr: '1',
    'Authori-zation': token || '',
    Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/' + PAGE_VERSION + '/page-frame.html',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
}

async function api(task, method, path, data, token) {
  const response = await task.a.request({
    method,
    url: API_BASE + path,
    headers: headers(token),
    body: method === 'GET' ? undefined : data || {},
    timeoutMs: 20000,
  });
  return response.data && typeof response.data === 'object' ? response.data : {};
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new StokkeTask(adapter);

    try {
      const code = await adapter.getCode({ appId: MINI_APP_ID });
      const login = await api(
        task,
        'POST',
        '/api/front/wechat/authorize/program/login?code=' + encodeURIComponent(code),
        { code, spread_spid: 0, type: 'routine', inviteCode: '', inviteTime: '' },
        '',
      );
      const loginData = login.data && typeof login.data === 'object' ? login.data : {};
      if (loginData.token) {
        return {
          ok: true,
          message: '账号已注册',
          alreadyDone: true,
          data: { phone: loginData.phone ? maskPhone(loginData.phone) : null },
        };
      }
      const key = firstString(loginData.key);
      if (!key) {
        throw new RegistrationError('登录未返回注册 key：' + (messageOf(login) || short(login)), {
          action: 'register',
          step: 'login',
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
      const phoneAuth = phoneAuthOf(auth);
      if (!phoneAuth.encryptedData || !phoneAuth.iv) {
        throw new RegistrationError('YYB 未返回手机号 encryptedData/iv', {
          action: 'register',
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }

      const decryptCode = await adapter.getCode({ appId: MINI_APP_ID });
      const decrypt = await api(
        task,
        'POST',
        '/api/front/wechat/register/decrypt/phone',
        {
          encryptedData: phoneAuth.encryptedData,
          iv: phoneAuth.iv,
          code: decryptCode,
          key,
          type: 'routine',
        },
        '',
      );
      const phone = firstString(decrypt.data?.phone);
      const nextKey = firstString(decrypt.data?.key);
      if (!phone || !nextKey) {
        throw new RegistrationError('手机号解密失败：' + (messageOf(decrypt) || short(decrypt)), {
          action: 'register',
          step: 'decryptPhone',
          result: short(decrypt),
        });
      }

      const profile = await yybProfile(ctx);
      const init = await api(
        task,
        'POST',
        '/api/front/wechat/register/user/init',
        {
          phone,
          key: nextKey,
          nickname: profile.nickName || '微信用户',
          avatar: profile.avatarUrl || '',
        },
        '',
      );
      const initData = init.data && typeof init.data === 'object' ? init.data : {};
      if (!initData.token) {
        throw new RegistrationError('创建会员失败：' + (messageOf(init) || short(init)), {
          action: 'register',
          step: 'userInit',
          result: short(init),
        });
      }

      // 重新登录确认注册已持久化。
      const verifyCode = await adapter.getCode({ appId: MINI_APP_ID });
      const verify = await api(
        task,
        'POST',
        '/api/front/wechat/authorize/program/login?code=' + encodeURIComponent(verifyCode),
        { code: verifyCode, spread_spid: 0, type: 'routine', inviteCode: '', inviteTime: '' },
        '',
      );
      const verifyData = verify.data && typeof verify.data === 'object' ? verify.data : {};
      if (!verifyData.token || verifyData.type === 'register') {
        throw new RegistrationError('注册接口返回成功，但重新登录仍未生效', {
          action: 'register',
          step: 'verify',
          result: short(verify),
        });
      }

      task.token = String(verifyData.token);
      await task.saveCache();
      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: maskPhone(verifyData.phone || phone),
          uid: verifyData.uid || initData.uid || null,
          nickname: verifyData.nikeName || verifyData.nickname || null,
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
