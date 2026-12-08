# 文档写作范围

本仓的 Markdown 分两类：自有文档按本项目的写作规范，第三方原文原样保留。

## 自有的按规范写

README、桌面版说明、工具说明这类自有文档，都要让第一次读的人看懂：先给结论，再给该做什么。

怎么验：跑下面这条，期望 6/6 通过。

```bash
node ~/.config/magpie/library/skills/plain-chinese/verify.js <文件> --doc-terms
```

## 第三方原文一个字不改

`bin/session-doctor/vendor/` 下是第三方许可与声明，改了会让许可失真。

- `bin/session-doctor/vendor/NOTICE.md` 里有 `MIT`、`CDN`、`ESM`、`JSX` 这些缩写，那是原文的一部分。
- 原文里的措辞即使不像我们的白话，也不重写。
- 需要解释时，在本文件里说明，不改原文。

## 边界

这里只声明范围，不代替人工阅读；范围变了要同步改这一节。
