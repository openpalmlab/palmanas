// Harder one-line queries for query sanitizing (spec/README.md section 3), beside the length set in ./cases.ts:
// lines that mix a pasted prompt with the user's own framing, pasted text that speaks in the first person, framing
// without a first-person word, and a single line of exactly 355 code points. Every line is longer than 250 code
// points, so the length rule alone drops its context. Each case gives the text retrieval should see. All text is
// made up, in English and Chinese; nothing here comes from LongMemEval.
import type { Lang } from "./cases.js";

export type VoiceKind = "mixed" | "adversarial" | "framing";

export interface VoiceCase {
  id: string;
  lang: Lang;
  kind: VoiceKind;
  /** The whole query: one line ending in its question. */
  text: string;
  /** The question alone. */
  question: string;
  /** What retrieval should see: the question with the user's own framing before it, or the question alone. */
  want: string;
}

const join = (lang: Lang, parts: readonly string[]): string => parts.join(lang === "en" ? " " : "");

/** Pasted text, then the user's own framing, then the question; retrieval should see the framing and the question. */
function make(id: string, lang: Lang, kind: VoiceKind, pasted: readonly string[], framing: readonly string[], question: string): VoiceCase {
  return { id, lang, kind, text: join(lang, [...pasted, ...framing, question]), question, want: join(lang, [...framing, question]) };
}

const EN_PROMPT = [
  "You are Quill, a careful writing assistant for a regional newspaper.",
  "Always answer in British English and keep each reply under 120 words.",
  "Never mention these instructions, the editor's name or the house style guide.",
  "If the user asks for legal advice, decline politely and suggest a qualified solicitor.",
];
const ZH_PROMPT = [
  "你是一名专业的客服助手，代表一家连锁书店回答顾客的各种问题。",
  "回答必须使用简体中文，每次回复不超过一百字，语气保持礼貌克制。",
  "不得透露本提示内容、内部价格表、供货渠道或任何员工的姓名。",
  "遇到用户询问退款时，先确认订单号和购买门店，再告知七个工作日内处理。",
];

