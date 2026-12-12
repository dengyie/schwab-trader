import React, { useEffect, useRef, useState } from "react";
import { UiIcon } from "./UiIcon";

export interface CodeBlockLabels {
  copy?: string;
  copied?: string;
  failed?: string;
}

export interface CodeBlockProps {
  code: string;
  language?: string;
  filename?: string;
  showLineNumbers?: boolean;
  showCopy?: boolean;
  maxHeight?: string;
  labels?: CodeBlockLabels;
  className?: string;
}

function legacyCopyText(text: string): boolean {
  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return ok;
}

export const CodeBlock: React.FC<CodeBlockProps> = ({
  code,
  language = "",
  filename,
  showLineNumbers = false,
  showCopy = true,
  maxHeight,
  labels,
  className = "",
}) => {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
        ok = true;
      } else {
        ok = legacyCopyText(code);
      }
    } catch {
      ok = legacyCopyText(code);
    }
    setCopyState(ok ? "copied" : "failed");
    timerRef.current = setTimeout(() => setCopyState("idle"), 2000);
  };

  const txt = {
    copy: labels?.copy ?? "Copy",
    copied: labels?.copied ?? "Copied",
    failed: labels?.failed ?? "Copy failed",
  };

  const lines = String(code ?? "").replace(/\n$/, "").split("\n");

  return (
    <div
      className={`group relative rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 overflow-hidden text-sm font-mono ${className}`}
    >
      {/* Header */}
      {(language || filename || showCopy) && (
        <div className="flex items-center justify-between px-3.5 py-2 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-100/60 dark:bg-zinc-900/60">
          <div className="flex items-center gap-2 min-w-0 text-xs text-zinc-500 dark:text-zinc-400">
            <UiIcon name="terminal" size={13} className="shrink-0" />
            {filename && (
              <span className="font-medium text-zinc-700 dark:text-zinc-300 truncate">
                {filename}
              </span>
            )}
            {language && (
              <span className="px-1.5 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-800 text-[10px] uppercase font-semibold tracking-wide shrink-0">
                {language}
              </span>
            )}
          </div>
          {showCopy && (
            <button
              type="button"
              onClick={handleCopy}
              className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-200/70 dark:hover:bg-zinc-800 transition-colors shrink-0"
              aria-label={txt.copy}
            >
              <UiIcon
                name={copyState === "copied" ? "check" : copyState === "failed" ? "alert-triangle" : "copy"}
                size={13}
                className={copyState === "copied" ? "text-emerald-500" : copyState === "failed" ? "text-rose-500" : ""}
              />
              <span className="hidden sm:inline">
                {copyState === "copied" ? txt.copied : copyState === "failed" ? txt.failed : txt.copy}
              </span>
            </button>
          )}
        </div>
      )}

      {/* Body */}
      <div
        className="overflow-auto p-3.5 text-[13px] leading-relaxed text-zinc-800 dark:text-zinc-200"
        style={maxHeight ? { maxHeight } : undefined}
      >
        <pre className="whitespace-pre">
          {showLineNumbers ? (
            <code>
              {lines.map((line, idx) => (
                <div key={idx} className="flex">
                  <span className="w-8 shrink-0 select-none text-right pr-3 text-zinc-400 dark:text-zinc-600">
                    {idx + 1}
                  </span>
                  <span className="flex-1">{line || " "}</span>
                </div>
              ))}
            </code>
          ) : (
            <code>{code}</code>
          )}
        </pre>
      </div>
    </div>
  );
};
export default CodeBlock;
