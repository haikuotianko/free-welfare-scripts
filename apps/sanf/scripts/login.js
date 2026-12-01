const { login } = require('./common');

module.exports = {
  async run(ctx) {
    const session = await login(ctx);
    return {
      ok: true,
      message: '三福登录成功',
      data: {
        hasSid: Boolean(session.sid),
        hasCusId: Boolean(session.curCusId),
        expiresAt: session.expiresAt,
      },
    };
  },
};
