'use strict';

/**
 * 携程会员注册（微信手机号绑定）。
 *
 * 解包确认（wx0e6ed4f51db9d078）：
 *   - POST /gateway/api/soa2/14553/wechatLogin.json       code -> wechatCode
 *   - POST /gateway/api/soa2/14553/mobileAuthenticate.json
 *     { authCode, ThirdType:"wechat_app", Context:{ encryptedData, iv, uuid } } -> mobileToken
 *   - POST /gateway/api/soa2/13191/getUidByMobileToken.json { token } 
 *     -> 550001 表示手机号未绑定 uid
 *   - POST /gateway/api/soa2/12343/userRegisterByToken.json -> 注册
 *   - POST /gateway/api/soa2/12559/userLogin.json -> ticket/duid/udl
 *
 * 实测：YYB getPhoneAuth + 固定 accessCode/strategyCode 注册成功，uid=M2xzbl18bry38，
 * 注册后签到状态查询正常，signToday +2 积分。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { XchyTask } = require('./sign-in');

const MINI_APP_ID = 'wx0e6ed4f51db9d078';
const ACCESS_CODE = 'XTHYY69RNSKLWEICHATMINI';
const CLIENT_ID = '09031101311473737701';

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

function extendedProperties(extra = {}) {
  return [
    { key: 'Platform', value: 'MINIAPP' },
    { key: 'ClientID', value: CLIENT_ID },
    { key: 'locale', value: 'zh_CN' },
    { key: 'thirdConfigCode', value: ACCESS_CODE },
    { key: 'page_id', value: '' },
    { key: 'Url', value: '' },
    { key: 'deviceName', value: 'Windows PC' },
    { key: 'OsType', value: 'windows' },
    ...Object.entries(extra).map(([key, value]) => ({ key, value: String(value) })),
  ];
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new XchyTask(adapter);

    try {
      const code = await adapter.getCode({ appId: MINI_APP_ID });
      const wx = await task.gateway('soa2/14553/wechatLogin.json', {
        AccountHead: {},
        Data: { authCode: code, thirdConfigCode: ACCESS_CODE, Context: {} },
      });
      const wechatCode = firstString(wx.wechatCode);
      if (!wechatCode) {
        throw new RegistrationError('wechatLogin 未返回 wechatCode：' + short(wx), {
          action: 'register',
          step: 'wechatLogin',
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

      const mobile = await task.gateway('soa2/14553/mobileAuthenticate.json', {
        AccountHead: {},
        Data: {
          authCode: wechatCode,
          ThirdType: 'wechat_app',
          thirdConfigCode: ACCESS_CODE,
          Context: { encryptedData: phone.encryptedData, iv: phone.iv, uuid: '' },
        },
      });
      const mobileToken = firstString(mobile.token);
      if (!mobileToken) {
        throw new RegistrationError('mobileAuthenticate 未返回 mobileToken：' + short(mobile), {
          action: 'register',
          step: 'mobileAuthenticate',
        });
      }

      const uidResult = await task.gateway('soa2/13191/getUidByMobileToken.json', {
        AccountHead: {},
        Data: { token: mobileToken },
      });
      const uidReturn = Number(uidResult.resultStatus && uidResult.resultStatus.returnCode);
      let registeredNow = false;
      if (uidReturn === 550001) {
        const register = await task.gateway('soa2/12343/userRegisterByToken.json', {
          AccountHead: {},
          Data: {
            accessCode: '8885B588C0CC44DA',
            strategyCode: '963760474EA19816',
            token: mobileToken,
            sourceId: '55552689',
            locale: 'zh_CN',
            extendedProperties: extendedProperties({ mobileRegisterType: '' }),
          },
        });
        const returnCode = Number(register.returnCode);
        if (returnCode !== 0) {
          throw new RegistrationError('userRegisterByToken 失败：' + short(register), {
            action: 'register',
            step: 'userRegisterByToken',
            result: short(register),
          });
        }
        registeredNow = true;
      } else if (uidReturn !== 0) {
        throw new RegistrationError('手机号换取 uid 失败：' + short(uidResult), {
          action: 'register',
          step: 'getUidByMobileToken',
          result: short(uidResult),
        });
      }

      // 用 mobileToken 直接登录新账号，拿 ticket 并写入缓存。
      // 不走 thirdPartyLogin：刚注册的账号还没有微信第三方绑定关系。
      const login = await task.gateway('soa2/12559/userLogin.json', {
        AccountHead: {},
        Data: {
          accessCode: 'B6CE8D84FEBBFC0E',
          strategyCode: '85D4BB47E79522CA',
          loginName: '',
          certificateCode: mobileToken,
          extendedProperties: extendedProperties({ mobileLoginType: '' }),
        },
      });
      const loginResult = login && typeof login === 'object' ? login : {};
      const ticket = firstString(loginResult.ticket);
      if (Number(loginResult.returnCode) !== 0 || !ticket) {
        throw new RegistrationError('注册后登录失败：' + short(loginResult), {
          action: 'register',
          step: 'userLogin',
          result: short(loginResult),
        });
      }

      task.ticket = ticket;
      task.duid = firstString(loginResult.duid);
      task.udl = firstString(loginResult.udl);
      task.uid = firstString(loginResult.uid, uidResult.result && uidResult.result.uid);
      task.ctripOpenId = firstString(loginResult.openId);
      await task.saveCache();

      return {
        ok: true,
        message: registeredNow ? '注册成功' : '账号已注册',
        alreadyDone: !registeredNow,
        data: {
          uid: task.uid || null,
          ticketReady: true,
          registeredNow,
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
