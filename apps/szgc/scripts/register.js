'use strict';

/**
 * 未来荟会员注册（微信手机号授权）。
 *
 * 解包确认（wx020209beec4251e0）：
 *   - POST /member/client/wechat/visitor/check { code } -> 游客 token / memberUuid
 *   - POST /member/client/wechat/mobile/login { code } -> 会员 token
 *     这里的 code 是微信 getPhoneNumber 返回的手机号 code，不是 wx.login 的 code。
 *   - token 为 JWT，payload 含 memberId / memberMobile / memberName。
 *
 * 安全校验：服务端用手机号 code 换会员后，JWT 里的 memberMobile 必须与当前微信账号
 * 在 YYB 绑定的手机号一致。实测该接口对 `l` 返回了另一个手机号的会员，脚本会直接
 * 判定为手机号不一致并停止，不会使用该 token 做签到或积分操作。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { SzgcTask, __test } = require('./sign-in');

const MINI_APP_ID = 'wx020209beec4251e0';
const EP_MOBILE_LOGIN = '/member/client/wechat/mobile/login';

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
    const task = new SzgcTask(adapter);

    try {
      await task.visitorLogin();
      if (task.memberUuid) {
        return {
          ok: true,
          message: '账号已注册',
          alreadyDone: true,
          data: {
            memberUuid: task.memberUuid,
            projectUuid: task.projectUuid,
          },
        };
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
      if (!phone.code) {
        throw new RegistrationError('YYB 未返回手机号 code', {
          step: 'getPhoneAuth',
          resultKeys: auth && typeof auth === 'object' ? Object.keys(auth) : [],
        });
      }

      const expectedPhone = firstString(
        await ctx.user.getPhone().catch(() => null),
        phone.phone,
      );
      if (!expectedPhone) {
        throw new RegistrationError('无法确认当前微信账号手机号，已停止注册', {
          step: 'verifyPhone',
        });
      }

      const res = await task.post(EP_MOBILE_LOGIN, { code: phone.code });
      if (Number(res.code) !== 200 || !res.result || !res.result.token) {
        throw new RegistrationError('手机号登录/注册失败：' + short(res), {
          step: 'mobileLogin',
          result: short(res),
        });
      }

      const payload = __test.decodeJwt(res.result.token) || {};
      const actualPhone = firstString(payload.memberMobile);
      if (!actualPhone) {
        throw new RegistrationError('会员 token 中没有手机号，无法校验注册结果', {
          step: 'verifyPhone',
        });
      }
      if (actualPhone !== expectedPhone) {
        throw new RegistrationError(
          `接口返回的会员手机号 ${maskPhone(actualPhone)} 与当前微信手机号 ${maskPhone(
            expectedPhone,
          )} 不一致，已停止，不会使用该会员 token`,
          {
            step: 'verifyPhone',
            expected: maskPhone(expectedPhone),
            actual: maskPhone(actualPhone),
            memberName: payload.memberName || null,
          },
        );
      }

      return {
        ok: true,
        message: '注册成功',
        data: {
          memberUuid: firstString(payload.memberId),
          phone: maskPhone(actualPhone),
          projectUuid: task.projectUuid,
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
