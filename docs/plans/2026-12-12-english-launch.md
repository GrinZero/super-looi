# Super-LOOI 英文首发计划

**试跑时间为 2026 年 12 月 12 日至 25 日，按台北时间安排。** 按一位开发者兼顾发布和答疑、首轮零广告预算设计。优先招募手头有闲置 Android 手机、愿意试开源工具的人。另一组是已经有 LOOI 底座的玩家。两组人的第一步不同。

> Turn a spare phone into an open-source AI desk companion. Run tasks on your phone and follow them on your Mac with Orca.

## 两周想验证什么

第一周争取让 **5 位外部用户** 在自己的手机上完成一条真实任务。第二周累计达到 **10 位**，其中 **3 位** 在首次成功至少 48 小时后又用它做了自己的事。另记录有几位能在 Mac 的 Orca 工作台找到同一条手机任务，目标 2 位。数字是试验目标，没有行业基准的含义。

第一条任务尽量与视频相同。英文用户连接模型后可以直接粘贴下面这句话。

> Run a system check inside the app’s Linux environment. Show me the Debian version and the Python version in two lines.

成功的证据是用户能在 **Tasks** 找到这条记录，看到实际命令输出和两个版本号。只报成功或卡住的步骤就够了。不收集完整终端、账号、密钥、配对码或家庭设备清单。愿意试第二次的人可以自己选一个任务，例如整理工作区里的笔记、生成一份 Markdown 摘要。

## 首发前先处理这四件事

