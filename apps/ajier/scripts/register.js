'use strict';

/**
 * 安吉尔会员注册。
 *
 * 解包确认（wxc4a1f99a6c90c1a4，components/angle-login）：
 *   - POST /api/member/app/getWxPhone  { code }  微信手机号授权 code 绑定手机号
 *   - 若返回 21025，先 POST /api/member/app/wxLogin 重新取 token（自动建用户），再重试 getWxPhone
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { AjierTask, SessionExpiredError } = require('./sign-in');

const MINI_APP_ID = 'wxc4a1f99a6c90c1a4';
const EP_GET_PHONE = '/api/member/app/getWxPhone';
const EP_WX_LOGIN = '/api/member/app/wxLogin';
const NEED_RELOGIN = 21025;

class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || {};
  }
}

function isOk(result) {
  return Number(result && result.code) === 200;
}

function messageOf(result) {
  return String(
    (result && (result.message || result.msg)) ||
      (result && result.code) ||
      JSON.stringify(result || {}).slice(0, 200),
  );
}

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

function phoneCodeOf(auth) {
  if (!auth || typeof auth !== 'object') return '';
  const raw = auth.raw && typeof auth.raw === 'object' ? auth.raw : {};
  const result = auth.result && typeof auth.result === 'object' ? auth.result : {};
  let nested = auth.data;
  if (typeof nested === 'string') {
    try {
      nested = JSON.parse(nested);
    } catch (error) {
      nested = null;
    }
  }
  const nestedObject = nested && typeof nested === 'object' ? nested : {};
  return String(
    auth.code ||
      auth.authCode ||
      auth.phoneCode ||
      raw.code ||
      nestedObject.code ||
      nestedObject.phoneCode ||
      result.code ||
      '',
  ).trim();
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new AjierTask(adapter);

    try {
      await task.login();

      let auth = null;
      try {
        auth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
      } catch (error) {
        throw new RegistrationError('获取手机号授权失败：' + (error.message || error), {
          action: 'register',
          step: 'getPhoneAuth',
        });
      }
      const code = phoneCodeOf(auth);
      if (!code) {
        throw new RegistrationError('YYB 未返回手机号授权 code', {
          action: 'register',
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }

      let result = await task.request(EP_GET_PHONE, { code }, true);
      if (!isOk(result) && Number(result && result.code) === NEED_RELOGIN) {
        ctx.log.info('手机号尚未绑定会员，重新微信登录后重试');
        const loginCode = await task.a.getCode({ appId: MINI_APP_ID });
        const relogin = await task.request(EP_WX_LOGIN, { sourceType: 1, code: loginCode });
        if (!isOk(relogin) || !relogin.data || !relogin.data.token) {
          throw new RegistrationError('重新登录失败：' + messageOf(relogin), {
            action: 'register',
            step: 'relogin',
            code: relogin && relogin.code,
          });
        }
        task.token = String(relogin.data.token);
        task.userId = String(relogin.data.buyerUserId || relogin.data.userId || '');
        await task.saveCache();
        result = await task.request(EP_GET_PHONE, { code }, true);
      }

      if (!isOk(result)) {
        throw new RegistrationError('手机号绑定失败：' + messageOf(result), {
          action: 'register',
          step: 'getWxPhone',
          code: result && result.code,
        });
      }

      // 重新登录确认 buyerUserId 已经生成。
      await task.login();
      if (!task.userId) {
        throw new RegistrationError('手机号已绑定，但登录仍未返回会员 ID', {
          action: 'register',
          step: 'verify',
        });
      }

      const data = result.data || {};
      const phone = data.phone || data.mobile || data.phoneNumber || '';
      return {
        ok: true,
        message: '注册成功',
        data: {
          memberId: task.userId,
          phone: phone ? maskPhone(phone) : null,
        },
      };
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }
  },
};
