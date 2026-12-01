const { withSession } = require('./common');
const { syncCatalog } = require('./catalog');

module.exports = {
  async run(ctx) {
    return withSession(ctx, async (session) => {
      const result = await syncCatalog(ctx, session, 'grab');
      ctx.log.info('三福抢购商品同步完成', { count: result.count });
      return {
        ok: true,
        message: `同步 ${result.count} 个抢购商品`,
        data: result,
      };
    });
  },
};
