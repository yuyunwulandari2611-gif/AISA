import React, { useState } from 'react';
import { Minus, Plus, Table2, X } from 'lucide-react';
import { getBidiInputClass, getBidiInputDirection } from './BidiText.tsx';

function matrixToPipeTable(matrix: string[][]): string {
  const cleanRows = matrix
    .map((row) =>
      row.map((cell) => cell.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim())
    )
    .filter((row) => row.some((c) => c.length > 0));
  if (cleanRows.length === 0) return '';
  const colCount = Math.max(...cleanRows.map((r) => r.length));
  if (colCount < 1) return '';
  const padded = cleanRows.map((r) =>
    Array.from({ length: colCount }, (_, i) => r[i] || '')
  );
  const header = `| ${padded[0].join(' | ')} |`;
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = padded.slice(1).map((r) => `| ${r.join(' | ')} |`);
  return [header, sep, ...body].join('\n');
}

/**
 * Mengonversi konten clipboard HTML (mis. salinan tabel dari Word / Google Docs / Excel)
 * secara aman melalui DOMParser menjadi teks + tabel Markdown pipa tanpa menyuntikkan HTML ke DOM.
 */
export function convertClipboardToMarkdown(
  htmlData: string,
  plainTextData: string
): { text: string; convertedTable: boolean } {
  if (htmlData && /<table[\s>]/i.test(htmlData)) {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(htmlData, 'text/html');
      const tables = Array.from(doc.querySelectorAll('table'));
      if (tables.length > 0) {
        tables.forEach((tbl) => {
          const rows = Array.from(tbl.querySelectorAll('tr')).map((tr) =>
            Array.from(tr.querySelectorAll('th, td')).map((cell) =>
              (cell.textContent || '').replace(/\s+/g, ' ').trim()
            )
          );
          const md = matrixToPipeTable(rows);
          const replacement = doc.createTextNode(md ? `\n${md}\n` : '\n');
          tbl.parentNode?.replaceChild(replacement, tbl);
        });
        doc.querySelectorAll('br').forEach((br) => {
          br.parentNode?.replaceChild(doc.createTextNode('\n'), br);
        });
        doc.querySelectorAll('p, div, li, h1, h2, h3, h4, h5, h6').forEach((el) => {
          el.appendChild(doc.createTextNode('\n'));
        });
        const extracted = (doc.body.textContent || '')
          .replace(/\r\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        if (extracted) {
          return { text: extracted, convertedTable: true };
        }
      }
    } catch {
      // Fallback ke teks polos di bawah
    }
  }

  const normalizedPlain = (plainTextData || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalizedPlain.includes('\t')) {
    const lines = normalizedPlain.split('\n');
    const out: string[] = [];
    let converted = false;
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
          out.push(matrixToPipeTable(tabRows));
          converted = true;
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
    if (converted) {
      return { text: out.join('\n'), convertedTable: true };
    }
  }

  return { text: normalizedPlain, convertedTable: false };
}

interface StimulusTableBuilderProps {
  onInsertTable: (markdownTable: string) => void;
  onClose: () => void;
  insertButtonLabel?: string;
}

