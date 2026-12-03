import React from 'react';

const ARABIC_LETTER_RE =
  /[\u0621-\u064A\u066E-\u06D5\u06EE-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

const ALL_ARABIC_SCRIPT_RE =
  /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;

const ARABIC_PHRASE_RE =
  /([\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+(?:[\s\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF،؛؟«»\-–—٠-٩]*[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF])?)/g;

const ARABIC_INDIC_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];

export function containsArabic(text: string): boolean {
  return ARABIC_LETTER_RE.test(text);
}

/**
 * Mengonversi angka ASCII (0-9) ke angka Arab-Indic (٠-٩).
 */
export function toArabicIndicDigits(value: string | number): string {
  return String(value).replace(/[0-9]/g, (d) => ARABIC_INDIC_DIGITS[Number(d)]);
}

/**
 * Menentukan apakah sebuah paragraf/baris sepenuhnya menggunakan aksara Arab.
 * Paragraf dianggap murni Arab jika mengandung huruf Arab dan tidak mengandung
 * huruf dari aksara lain (misal huruf Latin A-Z). Angka dan tanda baca umum diabaikan.
 */
export function isPureArabicParagraph(text: string): boolean {
  if (!containsArabic(text)) return false;
  const withoutArabic = text.replace(ALL_ARABIC_SCRIPT_RE, '');
  return !/\p{L}/u.test(withoutArabic);
}

/**
 * Memformat penomoran (1, 2, 3...) agar menyesuaikan konteks teks:
 * gunakan angka Arab (١، ٢، ٣) bila konteks teksnya murni Arab, atau angka Latin (1, 2, 3) bila tidak.
 */
export function formatContextualNumber(num: number | string, contextText: string): string {
  return isPureArabicParagraph(contextText) ? toArabicIndicDigits(num) : String(num);
}

export function getBidiInputDirection(value: string): 'rtl' | 'ltr' {
  if (!value.trim()) return 'ltr';
  return isPureArabicParagraph(value) ? 'rtl' : 'ltr';
}

export function getBidiInputClass(value: string): string {
  if (!containsArabic(value)) return '';
  if (isPureArabicParagraph(value)) {
    return 'font-arabic text-right text-lg leading-[2.0]';
  }
  return 'font-arabic text-left leading-[1.9]';
}

function renderMixedInline(text: string): React.ReactNode {
  if (!containsArabic(text)) return text;

  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  ARABIC_PHRASE_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = ARABIC_PHRASE_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const arabicRun = match[0];
    if (containsArabic(arabicRun)) {
      parts.push(
        <span
          key={`${match.index}-${arabicRun.length}`}
          dir="rtl"
          lang="ar"
          className="arabic-inline"
        >
          {arabicRun}
        </span>
      );
    } else {
      parts.push(arabicRun);
    }
    lastIndex = match.index + arabicRun.length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts;
}

export type BidiVariant = 'title' | 'passage' | 'prompt' | 'option' | 'compact' | 'caption';

interface BidiParagraphsProps {
  text: string;
  variant?: BidiVariant;
  className?: string;
  prefix?: string;
}

const VARIANT_CLASSES: Record<
  BidiVariant,
  { pureArabic: string; mixed: string; defaultText: string; containerGap: string }
> = {
  title: {
    pureArabic: 'font-arabic text-2xl sm:text-[26px] font-bold text-slate-900 leading-[1.95]',
    mixed: 'text-xl font-bold text-slate-900 tracking-tight leading-[1.9]',
    defaultText: 'text-xl font-bold text-slate-900 tracking-tight',
    containerGap: 'space-y-2',
  },
  passage: {
    pureArabic: 'font-arabic text-[21px] sm:text-[23px] text-slate-900 leading-[2.25]',
    mixed: 'font-serif text-base text-slate-800 leading-[2.0]',
    defaultText: 'font-serif text-base text-slate-800 leading-relaxed',
    containerGap: 'space-y-3',
  },
  prompt: {
    pureArabic: 'font-arabic text-[20px] sm:text-[22px] font-semibold text-slate-900 leading-[2.15]',
    mixed: 'text-base font-semibold text-slate-900 leading-[1.95]',
    defaultText: 'text-base font-semibold text-slate-900 leading-relaxed',
    containerGap: 'space-y-2.5',
  },
  option: {
    pureArabic: 'font-arabic text-[18px] sm:text-[19px] font-medium leading-[2.05]',
    mixed: 'text-sm leading-[1.95]',
    defaultText: 'text-sm leading-relaxed',
    containerGap: 'space-y-1.5',
  },
  compact: {
    pureArabic: 'font-arabic text-[17px] sm:text-[18px] font-medium leading-[1.95]',
    mixed: 'text-sm font-medium leading-[1.85]',
    defaultText: 'text-sm font-medium leading-relaxed',
    containerGap: 'space-y-1.5',
  },
  caption: {
    pureArabic: 'font-arabic text-[15px] leading-[1.9]',
    mixed: 'text-xs leading-[1.8]',
    defaultText: 'text-xs leading-relaxed',
    containerGap: 'space-y-1',
  },
};

interface ParsedTableBlock {
  kind: 'table';
  headers: string[];
  rows: string[][];
  alignments: ('left' | 'center' | 'right')[];
}

type BidiBlock =
  | { kind: 'blank' }
  | { kind: 'line'; line: string }
  | ParsedTableBlock;

function splitPipeRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replace(/\\\|/g, '|').trim());
}

