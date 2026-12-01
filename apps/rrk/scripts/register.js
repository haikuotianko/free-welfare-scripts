'use strict';

/**
 * 红人通告会员注册（微信手机号授权）。
 *
 * 解包确认（wxf906d2ade27aaf00）：
 *   - POST login/wxminiapp/get_tmp_token   { code } -> 临时 token
 *   - POST login/wxminiapp/login_by_token  { token } -> is_reg=0 + reg_id
 *   - POST login/wxminiapp/bind_phone      { token, reg_id, encryptedData, iv } -> s_id
 *   - POST user/user_info/set              { nickname, sex, birthday, identity, province... }
 *   - POST user/user_index                 {} -> 手机号、昵称、身份确认
 *
 * 实测：`l` 手机号授权后注册成功，补齐昵称/性别/生日/身份/地区等必填资料后签到成功。
 * 非必填的头像不提交。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { RrkTask } = require('./sign-in');

const MINI_APP_ID = 'wxf906d2ade27aaf00';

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
    } catch {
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
    phone: firstString(
      auth.phone,
      auth.purePhoneNumber,
      raw.phone,
      data.mobile,
      data.phone,
      data.purePhoneNumber,
      nestedRaw.phone,
    ),
  };
}

function maskPhone(value) {
  const text = String(value || '');
  return /^\d{11}$/.test(text) ? text.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : text;
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new RrkTask(adapter);

    try {
      let loginError = null;
      try {
        await task.login();
      } catch (error) {
        if (error instanceof Error && error.name === 'NotRegisteredError') {
          loginError = error;
        } else {
          throw error;
        }
      }

      let registeredNow = false;
      if (!task.sId) {
        if (!loginError) {
          throw new RegistrationError('登录未返回 s_id，无法继续注册', {
            step: 'login',
          });
        }

        let auth;
        try {
          auth = await ctx.yyb.getPhoneAuth({ appId: MINI_APP_ID });
        } catch (error) {
          throw new RegistrationError('获取手机号授权失败：' + (error.message || error), {
            step: 'getPhoneAuth',
          });
        }
        const phone = phoneAuthOf(auth);
        if (!phone.encryptedData || !phone.iv) {
          throw new RegistrationError('YYB 未返回手机号 encryptedData/iv', {
            step: 'getPhoneAuth',
            resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
          });
        }

        const bind = await task.bindPhone(phone);
        if (!task.sId) {
          throw new RegistrationError('绑定手机号后未返回 s_id：' + short(bind), {
            step: 'bindPhone',
          });
        }
        registeredNow = true;
      }

      const profile = await task.ensureProfile();
      const info = await task.userIndex();

      const expectedPhone = await ctx.user.getPhone();
      const actualPhone = firstString(info.user_info && info.user_info.phone);
      if (expectedPhone && actualPhone && expectedPhone !== actualPhone) {
        throw new RegistrationError(
          `注册后的手机号 ${maskPhone(actualPhone)} 与当前微信手机号 ${maskPhone(
            expectedPhone,
          )} 不一致，已停止，未写入任何签到结果`,
          {
            step: 'verifyPhone',
            expected: maskPhone(expectedPhone),
            actual: maskPhone(actualPhone),
          },
        );
      }

      return {
        ok: true,
        message: registeredNow ? '注册成功' : '账号已注册',
        alreadyDone: !registeredNow,
        data: {
          uid: info.user_info && info.user_info.uid ? String(info.user_info.uid) : null,
          phone: maskPhone(actualPhone),
          nickname: profile.nickname,
          identity: info.user_info && info.user_info.identity_name
            ? info.user_info.identity_name
            : null,
        },
      };
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, {
          details: Object.assign({ action: 'register' }, error.details),
        });
      }
      if (error && error.name === 'ProfileIncompleteError') {
        throw ctx.manualRequired('注册后资料仍未完善：' + (error.message || ''), {
          details: { action: 'register', step: 'profile' },
        });
      }
      if (error && error.name === 'SessionExpiredError') {
        throw ctx.authExpired('注册过程中登录态失效：' + (error.message || ''));
      }
      throw error;
    }
  },
};
