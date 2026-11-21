# Free Welfare Scripts

Free Welfare 的官方应用脚本源，供自托管版「应用商店」订阅。

主项目：<https://github.com/haikuotianko/free-welfare>  
官网：<https://haikuotianko.github.io/free-welfare/>

## 订阅地址

在 Free Welfare 的「应用商店 → 添加源」中填写：

```text
https://raw.githubusercontent.com/haikuotianko/free-welfare-scripts/main/index.json
```

## 仓库结构

```text
apps/
  <app-key>/
    app.json          # 应用名称、AppID、根 URL、脚本清单
    scripts/
      *.js            # 平台 SDK / 青龙脚本
index.json            # 构建产物，平台读取的索引
bundles/
  <app-key>.json      # 构建产物，脚本包
```

`index.json` 里的 `bundle_url` 使用相对路径 `bundles/<app-key>.json`，平台会基于订阅地址自动解析。

## 新增或修改脚本

1. 在 `apps/<app-key>/` 下修改 `app.json` 和 `scripts/`。
2. 运行构建：

```bash
npm run build
```

3. 提交 `apps/`、`index.json` 和 `bundles/`。

也可以只提交 `apps/`，让 CI 运行构建；当前仓库直接提交构建产物，方便用户立即订阅。

## 安全

- 不要提交真实账号的 token、cookie、手机号、OpenID 或抓包文件。
- 应用级常量（AppID、公开接口路径、签名常量）可以保留；个人凭据请放到 Free Welfare 的账号环境变量里。
- 脚本仅用于操作本人已授权的账号；请遵守各平台规则和当地法律。

## License

MIT
