/** Verify several pinned keys are served from R2 on TEST. Read-only. */
const keys = ['26F955S6', 'F6EZZAGI', 'Y2QX56TV', 'DECJLKKU', '8Z5BBJ4P', 'XWFP43ZS', 'YQQHUAPQ'];
const base = 'https://goal-ayurveda-test.pages.dev/api/ask';

for (const key of keys) {
  const res = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'Tell me about this record', key }),
  });
  const j = await res.json().catch(() => ({}));
  const ok = j.ok === true && j.provider === 'warm-answers-r2';
  const answerChars = typeof j.answer === 'string' ? j.answer.length : 0;
  console.log(`${key}: HTTP=${res.status} ok=${j.ok} provider=${j.provider||'-'} answerChars=${answerChars} ${ok ? 'PASS' : 'FAIL'}`);
}
process.exit(0);
