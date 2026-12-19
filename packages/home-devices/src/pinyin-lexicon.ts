/**
 * Zero-dependency pure TypeScript Mandarin Pinyin & fuzzy phoneme generator
 * for on-device smart-home semantic indexing and voice disambiguation.
 */

const PINYIN_GROUPS: ReadonlyArray<readonly [string, string]> = [
  // A
  ["a", "啊阿呵"],
  ["ai", "爱艾矮埃哀挨癌蔼"],
  ["an", "安按暗案岸氨"],
  ["ang", "昂"],
  ["ao", "奥傲熬澳凹袄"],
  // B
  ["ba", "把八吧巴拔霸罢爸坝芭"],
  ["bai", "白百摆败拜柏"],
  ["ban", "半板班搬办伴拌版斑瓣"],
  ["bang", "帮棒绑榜傍磅"],
  ["bao", "包保报宝煲爆抱薄饱暴剥雹"],
  ["bei", "北被备杯背倍贝悲碑卑辈"],
  ["ben", "本奔苯笨"],
  ["beng", "泵崩蹦"],
  ["bi", "比必闭笔壁避鼻币毕碧蔽"],
  ["bian", "边变便编遍辨辩鞭"],
  ["biao", "表标飙"],
  ["bie", "别憋"],
  ["bin", "宾滨"],
  ["bing", "冰并病饼屏丙柄"],
  ["bo", "波播拨博玻泊伯脖箔"],
  ["bu", "不步布部补捕哺"],
  // C
  ["ca", "擦"],
  ["cai", "才菜采彩猜财裁材"],
  ["can", "参餐残蚕惨"],
  ["cang", "藏仓苍"],
  ["cao", "操草槽糙"],
  ["ce", "测侧策册厕"],
  ["ceng", "层曾蹭"],
  ["cha", "茶查插差叉察拆"],
  ["chai", "拆柴"],
  ["chan", "产缠铲颤"],
  ["chang", "常长场厂唱肠畅敞"],
  ["chao", "超朝潮炒吵抄"],
  ["che", "车撤彻扯"],
  ["chen", "晨尘沉陈衬趁"],
  ["cheng", "成程称城乘承撑盛澄橙"],
  ["chi", "吃持池尺迟迟翅赤齿斥"],
  ["chong", "充冲重虫宠崇"],
  ["chou", "抽臭愁仇稠"],
  ["chu", "出除厨储处初触楚础"],
  ["chuan", "传穿船串喘川"],
  ["chuang", "窗床创闯"],
  ["chui", "吹垂锤炊"],
  ["chun", "春纯醇唇"],
  ["chuo", "戳"],
  ["ci", "次此词磁刺瓷辞慈"],
  ["cong", "从聪匆葱丛"],
  ["cu", "粗促醋簇"],
  ["cuan", "窜"],
  ["cui", "催脆翠粹"],
  ["cun", "存村寸"],
  ["cuo", "错搓措挫"],
  // D
  ["da", "大打达搭答"],
  ["dai", "待带代袋戴呆贷"],
  ["dan", "单但淡蛋担弹石氮诞"],
  ["dang", "档当挡党荡"],
  ["dao", "到道导倒刀岛稻盗"],
  ["de", "的得德"],
  ["deng", "灯等登凳澄瞪"],
  ["di", "低地第底帝滴递弟敌堤"],
  ["dian", "电点店垫典颠淀"],
  ["diao", "掉吊雕钓"],
  ["die", "叠跌蝶碟"],
  ["ding", "定顶订丁钉盯叮"],
  ["diu", "丢"],
  ["dong", "东冬动冻懂洞栋"],
  ["dou", "都斗豆抖逗陡"],
  ["du", "度读都毒独堵肚渡镀"],
  ["duan", "短断段端锻"],
  ["dui", "对堆队兑"],
  ["dun", "顿盾蹲炖吨"],
  ["duo", "多朵躲夺舵惰"],
  // E
  ["e", "额恶饿鹅俄厄扼"],
  ["en", "嗯恩"],
  ["er", "二耳尔儿饵"],
  // F
  ["fa", "发法阀乏罚伐"],
  ["fan", "反饭翻番繁烦范泛返贩"],
  ["fang", "房防放方仿访芳纺"],
  ["fei", "飞非费肥废肺沸菲"],
  ["fen", "分粉份奋愤氛纷芬"],
  ["feng", "风封峰丰缝蜂疯锋讽"],
  ["fo", "佛"],
  ["fou", "否"],
  ["fu", "服复副负富附福夫府辅幅浮扶腐"],
  // G
  ["ga", "咖"],
  ["gai", "改该盖概钙"],
  ["gan", "干感敢甘杆肝赶柑"],
  ["gang", "刚钢港岗缸杠纲"],
  ["gao", "高告搞稿膏糕"],
  ["ge", "个各格隔歌割哥革阁"],
  ["gei", "给"],
  ["gen", "跟根"],
  ["geng", "更耕颈梗"],
  ["gong", "工公功共供宫攻恭拱"],
  ["gou", "够购沟构狗勾钩"],
  ["gu", "固古故顾鼓骨谷股孤估"],
  ["gua", "挂刮瓜寡"],
  ["guai", "怪拐乖"],
  ["guan", "关管观馆惯冠灌罐贯"],
  ["guang", "光广逛"],
  ["gui", "归规柜贵鬼轨硅龟"],
  ["gun", "滚棍"],
  ["guo", "过果锅国裹郭"],
  // H
  ["ha", "哈"],
  ["hai", "还海害孩亥"],
  ["han", "寒含汗喊汉旱焊函"],
  ["hang", "行航杭巷"],
  ["hao", "好号毫耗豪浩郝"],
  ["he", "和合何河喝核盒荷贺赫"],
  ["hei", "黑嘿"],
  ["hen", "很狠恨痕"],
  ["heng", "恒横衡哼"],
  ["hong", "红烘轰宏洪虹鸿哄"],
  ["hou", "后候厚猴喉"],
  ["hu", "户护呼互湖壶胡虎糊弧"],
  ["hua", "花化画划滑话华哗"],
  ["huai", "坏怀淮槐"],
  ["huan", "换环缓还欢幻患唤"],
  ["huang", "黄皇晃慌荒谎煌"],
  ["hui", "回会灰挥辉毁悔汇惠慧绘"],
  ["hun", "混昏婚魂浑"],
  ["huo", "或活火货获伙祸惑"],
  // J
  ["ji", "机极级集基记急季计即挤寄既纪继技际剂寄迹积绩激肌"],
  ["jia", "家加假价架甲佳夹驾嘉嫁"],
  ["jian", "间检简减见件建健键尖肩兼监剪坚践鉴渐箭"],
  ["jiang", "将降讲强奖江疆浆姜酱"],
  ["jiao", "交叫较教角觉校脚焦浇胶娇骄搅"],
  ["jie", "接节解结界借戒介届洁姐阶截街竭"],
  ["jin", "进近今金仅紧禁尽斤筋浸津锦"],
  ["jing", "净静经精警景镜径竞境晶井惊敬"],
  ["jiong", "窘"],
  ["jiu", "就旧九久酒救究纠"],
  ["ju", "居局具聚距巨拒举句剧俱矩锯"],
  ["juan", "卷捐圈倦"],
  ["jue", "觉绝决掘缺角爵"],
  ["jun", "均菌军君俊峻"],
  // K
  ["ka", "卡咖喀"],
  ["kai", "开凯楷"],
  ["kan", "看砍刊堪勘"],
  ["kang", "康抗扛慷"],
  ["kao", "烤靠考拷"],
  ["ke", "可客科克刻颗壳课渴咳"],
  ["ken", "肯啃恳"],
  ["keng", "坑"],
  ["kong", "空控孔恐"],
  ["kou", "口扣抠"],
  ["ku", "库苦哭酷裤枯"],
  ["kua", "跨夸垮"],
  ["kuai", "快块筷会"],
  ["kuan", "宽款"],
  ["kuang", "况框矿狂旷"],
  ["kui", "亏溃愧窥"],
  ["kun", "困昆捆"],
  ["kuo", "扩阔括"],
  // L
  ["la", "拉辣蜡腊啦"],
  ["lai", "来赖莱"],
  ["lan", "蓝栏拦篮懒烂览缆"],
  ["lang", "浪朗狼廊郎"],
  ["lao", "老劳牢捞烤姥"],
  ["le", "了乐勒"],
  ["lei", "类累雷泪蕾垒"],
  ["leng", "冷愣棱"],
  ["li", "里离力立理利历例礼粒丽励厉立厘"],
  ["lia", "俩"],
  ["lian", "连联练脸链帘怜莲廉炼"],
  ["liang", "亮量两粮凉良梁辆谅晾"],
  ["liao", "料聊疗辽瞭"],
  ["lie", "列裂烈猎劣"],
  ["lin", "淋林临邻磷鳞"],
  ["ling", "零灵领另令铃凌龄玲"],
  ["liu", "流六留刘柳溜硫"],
  ["long", "龙笼隆弄拢聋"],
  ["lou", "楼漏露搂"],
  ["lu", "路录露陆炉芦卢鲁鹿禄"],
  ["lv", "滤绿律率旅履铝驴氯"],
  ["luan", "乱卵"],
  ["lue", "略掠"],
  ["lun", "轮论伦仑"],
  ["luo", "落罗络螺逻洛裸"],
  // M
  ["ma", "马吗妈麻码骂抹"],
  ["mai", "买麦卖脉迈埋"],
  ["man", "满慢漫曼蛮蔓"],
  ["mang", "忙盲茫芒"],
  ["mao", "猫毛冒貌帽贸矛茅"],
  ["me", "么"],
  ["mei", "每美没煤眉梅妹媒枚霉魅"],
  ["men", "门们闷焖"],
  ["meng", "猛梦蒙萌盟孟"],
  ["mi", "米密迷秘蜜觅咪"],
  ["mian", "面免棉眠绵勉缅"],
  ["miao", "秒妙苗描瞄庙"],
  ["mie", "灭蔑"],
  ["min", "敏民皿敏悯"],
  ["ming", "明名命鸣铭冥"],
  ["miu", "谬"],
  ["mo", "模磨末膜默摩魔摸墨抹"],
  ["mou", "某谋"],
  ["mu", "母木目幕牧暮慕墓募"],
  // N
  ["na", "那拿哪纳呐钠"],
  ["nai", "耐奶乃奈"],
  ["nan", "南难男暖楠"],
  ["nang", "囊"],
  ["nao", "闹脑恼挠"],
  ["ne", "呢"],
  ["nei", "内"],
  ["nen", "嫩"],
  ["neng", "能"],
  ["ni", "你泥拟逆尼呢"],
  ["nian", "年念粘碾燃"],
  ["niang", "娘酿"],
  ["niao", "鸟尿"],
  ["nie", "捏"],
  ["nin", "您"],
  ["ning", "凝宁拧"],
  ["niu", "牛扭纽"],
  ["nong", "浓农弄"],
  ["nu", "努怒奴"],
  ["nv", "女"],
  ["nuan", "暖"],
  ["nue", "虐"],
  ["nuo", "挪诺懦"],
  // O
  ["o", "哦"],
  ["ou", "欧偶呕藕"],
  // P
  ["pa", "爬怕拍趴"],
  ["pai", "排拍派牌"],
  ["pan", "盘判拌攀叛盼"],
  ["pang", "旁胖庞"],
  ["pao", "跑泡抛炮刨袍"],
  ["pei", "配培陪赔佩"],
  ["pen", "喷盆"],
  ["peng", "碰棚朋捧膨烹"],
  ["pi", "批皮披疲脾啤匹屁"],
  ["pian", "片偏篇骗"],
  ["piao", "漂票飘"],
  ["pie", "撇"],
  ["pin", "品频贫拼聘"],
  ["ping", "平瓶屏评凭坪苹"],
  ["po", "破坡迫泼颇婆"],
  ["pou", "剖"],
  ["pu", "普铺扑谱瀑"],
  // Q
  ["qi", "起器气期奇其七齐企启弃汽骑棋欺漆"],
  ["qia", "卡恰掐"],
  ["qian", "前千签浅欠迁牵铅谦"],
  ["qiang", "强墙枪抢腔"],
  ["qiao", "桥巧敲悄乔翘"],
  ["qie", "切且窃茄"],
  ["qin", "亲勤侵琴秦禽"],
  ["qing", "清轻晴情请青倾氢"],
  ["qiong", "穷琼"],
  ["qiu", "求球秋丘"],
  ["qu", "去区取曲趣驱趋渠屈"],
  ["quan", "全圈权泉劝犬券"],
  ["que", "缺确却雀"],
  ["qun", "群裙"],
  // R
  ["ran", "然燃染"],
  ["rang", "让嚷壤"],
  ["rao", "绕扰"],
  ["re", "热惹"],
  ["ren", "人认任忍刃韧仁"],
  ["reng", "仍扔"],
  ["ri", "日"],
  ["rong", "容融荣溶绒熔"],
  ["rou", "柔肉揉"],
  ["ru", "入如乳辱儒"],
  ["ruan", "软"],
  ["rui", "瑞锐"],
  ["run", "润"],
  ["ruo", "弱若"],
  // S
  ["sa", "洒撒萨"],
  ["sai", "赛塞"],
  ["san", "三散伞"],
  ["sang", "桑丧"],
  ["sao", "扫骚嫂"],
  ["se", "色涩瑟"],
  ["sen", "森"],
  ["seng", "僧"],
  ["sha", "杀沙纱傻刹啥"],
  ["shai", "晒筛"],
  ["shan", "山闪扇善删衫杉"],
  ["shang", "上商伤赏尚"],
  ["shao", "少烧稍哨绍"],
  ["she", "设射摄社涉舍蛇舌"],
  ["shen", "深身神审伸慎申肾甚"],
  ["sheng", "声升生省剩胜圣盛绳"],
  ["shi", "是时实示室使试事式十视适食湿饰释失势识石史师市"],
  ["shou", "手收首守受售瘦寿兽"],
  ["shu", "数书输树属舒熟术束暑鼠疏竖"],
  ["shua", "刷耍"],
  ["shuai", "衰帅甩摔"],
  ["shuan", "栓拴"],
  ["shuang", "双爽霜"],
  ["shui", "水睡谁税"],
  ["shun", "顺瞬"],
  ["shuo", "说硕"],
  ["si", "四思丝死司私斯似撕"],
  ["song", "送松宋耸诵"],
  ["sou", "搜艘嗽"],
  ["su", "速素苏诉塑宿肃"],
  ["suan", "算酸蒜"],
  ["sui", "随碎岁虽穗遂"],
  ["sun", "损孙笋"],
  ["suo", "所锁缩索"],
  // T
  ["ta", "他她它踏塔塌"],
  ["tai", "台太态抬泰"],
  ["tan", "谈碳炭弹探摊坦毯叹"],
  ["tang", "汤糖堂烫躺塘"],
  ["tao", "套逃淘讨陶"],
  ["te", "特"],
  ["teng", "腾疼藤"],
  ["ti", "体提替题踢梯剃涕"],
  ["tian", "天田添甜填"],
  ["tiao", "调条跳挑"],
  ["tie", "贴铁"],
  ["ting", "厅停听庭挺艇"],
  ["tong", "通同统痛桶铜童筒"],
  ["tou", "头投透偷"],
  ["tu", "图土涂突吐途兔凸"],
  ["tuan", "团"],
  ["tui", "推退腿"],
  ["tun", "吞屯"],
  ["tuo", "拖脱托妥驼"],
  // W
  ["wa", "挖瓦哇娃"],
  ["wai", "外歪"],
  ["wan", "完万晚碗玩弯湾顽挽"],
  ["wang", "网王往忘望旺汪"],
  ["wei", "位微为未维围喂尾味危委卫胃伟伪"],
  ["wen", "温文问稳闻纹吻蚊"],
  ["weng", "嗡翁"],
  ["wo", "我卧窝握"],
  ["wu", "无物五屋务误污雾乌武舞勿悟"],
  // X
  ["xi", "洗息吸西细喜系稀隙习席惜膝"],
  ["xia", "下夏吓狭峡瞎霞"],
  ["xian", "先现线显限鲜闲险咸贤弦"],
  ["xiang", "响想向相箱香象项像详降"],
  ["xiao", "小消效笑晓销削校宵"],
  ["xie", "些写协斜泄卸谢鞋械"],
  ["xin", "新心信芯辛欣薪"],
  ["xing", "行型星醒性兴形幸姓"],
  ["xiong", "熊胸兄凶雄"],
  ["xiu", "休修袖秀锈臭"],
  ["xu", "需续虚序许须蓄叙徐"],
  ["xuan", "选旋玄悬宣"],
  ["xue", "学雪血削穴"],
  ["xun", "循巡迅寻讯训熏薰"],
  // Y
  ["ya", "压亚牙雅押鸭呀"],
  ["yan", "延严眼研烟盐言颜演验沿掩厌焰"],
  ["yang", "阳洋养样氧扬央杨仰"],
  ["yao", "要摇药咬腰邀耀妖"],
  ["ye", "夜也页业野叶液爷耶"],
  ["yi", "一以已易意移衣异医依仪宜艺益议译遗抑"],
  ["yin", "音引因阴银印饮隐"],
  ["ying", "应影英硬映迎营盈赢"],
  ["yo", "哟"],
  ["yong", "用永拥泳勇涌"],
  ["you", "有由右油游优又友幼诱幽"],
  ["yu", "与于余预育浴域鱼雨语玉遇愈宇羽"],
  ["yuan", "元原圆源远园愿员院缘"],
  ["yue", "月越约阅乐跃岳"],
  ["yun", "运云匀允晕孕韵"],
  // Z
  ["za", "杂砸扎咱"],
  ["zai", "在再载灾栽"],
  ["zan", "暂赞咱"],
  ["zang", "脏葬藏"],
  ["zao", "早造噪燥糟灶"],
  ["ze", "则责择泽"],
  ["zei", "贼"],
  ["zen", "怎"],
  ["zeng", "增赠曾"],
  ["zha", "扎炸渣闸眨榨"],
  ["zhai", "摘窄宅债"],
  ["zhan", "占战站展沾粘栈"],
  ["zhang", "张长障账涨掌丈帐"],
  ["zhao", "照找招着朝召兆罩"],
  ["zhe", "这着遮折哲者"],
  ["zhen", "真针震镇阵振侦珍枕"],
  ["zheng", "正整证争政症蒸挣"],
  ["zhi", "制智直指只知支质止值治置致纸织志脂"],
  ["zhong", "中重种终钟忠肿众"],
  ["zhou", "周洲粥轴昼骤皱"],
  ["zhu", "主煮注住助柱猪珠筑驻"],
  ["zhua", "抓"],
  ["zhuai", "拽"],
  ["zhuan", "转专砖赚撰"],
  ["zhuang", "装状撞庄妆壮"],
  ["zhui", "追坠缀锥"],
  ["zhun", "准"],
  ["zhuo", "桌捉着浊灼琢"],
  ["zi", "子自字紫资姿滋仔"],
  ["zong", "总宗纵棕综"],
  ["zou", "走奏揍"],
  ["zu", "组阻足租族祖卒"],
  ["zuan", "钻"],
  ["zui", "最嘴醉罪"],
  ["zun", "尊遵"],
  ["zuo", "做作左座坐昨琢"],
];

