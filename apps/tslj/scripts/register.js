'use strict';

/**
 * 谢瑞麟注册。
 *
 * 登录接口会返回 is_register；未注册时用 YYB 手机号授权调用
 * /api/user/decryptMobile 完成注册。已注册账号直接返回。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { TsljTask, RegistrationError, SessionExpiredError } = require('./sign-in');

function profileOf(user) {
  return {
    memberId: (user && (user.member_id || user.memberId)) || null,
    phone: (user && (user.mobile || user.phone)) || null,
    points: user && user.integral !== undefined ? Number(user.integral) : null,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TsljTask(adapter);

    try {
      const cached = await task.loadCache();
      if (cached) {
        try {
          const user = await task.getUserInfo();
          return {
            ok: true,
            message: '账号已注册，无需重复注册',
            data: profileOf(user),
          };
        } catch (error) {
          if (!(error instanceof SessionExpiredError)) throw error;
          ctx.log.info('缓存登录态失效，重新注册检查');
          await task.clearCache();
        }
      }

      await task.login();
      const user = await task.getUserInfo();
      return {
        ok: true,
        message: task.registeredNow ? '注册成功' : '账号已注册，无需重复注册',
        data: profileOf(user),
      };
    } catch (error) {
      if (error instanceof RegistrationError) {
        throw ctx.manualRequired(error.message, {
          details: error.details || { action: 'register' },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }
  },
};
