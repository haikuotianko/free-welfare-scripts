'use strict';

/**
 * 加多宝Club 注册。
 *
 * 已注册会员直接返回；未注册时用 YYB 手机号授权 code 换 check_id，
 * 再调用 informationvbyfiled 注册会员。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  JdbClubTask,
  RegistrationError,
  SessionExpiredError,
} = require('./sign-in');

const EP_USER_INFO = '/geement.usercenter/api/v1/user/information';

function profileOf(info) {
  const user = (info && info.data) || {};
  const member = user.extra_memberinfo || {};
  return {
    memberId: (member.memberdto && member.memberdto.m_id) || null,
    phone: (user.phone || user.mobile || member.phone) || null,
    nickName: (user.nickname || user.nick_name) || null,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new JdbClubTask(adapter);

    try {
      await task.ensureLogin();

      let isMember = false;
      try {
        isMember = await task.ensureMember();
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        ctx.log.info('登录态失效，重新登录后重试');
        await task.clearCache();
        await task.login();
        isMember = await task.ensureMember();
      }

      if (!isMember) {
        throw new RegistrationError('该微信号还未在加多宝Club 注册会员', {
          action: 'register',
          step: 'register',
        });
      }

      const info = await task.request('GET', EP_USER_INFO);
      return {
        ok: true,
        message: task.registeredNow ? '注册成功' : '账号已注册，无需重复注册',
        data: profileOf(info),
      };
    } catch (error) {
      if (error instanceof RegistrationError) {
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
