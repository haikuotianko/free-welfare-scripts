'use strict';

/**
 * 战马会员注册/资料完善。
 *
 * 战马首次登录后需要调用 custom/saveuserinfo 补齐资料：
 *   - tel：已绑定手机号（由登录账号提供）
 *   - sex：1=男，2=女
 *   - birthday：日期字符串
 *   - nickname / uname / avatar：有会员信息就带上
 *
 * 这里默认生日 2000-01-01、性别男（1），只传必填资料。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  ZhanmaClient,
  RegistrationRequiredError,
  SessionExpiredError,
} = require('./common');

const DEFAULT_BIRTHDAY = '2000-01-01';
const DEFAULT_SEX = '1';

function hasProfile(user, tel) {
  return Boolean(user && user.birthday && tel);
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const client = new ZhanmaClient(adapter);

    try {
      const cached = await client.loadSafe();
      if (cached) {
        try {
          const user = await client.getUserCenter();
          const tel = await client.getTel();
          if (hasProfile(user, tel)) {
            return {
              ok: true,
              message: '账号已注册，无需重复注册',
              data: {
                memberId: (user && (user.id || user.uid)) || null,
                nickName: (user && user.nickname) || null,
                birthday: user.birthday || null,
                sex: user.sex || null,
                phone: tel || null,
              },
            };
          }
        } catch (error) {
          if (!(error instanceof SessionExpiredError)) throw error;
          ctx.log.info('缓存登录态失效，重新登录');
          await client.clearSafe();
        }
      }

      await client.login();
      const user = await client.getUserCenter();
      const tel = await client.getTel();
      if (!tel) {
        throw ctx.manualRequired('注册失败：未获取到账号已绑定的手机号', {
          details: { action: 'register', step: 'getTel' },
        });
      }

      const message = await client.completeProfile(user, {
        birthday: DEFAULT_BIRTHDAY,
        sex: DEFAULT_SEX,
      });
      if (/跳过/.test(String(message || ''))) {
        throw ctx.manualRequired('注册失败：' + message, {
          details: { action: 'register', step: 'completeProfile' },
        });
      }

      return {
        ok: true,
        message: '注册/资料完善成功' + (message ? '：' + message : ''),
        data: {
          memberId: (user && (user.id || user.uid)) || null,
          nickName: (user && user.nickname) || null,
          birthday: DEFAULT_BIRTHDAY,
          sex: DEFAULT_SEX,
          phone: tel,
        },
      };
    } catch (error) {
      if (error instanceof RegistrationRequiredError) {
        throw ctx.manualRequired(error.message, {
          details: { action: 'register', ...(error.details || {}) },
        });
      }
      if (error instanceof SessionExpiredError) {
        throw ctx.authExpired('登录态失效：' + (error.message || 'safe 已过期'));
      }
      throw error;
    }
  },
};
