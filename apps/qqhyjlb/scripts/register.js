'use strict';

/**
 * 洽洽会员俱乐部注册。
 *
 * 已注册账号直接返回；未注册时：
 *   - POST /upms/wechat_user/updateBase（YYB 手机号授权 code）
 *   - POST /vip/member/register（channel / uid / tenantId）
 */

const {
  createQqTask,
  UnregisteredError,
  RegistrationError,
  SessionExpiredError,
} = require('./common');

module.exports = {
  async run(ctx) {
    const task = createQqTask(ctx);

    try {
      try {
        const ext = await task.checkRegistered();
        if (ext) {
          return {
            ok: true,
            message: '账号已注册，无需重复注册',
            data: {
              vipLevel: ext.vipLevel || null,
              phone: ext.phone || ext.mobile || null,
            },
          };
        }
      } catch (error) {
        if (!(error instanceof UnregisteredError)) throw error;
        ctx.log.info('账号未注册，开始手机号授权注册');
      }

      await task.register();
      const ext = await task.checkRegistered();
      return {
        ok: true,
        message: '注册成功',
        data: {
          vipLevel: ext && ext.vipLevel ? ext.vipLevel : null,
          phone: (ext && (ext.phone || ext.mobile)) || null,
        },
      };
    } catch (error) {
      ctx.log.error('注册失败：' + (error && error.message ? error.message : String(error)), {
        stack: error && error.stack,
      });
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
