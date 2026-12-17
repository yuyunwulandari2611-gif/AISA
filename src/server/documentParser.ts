import mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import type {
  CognitiveLevel,
  Question,
  QuestionDomain,
  QuestionOption,
  QuestionType,
} from '../types/cbt.ts';

export interface ParsedQuestionDraft {
  tempId: string;
  orderNumber: number;
  type: QuestionType;
  domain: QuestionDomain;
  cognitiveLevel: CognitiveLevel;
  stimulusTitle?: string;
  stimulusPassage?: string;
  imageUrl?: string;
  imageCaption?: string;
  videoUrl?: string;
  videoCaption?: string;
  prompt: string;
  options: QuestionOption[];
  categoryLabels?: [string, string];
  correctOptionId?: string;
  correctOptionIds?: string[];
  essayKeywords?: string[];
  essaySampleAnswer?: string;
  maxPoints: number;
  warnings: string[];
}

export interface ParseSummary {
  total: number;
  pg: number;
  pgk: number;
  pgk_kategori: number;
  isian: number;
  essay: number;
}

export interface ParseDocumentResult {
  format: string;
  questions: ParsedQuestionDraft[];
  embeddedImagesCount: number;
  summary: ParseSummary;
}

export function summarizeParsedDrafts(drafts: ParsedQuestionDraft[]): ParseSummary {
  return {
    total: drafts.length,
    pg: drafts.filter((d) => d.type === 'pg').length,
    pgk: drafts.filter((d) => d.type === 'pgk').length,
    pgk_kategori: drafts.filter((d) => d.type === 'pgk_kategori').length,
    isian: drafts.filter((d) => d.type === 'isian').length,
    essay: drafts.filter((d) => d.type === 'essay').length,
  };
}

function normalizeQuestionType(
  raw?: string,
  hasOptions?: boolean,
  multiKey?: boolean,
  hasCategoryHint?: boolean
): QuestionType {
  const val = (raw || '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (
    val.includes('kategori') ||
    val.includes('benar salah') ||
    val.includes('benarsalah') ||
    val.includes('sesuai') ||
    val === 'bs' ||
    val === 'b/s' ||
    val === 'sts'
  ) {
    return 'pgk_kategori';
  }
  if (
    val.includes('mcma') ||
    val.includes('kompleks') ||
    val === 'pgk' ||
    val.includes('multi')
  ) {
    return 'pgk';
  }
  if (val.includes('isian') || val.includes('short') || val === 'is') {
    return 'isian';
  }
  if (val.includes('esai') || val.includes('essay') || val.includes('uraian')) {
    return 'essay';
  }
  if (val === 'pg' || val.includes('pilihan ganda') || val === 'mc') return 'pg';
  if (hasCategoryHint) return 'pgk_kategori';
  if (multiKey) return 'pgk';
  if (hasOptions === false) return 'essay';
  return 'pg';
}

function normalizeDomain(raw?: string): QuestionDomain {
  const val = (raw || '').trim().toLowerCase();
  if (val.includes('numerasi') || val.includes('matematika') || val.includes('hitung')) {
    return 'Numerasi';
  }
  if (val.includes('sains') || val.includes('ipa') || val.includes('ipas') || val.includes('alam')) {
    return 'Literasi Sains';
  }
  if (
    val.includes('pai') ||
    val.includes('akhlak') ||
    val.includes('akidah') ||
    val.includes('fikih') ||
    val.includes('quran') ||
    val.includes('islam')
  ) {
    return 'PAI & Akhlak';
  }
  return 'Literasi Membaca';
}

function normalizeCognitiveLevel(raw?: string): CognitiveLevel {
  const val = (raw || '').trim().toLowerCase();
  if (val.includes('l1') || val.includes('pemahaman') || val.includes('c1') || val.includes('c2')) {
    return 'L1 Pemahaman';
  }
  if (val.includes('l3') || val.includes('penalaran') || val.includes('hots') || val.includes('c4') || val.includes('c5') || val.includes('c6')) {
    return 'L3 Penalaran';
  }
  return 'L2 Penerapan';
}

function parseAnswerLetters(raw?: string): string[] {
  if (!raw) return [];
  const cleaned = raw
    .toUpperCase()
    .replace(/OPT-/g, '')
    .replace(/[^A-E,;|\s]/g, ' ');
  const tokens = cleaned
    .split(/[,;|\s]+/)
    .map((t) => t.trim())
    .filter((t) => /^[A-E]$/.test(t));
  return Array.from(new Set(tokens)).map((letter) => `opt-${letter.toLowerCase()}`);
}

function parseCategoryLabels(raw?: string, keyHint?: string): [string, string] {
  const cleaned = (raw || '').trim();
  if (cleaned) {
    const parts = cleaned
      .split(/\s*[|/;,]+\s*|\s+-\s+/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      return [parts[0], parts[1]];
    }
    const low = cleaned.toLowerCase();
    if (low.includes('benar') || low.includes('salah') || low === 'bs' || low === 'b/s') {
      return ['Benar', 'Salah'];
    }
    if (low.includes('setuju')) return ['Setuju', 'Tidak Setuju'];
    if (low.includes('ya')) return ['Ya', 'Tidak'];
    if (low.includes('sesuai')) return ['Sesuai', 'Tidak Sesuai'];
  }
  const hint = (keyHint || '').toLowerCase();
  if (hint.includes('benar') || hint.includes('salah')) return ['Benar', 'Salah'];
  if (hint.includes('setuju')) return ['Setuju', 'Tidak Setuju'];
  if (hint.includes('ya') && hint.includes('tidak')) return ['Ya', 'Tidak'];
  return ['Sesuai', 'Tidak Sesuai'];
}

function resolveCategorySide(
  val: string,
  labels: [string, string]
): 'A' | 'B' | null {
  const v = val.trim().toLowerCase();
  if (!v) return null;
  const labelA = labels[0].trim().toLowerCase();
  const labelB = labels[1].trim().toLowerCase();
  if (v === labelA) return 'A';
  if (v === labelB) return 'B';
  if (
    v.includes('tidak sesuai') ||
    v === 'ts' ||
    v === 'salah' ||
    v === 's' ||
    v === 'tidak' ||
    v === 'tidak setuju' ||
    v === '0' ||
    v === '2'
  ) {
    return 'B';
  }
  if (
    v === 'sesuai' ||
    v === 'benar' ||
    v === 'b' ||
    v === 'ya' ||
    v === 'setuju' ||
    v === '1'
  ) {
    return 'A';
  }
  // Single letter "A" or "B" only as right-hand value
  if (v === 'a') return 'A';
  if (v === 'b' && labelA !== 'benar') return 'B';
  return null;
}

function parseCategoryAnswerEntries(
  keyRaw: string,
  options: QuestionOption[],
  labels: [string, string]
): string[] {
  const resultMap = new Map<string, 'A' | 'B'>();
  const trimmed = (keyRaw || '').trim();
  if (!trimmed || options.length === 0) return [];

  const tokens = trimmed
    .split(/[,;\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  // Check explicit "A:Sesuai" / "1:Benar" pairs
  const hasPairs = tokens.some((t) => /[:=]/.test(t));
  if (hasPairs) {
    for (const token of tokens) {
      const m = token.match(/^([^:=]+)\s*[:=]\s*(.+)$/);
      if (!m) continue;
      const keyPart = m[1].trim().toUpperCase();
      const valPart = m[2].trim();
      const side = resolveCategorySide(valPart, labels);
      if (!side) continue;

      let targetOpt: QuestionOption | undefined;
      if (/^\d+$/.test(keyPart)) {
        const idx = Number(keyPart) - 1;
        targetOpt = options[idx];
      } else {
        targetOpt =
          options.find((o) => o.label.toUpperCase() === keyPart) ||
          options.find((o) => o.id.toLowerCase() === `opt-${keyPart.toLowerCase()}`);
      }
      if (targetOpt) {
        resultMap.set(targetOpt.id, side);
      }
    }
  } else {
    const resolvedSeq = tokens.map((t) => resolveCategorySide(t, labels));
    if (resolvedSeq.every((s) => s !== null) && resolvedSeq.length >= Math.min(2, options.length)) {
      options.forEach((opt, idx) => {
        const s = resolvedSeq[idx];
        if (s) resultMap.set(opt.id, s);
      });
    } else {
      // Shorthand e.g. "A, C" -> A & C are Category A, others are Category B
      const letterIds = new Set(parseAnswerLetters(trimmed));
      if (letterIds.size > 0) {
        options.forEach((opt) => {
          resultMap.set(opt.id, letterIds.has(opt.id) ? 'A' : 'B');
        });
      }
    }
  }

  return options
    .filter((o) => resultMap.has(o.id))
    .map((o) => `${o.id}:${resultMap.get(o.id)}`);
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTagsPreservingNewlines(html: string): string {
  const withBreaks = html
    .replace(/<img[^>]+src="([^"]+)"[^>]*>/gi, ' $1 ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(withBreaks)
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .filter((l, idx, arr) => l.length > 0 || (idx > 0 && idx < arr.length - 1))
    .join('\n')
    .trim();
}

function matrixToMarkdownTable(matrix: string[][]): string {
  const cleanRows = matrix
    .map((row) => row.map((cell) => cell.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()))
    .filter((row) => row.some((c) => c.length > 0));
  if (cleanRows.length === 0) return '';
  const colCount = Math.max(...cleanRows.map((r) => r.length));
  if (colCount < 1) return '';
  const padded = cleanRows.map((r) =>
    Array.from({ length: colCount }, (_, i) => r[i] || '')
  );
  const header = `| ${padded[0].join(' | ')} |`;
  const separator = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = padded.slice(1).map((r) => `| ${r.join(' | ')} |`);
  return [header, separator, ...body].join('\n');
}

function htmlTableToMarkdown(tableHtml: string): string {
  const rowMatches = [...tableHtml.matchAll(/<tr[\s\S]*?<\/tr>/gi)];
  if (rowMatches.length === 0) return '';
  const matrix = rowMatches.map((r) =>
    [...r[0].matchAll(/<t[hd][\s\S]*?<\/t[hd]>/gi)].map((cell) =>
      stripTags(cell[0].replace(/<img[^>]+src="([^"]+)"[^>]*>/gi, ' $1 '))
    )
  );
  return matrixToMarkdownTable(matrix);
}

function convertTabBlocksToMarkdownTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].includes('\t')) {
      const start = i;
      const tabRows: string[][] = [];
      while (i < lines.length && lines[i].includes('\t')) {
        tabRows.push(lines[i].split('\t').map((c) => c.trim()));
        i += 1;
      }
      const maxCols = Math.max(...tabRows.map((r) => r.length));
      if (tabRows.length >= 2 && maxCols >= 2) {
        out.push(matrixToMarkdownTable(tabRows));
      } else {
        for (let k = start; k < i; k++) {
          out.push(lines[k].replace(/\t+/g, ' ').trim());
        }
      }
      continue;
    }
    out.push(lines[i]);
    i += 1;
  }
  return out.join('\n');
}