const CHAR_TO_PINYIN = new Map<string, string>();
for (const [syllable, chars] of PINYIN_GROUPS) {
  for (const ch of chars) {
    if (!CHAR_TO_PINYIN.has(ch)) {
      CHAR_TO_PINYIN.set(ch, syllable);
    }
  }
}

const TONE_MAP: Record<string, string> = {
  ā: "a",
  á: "a",
  ǎ: "a",
  à: "a",
  ō: "o",
  ó: "o",
  ǒ: "o",
  ò: "o",
  ē: "e",
  é: "e",
  ě: "e",
  è: "e",
  ī: "i",
  í: "i",
  ǐ: "i",
  ì: "i",
  ū: "u",
  ú: "u",
  ǔ: "u",
  ù: "u",
  ǖ: "v",
  ǘ: "v",
  ǚ: "v",
  ǜ: "v",
  ü: "v",
  ń: "n",
  ň: "n",
  ǹ: "n",
};

const HANZI_RE = /\p{Script=Han}/u;

export function stripPinyinTones(syllable: string): string {
  let out = "";
  for (const ch of syllable.trim().toLowerCase()) {
    out += TONE_MAP[ch] ?? ch;
  }
  return out.replace(/[1-5]/g, "");
}

/**
 * Normalizes a single Mandarin syllable with fuzzy initial/final equivalences:
 * - initials: zh/z, ch/c, sh/s, l/n, h/f
 * - finals: ing/in, eng/en, ang/an
 * - tone-stripped, lowercase
 */