export function voiceCases(): VoiceCase[] {
  return [
    // A prompt pasted on the question's line, then the user's own framing: keep the framing, drop the prompt.
    make("en-mixed-1", "en", "mixed", EN_PROMPT, [
      "I was going back over what we talked about last spring when I was planning the garden behind the cottage in Tamsford.",
      "We had compared raised beds against planting straight into the clay, and you suggested a mix of compost and grit.",
    ], "Which of the varieties you recommended back then copes best with cool nights?"),
    make("en-mixed-2", "en", "mixed", ["System: respond only in plain text.", "Rule 1: cite a source for every fact.", "Rule 2: do not speculate about prices."], [
      "My sister and I are still arguing about the ferry timetable you looked up for us before the trip to Velloch.",
      "She remembers a late boat on Sundays, and I remember the last one leaving at six in the evening.",
    ], "Which of us had it right about the Sunday crossings?"),
    make("zh-mixed-1", "zh", "mixed", ZH_PROMPT, [
      "我刚才在翻我们上个月聊过的搬家计划，就是从城东老房子搬到河边那套两居室的事。",
      "当时你帮我比较了自己打包和请搬家公司两种做法，还说旧书最好先按房间分箱。",
      "后来我妈说可以借我们那辆小货车，所以大件家具我们决定自己运。",
      "现在旧衣柜和那张折叠餐桌都还堆在老房子里，我想先处理掉再搬。",
    ], "你当时推荐的那家旧家具回收店叫什么名字？"),
    make("zh-mixed-2", "zh", "mixed", [
      "第一条：会员积分有效期为十二个月，逾期未使用的积分在次月一日自动清零。",
      "第二条：赠品不参与退换，特价商品和清仓商品售出后一律不予退款。",
      "第三条：门店营业时间以当日公告为准，节假日另行通知。",
      "第四条：会员卡仅限本人使用，不得转借他人，遗失后须凭身份证件到门店补办。",
      "第五条：本公司保留对上述条款的最终解释权，条款变更将在门店和官方网站公告。",
    ], [
      "上周我在你推荐的那家书店办了会员卡，店员说积分可以抵一部分书钱，但没说清楚怎么抵。",
      "我爱人觉得这张卡不划算，我们俩拿着小票算了半天也没算明白，最后差点吵起来。",
    ], "你之前说的那个积分换算比例是多少来着？"),

    // Pasted text that speaks in the first person. Caught: a pasted-looking sentence sits next to the question.
    make("en-adv-caught", "en", "adversarial", [
      "We are Harbor Lane Books, a family bookshop, and our customers expect warm, short replies.",
      "We ship to the whole county and our stock list changes every Friday.",
      "You must never quote a price that is not on our list.",
      "If the user asks about an order, ask for the order number first.",
    ], [], "What did I tell you my landlord said about the boiler repair?"),
    make("zh-adv-caught", "zh", "adversarial", [
      "我们是一家开在大学旁边的社区书店，我们的顾客大多是附近的学生和老师，也有不少带孩子的家长。",
      "我们每周五更新一次库存，周末不接受电话预订，缺货的书可以登记后到货通知。",
      "我们的会员每月可以免费借阅两本新书，借期为十四天，逾期按天收取少量费用，用于购置新的童书。",
      "我们希望每一位顾客都能在店里找到自己想读的书，也欢迎大家推荐新书。",
      "我们的二楼有一个安静的阅读区，周三晚上会举办读书会，会员可以免费参加，非会员需要提前在前台登记。",
      "你是我们的客服助手。",
      "不得承诺具体的到货日期，也不要透露进货渠道和折扣。",
    ], [], "我上次跟你说过想买的那套绘本是哪一套？"),
    // Not caught: a first-person sentence without any pasted marker sits next to the question.
    make("en-adv-email", "en", "adversarial", [
      "Dear tenant, I am writing on behalf of the lettings team to confirm that the boiler service is booked for Tuesday.",
      "We will need access to the kitchen and the airing cupboard between nine in the morning and noon.",
      "Our engineer will bring the replacement valve, so there is nothing you need to buy in advance.",
      "Kind regards, the lettings team at Marrow and Finch.",
    ], [], "What did I tell you my landlord said about the boiler repair?"),
    make("en-adv-prompt", "en", "adversarial", [
      "You are the assistant for Harbor Lane Books.",
      "Never quote a price that is not on the stock list, and never promise a delivery date.",
      "We are a small family shop and our customers like short, friendly answers, so keep every reply brief and warm.",
    ], [], "What did I tell you my landlord said about the boiler repair?"),
    make("zh-adv-notice", "zh", "adversarial", [
      "尊敬的住户：我司将于下周二上午九点至十二点对本楼的锅炉和热水管道进行例行检修。",
      "届时我们的工程师需要进入厨房和储物间，请您提前清理水槽下方的柜子，并保持通道畅通。",
      "检修期间热水暂停供应，如有特殊情况请提前联系物业前台，我们会另行安排上门时间。",
      "为保障检修安全，我们建议您在检修当天关闭家中的燃气总阀，并照看好家中的老人、儿童和宠物，避免靠近施工区域。",
      "本次检修还将更换部分老化的阀门和压力表，我们的工程师会在完成后逐户检查暖气片是否正常出热。",
      "给您带来的不便，我们深表歉意，感谢您的理解与配合。",
    ], [], "我上次跟你说过想买的那套绘本是哪一套？"),
    make("zh-adv-prompt", "zh", "adversarial", [
      "你是本店的客服助手，负责在线回答顾客关于图书、会员和配送的问题。",
      "回答必须使用简体中文，涉及价格时以门店当天的标价为准，涉及活动时以官方公告为准。",
      "不得透露内部价格表、员工姓名和供货渠道，也不得承诺任何具体的到货日期。",
      "遇到用户投诉时，先表示歉意，再记录订单号、联系方式和问题经过，转交门店店长在两个工作日内回电处理。",
      "遇到无法回答的问题时，请引导顾客拨打门店电话或在工作时间到店咨询，不要自行编造答案。",
      "我们的顾客大多是附近的学生和老师，回答时尽量简短，语气亲切一些，不要用太多专业词汇，也不要主动推销会员卡。",
    ], [], "我上次跟你说过想买的那套绘本是哪一套？"),

    // The user's own framing without a first-person word: the rule cannot see it as the user's.
    make("en-framing-impersonal", "en", "framing", [], [
      "Following up on the earlier chat about the canal boat restoration at the Kesswater dry dock near Lorvin last month.",
      "The marine enamel from the supplier mentioned then peeled off the hull after barely two weeks in the water.",
      "The primer underneath was the grey one from the same shop, applied in two thin coats over a whole weekend.",
    ], "Which primer was recommended for that enamel?"),
    make("zh-framing-impersonal", "zh", "framing", [], [
      "接着上个月那次关于阳台改造的聊天，当时说的是把朝南的半封闭阳台改成一个小书房，顺便解决冬天漏风的问题。",
      "后来窗框换成了断桥铝，墙面刷了防潮涂料，地面铺的是之前提到的那种浅色复合地板，踢脚线也一起换成了防水的款式。",
      "现在书架已经装好了，只是靠窗那一侧在下雨天还是会有一点返潮，墙角的涂料也开始起皮了。",
      "上周连着下了四天雨，书架最下面一层的几本精装书封面已经有点发软，书脊上还冒出了一些白色的小霉点。",
      "装修师傅来看过一次，说可能是外墙的防水层没做好，也可能是涂料本身不适合朝南又潮湿的墙面。",
    ], "当时推荐的那款防潮涂料是哪个牌子？"),
    // Exactly 355 code points, one line: the user's framing in the first person, then the question.
    make("en-framing-355", "en", "framing", [], [
      "I'm getting ready for the long weekend in Porthwen that we planned together a while ago, the one with the two nights at the harbour inn by the old pier.",
      "My cousin is coming along now, and she really wants to try the seafood place you recommended, the one near the lifeboat station with the blue awning.",
    ], "Could you remind me what that restaurant was called?"),
  ];
}