function normalizeStimulusPassage(raw?: string): string | undefined {
  if (!raw) return undefined;
  let text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (/<table[\s\S]*?<\/table>/i.test(text)) {
    text = text.replace(/<table[\s\S]*?<\/table>/gi, (tbl) => {
      const md = htmlTableToMarkdown(tbl);
      return md ? `\n${md}\n` : '\n';
    });
    text = decodeHtmlEntities(
      text
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
    );
  }
  text = convertTabBlocksToMarkdownTables(text);
  const cleaned = text.replace(/\n{3,}/g, '\n\n').trim();
  return cleaned || undefined;
}

function finalizeDraft(
  partial: Partial<ParsedQuestionDraft>,
  index: number,
  startingOrderNumber: number
): ParsedQuestionDraft | null {
  const rawPrompt = (partial.prompt || '').trim();
  const hasImage = Boolean(partial.imageUrl && partial.imageUrl.trim());
  if (!rawPrompt && !hasImage) return null;
  const prompt = rawPrompt || 'Perhatikan gambar berikut dengan saksama.';

  const options = (partial.options || []).filter((o) => o.text.trim().length > 0 || Boolean(o.imageUrl));
  const keysFromRaw = partial.correctOptionIds && partial.correctOptionIds.length > 0
    ? partial.correctOptionIds
    : partial.correctOptionId
      ? [partial.correctOptionId]
      : [];

  const hasCategoryEntries = keysFromRaw.some((k) => k.includes(':'));
  const qType =
    partial.type ||
    normalizeQuestionType(undefined, options.length > 0, keysFromRaw.length > 1, hasCategoryEntries);
  const warnings: string[] = [];

  const isTextAnswerType = qType === 'essay' || qType === 'isian';

  if (!isTextAnswerType && options.length < 2) {
    warnings.push(
      qType === 'pgk_kategori'
        ? 'Daftar pernyataan untuk PG Kompleks Kategori kurang dari 2 baris.'
        : 'Opsi pilihan jawaban kurang dari 2.'
    );
  }
  if (qType === 'pg' && keysFromRaw.length === 0) {
    warnings.push('Kunci jawaban PG belum terdeteksi (default ke A jika tidak dipilih).');
  }
  if (qType === 'pgk' && keysFromRaw.length < 1) {
    warnings.push('Kunci jawaban PG Kompleks MCMA belum terdeteksi.');
  }
  if (qType === 'isian' && (!partial.essayKeywords || partial.essayKeywords.length === 0) && !partial.essaySampleAnswer) {
    warnings.push('Kunci jawaban isian singkat kosong; harap lengkapi kunci jawaban.');
  }
  if (qType === 'essay' && (!partial.essayKeywords || partial.essayKeywords.length === 0)) {
    warnings.push('Kata kunci rubrik uraian kosong; penilaian otomatis akan memakai skor minimal sampai dilengkapi.');
  }

  const defaultCategoryLabels: [string, string] = partial.categoryLabels || ['Sesuai', 'Tidak Sesuai'];

  const normalizedOptions = isTextAnswerType
    ? []
    : options.length > 0
      ? options.map((opt, idx) =>
          qType === 'pgk_kategori' && idx === 0
            ? { ...opt, categoryPair: defaultCategoryLabels }
            : opt
        )
      : qType === 'pgk_kategori'
        ? [
            { id: 'opt-a', label: 'A', text: 'Pernyataan 1', categoryPair: defaultCategoryLabels },
            { id: 'opt-b', label: 'B', text: 'Pernyataan 2' },
          ]
        : [
            { id: 'opt-a', label: 'A', text: 'Pilihan A' },
            { id: 'opt-b', label: 'B', text: 'Pilihan B' },
            { id: 'opt-c', label: 'C', text: 'Pilihan C' },
            { id: 'opt-d', label: 'D', text: 'Pilihan D' },
          ];

  const validOptionIds = new Set(normalizedOptions.map((o) => o.id));
  const filteredKeys = keysFromRaw.filter((id) => validOptionIds.has(id));

  let categoryKeys: string[] = [];
  if (qType === 'pgk_kategori') {
    const keyMap = new Map<string, 'A' | 'B'>();
    for (const entry of keysFromRaw) {
      const [idPart, sidePart] = String(entry).split(':');
      if (validOptionIds.has(idPart) && (sidePart === 'A' || sidePart === 'B')) {
        keyMap.set(idPart, sidePart);
      } else if (validOptionIds.has(idPart)) {
        keyMap.set(idPart, 'A');
      }
    }
    if (keyMap.size === 0) {
      warnings.push('Kunci kategori tiap pernyataan belum terdeteksi (default ke kategori pertama).');
    }
    categoryKeys = normalizedOptions.map((opt) => `${opt.id}:${keyMap.get(opt.id) || 'A'}`);
  }

  const parsedIsianKeywords =
    qType === 'isian'
      ? partial.essayKeywords && partial.essayKeywords.length > 0
        ? partial.essayKeywords
        : partial.essaySampleAnswer
          ? partial.essaySampleAnswer
              .split(/[,;]+/)
              .map((k) => k.trim())
              .filter(Boolean)
          : []
      : [];

  return {
    tempId: `imp-${Date.now()}-${index}`,
    orderNumber: partial.orderNumber && partial.orderNumber > 0 ? partial.orderNumber : startingOrderNumber + index,
    type: qType,
    domain: partial.domain || 'Literasi Membaca',
    cognitiveLevel: partial.cognitiveLevel || 'L2 Penerapan',
    stimulusTitle: partial.stimulusTitle?.trim() || undefined,
    stimulusPassage: normalizeStimulusPassage(partial.stimulusPassage),
    imageUrl: partial.imageUrl?.trim() || undefined,
    imageCaption: partial.imageCaption?.trim() || undefined,
    videoUrl: partial.videoUrl?.trim() || undefined,
    videoCaption: partial.videoCaption?.trim() || undefined,
    prompt,
    options: normalizedOptions,
    categoryLabels: qType === 'pgk_kategori' ? defaultCategoryLabels : undefined,
    correctOptionId: qType === 'pg' ? filteredKeys[0] || normalizedOptions[0]?.id : undefined,
    correctOptionIds:
      qType === 'pgk' ? filteredKeys : qType === 'pgk_kategori' ? categoryKeys : [],
    essayKeywords:
      qType === 'essay'
        ? partial.essayKeywords || []
        : qType === 'isian'
          ? parsedIsianKeywords
          : [],
    essaySampleAnswer:
      qType === 'essay' || qType === 'isian'
        ? partial.essaySampleAnswer?.trim() || parsedIsianKeywords[0]?.split('|')[0]?.trim() || undefined
        : undefined,
    maxPoints: partial.maxPoints && partial.maxPoints > 0 ? partial.maxPoints : qType === 'essay' ? 20 : 10,
    warnings,
  };
}

function getColumnValue(row: Record<string, unknown>, aliases: string[]): string {
  const entries = Object.entries(row);
  for (const alias of aliases) {
    const found = entries.find(
      ([k]) => k.trim().toLowerCase().replace(/[\s_-]+/g, '') === alias.toLowerCase().replace(/[\s_-]+/g, '')
    );
    if (found && found[1] !== undefined && found[1] !== null && String(found[1]).trim() !== '') {
      return String(found[1]).trim();
    }
  }
  return '';
}

function parseTabularRows(
  rows: Record<string, unknown>[],
  startingOrderNumber: number
): ParsedQuestionDraft[] {
  const drafts: ParsedQuestionDraft[] = [];

  rows.forEach((row) => {
    const prompt = getColumnValue(row, [
      'pertanyaan',
      'soal',
      'pokoksoal',
      'prompt',
      'question',
      'tekssoal',
    ]);
    const rowImageUrl = getColumnValue(row, ['gambar', 'urlgambar', 'image', 'imageurl']);
    if (!prompt && !rowImageUrl) return;

    const optA = getColumnValue(row, ['opsia', 'pernyataana', 'pernyataan1', 'pilihan_a', 'pilihana', 'a', 'optiona']);
    const optB = getColumnValue(row, ['opsib', 'pernyataanb', 'pernyataan2', 'pilihan_b', 'pilihanb', 'b', 'optionb']);
    const optC = getColumnValue(row, ['opsic', 'pernyataanc', 'pernyataan3', 'pilihan_c', 'pilihanc', 'c', 'optionc']);
    const optD = getColumnValue(row, ['opsid', 'pernyataand', 'pernyataan4', 'pilihan_d', 'pilihand', 'd', 'optiond']);
    const optE = getColumnValue(row, ['opsie', 'pernyataane', 'pernyataan5', 'pilihan_e', 'pilihane', 'e', 'optione']);

    const imgA = getColumnValue(row, ['gambara', 'opsia_gambar', 'imagea']);
    const imgB = getColumnValue(row, ['gambarb', 'opsib_gambar', 'imageb']);
    const imgC = getColumnValue(row, ['gambarc', 'opsic_gambar', 'imagec']);
    const imgD = getColumnValue(row, ['gambard', 'opsid_gambar', 'imaged']);
    const imgE = getColumnValue(row, ['gambare', 'opsie_gambar', 'imagee']);

    const options: QuestionOption[] = [];
    if (optA || imgA) options.push({ id: 'opt-a', label: 'A', text: optA || 'Pilihan A', ...(imgA ? { imageUrl: imgA } : {}) });
    if (optB || imgB) options.push({ id: 'opt-b', label: 'B', text: optB || 'Pilihan B', ...(imgB ? { imageUrl: imgB } : {}) });
    if (optC || imgC) options.push({ id: 'opt-c', label: 'C', text: optC || 'Pilihan C', ...(imgC ? { imageUrl: imgC } : {}) });
    if (optD || imgD) options.push({ id: 'opt-d', label: 'D', text: optD || 'Pilihan D', ...(imgD ? { imageUrl: imgD } : {}) });
    if (optE || imgE) options.push({ id: 'opt-e', label: 'E', text: optE || 'Pilihan E', ...(imgE ? { imageUrl: imgE } : {}) });

    const keyRaw = getColumnValue(row, ['kunci', 'kuncijawaban', 'jawaban', 'answer', 'key']);
    const categoryLabelRaw = getColumnValue(row, ['labelkategori', 'kategori', 'categorylabels']);
    const typeRaw = getColumnValue(row, ['tipe', 'model', 'jenis', 'type', 'modelsoal']);
    const letterKeys = parseAnswerLetters(keyRaw);
    const hasCategoryHint = Boolean(categoryLabelRaw) || /[:=]|sesuai|benar\s*[,;/-]\s*salah/i.test(keyRaw);
    const qType = normalizeQuestionType(typeRaw, options.length > 0, letterKeys.length > 1, hasCategoryHint);

    const categoryLabels =
      qType === 'pgk_kategori'
        ? parseCategoryLabels(categoryLabelRaw || typeRaw, keyRaw)
        : undefined;

    const categoryKeys =
      qType === 'pgk_kategori' && categoryLabels
        ? parseCategoryAnswerEntries(keyRaw, options, categoryLabels)
        : [];

    const keywordsRaw = getColumnValue(row, [
      'katakunci',
      'katakunciesai',
      'katakuncijawaban',
      'rubrik',
      'keywords',
      'essaykeywords',
    ]);
    const sampleRaw = getColumnValue(row, [
      'jawabanideal',
      'referensiesai',
      'sampleanswer',
      'essaysampleanswer',
    ]);

    const effectiveKeywordSource =
      qType === 'isian' ? keywordsRaw || keyRaw || sampleRaw : keywordsRaw;
    const essayKeywords = effectiveKeywordSource
      ? effectiveKeywordSource
          .split(/[,;]+/)
          .map((k) => k.trim())
          .filter(Boolean)
      : [];

    const orderNumRaw = Number(getColumnValue(row, ['no', 'nomor', 'nomorsoal', 'ordernumber']));
    const maxPointsRaw = Number(getColumnValue(row, ['poin', 'bobot', 'bobotpoin', 'skor', 'maxpoints']));

    const draft = finalizeDraft(
      {
        orderNumber: Number.isFinite(orderNumRaw) && orderNumRaw > 0 ? orderNumRaw : undefined,
        type: qType,
        domain: normalizeDomain(getColumnValue(row, ['domain', 'materi', 'aspek'])),
        cognitiveLevel: normalizeCognitiveLevel(
          getColumnValue(row, ['level', 'levelkognitif', 'kognitif', 'cognitivelevel'])
        ),
        stimulusTitle: getColumnValue(row, ['judulstimulus', 'judulwacana', 'stimulustitle']),
        stimulusPassage: getColumnValue(row, ['stimulus', 'wacana', 'bacaan', 'stimuluspassage']),
        imageUrl: rowImageUrl,
        imageCaption: getColumnValue(row, ['keterangangambar', 'captiongambar', 'imagecaption']),
        videoUrl: getColumnValue(row, ['video', 'urlvideo', 'videourl']),
        videoCaption: getColumnValue(row, ['keteranganvideo', 'captionvideo', 'videocaption']),
        prompt,
        options,
        categoryLabels,
        correctOptionId: qType === 'pg' ? letterKeys[0] : undefined,
        correctOptionIds: qType === 'pgk_kategori' ? categoryKeys : letterKeys,
        essayKeywords,
        essaySampleAnswer: sampleRaw || (qType === 'isian' ? keyRaw || essayKeywords[0]?.split('|')[0] : ''),
        maxPoints: Number.isFinite(maxPointsRaw) && maxPointsRaw > 0 ? maxPointsRaw : undefined,
      },
      drafts.length,
      startingOrderNumber
    );

    if (draft) drafts.push(draft);
  });

  return drafts;
}

