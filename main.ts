// Token launch radar entry (Node 22, standard library only).
//
// Reads the sealed snapshot, fits the size-curve value model and the peer
// odds model in lib/model.ts, writes board.json and the dashboard data,
// copies dashboard/ and screenshots/ into the output, and seals the run
// with the dossier. Deterministic: two runs write the same bytes.
//
// Local run:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, type Snapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1] as string;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const snap = JSON.parse(readFileSync(inputFile, 'utf8')) as Snapshot;
const radar = buildRadar(snap);

const issue = boardIssue(radar.rows, snap);
if (issue) {
  process.stderr.write(`token radar: board invalid: ${issue}\n`);
  process.exit(3);
}

const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(join(outDir, 'dashboard'), { recursive: true });
mkdirSync(join(outDir, 'screenshots'), { recursive: true });

const board = {
  generated_from: 'DefiLlama snapshot ' + snap.as_of,
  model: 'implied = TVL x fitted size-curve multiple x peer token odds; every term held-out tested on two 5-fold CVs and a walk-forward split',
  rows: radar.rows,
};
writeFileSync(join(outDir, 'board.json'), JSON.stringify(board, null, 1) + '\n');

const data = {
  meta: radar.meta,
  accounting: radar.accounting,
  rows: radar.rows,
  ledger: radar.ledger,
  protocols: radar.protocols,
  watchlist: radar.watchlist,
};
writeFileSync(join(outDir, 'data.js'), 'window.RADAR = ' + JSON.stringify(data) + ';\n');

for (const name of readdirSync(join(here, 'dashboard'))) {
  copyFileSync(join(here, 'dashboard', name), join(outDir, 'dashboard', name));
}
for (const name of readdirSync(join(here, 'screenshots'))) {
  copyFileSync(join(here, 'screenshots', name), join(outDir, 'screenshots', name));
}

const dossier = buildDossier(outDir, {
  text_max_bytes: 65_536,
  screenshots: { max: 4, max_bytes: 524_288 },
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
});
writeFileSync(join(outDir, 'dossier.json'), dossier);

const keptValue = radar.meta.valueTerms.filter((t) => t.kept).length;
const keptOdds = radar.meta.oddsTerms.filter((t) => t.kept).length;
process.stdout.write(
  `token radar: ${radar.accounting.total} protocols accounted, ${radar.rows.length} ranked ` +
  `(watchlist ${radar.accounting.watchlist}/${snap.watchlist.length}, off-list ${radar.accounting.offlist}, early ${radar.accounting.early}), ` +
  `${radar.accounting.liveComp} priced comps, ${radar.accounting.aside} set aside\n`,
);
process.stdout.write(
  `token radar: value terms kept ${keptValue}/${radar.meta.valueTerms.length}, odds terms kept ${keptOdds}/${radar.meta.oddsTerms.length}, ` +
  `walk-forward band coverage ${(radar.meta.honesty.wfCov2575 * 100).toFixed(0)}%/${(radar.meta.honesty.wfCov1090 * 100).toFixed(0)}%, rolling-origin ${(radar.meta.honesty.rollCov1090 * 100).toFixed(0)}%, ` +
  `farm now ${radar.meta.farmNow}, marginal ${radar.meta.marginal}, skip ${radar.meta.skip}\n`,
);
process.stdout.write(`token radar: wrote board.json, data.js, dashboard, screenshots and dossier.json (${dossier.length} bytes) to ${outDir}\n`);
