'use strict';

/**
 * 海天美味馆注册/登录。
 *
 * 海天的注册就是首次手机号授权登录：
 * POST /wechat/mini/phoneNew/login?edata=&iv=&code=&uuid=&article_ids=
 * 已登录账号直接返回，未登录时用 YYB 手机号授权完成注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  HaitianTask,
  PhoneAuthRequiredError,
  LoginRejectedError,
  SessionExpiredError,
} = require('./sign-in');

function profileOf(user) {
  return {
    memberId: (user && (user.member_id || user.memberId)) || null,
    phone: (user && (user.mobile || user.phone)) || null,
    nickName: (user && (user.nick_name || user.nickName || user.nickname)) || null,
    points: user && user.consum_point !== undefined ? Number(user.consum_point) : null,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new HaitianTask(adapter);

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
          ctx.log.info('缓存 token 失效，重新手机号授权');
          await task.clearCache();
        }
      }

      await task.login();
      const user = await task.getUserInfo();
      return {
        ok: true,
        message: '注册/登录成功',
        data: profileOf(user),
      };
    } catch (error) {
      if (error instanceof PhoneAuthRequiredError) {
        throw ctx.manualRequired('获取手机号授权失败：' + error.message, {
          details: { action: 'register', step: 'phoneAuth', ...error.details },
        });
      }
      if (error instanceof LoginRejectedError) {
        throw ctx.manualRequired('手机号登录被拒绝：' + error.message, {
          details: { action: 'register', step: 'phoneNewLogin', ...error.details },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      throw error;
    }
  },
};
