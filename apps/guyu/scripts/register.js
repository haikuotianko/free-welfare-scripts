'use strict';

/**
 * 谷雨会员注册。
 *
 * 解包确认（wxda948f3be0afc375，join-flow/service.js）：
 *   - 先 wxAppLogin 拿 mobileToken
 *   - POST /wxAppBindPhone 提交手机号授权 encryptedData/iv（或 phoneNumber）完成入会
 *   - 入会后 /customer/getMyAllPoint 等会员接口才会返回正常数据
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { GuyuTask, SessionExpiredError } = require('./sign-in');

const MINI_APP_ID = 'wxda948f3be0afc375';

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
    code: firstString(auth.code, auth.authCode, auth.phoneCode, raw.code, data.code, nestedRaw.code),
    encryptedData: firstString(
      auth.encryptedData,
      raw.encryptedData,
      data.encryptedData,
      nestedRaw.encryptedData,
    ),
    iv: firstString(auth.iv, raw.iv, data.iv, nestedRaw.iv),
    phoneNumber: firstString(
      auth.phone,
      auth.purePhoneNumber,
      data.mobile,
      data.phone,
      data.purePhoneNumber,
      nestedRaw.phone,
    ),
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new GuyuTask(adapter);

    try {
      await task.login();

      // 先检查会员接口；已入会则直接返回。
      try {
        await task.queryPoints();
        return {
          ok: true,
          message: '账号已注册，无需重复注册',
          data: { phone: null, points: null },
        };
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        // 未入会时会员接口通常返回“授权失败”，继续走手机号绑定。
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
      let nestedKeys = '';
      if (auth && typeof auth.data === 'object' && auth.data) nestedKeys = Object.keys(auth.data).join(',');
      ctx.log.info(
        '手机号授权字段：' +
          (auth && typeof auth === 'object' ? Object.keys(auth).join(',') : '空') +
          '；data=' +
          (nestedKeys || '无') +
          '；code=' +
          (phone.code ? '有' : '无') +
          '；phone=' +
          (phone.phoneNumber ? '有' : '无'),
      );
      if (!phone.encryptedData || !phone.iv) {
        if (!phone.phoneNumber) {
          throw new RegistrationError('YYB 未返回手机号授权数据', {
            action: 'register',
            step: 'getPhoneAuth',
            resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
          });
        }
      }

      const attempts = [];
      if (phone.code) attempts.push({ label: 'code', body: { shopId: task.shopId, code: phone.code } });
      if (phone.encryptedData && phone.iv) {
        attempts.push({
          label: 'encryptedData',
          body: { shopId: task.shopId, encryptedData: phone.encryptedData, iv: phone.iv },
        });
      }
      if (phone.phoneNumber) {
        attempts.push({
          label: 'phoneNumber',
          body: { shopId: task.shopId, phoneNumber: phone.phoneNumber, joinClubType: 1 },
        });
      }
      if (!attempts.length) {
        throw new RegistrationError('YYB 未返回手机号或 encryptedData/iv', {
          action: 'register',
          step: 'getPhoneAuth',
        });
      }

      let bind = null;
      let lastError = '';
      for (const attempt of attempts) {
        try {
          bind = await task.request({
            method: 'POST',
            path: '/wxAppBindPhone',
            data: attempt.body,
          });
          ctx.log.info('手机号入会成功（' + attempt.label + '）');
          break;
        } catch (error) {
          lastError = (error && error.message) || String(error);
          ctx.log.warn('手机号入会方式 ' + attempt.label + ' 失败：' + lastError);
        }
      }
      if (!bind) {
        throw new RegistrationError('手机号入会失败：' + (lastError || '所有方式均未成功'), {
          action: 'register',
          step: 'wxAppBindPhone',
        });
      }
      if (bind && bind.success === false) {
        throw new RegistrationError('手机号入会失败：' + messageOf(bind), {
          action: 'register',
          step: 'wxAppBindPhone',
        });
      }

      // 入会后会员接口应恢复；再查一次积分确认。
      let points = null;
      try {
        points = await task.queryPoints();
      } catch (error) {
        if (error instanceof SessionExpiredError) {
          throw new RegistrationError('手机号已提交，但会员接口仍返回授权失败', {
            action: 'register',
            step: 'verify',
          });
        }
        throw error;
      }

      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: phone.phoneNumber ? maskPhone(phone.phoneNumber) : null,
          points: typeof points === 'number' ? points : null,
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
