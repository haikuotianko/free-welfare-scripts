# 青龙脚本迁移指南（平台脚本）

目标：把 `N:\myProject\qinglong-script\mini-program\*.js` 迁移成平台应用脚本。

## 硬性约定

- 输出到 `data/apps/<appKey>/scripts/sign-in.js`，必要时再拆 `points.js` / `login.js`。
- 必须导出 `{ async run(ctx) { ... } }`。
- 一个 Run 只处理当前 `ctx.account`，不要循环 `yybLoadAccounts()`。
- 不要使用 `fs`、`https`、`process.env`、`require('../lib/yyb-client')`。
- YYB 取码：`adapter.getCode({ appId: MINI_APP_ID })`，等价于 `ctx.yyb.getCode()`。
- HTTP：优先用 `adapter.request()` / `adapter.requestJson()`；它内部走 `ctx.http` 白名单。
- 缓存：`await adapter.cacheGet('auth', {})` / `await adapter.cacheSet('auth', cache, 7 * 86400)`。
- 日志：`ctx.log.info/warn/error`；不要输出 token、code、手机号。
- 积分：查到余额时调用 `ctx.points.sync({ balance, estimated: false, rulesText })`。
- 签到结果：返回 `{ ok, message, alreadyDone?, metrics?, data? }`。
- 业务失败返回 `ok: false`；登录失效/需要人工处理可 `throw ctx.authExpired(...)` / `ctx.manualRequired(...)`。
- 保留原脚本的接口路径、请求头、加密/签名、错误判断，不要自行改业务协议。

## 推荐结构

```js
'use strict';

const { createLegacyAdapter } = require('@free-welfare/sdk');

const MINI_APP_ID = 'wx...';
const BASE_URL = 'https://api.example.com';

function interpretSignResult(data) { /* 从原脚本保留 */ }

class Task {
  constructor(adapter) {
    this.a = adapter;
    this.token = '';
  }

  async login() {
    const code = await this.a.getCode({ appId: MINI_APP_ID });
    const data = await this.a.requestJson({
      method: 'POST',
      baseURL: BASE_URL,
      path: '/login',
      body: { code },
      headers: { 'User-Agent': '...' },
    });
    this.token = String(data.token || '');
    if (!this.token) throw new Error('登录未返回 token');
  }

  async run() {
    await this.login();
    const points = await this.queryPoints();
    const sign = await this.sign();
    return { ...sign, points };
  }
}

module.exports = {
  async run(ctx) {
    const adapter = createLegacyAdapter(ctx);
    const task = new Task(adapter);
    const result = await task.run();

    if (typeof result.points === 'number') {
      await ctx.points.sync({
        balance: result.points,
        estimated: false,
        rulesText: '签到得积分，具体以应用页面为准',
      });
    }

    return {
      ok: result.ok,
      message: result.message,
      alreadyDone: result.alreadyDone,
      metrics: typeof result.points === 'number' ? { pointsAfter: result.points } : undefined,
    };
  },
};
```

## 检查

```bash
node --check data/apps/<appKey>/scripts/sign-in.js
```

不要修改 `apps/`、`packages/` 或其他应用的脚本；只写自己负责的 `data/apps/<appKey>/scripts/`。
