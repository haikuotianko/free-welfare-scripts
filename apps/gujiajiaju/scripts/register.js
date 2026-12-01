'use strict';

/**
 * 顾家家居会员注册。
 *
 * 已注册账号直接返回；未注册时使用 YYB 手机号授权调用
 * /api/user/authorize/register 完成注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  GujiaTask,
  STATUS_LOGGED_IN,
  RegisterRequiredError,
  isSessionError,
} = require('./sign-in');

function profileOf(user) {
  return {
    memberId: user && (user.id || user.memberId || user.member_id) || null,
    phone: (user && (user.phone || user.mobile)) || null,
    nickName: (user && (user.nickName || user.nickname || user.name)) || null,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new GujiaTask(adapter);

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
          if (!isSessionError(error)) throw error;
          ctx.log.info('缓存 token 失效，重新检查注册状态');
          await task.clearCache();
        }
      }

      const info = await task.identify();
      if (Number(info.status) === STATUS_LOGGED_IN) {
        await task.authorizeLogin();
        const user = await task.getUserInfo();
        await task.saveCache();
        return {
          ok: true,
          message: '账号已注册，无需重复注册',
          data: profileOf(user),
        };
      }

      // 非 4 的状态也先尝试授权登录，已经注册的账号可以直接进入。
      try {
        await task.authorizeLogin();
        const user = await task.getUserInfo();
        await task.saveCache();
        return {
          ok: true,
          message: '账号已注册，无需重复注册',
          data: profileOf(user),
        };
      } catch (error) {
        ctx.log.info(
          '授权登录未通过（' +
            (error && error.message ? error.message : String(error)) +
            '），重新 identify 后开始手机号注册',
        );
      }

      const fresh = await task.identify();
      ctx.log.info('重新 identify 完成，status=' + fresh.status);
      await task.register();
      const user = await task.getUserInfo();
      await task.saveCache();
      return {
        ok: true,
        message: '注册成功',
        data: profileOf(user),
      };
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      ctx.log.error('注册失败：' + message, {
        name: error && error.name,
        code: error && error.code,
        status: error && error.status,
        details: error && error.details,
      });
      if (error instanceof RegisterRequiredError) {
        throw ctx.manualRequired(error.message, {
          details: error.details || { action: 'register' },
        });
      }
      throw ctx.manualRequired('注册失败：' + message, {
        details: { action: 'register' },
      });
    }
  },
};
