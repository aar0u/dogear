// Matching a narration to a book: node scripts/test-audio.mjs
import assert from "node:assert/strict";
import { planChapters, timeSentences } from "./publish-audio.mjs";

// distinct Han characters, so that every passage is one of its own
let code = 0x5000;
const words = (n) => String.fromCodePoint(...Array.from({ length: n }, () => code++));
const LONG = 400;

const [a1, a2, a3, b1, b2, c1, cAdded, c2, d1, dLost, e1] =
  [9, 9, 9, 9, 9, 9, LONG, 9, 9, LONG, 9].map(words);
const texts = [
  `第一章\n　　${a1}。“${a2}？”${a3}。`,
  `第二章\n${b1}。${b2}。`,
  `第三章\n${c1}。${cAdded}。${c2}。`,
  `第四章\n${d1}。${dLost}。`,
  `第五章\n${e1}。`,
];
// one character every 100 ms, after a second of silence
const file = (episode, spoken) => ({ episode, dur: 1000 + spoken.length * 100 + 1000, tokens: [...spoken].map((ch, i) => [1000 + i * 100, ch]) });
const misheard = `错${a3.slice(1)}`;
const transcripts = [
  file(10, `欢迎收听第十集${a1}${a2}`), // its announcement is cut
  file(11, `第十一集${misheard}${b1}`), // ends chapter one and begins chapter two
  file(12, `${b2}${c1}`),
  file(13, `${c2}${d1}`), // a passage of chapter three is left out; episode 14 is missing
  file(15, e1),
];

const { sentences, matched } = timeSentences(texts, transcripts);
assert.ok(matched > 0.8);
const plans = new Map(planChapters(sentences, transcripts).map((p) => [p.ci, p]));
assert.deepEqual([...plans.keys()], [0, 1, 2, 4], "a chapter that lost an episode gets no recording");

const one = plans.get(0);
assert.deepEqual(one.cuts.map((c) => c.file), [0, 1]);
assert.ok(one.cuts[0].from > 1600 && one.cuts[0].from <= 1700, "the cut is right before the first word");
const time = (plan, text, words) => plan.marks.find(([, off]) => off === text.indexOf(words))[0];
const length = (c) => c.to - c.from;
assert.ok(time(one, texts[0], a1) < 100);
assert.ok(Math.abs(time(one, texts[0], `“${a2}`) - 900) <= 100, "a sentence starts at its opening quote");
assert.ok(time(one, texts[0], a3) >= length(one.cuts[0]) && time(one, texts[0], a3) < length(one.cuts[0]) + 100,
  "a misheard first word still belongs to its sentence");
assert.equal(one.cuts[1].to, plans.get(1).cuts[0].from, "the next chapter begins where this one ends");

const three = plans.get(2);
assert.equal(time(three, texts[2], cAdded), time(three, texts[2], c2), "a passage left out leads to the next one read");
for (const { marks } of plans.values()) assert.deepEqual(marks, marks.toSorted((p, q) => p[0] - q[0] || p[1] - q[1]));
console.log("test-audio ok");
