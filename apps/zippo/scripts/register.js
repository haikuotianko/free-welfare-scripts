'use strict';

/**
 * zippo 会员注册。
 *
 * 解包确认（wxaa75ffd8c2d75da7）：
 *   - POST /api/users/auth { code, scene:"1001", platform:"wxmp" } -> token
 *   - GET  /api/users/profile -> phone 为空表示未注册
 *   - POST /api/users/phone { code, encryptedData, iv } -> { code, phone, rid }
 *   - POST /api/users/register_member { phone:{code,phone}, rid, introducer:"" }
 *
 * 实测：`l` 注册成功，返回 memberLevel=vip1、isNew=true。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { ZippoTask } = require('./sign-in');

const MINI_APP_ID = 'wxaa75ffd8c2d75da7';
const EP_PHONE = '/api/users/phone';
const EP_REGISTER = '/api/users/register_member';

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

function maskPhone(phone) {
  return String(phone || '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new ZippoTask(adapter);

    try {
      await task.login();

      const before = await task.request('/api/users/profile', {}, true, 'GET');
      if (before && before.phone) {
        return {
          ok: true,
          message: '账号已注册',
          alreadyDone: true,
          data: {
            phone: maskPhone(before.phone),
            memberLevel: before.memberLevel || null,
          },
        };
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
      if (!phoneAuth.code && !phoneAuth.encryptedData) {
        throw new RegistrationError('YYB 未返回手机号授权数据', {
          action: 'register',
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }

      const phone = await task.request(
        EP_PHONE,
        {
          code: phoneAuth.code,
          encryptedData: phoneAuth.encryptedData,
          iv: phoneAuth.iv,
        },
        true,
        'POST',
      );
      const rid = firstString(phone && phone.rid);
      if (!rid) {
        throw new RegistrationError('手机号授权失败：' + short(phone), {
          action: 'register',
          step: 'updatePhone',
          result: short(phone),
        });
      }

      const register = await task.request(
        EP_REGISTER,
        {
          phone: {
            code: firstString(phone.code),
            phone: firstString(phone.phone),
          },
          rid,
          introducer: '',
        },
        true,
        'POST',
      );
      if (!register || register.code) {
        throw new RegistrationError('会员注册失败：' + short(register), {
          action: 'register',
          step: 'registerMember',
          result: short(register),
        });
      }

      const after = await task.request('/api/users/profile', {}, true, 'GET');
      if (!after || !after.phone) {
        throw new RegistrationError('注册接口返回成功，但会员资料仍没有手机号', {
          action: 'register',
          step: 'verify',
          result: short(after),
        });
      }

      await task.saveToken();
      return {
        ok: true,
        message: '注册成功',
        data: {
          phone: maskPhone(after.phone),
          memberLevel: after.memberLevel || register.memberLevel || null,
          isNew: register.isNew === true,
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
