'use strict';

/**
 * 海澜之家（种树游戏）会员注册。
 *
 * 解包确认（wx315431cc3b5e930f）：
 *   - POST https://wxa-tp.ezrpro.com/myvip/Base/User/WxAppOnLoginNew
 *     用 wx code 换 SessionId / UnionId / VipId / BrandId / Fields
 *   - GET  https://wxa-tp.ezrpro.com/myvip/User/GetDecryptMobile
 *     ?SessionId=&EncryptedData=&Iv=  -> PhoneNumber
 *   - POST https://wxa-tp.ezrpro.com/myvip/Vip/Vip/WxaRegister
 *     { Name, MobileNo, Sex, Birthday, BrandId, WxNickName, WxHeadImg, WxUnionID, Id, ... }
 *   - POST /server/api/authorized-login { union_id, invite_user_id } 换取业务 token
 *
 * 实测：YYB getPhoneAuth 解密手机号后 WxaRegister 成功，签到 +400 电力。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { HlzjTask } = require('./sign-in');

const MINI_APP_ID = 'wx315431cc3b5e930f';
const EZR_BRAND_ID = '5896';
const CENTRE = 'https://wxa-tp.ezrpro.com/myvip/';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
  'MiniProgramEnv/Windows WindowsWechat/WMPF';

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
    encryptedData: firstString(
      auth.encryptedData,
      raw.encryptedData,
      data.encryptedData,
      nestedRaw.encryptedData,
    ),
    iv: firstString(auth.iv, raw.iv, data.iv, nestedRaw.iv),
  };
}

function centreHeaders(session, extra) {
  let fields = {};
  try {
    fields = JSON.parse(session.Fields || '{}');
  } catch (error) {
    fields = {};
  }
  if (!fields || typeof fields !== 'object') fields = {};
  return Object.assign(
    {
      'Content-Type': 'application/json',
      'ezr-sp': '2',
      'ezr-source': 'weapp',
      'ezr-brand-id': String(session.BrandId || EZR_BRAND_ID),
      'ezr-client-name': 'EZR.FE.MultiMall.Mini',
      Referer: 'https://servicewechat.com/' + MINI_APP_ID + '/38/page-frame.html',
      'User-Agent': USER_AGENT,
      charset: 'utf-8',
    },
    fields,
    extra || {},
  );
}

async function centreRequest(task, path, options = {}) {
  const response = await task.a.request({
    method: options.method || 'GET',
    url: CENTRE + path,
    headers: centreHeaders(options.session || {}, options.headers),
    query: options.query,
    body: options.body,
    timeoutMs: 20000,
  });
  return response.data && typeof response.data === 'object' ? response.data : {};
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

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HlzjTask(adapter);

    try {
      let session = await task.fetchLoginSession();
      if (firstString(session.MobileNo)) {
        return {
          ok: true,
          message: '账号已注册',
          alreadyDone: true,
          data: { phone: maskPhone(session.MobileNo) },
        };
      }
      if (!session.SessionId) {
        throw new RegistrationError('登录未返回 SessionId', {
          action: 'register',
          step: 'login',
          result: short(session),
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

      const decrypt = await centreRequest(task, 'User/GetDecryptMobile', {
        method: 'GET',
        session,
        query: {
          SessionId: session.SessionId,
          EncryptedData: phoneAuth.encryptedData,
          Iv: phoneAuth.iv,
        },
      });
      const mobile = firstString(decrypt.Result?.PhoneNumber, decrypt.Result?.PurePhoneNumber);
      if (!decrypt.Success || !mobile) {
        throw new RegistrationError('手机号解密失败：' + (decrypt.Msg || short(decrypt)), {
          action: 'register',
          step: 'decryptPhone',
          result: short(decrypt),
        });
      }

      const profile = await yybProfile(ctx);
      const name = firstString(ctx.env.get('name'), ctx.env.get('real_name'), '微信用户');
      const sex = firstString(ctx.env.get('sex'), '1');
      const birthday = firstString(ctx.env.get('birthday'), '2000-01-01');
      const register = await centreRequest(task, 'Vip/Vip/WxaRegister', {
        method: 'POST',
        session,
        body: {
          Name: name,
          MobileNo: mobile,
          Sex: sex,
          Birthday: birthday,
          BrandId: session.BrandId || Number(EZR_BRAND_ID),
          WxNickName: profile.nickName || session.NickName || name,
          WxHeadImg: profile.avatarUrl || session.AvatarUrl || '',
          WxUnionID: session.UnionId || '',
          Id: session.VipId,
          Province: firstString(ctx.env.get('province')),
          City: firstString(ctx.env.get('city')),
          County: firstString(ctx.env.get('county')),
        },
      });
      if (!register.Success || register.Result !== true) {
        throw new RegistrationError('会员注册失败：' + (register.Msg || short(register)), {
          action: 'register',
          step: 'WxaRegister',
          result: short(register),
        });
      }

      // 重新登录确认手机号已经写入会员资料。
      session = await task.fetchLoginSession();
      if (!firstString(session.MobileNo)) {
        throw new RegistrationError('注册接口返回成功，但重新登录仍没有手机号', {
          action: 'register',
          step: 'verify',
          result: short(session),
        });
      }

      await task.clearCache();
      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: maskPhone(session.MobileNo),
          name: name,
          vipId: session.VipId || null,
          gradeName: session.GradeName || null,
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
