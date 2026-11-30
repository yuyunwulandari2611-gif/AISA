import React from 'react';
import { ArrowLeft, CheckCircle2, Clock, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { SubmissionRecord } from '../types/cbt.ts';

interface ExamResultViewProps {
  submission: SubmissionRecord;
  onBack: () => void;
}

export const ExamResultView: React.FC<ExamResultViewProps> = ({
  submission,
  onBack,
}) => {
  const mins = Math.floor(submission.durationSeconds / 60);
  const secs = submission.durationSeconds % 60;

  return (
    <div className="min-h-screen bg-slate-50 py-10 px-6">
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="flex items-center justify-between gap-4">
          <button
            type="button"
            onClick={onBack}
            className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg inline-flex items-center gap-2 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Kembali ke Portal Peserta</span>
          </button>
          <p className="text-xs text-slate-500 font-mono tabular-nums">
            ID Bukti: {submission.id}
          </p>
        </div>

        {/* Completion Confirmation Receipt (No Student Score Shown) */}
        <section className="bg-white border border-slate-200 rounded-xl p-8 space-y-6">
          <div className="flex items-start gap-4 pb-6 border-b border-slate-100">
            <div className="w-12 h-12 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-6 h-6 text-emerald-700" />
            </div>
            <div>
              <p className="text-xs font-semibold text-emerald-700 mb-1">
                Ujian Selesai &amp; Jawaban Tersimpan
              </p>
              <h1 className="text-2xl font-bold text-slate-900 tracking-tight">
                {submission.assessmentTitle}
              </h1>
              <p className="text-sm text-slate-600 mt-1.5 font-mono tabular-nums">
                {submission.studentName} · NISN {submission.studentNisn} · {submission.className}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
            <div>
              <p className="text-xs text-slate-500">Waktu Pengumpulan</p>
              <p className="text-sm font-bold text-slate-900 font-mono tabular-nums mt-1">
                {new Date(submission.submittedAt).toLocaleString('id-ID')}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Durasi Pengerjaan</p>
              <p className="text-sm font-bold text-slate-900 font-mono tabular-nums mt-1 inline-flex items-center gap-1.5">
                <Clock className="w-4 h-4 text-slate-400" />
                <span>
                  {mins}m {secs}d
                </span>
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Status Integritas</p>
              <p className="text-sm font-semibold mt-1 inline-flex items-center gap-1.5">
                {submission.violationCount === 0 ? (
                  <>
                    <ShieldCheck className="w-4 h-4 text-emerald-700" />
                    <span className="text-emerald-700">Bersih (0 Pelanggaran)</span>
                  </>
                ) : (
                  <>
                    <ShieldAlert className="w-4 h-4 text-amber-600" />
                    <span className="text-amber-700">
                      {submission.violationCount}x Peringatan
                    </span>
                  </>
                )}
              </p>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700 leading-relaxed">
            Seluruh jawaban Anda telah berhasil dikirim dan tercatat di database asesmen. Hasil
            penilaian dan rekap nilai hanya ditampilkan pada dasbor Guru Pengampu dan Administrator
            madrasah.
          </div>

          <div className="pt-2 flex justify-end">
            <button
              type="button"
              onClick={onBack}
              className="px-5 py-2.5 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer"
            >
              Selesai &amp; Kembali ke Beranda
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};