export function parseStructuredText(
  rawText: string,
  startingOrderNumber = 1
): ParsedQuestionDraft[] {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) return [];

  // Split into question blocks using --- / === or numbered lines (1. / Soal 1: / [SOAL 1])
  const lines = normalized.split('\n');
  const blocks: string[][] = [];
  let currentBlock: string[] = [];

  const isSeparator = (line: string) => /^[-=]{3,}\s*$/.test(line.trim());
  const isNewQuestionMarker = (line: string) => {
    const trimmed = line.trim();
    if (/^\[SOAL(?:\s+\d+)?\]$/i.test(trimmed)) return true;
    if (/^(?:SOAL|NO\.?)\s*\d+\s*[:.)-]/i.test(trimmed)) return true;
    // Numbered line like "1. Teks..." when currentBlock already has options/kunci/prompt
    if (/^\d{1,3}[.)]\s+/.test(trimmed)) {
      const blockText = currentBlock.join('\n');
      const hasContent =
        /\n\s*[A-Ea-e][.)]\s+/.test(blockText) ||
        /^(?:Kunci|Jawaban|Pertanyaan)\s*:/im.test(blockText);
      if (currentBlock.length === 0 || hasContent) return true;
    }
    return false;
  };

  for (const line of lines) {
    if (isSeparator(line)) {
      if (currentBlock.some((l) => l.trim().length > 0)) {
        blocks.push(currentBlock);
        currentBlock = [];
      }
      continue;
    }
    if (isNewQuestionMarker(line) && currentBlock.some((l) => l.trim().length > 0)) {
      blocks.push(currentBlock);
      currentBlock = [line];
      continue;
    }
    currentBlock.push(line);
  }
  if (currentBlock.some((l) => l.trim().length > 0)) {
    blocks.push(currentBlock);
  }

  const drafts: ParsedQuestionDraft[] = [];

  blocks.forEach((blockLines) => {
    const partial: Partial<ParsedQuestionDraft> = {
      options: [],
      correctOptionIds: [],
      essayKeywords: [],
    };
    const bodyLines: string[] = [];
    let activeMultilineField: 'stimulus' | 'prompt' | 'sample' | null = null;

    let rawKeyLine = '';
    const inlineCategoryMarks: { optId: string; rawVal: string }[] = [];

    for (const rawLine of blockLines) {
      const lineWithTabs = rawLine.replace(/^ +| +$/g, '');
      const line = lineWithTabs.trim();
      if (!line) {
        if (activeMultilineField === 'stimulus' && partial.stimulusPassage) {
          partial.stimulusPassage += '\n';
        }
        continue;
      }

      if (/^\[SOAL(?:\s+\d+)?\]$/i.test(line)) {
        const m = line.match(/\d+/);
        if (m) partial.orderNumber = Number(m[0]);
        activeMultilineField = null;
        continue;
      }

      const isPipeTableLine = line.startsWith('|');

      // Check metadata tag lines (skip pipe-table rows)
      const tagMatch = !isPipeTableLine
        ? line.match(
            /^(Tipe|Model|Jenis|Label\s*Kategori|Kategori|Domain|Materi|Level|Kognitif|Poin|Bobot|Skor|Judul\s*Stimulus|Stimulus|Wacana|Bacaan|Gambar|Keterangan\s*Gambar|Video|Keterangan\s*Video|Pertanyaan|Soal|Kunci(?:\s*Jawaban)?|Jawaban(?:\s*Benar)?|Kata\s*Kunci(?:\s*Esai)?|Rubrik|Jawaban\s*Ideal)\s*:\s*(.*)$/i
          )
        : null;

      if (tagMatch) {
        const key = tagMatch[1].toLowerCase().replace(/\s+/g, '');
        const val = tagMatch[2].trim();
        activeMultilineField = null;

        if (key === 'tipe' || key === 'model' || key === 'jenis') {
          partial.type = normalizeQuestionType(val);
          if (partial.type === 'pgk_kategori' && !partial.categoryLabels) {
            partial.categoryLabels = parseCategoryLabels(val);
          }
        } else if (key === 'labelkategori' || key === 'kategori') {
          partial.categoryLabels = parseCategoryLabels(val);
        } else if (key === 'domain' || key === 'materi') {
          partial.domain = normalizeDomain(val);
        } else if (key === 'level' || key === 'kognitif') {
          partial.cognitiveLevel = normalizeCognitiveLevel(val);
        } else if (key === 'poin' || key === 'bobot' || key === 'skor') {
          const num = Number(val.replace(/[^\d.]/g, ''));
          if (num > 0) partial.maxPoints = num;
        } else if (key === 'judulstimulus') {
          partial.stimulusTitle = val;
        } else if (key === 'stimulus' || key === 'wacana' || key === 'bacaan') {
          partial.stimulusPassage = val;
          activeMultilineField = 'stimulus';
        } else if (key === 'gambar') {
          if (!partial.imageUrl) partial.imageUrl = val;
        } else if (key === 'keterangangambar') {
          partial.imageCaption = val;
        } else if (key === 'video') {
          partial.videoUrl = val;
        } else if (key === 'keteranganvideo') {
          partial.videoCaption = val;
        } else if (key === 'pertanyaan' || key === 'soal') {
          const numPrefix = tagMatch[0].match(/^Soal\s+(\d+)\s*:/i);
          if (numPrefix) partial.orderNumber = Number(numPrefix[1]);
          partial.prompt = val;
          activeMultilineField = 'prompt';
        } else if (key === 'kunci' || key === 'kuncijawaban' || key === 'jawaban' || key === 'jawabanbenar') {
          rawKeyLine = val;
          if (partial.type === 'isian') {
            partial.essayKeywords = val
              .split(/[,;]+/)
              .map((k) => k.trim())
              .filter(Boolean);
            partial.essaySampleAnswer = partial.essayKeywords[0]?.split('|')[0]?.trim() || val;
          } else {
            const keys = parseAnswerLetters(val);
            if (keys.length > 0) {
              partial.correctOptionIds = keys;
              partial.correctOptionId = keys[0];
            } else if (val && !partial.essaySampleAnswer) {
              partial.essaySampleAnswer = val;
            }
          }
        } else if (key === 'katakunci' || key === 'katakunciesai' || key === 'rubrik') {
          partial.essayKeywords = val
            .split(/[,;]+/)
            .map((k) => k.trim())
            .filter(Boolean);
        } else if (key === 'jawabanideal') {
          partial.essaySampleAnswer = val;
          activeMultilineField = 'sample';
        }
        continue;
      }

      // Check option / statement line: A. Text / A) Text / (A) Text
      const optMatch = !isPipeTableLine ? line.match(/^\(?([A-E])\)?[.)]\s+(.+)$/i) : null;
      if (optMatch) {
        activeMultilineField = null;
        const letter = optMatch[1].toUpperCase();
        let text = optMatch[2].trim();
        let optImageUrl: string | undefined;
        const imgTagMatch = text.match(/\[IMG:([^\]]+)\]/i);
        if (imgTagMatch) {
          optImageUrl = imgTagMatch[1].trim();
          text = text.replace(imgTagMatch[0], '').trim();
        }
        const optId = `opt-${letter.toLowerCase()}`;

        // Support inline category markers like [Sesuai] / [Tidak Sesuai] / [Benar] / [Salah]
        const catInlineMatch = text.match(/\[(Sesuai|Tidak Sesuai|Benar|Salah|Setuju|Tidak Setuju|Ya|Tidak)\]/i);
        if (catInlineMatch && partial.type === 'pgk_kategori') {
          inlineCategoryMarks.push({ optId, rawVal: catInlineMatch[1] });
          text = text.replace(catInlineMatch[0], '').trim();
        } else {
          // Support inline correct marker like "*Teks benar" or "[BENAR]" or "(Kunci)"
          const isInlineCorrect =
            /\*$/.test(text) ||
            /^\*/.test(text) ||
            /\[BENAR\]|\(BENAR\)|\[KUNCI\]/i.test(text);
          if (isInlineCorrect) {
            text = text
              .replace(/^\*|\*$/g, '')
              .replace(/\[BENAR\]|\(BENAR\)|\[KUNCI\]/gi, '')
              .trim();
            partial.correctOptionIds = Array.from(
              new Set([...(partial.correctOptionIds || []), optId])
            );
            if (!partial.correctOptionId) partial.correctOptionId = optId;
          }
        }
        partial.options!.push({
          id: optId,
          label: letter,
          text: text || (optImageUrl ? `Pilihan ${letter}` : ''),
          ...(optImageUrl ? { imageUrl: optImageUrl } : {}),
        });
        continue;
      }

      // Check numbered header like "1. Teks pertanyaan..."
      const numHeader = !isPipeTableLine
        ? line.match(/^(?:SOAL\s+|NO\.?\s*)?(\d{1,3})[.):-]\s*(.*)$/i)
        : null;
      if (numHeader && !partial.prompt && bodyLines.length === 0) {
        partial.orderNumber = Number(numHeader[1]);
        if (numHeader[2].trim()) {
          bodyLines.push(numHeader[2].trim());
        }
        continue;
      }

      if (activeMultilineField === 'stimulus') {
        partial.stimulusPassage = `${partial.stimulusPassage ? `${partial.stimulusPassage}\n` : ''}${lineWithTabs}`;
      } else if (activeMultilineField === 'prompt') {
        partial.prompt = `${partial.prompt ? `${partial.prompt} ` : ''}${line}`;
      } else if (activeMultilineField === 'sample') {
        partial.essaySampleAnswer = `${partial.essaySampleAnswer ? `${partial.essaySampleAnswer} ` : ''}${line}`;
      } else {
        bodyLines.push(lineWithTabs);
      }
    }

    if (!partial.prompt && bodyLines.length > 0) {
      let lastTableLineIdx = -1;
      for (let i = 0; i < bodyLines.length; i++) {
        const t = bodyLines[i].trim();
        if (t.startsWith('|') || bodyLines[i].includes('\t')) {
          lastTableLineIdx = i;
        }
      }
      if (lastTableLineIdx >= 0 && !partial.stimulusPassage) {
        const stimulusPart = bodyLines.slice(0, lastTableLineIdx + 1).join('\n');
        const promptPart = bodyLines.slice(lastTableLineIdx + 1).join(' ').trim();
        partial.stimulusPassage = stimulusPart;
        partial.prompt = promptPart || 'Perhatikan tabel stimulus di atas dengan saksama.';
      } else {
        partial.prompt = bodyLines.join(' ');
      }
    } else if (partial.prompt && bodyLines.length > 0 && !partial.stimulusPassage) {
      // If both bodyLines and Pertanyaan: tag exist, treat preceding bodyLines as stimulus
      partial.stimulusPassage = bodyLines.join('\n');
    }

    if (partial.type === 'pgk_kategori') {
      const labels = partial.categoryLabels || parseCategoryLabels(undefined, rawKeyLine);
      partial.categoryLabels = labels;
      if (rawKeyLine) {
        partial.correctOptionIds = parseCategoryAnswerEntries(
          rawKeyLine,
          partial.options || [],
          labels
        );
      } else if (inlineCategoryMarks.length > 0) {
        partial.correctOptionIds = inlineCategoryMarks
          .map((m) => {
            const side = resolveCategorySide(m.rawVal, labels);
            return side ? `${m.optId}:${side}` : null;
          })
          .filter((x): x is string => Boolean(x));
      }
    }

    const draft = finalizeDraft(partial, drafts.length, startingOrderNumber);
    if (draft) drafts.push(draft);
  });

  return drafts;
}

