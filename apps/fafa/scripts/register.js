'use strict';

/**
 * 发发藏宝洞注册。
 *
 * 已有 /user/registerOrBindUser 注册实现：
 *   - appLogin 用 code 换 token；未返回 userId 视为未注册
 *   - PUT /user/registerOrBindUser 提交 YYB 手机号授权 encryptedData/iv
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const { FafaTask, SessionExpiredError } = require('./sign-in');

function profileOf(task) {
  return {
    memberId: task.userInfo.userId || null,
    phone: task.userInfo.userMobile || null,
    nickName: task.userInfo.nickName || null,
  };
}

async function fillWxProfile(ctx, task) {
  try {
    const response = await ctx.yyb.operateWxData({
      app_id: 'wxd15ddc3916302f35',
      payload: {
        api_name: 'webapi_getuserinfo',
        data: {},
        env: 1,
        with_credentials: true,
      },
    });
    const result =
      response && typeof response === 'object'
        ? response.data?.result ?? response.result ?? response.data ?? null
        : null;
    let profile = result && result.data ? result.data : {};
    if (typeof profile === 'string') {
      try {
        profile = JSON.parse(profile);
      } catch (error) {
        profile = {};
      }
    }
    if (profile && typeof profile === 'object') {
      task.userInfo.avatarUrl = profile.avatarUrl || task.userInfo.avatarUrl || '';
      task.userInfo.nickName = profile.nickName || profile.nickname || task.userInfo.nickName || '';
    }
  } catch (error) {
    ctx.log.warn('获取 YYB 微信资料失败：' + (error.message || error));
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new FafaTask(adapter);

    try {
      await task.login();
      if (task.userInfo.userId) {
        return {
          ok: true,
          message: '账号已注册，无需重复注册',
          data: profileOf(task),
        };
      }

      ctx.log.info('账号未注册，开始手机号授权注册');
      await fillWxProfile(ctx, task);
      await task.register();
      const user = await task.getUserInfo();
      return {
        ok: true,
        message: '注册成功',
        data: {
          memberId: user.userId || task.userInfo.userId || null,
          phone: user.userMobile || task.userInfo.userMobile || null,
          nickName: user.nickName || task.userInfo.nickName || null,
        },
      };
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'token 已过期'));
      }
      if (/注册|手机号授权|encryptedData|iv|userId/.test(String(error.message || error))) {
        throw ctx.manualRequired('发发藏宝洞注册失败：' + (error.message || error), {
          details: { action: 'register' },
        });
      }
      throw error;
    }
  },
};
