// Opt-in translation styles for readers without a technical background
// (`translateStyle: spoken | structured`). The `default` style never reaches
// this module: prompt.ts keeps the built-in wording unchanged for it.
import { MIN_TEXT_LIMIT } from './types.ts'

export type PlainReaderStyle = 'spoken' | 'structured'

function structuredLayout(): string {
  return '排得清楚好读：第一行用加粗的「一句话：」说结论；原文分了几块就用加粗小标题分几块（小标题用日常说法，不照搬原文的技术标题）；原文是列表、步骤或对比就用列表（「- 」或「1. 」），表格改成简短列表；每段不超过三句；要读者拍板或动手的事加粗。'
}

/** Who the reader is and how to treat jargon and technical detail; shared by all three translator prompts. */
function plainReaderRules(): string {
  return [
    '读者是完全不懂技术的小白：看不懂编程、网络、服务器、安全、加密货币这类行话，也不知道这个项目之前发生过什么。',
    '行话要处理干净。行话包括英文词、缩写、产品或工具名、命令名，也包括中文技术词，比如仓库、脚本、终端、代理、抓包、节点、网段、端口、接口、部署、回滚、镜像、注入、越权、宿主机、合并、分支。第一次出现时，要么换成日常说法，要么紧跟括号用一句大白话说清它是什么、在这件事里起什么作用，比如「Tor（一种把你上网来源藏起来的匿名网络）」；括号里的解释不能再冒出新的行话，也别用更模糊的词糊过去，要让读者能判断这件事要准备什么、会影响什么。只是顺带提到、读者用不上的名字，直接用「一个换币网站」这类说法代替。',
    '拿不准某个词怎么换成日常说法时，保留原词再加括号解释，别换成意思不一样的词：换错一个核心词比留着行话更糟。',
    '内容取舍：结论、要读者拍板或动手的事、前提条件、原因和理由（为什么成、为什么不成、为什么要这样做）、风险和限制、谁做了什么，一样都不能少；改变读法的限定也要留着，比如「这是测试环境故意设的」「只是推测」「还没验证」「已经撤回」，也别压成几句结论；读者用不上的技术细节（字节数、哈希和签名、合约或钱包地址、版本号、端口号、行号、文件路径、日志和报错原文）不用逐个照搬，概括成一句它说明了什么，比如「文件核对过，一模一样」。数字只留做决定用得上的：钱、时间、数量、成功或失败几次。读者拿来对账、查找的编号和名字要保留，比如任务编号、报告或文档名。日期、人名、数字只能照原文写，原文没有的别补。原文用「我」说话就照样用「我」，用「你」称呼读者，别改成第三人称。读者要亲手复制运行的命令、要填的值，原样放进代码块，并用一句话说清这一步是干嘛的。',
  ].join('\n')
}

function layoutRule(style: PlainReaderStyle): string {
  return style === 'structured' ? structuredLayout() : '别写成标题或分点报告。'
}

function isLong(text: string, maxChars: number): boolean {
  return text.length > Math.min(2_000, Math.floor(Math.max(MIN_TEXT_LIMIT, Math.round(maxChars)) / 4))
}

/** Rule list of the bound translator persona (replaces the default rules 1-5). */
export function plainReaderSetupRules(lang: string, style: PlainReaderStyle): string[] {
  return [
    '1. 每次我只发来「当前这一条」AI 回复的原文：只讲这一条，别去翻历史里的其它回答来顶替它。',
    style === 'structured'
      ? '2. 说' + lang + '的大白话，口语、短句；' + structuredLayout()
      : '2. 说' + lang + '的大白话，口语、短句、怎么顺口怎么来；不要标题，不要分点罗列，不要写成报告。',
    '3. 别用「首先 / 其次 / 综上 / 因此 / 旨在 / 该方案」这类书面词。' + plainReaderRules(),
    '4. 别改原意，别加原文没有的内容，也别替它下结论。',
    '5. 只输出讲解本身，不要前言、不要复述我发的内容、不要反问我。',
  ]
}

/** Self-contained prompt for hosts that do not bind a translation conversation. */
export function buildPlainReaderPrompt(text: string, lang: string, maxChars: number, where: string, style: PlainReaderStyle): string {
  return [
    '把下面这段「当前这一条 AI 回复」的原文，用' + lang + '讲成小白也能听懂的大白话：',
    '说人话、用短句，怎么顺口怎么来；别用「首先 / 其次 / 综上 / 因此」这类书面词。',
    plainReaderRules(),
    layoutRule(style),
    '只讲这一条回复' + where + '本身，别把历史里别的回复混进来；别改原意，别加原文没有的内容，别替它下结论。',
    ...(isLong(text, maxChars) ? ['原文比较长，按它自己的顺序一步步讲完，别漏掉关键条件。'] : []),
    '只输出讲解本身，不要复述我发的内容，不要提问。',
    '',
    '<content>',
    text,
    '</content>',
  ].join('\n')
}

/** Per-turn request for a bound translation conversation. */
export function buildPlainReaderRequest(text: string, lang: string, maxChars: number, style: PlainReaderStyle): string {
  return [
    '把「当前这一条 AI 回复」的下面这段原文，用' + lang + '讲成小白也能听懂的大白话：说人话、短句，别用书面腔（不要「首先 / 其次 / 综上 / 因此」）。',
    plainReaderRules(),
    layoutRule(style) + '按原文自己的顺序讲；别改原意，别加原文没有的内容。',
    ...(isLong(text, maxChars) ? ['原文比较长，一步步讲完，别漏掉关键条件。'] : []),
    '只讲这一条，别把前面几轮的内容混进来；只输出讲解本身。',
    '',
    '<content>',
    text,
    '</content>',
  ].join('\n')
}