function extractTablesFromHtml(html: string): {
  tabularRows: Record<string, unknown>[];
  remainingHtml: string;
} {
  const tabularRows: Record<string, unknown>[] = [];
  const remainingHtml = html.replace(/<table[\s\S]*?<\/table>/gi, (tableHtml) => {
    const rowMatches = [...tableHtml.matchAll(/<tr[\s\S]*?<\/tr>/gi)];
    if (rowMatches.length === 0) return '\n';

    const matrix = rowMatches.map((r) =>
      [...r[0].matchAll(/<t[hd][\s\S]*?<\/t[hd]>/gi)].map((cell) =>
        stripTagsPreservingNewlines(cell[0])
      )
    );
    const headers = (matrix[0] || []).map((h) => h.replace(/\s+/g, ' ').trim());
    const headerJoined = headers.join(' ').toLowerCase();
    const looksLikeQuestionTable =
      rowMatches.length >= 2 &&
      (headerJoined.includes('pertanyaan') || headerJoined.includes('soal')) &&
      (headerJoined.includes('kunci') ||
        headerJoined.includes('tipe') ||
        headerJoined.includes('opsi') ||
        headerJoined.includes('a'));

    if (!looksLikeQuestionTable) {
      const mdTable = htmlTableToMarkdown(tableHtml);
      return mdTable ? `\n${mdTable}\n` : '\n';
    }

    for (let i = 1; i < matrix.length; i++) {
      const cells = matrix[i];
      const obj: Record<string, unknown> = {};
      headers.forEach((h, colIdx) => {
        if (h) obj[h] = cells[colIdx] || '';
      });
      tabularRows.push(obj);
    }
    return '\n';
  });

  return { tabularRows, remainingHtml };
}

export async function parseQuestionsDocument(params: {
  fileName: string;
  buffer: Buffer;
  startingOrderNumber: number;
  onSaveEmbeddedImage: (base64: string, mimeType: string) => Promise<string>;
}): Promise<ParseDocumentResult> {
  const { fileName, buffer, startingOrderNumber, onSaveEmbeddedImage } = params;
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  let embeddedImagesCount = 0;

  if (ext === 'json') {
    const raw = JSON.parse(buffer.toString('utf8'));
    const list: Record<string, unknown>[] = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.questions)
        ? raw.questions
        : [];
    const drafts: ParsedQuestionDraft[] = [];
    list.forEach((item) => {
      const optionsRaw = Array.isArray(item.options) ? item.options : [];
      const options: QuestionOption[] = optionsRaw.map((o: any, idx: number) => ({
        id: String(o.id || `opt-${String.fromCharCode(97 + idx)}`),
        label: String(o.label || String.fromCharCode(65 + idx)),
        text: String(o.text || ''),
        ...(o.imageUrl ? { imageUrl: String(o.imageUrl) } : {}),
      }));
      const qType = normalizeQuestionType(String(item.type || ''), options.length > 0);
      const draft = finalizeDraft(
        {
          orderNumber: Number(item.orderNumber || 0) || undefined,
          type: qType,
          domain: normalizeDomain(String(item.domain || '')),
          cognitiveLevel: normalizeCognitiveLevel(String(item.cognitiveLevel || '')),
          stimulusTitle: item.stimulusTitle ? String(item.stimulusTitle) : undefined,
          stimulusPassage: item.stimulusPassage ? String(item.stimulusPassage) : undefined,
          imageUrl: item.imageUrl ? String(item.imageUrl) : undefined,
          imageCaption: item.imageCaption ? String(item.imageCaption) : undefined,
          videoUrl: item.videoUrl ? String(item.videoUrl) : undefined,
          videoCaption: item.videoCaption ? String(item.videoCaption) : undefined,
          prompt: String(item.prompt || ''),
          options,
          categoryLabels:
            Array.isArray(item.categoryLabels) && item.categoryLabels.length === 2
              ? [String(item.categoryLabels[0]), String(item.categoryLabels[1])]
              : undefined,
          correctOptionId: item.correctOptionId ? String(item.correctOptionId) : undefined,
          correctOptionIds: Array.isArray(item.correctOptionIds)
            ? item.correctOptionIds.map(String)
            : [],
          essayKeywords: Array.isArray(item.essayKeywords)
            ? item.essayKeywords.map(String)
            : [],
          essaySampleAnswer: item.essaySampleAnswer ? String(item.essaySampleAnswer) : undefined,
          maxPoints: Number(item.maxPoints || 0) || undefined,
        },
        drafts.length,
        startingOrderNumber
      );
      if (draft) drafts.push(draft);
    });

    return {
      format: 'JSON',
      questions: drafts,
      embeddedImagesCount,
      summary: summarizeParsedDrafts(drafts),
    };
  }

  if (ext === 'xlsx' || ext === 'xls' || ext === 'csv' || ext === 'ods') {
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const firstSheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[firstSheetName];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
    const drafts = parseTabularRows(rows, startingOrderNumber);
    return {
      format: ext.toUpperCase(),
      questions: drafts,
      embeddedImagesCount,
      summary: summarizeParsedDrafts(drafts),
    };
  }

  if (ext === 'docx') {
    const result = await mammoth.convertToHtml(
      { buffer },
      {
        convertImage: mammoth.images.imgElement(async (image) => {
          const base64 = await image.read('base64');
          const url = await onSaveEmbeddedImage(base64, image.contentType || 'image/png');
          embeddedImagesCount += 1;
          return { src: url };
        }),
      }
    );

    const { tabularRows, remainingHtml } = extractTablesFromHtml(result.value);
    const tableDrafts =
      tabularRows.length > 0 ? parseTabularRows(tabularRows, startingOrderNumber) : [];

    // Convert remaining HTML to structured text lines preserving embedded image URLs
    const textWithImgMarkers = remainingHtml
      .replace(/<img[^>]+src="([^"]+)"[^>]*>/gi, '\nGambar: $1\n')
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '');

    const cleanText = decodeHtmlEntities(textWithImgMarkers);
    const textDrafts = parseStructuredText(
      cleanText,
      startingOrderNumber + tableDrafts.length
    );

    const drafts = [...tableDrafts, ...textDrafts];
    return {
      format: 'DOCX',
      questions: drafts,
      embeddedImagesCount,
      summary: summarizeParsedDrafts(drafts),
    };
  }

  // Fallback: TXT / MD plain text
  const rawText = buffer.toString('utf8');
  const drafts = parseStructuredText(rawText, startingOrderNumber);
  return {
    format: ext ? ext.toUpperCase() : 'TXT',
    questions: drafts,
    embeddedImagesCount,
    summary: summarizeParsedDrafts(drafts),
  };
}

