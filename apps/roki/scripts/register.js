'use strict';

/**
 * 老板电器 ROKI 注册。
 *
 * 已绑定手机号直接返回；未绑定手机号时用 YYB 手机号授权 code 调用
 * PUT /user/setting/wx-bind-phone 完成会员注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { RokiTask, RegistrationError, SessionExpiredError } = require('./sign-in');

function profileOf(profile) {
  return {
    memberId: (profile && profile.id) || null,
    phone: (profile && profile.mobile) || null,
    nickName: (profile && (profile.nickName || profile.nickname || profile.name)) || null,
    points:
      profile && profile.points !== undefined
        ? Number(profile.points)
        : profile && profile.memberPoints !== undefined
          ? Number(profile.memberPoints)
          : null,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new RokiTask(adapter, 'register');

    try {
      const cached = await task.loadCache();
      if (cached) {
        ctx.log.info('使用缓存 token');
        if (!(await task.checkToken())) {
          ctx.log.info('缓存 token 失效，重新登录');
          await task.clearCache();
        }
      }
      if (!task.token) await task.login();

      let profile = await task.fetchProfile(false);
      let registeredNow = false;
      if (!profile.mobile) {
        ctx.log.info('账号未绑定手机号，开始手机号授权注册');
        await task.register();
        profile = await task.fetchProfile(false);
        registeredNow = true;
      }

      return {
        ok: true,
        message: registeredNow ? '注册成功' : '账号已注册，无需重复注册',
        data: profileOf(profile),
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