| 顺序 | 工作 | 验收方式 |
| --- | --- | --- |
| 1 | 把免底座、下载链接、模型要求和第一条提示词放到英文 README 首屏与版本页。把源码构建折叠到体验步骤后面。 | 在手机浏览器里打开，能直接找到 Android arm64 安装包，能看懂 iOS 需要自行签名。当前 [v0.2.9 发布说明](https://github.com/GrinZero/super-looi/releases/tag/v0.2.9) 仅列出变更对比。 |
| 2 | 用公开发布包从零走一遍英文安装。横屏打开，先连一个模型，再用文字做系统检查，最后才选语音。找两位没用过项目的人各走一次。 | 记录从打开 App 到看到报告的时间、具体卡点和原始报错。手机本地运行任务和 Linux 工具，模型推理与实时语音通常需要自己的服务账号，可能产生用量费用。只试文本无需配置语音。 |
| 3 | 给暂时不想接模型的人一条支路。进入 Home，点 Enable Full-House Demo，切换虚拟灯。 | 单独记录演示成功。英文按钮已存在，但 [v0.2.9 模拟数据](https://github.com/GrinZero/super-looi/blob/v0.2.9/packages/home-devices/src/simulation-catalog.ts) 中有中文房间和设备名。[语言选择逻辑](https://github.com/GrinZero/super-looi/blob/v0.2.9/apps/nsh/i18n/index.ts) 在跟随非英语系统时默认用中文。试一次非英语系统手动切英文的流程，再决定是否主推演示。 |
| 4 | 补一条 25–35 秒连续实录。左边手机真实英文输入、终端结果，右边 Mac 出现同一条记录。 | 片中保留任务名和时间，遮住账号、项目路径与配对码。另给出 Mac 端插件获取入口和最低版本、手机插件安装与配对步骤。现有 [Mac 插件清单](https://github.com/GrinZero/super-looi/blob/v0.2.9/integrations/orca-plugin/orca-plugin.json) 要求 Orca 1.4.259 或更高。先用新环境确认两端能配对。 |

两个演示版本各有用途。21.5 秒方片负责让人停下来。83 秒横片保留狼人杀实拍和 One more thing…，负责讲完整产品。原片有后配英文对白和翻译叠字，方片用实拍和界面截图剪辑。新录的全程操作负责证明可复现性。

## 具体发布日历

优先选自己能连续答疑 60–90 分钟的时段。第一轮试台北 22:00，12 月对应纽约 09:00、伦敦 14:00。这个时间只为方便交流，按首轮反馈调整。

| 台北日期 | 去哪里 | 发什么或做什么 | 当天只追一个结果 |
| --- | --- | --- | --- |
| 12/12–13 周末 | GitHub + 两位试用者 | 完成上面的首屏和版本介绍，跑通英文文本任务，保存首发前数据。 | 两人能否不用作者指导找到报告。 |
| 12/14 周一 | X | 原生上传 21.5 秒方片，切入点用手机里的 Debian 和会眨眼的脸。只留一个 [Quick start 入口](https://github.com/GrinZero/super-looi#quick-start)。 | 有多少人真的尝试第一条任务。 |
| 12/15 周二 | YouTube 常规横片 | 发布 83 秒版，简介首行放相同入口，章节写 0:00 狼人杀、0:39 转场、0:49 家居和办公、0:59 Debian、1:09 Mac 工作台。 | 记录 0:39 和 1:09 的留存，判断有多少人看到了办公能力。 |
| 12/16 周三 | r/LOOI | 检查当日版规。如果允许，明确独立开发者身份，讲一次真实的转身认座和发牌测试。问具体机型与识别体验，附安装方式。 | 收到至少两份机型和操作步骤明确的反馈。 |
| 12/17–18 | 试用者回复 + X | 解决最常见的卡点，拍上面的英文连续实录。先展示手机命令和同一条 Mac 任务，再讲 Orca。 | 有人可以照着配对并找到任务。 |
| 12/19–20 | 首周复盘 | 把最常被问的三个问题写回首屏或版本页。邀请已试用的人说说第二次用它做了什么。 | 统计首次任务成功人数和重复使用人数。 |
| 12/21–22 | 一次针对性分享 | 若有真实 Home Assistant 环境，发一次从连接到灯状态回读的复现帖。只有米家画面就留在 X 讲米家或日历。给试用者看针对反馈做出的修改。 | 至少收到一种新使用场景。 |
| 12/23–25 | 原帖回复、文档与复盘 | 汇总测试机型、成功与失败步骤。按用户自己的任务确定下一条视频。 | 判断是否扩大分发。 |
| 2027/01/05 起 | 条件满足时再做 Show HN | 新用户能独立试用，且能给出源码、直接下载和真实演示时再发。由作者亲自撰写技术取舍和讨论回复。 | 观察新用户能否复现，记录具体技术问题。 |

## 从社区里找第一批合适的人

- [My LOOI 的项目沿革](https://github.com/razor79/my-looi#origins-and-evolution) 写明其源于早期 Super-LOOI。其 [r/LOOI 发布讨论](https://www.reddit.com/r/LOOI/comments/1vz2l8n/) 有人问 iPhone、智能家居与语音处理邮件。可从“手机还能做什么”切入，说明 iOS 侧载门槛。不去别人的发布帖抢流量，不暗示对方背书。
- [Reddit 反垃圾规则](https://support.reddithelp.com/hc/en-us/articles/360043504051-Spam) 反对批量重复投放。每个社区单独准备实测与问题。发帖前复核 [r/LOOI 版规](https://www.reddit.com/r/LOOI/about/rules/)，若不允许则改在自己账号分享。
- [Home Assistant 项目区](https://community.home-assistant.io/c/projects/9/) 需要与 Home Assistant 直接相关的操作细节。按[社区指引](https://community.home-assistant.io/guidelines)说明环境、实体与步骤，主动披露 AI 辅助部分。
- [Show HN 要求](https://news.ycombinator.com/showhn.html)强调可试用和作者现场交流。[HN 通用规则](https://news.ycombinator.com/newsguidelines.html)要求自己写帖与评论，不贴生成文案、自动发帖或拉票。

## 怎么决定下一步

记录每次发布的时间、平台、素材、原帖链接、24 小时和 72 小时的链接点击。按版本分别记 APK 和 IPA 的累计下载及增量。GitHub 的[仓库流量](https://docs.github.com/en/repositories/viewing-activity-and-data-for-your-repository/viewing-traffic-to-a-repository)按滚动 14 天统计，来源、访客、安装包请求与真实试用分别看。只有对方主动说明从哪儿来，才将试用记到某个渠道。

- 有播放却没有点击时，先把免底座和试用动作挪进第一句话。下次用真实任务结果做首帧。
- 有下载却少有人完成时，先区分没反馈、安装失败、模型接入失败、任务执行失败。同一步出现两份独立失败，优先修这一步，再扩大宣传。
- 有人玩过却没有回访时，收集他们愿意重复的任务。下条片只演一个高频场景，例如手机生成项目摘要，Mac 查看结果。
- 首周达到 5 位完成、两周达到 10 位完成且 3 位回访，再把表现最好的场景扩到下一个社区。首轮不需要投放、另建 Discord 或同时冲榜。
