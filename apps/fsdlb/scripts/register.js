'use strict';

/**
 * 逢三得利吧注册。
 *
 * 已注册账号直接返回；未注册时用 YYB 手机号授权调用
 * POST /user/login/register-by-phone 完成会员注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  FsdlbTask,
  RegisterRequiredError,
  SessionExpiredError,
} = require('./sign-in');

function isUserMissing(error) {
  return (
    String((error && error.code) || '') === 'U701' ||
    /用户不存在|未找到用户/.test(String((error && error.message) || ''))
  );
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new FsdlbTask(adapter);

    try {
      let registeredNow = false;
      let needRegister = false;
      let loggedIn = false;

      const cached = await task.loadCache();
      if (cached) {
        ctx.log.info('使用缓存 token');
        try {
          if (await task.checkToken()) {
            loggedIn = true;
          } else {
            ctx.log.info('缓存 token 失效，重新登录');
            await task.clearCache();
          }
        } catch (error) {
          if (!(error instanceof RegisterRequiredError)) throw error;
          // token 有效但账号还没注册，直接走手机号授权。
          loggedIn = true;
        }
      }

      if (!loggedIn) {
        try {
          await task.login();
        } catch (error) {
          if (!isUserMissing(error)) throw error;
          ctx.log.info('登录返回用户不存在，直接尝试手机号授权注册');
          needRegister = true;
        }
      }

      if (!needRegister) {
        try {
          await task.checkToken();
        } catch (error) {
          if (!(error instanceof RegisterRequiredError)) throw error;
          needRegister = true;
        }
      }

      if (needRegister) {
        ctx.log.info('账号未注册，开始手机号授权注册');
        await task.register();
        await task.checkToken();
        registeredNow = true;
      }

      const points = await task.queryPoints();
      return {
        ok: true,
        message: registeredNow ? '注册成功' : '账号已注册，无需重复注册',
        data: {
          phone: (task.userInfo && (task.userInfo.mobile || task.userInfo.phone)) || null,
          nickName: (task.userInfo && task.userInfo.nickname) || null,
          points: points.balance,
        },
      };
    } catch (error) {
      if (error instanceof RegisterRequiredError) {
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
