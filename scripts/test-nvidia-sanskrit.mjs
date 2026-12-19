/**
 * Does NVIDIA's multilingual embedder fix the Sanskrit defect? — small, decisive test.
 *
 *   node scripts/test-nvidia-sanskrit.mjs
 *
 * The full corpus embed dies at record 672 on vendor content-safety screening, so
 * this asks the question with ~30 embeddings instead of 11,429. Three measurements,
 * each of which decides something on its own:
 *
 *   1. SIBLING PAIR — two spellings of one work. bge-small scored them 0.89 apart
 *      (ranks 1 and 679). A multilingual model should close that gap, and this is
 *      the whole Sanskrit-variance hypothesis in one number.
 *   2. CROSS-LINGUAL — the English keyword "elephant" against a Sanskrit-titled
 *      record. bge-small put "Gajashastra" at rank 6,056 and "Elephant Ayurveda"
 *      at rank 2, which is the measured reason #2 failed.
 *   3. COMPOUND vs GENERIC — "visha chikitsa" (one specialty) against "chikitsa"
 *      (a whole branch). This is case #4.
 *
 * Nothing is written anywhere. No re-index is implied.
 */

import { embedWithNvidia, nvidiaKey, cosine } from './lib/nvidia-embed.mjs';
import { embedWithOllama, cosine as ollamaCosine } from './lib/ollama-embed.mjs';

const NVIDIA = 'nvidia/nemotron-3.5-embed-1b';
const OLLAMA = 'all-minilm';

const RECORDS = {
  // Case #2 — the same work, two romanisations, plus the Sanskrit-titled treatise.
  matangaSpelled: 'Matanaga Lila Of Nilakantha The Elephant Lore Of The Hindus',
  matangaDiacritic: 'Matangaliilaa',
  hastyayurveda: 'Hastyayurveda — a complete treatise on elephants',
  elephantKeyword: 'Elephant Ayurveda: the veterinary tradition of the horse and elephant',
  // Case #4 — one specialty, one generic branch.
  agadaTantra: 'Principles and practice of Visha Chikitsa in Agada Tantra: diagnostic and therapeutic considerations',
  kayachikitsa: 'Ayurveda Concept of Kayachikitsa and its role in the treatment of disease',
  chikitsanubhava: 'Insights from Chikitsanubhavam: a clinical manual of internal medicine',
};

const QUERIES = {
  elephantEnglish: 'elephant care',
  elephantSanskrit: 'Gajashastra',
  vishaChikitsa: 'vrischika visha chikitsa scorpion venom toxicology',
  chikitsaGeneric: 'chikitsa',
};

function sim(a, b, cos) {
  return cos(a, b);
}

async function main() {
  const key = nvidiaKey();
  console.log(`\nproviders: ${NVIDIA} (2048-dim) vs ${OLLAMA} (384-dim)\n`);

  // Embed every text once with both providers.
  const texts = [...Object.entries(RECORDS), ...Object.entries(QUERIES)];
  const nvDocs = {};
  const olDocs = {};

  for (const [name, text] of texts) {
    const [nv] = await embedWithNvidia([text], NVIDIA, {
      inputType: name in RECORDS ? 'passage' : 'query',
      key,
    });
    const [ol] = await embedWithOllama([text], OLLAMA, { inputType: name in RECORDS ? 'passage' : 'query' });
    nvDocs[name] = nv;
    olDocs[name] = ol;
    process.stdout.write(`  embedded ${name}\r`);
  }
  process.stdout.write('\n');

  console.log('── 1. SIBLING PAIR — two spellings of one work ─────────────────────');
  const a = RECORDS.matangaSpelled;
  const b = RECORDS.matangaDiacritic;
  const a2 = RECORDS.matangaDiacritic;
  console.log(`  bge-small   matangaSpelled ↔ matangaDiacritic  ${sim(olDocs.matangaSpelled, olDocs.matangaDiacritic, ollamaCosine).toFixed(4)}`);
  console.log(`  nvidia      matangaSpelled ↔ matangaDiacritic  ${sim(nvDocs.matangaSpelled, nvDocs.matangaDiacritic, cosine).toFixed(4)}`);
  console.log(`\n  (the live corpus measures these two records at ranks 1 and 679 under bge-small)`);

  console.log('\n── 2. CROSS-LINGUAL — English keyword vs Sanskrit title ──────────────');
  for (const q of ['elephantEnglish', 'elephantSanskrit']) {
    console.log(`  query "${QUERIES[q]}"`);
    for (const r of ['hastyayurveda', 'elephantKeyword']) {
      console.log(
        `     ${r.padEnd(16)} bge ${sim(olDocs[q], olDocs[r], ollamaCosine).toFixed(4)}   nvidia ${sim(nvDocs[q], nvDocs[r], cosine).toFixed(4)}`,
      );
    }
  }

  console.log('\n── 3. COMPOUND vs GENERIC — case #4 ─────────────────────────────────');
  for (const q of ['vishaChikitsa', 'chikitsaGeneric']) {
    console.log(`  query "${QUERIES[q]}"`);
    for (const r of ['agadaTantra', 'kayachikitsa', 'chikitsanubhava']) {
      console.log(
        `     ${r.padEnd(18)} bge ${sim(olDocs[q], olDocs[r], ollamaCosine).toFixed(4)}   nvidia ${sim(nvDocs[q], nvDocs[r], cosine).toFixed(4)}`,
      );
    }
  }

  console.log('\n── reading it ───────────────────────────────────────────────────────');
  console.log('  a higher nvidia number on lines 1-3 means the model sees the concept');
  console.log('  across the spelling. Line 1 is the one that decides the re-index.');
}

main().catch((err) => {
  console.error('sanskrit test failed:', err.message);
  process.exit(1);
});