const { withSession, request } = require('./common');

async function signDetail(ctx, session) {
  const detail = await request(
    ctx,
    session,
    'GET',
    'ms-sanfu-wechat-common/customer/onSignDetail',
    { query: { sid: session.sid } },
  );
  return detail.data || {};
}

module.exports = {
  async run(ctx) {
    return withSession(ctx, async (session) => {
      let result;
      const before = await signDetail(ctx, session);
      const beforeKeep = Number(before.onKeepSignDay || 0);

      if (Number(before.signIn) === 3) {
        result = {
          ok: true,
          alreadyDone: true,
          message: `今天已签到${beforeKeep ? `，已连签 ${beforeKeep} 天` : ''}`,
          data: { signIn: before.signIn, keepSignDay: beforeKeep },
        };
      } else {
        try {
          const sign = await request(
            ctx,
            session,
            'POST',
            'ms-sanfu-wechat-common/customer/onSign',
            { json: { sid: session.sid, signWay: 0 } },
          );
          if (sign.data === 'completeMsg') {
            throw ctx.manualRequired('签到前需要先完善会员信息');
          }
          const data = sign.data || {};
          const earned =
            Number(data.giftMoneyAdd || 0) + Number(data.giftMoneyKeep || 0);
          const after = await signDetail(ctx, session).catch(() => ({}));
          result = {
            ok: true,
            alreadyDone: false,
            message: earned > 0 ? `签到成功，获得 ${earned} 福币` : '签到成功',
            data: {
              signIn: after.signIn,
              keepSignDay: Number(after.onKeepSignDay || data.onKeepSignDay || 0),
              giftMoneyAdd: data.giftMoneyAdd,
              giftMoneyKeep: data.giftMoneyKeep,
              couponCount: data.couponCnt,
            },
            metrics: earned > 0 ? { earned } : undefined,
          };
        } catch (error) {
          if (
            String(error?.code) === '10001' ||
            /已经签到|已签到|签到过了/.test(String(error?.message || ''))
          ) {
            const after = await signDetail(ctx, session).catch(() => ({}));
            result = {
              ok: true,
              alreadyDone: true,
              message: `今天已签到${
                after.onKeepSignDay ? `，已连签 ${after.onKeepSignDay} 天` : ''
              }`,
              data: {
                signIn: after.signIn,
                keepSignDay: Number(after.onKeepSignDay || 0),
              },
            };
          } else {
            throw error;
          }
        }
      }

      try {
        await ctx.activities.upsert({
          externalId: 'sanf.daily_sign',
          name: '每日签到',
          type: 'daily',
          points: result.metrics?.earned ?? null,
          status: result.alreadyDone ? 'completed' : 'completed',
          progressCurrent: 1,
          progressTarget: 1,
          action: 'sign_in',
          raw: {
            signIn: result.data?.signIn ?? null,
            keepSignDay: result.data?.keepSignDay ?? null,
            alreadyDone: Boolean(result.alreadyDone),
          },
        });
      } catch (error) {
        ctx.log.warn('签到活动状态写入失败', {
          message: error instanceof Error ? error.message : String(error),
        });
      }

      return result;
    });
  },
};