function isMarkdownSeparatorRow(line: string): boolean {
  const t = line.trim();
  if (!t.includes('|')) return false;
  const cells = splitPipeRow(t);
  if (cells.length === 0) return false;
  if (!t.startsWith('|') && cells.length < 2) return false;
  return cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function isLikelyPipeTableRow(line: string): boolean {
  const t = line.trim();
  if (!t.includes('|')) return false;
  const cells = splitPipeRow(t);
  if (t.startsWith('|')) return cells.length >= 1;
  return cells.length >= 2;
}

function parseSeparatorAlignment(cell: string): 'left' | 'center' | 'right' {
  const t = cell.trim();
  const startsColon = t.startsWith(':');
  const endsColon = t.endsWith(':');
  if (startsColon && endsColon) return 'center';
  if (endsColon) return 'right';
  return 'left';
}

export function hasMarkdownTable(text: string): boolean {
  if (!text || !text.includes('|')) return false;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    if (isLikelyPipeTableRow(lines[i]) && isMarkdownSeparatorRow(lines[i + 1])) {
      return true;
    }
    if (
      lines[i].trim().startsWith('|') &&
      lines[i + 1].trim().startsWith('|') &&
      splitPipeRow(lines[i]).length >= 2 &&
      splitPipeRow(lines[i + 1]).length >= 2
    ) {
      return true;
    }
  }
  return false;
}

function parseBidiBlocks(lines: string[]): BidiBlock[] {
  const blocks: BidiBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const hasSepNext =
      i + 1 < lines.length && isLikelyPipeTableRow(line) && isMarkdownSeparatorRow(lines[i + 1]);
    const hasConsecutivePipeRows =
      i + 1 < lines.length &&
      line.trim().startsWith('|') &&
      lines[i + 1].trim().startsWith('|') &&
      splitPipeRow(line).length >= 2 &&
      splitPipeRow(lines[i + 1]).length >= 2;

    if (hasSepNext || hasConsecutivePipeRows) {
      const headers = splitPipeRow(line);
      let alignments: ('left' | 'center' | 'right')[] = headers.map(() => 'left');
      let cursor = i + 1;

      if (hasSepNext) {
        const sepCells = splitPipeRow(lines[i + 1]);
        alignments = headers.map((_, idx) =>
          sepCells[idx] ? parseSeparatorAlignment(sepCells[idx]) : 'left'
        );
        cursor = i + 2;
      }

      const rawRows: string[][] = [];
      while (cursor < lines.length && isLikelyPipeTableRow(lines[cursor])) {
        if (isMarkdownSeparatorRow(lines[cursor])) {
          cursor += 1;
          continue;
        }
        rawRows.push(splitPipeRow(lines[cursor]));
        cursor += 1;
      }

      const colCount = Math.max(
        headers.length,
        alignments.length,
        ...rawRows.map((r) => r.length)
      );
      const paddedHeaders = Array.from({ length: colCount }, (_, idx) => headers[idx] || '');
      const paddedAlignments = Array.from(
        { length: colCount },
        (_, idx) => alignments[idx] || 'left'
      );
      const paddedRows = rawRows.map((r) =>
        Array.from({ length: colCount }, (_, idx) => r[idx] || '')
      );

      blocks.push({
        kind: 'table',
        headers: paddedHeaders,
        rows: paddedRows,
        alignments: paddedAlignments,
      });
      i = cursor;
      continue;
    }

    if (!line.trim()) {
      blocks.push({ kind: 'blank' });
    } else {
      blocks.push({ kind: 'line', line });
    }
    i += 1;
  }

  return blocks;
}

function renderTableCellContent(cell: string, isCaptionOrCompact: boolean): React.ReactNode {
  if (!cell.trim()) return <span className="text-slate-400">—</span>;
  if (isPureArabicParagraph(cell)) {
    return (
      <span
        dir="rtl"
        lang="ar"
        className={`block text-right font-arabic ${
          isCaptionOrCompact ? 'text-base leading-[1.85]' : 'text-[17px] leading-[1.95]'
        }`}
      >
        {toArabicIndicDigits(cell)}
      </span>
    );
  }
  if (containsArabic(cell)) {
    return (
      <span dir="ltr" className="block text-left leading-[1.85]">
        {renderMixedInline(cell)}
      </span>
    );
  }
  return cell;
}

