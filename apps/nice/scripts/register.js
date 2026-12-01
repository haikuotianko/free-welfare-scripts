'use strict';

/**
 * 纳爱斯品质生活注册。
 *
 * 已注册账号直接返回；未注册时使用 YYB 手机号授权调用 /v2/user_login，
 * 默认昵称「微信用户」、性别 0（未知），不传生日。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { NiceTask, RegistrationError, SessionExpiredError } = require('./sign-in');

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new NiceTask(adapter);

    try {
      const cached = await task.loadCache();
      if (cached) {
        try {
          const user = await task.getUser();
          return {
            ok: true,
            message: '账号已注册，无需重复注册',
            data: {
              memberId: task.memberId || user.member_id || user.memberId || null,
              phone: task.phone || user.phone || user.mobile || null,
            },
          };
        } catch (error) {
          if (!(error instanceof SessionExpiredError)) throw error;
          ctx.log.info('缓存 token 失效，重新注册检查');
          await task.clearCache();
        }
      }

      await task.login();
      const user = await task.getUser();
      return {
        ok: true,
        message: task.registeredNow ? '注册成功' : '账号已注册，无需重复注册',
        data: {
          memberId: task.memberId || user.member_id || user.memberId || null,
          phone: task.phone || user.phone || user.mobile || null,
        },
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
