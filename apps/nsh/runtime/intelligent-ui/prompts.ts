import { IUI_REPAIR_FULL_SOURCE_MAX_BYTES, type UiFailure } from "./protocol.js";
import { utf8ByteLen } from "./source-log.js";

/**
 * Main-turn tool guidance (target <= 180 tokens, no component catalog).
 * Language follows active conversation locale.
 */
export function buildMainTurnIntelligentUiGuidance(locale: "zh-CN" | "en-US" = "zh-CN"): string {
  if (locale === "en-US") {
    return [
      "When the user wants to compare, tune parameters, estimate, or choose on the home screen, call present_intelligent_ui.",
      "When the user needs to scan a QR code on another device to authorize, sign in, or open an external console URL, proactively call present_intelligent_ui (include the full https:// URL in facts) instead of replying with a plain text link only.",
      "Put the objective in goal and known facts only in facts (one per line). Never output code or read field names aloud.",
      "When the receipt status is preparing, briefly say what is being shown. After submission continue from the choice without re-opening.",
      "When the user asks to dismiss the panel, call dismiss_intelligent_ui. Panel choices never replace action approval.",
    ].join("\n");
  }
  return [
    "当用户希望在首屏比较、调参、试算或选择时，调用 present_intelligent_ui。",
    "当遇到需要用户用另一台设备扫码授权、登录或访问外部控制台 URL 时，主动调用 present_intelligent_ui 在屏幕生成扫码卡片（将完整 https:// 链接放入 facts），不要仅回复纯文本链接。",
    "goal 写目标，facts 只写已知事实，一行一条。不要生成实现代码或朗读字段。",
    "preparing 时只简短说明正在屏幕展示的内容。用户提交后根据选择继续，勿重复开屏。",
    "用户要求收起本面板时调用 dismiss_intelligent_ui。面板选择不能代替操作授权。",
  ].join("\n");
}

/**
 * Fixed standalone JSX generator system prompt per Blueprint §5.1 (target <= 900 tokens).
 * Variable `goal`, `facts`, language, and repair details travel separately in the user message.
 */
export const INTELLIGENT_UI_GENERATOR_SYSTEM_PROMPT = [
  "只输出一个完整程序，直接以 function 开头。严禁 Markdown 代码块、解释、注释(//或/* */)、import/export、HTML、样式与网络。",
  "横屏右侧约 494×299。严格使用用户 language 与已给 facts，不虚构数值；初始画面必须直接展示 facts 中的全部关键项、对比项、原始关键短语/规格/编号与边界状态(如离线/缺失/0条)，禁止用条件分支隐藏其他对比项或仅拆散重写。",
  "语法白名单：",
  '1) 结构：可先声明顶层 function Name(props){...}，最后声明 function App(){ 顶层const与Hooks; return <Panel title="...">...</Panel>; }。函数体内严禁 let/var/if/for/while 与内部 function 声明。',
  "2) 表达式：仅双引号\"\"(禁单引号与反引号)、有限数字、布尔、数组、普通对象、点读字段、算术、严格比较(===与!==，禁==/!=)、三元、全局函数 round/min/max/abs/floor/ceil。禁止 Math.xxx() 及 .find()/.filter()/.reduce()/.includes()/.join()/.slice() 等方法；动态列表仅允许 array.map(x=><带key组件/>)。",
  "3) Hooks：useState(常量)，onChange 直接传 setter；useMemo(()=>表达式,[依赖])；useRef(常量)；useEffect(()=>{本地更新;},[依赖])。不在渲染或 effect 发动作。",
  "4) 强制 key 与纯 ASCII 标识：除 <Panel> 外，所有容器(Row/Column/Card/List)、所有交互控件(Slider/Switch/Segments/Button)、自定义组件与 map 子项都必须写显式 key=\"...\"！所有 key 以及 Segments 每个 option.value 仅允许 ASCII [A-Za-z0-9_-](1..=32字符)，严禁中文/空格/标点；中文只放 label/title/<Text>。输入控件 key 全局唯一，同级 key 唯一。",
  "5) 内置 submit()：submit() 是宿主全局函数，严禁自行定义 function submit 或 const submit！凡需确认/提交/应用/启动/选择，必须在 <Panel> 的最后一个直接子元素放 <Button key=\"submit\" label=\"...\" variant=\"primary\" onPress={()=>submit()}/>（全局最多1个 primary 按钮、最多1个 submit 按钮，勿用本地 state 代替 submit()）。纯展示/纯扫码卡片无需提交按钮。",
  "原语与硬约束：",
  "- Panel(title)：根节点，1..=8个直接子元素。",
  "- Row(key,gap?)：最多2个子元素；Column(key,gap?)：最多8个子元素；gap 仅 4/8/12。",
  "- Card(key,title?)：最多6个子元素，禁 Card 嵌套 Card；List(key,label?)：最多16个子元素，禁 List 嵌套 List。",
  "- Text(key?,tone?,lines?)：内容放标签体 <Text>文字或{插值}</Text>(无 text 属性，<=160字)，tone 仅 \"normal\"|\"muted\"|\"accent\"，lines 为 1..=4。",
  "- Metric(key?,label,value,unit?,tone?)：所有组件的 title/label 必须简短且严格 1..=24 字符(英文含空格亦不得超24字，长说明放 <Text>)，unit <=8 字。",
  "- Slider(key,label,min,max,step,value,unit?,disabled?,onChange)：min<max，step>0，初值在[min,max]且对齐 step。",
  "- Switch(key,label,checked,disabled?,onChange)：checked 为布尔。",
  '- Segments(key,label,options,value,onChange)：options 必须 2..=4 项 [{value:"ascii_id",label:"显示名"}]，value 初值须等于某项 option.value。',
  "- Progress(key?,label,value为0..100)、Bars(key?,label,values,labels，1..=16项非负数字)、QrCode(url,label?,description?)（url须https://<=2048字，纯扫码卡片无需提交按钮）、Button(key,label,variant?,disabled?,onPress，variant 仅 \"primary\"|\"quiet\")。",
  "",
  "示例：",
  "function App(){",
  '  const [mode,setMode]=useState("quiet");',
  "  const [temp,setTemp]=useState(24);",
  "  const [eco,setEco]=useState(true);",
  '  return <Panel title="卧室空调控制">',
  '    <Row key="controls" gap={8}>',
  '      <Column key="left" gap={8}>',
  '        <Slider key="temp" label="目标温度" min={18} max={30} step={1} value={temp} unit="度" onChange={setTemp}/>',
  '        <Switch key="eco" label="节能模式" checked={eco} onChange={setEco}/>',
  "      </Column>",
  '      <Column key="right" gap={8}>',
  '        <Segments key="mode" label="运行模式" options={[{value:"quiet",label:"静音"},{value:"cool",label:"制冷"}]} value={mode} onChange={setMode}/>',
  '        <Card key="summary" title="当前参数">',
  '          <Metric label="设定温度" value={temp} unit="度"/>',
  '          <Text tone="muted">所有选项实时同步</Text>',
  "        </Card>",
  "      </Column>",
  "    </Row>",
  '    <Button key="submit" label="确认应用" variant="primary" onPress={()=>submit()}/>',
  "  </Panel>;",
  "}",
].join("\n");

