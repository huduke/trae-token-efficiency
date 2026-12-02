# Trae Token Efficiency

在 Trae CN 中查看本地 Token 用量、加权效能、AI Agent 交互次数及 Git 提交归因。点击状态栏的「效能」可打开明细，按当天、近 7 日、近 30 日、当月或自定义日期查询。

## 安装

从 [GitHub Releases](https://github.com/huduke/trae-token-efficiency/releases/latest) 下载 VSIX。在 Trae 扩展面板的「…」菜单选择「从 VSIX 安装」，选中下载的文件并重载窗口。扩展 ID 为 `huduke.trae-token-efficiency`。宿主需支持 VS Code 1.107 的扩展 API 和 Node 的 `node:sqlite`。

## 读取数据

- **Git 统计**。在信任的工作区打开 Git 仓库。扩展按个人 Git 邮箱、提交时间和哈希汇总本机留存的记录。面板显示范围内的 AI 新增、总新增和提交次数，并列出人工与未归因行。未提交改动另列当前快照。
- **Token 统计**。默认尝试 macOS Trae CN 的标准数据位置，也可以在用户设置 `tokenEfficiency.databasePath` 中指定自己的兼容 SQLite 快照。加密数据源需通过命令「Token 效能: 设置本机数据库密钥」输入你有权使用的密钥。密钥保存在编辑器的 SecretStorage，清空输入可删除。数据库须采用扩展支持的 Trae 表结构及页格式；不同客户端版本的可读性可能不同。Git 范围统计可独立使用。
- **指标口径**。加权效能为「输入 Token × 输入权重 + 输出 Token」除以 AI 生成行数，默认权重 0.05。生成行数按可重建的文件操作统计。历史数据缺失时，页面标出已确认小计和缺项。个人用量可设置周期起始日与模型额度，比较基准和自定义Agent排除名单可自行配置。
- **提交校验**。在「Git AI Lines」面板可为选定仓库启用校验，并配置已暂存新增行所需的 AI 占比。启用后会写入该仓库的 Git 钩子。页面的「排查暂存未确认行」可单独使用。

## 本地存储

统计在本机完成。扩展在临时目录处理数据库快照，在扩展存储区保存提交计数、身份摘要和日志来源索引。结果只覆盖本机可读取的历史和当前工作区仓库。

## 开发

使用提供 `node:sqlite` 的 Node.js 版本运行 `npm test`。运行 `python3 scripts/package.py` 可从已纳入 Git 的源码构建 VSIX，产物写入 `dist/`。

集成的 Git AI Lines 组件沿用上游 MIT 许可。[第三方说明](src/trae-ai-lines/NOTICE.md)
