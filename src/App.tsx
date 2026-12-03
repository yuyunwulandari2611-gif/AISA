import { useEffect, useState } from 'react';
import { AdminDashboard } from './components/AdminDashboard.tsx';
import { ExamResultView } from './components/ExamResultView.tsx';
import { ExamRoom } from './components/ExamRoom.tsx';
import { LoginPage } from './components/LoginPage.tsx';
import { StudentDashboard } from './components/StudentDashboard.tsx';
import {
  authFetch,
  logoutServerSession,
  restoreServerSession,
  setAuthToken,
} from './lib/authClient.ts';
import {
  clearUiViewState,
  loadUiViewState,
  patchUiViewState,
} from './lib/viewStateStorage.ts';
import type {
  Assessment,
  ExamDraft,
  SafeQuestion,
  SessionUser,
  SiteSettings,
  SubmissionRecord,
} from './types/cbt.ts';

type AppView = 'login' | 'student_home' | 'exam_room' | 'exam_result' | 'staff_dashboard';

export default function App() {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [view, setView] = useState<AppView>('login');
  const [restoringSession, setRestoringSession] = useState(true);
  const [siteSettings, setSiteSettings] = useState<SiteSettings | null>(null);

  const [activeAssessment, setActiveAssessment] = useState<Assessment | null>(null);
  const [activeQuestions, setActiveQuestions] = useState<SafeQuestion[]>([]);
  const [examStartedAt, setExamStartedAt] = useState<string>('');
  const [activeDraft, setActiveDraft] = useState<ExamDraft | null>(null);
  const [activeResult, setActiveResult] = useState<SubmissionRecord | null>(null);

  const fetchSiteSettings = async () => {
    try {
      const res = await fetch('/api/settings');
      if (res.ok) {
        const data = await res.json();
        if (data.settings) setSiteSettings(data.settings);
      }
    } catch {
      // Fall back to default built-in LoginPage branding
    }
  };

  useEffect(() => {
    let cancelled = false;

    const bootstrapApp = async () => {
      try {
        const [, session] = await Promise.all([fetchSiteSettings(), restoreServerSession()]);
        if (cancelled) return;

        if (!session.authenticated || !session.user) {
          setRestoringSession(false);
          return;
        }

        const restoredUser = session.user;
        setAuthToken(session.token || null);
        setUser(restoredUser);

        if (restoredUser.role === 'admin' || restoredUser.role === 'guru') {
          setView('staff_dashboard');
          patchUiViewState(restoredUser.id, restoredUser.role, { view: 'staff_dashboard' });
          setRestoringSession(false);
          return;
        }

        const saved = loadUiViewState(restoredUser.id, restoredUser.role);
        if (saved?.view === 'exam_room' && saved.examAssessmentId) {
          try {
            const resumeRes = await authFetch(
              `/api/assessments/${encodeURIComponent(saved.examAssessmentId)}/resume`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
              }
            );
            const resumeData = await resumeRes.json().catch(() => ({}));
            if (cancelled) return;

            if (resumeRes.ok && resumeData.assessment && Array.isArray(resumeData.questions)) {
              setActiveAssessment(resumeData.assessment);
              setActiveQuestions(resumeData.questions);
              setExamStartedAt(resumeData.startedAt);
              setActiveDraft(resumeData.draft || null);
              setView('exam_room');
              setRestoringSession(false);
              return;
            }
            if (resumeRes.status === 409 && resumeData.submission) {
              setActiveResult(resumeData.submission);
              setView('exam_result');
              patchUiViewState(restoredUser.id, restoredUser.role, {
                view: 'exam_result',
                examAssessmentId: null,
                resultSubmissionId: resumeData.submission.id,
              });
              setRestoringSession(false);
              return;
            }
          } catch {
            // Fall back cleanly to student dashboard if resume network call fails
          }
        } else if (saved?.view === 'exam_result' && saved.resultSubmissionId) {
          try {
            const subRes = await authFetch(
              `/api/submissions/${encodeURIComponent(saved.resultSubmissionId)}`
            );
            const subData = await subRes.json().catch(() => ({}));
            if (cancelled) return;

            if (subRes.ok && subData.submission) {
              setActiveResult(subData.submission);
              setView('exam_result');
              setRestoringSession(false);
              return;
            }
          } catch {
            // Fall back cleanly to student dashboard
          }
        }

        setView('student_home');
        patchUiViewState(restoredUser.id, restoredUser.role, {
          view: 'student_home',
          examAssessmentId: null,
          resultSubmissionId: null,
        });
      } finally {
        if (!cancelled) {
          setRestoringSession(false);
        }
      }
    };

    bootstrapApp();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (siteSettings?.appName) {
      document.title = `${siteSettings.appName} Smart Assesment Platform`;
    }
  }, [siteSettings?.appName]);

  const handleLoginSuccess = (loggedInUser: SessionUser, token: string) => {
    setAuthToken(token);
    setUser(loggedInUser);
    const nextView: AppView =
      loggedInUser.role === 'student' ? 'student_home' : 'staff_dashboard';
    setView(nextView);
    patchUiViewState(loggedInUser.id, loggedInUser.role, {
      view: nextView,
      examAssessmentId: null,
      resultSubmissionId: null,
    });
  };

  const handleLogout = () => {
    void logoutServerSession();
    clearUiViewState();
    setUser(null);
    setActiveAssessment(null);
    setActiveQuestions([]);
    setActiveDraft(null);
    setActiveResult(null);
    setView('login');
    if (!siteSettings) {
      fetchSiteSettings();
    }
  };

  const handleStartExam = (
    assessment: Assessment,
    questions: SafeQuestion[],
    startedAt: string,
    draft?: ExamDraft | null
  ) => {
    setActiveAssessment(assessment);
    setActiveQuestions(questions);
    setExamStartedAt(startedAt);
    setActiveDraft(draft || null);
    setView('exam_room');
    if (user) {
      patchUiViewState(user.id, user.role, {
        view: 'exam_room',
        examAssessmentId: assessment.id,
        resultSubmissionId: null,
      });
    }
  };

  const handleExamSubmitted = (result: SubmissionRecord) => {
    setActiveResult(result);
    setActiveAssessment(null);
    setActiveQuestions([]);
    setActiveDraft(null);
    setView('exam_result');
    if (user) {
      patchUiViewState(user.id, user.role, {
        view: 'exam_result',
        examAssessmentId: null,
        resultSubmissionId: result.id,
      });
    }
  };

  const handleViewResult = (result: SubmissionRecord) => {
    setActiveResult(result);
    setView('exam_result');
    if (user) {
      patchUiViewState(user.id, user.role, {
        view: 'exam_result',
        examAssessmentId: null,
        resultSubmissionId: result.id,
      });
    }
  };

  if (restoringSession) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-6">
        <div className="w-8 h-8 border-2 border-emerald-700 border-t-transparent rounded-full animate-spin mb-3" />
        <p className="text-sm font-medium text-slate-600">Memulihkan sesi terakhir...</p>
      </div>
    );
  }

  if (!user || view === 'login') {
    return <LoginPage siteSettings={siteSettings} onLoginSuccess={handleLoginSuccess} />;
  }

  if (view === 'staff_dashboard' && (user.role === 'admin' || user.role === 'guru')) {
    return (
      <AdminDashboard
        user={user}
        onLogout={handleLogout}
        onSiteSettingsUpdated={(updated) => setSiteSettings(updated)}
      />
    );
  }

  if (view === 'exam_room' && activeAssessment) {
    return (
      <ExamRoom
        user={user}
        assessment={activeAssessment}
        questions={activeQuestions}
        startedAt={examStartedAt}
        initialDraft={activeDraft}
        onSubmitted={handleExamSubmitted}
      />
    );
  }

  if (view === 'exam_result' && activeResult) {
    return (
      <ExamResultView
        submission={activeResult}
        onBack={() => {
          setActiveResult(null);
          setView('student_home');
          patchUiViewState(user.id, user.role, {
            view: 'student_home',
            examAssessmentId: null,
            resultSubmissionId: null,
          });
        }}
      />
    );
  }

  return (
    <StudentDashboard
      user={user}
      siteSettings={siteSettings}
      onLogout={handleLogout}
      onStartExam={handleStartExam}
      onViewResult={handleViewResult}
    />
  );
}

