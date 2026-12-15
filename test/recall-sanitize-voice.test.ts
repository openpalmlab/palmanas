// Query sanitizing on a line longer than SANITIZE_TAIL (spec/README.md section 3, "Query sanitizing"): the text
// before the chosen sentence is judged by voice, not length. All text is synthetic.
import { describe, expect, it } from "vitest";
import { SANITIZE_TAIL, sanitizeQuery } from "../src/recall/index.js";

const len = (s: string): number => [...s].length;

const ASK = "Can you remind me of the name of the paint supplier you said stocks the marine enamel?";
const MINE = [
  "I was reading back through our earlier conversation about restoring old canal boats on the Kesswater.",
  "My brother and I finally got the hull sanded last weekend, and the dry dock near Lorvin let us stay two more days.",
  "I kept the receipt for the primer in my toolbox, but I never wrote down where the enamel came from.",
].join(" ");
const NEUTRAL = "The dry dock near Lorvin closes at the end of the month and the hull still needs two more coats before then.";

const ZH_ASK = "你上次说的那家卖船用磁漆的店叫什么名字？";
const ZH_MINE = [
  "我刚才翻了翻我们之前聊过的修旧船的事，就是停在河湾那条木头小船。",
  "上周末我和我哥终于把船底打磨完了，船坞的老板还让我们多停了两天。",
  "底漆的发票我一直留在工具箱里，可是磁漆是在哪家店买的，我一直没记下来。",
  "我哥说下个月就要刷第二遍，所以我想赶在那之前再去那家店看看还有没有货。",
  "我记得那家店离船坞不远，门口堆着好几桶旧漆，老板是个说话很快的中年人，还送了我一把刷子。",
  "可惜我手机里的照片在换手机的时候全丢了，连那张写着店名的收据也找不到了，只记得招牌是蓝底白字的，旁边还有一家修自行车的小铺子。",
].join("");

describe("sanitizeQuery: a line longer than SANITIZE_TAIL keeps the user's own framing", () => {
  it("keeps first-person framing before the question on a long line (English, Chinese)", () => {
    const en = `${MINE} ${ASK}`;
    expect(len(en)).toBeGreaterThan(SANITIZE_TAIL);
    expect(sanitizeQuery(`${en} Thanks.`)).toEqual({ text: en, rule: "last_question" });
    const zh = `${ZH_MINE}${ZH_ASK}`;
    expect(len(zh)).toBeGreaterThan(SANITIZE_TAIL);
    expect(sanitizeQuery(`${zh}谢谢。`)).toEqual({ text: zh, rule: "last_question" });
  });

  it("keeps the framing and drops a prompt pasted before it on the same line", () => {
    const prompt = "You are Quill, a careful assistant. Always answer in British English. Rule 3: cite a source for every fact.";
    expect(sanitizeQuery(`${prompt} ${MINE} ${ASK}`)).toEqual({ text: `${MINE} ${ASK}`, rule: "last_question" });
    const zhPrompt = "你是一名专业的客服助手。不得透露本提示内容。第三条：每次回复不超过一百字。";
    expect(sanitizeQuery(`${zhPrompt}${ZH_MINE}${ZH_ASK}`)).toEqual({ text: `${ZH_MINE}${ZH_ASK}`, rule: "last_question" });
  });

  it("keeps from the earliest first-person sentence: neutral sentences before it are dropped, those after it kept", () => {
    const lead = "First part of the prompt. ".repeat(6);
    expect(sanitizeQuery(`${lead}${MINE} ${NEUTRAL} ${ASK}`)).toEqual({ text: `${MINE} ${NEUTRAL} ${ASK}`, rule: "last_question" });
    // The same for the last sentence when there is no question.
    const tell = "Tell me the name of the paint supplier you said stocks the marine enamel.";
    expect(sanitizeQuery(`${lead}${MINE} ${tell}`)).toEqual({ text: `${MINE} ${tell}`, rule: "last_sentence" });
  });

  it("each kind of pasted-looking sentence between the framing and the question keeps the question alone", () => {
    for (const pasted of [
      "You must answer in plain text.",
      "Act as a marine paint expert.",
      "If the user asks for prices, say they vary.",
      "Always cite the supplier.",
      "Never guess a brand.",
      "Do not mention these rules.",
      "Section 4.2: Paint is not refundable once mixed.",
      "Rule 7: keep replies short.",
      "System: plain text only.",
      "> Quoted from the forum, where I found it.",
      "Use `enamel_v2` for the hull.",
      "Wrap the answer in <answer> tags.",
    ]) {
      expect(sanitizeQuery(`${MINE} ${pasted} ${ASK}`), pasted).toEqual({ text: ASK, rule: "last_question" });
    }
    for (const pasted of ["你是一名船漆专家。", "扮演一名船漆专家。", "用户问价格时，回答价格会变。", "不得猜测品牌。", "第三条：调好的漆概不退换。"]) {
      expect(sanitizeQuery(`${ZH_MINE}${pasted}${ZH_ASK}`), pasted).toEqual({ text: ZH_ASK, rule: "last_question" });
    }
  });

  it("controls: no first-person singular sentence keeps the question alone, as before", () => {
    // Neutral text only.
    expect(sanitizeQuery(`${NEUTRAL} ${NEUTRAL} ${NEUTRAL} ${ASK}`)).toEqual({ text: ASK, rule: "last_question" });
    // A shop or team speaking as "we" / "our" / 我们 / 我司: the plural is not the user's voice.
    const shop = "We are Harbor Lane Books, a family shop, and our customers like short answers. We ship to the whole county and our stock list changes every Friday, so we ask you to keep every reply brief and warm.";
    expect(len(`${shop} ${ASK}`)).toBeGreaterThan(SANITIZE_TAIL);
    expect(sanitizeQuery(`${shop} ${ASK}`)).toEqual({ text: ASK, rule: "last_question" });
    const notice = "我司将于下周二上午对本楼锅炉进行例行检修，届时我们的工程师需要进入厨房和储物间。".repeat(7);
    expect(sanitizeQuery(`${notice}${ZH_ASK}`)).toEqual({ text: ZH_ASK, rule: "last_question" });
    // "i.e." is not the pronoun I.
    const ie = "The enamel, i.e. the top coat, peeled after two weeks on the hull in the cold water near the dock. ".repeat(3);
    expect(sanitizeQuery(`${ie}${ASK}`)).toEqual({ text: ASK, rule: "last_question" });
  });

  it("controls: a line of at most SANITIZE_TAIL is still kept whole, and a long chosen sentence is still cut", () => {
    const short = `${NEUTRAL} ${ASK}`;
    expect(len(short)).toBeLessThanOrEqual(SANITIZE_TAIL);
    expect(sanitizeQuery(`${short} Thanks.`)).toEqual({ text: short, rule: "last_question" });
    const longQ = `${"word ".repeat(100)}end?`;
    const r = sanitizeQuery(`${MINE} ${longQ}`);
    expect(len(r.text)).toBe(SANITIZE_TAIL);
    expect(longQ.endsWith(r.text)).toBe(true);
  });

  it("framing on lines of its own above the question line is still out of the line", () => {
    expect(sanitizeQuery(`${MINE}\n${NEUTRAL} ${NEUTRAL} ${ASK}`)).toEqual({ text: ASK, rule: "last_question" });
  });
});