/**
 * Merender teks soal/wacana/opsi secara rapi per paragraf maupun tabel Markdown:
 * - Blok tabel `| Kolom 1 | Kolom 2 |` dirender menjadi tabel HTML rapi dan responsif.
 * - Paragraf seluruhnya Arab -> dir="rtl", rata kanan, angka konteks Arab (٠-٩), font Noto Naskh Arabic ukuran lebih besar & lega.
 * - Paragraf campuran Arab + Latin -> mempertahankan arah & penomoran paragraf aslinya (dir="ltr", rata kiri),
 *   namun fragmen Arab tetap memakai font Noto Naskh Arabic yang lebih besar & terisolasi agar harakat jelas.
 * - Paragraf non-Arab -> mengikuti tipografi standar aplikasi.
 */
export const BidiParagraphs: React.FC<BidiParagraphsProps> = ({
  text,
  variant = 'compact',
  className = '',
  prefix,
}) => {
  if (!text) return null;

  const styles = VARIANT_CLASSES[variant];
  const rawLines = text.split(/\r?\n/);
  if (prefix && rawLines.length > 0 && !rawLines[0].trim().startsWith('|')) {
    rawLines[0] = `${prefix}${rawLines[0]}`;
  }

  const blocks = parseBidiBlocks(rawLines);
  const isDense = variant === 'caption' || variant === 'compact';

  return (
    <div className={`${styles.containerGap} ${className}`.trim()}>
      {blocks.map((block, idx) => {
        if (block.kind === 'blank') {
          return <div key={idx} className="h-1.5" aria-hidden="true" />;
        }

        if (block.kind === 'table') {
          const allCells = [...block.headers, ...block.rows.flat()].filter((c) => c.trim().length > 0);
          const arabicCellsCount = allCells.filter((c) => isPureArabicParagraph(c)).length;
          const isRtlTable = allCells.length > 0 && arabicCellsCount > allCells.length / 2;

          return (
            <div
              key={idx}
              className="overflow-x-auto my-2 rounded-xl border border-slate-300 bg-white"
            >
              <table
                dir={isRtlTable ? 'rtl' : 'ltr'}
                className={`w-full border-collapse ${isDense ? 'text-xs' : 'text-sm'}`}
              >
                <thead>
                  <tr className="bg-slate-100 border-b border-slate-300">
                    {block.headers.map((header, cIdx) => {
                      const align = block.alignments[cIdx] || 'left';
                      const alignClass =
                        isPureArabicParagraph(header)
                          ? 'text-right'
                          : align === 'center'
                            ? 'text-center'
                            : align === 'right'
                              ? 'text-right'
                              : isRtlTable
                                ? 'text-right'
                                : 'text-left';
                      return (
                        <th
                          key={cIdx}
                          className={`${
                            isDense ? 'py-2 px-2.5' : 'py-2.5 px-3.5'
                          } font-bold text-slate-900 border-r last:border-r-0 border-slate-200 ${alignClass}`}
                        >
                          {renderTableCellContent(header, isDense)}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {block.rows.map((row, rIdx) => (
                    <tr key={rIdx} className="odd:bg-white even:bg-slate-50/50">
                      {row.map((cell, cIdx) => {
                        const align = block.alignments[cIdx] || 'left';
                        const alignClass =
                          isPureArabicParagraph(cell)
                            ? 'text-right'
                            : align === 'center'
                              ? 'text-center'
                              : align === 'right'
                                ? 'text-right'
                                : isRtlTable
                                  ? 'text-right'
                                  : 'text-left';
                        return (
                          <td
                            key={cIdx}
                            className={`${
                              isDense ? 'py-1.5 px-2.5' : 'py-2 px-3.5'
                            } text-slate-800 border-r last:border-r-0 border-slate-200 align-top ${alignClass}`}
                          >
                            {renderTableCellContent(cell, isDense)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        const line = block.line;
        const pureArabic = isPureArabicParagraph(line);
        const hasArabic = containsArabic(line);

        if (pureArabic) {
          return (
            <p
              key={idx}
              dir="rtl"
              lang="ar"
              className={`text-right ${styles.pureArabic}`}
            >
              {toArabicIndicDigits(line)}
            </p>
          );
        }

        if (hasArabic) {
          return (
            <p key={idx} dir="ltr" className={`text-left ${styles.mixed}`}>
              {renderMixedInline(line)}
            </p>
          );
        }

        return (
          <p key={idx} dir="ltr" className={`text-left ${styles.defaultText}`}>
            {line}
          </p>
        );
      })}
    </div>
  );
};
