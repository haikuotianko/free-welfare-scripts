'use strict';

/**
 * 战马能量星球每日签到与日常任务。
 *
 * 迁移自青龙脚本 zhanma.js：
 *   - safe 优先读缓存，失效后用 /wxlogin 重新登录
 *   - custom/getusercenter 查用户与能量（nowscore）
 *   - custom/checkin 签到；custom/gzhkl 公众号口令；custom/getuserinfo + saveuserinfo 完善资料
 *   - custom/share、joinxcx、starthorse、strokehorse、checkslgift、horseeat 日常任务
 *   - 成功码 status=1；status=necessaryloginerror 视为登录失效
 *
 * 未迁移：好友点赞 / 偷饲料 / 送饲料 / 固定答案答题。这些依赖多账号互助或
 * 硬编码题目答案，和单账号每日签到主链路无关。
 */

const { createLegacyAdapter } = require('@free-welfare/sdk');
const {
  ZhanmaClient,
  SessionExpiredError,
  RegistrationRequiredError,
  numeric,
} = require('./common');

function displayName(user) {
  const nickname = user && user.nickname ? String(user.nickname) : '';
  return nickname && nickname !== 'null' ? nickname : '';
}

async function bestEffort(ctx, label, fn) {
  try {
    const message = await fn();
    ctx.log.info(label + (message ? '：' + message : ' 完成'));
    return true;
  } catch (error) {
    if (error instanceof SessionExpiredError) throw error;
    ctx.log.warn(label + '失败：' + (error.message || error));
    return false;
  }
}

async function runFlow(client, ctx) {
  const user = await client.getUserCenter();
  const pointsBefore = numeric(user.nowscore);
  ctx.log.info(
    '用户：' +
      (displayName(user) || '-') +
      '，当前能量：' +
      (pointsBefore === null ? '未知' : pointsBefore),
  );

  if (Number(user.isgzhkl) === 0) {
    await bestEffort(ctx, '公众号口令任务', async () => {
      const result = await client.gzhkl();
      return result.message;
    });
  }

  if (Number(user.isinfo) === 0) {
    await bestEffort(ctx, '完善个人资料', () => client.completeProfile(user));
  }

  const sign = await client.checkin();
  ctx.log.info(sign.message);

  await bestEffort(ctx, '分享任务', () => client.share());
  await bestEffort(ctx, '加入排行榜', () => client.joinRank());
  await bestEffort(ctx, '领取小马儿', () => client.startHorse());
  await bestEffort(ctx, '摸一摸', () => client.strokeHorse());
  await bestEffort(ctx, '马儿分享任务', () => client.checkShareGift());
  await bestEffort(ctx, '喂马', () => client.feedHorse());

  let latest = user;
  try {
    latest = await client.getUserCenter();
  } catch (error) {
    if (error instanceof SessionExpiredError) throw error;
    ctx.log.warn('任务后查询能量失败，使用签到前数据：' + (error.message || error));
  }

  return {
    ok: sign.ok,
    alreadyDone: sign.alreadyDone,
    message: sign.message,
    pointsBefore,
    pointsAfter: numeric(latest.nowscore),
    nickname: displayName(latest) || displayName(user),
  };
}

async function execute(client, ctx) {
  await client.ensureSafe();
  return runFlow(client, ctx);
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const client = new ZhanmaClient(adapter);

    let result;
    try {
      result = await execute(client, ctx);
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        ctx.log.info('登录态失效，重新登录后重试一次');
        await client.clearSafe();
        try {
          result = await execute(client, ctx);
        } catch (retryError) {
          if (retryError instanceof RegistrationRequiredError) {
            throw ctx.manualRequired(
              '战马能量星球登录需要先在小程序注册/绑定手机号：' + retryError.message,
              { details: { action: 'register', ...retryError.details } },
            );
          }
          if (retryError instanceof SessionExpiredError) {
            throw ctx.authExpired('登录态失效：' + (retryError.message || 'safe 已过期'));
          }
          throw retryError;
        }
      } else if (error instanceof RegistrationRequiredError) {
        throw ctx.manualRequired(
          '战马能量星球登录需要先在小程序注册/绑定手机号：' + error.message,
          { details: { action: 'register', ...error.details } },
        );
      } else {
        throw error;
      }
    }

    const points = typeof result.pointsAfter === 'number' ? result.pointsAfter : null;
    if (points !== null) {
      await ctx.points.sync({
        balance: points,
        estimated: false,
        rulesText: '战马能量星球签到与日常任务能量，具体以小程序页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics:
        points === null
          ? undefined
          : {
              pointsBefore: result.pointsBefore ?? undefined,
              pointsAfter: points,
            },
      data: {
        balance: points,
        nickname: result.nickname || undefined,
      },
    };
  },
  __test: { numeric },
};