export const StimulusTableBuilder: React.FC<StimulusTableBuilderProps> = ({
  onInsertTable,
  onClose,
  insertButtonLabel = 'Sisipkan Tabel ke Stimulus',
}) => {
  const [headers, setHeaders] = useState<string[]>(['Kolom 1', 'Kolom 2', 'Kolom 3']);
  const [rows, setRows] = useState<string[][]>([
    ['', '', ''],
    ['', '', ''],
  ]);

  const colCount = headers.length;

  const addColumn = () => {
    if (colCount >= 8) return;
    setHeaders((prev) => [...prev, `Kolom ${prev.length + 1}`]);
    setRows((prev) => prev.map((r) => [...r, '']));
  };

  const removeColumn = () => {
    if (colCount <= 2) return;
    setHeaders((prev) => prev.slice(0, -1));
    setRows((prev) => prev.map((r) => r.slice(0, -1)));
  };

  const addRow = () => {
    if (rows.length >= 15) return;
    setRows((prev) => [...prev, Array.from({ length: colCount }, () => '')]);
  };

  const removeRow = () => {
    if (rows.length <= 1) return;
    setRows((prev) => prev.slice(0, -1));
  };

  const handleInsert = () => {
    const cleanHeaders = headers.map((h, i) =>
      h.replace(/\|/g, '\\|').trim() || `Kolom ${i + 1}`
    );
    const cleanRows = rows.map((r) =>
      r.map((cell) => cell.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim() || '-')
    );
    const headerLine = `| ${cleanHeaders.join(' | ')} |`;
    const sepLine = `| ${cleanHeaders.map(() => '---').join(' | ')} |`;
    const bodyLines = cleanRows.map((r) => `| ${r.join(' | ')} |`);
    onInsertTable([headerLine, sepLine, ...bodyLines].join('\n'));
  };

  return (
    <div className="p-3.5 rounded-xl border border-emerald-200 bg-emerald-50/50 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-bold text-emerald-900 inline-flex items-center gap-1.5">
          <Table2 className="w-4 h-4 text-emerald-700" />
          Pembuat Tabel Stimulus
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 bg-white border border-slate-200 rounded-md px-2 py-1 text-[11px]">
            <span className="text-slate-600 font-medium">Kolom:</span>
            <button
              type="button"
              onClick={removeColumn}
              disabled={colCount <= 2}
              className="p-0.5 text-slate-600 hover:text-slate-900 disabled:opacity-40 cursor-pointer"
              title="Kurangi kolom"
            >
              <Minus className="w-3 h-3" />
            </button>
            <span className="font-mono font-bold text-slate-800 px-1">{colCount}</span>
            <button
              type="button"
              onClick={addColumn}
              disabled={colCount >= 8}
              className="p-0.5 text-slate-600 hover:text-slate-900 disabled:opacity-40 cursor-pointer"
              title="Tambah kolom"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>

          <div className="inline-flex items-center gap-1 bg-white border border-slate-200 rounded-md px-2 py-1 text-[11px]">
            <span className="text-slate-600 font-medium">Baris Data:</span>
            <button
              type="button"
              onClick={removeRow}
              disabled={rows.length <= 1}
              className="p-0.5 text-slate-600 hover:text-slate-900 disabled:opacity-40 cursor-pointer"
              title="Kurangi baris"
            >
              <Minus className="w-3 h-3" />
            </button>
            <span className="font-mono font-bold text-slate-800 px-1">{rows.length}</span>
            <button
              type="button"
              onClick={addRow}
              disabled={rows.length >= 15}
              className="p-0.5 text-slate-600 hover:text-slate-900 disabled:opacity-40 cursor-pointer"
              title="Tambah baris"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
            title="Tutup pembuat tabel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="bg-slate-100 border-b border-slate-200">
              {headers.map((h, cIdx) => (
                <th key={cIdx} className="p-1.5 border-r last:border-r-0 border-slate-200">
                  <input
                    type="text"
                    dir={getBidiInputDirection(h)}
                    value={h}
                    onChange={(e) => {
                      const val = e.target.value;
                      setHeaders((prev) => prev.map((item, idx) => (idx === cIdx ? val : item)));
                    }}
                    placeholder={`Header ${cIdx + 1}`}
                    className={`w-full min-w-[90px] px-2 py-1 text-xs font-bold bg-white border border-slate-300 rounded ${getBidiInputClass(
                      h
                    )}`}
                  />
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((row, rIdx) => (
              <tr key={rIdx}>
                {row.map((cell, cIdx) => (
                  <td key={cIdx} className="p-1.5 border-r last:border-r-0 border-slate-200">
                    <input
                      type="text"
                      dir={getBidiInputDirection(cell)}
                      value={cell}
                      onChange={(e) => {
                        const val = e.target.value;
                        setRows((prev) =>
                          prev.map((r, ri) =>
                            ri === rIdx ? r.map((c, ci) => (ci === cIdx ? val : c)) : r
                          )
                        );
                      }}
                      placeholder={`Isi ${rIdx + 1}.${cIdx + 1}`}
                      className={`w-full min-w-[90px] px-2 py-1 text-xs bg-white border border-slate-200 rounded ${getBidiInputClass(
                        cell
                      )}`}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] text-slate-600">
          Tip: Anda juga bisa menempel (Ctrl+V) tabel langsung dari Word, Docs, atau Excel ke kotak
          teks.
        </p>
        <button
          type="button"
          onClick={handleInsert}
          className="px-3.5 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
        >
          <Table2 className="w-3.5 h-3.5" />
          <span>{insertButtonLabel}</span>
        </button>
      </div>
    </div>
  );
};
