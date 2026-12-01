'use strict';

/**
 * 美的会员注册（微信手机号授权）。
 *
 * 解包确认（wx49a622805968d156）：
 *   - POST /api/cms_bff/mcsp-uc-mvip-bff/app/login/wx/mini/getLoginInfo.do
 *       loginMode=1：wx.login code 静默登录，未注册返回 990019 / 未注册用户。
 *       loginMode=2：jsCode + 手机号 encryptedData/ivStr 注册/登录。
 *   - POST /api/cms_bff/mcsp-uc-mvip-bff/app/login/getMallLoginInfo.do
 *       { ucAccessToken } -> uid / sukey
 *   - GET  https://mvip.midea.cn/next/mucuserinfo/getmucuserinfo -> Mobile / VipScore
 *
 * 实测：`l` 手机号授权注册成功，手机号 18077528430，VipScore=0。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { MideaTask, phoneAuthOf } = require('./sign-in');

const MINI_APP_ID = 'wx49a622805968d156';

class RegistrationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'RegistrationError';
    this.details = details || {};
  }
}

function firstString(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return '';
}

function maskPhone(value) {
  const text = String(value || '');
  return /^\d{11}$/.test(text) ? text.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : text;
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new MideaTask(adapter);

    try {
      let registeredNow = false;
      try {
        await task.wxLogin(1);
      } catch (error) {
        if (error && error.name === 'NotRegisteredError') {
          await task.wxLogin(2);
          registeredNow = true;
        } else {
          throw error;
        }
      }

      await task.mallLogin();
      const info = await task.userInfo();

      const expectedPhone = firstString(
        await ctx.user.getPhone().catch(() => null),
      );
      if (expectedPhone && info.mobile && expectedPhone !== info.mobile) {
        throw new RegistrationError(
          `注册后的手机号 ${maskPhone(info.mobile)} 与当前微信手机号 ${maskPhone(
            expectedPhone,
          )} 不一致，已停止`,
          {
            step: 'verifyPhone',
            expected: maskPhone(expectedPhone),
            actual: maskPhone(info.mobile),
          },
        );
      }

      return {
        ok: true,
        message: registeredNow ? '注册成功' : '账号已注册',
        alreadyDone: !registeredNow,
        data: {
          uid: task.uid || null,
          phone: maskPhone(info.mobile),
          points: info.points,
          growth: info.growth,
          level: info.level,
        },
      };
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, {
          details: Object.assign({ action: 'register' }, error.details),
        });
      }
      if (error && error.name === 'NotRegisteredError') {
        throw ctx.manualRequired('美的会员注册失败：' + (error.message || ''), {
          details: { action: 'register', step: 'loginMode2' },
        });
      }
      throw error;
    }
  },
};
