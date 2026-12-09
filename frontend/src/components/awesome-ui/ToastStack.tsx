import React, { useEffect, useRef } from 'react';
import { CheckCircle2, AlertCircle, Info, XCircle, X } from 'lucide-react';

export interface ToastItem {
  id: string;
  title: string;
  message?: string;
  type: 'success' | 'error' | 'info' | 'warning';
  duration?: number;
}

interface ToastStackProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export const ToastStack: React.FC<ToastStackProps> = ({ toasts, onDismiss }) => {
  return (
    <div
      role="region"
      aria-label="Notifications"
      className="fixed bottom-20 left-4 right-4 sm:bottom-14 sm:left-auto sm:right-5 sm:max-w-sm z-[300] flex flex-col gap-2 pointer-events-none"
    >
      {toasts.map(toast => (
        <ToastCard key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>
  );
};

const ToastCard: React.FC<{ toast: ToastItem; onDismiss: (id: string) => void }> = ({ toast, onDismiss }) => {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (toast.duration === 0) return;
    const ms = toast.duration ?? 4500;
    const timer = setTimeout(() => {
      onDismissRef.current(toast.id);
    }, ms);
    return () => clearTimeout(timer);
  }, [toast.id, toast.duration]);

  const icons = {
    success: <CheckCircle2 className="w-4 h-4 text-emerald-500 dark:text-emerald-400 shrink-0" />,
    error: <XCircle className="w-4 h-4 text-rose-500 dark:text-rose-400 shrink-0" />,
    warning: <AlertCircle className="w-4 h-4 text-amber-500 dark:text-amber-400 shrink-0" />,
    info: <Info className="w-4 h-4 text-sky-500 dark:text-cyan-400 shrink-0" />
  };

  const borderColors = {
    success: 'border-emerald-500/35 bg-white/95 text-slate-900 dark:bg-[#0d1720]/90 dark:text-emerald-200',
    error: 'border-rose-500/35 bg-white/95 text-slate-900 dark:bg-[#1c0d12]/90 dark:text-rose-200',
    warning: 'border-amber-500/35 bg-white/95 text-slate-900 dark:bg-[#1a140d]/90 dark:text-amber-200',
    info: 'border-sky-500/35 bg-white/95 text-slate-900 dark:bg-[#0b1422]/90 dark:text-cyan-200'
  };

  return (
    <div
      role="status"
      aria-live={toast.type === 'error' ? 'assertive' : 'polite'}
      className={`pointer-events-auto p-3.5 rounded-xl border backdrop-blur-xl shadow-2xl flex items-start gap-3 transition-all animate-fade-in ${borderColors[toast.type]}`}
    >
      <div className="mt-0.5">{icons[toast.type]}</div>
      <div className="flex-1 min-w-0">
        <div className="font-semibold text-xs text-slate-900 dark:text-slate-100">{toast.title}</div>
        {toast.message && (
          <div className="text-[11px] text-slate-600 dark:text-slate-300 mt-0.5 font-mono leading-relaxed break-words">
            {toast.message}
          </div>
        )}
      </div>
      <button
        type="button"
        aria-label="Dismiss notification"
        onClick={() => onDismiss(toast.id)}
        className="p-1 rounded text-slate-400 hover:text-slate-800 dark:hover:text-white transition-colors"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