export function convertDraftToQuestion(
  draft: ParsedQuestionDraft,
  meta: {
    assessmentId: string;
    authorId: string;
    authorName: string;
  },
  idx: number
): Question {
  const isTextAnswerType = draft.type === 'essay' || draft.type === 'isian';
  return {
    id: `q-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
    assessmentId: meta.assessmentId,
    orderNumber: Number(draft.orderNumber),
    type: draft.type,
    domain: draft.domain,
    cognitiveLevel: draft.cognitiveLevel,
    stimulusTitle: draft.stimulusTitle,
    stimulusPassage: draft.stimulusPassage,
    imageUrl: draft.imageUrl,
    imageCaption: draft.imageCaption,
    videoUrl: draft.videoUrl,
    videoCaption: draft.videoCaption,
    prompt: draft.prompt,
    options: isTextAnswerType ? [] : draft.options,
    categoryLabels: draft.type === 'pgk_kategori' ? draft.categoryLabels || ['Sesuai', 'Tidak Sesuai'] : undefined,
    correctOptionId: draft.type === 'pg' ? draft.correctOptionId : undefined,
    correctOptionIds:
      draft.type === 'pgk' || draft.type === 'pgk_kategori' ? draft.correctOptionIds || [] : [],
    essayKeywords: isTextAnswerType ? draft.essayKeywords || [] : [],
    essaySampleAnswer: isTextAnswerType ? draft.essaySampleAnswer : undefined,
    maxPoints: Number(draft.maxPoints || 10),
    authorId: meta.authorId,
    authorName: meta.authorName,
  };
}

const TEMPLATE_ROWS = [
  {
    No: 1,
    Tipe: 'PG',
    'Label Kategori': '',
    Domain: 'Literasi Membaca',
    Level: 'L2 Penerapan',
    Poin: 15,
    'Judul Stimulus': 'Gerakan Sedekah Sampah Madrasah',
    Stimulus:
      'Setiap hari Jumat, siswa MI Ma\'arif Al Ihsan Soborejo mengumpulkan botol plastik bersih ke Bank Sampah Madrasah untuk didaur ulang dan hasilnya disalurkan ke kas sosial kelas.',
    Pertanyaan: 'Apa manfaat utama dari kegiatan Bank Sampah Madrasah pada bacaan tersebut?',
    'Opsi A': 'Menambah jumlah sampah plastik di halaman sekolah.',
    'Opsi B': 'Menjaga kebersihan lingkungan sekaligus melatih kepedulian sosial siswa.',
    'Opsi C': 'Menggantikan seluruh pelajaran Ilmu Pengetahuan Alam.',
    'Opsi D': 'Mengharuskan siswa membeli botol plastik setiap hari.',
    Kunci: 'B',
    'Kata Kunci': '',
    'Jawaban Ideal': '',
    Gambar: '',
    Video: '',
  },
  {
    No: 2,
    Tipe: 'PGK_MCMA',
    'Label Kategori': '',
    Domain: 'Numerasi',
    Level: 'L3 Penalaran',
    Poin: 20,
    'Judul Stimulus': 'Pengadaan Rak Buku Perpustakaan',
    Stimulus:
      'Perpustakaan madrasah memiliki 3 rak baru. Setiap rak terdiri atas 4 susun, dan setiap susun dapat memuat 18 buku bacaan.',
    Pertanyaan:
      'Pilihlah DUA pernyataan yang BENAR berdasarkan data kapasitas rak buku tersebut! (PG Kompleks MCMA)',
    'Opsi A': 'Total kapasitas seluruh rak baru adalah 216 buku.',
    'Opsi B': 'Satu rak buku dapat menampung maksimal 72 buku.',
    'Opsi C': 'Dua rak buku hanya menampung 120 buku.',
    'Opsi D': 'Jika tersedia 200 buku, masih ada sisa 20 tempat kosong.',
    Kunci: 'A, B',
    'Kata Kunci': '',
    'Jawaban Ideal': '',
    Gambar: '',
    Video: '',
  },
  {
    No: 3,
    Tipe: 'PGK_KATEGORI',
    'Label Kategori': 'Sesuai | Tidak Sesuai',
    Domain: 'Literasi Sains',
    Level: 'L2 Penerapan',
    Poin: 20,
    'Judul Stimulus': 'Penghematan Air Bersih di Lingkungan Madrasah',
    Stimulus:
      'Untuk menjaga ketersediaan air bersih, siswa diimbau menutup keran air setelah berwudhu, menampung air hujan untuk menyiram tanaman, serta tidak membuang limbah ke saluran air.',
    Pertanyaan:
      'Tentukan apakah setiap pernyataan di bawah ini Sesuai atau Tidak Sesuai dengan teks bacaan!',
    'Opsi A': 'Menutup keran air setelah berwudhu membantu menghemat air bersih.',
    'Opsi B': 'Air hujan sebaiknya langsung dibuang agar halaman selalu kering.',
    'Opsi C': 'Menjaga kebersihan saluran air mendukung pelestarian lingkungan madrasah.',
    'Opsi D': '',
    Kunci: 'A:Sesuai, B:Tidak Sesuai, C:Sesuai',
    'Kata Kunci': '',
    'Jawaban Ideal': '',
    Gambar: '',
    Video: '',
  },
  {
    No: 4,
    Tipe: 'PGK_KATEGORI',
    'Label Kategori': 'Benar | Salah',
    Domain: 'Numerasi',
    Level: 'L2 Penerapan',
    Poin: 20,
    'Judul Stimulus': 'Jadwal Piket Kebersihan Kelas 5',
    Stimulus:
      'Jumlah siswa kelas 5 adalah 24 anak yang dibagi sama rata ke dalam 6 kelompok piket harian dari hari Senin hingga Sabtu seperti pada tabel berikut:\n| Hari | Kelompok Piket | Jumlah Anggota |\n| --- | --- | --- |\n| Senin - Selasa | Kelompok 1 & 2 | 8 siswa (4 per kelompok) |\n| Rabu - Kamis | Kelompok 3 & 4 | 8 siswa (4 per kelompok) |\n| Jumat - Sabtu | Kelompok 5 & 6 | 8 siswa (4 per kelompok) |',
    Pertanyaan:
      'Tentukan Benar atau Salah untuk masing-masing pernyataan mengenai kelompok piket pada tabel di atas!',
    'Opsi A': 'Setiap kelompok piket beranggotakan 4 siswa.',
    'Opsi B': 'Dalam satu minggu terdapat 5 kelompok piket.',
    'Opsi C': 'Dua kelompok piket berjumlah total 8 siswa.',
    'Opsi D': '',
    Kunci: 'A:Benar, B:Salah, C:Benar',
    'Kata Kunci': '',
    'Jawaban Ideal': '',
    Gambar: '',
    Video: '',
  },
  {
    No: 5,
    Tipe: 'ISIAN_SINGKAT',
    'Label Kategori': '',
    Domain: 'Numerasi',
    Level: 'L1 Pemahaman',
    Poin: 15,
    'Judul Stimulus': 'Kapasitas Satu Rak Buku',
    Stimulus:
      'Sebuah rak buku memiliki 4 susun tingkat. Setiap susun diisi penuh sebanyak 18 buah buku cerita.',
    Pertanyaan: 'Berapakah jumlah buku seluruhnya yang dapat dimuat pada 1 rak buku tersebut? (Tuliskan angka)',
    'Opsi A': '',
    'Opsi B': '',
    'Opsi C': '',
    'Opsi D': '',
    Kunci: '72 | tujuh puluh dua',
    'Kata Kunci': '72 | tujuh puluh dua',
    'Jawaban Ideal': '72',
    Gambar: '',
    Video: '',
  },
  {
    No: 6,
    Tipe: 'URAIAN',
    'Label Kategori': '',
    Domain: 'PAI & Akhlak',
    Level: 'L2 Penerapan',
    Poin: 25,
    'Judul Stimulus': 'Adab Kejujuran Saat Ujian',
    Stimulus:
      'Rasulullah SAW mengajarkan sifat shiddiq (jujur) dalam setiap perbuatan, termasuk ketika mengerjakan evaluasi belajar di madrasah.',
    Pertanyaan:
      'Jelaskan dua contoh penerapan sikap jujur saat mengikuti asesmen berbasis komputer dan manfaatnya bagi dirimu!',
    'Opsi A': '',
    'Opsi B': '',
    'Opsi C': '',
    'Opsi D': '',
    Kunci: '',
    'Kata Kunci': 'jujur|shiddiq, mandiri|tidak menyontek, percaya diri, berkah|amanah',
    'Jawaban Ideal':
      'Mengerjakan soal secara mandiri tanpa menyontek dan tidak membuka catatan terlarang sehingga hasil nilai mencerminkan kemampuan asli serta membawa keberkahan ilmu.',
    Gambar: '',
    Video: '',
  },
];

export function buildExcelTemplateBuffer(): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(TEMPLATE_ROWS);
  ws['!cols'] = [
    { wch: 5 },
    { wch: 15 },
    { wch: 22 },
    { wch: 18 },
    { wch: 15 },
    { wch: 6 },
    { wch: 28 },
    { wch: 45 },
    { wch: 45 },
    { wch: 30 },
    { wch: 30 },
    { wch: 30 },
    { wch: 30 },
    { wch: 32 },
    { wch: 35 },
    { wch: 40 },
    { wch: 25 },
    { wch: 25 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'Template_Soal');

  const guide = XLSX.utils.json_to_sheet([
    {
      Kolom: 'Tipe',
      Keterangan:
        'Isi salah satu: PG (Pilihan Ganda), PGK_MCMA (PG Kompleks MCMA / >1 jawaban benar), PGK_KATEGORI (PG Kompleks Kategori), ISIAN_SINGKAT (Isian Singkat), atau URAIAN (Esai Uraian).',
    },
    {
      Kolom: 'Label Kategori',
      Keterangan:
        'Khusus tipe PGK_KATEGORI: isi 2 label kolom dipisah | (contoh: "Sesuai | Tidak Sesuai" atau "Benar | Salah"). Kosongkan untuk tipe soal lain.',
    },
    {
      Kolom: 'Opsi A s.d. Opsi D',
      Keterangan:
        'Untuk PG & PGK_MCMA diisi pilihan jawaban. Untuk PGK_KATEGORI diisi daftar pernyataan (baris A, B, C, D). Kosongkan untuk ISIAN_SINGKAT dan URAIAN.',
    },
    {
      Kolom: 'Kunci',
      Keterangan:
        'PG: 1 huruf (mis. B). PGK_MCMA: pisah koma (mis. A, B). PGK_KATEGORI: pasangkan per huruf/nomor (mis. A:Sesuai, B:Tidak Sesuai, C:Sesuai atau A:Benar, B:Salah). ISIAN_SINGKAT: isi jawaban singkat tepat (gunakan | untuk variasi jawaban, mis. 72 | tujuh puluh dua).',
    },
    {
      Kolom: 'Kata Kunci',
      Keterangan:
        'Untuk URAIAN: pisahkan konsep dengan koma, gunakan | untuk sinonim. Untuk ISIAN_SINGKAT: alternatif jawaban (pisah koma untuk variasi lain, | untuk sinonim).',
    },
    {
      Kolom: 'Stimulus',
      Keterangan:
        'Mendukung paragraf teks maupun tabel! Untuk menyisipkan tabel di sel Excel, tekan Alt+Enter antarbaris dan gunakan format pipa: | Kolom 1 | Kolom 2 | diikuti baris pemisah | --- | --- | lalu baris data | Isi 1 | Isi 2 |.',
    },
    { Kolom: 'Domain', Keterangan: 'Literasi Membaca, Numerasi, Literasi Sains, atau PAI & Akhlak' },
    { Kolom: 'Level', Keterangan: 'L1 Pemahaman, L2 Penerapan, atau L3 Penalaran' },
    { Kolom: 'Gambar / Video', Keterangan: 'Opsional: isi URL gambar/MP4 dari Google Drive atau biarkan kosong.' },
  ]);
  guide['!cols'] = [{ wch: 22 }, { wch: 85 }];
  XLSX.utils.book_append_sheet(wb, guide, 'Panduan');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export function buildCsvTemplateString(): string {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(TEMPLATE_ROWS);
  XLSX.utils.book_append_sheet(wb, ws, 'Template_Soal');
  return '\uFEFF' + XLSX.utils.sheet_to_csv(ws);
}

export function buildTextTemplateString(): string {
  return `[SOAL 1]
Tipe: PG
Domain: Literasi Membaca
Level: L2 Penerapan
Poin: 15
Judul Stimulus: Gerakan Sedekah Sampah Madrasah
Stimulus: Setiap hari Jumat, siswa MI Ma'arif Al Ihsan Soborejo mengumpulkan botol plastik bersih ke Bank Sampah Madrasah untuk didaur ulang dan hasilnya disalurkan ke kas sosial kelas.
Pertanyaan: Apa manfaat utama dari kegiatan Bank Sampah Madrasah pada bacaan tersebut?
A. Menambah jumlah sampah plastik di halaman sekolah.
B. Menjaga kebersihan lingkungan sekaligus melatih kepedulian sosial siswa.
C. Menggantikan seluruh pelajaran Ilmu Pengetahuan Alam.
D. Mengharuskan siswa membeli botol plastik setiap hari.
Kunci: B

---

[SOAL 2]
Tipe: PGK MCMA
Domain: Numerasi
Level: L3 Penalaran
Poin: 20
Judul Stimulus: Pengadaan Rak Buku Perpustakaan
Stimulus: Perpustakaan madrasah memiliki 3 rak baru. Setiap rak terdiri atas 4 susun, dan setiap susun dapat memuat 18 buku bacaan.
Pertanyaan: Pilihlah DUA pernyataan yang BENAR berdasarkan data kapasitas rak buku tersebut!
A. Total kapasitas seluruh rak baru adalah 216 buku.
B. Satu rak buku dapat menampung maksimal 72 buku.
C. Dua rak buku hanya menampung 120 buku.
D. Jika tersedia 200 buku, masih ada sisa 20 tempat kosong.
Kunci: A, B

---

[SOAL 3]
Tipe: PGK Kategori
Kategori: Sesuai | Tidak Sesuai
Domain: Literasi Sains
Level: L2 Penerapan
Poin: 20
Judul Stimulus: Penghematan Air Bersih di Lingkungan Madrasah
Stimulus: Untuk menjaga ketersediaan air bersih, siswa diimbau menutup keran air setelah berwudhu, menampung air hujan untuk menyiram tanaman, serta tidak membuang limbah ke saluran air.
Pertanyaan: Tentukan apakah setiap pernyataan berikut Sesuai atau Tidak Sesuai dengan teks bacaan!
A. Menutup keran air setelah berwudhu membantu menghemat air bersih.
B. Air hujan sebaiknya langsung dibuang agar halaman selalu kering.
C. Menjaga kebersihan saluran air mendukung pelestarian lingkungan madrasah.
Kunci: A:Sesuai, B:Tidak Sesuai, C:Sesuai

---

[SOAL 4]
Tipe: PGK Kategori
Kategori: Benar | Salah
Domain: Numerasi
Level: L2 Penerapan
Poin: 20
Judul Stimulus: Jadwal Piket Kebersihan Kelas 5
Stimulus: Jumlah siswa kelas 5 adalah 24 anak yang dibagi sama rata ke dalam 6 kelompok piket harian dari hari Senin hingga Sabtu seperti pada tabel berikut:
| Hari | Kelompok Piket | Jumlah Anggota |
| --- | --- | --- |
| Senin - Selasa | Kelompok 1 & 2 | 8 siswa (4 per kelompok) |
| Rabu - Kamis | Kelompok 3 & 4 | 8 siswa (4 per kelompok) |
| Jumat - Sabtu | Kelompok 5 & 6 | 8 siswa (4 per kelompok) |
Pertanyaan: Tentukan Benar atau Salah untuk masing-masing pernyataan mengenai kelompok piket pada tabel di atas!
A. Setiap kelompok piket beranggotakan 4 siswa.
B. Dalam satu minggu terdapat 5 kelompok piket.
C. Dua kelompok piket berjumlah total 8 siswa.
Kunci: A:Benar, B:Salah, C:Benar

---

[SOAL 5]
Tipe: Isian Singkat
Domain: Numerasi
Level: L1 Pemahaman
Poin: 15
Judul Stimulus: Kapasitas Satu Rak Buku
Stimulus: Sebuah rak buku memiliki 4 susun tingkat. Setiap susun diisi penuh sebanyak 18 buah buku cerita.
Pertanyaan: Berapakah jumlah buku seluruhnya yang dapat dimuat pada 1 rak buku tersebut? (Tuliskan angka)
Kunci: 72 | tujuh puluh dua

---

[SOAL 6]
Tipe: Uraian
Domain: PAI & Akhlak
Level: L2 Penerapan
Poin: 25
Judul Stimulus: Adab Kejujuran Saat Ujian
Stimulus: Rasulullah SAW mengajarkan sifat shiddiq (jujur) dalam setiap perbuatan, termasuk ketika mengerjakan evaluasi belajar di madrasah.
Pertanyaan: Jelaskan dua contoh penerapan sikap jujur saat mengikuti asesmen berbasis komputer dan manfaatnya bagi dirimu!
Kata Kunci: jujur|shiddiq, mandiri|tidak menyontek, percaya diri, berkah|amanah
Jawaban Ideal: Mengerjakan soal secara mandiri tanpa menyontek dan tidak membuka catatan terlarang sehingga hasil nilai mencerminkan kemampuan asli serta membawa keberkahan ilmu.
`;
}

export type QuestionExportFormat = 'xlsx' | 'doc' | 'txt' | 'csv' | 'json';

export interface ExportAssessmentMeta {
  id: string;
  title: string;
  subject: string;
  gradeLevel: string;
  category?: string;
  token?: string;
  durationMinutes?: number;
  scheduledDate?: string;
  scheduleWindow?: string;
  assignedTeacherName?: string;
  status?: string;
}

export interface BuildQuestionsExportOptions {
  format: QuestionExportFormat;
  scopeTitle: string;
  schoolName?: string;
  isAllScope?: boolean;
  assessments: ExportAssessmentMeta[];
  questions: Question[];
  originUrl?: string;
}

export interface BuiltQuestionsExport {
  buffer: Buffer;
  mimeType: string;
  extension: QuestionExportFormat;
  totalQuestions: number;
}

function formatQuestionTypeForExport(type: QuestionType): string {
  switch (type) {
    case 'pg':
      return 'PG';
    case 'pgk':
      return 'PGK_MCMA';
    case 'pgk_kategori':
      return 'PGK_KATEGORI';
    case 'isian':
      return 'ISIAN_SINGKAT';
    case 'essay':
      return 'URAIAN';
    default:
      return 'PG';
  }
}

function formatQuestionTypeReadable(type: QuestionType): string {
  switch (type) {
    case 'pg':
      return 'Pilihan Ganda';
    case 'pgk':
      return 'PG Kompleks (MCMA)';
    case 'pgk_kategori':
      return 'PG Kompleks Kategori';
    case 'isian':
      return 'Isian Singkat';
    case 'essay':
      return 'Uraian';
    default:
      return 'Pilihan Ganda';
  }
}

function getExportCategoryLabels(q: Question): [string, string] {
  if (q.categoryLabels && q.categoryLabels.length === 2) {
    return [
      q.categoryLabels[0]?.trim() || 'Sesuai',
      q.categoryLabels[1]?.trim() || 'Tidak Sesuai',
    ];
  }
  const fromOpt = q.options?.find((o) => o.categoryPair && o.categoryPair.length === 2)?.categoryPair;
  if (fromOpt) {
    return [fromOpt[0]?.trim() || 'Sesuai', fromOpt[1]?.trim() || 'Tidak Sesuai'];
  }
  return ['Sesuai', 'Tidak Sesuai'];
}

function formatAnswerKeyForExport(q: Question): string {
  const options = q.options || [];
  if (q.type === 'pg') {
    const matched = options.find((o) => o.id === q.correctOptionId);
    return matched?.label || (q.correctOptionId || '').replace(/^opt-/i, '').toUpperCase() || '';
  }
  if (q.type === 'pgk') {
    const ids = q.correctOptionIds || [];
    return ids
      .map((id) => options.find((o) => o.id === id)?.label || id.replace(/^opt-/i, '').toUpperCase())
      .filter(Boolean)
      .join(', ');
  }
  if (q.type === 'pgk_kategori') {
    const [labelA, labelB] = getExportCategoryLabels(q);
    const keyMap = new Map<string, 'A' | 'B'>();
    for (const entry of q.correctOptionIds || []) {
      const [optId, side] = String(entry).split(':');
      if (optId) keyMap.set(optId, side === 'B' ? 'B' : 'A');
    }
    return options
      .map((opt) => {
        const side = keyMap.get(opt.id) || 'A';
        return `${opt.label}:${side === 'B' ? labelB : labelA}`;
      })
      .join(', ');
  }
  if (q.type === 'isian') {
    if (q.essayKeywords && q.essayKeywords.length > 0) {
      return q.essayKeywords.join(', ');
    }
    return q.essaySampleAnswer || '';
  }
  return '';
}

function getOptionByLetter(q: Question, letter: string, fallbackIdx: number): QuestionOption | undefined {
  const options = q.options || [];
  const byLabel = options.find((o) => (o.label || '').trim().toUpperCase() === letter);
  if (byLabel) return byLabel;
  return options[fallbackIdx];
}

function escapeHtmlForExport(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeExportMediaUrl(rawUrl?: string, originUrl?: string): string | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (candidate.startsWith('/')) {
    const cleanOrigin = (originUrl || '').trim().replace(/\/+$/, '');
    if (!cleanOrigin) return candidate;
    candidate = `${cleanOrigin}${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isMarkdownDividerLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false;
  const cells = splitMarkdownTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function renderRichTextToHtml(rawText?: string): string {
  if (!rawText || !rawText.trim()) return '';
  const lines = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const htmlParts: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Detect Markdown pipe table block (>= 2 pipe lines)
    if (trimmed.startsWith('|') && i + 1 < lines.length && lines[i + 1].trim().startsWith('|')) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        tableLines.push(lines[i].trim());
        i += 1;
      }
      if (tableLines.length >= 2) {
        const hasDivider = isMarkdownDividerLine(tableLines[1]);
        const headerCells = splitMarkdownTableRow(tableLines[0]);
        const bodyRows = (hasDivider ? tableLines.slice(2) : tableLines.slice(1)).map(
          splitMarkdownTableRow
        );
        const colCount = Math.max(
          headerCells.length,
          ...bodyRows.map((r) => r.length)
        );
        let tableHtml =
          '<table class="stim-table" style="width:100%;border-collapse:collapse;margin:8px 0;font-size:10.5pt;"><thead><tr>';
        for (let c = 0; c < colCount; c++) {
          tableHtml += `<th dir="auto" style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;text-align:left;font-weight:bold;">${escapeHtmlForExport(headerCells[c] || '')}</th>`;
        }
        tableHtml += '</tr></thead><tbody>';
        for (const row of bodyRows) {
          tableHtml += '<tr>';
          for (let c = 0; c < colCount; c++) {
            tableHtml += `<td dir="auto" style="border:1px solid #cbd5e1;padding:5px 8px;">${escapeHtmlForExport(row[c] || '')}</td>`;
          }
          tableHtml += '</tr>';
        }
        tableHtml += '</tbody></table>';
        htmlParts.push(tableHtml);
        continue;
      }
    }

    htmlParts.push(
      `<p dir="auto" style="margin:0 0 6px 0;line-height:1.55;">${escapeHtmlForExport(line)}</p>`
    );
    i += 1;
  }

  return htmlParts.join('');
}

