import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isRemChart,
  normalizePlayableChartBuffer,
  processChartPackage,
  resolveChartUploadValues,
} from '../api/_utils/chartPack.js';

const entry = (path, data) => ({
  path,
  data: Buffer.isBuffer(data) ? data : Buffer.from(data),
});

const remChart = (meta = {}, chartStructure = { tracks: [] }) => entry(
  'chart.json',
  JSON.stringify({ meta, chartStructure }),
);

async function process(entries) {
  const uploaded = [];
  const pkg = await processChartPackage({
    entries,
    packageId: 'test-package',
    upload: async (key, body, contentType) => {
      uploaded.push({ key, body, contentType });
      return `https://cdn.example/${key}`;
    },
  });
  return { pkg, uploaded };
}

async function captureWarnings(fn) {
  const original = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    return { value: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

test('root CommunityREM chart maps inline meta and normalizes as a silent no-op', async () => {
  const chart = entry('chart.json', JSON.stringify({
    bpm: 174,
    meta: {
      musicTitle: 'REM Song',
      musicAuthor: 'Composer',
      artworkAuthor: 'Illustrator',
      chartAuthor: 'Charter',
      difficultyCode: 'expert',
      difficultyLevel: 12,
      offset: 1250,
      musicFilePath: 'audio/song.ogg',
      artworkPath: 'cover/art.png',
    },
    chartStructure: { tracks: [] },
  }));
  const original = chart.data;
  const { value: normalized, warnings } = await captureWarnings(() => normalizePlayableChartBuffer(original));
  assert.equal(isRemChart(JSON.parse(original.toString('utf8'))), true);
  assert.equal(normalized.changed, false);
  assert.equal(normalized.buffer, original);
  assert.deepEqual(warnings, []);

  const { pkg, uploaded } = await process([
    chart,
    entry('audio/song.ogg', 'audio'),
    entry('cover/art.png', 'cover'),
  ]);
  assert.equal(pkg.metaMissing, false);
  assert.equal(pkg.metaUrl, null);
  assert.equal(pkg.meta.name, 'REM Song');
  assert.equal(pkg.meta.music_artist, 'Composer');
  assert.equal(pkg.meta.background_artist, 'Illustrator');
  assert.equal(pkg.meta.charter, 'Charter');
  assert.equal(pkg.meta.difficulty_name, 'expert');
  assert.equal(pkg.meta.difficulty, 12);
  assert.equal(pkg.meta.offset, 1250);
  assert.equal(pkg.meta.offsetUnit, 'ms');
  assert.equal(pkg.meta.bpm, 174);
  assert.equal(pkg.chartUrl, 'https://cdn.example/charts/test-package/chart.json');
  assert.equal(pkg.audioUrl, 'https://cdn.example/charts/test-package/audio/song.ogg');
  assert.equal(pkg.coverUrl, 'https://cdn.example/charts/test-package/cover/art.png');
  assert.deepEqual(pkg.warnings, []);
  assert.equal(uploaded.length, 3);
  assert.deepEqual(uploaded.find((item) => item.key.endsWith('/chart.json')).body, original);

  const values = resolveChartUploadValues({}, pkg.meta);
  assert.equal(values.title, 'REM Song');
  assert.equal(values.artist, 'Composer');
  assert.equal(values.charter, 'Charter');
  assert.equal(values.difficulty, 'expert');
  assert.equal(values.level, 12);
  assert.equal(values.bpm, 174);
  assert.equal(values.offset, 1.25);
});

test('nested REM paths prefer exact same-directory assets over duplicate suffixes', async () => {
  const chart = entry('pack/difficult/chart.json', JSON.stringify({
    meta: {
      musicTitle: 'Nested',
      audioPath: 'audio/song.ogg',
      coverPath: 'cover/art.png',
    },
    chartStructure: {
      tracks: [{ shader: 'shaders.json', texture: 'textures/track.png' }],
    },
  }));
  const { pkg, uploaded } = await process([
    entry('other/audio/song.ogg', 'wrong audio'),
    entry('other/cover/art.png', 'wrong cover'),
    entry('pack/difficult/audio/song.ogg', 'right audio'),
    entry('pack/difficult/cover/art.png', 'right cover'),
    entry('pack/difficult/shaders.json', '{}'),
    entry('pack/difficult/textures/track.png', 'texture'),
    chart,
  ]);

  assert.equal(pkg.chartUrl, 'https://cdn.example/charts/test-package/pack/difficult/chart.json');
  assert.equal(pkg.audioUrl, 'https://cdn.example/charts/test-package/pack/difficult/audio/song.ogg');
  assert.equal(pkg.coverUrl, 'https://cdn.example/charts/test-package/pack/difficult/cover/art.png');
  const shaders = pkg.manifest.find((item) => item.path.endsWith('/shaders.json'));
  const texture = pkg.manifest.find((item) => item.path.endsWith('/textures/track.png'));
  assert.equal(shaders.referenced, true);
  assert.equal(texture.referenced, true);
  assert.ok(uploaded.some((item) => item.key.endsWith('/shaders.json')));
  assert.ok(uploaded.some((item) => item.key.endsWith('/textures/track.png')));
});

test('a unique safe suffix is used when the chart-relative asset is absent', async () => {
  const chart = entry('wrapper/chart.json', JSON.stringify({
    meta: {
      audioPath: 'assets/song.mp3',
      coverPath: 'assets/art.webp',
    },
    chartStructure: { tracks: [] },
  }));
  const { pkg } = await process([
    chart,
    entry('shared/assets/song.mp3', 'audio'),
    entry('shared/assets/art.webp', 'cover'),
  ]);
  assert.equal(pkg.audioUrl, 'https://cdn.example/charts/test-package/shared/assets/song.mp3');
  assert.equal(pkg.coverUrl, 'https://cdn.example/charts/test-package/shared/assets/art.webp');
  assert.deepEqual(pkg.warnings, []);

  const { pkg: rootFallback } = await process([
    entry('wrapper/chart.json', JSON.stringify({
      meta: { audioPath: 'song.mp3' },
      chartStructure: { tracks: [] },
    })),
    entry('song.mp3', 'root audio'),
  ]);
  assert.equal(rootFallback.audioUrl, 'https://cdn.example/charts/test-package/song.mp3');
  assert.deepEqual(rootFallback.warnings, []);
});

test('ambiguous safe suffix matches are rejected instead of chosen by zip order', async () => {
  const chart = entry('wrapper/chart.json', JSON.stringify({
    meta: { audioPath: 'song.mp3' },
    chartStructure: { tracks: [] },
  }));
  await assert.rejects(
    process([
      chart,
      entry('a/song.mp3', 'audio a'),
      entry('b/song.mp3', 'audio b'),
    ]),
    /Ambiguous audio reference/,
  );
});

test('missing optional REM fields keep defaults without a missing-meta warning', async () => {
  const { value: { pkg }, warnings } = await captureWarnings(() => process([
    remChart({ musicTitle: 'Minimal' }),
  ]));
  assert.equal(pkg.metaMissing, false);
  assert.equal(pkg.meta.music_artist, null);
  assert.equal(pkg.meta.background_artist, null);
  assert.equal(pkg.meta.charter, null);
  assert.equal(pkg.meta.difficulty_name, null);
  assert.equal(pkg.meta.difficulty, null);
  assert.equal(pkg.meta.offset, null);
  assert.equal(pkg.meta.offsetUnit, 'ms');
  assert.equal(pkg.meta.bpm, null);
  assert.equal(pkg.audioUrl, null);
  assert.equal(pkg.coverUrl, null);
  assert.deepEqual(pkg.warnings, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(resolveChartUploadValues({}, pkg.meta), {
    title: 'Minimal',
    artist: 'Unknown',
    charter: 'Unknown',
    difficulty: 'Easy',
    level: '1',
    bpm: null,
    offset: 0,
    description: '',
  });
});

test('root chart.json wins over nested charts regardless of entry order', async () => {
  const { pkg } = await process([
    entry('nested/chart.json', JSON.stringify({
      meta: { musicTitle: 'Nested' },
      chartStructure: { tracks: [] },
    })),
    entry('chart.json', JSON.stringify({
      meta: { musicTitle: 'Root' },
      chartStructure: { tracks: [] },
    })),
  ]);
  assert.equal(pkg.chartUrl, 'https://cdn.example/charts/test-package/chart.json');
  assert.equal(pkg.meta.name, 'Root');
});

test('multiple nested chart files are rejected instead of chosen by zip order', async () => {
  await assert.rejects(
    process([
      entry('a/chart.json', JSON.stringify({ meta: {}, chartStructure: { tracks: [] } })),
      entry('b/chart.json', JSON.stringify({ meta: {}, chartStructure: { tracks: [] } })),
    ]),
    /Multiple chart\.json\/level\.json files/,
  );
});

test('unsafe zip entries and traversal/absolute REM references are not selected', async () => {
  const chart = entry('pack/chart.json', JSON.stringify({
    meta: {
      audioPath: '../evil.mp3',
      coverPath: '/cover.png',
    },
    chartStructure: { tracks: [] },
  }));
  const { pkg, uploaded } = await process([
    chart,
    entry('pack/evil.mp3', 'must not be selected'),
    entry('pack/cover.png', 'must not be selected'),
    entry('../outside.mp3', 'unsafe'),
  ]);
  assert.equal(pkg.audioUrl, null);
  assert.equal(pkg.coverUrl, null);
  assert.ok(pkg.warnings.some((warning) => warning.includes('unsafe REM audio path')));
  assert.ok(pkg.warnings.some((warning) => warning.includes('unsafe REM cover path')));
  assert.ok(pkg.warnings.some((warning) => warning.includes('unsafe/directory zip entry')));
  assert.ok(uploaded.every((item) => !item.key.includes('/../')));
  assert.equal(pkg.manifest.some((item) => item.path === '../outside.mp3'), false);
});

test('malformed chart JSON is uploaded as-is with legacy missing-meta fallback', async () => {
  const invalid = entry('chart.json', '{not json');
  const { value: { pkg, uploaded }, warnings } = await captureWarnings(() => process([invalid]));
  assert.equal(pkg.metaMissing, true);
  assert.equal(pkg.chartUrl, 'https://cdn.example/charts/test-package/chart.json');
  assert.ok(pkg.warnings.some((warning) => warning.includes('meta.json not found')));
  assert.ok(warnings.some((warning) => warning.includes('chart JSON parse failed')));
  assert.equal(uploaded[0].body, invalid.data);
});

test('explicit upload fields override package meta, including REM offset units', () => {
  const meta = {
    name: 'Meta title',
    music_artist: 'Meta artist',
    charter: 'Meta charter',
    difficulty_name: 'Meta difficulty',
    difficulty: 10,
    bpm: 120,
    offset: 1500,
    offsetUnit: 'ms',
    description: 'Meta description',
  };
  assert.deepEqual(resolveChartUploadValues({
    title: ['Form title'],
    artist: ['Form artist'],
    charter: ['Form charter'],
    difficulty: ['Form difficulty'],
    level: ['15'],
    bpm: ['200'],
    offset: ['2.5'],
    description: ['Form description'],
  }, meta), {
    title: 'Form title',
    artist: 'Form artist',
    charter: 'Form charter',
    difficulty: 'Form difficulty',
    level: '15',
    bpm: '200',
    offset: '2.5',
    description: 'Form description',
  });
  assert.equal(resolveChartUploadValues({}, meta).offset, 1.5);
  assert.equal(resolveChartUploadValues({}, { offset: 2.5 }).offset, 2.5);
});
