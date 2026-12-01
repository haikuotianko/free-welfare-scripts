'use strict';

/**
 * 七彩虹注册。
 *
 * 先 code 登录；如果服务端没有返回 token，说明该微信还没注册，
 * 再用 YYB 手机号授权 code 调用 /.../phone/login 完成注册。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { ColorfulTask, SessionExpiredError, ApiError } = require('./sign-in');

function profileOf(task, user) {
  return {
    memberId: (user && (user.MemberId || user.memberId || user.Id || user.id)) || null,
    phone: (user && (user.Mobile || user.mobile || user.Phone || user.phone)) || null,
    nickName: (user && (user.NickName || user.Nickname || user.nickName)) || null,
    points: user && user.Point !== undefined ? Number(user.Point) : null,
  };
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new ColorfulTask(adapter);

    try {
      const cached = await task.loadCache();
      if (cached) {
        try {
          const user = await task.getUserInfo();
          return {
            ok: true,
            message: '账号已注册，无需重复注册',
            data: profileOf(task, user),
          };
        } catch (error) {
          if (!(error instanceof SessionExpiredError)) throw error;
          ctx.log.info('缓存登录态失效，重新注册检查');
          await task.clearCache();
        }
      }

      await task.loginByCode();
      if (task.token) {
        const user = await task.getUserInfo();
        return {
          ok: true,
          message: '账号已注册，无需重复注册',
          data: profileOf(task, user),
        };
      }

      await task.loginByPhone();
      const user = await task.getUserInfo();
      return {
        ok: true,
        message: '注册成功',
        data: profileOf(task, user),
      };
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      if (error && error.manual) throw error;
      throw ctx.manualRequired('注册失败：' + (error.message || String(error)), {
        details: { action: 'register' },
      });
    }
  },
};