function sortQuestionsForExport(
  questions: Question[],
  assessments: ExportAssessmentMeta[]
): Question[] {
  const assessmentOrder = new Map<string, number>();
  assessments.forEach((asm, idx) => assessmentOrder.set(asm.id, idx));
  return [...questions].sort((a, b) => {
    const asmDiff =
      (assessmentOrder.get(a.assessmentId) ?? Number.MAX_SAFE_INTEGER) -
      (assessmentOrder.get(b.assessmentId) ?? Number.MAX_SAFE_INTEGER);
    if (asmDiff !== 0) return asmDiff;
    return (a.orderNumber || 0) - (b.orderNumber || 0);
  });
}

function buildExportSpreadsheetRows(
  questions: Question[],
  assessmentMap: Map<string, ExportAssessmentMeta>,
  includeAssessmentCols: boolean
) {
  const hasOptionE = questions.some(
    (q) =>
      (q.options || []).length > 4 ||
      (q.options || []).some((o) => (o.label || '').toUpperCase() === 'E')
  );
  const hasOptionImages = questions.some((q) => (q.options || []).some((o) => Boolean(o.imageUrl)));
  const hasCaptions = questions.some((q) => Boolean(q.imageCaption || q.videoCaption));

  const rows = questions.map((q, idx) => {
    const asm = assessmentMap.get(q.assessmentId);
    const optA = getOptionByLetter(q, 'A', 0);
    const optB = getOptionByLetter(q, 'B', 1);
    const optC = getOptionByLetter(q, 'C', 2);
    const optD = getOptionByLetter(q, 'D', 3);
    const optE = getOptionByLetter(q, 'E', 4);
    const isTextType = q.type === 'essay' || q.type === 'isian';
    const catLabels = q.type === 'pgk_kategori' ? getExportCategoryLabels(q) : null;

    const row: Record<string, string | number> = {};
    if (includeAssessmentCols) {
      row['Asesmen'] = asm?.title || q.assessmentId;
      row['Mata Pelajaran'] = asm?.subject || '';
      row['Kelas'] = asm?.gradeLevel || '';
    }
    row['No'] = q.orderNumber || idx + 1;
    row['Tipe'] = formatQuestionTypeForExport(q.type);
    row['Label Kategori'] = catLabels ? `${catLabels[0]} | ${catLabels[1]}` : '';
    row['Domain'] = q.domain || 'Literasi Membaca';
    row['Level'] = q.cognitiveLevel || 'L2 Penerapan';
    row['Poin'] = Number(q.maxPoints || 10);
    row['Judul Stimulus'] = q.stimulusTitle || '';
    row['Stimulus'] = q.stimulusPassage || '';
    row['Pertanyaan'] = q.prompt || '';
    row['Opsi A'] = isTextType ? '' : optA?.text || '';
    row['Opsi B'] = isTextType ? '' : optB?.text || '';
    row['Opsi C'] = isTextType ? '' : optC?.text || '';
    row['Opsi D'] = isTextType ? '' : optD?.text || '';
    if (hasOptionE) {
      row['Opsi E'] = isTextType ? '' : optE?.text || '';
    }
    row['Kunci'] = formatAnswerKeyForExport(q);
    row['Kata Kunci'] = isTextType ? (q.essayKeywords || []).join(', ') : '';
    row['Jawaban Ideal'] = isTextType ? q.essaySampleAnswer || '' : '';
    row['Gambar'] = q.imageUrl || '';
    row['Video'] = q.videoUrl || '';
    if (hasCaptions) {
      row['Keterangan Gambar'] = q.imageCaption || '';
      row['Keterangan Video'] = q.videoCaption || '';
    }
    if (hasOptionImages) {
      row['Gambar A'] = isTextType ? '' : optA?.imageUrl || '';
      row['Gambar B'] = isTextType ? '' : optB?.imageUrl || '';
      row['Gambar C'] = isTextType ? '' : optC?.imageUrl || '';
      row['Gambar D'] = isTextType ? '' : optD?.imageUrl || '';
      if (hasOptionE) {
        row['Gambar E'] = isTextType ? '' : optE?.imageUrl || '';
      }
    }
    return row;
  });

  return { rows, includeAssessmentCols, hasOptionE, hasCaptions, hasOptionImages };
}

