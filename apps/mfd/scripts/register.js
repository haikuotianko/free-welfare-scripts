'use strict';

/**
 * 麦富迪会员注册。
 *
 * 解包接口：
 *   - POST /tnew/myfoodiepet-member/v1/wechat/applet/authorizeV2  code -> accessToken
 *   - POST /tnew/myfoodiepet-member/v1/wechat/applet/binding/mobilePhoneV4  encryptedData/iv -> 绑定手机号
 *   - POST /tnew/myfoodiepet-member/v1/member/queryByMemberId  校验会员
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  MfdTask,
  RegistrationRequiredError,
  SessionExpiredError,
} = require('./sign-in');

const MINI_APP_ID = 'wx278a2ed79c5182f8';
const MEMBER_BASE = '/tnew/myfoodiepet-member';

class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || {};
  }
}

function messageOf(result) {
  return String(
    (result && (result.msg || result.message)) ||
      (result && result.code) ||
      JSON.stringify(result || {}).slice(0, 200),
  );
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function firstString(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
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
    phoneNumber: firstString(auth.phone, auth.purePhoneNumber, data.mobile, data.phone),
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MfdTask(adapter);

    try {
      const code = await task.a.getCode({ appId: MINI_APP_ID });
      const login = await task.request({
        apiPath: MEMBER_BASE + '/v1/wechat/applet/authorizeV2',
        params: { code },
      });
      const loginData = (login && login.data) || {};
      ctx.log.info(
        'mfd authorizeV2：keys=' +
          Object.keys(login || {}).join(',') +
          '，dataKeys=' +
          Object.keys(loginData).join(',') +
          '，accessToken=' +
          (loginData.accessToken ? String(loginData.accessToken).length : 0) +
          '，token=' +
          (loginData.token ? String(loginData.token).length : 0),
      );
      task.applyToken(loginData);
      if (!task.accessToken) {
        task.accessToken = String(loginData.accessToken || loginData.token || '');
      }
      if (!task.accessToken) {
        ctx.log.warn('authorizeV2 未返回 accessToken，尝试无 token 绑定手机号');
      }
      if (task.registered) {
        return {
          ok: true,
          message: '账号已注册，无需重复注册',
          data: {
            memberId: task.memberId || null,
            phone: maskPhone(task.phone),
          },
        };
      }

      let auth = null;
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

      const bind = await task.request({
        method: 'POST',
        apiPath: MEMBER_BASE + '/v1/wechat/applet/binding/mobilePhoneV4',
        body: { encryptedData: phone.encryptedData, iv: phone.iv },
      });
      if (Number(bind && bind.code) !== 0) {
        throw new RegistrationError('手机号绑定失败：' + messageOf(bind), {
          action: 'register',
          step: 'mobilePhoneV4',
          code: bind && bind.code,
        });
      }

      // 重新授权/查询会员，确认已注册。
      const verifyCode = await task.a.getCode({ appId: MINI_APP_ID });
      const verify = await task.request({
        apiPath: MEMBER_BASE + '/v1/wechat/applet/authorizeV2',
        params: { code: verifyCode },
      });
      const verifyData = (verify && verify.data) || {};
      task.applyToken(verifyData);
      if (!task.registered && !task.memberId) {
        throw new RegistrationError('手机号已提交，但会员状态仍未激活', {
          action: 'register',
          step: 'verify',
        });
      }

      return {
        ok: true,
        message: '注册成功',
        data: {
          memberId: task.memberId || verifyData.memberId || null,
          phone: maskPhone(firstString(verifyData.phone, task.phone, phone.phoneNumber)),
          nickName: firstString(verifyData.nickName, verifyData.nickname) || null,
        },
      };
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof RegistrationRequiredError) {
        throw ctx.manualRequired(error.message, { details: { action: 'register' } });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }
  },
};
