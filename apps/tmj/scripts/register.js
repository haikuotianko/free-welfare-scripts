'use strict';

/**
 * 谭木匠会员俱乐部注册。
 *
 * 已入会直接返回；未入会时用 YYB 手机号授权调用 /wxAppBindPhone 入会，
 * 再查询积分体系确认入会完成。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  TmjTask,
  RegistrationError,
  SessionExpiredError,
} = require('./sign-in');

function isUnauthorized(error) {
  return /授权失败/.test(String((error && error.message) || ''));
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new TmjTask(adapter, 'register');

    try {
      // 注册是一次性动作，直接重新登录拿最新 token，避免缓存干扰。
      await task.login();
      await task.ensureShop();

      let systems = [];
      try {
        systems = await task.ensureIntegralAccount(true);
      } catch (error) {
        if (!(error instanceof SessionExpiredError) || !isUnauthorized(error)) throw error;
        ctx.log.info('会员查询返回授权失败，按未入会处理');
      }

      let registeredNow = false;
      if (!systems.length) {
        ctx.log.info('账号未入会，开始手机号授权入会');
        await task.register();
        systems = task.systems;
        if (!systems.length) {
          throw new RegistrationError('手机号入会后仍未查询到积分体系', {
            action: 'register',
            step: 'verify',
          });
        }
        registeredNow = true;
      }

      let points = null;
      try {
        points = await task.queryPoints();
      } catch (error) {
        ctx.log.warn('查询积分失败：' + (error.message || error));
      }

      return {
        ok: true,
        message: registeredNow ? '注册成功' : '账号已注册，无需重复注册',
        data: {
          phone: null,
          points: typeof points === 'number' ? points : null,
          integralAccount: task.integralAccount || null,
          integralAlias: task.integralAlias || null,
          shopName: task.shopName || null,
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