function buildQuestionsExcelBuffer(options: BuildQuestionsExportOptions): Buffer {
  const assessmentMap = new Map(options.assessments.map((a) => [a.id, a]));
  const sorted = sortQuestionsForExport(options.questions, options.assessments);
  const includeAssessmentCols = Boolean(options.isAllScope || options.assessments.length > 1);

  const { rows, hasOptionE, hasCaptions, hasOptionImages } = buildExportSpreadsheetRows(
    sorted,
    assessmentMap,
    includeAssessmentCols
  );

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  const cols: { wch: number }[] = [];
  if (includeAssessmentCols) {
    cols.push({ wch: 30 }, { wch: 22 }, { wch: 12 });
  }
  cols.push(
    { wch: 5 },
    { wch: 15 },
    { wch: 22 },
    { wch: 18 },
    { wch: 15 },
    { wch: 6 },
    { wch: 28 },
    { wch: 45 },
    { wch: 45 },
    { wch: 30 },
    { wch: 30 },
    { wch: 30 },
    { wch: 30 }
  );
  if (hasOptionE) cols.push({ wch: 30 });
  cols.push({ wch: 32 }, { wch: 35 }, { wch: 40 }, { wch: 30 }, { wch: 30 });
  if (hasCaptions) cols.push({ wch: 24 }, { wch: 24 });
  if (hasOptionImages) {
    cols.push({ wch: 28 }, { wch: 28 }, { wch: 28 }, { wch: 28 });
    if (hasOptionE) cols.push({ wch: 28 });
  }
  ws['!cols'] = cols;
  XLSX.utils.book_append_sheet(wb, ws, 'Bank_Soal');

  const countByAssessment = new Map<string, number>();
  for (const q of sorted) {
    countByAssessment.set(q.assessmentId, (countByAssessment.get(q.assessmentId) || 0) + 1);
  }
  const infoRows = options.assessments.map((asm, idx) => ({
    No: idx + 1,
    'Judul Asesmen': asm.title,
    'Mata Pelajaran': asm.subject,
    Kelas: asm.gradeLevel,
    Pengampu: asm.assignedTeacherName || '-',
    Jadwal: [asm.scheduledDate, asm.scheduleWindow].filter(Boolean).join(' · ') || 'Fleksibel',
    Status: asm.status === 'active' ? 'Aktif' : 'Draft',
    'Jumlah Soal': countByAssessment.get(asm.id) || 0,
  }));
  const infoWs = XLSX.utils.json_to_sheet(infoRows);
  infoWs['!cols'] = [
    { wch: 5 },
    { wch: 34 },
    { wch: 22 },
    { wch: 12 },
    { wch: 24 },
    { wch: 24 },
    { wch: 12 },
    { wch: 14 },
  ];
  XLSX.utils.book_append_sheet(wb, infoWs, 'Info_Asesmen');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function buildQuestionsCsvString(options: BuildQuestionsExportOptions): string {
  const assessmentMap = new Map(options.assessments.map((a) => [a.id, a]));
  const sorted = sortQuestionsForExport(options.questions, options.assessments);
  const includeAssessmentCols = Boolean(options.isAllScope || options.assessments.length > 1);
  const { rows } = buildExportSpreadsheetRows(sorted, assessmentMap, includeAssessmentCols);

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, 'Bank_Soal');
  return '\uFEFF' + XLSX.utils.sheet_to_csv(ws);
}

function buildQuestionsTextString(options: BuildQuestionsExportOptions): string {
  const sorted = sortQuestionsForExport(options.questions, options.assessments);
  return sorted
    .map((q, idx) => {
      const lines: string[] = [];
      lines.push(`[SOAL ${q.orderNumber || idx + 1}]`);
      lines.push(`Tipe: ${formatQuestionTypeForExport(q.type)}`);
      if (q.type === 'pgk_kategori') {
        const [a, b] = getExportCategoryLabels(q);
        lines.push(`Kategori: ${a} | ${b}`);
      }
      lines.push(`Domain: ${q.domain || 'Literasi Membaca'}`);
      lines.push(`Level: ${q.cognitiveLevel || 'L2 Penerapan'}`);
      lines.push(`Poin: ${Number(q.maxPoints || 10)}`);
      if (q.stimulusTitle?.trim()) {
        lines.push(`Judul Stimulus: ${q.stimulusTitle.trim().replace(/\r?\n/g, ' ')}`);
      }
      if (q.stimulusPassage?.trim()) {
        lines.push(`Stimulus: ${q.stimulusPassage.trim()}`);
      }
      if (q.imageUrl?.trim()) {
        lines.push(`Gambar: ${q.imageUrl.trim()}`);
      }
      if (q.imageCaption?.trim()) {
        lines.push(`Keterangan Gambar: ${q.imageCaption.trim().replace(/\r?\n/g, ' ')}`);
      }
      if (q.videoUrl?.trim()) {
        lines.push(`Video: ${q.videoUrl.trim()}`);
      }
      if (q.videoCaption?.trim()) {
        lines.push(`Keterangan Video: ${q.videoCaption.trim().replace(/\r?\n/g, ' ')}`);
      }
      lines.push(`Pertanyaan: ${(q.prompt || '').trim().replace(/\r?\n+/g, ' ')}`);

      if (q.type !== 'essay' && q.type !== 'isian') {
        for (const opt of q.options || []) {
          const cleanText = (opt.text || '').trim().replace(/\r?\n+/g, ' ');
          const imgSuffix = opt.imageUrl ? ` [IMG:${opt.imageUrl.trim()}]` : '';
          lines.push(`${opt.label}. ${cleanText}${imgSuffix}`);
        }
        const keyStr = formatAnswerKeyForExport(q);
        if (keyStr) {
          lines.push(`Kunci: ${keyStr}`);
        }
      } else if (q.type === 'isian') {
        const keyStr = formatAnswerKeyForExport(q);
        if (keyStr) {
          lines.push(`Kunci: ${keyStr}`);
        }
        if (q.essaySampleAnswer?.trim()) {
          lines.push(`Jawaban Ideal: ${q.essaySampleAnswer.trim().replace(/\r?\n+/g, ' ')}`);
        }
      } else {
        if (q.essayKeywords && q.essayKeywords.length > 0) {
          lines.push(`Kata Kunci: ${q.essayKeywords.join(', ')}`);
        }
        if (q.essaySampleAnswer?.trim()) {
          lines.push(`Jawaban Ideal: ${q.essaySampleAnswer.trim().replace(/\r?\n+/g, ' ')}`);
        }
      }
      return lines.join('\n');
    })
    .join('\n\n---\n\n');
}

