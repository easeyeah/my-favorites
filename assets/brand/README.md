# 藏舟 Favark · Brand Kit

对外品牌见 D196。图形标与官网纸舟同源。管理台界面仍用 D39 靛蓝主色，不把官网宣纸/朱砂视觉搬进控制台。

## 文件清单

```
assets/brand/
├── index.html              # 品牌规范一页稿
└── svg/
    ├── mark-color.svg      # 彩色纸舟（透明底，独立使用）
    ├── mark-black.svg      # 单色黑（打印 / 灰度）
    ├── mark-white.svg      # 反白（黑底 / 深色模式）
    ├── icon-white.svg      # 白底圆角方块 app 图标（默认）
    ├── icon-indigo.svg     # 靛蓝底圆角方块 app 图标（深色场景）
    └── icon-extension-transparent.svg  # 扩展工具栏透明底图标
```

## 色板

| 角色 | 色值 |
|---|---|
| 纸舟 · 深 | `#243DA8` |
| 纸舟 · 中 | `#5677FA` |
| 纸舟 · 浅 | `#879FFF` |
| 界面主色 · 中靛蓝 | `#4F46E5` |
| 界面主色 · hover | `#4338CA` |

## 使用规则

- 安全边距：图标四周留出不少于图形高度 1/4 的空白。
- 最小使用：图标不小于 16 px。
- 禁止：拉伸变形、换主色、加渐变 / 阴影 / 描边、在杂乱背景上直接放反白版。

## 说明

- 纸舟母版与 `my-favorites-website/assets/img/mark.svg` 同源。
- `svg/` 为权威母版。管理台引用 `apps/web/public/brand/`，扩展引用 `apps/extension/public/brand/` 与 `apps/extension/public/icon/`。
- 仓库名、包名 `my-favorites` / `@mf/*` 仍是工程代号。