export function normalizePhoneticSyllable(syllable: string): string {
  let s = stripPinyinTones(syllable);
  if (!s) return "";

  if (s.startsWith("zh")) s = `z${s.slice(2)}`;
  else if (s.startsWith("ch")) s = `c${s.slice(2)}`;
  else if (s.startsWith("sh")) s = `s${s.slice(2)}`;
  else if (s.startsWith("l")) s = `n${s.slice(1)}`;
  else if (s.startsWith("h")) s = `f${s.slice(1)}`;

  if (s.endsWith("ing")) s = `${s.slice(0, -3)}in`;
  else if (s.endsWith("eng")) s = `${s.slice(0, -3)}en`;
  else if (s.endsWith("ang")) s = `${s.slice(0, -3)}an`;

  return s.replace(/v/g, "u");
}

/**
 * Tokenizes mixed Chinese/ASCII text into tone-stripped pinyin syllables (and lowercase ASCII words).
 * Unknown Hanzi characters fall back deterministically to `u<hex>` tokens so they never throw or collide.
 */
export function toPinyinSyllables(text: string): string[] {
  const syllables: string[] = [];
  let asciiBuffer = "";

  const flushAscii = () => {
    if (asciiBuffer) {
      syllables.push(asciiBuffer.toLowerCase());
      asciiBuffer = "";
    }
  };

  for (const ch of text) {
    if (/[a-zA-Z0-9]/.test(ch)) {
      asciiBuffer += ch;
      continue;
    }
    flushAscii();
    if (HANZI_RE.test(ch)) {
      const py = CHAR_TO_PINYIN.get(ch);
      if (py) {
        syllables.push(py);
      } else {
        const cp = ch.codePointAt(0);
        syllables.push(cp !== undefined ? `u${cp.toString(16)}` : ch);
      }
    }
  }
  flushAscii();

  return syllables;
}

export function toPinyinKey(text: string): string {
  return toPinyinSyllables(text).join("");
}

export function toFuzzyPhonemeKey(text: string): string {
  return toPinyinSyllables(text).map(normalizePhoneticSyllable).join("");
}

export function toFuzzyPhonemeKeys(text: string): string[] {
  const exact = toPinyinKey(text);
  const fuzzy = toFuzzyPhonemeKey(text);
  const keys = new Set<string>();
  if (fuzzy) keys.add(fuzzy);
  if (exact) keys.add(exact);
  return [...keys];
}