function buildQuestionsWordHtml(options: BuildQuestionsExportOptions): string {
  const schoolName = options.schoolName?.trim() || "MI Ma'arif Al Ihsan Soborejo";
  const assessmentMap = new Map(options.assessments.map((a) => [a.id, a]));
  const sorted = sortQuestionsForExport(options.questions, options.assessments);
  const totalPoints = sorted.reduce((sum, q) => sum + Number(q.maxPoints || 0), 0);
  const exportedDate = new Date().toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  // Group questions by assessment so 'all' exports read cleanly chapter by chapter
  const grouped = new Map<string, Question[]>();
  for (const q of sorted) {
    const arr = grouped.get(q.assessmentId) || [];
    arr.push(q);
    grouped.set(q.assessmentId, arr);
  }

  let sectionsHtml = '';
  for (const [asmId, qList] of grouped.entries()) {
    const asm = assessmentMap.get(asmId);
    const asmHeader = asm
      ? `${asm.title} — ${asm.subject} (${asm.gradeLevel})`
      : options.scopeTitle;
    const asmMeta = [
      asm?.assignedTeacherName ? `Pengampu: ${asm.assignedTeacherName}` : '',
      asm?.scheduledDate ? `Tanggal: ${asm.scheduledDate}` : '',
      asm?.scheduleWindow ? `Sesi: ${asm.scheduleWindow}` : '',
      `Jumlah Soal: ${qList.length}`,
    ]
      .filter(Boolean)
      .join(' | ');

    sectionsHtml += `
      <div style="margin-top:18px;margin-bottom:12px;padding:10px 14px;background:#f8fafc;border:1px solid #cbd5e1;border-left:4px solid #047857;">
        <div style="font-size:12pt;font-weight:bold;color:#0f172a;">${escapeHtmlForExport(asmHeader)}</div>
        ${asmMeta ? `<div style="font-size:9.5pt;color:#475569;margin-top:3px;">${escapeHtmlForExport(asmMeta)}</div>` : ''}
      </div>
    `;

    for (let i = 0; i < qList.length; i++) {
      const q = qList[i];
      const safeImg = sanitizeExportMediaUrl(q.imageUrl, options.originUrl);
      const safeVideo = sanitizeExportMediaUrl(q.videoUrl, options.originUrl);
      const numLabel = q.orderNumber || i + 1;

      let optionsHtml = '';
      if (q.type === 'pg' || q.type === 'pgk') {
        optionsHtml = '<div style="margin-top:8px;margin-left:14px;">';
        for (const opt of q.options || []) {
          const safeOptImg = sanitizeExportMediaUrl(opt.imageUrl, options.originUrl);
          optionsHtml += `
            <div dir="auto" style="margin-bottom:5px;line-height:1.45;">
              <strong>${escapeHtmlForExport(opt.label)}.</strong> ${escapeHtmlForExport(opt.text || '')}
              ${safeOptImg ? `<div style="margin:4px 0 6px 18px;"><img src="${escapeHtmlForExport(safeOptImg)}" alt="Opsi ${escapeHtmlForExport(opt.label)}" style="max-width:220px;max-height:150px;border:1px solid #cbd5e1;" /></div>` : ''}
            </div>
          `;
        }
        optionsHtml += '</div>';
      } else if (q.type === 'pgk_kategori') {
        const [labelA, labelB] = getExportCategoryLabels(q);
        optionsHtml = `
          <table style="width:100%;border-collapse:collapse;margin-top:8px;font-size:10pt;">
            <thead>
              <tr>
                <th style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;width:36px;text-align:center;">No</th>
                <th style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;text-align:left;">Pernyataan</th>
                <th style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;width:110px;text-align:center;">${escapeHtmlForExport(labelA)}</th>
                <th style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;width:110px;text-align:center;">${escapeHtmlForExport(labelB)}</th>
              </tr>
            </thead>
            <tbody>
              ${(q.options || [])
                .map(
                  (opt) => `
                <tr>
                  <td style="border:1px solid #cbd5e1;padding:5px 8px;text-align:center;">${escapeHtmlForExport(opt.label)}</td>
                  <td dir="auto" style="border:1px solid #cbd5e1;padding:5px 8px;">${escapeHtmlForExport(opt.text || '')}</td>
                  <td style="border:1px solid #cbd5e1;padding:5px 8px;text-align:center;">&#9744;</td>
                  <td style="border:1px solid #cbd5e1;padding:5px 8px;text-align:center;">&#9744;</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        `;
      } else if (q.type === 'isian') {
        optionsHtml = `
          <div style="margin-top:8px;padding:8px 10px;border:1px dashed #94a3b8;color:#64748b;font-size:9.5pt;">
            Jawaban Singkat: ....................................................................................
          </div>
        `;
      } else {
        optionsHtml = `
          <div style="margin-top:8px;padding:10px;border:1px dashed #94a3b8;color:#64748b;font-size:9.5pt;min-height:48px;">
            Jawaban Uraian:
            <div style="margin-top:16px;border-bottom:1px dotted #cbd5e1;"></div>
            <div style="margin-top:18px;border-bottom:1px dotted #cbd5e1;"></div>
          </div>
        `;
      }

      sectionsHtml += `
        <div style="margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid #e2e8f0;page-break-inside:avoid;">
          <div style="font-size:9pt;color:#475569;margin-bottom:4px;">
            <strong>Soal No. ${numLabel}</strong> &middot; ${escapeHtmlForExport(formatQuestionTypeReadable(q.type))} &middot; ${escapeHtmlForExport(q.domain || '-')} &middot; ${escapeHtmlForExport(q.cognitiveLevel || '-')} &middot; Bobot ${Number(q.maxPoints || 10)} poin
          </div>
          ${
            q.stimulusTitle || q.stimulusPassage
              ? `<div style="background:#f8fafc;border:1px solid #e2e8f0;padding:8px 10px;margin-bottom:8px;">
                  ${q.stimulusTitle ? `<div dir="auto" style="font-weight:bold;margin-bottom:4px;color:#0f172a;">${escapeHtmlForExport(q.stimulusTitle)}</div>` : ''}
                  ${renderRichTextToHtml(q.stimulusPassage)}
                 </div>`
              : ''
          }
          ${
            safeImg
              ? `<div style="margin:6px 0 8px 0;">
                  <img src="${escapeHtmlForExport(safeImg)}" alt="Gambar Soal ${numLabel}" style="max-width:420px;max-height:280px;border:1px solid #cbd5e1;" />
                  ${q.imageCaption ? `<div style="font-size:9pt;color:#475569;font-style:italic;margin-top:2px;">${escapeHtmlForExport(q.imageCaption)}</div>` : ''}
                 </div>`
              : ''
          }
          ${
            safeVideo
              ? `<div style="font-size:9pt;color:#0369a1;margin:4px 0;">Video Pendukung: ${escapeHtmlForExport(safeVideo)}${q.videoCaption ? ` (${escapeHtmlForExport(q.videoCaption)})` : ''}</div>`
              : ''
          }
          <div style="font-size:11pt;color:#0f172a;font-weight:500;">
            ${renderRichTextToHtml(q.prompt)}
          </div>
          ${optionsHtml}
        </div>
      `;
    }
  }

  const answerKeyRows = sorted
    .map((q, idx) => {
      const asm = assessmentMap.get(q.assessmentId);
      const keySummary =
        q.type === 'essay'
          ? [
              q.essayKeywords?.length ? `Kata Kunci: ${q.essayKeywords.join(', ')}` : '',
              q.essaySampleAnswer ? `Referensi: ${q.essaySampleAnswer}` : '',
            ]
              .filter(Boolean)
              .join(' | ') || '-'
          : formatAnswerKeyForExport(q) || q.essaySampleAnswer || '-';
      return `
        <tr>
          <td style="border:1px solid #cbd5e1;padding:5px 8px;text-align:center;">${q.orderNumber || idx + 1}</td>
          <td style="border:1px solid #cbd5e1;padding:5px 8px;">${escapeHtmlForExport(asm?.subject || asm?.title || '-')}</td>
          <td style="border:1px solid #cbd5e1;padding:5px 8px;">${escapeHtmlForExport(formatQuestionTypeReadable(q.type))}</td>
          <td style="border:1px solid #cbd5e1;padding:5px 8px;text-align:center;">${Number(q.maxPoints || 10)}</td>
          <td dir="auto" style="border:1px solid #cbd5e1;padding:5px 8px;">${escapeHtmlForExport(keySummary)}</td>
        </tr>
      `;
    })
    .join('');

  return `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40" lang="id">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtmlForExport(options.scopeTitle)}</title>
  <style>
    body { font-family: Calibri, Arial, sans-serif; font-size: 11pt; color: #0f172a; margin: 24px; }
    h1, h2, h3 { margin: 0; }
  </style>
</head>
<body>
  <div style="border-bottom:2px solid #047857;padding-bottom:10px;margin-bottom:16px;">
    <div style="font-size:10pt;font-weight:bold;color:#047857;text-transform:uppercase;letter-spacing:0.5px;">${escapeHtmlForExport(schoolName)} &middot; Bank Soal CBT</div>
    <h1 style="font-size:16pt;margin-top:4px;color:#0f172a;">${escapeHtmlForExport(options.scopeTitle)}</h1>
    <div style="font-size:9.5pt;color:#475569;margin-top:4px;">
      Total: ${sorted.length} butir soal &middot; Total bobot: ${totalPoints} poin &middot; Diunduh: ${escapeHtmlForExport(exportedDate)}
    </div>
  </div>

  ${sectionsHtml}

  <div style="page-break-before:always;margin-top:24px;">
    <h2 style="font-size:13pt;color:#0f172a;border-bottom:1px solid #cbd5e1;padding-bottom:6px;margin-bottom:10px;">
      Lampiran: Kunci Jawaban &amp; Pedoman Penskoran
    </h2>
    <table style="width:100%;border-collapse:collapse;font-size:9.5pt;">
      <thead>
        <tr>
          <th style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;width:44px;text-align:center;">No</th>
          <th style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;text-align:left;">Mata Pelajaran</th>
          <th style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;text-align:left;">Tipe Soal</th>
          <th style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;width:54px;text-align:center;">Poin</th>
          <th style="border:1px solid #94a3b8;background:#f1f5f9;padding:5px 8px;text-align:left;">Kunci / Kata Kunci Penilaian</th>
        </tr>
      </thead>
      <tbody>
        ${answerKeyRows}
      </tbody>
    </table>
  </div>
</body>
</html>`;
}

function buildQuestionsJsonString(options: BuildQuestionsExportOptions): string {
  const assessmentMap = new Map(options.assessments.map((a) => [a.id, a]));
  const sorted = sortQuestionsForExport(options.questions, options.assessments);
  const payload = {
    exportedAt: new Date().toISOString(),
    schoolName: options.schoolName || "MI Ma'arif Al Ihsan Soborejo",
    scope: options.scopeTitle,
    assessmentsCount: options.assessments.length,
    totalQuestions: sorted.length,
    assessments: options.assessments,
    questions: sorted.map((q) => {
      const asm = assessmentMap.get(q.assessmentId);
      return {
        ...q,
        assessmentTitle: asm?.title || q.assessmentId,
        subject: asm?.subject || '',
        gradeLevel: asm?.gradeLevel || '',
        formattedAnswerKey: formatAnswerKeyForExport(q),
      };
    }),
  };
  return JSON.stringify(payload, null, 2);
}

export function buildQuestionsExport(options: BuildQuestionsExportOptions): BuiltQuestionsExport {
  const totalQuestions = options.questions.length;
  switch (options.format) {
    case 'xlsx':
      return {
        buffer: buildQuestionsExcelBuffer(options),
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        extension: 'xlsx',
        totalQuestions,
      };
    case 'csv':
      return {
        buffer: Buffer.from(buildQuestionsCsvString(options), 'utf-8'),
        mimeType: 'text/csv; charset=utf-8',
        extension: 'csv',
        totalQuestions,
      };
    case 'txt':
      return {
        buffer: Buffer.from(buildQuestionsTextString(options), 'utf-8'),
        mimeType: 'text/plain; charset=utf-8',
        extension: 'txt',
        totalQuestions,
      };
    case 'doc':
      return {
        buffer: Buffer.from(buildQuestionsWordHtml(options), 'utf-8'),
        mimeType: 'application/msword; charset=utf-8',
        extension: 'doc',
        totalQuestions,
      };
    case 'json':
      return {
        buffer: Buffer.from(buildQuestionsJsonString(options), 'utf-8'),
        mimeType: 'application/json; charset=utf-8',
        extension: 'json',
        totalQuestions,
      };
  }
}

