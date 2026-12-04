import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Flag,
  Maximize2,
  Send,
  ShieldCheck,
  ZoomIn,
  X,
} from 'lucide-react';
import type {
  AntiCheatLog,
  Assessment,
  ExamDraft,
  SafeQuestion,
  SessionUser,
  StudentAnswerPayload,
  SubmissionRecord,
} from '../types/cbt.ts';
import { authFetch } from '../lib/authClient.ts';
import {
  clearLocalExamDraft,
  countAnsweredInMap,
  loadLocalExamDraft,
  saveLocalExamDraft,
} from '../lib/examDraftStorage.ts';
import {
  BidiParagraphs,
  formatContextualNumber,
  getBidiInputClass,
  getBidiInputDirection,
  isPureArabicParagraph,
} from './BidiText.tsx';

interface ExamRoomProps {
  user: SessionUser;
  assessment: Assessment;
  questions: SafeQuestion[];
  startedAt: string;
  initialDraft?: ExamDraft | null;
  onSubmitted: (result: SubmissionRecord) => void;
}

export const ExamRoom: React.FC<ExamRoomProps> = ({
  user,
  assessment,
  questions,
  startedAt,
  initialDraft,
  onSubmitted,
}) => {
  const restoredSession = useMemo(() => {
    const maxDurationSec = Math.max(1, Number(assessment.durationMinutes) || 45) * 60;
    const rawLocalDraft = loadLocalExamDraft(user.identifier, assessment.id);
    const serverTime = initialDraft?.updatedAt ? Date.parse(initialDraft.updatedAt) : 0;
    const initialStartMs = initialDraft?.startedAt ? Date.parse(initialDraft.startedAt) : 0;
    const localTime = rawLocalDraft?.updatedAt ? Date.parse(rawLocalDraft.updatedAt) : 0;
    const localDraft =
      rawLocalDraft &&
      (!initialDraft ||
        rawLocalDraft.startedAt === initialDraft.startedAt ||
        localTime >= initialStartMs)
        ? rawLocalDraft
        : null;
    const localIsNewer = Boolean(localDraft && (!initialDraft || localTime >= serverTime));

    const mergedAnswers: Record<string, StudentAnswerPayload> = {
      ...(initialDraft?.answers || {}),
    };
    if (localDraft?.answers) {
      for (const [qId, ans] of Object.entries(localDraft.answers)) {
        if (localIsNewer || !mergedAnswers[qId]) {
          mergedAnswers[qId] = ans;
        }
      }
    }

    const mergedFlagged: Record<string, boolean> = localIsNewer
      ? { ...(initialDraft?.flagged || {}), ...(localDraft?.flagged || {}) }
      : { ...(localDraft?.flagged || {}), ...(initialDraft?.flagged || {}) };

    const rawIndex = localIsNewer
      ? (localDraft?.currentIndex ?? 0)
      : (initialDraft?.currentIndex ?? 0);
    const maxIndex = Math.max(0, questions.length - 1);
    const clampedIndex = Math.min(maxIndex, Math.max(0, rawIndex));

    const candidateSeconds = localIsNewer
      ? localDraft?.remainingSeconds
      : (initialDraft?.remainingSeconds ?? localDraft?.remainingSeconds);
    const secondsLeft =
      typeof candidateSeconds === 'number' && candidateSeconds > 0
        ? Math.min(maxDurationSec, Math.max(10, candidateSeconds))
        : maxDurationSec;

    const violationCount = localIsNewer
      ? (localDraft?.violationCount || 0)
      : (initialDraft?.violationCount ?? localDraft?.violationCount ?? 0);

    const restoredAnswersCount = countAnsweredInMap(mergedAnswers);
    return {
      answers: mergedAnswers,
      flagged: mergedFlagged,
      currentIndex: clampedIndex,
      secondsLeft,
      violationCount,
      restoredAnswersCount,
    };
  }, [assessment.durationMinutes, assessment.id, initialDraft, questions.length, user.identifier]);

  const [currentIndex, setCurrentIndex] = useState(restoredSession.currentIndex);
  const [answers, setAnswers] = useState<Record<string, StudentAnswerPayload>>(
    restoredSession.answers
  );
  const [flagged, setFlagged] = useState<Record<string, boolean>>(restoredSession.flagged);
  const [secondsLeft, setSecondsLeft] = useState(restoredSession.secondsLeft);
  const [violationCount, setViolationCount] = useState(restoredSession.violationCount);
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'offline'>('saved');
  const [showRestoredNotice, setShowRestoredNotice] = useState(
    restoredSession.restoredAnswersCount > 0
  );
  const [securityWarning, setSecurityWarning] = useState<string | null>(null);
  const [showSubmitConfirm, setShowSubmitConfirm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ url: string; caption?: string } | null>(null);
  const [imgErrorIds, setImgErrorIds] = useState<Record<string, boolean>>({});

  const submittedRef = useRef(false);
  const submittingRef = useRef(false);
  const answersRef = useRef<Record<string, StudentAnswerPayload>>(restoredSession.answers);
  const flaggedRef = useRef<Record<string, boolean>>(restoredSession.flagged);
  const currentIndexRef = useRef(restoredSession.currentIndex);
  const secondsLeftRef = useRef(restoredSession.secondsLeft);
  const showSubmitConfirmRef = useRef(false);
  const violationCountRef = useRef(restoredSession.violationCount);
  const lastViolationTimeRef = useRef(0);
  const startMsRef = useRef(Date.now());
  const draftSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    answersRef.current = answers;
  }, [answers]);

  useEffect(() => {
    flaggedRef.current = flagged;
  }, [flagged]);

  useEffect(() => {
    currentIndexRef.current = currentIndex;
  }, [currentIndex]);

  useEffect(() => {
    secondsLeftRef.current = secondsLeft;
  }, [secondsLeft]);

  useEffect(() => {
    showSubmitConfirmRef.current = showSubmitConfirm;
  }, [showSubmitConfirm]);

  const persistLocalSnapshot = useCallback(() => {
    if (submittedRef.current) return;
    saveLocalExamDraft(user.identifier, assessment.id, {
      assessmentId: assessment.id,
      studentNisn: user.identifier,
      startedAt,
      updatedAt: new Date().toISOString(),
      currentIndex: currentIndexRef.current,
      remainingSeconds: secondsLeftRef.current,
      violationCount: violationCountRef.current,
      answers: answersRef.current,
      flagged: flaggedRef.current,
    });
  }, [assessment.id, startedAt, user.identifier]);

  const syncDraftToServer = useCallback(
    async (keepalive = false) => {
      if (submittedRef.current) return;
      persistLocalSnapshot();
      if (!keepalive) {
        setSaveState('saving');
      }
      try {
        const res = await authFetch('/api/exam/draft', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          keepalive,
          body: JSON.stringify({
            assessmentId: assessment.id,
            startedAt,
            currentIndex: currentIndexRef.current,
            remainingSeconds: secondsLeftRef.current,
            violationCount: violationCountRef.current,
            answers: answersRef.current,
            flagged: flaggedRef.current,
          }),
        });
        if (!keepalive) {
          setSaveState(res.ok ? 'saved' : 'offline');
        }
      } catch {
        if (!keepalive) {
          setSaveState('offline');
        }
      }
    },
    [assessment.id, persistLocalSnapshot, startedAt]
  );

  // Persist immediately to localStorage + debounce sync to server whenever answers, flags, or position change
  useEffect(() => {
    if (submittedRef.current) return;
    persistLocalSnapshot();
    if (draftSyncTimerRef.current) {
      clearTimeout(draftSyncTimerRef.current);
    }
    draftSyncTimerRef.current = setTimeout(() => {
      syncDraftToServer(false);
    }, 450);

    return () => {
      if (draftSyncTimerRef.current) {
        clearTimeout(draftSyncTimerRef.current);
      }
    };
  }, [answers, flagged, currentIndex, persistLocalSnapshot, syncDraftToServer]);

  // Periodic server heartbeat (every 15s) + flush on pagehide/beforeunload
  useEffect(() => {
    const heartbeat = setInterval(() => {
      syncDraftToServer(false);
    }, 15000);

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (submittedRef.current) return;
      persistLocalSnapshot();
      syncDraftToServer(true);
      e.preventDefault();
      e.returnValue = '';
    };

    const onPageHide = () => {
      if (submittedRef.current) return;
      persistLocalSnapshot();
      syncDraftToServer(true);
    };

    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      clearInterval(heartbeat);
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [persistLocalSnapshot, syncDraftToServer]);

  const currentQuestion = questions[currentIndex];

  const openSubmitModal = useCallback(() => {
    setSubmitError(null);
    setSecurityWarning(null);
    setShowSubmitConfirm(true);
  }, []);

  const performSubmit = useCallback(
    async (autoLocked: boolean) => {
      if (submittedRef.current || submittingRef.current) return;
      submittingRef.current = true;
      submittedRef.current = true;
      setSubmitting(true);
      setSubmitError(null);

      const maxDurationSec = Math.max(1, Number(assessment.durationMinutes) || 45) * 60;
      const elapsedFromTimer = maxDurationSec - secondsLeftRef.current;
      const elapsedSession = Math.round((Date.now() - startMsRef.current) / 1000);
      const durationSeconds = Math.max(1, elapsedFromTimer > 0 ? elapsedFromTimer : elapsedSession);
      const latestAnswers = answersRef.current;
      const payloadAnswers: StudentAnswerPayload[] = questions.map((q) => {
        return (
          latestAnswers[q.id] || {
            questionId: q.id,
          }
        );
      });

      try {
        const res = await authFetch('/api/exam/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assessmentId: assessment.id,
            startedAt,
            durationSeconds,
            violationCount: violationCountRef.current,
            autoSubmittedBySecurity: autoLocked,
            answers: payloadAnswers,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.submission) {
          clearLocalExamDraft(user.identifier, assessment.id);
          if (document.fullscreenElement && document.exitFullscreen) {
            await document.exitFullscreen().catch(() => {});
          }
          onSubmitted(data.submission);
          return;
        }
        // Submission failed on server: unlock button so student can retry
        submittedRef.current = false;
        setSubmitError(
          data?.error ||
            `Gagal mengumpulkan jawaban (HTTP ${res.status}). Silakan klik tombol kirim lagi.`
        );
        setShowSubmitConfirm(true);
      } catch {
        submittedRef.current = false;
        setSubmitError(
          'Koneksi ke server terputus saat mengumpulkan jawaban. Periksa jaringan lalu coba klik lagi.'
        );
        setShowSubmitConfirm(true);
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [assessment.id, onSubmitted, questions, startedAt, user.identifier]
  );

  const recordViolation = useCallback(
    async (eventType: AntiCheatLog['eventType'], detail: string) => {
      if (submittedRef.current || submittingRef.current) return;
      const now = Date.now();
      // Debounce rapid duplicate events (e.g. blur + visibilitychange firing together)
      if (now - lastViolationTimeRef.current < 1500) return;
      lastViolationTimeRef.current = now;

      const nextCount = violationCountRef.current + 1;
      violationCountRef.current = nextCount;
      setViolationCount(nextCount);

      authFetch('/api/anti-cheat/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assessmentId: assessment.id,
          assessmentTitle: assessment.title,
          eventType: nextCount >= assessment.maxViolations ? 'AUTO_LOCKOUT' : eventType,
          detail,
          violationNumber: nextCount,
        }),
      }).catch(() => {});

      if (nextCount >= assessment.maxViolations) {
        setSecurityWarning(
          `Batas pelanggaran (${assessment.maxViolations}x) tercapai. Ujian dikunci dan dikumpulkan otomatis.`
        );
        setTimeout(() => {
          performSubmit(true);
        }, 1200);
      } else if (!showSubmitConfirmRef.current) {
        setSecurityWarning(
          `${detail} (Pelanggaran ${nextCount} dari ${assessment.maxViolations}). Jangan meninggalkan layar ujian.`
        );
      }
    },
    [assessment.id, assessment.maxViolations, assessment.title, performSubmit]
  );

  // Countdown timer
  useEffect(() => {
    const timer = setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          performSubmit(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [performSubmit]);

  // Anti-cheat event listeners
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden) {
        persistLocalSnapshot();
        syncDraftToServer(true);
        recordViolation('TAB_SWITCH', 'Terdeteksi berpindah tab atau menyembunyikan jendela ujian.');
      }
    };

    const onWindowBlur = () => {
      recordViolation('WINDOW_BLUR', 'Fokus jendela ujian berpindah ke aplikasi atau jendela lain.');
    };

    const onFullscreenChange = () => {
      if (!document.fullscreenElement && !submittedRef.current && !submittingRef.current) {
        recordViolation('FULLSCREEN_EXIT', 'Mode layar penuh (Fullscreen) dinonaktifkan oleh peserta.');
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      if (!showSubmitConfirmRef.current) {
        setSecurityWarning('Klik kanan dinonaktifkan selama asesmen berlangsung.');
      }
    };

    const onCopyCutPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTextInputField =
        target?.tagName === 'TEXTAREA' ||
        (target?.tagName === 'INPUT' && (target as HTMLInputElement).type === 'text');
      if (!isTextInputField || e.type === 'paste') {
        e.preventDefault();
        if (!showSubmitConfirmRef.current) {
          setSecurityWarning('Aksi salin/tempel (Copy/Paste) diblokir oleh sistem keamanan CBT.');
        }
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      const blocked =
        e.key === 'F12' ||
        e.key === 'PrintScreen' ||
        (e.ctrlKey && e.shiftKey && ['i', 'j', 'c'].includes(key)) ||
        (e.ctrlKey && ['u', 'c', 'v', 'p'].includes(key));

      if (blocked) {
        e.preventDefault();
        recordViolation(
          'DEVTOOLS_SHORTCUT',
          `Menekan pintasan terlarang (${e.key}) saat ujian berlangsung.`
        );
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('contextmenu', onContextMenu);
    document.addEventListener('copy', onCopyCutPaste);
    document.addEventListener('cut', onCopyCutPaste);
    document.addEventListener('paste', onCopyCutPaste);
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('contextmenu', onContextMenu);
      document.removeEventListener('copy', onCopyCutPaste);
      document.removeEventListener('cut', onCopyCutPaste);
      document.removeEventListener('paste', onCopyCutPaste);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [persistLocalSnapshot, recordViolation, syncDraftToServer]);

  const formatTimer = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  };

  const handleSelectPg = (questionId: string, optionId: string) => {
    setAnswers((prev) => ({
      ...prev,
      [questionId]: { questionId, selectedOptionId: optionId },
    }));
  };

  const handleTogglePgk = (questionId: string, optionId: string) => {
    setAnswers((prev) => {
      const existing = prev[questionId]?.selectedOptionIds || [];
      const next = existing.includes(optionId)
        ? existing.filter((id) => id !== optionId)
        : [...existing, optionId];
      return {
        ...prev,
        [questionId]: { questionId, selectedOptionIds: next },
      };
    });
  };

  const handleSelectCategory = (questionId: string, optionId: string, side: 'A' | 'B') => {
    setAnswers((prev) => ({
      ...prev,
      [questionId]: {
        questionId,
        categoryAnswers: {
          ...(prev[questionId]?.categoryAnswers || {}),
          [optionId]: side,
        },
      },
    }));
  };

  const handleShortAnswerChange = (questionId: string, text: string) => {
    setAnswers((prev) => ({
      ...prev,
      [questionId]: { questionId, shortAnswerText: text },
    }));
  };

  const handleEssayChange = (questionId: string, text: string) => {
    setAnswers((prev) => ({
      ...prev,
      [questionId]: { questionId, essayText: text },
    }));
  };

  const isQuestionAnswered = (q: SafeQuestion) => {
    const ans = answers[q.id];
    if (!ans) return false;
    if (q.type === 'pg') return Boolean(ans.selectedOptionId);
    if (q.type === 'pgk') return Boolean(ans.selectedOptionIds && ans.selectedOptionIds.length > 0);
    if (q.type === 'pgk_kategori') {
      return (
        q.options.length > 0 &&
        q.options.every(
          (o) =>
            ans.categoryAnswers?.[o.id] === 'A' || ans.categoryAnswers?.[o.id] === 'B'
        )
      );
    }
    if (q.type === 'isian') {
      return Boolean(ans.shortAnswerText && ans.shortAnswerText.trim().length > 0);
    }
    return Boolean(ans.essayText && ans.essayText.trim().length > 0);
  };

  const answeredCount = questions.filter(isQuestionAnswered).length;
  const flaggedCount = Object.values(flagged).filter(Boolean).length;

  const reenterFullscreen = async () => {
    try {
      if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // ignore if blocked by iframe policy
    }
    setSecurityWarning(null);
  };

  if (!currentQuestion) return null;

  const currentAnswer = answers[currentQuestion.id];
  const timerColor =
    secondsLeft <= 60
      ? 'text-red-700 bg-red-50 border-red-200'
      : secondsLeft <= 300
        ? 'text-amber-700 bg-amber-50 border-amber-200'
        : 'text-slate-900 bg-slate-100 border-slate-200';

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col exam-protected">
      {/* Top Exam Control Bar */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-30">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3 sm:gap-6">
          <div className="min-w-0">
            <p className="text-xs text-slate-500 truncate">
              {user.name} · NISN {user.identifier} · {user.className}
            </p>
            <h1 className="text-sm font-bold text-slate-900 truncate">
              {assessment.title}
            </h1>
          </div>

          <div className="flex items-center gap-2 sm:gap-4 shrink-0">
            <div className="hidden md:flex items-center gap-2 text-xs font-medium text-slate-700">
              <ShieldCheck
                className={`w-4 h-4 ${violationCount > 0 ? 'text-amber-600' : 'text-emerald-700'}`}
              />
              <span className="font-mono tabular-nums whitespace-nowrap">
                Pelanggaran: {violationCount}/{assessment.maxViolations}
              </span>
            </div>

            <div
              className={`px-2.5 sm:px-3 py-1.5 rounded-lg border font-mono text-xs sm:text-sm font-bold tabular-nums whitespace-nowrap ${timerColor}`}
              aria-label="Sisa waktu ujian"
            >
              {formatTimer(secondsLeft)}
            </div>

            <button
              type="button"
              onClick={openSubmitModal}
              className="px-3 sm:px-4 py-2 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5 sm:gap-2 whitespace-nowrap cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Kumpulkan Ujian</span>
            </button>
          </div>
        </div>
      </header>

      {/* Restored Session Banner */}
      {showRestoredNotice && (
        <div className="bg-emerald-50 border-b border-emerald-200 px-4 sm:px-6 py-2.5">
          <div className="max-w-[1440px] mx-auto flex items-center justify-between gap-4 text-xs text-emerald-900">
            <span>
              Sesi ujian sebelumnya berhasil dipulihkan ({restoredSession.restoredAnswersCount} dari{' '}
              {questions.length} soal sudah terisi dan tersimpan otomatis).
            </span>
            <button
              type="button"
              onClick={() => setShowRestoredNotice(false)}
              className="text-emerald-800 hover:text-emerald-950 font-semibold shrink-0 cursor-pointer"
            >
              Tutup
            </button>
          </div>
        </div>
      )}

      {/* Main Two-Zone Split AKM Exam Workspace */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-6 py-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Zone: Stimulus Wacana, Gambar & Video (7 cols) */}
        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 lg:p-8 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-slate-100">
            <p className="text-xs font-medium text-slate-600">
              Soal {currentIndex + 1} dari {questions.length} · {currentQuestion.domain} ·{' '}
              {currentQuestion.cognitiveLevel} ·{' '}
              {currentQuestion.type === 'pg'
                ? 'Pilihan Ganda'
                : currentQuestion.type === 'pgk'
                  ? 'Pilihan Ganda Kompleks (MCMA)'
                  : currentQuestion.type === 'pgk_kategori'
                    ? 'PG Kompleks Kategori'
                    : currentQuestion.type === 'isian'
                      ? 'Isian Singkat'
                      : 'Uraian'}
            </p>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              Bobot {currentQuestion.maxPoints} poin
            </span>
          </div>

          {currentQuestion.stimulusTitle && (
            <BidiParagraphs text={currentQuestion.stimulusTitle} variant="title" />
          )}

          {currentQuestion.stimulusPassage && (
            <BidiParagraphs text={currentQuestion.stimulusPassage} variant="passage" />
          )}

          {/* Video Attachment */}
          {currentQuestion.videoUrl && (
            <div className="border border-slate-200 rounded-xl overflow-hidden bg-slate-950">
              <video
                key={currentQuestion.videoUrl}
                controls
                preload="metadata"
                className="w-full max-h-[340px] object-contain bg-slate-950"
              >
                <source src={currentQuestion.videoUrl} type="video/mp4" />
                Browser Anda tidak mendukung pemutar video HTML5.
              </video>
              {currentQuestion.videoCaption && (
                <p className="px-4 py-2.5 text-xs text-slate-300 bg-slate-900">
                  {currentQuestion.videoCaption}
                </p>
              )}
            </div>
          )}

          {/* Image Attachment */}
          {currentQuestion.imageUrl && (() => {
            const imgKey = `${currentQuestion.id}:${currentQuestion.imageUrl}`;
            return (
              <figure className="border border-slate-200 rounded-xl overflow-hidden bg-slate-50">
                {!imgErrorIds[imgKey] ? (
                  <div className="relative group">
                    <img
                      key={currentQuestion.imageUrl}
                      src={currentQuestion.imageUrl}
                      alt={currentQuestion.imageCaption || 'Lampiran gambar stimulus soal'}
                      referrerPolicy="no-referrer"
                      onError={() =>
                        setImgErrorIds((prev) => ({ ...prev, [imgKey]: true }))
                      }
                      className="w-full max-h-[360px] object-contain bg-white"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setLightboxImage({
                          url: currentQuestion.imageUrl!,
                          caption: currentQuestion.imageCaption,
                        })
                      }
                      className="absolute bottom-3 right-3 px-3 py-1.5 bg-slate-900/85 hover:bg-slate-900 text-white text-xs font-medium rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <ZoomIn className="w-3.5 h-3.5" />
                      <span>Perbesar Gambar</span>
                    </button>
                  </div>
                ) : (
                  <div className="p-8 text-center bg-slate-100 text-slate-600 text-xs space-y-2.5">
                    <p>
                      Lampiran gambar belum termuat:{' '}
                      {currentQuestion.imageCaption || 'Media stimulus soal'}
                    </p>
                    <button
                      type="button"
                      onClick={() =>
                        setImgErrorIds((prev) => {
                          const next = { ...prev };
                          delete next[imgKey];
                          return next;
                        })
                      }
                      className="px-3 py-1.5 bg-white border border-slate-300 hover:border-emerald-600 text-slate-700 hover:text-emerald-700 rounded-lg text-xs font-semibold cursor-pointer"
                    >
                      Muat Ulang Gambar
                    </button>
                  </div>
                )}
                {currentQuestion.imageCaption && (
                  <figcaption className="px-4 py-2.5 text-xs text-slate-600 border-t border-slate-200 bg-white">
                    {currentQuestion.imageCaption}
                  </figcaption>
                )}
              </figure>
            );
          })()}
        </section>

        {/* Right Zone: Pertanyaan, Jawaban & Navigasi Nomor (5 cols) */}
        <section className="lg:col-span-5 space-y-6">
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div>
              <p className="text-xs font-semibold text-emerald-700 mb-2">
                {currentQuestion.type === 'pg'
                  ? 'Pilihan Ganda — Pilih satu jawaban yang paling tepat'
                  : currentQuestion.type === 'pgk'
                    ? 'Pilihan Ganda Kompleks (MCMA) — Pilih lebih dari satu jawaban yang benar'
                    : currentQuestion.type === 'pgk_kategori'
                      ? `PG Kompleks Kategori — Tentukan ${(
                          currentQuestion.categoryLabels ||
                          currentQuestion.options.find((o) => Array.isArray(o.categoryPair))
                            ?.categoryPair || ['Sesuai', 'Tidak Sesuai']
                        ).join(' atau ')} untuk setiap pernyataan`
                      : currentQuestion.type === 'isian'
                        ? 'Isian Singkat — Tuliskan jawaban singkat yang tepat'
                        : 'Soal Uraian — Tuliskan jawaban lengkap dan terstruktur'}
              </p>
              <BidiParagraphs text={currentQuestion.prompt} variant="prompt" />
            </div>

            {/* Pilihan Ganda (PG) */}
            {currentQuestion.type === 'pg' && (
              <div className="space-y-2.5" role="radiogroup" aria-label="Pilihan jawaban">
                {currentQuestion.options.map((opt) => {
                  const selected = currentAnswer?.selectedOptionId === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => handleSelectPg(currentQuestion.id, opt.id)}
                      className={`group w-full text-left p-3.5 rounded-lg border transition-colors flex items-start gap-3.5 cursor-pointer ${
                        selected
                          ? 'border-emerald-700 bg-emerald-50/70 text-slate-900'
                          : 'border-slate-200 hover:border-slate-300 bg-white text-slate-800'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-5 h-5 mt-0.5 rounded-full border-2 flex items-center justify-center shrink-0 transition-colors ${
                          selected
                            ? 'border-emerald-700 bg-emerald-700'
                            : 'border-slate-300 bg-white group-hover:border-emerald-600'
                        }`}
                      >
                        {selected && <span className="w-2 h-2 rounded-full bg-white" />}
                      </span>
                      <div className="flex-1 min-w-0 space-y-2">
                        {opt.text && <BidiParagraphs text={opt.text} variant="option" />}
                        {opt.imageUrl && (
                          <img
                            src={opt.imageUrl}
                            alt="Gambar pilihan jawaban"
                            referrerPolicy="no-referrer"
                            className="max-h-40 rounded-md border border-slate-200 bg-white p-1 object-contain"
                          />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Pilihan Ganda Kompleks MCMA (PGK) */}
            {currentQuestion.type === 'pgk' && (
              <div className="space-y-2.5" role="group" aria-label="Pilihan jawaban MCMA">
                {currentQuestion.options.map((opt) => {
                  const selectedIds = currentAnswer?.selectedOptionIds || [];
                  const checked = selectedIds.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      onClick={() => handleTogglePgk(currentQuestion.id, opt.id)}
                      className={`group w-full text-left p-3.5 rounded-lg border transition-colors flex items-start gap-3.5 cursor-pointer ${
                        checked
                          ? 'border-emerald-700 bg-emerald-50/70 text-slate-900'
                          : 'border-slate-200 hover:border-slate-300 bg-white text-slate-800'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-5 h-5 mt-0.5 rounded border-2 flex items-center justify-center shrink-0 transition-colors ${
                          checked
                            ? 'bg-emerald-700 border-emerald-700 text-white'
                            : 'bg-white border-slate-300 group-hover:border-emerald-600'
                        }`}
                      >
                        {checked && <Check className="w-3.5 h-3.5 stroke-[2.5]" />}
                      </span>
                      <div className="flex-1 min-w-0 space-y-2">
                        {opt.text && <BidiParagraphs text={opt.text} variant="option" />}
                        {opt.imageUrl && (
                          <img
                            src={opt.imageUrl}
                            alt="Gambar pilihan jawaban"
                            referrerPolicy="no-referrer"
                            className="max-h-40 rounded-md border border-slate-200 bg-white p-1 object-contain"
                          />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Pilihan Ganda Kompleks Kategori (Sesuai/Tidak Sesuai, Benar/Salah) */}
            {currentQuestion.type === 'pgk_kategori' && (() => {
              const catLabels: [string, string] =
                currentQuestion.categoryLabels ||
                currentQuestion.options.find((o) => Array.isArray(o.categoryPair))
                  ?.categoryPair || ['Sesuai', 'Tidak Sesuai'];
              const catMap = currentAnswer?.categoryAnswers || {};
              const completedRows = currentQuestion.options.filter(
                (o) => catMap[o.id] === 'A' || catMap[o.id] === 'B'
              ).length;

              return (
                <div className="space-y-2.5">
                  <div className="border border-slate-200 rounded-xl overflow-hidden">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="bg-slate-100 border-b border-slate-200 text-xs font-bold text-slate-800">
                          <th className="py-2.5 px-3">Pernyataan</th>
                          <th className="py-2.5 px-2.5 text-center w-28">{catLabels[0]}</th>
                          <th className="py-2.5 px-2.5 text-center w-28">{catLabels[1]}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 text-sm">
                        {currentQuestion.options.map((opt, idx) => {
                          const picked = catMap[opt.id];
                          return (
                            <tr key={opt.id} className="bg-white hover:bg-slate-50/70">
                              <td className="py-3 px-3 align-top text-slate-800">
                                {isPureArabicParagraph(opt.text) ? (
                                  <div dir="rtl" className="flex items-start gap-2 text-right">
                                    <span className="font-arabic text-base font-bold text-slate-600 shrink-0 pt-0.5">
                                      {formatContextualNumber(idx + 1, opt.text)}.
                                    </span>
                                    <div className="flex-1 min-w-0">
                                      <BidiParagraphs text={opt.text} variant="option" />
                                    </div>
                                  </div>
                                ) : (
                                  <div dir="ltr" className="flex items-start gap-2 text-left">
                                    <span className="font-mono text-xs font-semibold text-slate-500 shrink-0 pt-1">
                                      {idx + 1}.
                                    </span>
                                    <div className="flex-1 min-w-0">
                                      <BidiParagraphs text={opt.text} variant="option" />
                                    </div>
                                  </div>
                                )}
                                {opt.imageUrl && (
                                  <img
                                    src={opt.imageUrl}
                                    alt={`Pernyataan ${idx + 1}`}
                                    referrerPolicy="no-referrer"
                                    className="mt-2 max-h-28 rounded border border-slate-200 bg-white p-0.5 object-contain"
                                  />
                                )}
                              </td>
                              <td className="py-3 px-2.5 text-center align-middle">
                                <button
                                  type="button"
                                  aria-label={`${catLabels[0]} untuk pernyataan ${idx + 1}`}
                                  onClick={() =>
                                    handleSelectCategory(currentQuestion.id, opt.id, 'A')
                                  }
                                  className={`w-7 h-7 rounded-full border inline-flex items-center justify-center transition-colors cursor-pointer ${
                                    picked === 'A'
                                      ? 'bg-emerald-700 border-emerald-700 text-white'
                                      : 'bg-white border-slate-300 hover:border-emerald-600'
                                  }`}
                                >
                                  {picked === 'A' && <Check className="w-3.5 h-3.5" />}
                                </button>
                              </td>
                              <td className="py-3 px-2.5 text-center align-middle">
                                <button
                                  type="button"
                                  aria-label={`${catLabels[1]} untuk pernyataan ${idx + 1}`}
                                  onClick={() =>
                                    handleSelectCategory(currentQuestion.id, opt.id, 'B')
                                  }
                                  className={`w-7 h-7 rounded-full border inline-flex items-center justify-center transition-colors cursor-pointer ${
                                    picked === 'B'
                                      ? 'bg-emerald-700 border-emerald-700 text-white'
                                      : 'bg-white border-slate-300 hover:border-emerald-600'
                                  }`}
                                >
                                  {picked === 'B' && <Check className="w-3.5 h-3.5" />}
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-xs text-slate-500 font-mono tabular-nums">
                    {completedRows} dari {currentQuestion.options.length} pernyataan telah
                    dikategorikan
                  </p>
                </div>
              );
            })()}

            {/* Isian Singkat */}
            {currentQuestion.type === 'isian' && (
              <div className="space-y-2">
                <input
                  type="text"
                  dir={getBidiInputDirection(currentAnswer?.shortAnswerText || '')}
                  value={currentAnswer?.shortAnswerText || ''}
                  onChange={(e) =>
                    handleShortAnswerChange(currentQuestion.id, e.target.value)
                  }
                  placeholder="Ketik jawaban singkat Anda di sini..."
                  className={`w-full px-4 py-3 text-base font-medium text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-700/20 focus:border-emerald-700 ${getBidiInputClass(
                    currentAnswer?.shortAnswerText || ''
                  )}`}
                />
                <p className="text-xs text-slate-500">
                  Tuliskan jawaban singkat dengan tepat (angka atau kata/frasa singkat tanpa spasi berlebih).
                </p>
              </div>
            )}

            {/* Uraian */}
            {currentQuestion.type === 'essay' && (
              <div className="space-y-2">
                <textarea
                  rows={6}
                  dir={getBidiInputDirection(currentAnswer?.essayText || '')}
                  value={currentAnswer?.essayText || ''}
                  onChange={(e) => handleEssayChange(currentQuestion.id, e.target.value)}
                  placeholder="Tuliskan jawaban uraian Anda di sini secara jelas dan runtut..."
                  className={`w-full p-3.5 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-700/20 focus:border-emerald-700 leading-relaxed ${getBidiInputClass(
                    currentAnswer?.essayText || ''
                  )}`}
                />
                <div className="flex items-center justify-between text-xs text-slate-500 font-mono tabular-nums">
                  <span>Penilaian otomatis berbasis rubrik konsep kunci</span>
                  <span>
                    {(currentAnswer?.essayText || '').trim().split(/\s+/).filter(Boolean).length}{' '}
                    kata
                  </span>
                </div>
              </div>
            )}

            {/* Prev / Flag / Next Controls */}
            <div className="pt-4 border-t border-slate-100 flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={currentIndex === 0}
                onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
                className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
                <span>Sebelumnya</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  setFlagged((prev) => ({
                    ...prev,
                    [currentQuestion.id]: !prev[currentQuestion.id],
                  }))
                }
                className={`px-3.5 py-2 text-xs font-semibold rounded-lg border inline-flex items-center gap-1.5 cursor-pointer ${
                  flagged[currentQuestion.id]
                    ? 'bg-amber-50 border-amber-300 text-amber-800'
                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <Flag className="w-3.5 h-3.5" />
                <span>{flagged[currentQuestion.id] ? 'Ditandai Ragu' : 'Ragu-ragu'}</span>
              </button>

              {currentIndex < questions.length - 1 ? (
                <button
                  type="button"
                  onClick={() => setCurrentIndex((i) => Math.min(questions.length - 1, i + 1))}
                  className="px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <span>Selanjutnya</span>
                  <ChevronRight className="w-4 h-4" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={openSubmitModal}
                  className="px-3.5 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <span>Selesai &amp; Kumpulkan</span>
                  <Send className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Question Navigator Grid */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-slate-800">Navigasi Nomor Soal</p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  {saveState === 'saving'
                    ? 'Menyimpan jawaban...'
                    : saveState === 'offline'
                      ? 'Tersimpan di perangkat (menunggu jaringan)'
                      : 'Jawaban tersimpan otomatis'}
                </p>
              </div>
              <p className="text-xs text-slate-500 font-mono tabular-nums">
                {answeredCount}/{questions.length} Terjawab
              </p>
            </div>
            <div className="grid grid-cols-6 gap-2">
              {questions.map((q, idx) => {
                const isActive = idx === currentIndex;
                const isDone = isQuestionAnswered(q);
                const isFlagged = flagged[q.id];

                let style = 'bg-white border-slate-200 text-slate-700 hover:border-slate-400';
                if (isFlagged) {
                  style = 'bg-amber-50 border-amber-400 text-amber-900';
                } else if (isDone) {
                  style = 'bg-emerald-700 border-emerald-700 text-white';
                }

                return (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => setCurrentIndex(idx)}
                    className={`h-10 rounded-lg border text-xs font-bold font-mono tabular-nums transition-colors cursor-pointer ${style} ${
                      isActive ? 'ring-2 ring-slate-900 ring-offset-1' : ''
                    }`}
                  >
                    {idx + 1}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={openSubmitModal}
              className="w-full py-2.5 px-4 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-lg transition-colors inline-flex items-center justify-center gap-2 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Kumpulkan Ujian ({answeredCount}/{questions.length} Terjawab)</span>
            </button>
          </div>
        </section>
      </main>

      {/* Anti-Cheat Warning Modal */}
      {securityWarning && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-4"
          role="alertdialog"
          aria-modal="true"
        >
          <div className="bg-white border border-red-200 rounded-xl max-w-md w-full p-6 shadow-2xl">
            <div className="flex items-center gap-3 text-red-700 mb-3">
              <AlertTriangle className="w-6 h-6 shrink-0" />
              <h3 className="text-base font-bold">Peringatan Keamanan Anti-Kecurangan</h3>
            </div>
            <p className="text-sm text-slate-700 leading-relaxed mb-5">{securityWarning}</p>
            <div className="flex justify-end gap-3">
              {violationCount < assessment.maxViolations ? (
                <button
                  type="button"
                  onClick={reenterFullscreen}
                  className="px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 cursor-pointer"
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                  <span>Kembali ke Layar Penuh</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => performSubmit(true)}
                  className="px-4 py-2.5 bg-red-700 hover:bg-red-800 disabled:opacity-60 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-2 cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{submitting ? 'Mengumpulkan...' : 'Kumpulkan Ujian Sekarang'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Submit Confirmation Modal */}
      {showSubmitConfirm && (
        <div
          className="fixed inset-0 z-[60] bg-slate-950/60 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 shadow-xl">
            <h3 className="text-lg font-bold text-slate-900">Kumpulkan Jawaban Ujian?</h3>
            <p className="text-sm text-slate-600 mt-1.5">
              Setelah dikumpulkan, seluruh jawaban Anda akan tersimpan ke sistem dan direkap oleh
              guru pengampu. Pastikan semua soal telah diperiksa.
            </p>
            <div className="mt-4 p-4 rounded-lg bg-slate-50 border border-slate-200 text-xs space-y-1.5 font-mono tabular-nums">
              <div className="flex justify-between">
                <span className="text-slate-600">Soal Terjawab</span>
                <span className="font-semibold text-emerald-700">
                  {answeredCount} dari {questions.length}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">Ditandai Ragu-ragu</span>
                <span className="font-semibold text-amber-700">{flaggedCount} soal</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">Pelanggaran Keamanan</span>
                <span className="font-semibold text-slate-900">{violationCount}x</span>
              </div>
            </div>
            {submitError && (
              <div
                role="alert"
                className="mt-4 p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800 leading-relaxed"
              >
                {submitError}
              </div>
            )}
            <div className="flex justify-end gap-3 mt-6">
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setSubmitError(null);
                  setShowSubmitConfirm(false);
                }}
                className="px-4 py-2.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-60 rounded-lg cursor-pointer"
              >
                Periksa Kembali
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => performSubmit(false)}
                className="px-5 py-2.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 rounded-lg cursor-pointer"
              >
                {submitting ? 'Menilai Otomatis...' : 'Ya, Kumpulkan Sekarang'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Image Lightbox Modal */}
      {lightboxImage && (
        <div
          className="fixed inset-0 z-[70] bg-slate-950/85 flex items-center justify-center p-6"
          onClick={() => setLightboxImage(null)}
        >
          <div
            className="max-w-4xl w-full bg-white rounded-xl overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200">
              <p className="text-xs font-medium text-slate-700">
                {lightboxImage.caption || 'Pratinjau Gambar Stimulus'}
              </p>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <img
              src={lightboxImage.url}
              alt={lightboxImage.caption || 'Gambar stimulus diperbesar'}
              referrerPolicy="no-referrer"
              className="w-full max-h-[80vh] object-contain bg-slate-50"
            />
          </div>
        </div>
      )}
    </div>
  );
};