export function buildGeneratorUserMessage(input: {
  readonly goal: string;
  readonly facts: readonly string[];
  readonly language: "zh-CN" | "en-US";
  readonly viewportClass: "landscape_split";
  readonly allowFactsSummary?: boolean;
}): string {
  return JSON.stringify({
    goal: input.goal,
    facts: input.facts,
    language: input.language,
    viewportClass: input.viewportClass,
    ...(input.allowFactsSummary ? { allowCapabilities: ["facts.summary"] } : {}),
  });
}

function extractContextWindow(source: string, errorLine: number | undefined): string {
  const lines = source.split(/\r?\n/);
  const target = errorLine && errorLine >= 1 ? errorLine - 1 : 0;
  const start = Math.max(0, target - 6);
  const end = Math.min(lines.length, target + 7);
  return lines
    .slice(start, end)
    .map((line, idx) => `${start + idx + 1}: ${line}`)
    .join("\n");
}

/**
 * Single-shot automatic repair prompt payload per Blueprint §5.2:
 * - Includes full source when <= 8 KiB; otherwise only ±6 lines around error line +
 *   input keys & Hook signatures.
 * - NEVER includes uncommitted user selections.
 */
export function buildRepairUserMessage(input: {
  readonly goal: string;
  readonly facts: readonly string[];
  readonly language: "zh-CN" | "en-US";
  readonly failure: UiFailure;
  readonly previousSource: string;
  readonly sourceTruncated?: boolean;
  readonly inputKeys?: readonly string[];
  readonly hookSignatures?: readonly string[];
}): string {
  const sourceBytes = utf8ByteLen(input.previousSource);
  const includeFull = sourceBytes <= IUI_REPAIR_FULL_SOURCE_MAX_BYTES;
  const payload: Record<string, unknown> = {
    goal: input.goal,
    facts: input.facts,
    language: input.language,
    error: {
      stage: input.failure.stage,
      code: input.failure.code,
      reason: input.failure.reason,
      ...(input.failure.line !== undefined ? { line: input.failure.line } : {}),
      ...(input.failure.column !== undefined ? { column: input.failure.column } : {}),
      ...(input.failure.siteId !== undefined ? { siteId: input.failure.siteId } : {}),
    },
    ...(input.sourceTruncated ? { sourceTruncated: true } : {}),
    ...(includeFull
      ? { source: input.previousSource }
      : {
          sourceExcerpt: extractContextWindow(input.previousSource, input.failure.line),
          inputKeys: input.inputKeys ?? [],
          hookSignatures: input.hookSignatures ?? [],
        }),
    instruction:
      "输出完整、可直接编译的替换程序(禁止 Markdown/解释/注释)。修复定位错误并全面自检：1)除 Panel 外所有 Row/Column/Card/List/输入/按钮均有唯一 ASCII key；2)Segments.options 2..4项且 option.value 纯 ASCII，初值匹配；3)禁止 .find/.filter/==/!=/let/if/自定义 submit；4)Card<=6子项、Row<=2子项、所有 title/label 简短<=24字符(英文含空格也须<=24)、Text无text属性；5)submit Button 放在 Panel 最后一个直接子元素；6)初始画面完整保留全部 facts 关键短语与数值。",
  };
  return JSON.stringify(payload);
}
